/**
 * Verifies that CustomHttpsProxyAgent forwards custom `lookup` (lookupCached) when connecting
 * to an upstream HTTP CONNECT proxy, so concurrent and repeated HTTPS requests resolve the
 * upstream proxy hostname from the DNS cache instead of calling raw dns.lookup on every tunnel.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import forge from 'node-forge';
import { CustomHttpsProxyAgent } from '../agent.js';
import { clearDnsCache, lookupCached } from '../dns-cache.js';

function listen0(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve(server.address().port);
        });
    });
}

function generateSelfSignedCert(hostname) {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    const attrs = [{ name: 'commonName', value: hostname }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: hostname }] }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return {
        key: forge.pki.privateKeyToPem(keys.privateKey),
        cert: forge.pki.certificateToPem(cert)
    };
}

describe('CustomHttpsProxyAgent DNS cache integration', () => {
    let upstreamTarget;
    let upstreamTargetPort;
    let connectProxy;
    let connectProxyPort;
    let lookupSpy;

    beforeAll(async () => {
        const { key, cert } = generateSelfSignedCert('target.example.test');
        upstreamTarget = https.createServer({ key, cert }, (req, res) => {
            // Force tunnel teardown like run.relax.com so every request opens a new proxy socket.
            res.writeHead(200, { Connection: 'close', 'Content-Type': 'text/plain' });
            res.end('proxied-https-ok');
        });
        upstreamTargetPort = await listen0(upstreamTarget);

        connectProxy = http.createServer();
        connectProxy.on('connect', (req, clientSocket, head) => {
            clientSocket.allowHalfOpen = false;
            const [, portStr] = req.url.split(':');
            const serverSocket = net.connect(Number(portStr), '127.0.0.1', () => {
                clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head?.length) serverSocket.write(head);
                serverSocket.pipe(clientSocket);
                clientSocket.pipe(serverSocket);
            });
            serverSocket.on('error', () => clientSocket.destroy());
            serverSocket.on('close', () => clientSocket.destroy());
            clientSocket.on('error', () => serverSocket.destroy());
            clientSocket.on('close', () => serverSocket.destroy());
        });
        connectProxyPort = await listen0(connectProxy);
    });

    beforeEach(() => {
        clearDnsCache();
        const realLookup = dns.lookup;
        lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((hostname, options, cb) => {
            const callback = typeof options === 'function' ? options : cb;
            const opts = typeof options === 'object' && options !== null ? options : {};
            if (hostname === 'fake-stg-proxy.r-local.test') {
                setImmediate(() => {
                    if (opts.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
                    else callback(null, '127.0.0.1', 4);
                });
                return;
            }
            return realLookup(hostname, options, cb);
        });
    });

    afterEach(() => {
        lookupSpy.mockRestore();
    });

    afterAll(async () => {
        connectProxy.closeAllConnections?.();
        upstreamTarget.closeAllConnections?.();
        await new Promise((r) => connectProxy.close(r));
        await new Promise((r) => upstreamTarget.close(r));
    });

    const fetchViaAgent = (agent) =>
        new Promise((resolve, reject) => {
            const req = https.request(
                {
                    hostname: 'target.example.test',
                    port: upstreamTargetPort,
                    path: '/cart',
                    method: 'GET',
                    agent,
                    lookup: lookupCached,
                    rejectUnauthorized: false
                },
                (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
                }
            );
            req.on('error', reject);
            req.end();
        });

    test('resolves upstream proxy hostname once via lookupCached across concurrent and subsequent requests', async () => {
        const agent = new CustomHttpsProxyAgent({
            keepAlive: true,
            proxyEnv: { HTTPS_PROXY: `http://fake-stg-proxy.r-local.test:${connectProxyPort}` },
            lookup: lookupCached,
            rejectUnauthorized: false
        });

        try {
            // Burst 10 concurrent HTTPS requests (all get Connection: close), then a 2nd sequential wave.
            const firstWave = await Promise.all(Array.from({ length: 10 }, () => fetchViaAgent(agent)));
            for (const res of firstWave) {
                expect(res).toEqual({ statusCode: 200, body: 'proxied-https-ok' });
            }

            const secondWave = await Promise.all(Array.from({ length: 5 }, () => fetchViaAgent(agent)));
            for (const res of secondWave) {
                expect(res).toEqual({ statusCode: 200, body: 'proxied-https-ok' });
            }

            const proxyLookups = lookupSpy.mock.calls.filter(([host]) => host === 'fake-stg-proxy.r-local.test');
            expect(proxyLookups).toHaveLength(1);
        } finally {
            agent.destroy();
        }
    });

    test('falls back to per-request lookup option when agent-level lookup is omitted', async () => {
        const agent = new CustomHttpsProxyAgent({
            keepAlive: false,
            proxyEnv: { HTTPS_PROXY: `http://fake-stg-proxy.r-local.test:${connectProxyPort}` },
            rejectUnauthorized: false
        });

        try {
            const r1 = await fetchViaAgent(agent);
            const r2 = await fetchViaAgent(agent);
            expect(r1).toEqual({ statusCode: 200, body: 'proxied-https-ok' });
            expect(r2).toEqual({ statusCode: 200, body: 'proxied-https-ok' });

            const proxyLookups = lookupSpy.mock.calls.filter(([host]) => host === 'fake-stg-proxy.r-local.test');
            expect(proxyLookups).toHaveLength(1);
        } finally {
            agent.destroy();
        }
    });
});
