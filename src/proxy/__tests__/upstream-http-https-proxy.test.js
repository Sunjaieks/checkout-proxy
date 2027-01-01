/**
 * Comprehensive integration test suite for CustomHttpProxyAgent & CustomHttpsProxyAgent
 * routed through proxy-server.js (getProxyAgent):
 *  1. HTTP target  -> HTTP upstream proxy
 *  2. HTTP target  -> HTTPS upstream proxy (self-signed TLS proxy, SNI + ALPN)
 *  3. HTTPS target -> HTTP upstream proxy
 *  4. HTTPS target -> HTTPS upstream proxy (TLS-in-TLS CONNECT tunnel)
 *  5. keepHostHeader: true and hackRequest custom Host header (no ERR_INVALID_ARG_VALUE or Host overwrite)
 *  6. Percent-encoded Proxy-Authorization credentials
 *  7. Double-slash paths (//a/b), query strings containing "://", and Expect: 100-continue POST bodies
 *  8. Chunked response Trailers forwarding
 *  9. WebSocket Upgrade (ws:// and wss://) over upstream proxy
 * 10. DNS cache (lookupCached) single-lookup deduplication for both HTTP and HTTPS proxy hostnames
 */

jest.mock('electron', () => ({
    app: {
        getPath: (name) => {
            const os = require('os');
            const path = require('path');
            if (name === 'userData') {
                return path.join(os.tmpdir(), 'checkout-proxy-test');
            }
            return os.tmpdir();
        }
    }
}));

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import forge from 'node-forge';
import { clearAgentCache, generateRootCA, getStartServers, loadRootCA } from '../proxy-server.js';
import { clearDnsCache } from '../dns-cache.js';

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
    cert.serialNumber = Date.now().toString(16);
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    const attrs = [{ name: 'commonName', value: hostname }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
        { name: 'basicConstraints', cA: false },
        { name: 'subjectAltName', altNames: [{ type: 2, value: hostname }] }
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return {
        key: forge.pki.privateKeyToPem(keys.privateKey),
        cert: forge.pki.certificateToPem(cert)
    };
}

/**
 * Starts an HTTP or HTTPS forward proxy supporting:
 *  - Plain HTTP absolute-URI forwarding (including Trailer forwarding and Expect: 100-continue)
 *  - HTTP Upgrade (WebSocket ws://) forwarding
 *  - CONNECT tunneling (for HTTPS targets and wss://)
 * Records every request/tunnel it sees (including auth header and TLS SNI servername).
 */
