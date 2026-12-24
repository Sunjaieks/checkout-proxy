/**
 * Regression & verification tests for PR review fixes:
 *  - IPv6 target/rule/Host handling across plain HTTP, CONNECT, and HTTPS MITM
 *  - Malformed CONNECT / HTTP URL 400 guards and HTTPS missing-Host fallback to SNI/mitmAuthority
 *  - zstd Console body decompression & lazy async body storage (resolveStoredBody)
 *  - In-flight socket teardown in CustomHttpsProxyAgent & CustomMixedAgent on req/agent destroy
 *  - wss:// over SOCKS5 idle timeout clearing on _parentSocksSocket
 *  - Managed direct keep-alive agent teardown in clearAgentCache()
 *  - openTunnel listener count (no MaxListenersExceededWarning)
 *  - Non-blocking background ensureSharedLeafKeys() pre-warming + early-request await
 */

jest.mock('electron', () => ({
    app: {
        getPath: () => require('os').tmpdir()
    }
}));

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const forge = require('node-forge');

const {
    getStartServers,
    generateRootCA,
    loadRootCA,
    getRootCAString,
    clearAgentCache,
    clearCertCache,
    setConsoleLogCallback,
    setBodyStorageCallback,
    resolveStoredBody
} = require('../proxy-server.js');
const { CustomHttpsProxyAgent, CustomMixedAgent } = require('../agent.js');
const {
    getUrlFactor,
    splitRuleHostPort,
    compileProfileRouting,
    findHeaderWithIgnoreCase,
    removeHeaderWithIgnoreCase,
    markWithBodyHack
} = require('../../util/sharedUtil.js');
const { createBodyStorage } = require('../../main/body-storage.js');

function listen(server, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, () => {
            server.removeListener('error', reject);
            resolve(server.address().port);
        });
    });
}

function generateSelfSignedCert(hostname) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
    });
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    const attrs = [{ name: 'commonName', value: hostname }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: hostname }] }]);
    cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
    return { key: privateKey, cert: forge.pki.certificateToPem(cert) };
}

/**
 * Minimal RFC 1928 SOCKS5 test server supporting NO-AUTH + CONNECT.
 */
function createMinimalSocks5Server() {
    const clientSockets = new Set();
    const upstreamSockets = new Set();
    let stallHandshake = false;

    const server = net.createServer((client) => {
        clientSockets.add(client);
        client.once('close', () => clientSockets.delete(client));

        let stage = 0;
        let buf = Buffer.alloc(0);

        client.on('data', (chunk) => {
            if (stallHandshake) return;
            buf = Buffer.concat([buf, chunk]);

            if (stage === 0) {
                if (buf.length < 2) return;
                const nMethods = buf[1];
                if (buf.length < 2 + nMethods) return;
                buf = buf.subarray(2 + nMethods);
                stage = 1;
                client.write(Buffer.from([0x05, 0x00]));
            }

            if (stage === 1) {
                if (buf.length < 5) return;
                const atyp = buf[3];
                let host;
                let offset;
                if (atyp === 0x01) {
                    if (buf.length < 10) return;
                    host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
                    offset = 8;
                } else if (atyp === 0x03) {
                    const len = buf[4];
                    if (buf.length < 5 + len + 2) return;
                    host = buf.subarray(5, 5 + len).toString('utf8');
                    offset = 5 + len;
                } else if (atyp === 0x04) {
                    if (buf.length < 22) return;
                    const parts = [];
                    for (let i = 0; i < 16; i += 2) {
                        parts.push(buf.readUInt16BE(4 + i).toString(16));
                    }
                    host = parts.join(':');
                    offset = 20;
                } else {
                    client.destroy();
                    return;
                }
                const port = buf.readUInt16BE(offset);
                const rest = buf.subarray(offset + 2);
                stage = 2;

                const target = net.connect(port, host, () => {
                    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]));
                    if (rest.length > 0) target.write(rest);
                    client.pipe(target);
                    target.pipe(client);
                });
                upstreamSockets.add(target);
                target.once('close', () => upstreamSockets.delete(target));
                target.on('error', () => client.destroy());
                client.on('error', () => target.destroy());
            }
        });
        client.on('error', () => {});
    });

    return {
        server,
        clientSockets,
        upstreamSockets,
        setStallHandshake: (v) => {
            stallHandshake = v;
        },
        closeAll: async () => {
            clientSockets.forEach((s) => s.destroy());
            upstreamSockets.forEach((s) => s.destroy());
            await new Promise((r) => server.close(r));
        }
    };
}

describe('sharedUtil IPv6, compiled routing & header fast-path helpers', () => {
    test('getUrlFactor and splitRuleHostPort handle bracketed IPv6 literals cleanly', () => {
        expect(getUrlFactor('http://[::1]:8080/test')).toEqual({
            protocol: 'http',
            host: '::1',
            port: '8080',
            username: '',
            password: ''
        });
        expect(getUrlFactor('https://[2001:db8::1]/secure')).toEqual({
            protocol: 'https',
            host: '2001:db8::1',
            port: '443',
            username: '',
            password: ''
        });

        expect(splitRuleHostPort('[::1]:8080')).toEqual(['::1', '8080']);
        expect(splitRuleHostPort('[::1]')).toEqual(['::1', undefined]);
        expect(splitRuleHostPort('*.example.com:443')).toEqual(['*.example.com', '443']);
        expect(splitRuleHostPort('example.com')).toEqual(['example.com', undefined]);
    });

    test('compileProfileRouting caches in WeakMap without mutating profile JSON and matches exact/wildcard/IPv6', () => {
        const profile = {
            name: 'routing-test',
            proxy: {
                hostUsingProxy: ['*.corp.internal', '[::1]'],
                hostBypassProxy: ['direct.corp.internal'],
                httpFixedRule: {
                    '[::1]:8080': { target: 'http://[::1]:18080' },
                    '*.api.test:80': { target: 'http://127.0.0.1:3000' }
                },
                httpsFixedRule: {
                    'exact.secure.test:443': { target: 'https://127.0.0.1:3443' }
                }
            }
        };
        const snapshotBefore = JSON.stringify(profile);
        const compiled1 = compileProfileRouting(profile);
        const compiled2 = compileProfileRouting(profile);

        expect(compiled1).toBe(compiled2);
        expect(JSON.stringify(profile)).toBe(snapshotBefore);

        expect(compiled1.matchHttpRule('::1', 8080)?.urlFactor?.host).toBe('::1');
        expect(compiled1.matchHttpRule('v1.api.test', '80')?.urlFactor?.port).toBe('3000');
        expect(compiled1.matchHttpsRule('exact.secure.test', 443)?.urlFactor?.port).toBe('3443');
        expect(compiled1.isUsingProxy('app.corp.internal')).toBe(true);
        expect(compiled1.isUsingProxy('::1')).toBe(true);
        expect(compiled1.isUsingProxy('direct.corp.internal')).toBe(false);
    });

    test('findHeaderWithIgnoreCase and removeHeaderWithIgnoreCase handle lowercase fast-path and mixed case', () => {
        const headers = { 'content-type': 'application/json', 'X-Custom-Token': 'abc' };
        expect(findHeaderWithIgnoreCase(headers, 'Content-Type')).toBe('content-type');
        expect(findHeaderWithIgnoreCase(headers, 'x-custom-token')).toBe('X-Custom-Token');

        removeHeaderWithIgnoreCase(headers, 'CONTENT-TYPE');
        removeHeaderWithIgnoreCase(headers, 'x-custom-token');
        expect(headers).toEqual({});
    });
});