async function startForwardProxy({ secure = false, hostname = 'localhost' } = {}) {
    const records = [];
    const sockets = new Set();

    const onRequest = (req, res) => {
        const sni = req.socket.servername || null;
        records.push({
            kind: 'request',
            method: req.method,
            rawUrl: req.url,
            hostHeader: req.headers.host,
            proxyAuth: req.headers['proxy-authorization'] || null,
            sni
        });

        let parsed;
        try {
            parsed = new URL(req.url);
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(`Expected absolute-URI on proxy, got: ${req.url}`);
            return;
        }

        const forwardHeaders = { ...req.headers };
        delete forwardHeaders['proxy-authorization'];
        delete forwardHeaders['proxy-connection'];

        const upstreamReq = http.request(
            {
                host: parsed.hostname,
                port: parsed.port || 80,
                method: req.method,
                path: parsed.pathname + parsed.search,
                headers: forwardHeaders
            },
            (upstreamRes) => {
                res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
                upstreamRes.on('data', (chunk) => res.write(chunk));
                upstreamRes.on('end', () => {
                    if (upstreamRes.trailers && Object.keys(upstreamRes.trailers).length > 0) {
                        res.addTrailers(upstreamRes.trailers);
                    }
                    res.end();
                });
            }
        );
        upstreamReq.on('error', (err) => {
            if (!res.headersSent) res.writeHead(502);
            res.end(err.message);
        });
        req.pipe(upstreamReq);
    };

    const server = secure ? https.createServer(generateSelfSignedCert(hostname), onRequest) : http.createServer(onRequest);

    server.on('connection', (soc) => {
        sockets.add(soc);
        soc.on('close', () => sockets.delete(soc));
    });
    if (secure) {
        server.on('secureConnection', (soc) => {
            sockets.add(soc);
            soc.on('close', () => sockets.delete(soc));
        });
    }

    server.on('connect', (req, clientSocket, head) => {
        clientSocket.allowHalfOpen = false;
        records.push({
            kind: 'connect',
            authority: req.url,
            proxyAuth: req.headers['proxy-authorization'] || null,
            sni: clientSocket.servername || null
        });
        const [targetHost, targetPort] = req.url.split(':');
        const serverSocket = net.connect(Number(targetPort) || 443, targetHost, () => {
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

    server.on('upgrade', (req, clientSocket, head) => {
        records.push({
            kind: 'upgrade',
            rawUrl: req.url,
            hostHeader: req.headers.host,
            sni: clientSocket.servername || null
        });
        const parsed = new URL(req.url);
        const upstreamSocket = net.connect(Number(parsed.port) || 80, parsed.hostname, () => {
            const lines = [`${req.method} ${parsed.pathname + parsed.search} HTTP/1.1`];
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
                const k = req.rawHeaders[i];
                if (/^proxy-/i.test(k)) continue;
                lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
            }
            upstreamSocket.write(lines.join('\r\n') + '\r\n\r\n');
            if (head?.length) upstreamSocket.write(head);
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
        });
        upstreamSocket.on('error', () => clientSocket.destroy());
        upstreamSocket.on('close', () => clientSocket.destroy());
        clientSocket.on('error', () => upstreamSocket.destroy());
        clientSocket.on('close', () => upstreamSocket.destroy());
    });

    const port = await listen0(server);
    const close = async () => {
        sockets.forEach((s) => s.destroy());
        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
    };
    return { server, port, records, close };
}

function sendHttpViaCheckoutProxy(proxyPort, targetUrl, { headers = {}, method = 'GET', body = null } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const req = http.request(
            {
                host: '127.0.0.1',
                port: proxyPort,
                method,
                path: targetUrl,
                headers: {
                    Host: u.host,
                    ...headers
                }
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () =>
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        trailers: res.trailers,
                        body: Buffer.concat(chunks).toString('utf8')
                    })
                );
            }
        );
        req.on('error', reject);
        if (body !== null) {
            if (headers.Expect === '100-continue') {
                req.once('continue', () => req.end(body));
            } else {
                req.end(body);
            }
        } else {
            req.end();
        }
    });
}

async function sendHttpsViaCheckoutProxy(proxyPort, hostname, path = '/', { headers = {} } = {}) {
    const connectSocket = await new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'CONNECT',
            path: `${hostname}:443`
        });
        req.on('connect', (res, socket) => resolve(socket));
        req.on('error', reject);
        req.end();
    });

    const tlsSocket = tls.connect({
        socket: connectSocket,
        servername: hostname,
        rejectUnauthorized: false
    });
    await new Promise((resolve, reject) => {
        tlsSocket.once('secureConnect', resolve);
        tlsSocket.once('error', reject);
    });

    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: hostname,
                port: 443,
                path,
                method: 'GET',
                headers: { Host: hostname, Connection: 'close', ...headers },
                createConnection: () => tlsSocket
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () =>
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8')
                    })
                );
            }
        );
        req.on('error', reject);
        req.end();
    });
}