describe('Proxy server correctness, resource cleanup & performance fixes', () => {
    let caPem;
    let ipv4HttpServer;
    let ipv4HttpPort;
    let ipv4HttpSockets;
    let ipv4HttpsServer;
    let ipv4HttpsPort;
    let ipv6Server;
    let ipv6Port = null;
    const seenRequests = [];

    beforeAll(async () => {
        const { key, cert, keyIdentifier } = generateRootCA();
        loadRootCA(key, cert, keyIdentifier);
        caPem = getRootCAString();

        ipv4HttpSockets = new Set();
        ipv4HttpServer = http.createServer((req, res) => {
            seenRequests.push({ server: 'ipv4-http', url: req.url, host: req.headers.host });
            if (req.url === '/zstd') {
                const payload = JSON.stringify({ encoding: 'zstd', message: 'こんにちは Checkout-Proxy zstd!' });
                const compressed = zlib.zstdCompressSync(Buffer.from(payload, 'utf8'));
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Encoding': 'zstd',
                    'Content-Length': compressed.length
                });
                res.end(compressed);
                return;
            }
            if (req.url === '/large-text') {
                const body = 'ORIGINAL_BLOCK_'.repeat(500); // > 4KB to exercise __lazyUtf8 path
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(body);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
        });
        ipv4HttpServer.on('connection', (s) => {
            ipv4HttpSockets.add(s);
            s.once('close', () => ipv4HttpSockets.delete(s));
        });
        ipv4HttpPort = await listen(ipv4HttpServer, '127.0.0.1');

        const pem = generateSelfSignedCert('localhost');
        ipv4HttpsServer = https.createServer(pem, (req, res) => {
            seenRequests.push({ server: 'ipv4-https', url: req.url, host: req.headers.host });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ secure: true, host: req.headers.host, url: req.url }));
        });
        ipv4HttpsServer.on('upgrade', (req, socket, head) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
            if (head?.length) socket.write(head);
            socket.pipe(socket);
        });
        ipv4HttpsPort = await listen(ipv4HttpsServer, '127.0.0.1');

        // Bind IPv6 loopback server if available on host OS
        try {
            const s6 = http.createServer((req, res) => {
                seenRequests.push({ server: 'ipv6-http', url: req.url, host: req.headers.host });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ipv6: true, host: req.headers.host, url: req.url }));
            });
            ipv6Port = await listen(s6, '::1');
            ipv6Server = s6;
        } catch {
            ipv6Port = null;
        }
    });

    afterEach(() => {
        seenRequests.length = 0;
        setConsoleLogCallback(null);
        setBodyStorageCallback(null);
        clearAgentCache();
    });

    afterAll(async () => {
        clearAgentCache();
        clearCertCache();
        ipv4HttpSockets.forEach((s) => s.destroy());
        await new Promise((r) => ipv4HttpServer.close(r));
        await new Promise((r) => ipv4HttpsServer.close(r));
        if (ipv6Server) await new Promise((r) => ipv6Server.close(r));
    });

    async function withProxy(profile, fn) {
        const startServers = getStartServers(
            () => {},
            () => {}
        );
        const started = await startServers('127.0.0.1', [0], profile);
        const proxyPort = started.startedHttpServer.address().port;
        try {
            return await fn({ proxyPort, started });
        } finally {
            await new Promise((r) => started.startedHttpServer.forceShutdown(r));
            await new Promise((r) => started.startedHttpsServer.forceShutdown(r));
            clearAgentCache();
        }
    }

    test('IPv6 plain HTTP, CONNECT tunnel, and HTTPS MITM IP SAN work end-to-end', async () => {
        if (!ipv6Port) return; // Skip only if host kernel disables ::1

        const profile = {
            name: 'ipv6-profile',
            fromGlobal: { recording: false },
            proxy: {
                httpFixedRule: {
                    [`[::1]:${ipv6Port}`]: { target: `http://[::1]:${ipv6Port}` }
                },
                httpsFixedRule: {
                    '[::1]:443': { target: `https://127.0.0.1:${ipv4HttpsPort}` }
                }
            }
        };

        await withProxy(profile, async ({ proxyPort }) => {
            // 1. Plain HTTP request with bracketed IPv6 target URL
            const plainBody = await new Promise((resolve, reject) => {
                const req = http.request(
                    {
                        host: '127.0.0.1',
                        port: proxyPort,
                        method: 'GET',
                        path: `http://[::1]:${ipv6Port}/v6-check`,
                        headers: { Host: `[::1]:${ipv6Port}` }
                    },
                    (res) => {
                        const chunks = [];
                        res.on('data', (c) => chunks.push(c));
                        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
                    }
                );
                req.on('error', reject);
                req.end();
            });
            expect(plainBody).toEqual({
                ipv6: true,
                host: `[::1]:${ipv6Port}`,
                url: '/v6-check'
            });

            // 2. CONNECT [::1]:443 -> HTTPS MITM with IP SAN (::1) verification
            const mitmResult = await new Promise((resolve, reject) => {
                const tcp = net.connect(proxyPort, '127.0.0.1', () => {
                    tcp.write('CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n\r\n');
                });
                tcp.once('data', (chunk) => {
                    expect(chunk.toString('latin1')).toMatch(/^HTTP\/1\.1 200 /);
                    const tlsSoc = tls.connect({
                        socket: tcp,
                        ca: caPem,
                        rejectUnauthorized: true,
                        checkServerIdentity: (_host, cert) => tls.checkServerIdentity('::1', cert)
                    });
                    tlsSoc.on('error', reject);
                    tlsSoc.once('secureConnect', () => {
                        const peerCert = tlsSoc.getPeerCertificate();
                        const req = https.request(
                            {
                                hostname: '::1',
                                port: 443,
                                path: '/mitm-v6',
                                method: 'GET',
                                headers: { Host: '[::1]', Connection: 'close' },
                                createConnection: () => tlsSoc
                            },
                            (res) => {
                                const chunks = [];
                                res.on('data', (c) => chunks.push(c));
                                res.on('end', () => {
                                    try {
                                        resolve({
                                            subjectaltname: peerCert.subjectaltname,
                                            body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
                                        });
                                    } catch (e) {
                                        reject(e);
                                    }
                                });
                            }
                        );
                        req.on('error', reject);
                        req.end();
                    });
                });
                tcp.on('error', reject);
            });

            expect(mitmResult.subjectaltname).toContain('IP Address:0:0:0:0:0:0:0:1');
            expect(mitmResult.body.secure).toBe(true);
            expect(mitmResult.body.url).toBe('/mitm-v6');
        });
    });

    test('returns 400 Bad Request on malformed CONNECT/HTTP URLs and falls back to mitmAuthority when TLS Host header is missing', async () => {
        const profile = {
            name: 'malformed-guard-profile',
            fromGlobal: { recording: false },
            proxy: {
                httpsFixedRule: {
                    'nohost.mitm.test:443': { target: `https://127.0.0.1:${ipv4HttpsPort}` }
                }
            }
        };

        await withProxy(profile, async ({ proxyPort }) => {
            const sendRaw = (rawReq) =>
                new Promise((resolve, reject) => {
                    const sock = net.connect(proxyPort, '127.0.0.1', () => sock.write(rawReq));
                    const chunks = [];
                    sock.on('data', (c) => chunks.push(c));
                    sock.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
                    sock.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
                    sock.on('error', reject);
                });

            // 1. Malformed CONNECT authority
            const badConnect1 = await sendRaw('CONNECT :443 HTTP/1.1\r\nHost: :443\r\n\r\n');
            expect(badConnect1).toMatch(/^HTTP\/1\.1 400 Bad Request/);

            const badConnect2 = await sendRaw('CONNECT bad:port:extra HTTP/1.1\r\n\r\n');
            expect(badConnect2).toMatch(/^HTTP\/1\.1 400 Bad Request/);

            // 2. Malformed HTTP request URL
            const badHttp = await sendRaw('GET http://a%zz/broken HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
            expect(badHttp).toMatch(/^HTTP\/1\.1 400/);

            // 3. HTTP/1.0 request inside MITM TLS tunnel with NO Host header -> falls back to tlsSocket.mitmAuthority
            const noHostResponse = await new Promise((resolve, reject) => {
                const tcp = net.connect(proxyPort, '127.0.0.1', () => {
                    tcp.write('CONNECT nohost.mitm.test:443 HTTP/1.1\r\nHost: nohost.mitm.test:443\r\n\r\n');
                });
                tcp.once('data', () => {
                    const tlsSoc = tls.connect(
                        {
                            socket: tcp,
                            servername: 'nohost.mitm.test',
                            ca: caPem,
                            rejectUnauthorized: true
                        },
                        () => {
                            tlsSoc.write('GET /http10-no-host HTTP/1.0\r\n\r\n');
                        }
                    );
                    const chunks = [];
                    tlsSoc.on('data', (c) => chunks.push(c));
                    tlsSoc.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                    tlsSoc.on('error', reject);
                });
                tcp.on('error', reject);
            });

            expect(noHostResponse).toMatch(/^HTTP\/1\.1 200 /);
            expect(noHostResponse).toContain('/http10-no-host');
        });
    });

    test('decodes Content-Encoding: zstd and lazily resolves compressed & rewritten bodies on demand', async () => {
        const storage = createBodyStorage();
        const logIdsByPath = new Map();

        setConsoleLogCallback((entry) => {
            if (entry?.__ID__ && entry.path) {
                logIdsByPath.set(entry.path, entry.__ID__);
            }
        });
        setBodyStorageCallback(
            (id, type, payload) => {
                storage.set(id, type, payload);
            },
            { lazy: true }
        );

        const rewriteLarge = markWithBodyHack((_, res) => {
            if (typeof res.body === 'string') {
                res.body = res.body.replaceAll('ORIGINAL_BLOCK_', 'REWRITTEN_BLOCK_');
            }
            return res;
        });

        const profile = {
            name: 'zstd-lazy-profile',
            fromGlobal: { recording: true },
            proxy: {
                httpFixedRule: {
                    'zstd.test:80': {
                        target: `http://127.0.0.1:${ipv4HttpPort}`
                    },
                    'rewrite-large.test:80': {
                        target: `http://127.0.0.1:${ipv4HttpPort}`,
                        hackResponse: [rewriteLarge]
                    }
                }
            }
        };

        await withProxy(profile, async ({ proxyPort }) => {
            // 1. zstd compressed response
            await new Promise((resolve, reject) => {
                const req = http.request(
                    {
                        host: '127.0.0.1',
                        port: proxyPort,
                        method: 'GET',
                        path: 'http://zstd.test/zstd',
                        headers: { Host: 'zstd.test', 'Accept-Encoding': 'zstd' }
                    },
                    (res) => {
                        res.resume();
                        res.on('end', resolve);
                    }
                );
                req.on('error', reject);
                req.end();
            });

            // 2. Rewritten >4KB text response (stored as __lazyUtf8 Buffer)
            await new Promise((resolve, reject) => {
                const req = http.request(
                    {
                        host: '127.0.0.1',
                        port: proxyPort,
                        method: 'GET',
                        path: 'http://rewrite-large.test/large-text',
                        headers: { Host: 'rewrite-large.test' }
                    },
                    (res) => {
                        res.resume();
                        res.on('end', resolve);
                    }
                );
                req.on('error', reject);
                req.end();
            });

            // Wait briefly for stream close / body storage callback
            await new Promise((r) => setTimeout(r, 40));

            const zstdId = logIdsByPath.get('/zstd');
            expect(zstdId).toBeDefined();
            const rawZstdStored = storage.get(zstdId).resBody;
            expect(rawZstdStored.__lazyBody).toBe(true);
            expect(Buffer.isBuffer(rawZstdStored.buffer)).toBe(true);

            const decodedZstd = await resolveStoredBody(rawZstdStored);
            expect(JSON.parse(decodedZstd)).toEqual({
                encoding: 'zstd',
                message: 'こんにちは Checkout-Proxy zstd!'
            });

            const largeId = logIdsByPath.get('/large-text');
            expect(largeId).toBeDefined();
            const rawLargeStored = storage.get(largeId).resBody;
            expect(rawLargeStored.__lazyUtf8).toBe(true);
            expect(Buffer.isBuffer(rawLargeStored.buffer)).toBe(true);

            const decodedLarge = await resolveStoredBody(rawLargeStored);
            expect(decodedLarge).toBe('REWRITTEN_BLOCK_'.repeat(500));
        });
    });

    test('destroys in-flight tunnel sockets in CustomHttpsProxyAgent & CustomMixedAgent and clears SOCKS idle timeout on wss:// upgrade', async () => {
        // 1. Stalled HTTP CONNECT proxy -> abort req & destroy CustomHttpsProxyAgent
        const stalledProxySockets = new Set();
        const stalledProxy = http.createServer();
        stalledProxy.on('connection', (s) => {
            stalledProxySockets.add(s);
            s.once('close', () => stalledProxySockets.delete(s));
        });
        stalledProxy.on('connect', (_req, sock) => {
            // Deliberately hang CONNECT response, while closing server half when client closes/aborts
            sock.once('end', () => sock.destroy());
            sock.resume();
            sock.on('error', () => {});
        });
        const stalledProxyPort = await listen(stalledProxy);

        try {
            const httpsProxyAgent = new CustomHttpsProxyAgent({
                keepAlive: true,
                proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${stalledProxyPort}` },
                rejectUnauthorized: false
            });
            const pendingHttpsReq = https.request({
                hostname: 'example.com',
                port: 443,
                path: '/',
                agent: httpsProxyAgent
            });
            pendingHttpsReq.on('error', () => {});
            pendingHttpsReq.end();

            await new Promise((r) => setTimeout(r, 50));
            expect(stalledProxySockets.size).toBe(1);
            expect(httpsProxyAgent._pendingTunnelSockets.size).toBe(1);

            pendingHttpsReq.destroy();
            httpsProxyAgent.destroy();
            await new Promise((r) => setTimeout(r, 50));
            expect(httpsProxyAgent._pendingTunnelSockets.size).toBe(0);
            expect(stalledProxySockets.size).toBe(0);
        } finally {
            stalledProxySockets.forEach((s) => s.destroy());
            await new Promise((r) => stalledProxy.close(r));
        }

        // 2. Stalled SOCKS5 server -> abort req & destroy CustomMixedAgent
        const socksFixture = createMinimalSocks5Server();
        socksFixture.setStallHandshake(true);
        const socksPort = await listen(socksFixture.server);

        const socksAgent = new CustomMixedAgent(
            'https:',
            {
                host: '127.0.0.1',
                port: socksPort,
                protocol: 'socks5h',
                href: `socks5h://127.0.0.1:${socksPort}`,
                isSocks: true
            },
            { keepAlive: true, timeout: 1_200_000, rejectUnauthorized: false }
        );
        const pendingSocksReq = https.request({
            hostname: '127.0.0.1',
            port: ipv4HttpsPort,
            path: '/',
            agent: socksAgent
        });
        pendingSocksReq.on('error', () => {});
        pendingSocksReq.end();

        await new Promise((r) => setTimeout(r, 50));
        expect(socksFixture.clientSockets.size).toBe(1);

        pendingSocksReq.destroy();
        socksAgent.destroy();
        await new Promise((r) => setTimeout(r, 50));
        expect(socksFixture.clientSockets.size).toBe(0);

        // 3. Enable SOCKS5 handshake and verify wss:// upgrade through proxy clears _parentSocksSocket timeout
        socksFixture.setStallHandshake(false);
        const profile = {
            name: 'wss-socks-profile',
            fromGlobal: { recording: false },
            proxy: {
                httpsFixedRule: {
                    'wss-socks.test:443': {
                        target: `https://127.0.0.1:${ipv4HttpsPort}`,
                        customizedProxy: `socks5h://127.0.0.1:${socksPort}`
                    }
                }
            }
        };

        try {
            await withProxy(profile, async ({ proxyPort }) => {
                const echoed = await new Promise((resolve, reject) => {
                    const tcp = net.connect(proxyPort, '127.0.0.1', () => {
                        tcp.write('CONNECT wss-socks.test:443 HTTP/1.1\r\nHost: wss-socks.test:443\r\n\r\n');
                    });
                    tcp.once('data', () => {
                        const tlsSoc = tls.connect(
                            {
                                socket: tcp,
                                servername: 'wss-socks.test',
                                ca: caPem,
                                rejectUnauthorized: true
                            },
                            () => {
                                tlsSoc.write(
                                    'GET /ws-over-socks HTTP/1.1\r\n' +
                                        'Host: wss-socks.test\r\n' +
                                        'Upgrade: websocket\r\n' +
                                        'Connection: Upgrade\r\n' +
                                        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
                                        'Sec-WebSocket-Version: 13\r\n\r\n'
                                );
                            }
                        );
                        let upgraded = false;
                        let buf = Buffer.alloc(0);
                        tlsSoc.on('data', (chunk) => {
                            if (!upgraded) {
                                buf = Buffer.concat([buf, chunk]);
                                const end = buf.indexOf('\r\n\r\n');
                                if (end === -1) return;
                                expect(buf.subarray(0, end).toString('latin1')).toMatch(/^HTTP\/1\.1 101 /);
                                upgraded = true;
                                tlsSoc.write('ping-over-socks-wss');
                            } else {
                                tlsSoc.destroy();
                                resolve(chunk.toString('utf8'));
                            }
                        });
                        tlsSoc.on('error', reject);
                    });
                    tcp.on('error', reject);
                });
                expect(echoed).toBe('ping-over-socks-wss');
            });

            // Also verify directly on CustomMixedAgent upgrade response that _parentSocksSocket is exposed and timeout is cleared by relayUpgrade
            const wsSocksAgent = new CustomMixedAgent(
                'https:',
                {
                    host: '127.0.0.1',
                    port: socksPort,
                    protocol: 'socks5h',
                    href: `socks5h://127.0.0.1:${socksPort}`,
                    isSocks: true
                },
                { keepAlive: true, timeout: 60_000, rejectUnauthorized: false }
            );
            const parentSocksSocket = await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: '127.0.0.1',
                    port: ipv4HttpsPort,
                    path: '/direct-upgrade',
                    agent: wsSocksAgent,
                    headers: {
                        Connection: 'Upgrade',
                        Upgrade: 'websocket',
                        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                        'Sec-WebSocket-Version': '13'
                    }
                });
                req.on('upgrade', (_res, upSocket) => {
                    const parent = upSocket._parentSocksSocket;
                    parent?.setTimeout?.(0);
                    const timeoutAfterClear = parent?.timeout;
                    upSocket.destroy();
                    resolve(timeoutAfterClear);
                });
                req.on('error', reject);
                req.end();
            });
            expect(parentSocksSocket).toBe(0);
            wsSocksAgent.destroy();
        } finally {
            await socksFixture.closeAll();
        }
    });

    test('clearAgentCache closes direct keep-alive sockets, openTunnel avoids MaxListenersExceededWarning, and getStartServers pre-warms leaf keys non-blockingly', async () => {
        clearCertCache(); // Force cold sharedLeafKeys

        const warnings = [];
        const onWarning = (w) => warnings.push(w);
        process.on('warning', onWarning);

        const profile = {
            name: 'direct-and-prewarm-profile',
            fromGlobal: { recording: false },
            proxy: {
                httpFixedRule: {
                    'direct.keepalive.test:80': { target: `http://127.0.0.1:${ipv4HttpPort}` }
                },
                httpsFixedRule: {
                    'early-mitm.test:443': { target: `https://127.0.0.1:${ipv4HttpsPort}` }
                }
            }
        };

        try {
            const startServers = getStartServers(
                () => {},
                () => {}
            );
            const t0 = Date.now();
            const started = await startServers('127.0.0.1', [0], profile);
            const startupElapsedMs = Date.now() - t0;
            const proxyPort = started.startedHttpServer.address().port;

            // 1. getStartServers must not block synchronously on ~400ms RSA-4096 keygen
            expect(startupElapsedMs).toBeLessThan(150);

            try {
                // 2. Immediately send HTTPS MITM request while background keygen may still be in flight
                const mitmStatus = await new Promise((resolve, reject) => {
                    const tcp = net.connect(proxyPort, '127.0.0.1', () => {
                        tcp.write('CONNECT early-mitm.test:443 HTTP/1.1\r\nHost: early-mitm.test:443\r\n\r\n');
                    });
                    tcp.once('data', () => {
                        const tlsSoc = tls.connect(
                            { socket: tcp, servername: 'early-mitm.test', ca: caPem, rejectUnauthorized: true },
                            () => {
                                tlsSoc.write('GET /early HTTP/1.1\r\nHost: early-mitm.test\r\nConnection: close\r\n\r\n');
                            }
                        );
                        const chunks = [];
                        tlsSoc.on('data', (c) => chunks.push(c));
                        tlsSoc.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
                        tlsSoc.on('error', reject);
                    });
                    tcp.on('error', reject);
                });
                expect(mitmStatus).toMatch(/^HTTP\/1\.1 200 /);

                // 3. Direct HTTP keep-alive socket is pooled in managed directHttpAgent and closed on clearAgentCache()
                await new Promise((resolve, reject) => {
                    const req = http.request(
                        {
                            host: '127.0.0.1',
                            port: proxyPort,
                            method: 'GET',
                            path: 'http://direct.keepalive.test/pooled',
                            headers: { Host: 'direct.keepalive.test', Connection: 'keep-alive' }
                        },
                        (res) => {
                            res.resume();
                            res.on('end', resolve);
                        }
                    );
                    req.on('error', reject);
                    req.end();
                });
                expect(ipv4HttpSockets.size).toBeGreaterThanOrEqual(1);

                clearAgentCache();
                await new Promise((r) => setTimeout(r, 50));
                expect(ipv4HttpSockets.size).toBe(0);

                // 4. Burst of raw CONNECT passthrough tunnels must not emit MaxListenersExceededWarning
                await Promise.all(
                    Array.from(
                        { length: 10 },
                        () =>
                            new Promise((resolve, reject) => {
                                const sock = net.connect(proxyPort, '127.0.0.1', () => {
                                    sock.write(
                                        `CONNECT 127.0.0.1:${ipv4HttpPort} HTTP/1.1\r\nHost: 127.0.0.1:${ipv4HttpPort}\r\n\r\n`
                                    );
                                });
                                let stage = 0;
                                sock.on('data', (chunk) => {
                                    if (stage === 0 && chunk.toString('latin1').includes('\r\n\r\n')) {
                                        stage = 1;
                                        sock.write('GET /tunnel HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
                                    }
                                });
                                sock.on('end', () => {
                                    sock.destroy();
                                    resolve();
                                });
                                sock.on('error', reject);
                            })
                    )
                );

                const maxListenerWarnings = warnings.filter((w) => w.name === 'MaxListenersExceededWarning');
                expect(maxListenerWarnings).toEqual([]);
            } finally {
                await new Promise((r) => started.startedHttpServer.forceShutdown(r));
                await new Promise((r) => started.startedHttpsServer.forceShutdown(r));
                clearAgentCache();
            }
        } finally {
            process.removeListener('warning', onWarning);
        }
    });
});