describe('HTTP/HTTPS targets over HTTP/HTTPS upstream proxies (CustomHttpProxyAgent & CustomHttpsProxyAgent)', () => {
    const HTTP_PROXY_HOST = 'fake-http-proxy.r-local.test';
    const HTTPS_PROXY_HOST = 'fake-https-proxy.r-local.test';

    let httpUpstreamProxy;
    let httpsUpstreamProxy;
    let httpTarget;
    let httpTargetPort;
    let httpsTarget;
    let httpsTargetPort;
    let started;
    let checkoutProxyPort;
    let lookupSpy;

    beforeAll(async () => {
        const { key, cert, keyIdentifier } = generateRootCA();
        loadRootCA(key, cert, keyIdentifier);

        httpUpstreamProxy = await startForwardProxy({ secure: false, hostname: HTTP_PROXY_HOST });
        httpsUpstreamProxy = await startForwardProxy({ secure: true, hostname: HTTPS_PROXY_HOST });

        const targetHandler = (proto) => (req, res) => {
            if (req.url === '/trailers') {
                res.writeHead(200, {
                    'Content-Type': 'text/plain',
                    Trailer: 'X-Upstream-Checksum',
                    'Transfer-Encoding': 'chunked'
                });
                res.write('chunk-a|');
                res.write('chunk-b');
                res.addTrailers({ 'X-Upstream-Checksum': 'sha256-ok' });
                res.end();
                return;
            }
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
                res.end(
                    JSON.stringify({
                        proto,
                        method: req.method,
                        url: req.url,
                        hostHeader: req.headers.host,
                        body: Buffer.concat(chunks).toString('utf8')
                    })
                );
            });
        };

        httpTarget = http.createServer(targetHandler('http'));
        httpTarget.on('upgrade', (req, socket) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n' + 'Upgrade: websocket\r\n' + 'Connection: Upgrade\r\n\r\n');
            socket.once('data', (buf) => {
                socket.end(`ws-http:${req.headers.host}:${buf.toString('utf8')}`);
            });
        });
        httpTargetPort = await listen0(httpTarget);

        httpsTarget = https.createServer(generateSelfSignedCert('https-origin.internal'), targetHandler('https'));
        httpsTarget.on('upgrade', (req, socket) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n' + 'Upgrade: websocket\r\n' + 'Connection: Upgrade\r\n\r\n');
            socket.once('data', (buf) => {
                socket.end(`ws-https:${req.headers.host}:${buf.toString('utf8')}`);
            });
        });
        httpsTargetPort = await listen0(httpsTarget);

        const profile = {
            name: 'matrix-upstream-proxy-test',
            proxy: {
                proxyUrl: '',
                hostUsingProxy: [],
                hostBypassProxy: [],
                httpFixedRule: {
                    // 1. HTTP -> HTTP proxy (with auth)
                    'http-via-http.test:80': {
                        target: `http://127.0.0.1:${httpTargetPort}`,
                        customizedProxy: `http://user%40corp:p%3Ass@${HTTP_PROXY_HOST}:${httpUpstreamProxy.port}`
                    },
                    // 2. HTTP -> HTTPS proxy (with keepHostHeader: true & auth)
                    'http-via-https-keephost.test:80': {
                        target: `http://127.0.0.1:${httpTargetPort}`,
                        keepHostHeader: true,
                        customizedProxy: `https://tlsuser:tlspass@${HTTPS_PROXY_HOST}:${httpsUpstreamProxy.port}`
                    },
                    // 3. HTTP -> HTTP proxy with hackRequest rewriting Host header
                    'http-hack-host.test:80': {
                        target: `http://127.0.0.1:${httpTargetPort}`,
                        customizedProxy: `http://${HTTP_PROXY_HOST}:${httpUpstreamProxy.port}`,
                        hackRequest: [
                            (opts) => {
                                opts.headers.host = 'hacked-virtual-host.relax.test';
                                return opts;
                            }
                        ]
                    }
                },
                httpsFixedRule: {
                    // 4. HTTPS -> HTTP proxy (with auth)
                    'https-via-http.test:443': {
                        target: `https://127.0.0.1:${httpsTargetPort}`,
                        keepHostHeader: true,
                        customizedProxy: `http://huser:hpass@${HTTP_PROXY_HOST}:${httpUpstreamProxy.port}`
                    },
                    // 5. HTTPS -> HTTPS proxy (self-signed TLS proxy + SNI + CONNECT tunnel)
                    'https-via-https.test:443': {
                        target: `https://127.0.0.1:${httpsTargetPort}`,
                        keepHostHeader: true,
                        customizedProxy: `https://${HTTPS_PROXY_HOST}:${httpsUpstreamProxy.port}`
                    }
                }
            }
        };

        clearDnsCache();
        const startServers = getStartServers(
            () => {},
            () => {}
        );
        started = await startServers('127.0.0.1', [0], profile);
        checkoutProxyPort = started.startedHttpServer.address().port;
    });

    beforeEach(() => {
        const realLookup = dns.lookup;
        lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((hostname, options, cb) => {
            const callback = typeof options === 'function' ? options : cb;
            const opts = typeof options === 'object' && options !== null ? options : {};
            if (hostname === HTTP_PROXY_HOST || hostname === HTTPS_PROXY_HOST) {
                setImmediate(() => {
                    if (opts.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
                    else callback(null, '127.0.0.1', 4);
                });
                return;
            }
            return realLookup(hostname, options, cb);
        });
    });

    afterAll(async () => {
        clearAgentCache();
        httpTarget?.closeAllConnections?.();
        httpsTarget?.closeAllConnections?.();
        if (httpTarget) await new Promise((r) => httpTarget.close(r));
        if (httpsTarget) await new Promise((r) => httpsTarget.close(r));
        if (httpUpstreamProxy) await httpUpstreamProxy.close();
        if (httpsUpstreamProxy) await httpsUpstreamProxy.close();
        if (started?.startedHttpServer) await new Promise((r) => started.startedHttpServer.shutdown(r));
    });

    test('1. HTTP target over HTTP proxy: forwards absolute-URI, decoded Basic auth, double-slash & "://" query paths, and Expect: 100-continue', async () => {
        const pathWithEdgeCases = '//double/slash?next=https://run.relax.com/run&x=1';
        const res = await sendHttpViaCheckoutProxy(checkoutProxyPort, `http://http-via-http.test${pathWithEdgeCases}`, {
            method: 'POST',
            headers: { Expect: '100-continue', 'Content-Type': 'text/plain' },
            body: 'expect-payload-ok'
        });

        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data).toEqual({
            proto: 'http',
            method: 'POST',
            url: pathWithEdgeCases,
            hostHeader: `127.0.0.1:${httpTargetPort}`,
            body: 'expect-payload-ok'
        });

        const expectedAuth = `Basic ${Buffer.from('user@corp:p:ss').toString('base64')}`;
        const proxyRecord = httpUpstreamProxy.records.find(
            (r) => r.kind === 'request' && r.rawUrl === `http://127.0.0.1:${httpTargetPort}${pathWithEdgeCases}`
        );
        expect(proxyRecord).toBeDefined();
        expect(proxyRecord.proxyAuth).toBe(expectedAuth);
    });

    test('2. HTTP target over HTTPS proxy (with keepHostHeader: true): preserves mismatched Host header, sends TLS SNI, and authenticates', async () => {
        const res = await sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-via-https-keephost.test/keep-host-check');

        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data).toEqual({
            proto: 'http',
            method: 'GET',
            url: '/keep-host-check',
            hostHeader: 'http-via-https-keephost.test',
            body: ''
        });

        const expectedAuth = `Basic ${Buffer.from('tlsuser:tlspass').toString('base64')}`;
        const proxyRecord = httpsUpstreamProxy.records.find(
            (r) => r.kind === 'request' && r.rawUrl === `http://127.0.0.1:${httpTargetPort}/keep-host-check`
        );
        expect(proxyRecord).toBeDefined();
        expect(proxyRecord.hostHeader).toBe('http-via-https-keephost.test');
        expect(proxyRecord.sni).toBe(HTTPS_PROXY_HOST);
        expect(proxyRecord.proxyAuth).toBe(expectedAuth);
    });

    test('3. HTTP target over HTTP proxy with hackRequest Host rewrite and chunked Trailers', async () => {
        const hackedRes = await sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-hack-host.test/check-hack');
        expect(hackedRes.statusCode).toBe(200);
        expect(JSON.parse(hackedRes.body).hostHeader).toBe('hacked-virtual-host.relax.test');

        const trailerRes = await sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-hack-host.test/trailers');
        expect(trailerRes.statusCode).toBe(200);
        expect(trailerRes.body).toBe('chunk-a|chunk-b');
        expect(trailerRes.trailers['x-upstream-checksum']).toBe('sha256-ok');
    });

    test('4. HTTPS target over HTTP proxy: tunnels via CONNECT with Proxy-Authorization', async () => {
        const res = await sendHttpsViaCheckoutProxy(checkoutProxyPort, 'https-via-http.test', '/secure-via-http-proxy');
        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data).toEqual({
            proto: 'https',
            method: 'GET',
            url: '/secure-via-http-proxy',
            hostHeader: 'https-via-http.test',
            body: ''
        });

        const expectedAuth = `Basic ${Buffer.from('huser:hpass').toString('base64')}`;
        const connectRecord = httpUpstreamProxy.records.find(
            (r) => r.kind === 'connect' && r.authority === `127.0.0.1:${httpsTargetPort}`
        );
        expect(connectRecord).toBeDefined();
        expect(connectRecord.proxyAuth).toBe(expectedAuth);
    });

    test('5. HTTPS target over HTTPS proxy: TLS-in-TLS CONNECT tunnel with SNI and self-signed proxy cert', async () => {
        const res = await sendHttpsViaCheckoutProxy(checkoutProxyPort, 'https-via-https.test', '/secure-via-https-proxy');
        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data).toEqual({
            proto: 'https',
            method: 'GET',
            url: '/secure-via-https-proxy',
            hostHeader: 'https-via-https.test',
            body: ''
        });

        const connectRecord = httpsUpstreamProxy.records.find(
            (r) => r.kind === 'connect' && r.authority === `127.0.0.1:${httpsTargetPort}`
        );
        expect(connectRecord).toBeDefined();
        expect(connectRecord.sni).toBe(HTTPS_PROXY_HOST);
    });

    test('6. WebSocket Upgrade (ws:// and wss://) works through upstream proxy agents', async () => {
        // ws:// via HTTP proxy (CustomHttpProxyAgent)
        const wsPayload = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: checkoutProxyPort,
                method: 'GET',
                path: 'http://http-hack-host.test/ws-endpoint',
                headers: {
                    Host: 'http-hack-host.test',
                    Connection: 'Upgrade',
                    Upgrade: 'websocket'
                }
            });
            req.on('upgrade', (res, socket, head) => {
                const chunks = head?.length ? [head] : [];
                socket.on('data', (c) => chunks.push(c));
                socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                socket.write('ping-ws');
            });
            req.on('error', reject);
            req.end();
        });
        expect(wsPayload).toBe(`ws-http:127.0.0.1:${httpTargetPort}:ping-ws`);

        // wss:// via HTTPS proxy (CustomHttpsProxyAgent)
        const connectSocket = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: checkoutProxyPort,
                method: 'CONNECT',
                path: 'https-via-https.test:443'
            });
            req.on('connect', (res, socket) => resolve(socket));
            req.on('error', reject);
            req.end();
        });
        const tlsSocket = tls.connect({
            socket: connectSocket,
            servername: 'https-via-https.test',
            rejectUnauthorized: false
        });
        await new Promise((resolve, reject) => {
            tlsSocket.once('secureConnect', resolve);
            tlsSocket.once('error', reject);
        });
        const wssRaw = await new Promise((resolve, reject) => {
            const chunks = [];
            tlsSocket.on('data', (c) => {
                chunks.push(c);
                const str = Buffer.concat(chunks).toString('utf8');
                if (str.includes('\r\n\r\n') && !str.includes('ws-https:')) {
                    tlsSocket.write('ping-wss');
                }
            });
            tlsSocket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            tlsSocket.on('error', reject);
            tlsSocket.write(
                'GET /wss-endpoint HTTP/1.1\r\n' +
                    'Host: https-via-https.test\r\n' +
                    'Connection: Upgrade\r\n' +
                    'Upgrade: websocket\r\n\r\n'
            );
        });
        expect(wssRaw).toContain('101 Switching Protocols');
        expect(wssRaw).toContain('ws-https:https-via-https.test:ping-wss');
    });

    test('7. DNS cache deduplicates lookups for both HTTP and HTTPS upstream proxy hostnames across concurrent and repeated requests', async () => {
        clearDnsCache();
        clearAgentCache();

        await Promise.all([
            ...Array.from({ length: 4 }, () =>
                sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-hack-host.test/dns-burst')
            ),
            ...Array.from({ length: 4 }, () => sendHttpsViaCheckoutProxy(checkoutProxyPort, 'https-via-http.test', '/dns-burst')),
            ...Array.from({ length: 4 }, () =>
                sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-via-https-keephost.test/dns-burst')
            ),
            ...Array.from({ length: 4 }, () => sendHttpsViaCheckoutProxy(checkoutProxyPort, 'https-via-https.test', '/dns-burst'))
        ]);

        // Second sequential wave still hits cached DNS answers.
        await sendHttpViaCheckoutProxy(checkoutProxyPort, 'http://http-hack-host.test/dns-followup');
        await sendHttpsViaCheckoutProxy(checkoutProxyPort, 'https-via-https.test', '/dns-followup');

        const httpProxyLookups = lookupSpy.mock.calls.filter(([h]) => h === HTTP_PROXY_HOST);
        const httpsProxyLookups = lookupSpy.mock.calls.filter(([h]) => h === HTTPS_PROXY_HOST);
        expect(httpProxyLookups).toHaveLength(1);
        expect(httpsProxyLookups).toHaveLength(1);
    });
});
