#!/usr/bin/env node
/**
 * Checkout-Proxy Comprehensive Load, Stress & Resource-Leak Benchmark
 *
 * Exercises the real `src/proxy/proxy-server.js` engine end-to-end across:
 *   1. http-keepalive     : Plain HTTP fixed-rule forwarding (streaming pipe path)
 *   2. https-keepalive    : HTTPS MITM interception over reused keep-alive TLS tunnels
 *   3. https-cold-sni     : Multi-host HTTPS MITM burst (dynamic RSA-4096 SNI cert gen + fresh TLS 1.3)
 *   4. upstream-proxy     : HTTPS MITM -> upstream HTTP CONNECT proxy (CustomHttpsProxyAgent pool)
 *   5. body-rewrite-gzip  : Gzip HTML response rewriting (*Body hack + Evidence toolbar injection)
 *   6. recording-overhead : Console recording=false vs recording=true on gzipped responses (event-loop lag)
 *   7. ws-and-tunnel      : Raw CONNECT passthrough + WebSocket (ws://) bidirectional frame relay
 *   8. abort-and-leak     : Multi-wave load + mid-stream client aborts + shutdown socket/memory leak audit
 *
 * Usage:
 *   npm run perf
 *   node --expose-gc ./test/load-test.mjs
 *   node ./test/load-test.mjs --concurrency=64 --requests=2000 --scenario=all
 *   node ./test/load-test.mjs --scenario=body-rewrite-gzip --requests=500 --concurrency=32
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import path from 'node:path';
import crypto from 'node:crypto';
import { register } from 'node:module';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

// Register a lightweight resolve hook so extensionless relative imports in src/
// (e.g. `import ... from '../util/nodeUtil'`) resolve cleanly under plain Node ESM.
const RESOLVER_HOOK = `
export async function resolve(specifier, context, nextResolve) {
    try {
        return await nextResolve(specifier, context);
    } catch (err) {
        if (
            err?.code === 'ERR_MODULE_NOT_FOUND' &&
            (specifier.startsWith('./') || specifier.startsWith('../')) &&
            !specifier.endsWith('.js') &&
            !specifier.endsWith('.json')
        ) {
            return nextResolve(specifier + '.js', context);
        }
        throw err;
    }
}
`;
register(`data:text/javascript,${encodeURIComponent(RESOLVER_HOOK)}`);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Dynamically import real Checkout-Proxy modules after hook registration
const proxyServerMod = await import('../src/proxy/proxy-server.js');
const agentMod = await import('../src/proxy/agent.js');
const sharedUtilMod = await import('../src/util/sharedUtil.js');
const nodeUtilMod = await import('../src/util/nodeUtil.js');
const bodyRewriterMod = await import('../src/proxy/body-rewriter.js');
const bodyStorageMod = await import('../src/main/body-storage.js');
const defaultConfig = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../src/constant/default-config.json'), 'utf8'));

const {
    getStartServers,
    generateRootCA,
    loadRootCA,
    clearAgentCache,
    clearCertCache,
    getRootCAString,
    setConsoleLogCallback,
    setBodyStorageCallback,
    resolveStoredBody,
    setEvidenceHack
} = proxyServerMod;
const { createBodyStorage } = bodyStorageMod;
const { createHackFunction, getReusableHackFunctions } = sharedUtilMod;
const { activateTool } = nodeUtilMod;
const { getBufferedBytesInFlight } = bodyRewriterMod;
const { CustomHttpsProxyAgent, CustomMixedAgent } = agentMod;

// Suppress per-request dev console.info spam so we measure real packaged proxy throughput
activateTool({ isPackaged: true, getPath: () => __dirname, getAppPath: () => path.resolve(__dirname, '..') }, null);

// ── CLI Arguments ────────────────────────────────────────────────────────────
const args = Object.fromEntries(
    process.argv.slice(2).map((arg) => {
        const clean = arg.replace(/^--/, '');
        const eq = clean.indexOf('=');
        return eq === -1 ? [clean, 'true'] : [clean.slice(0, eq), clean.slice(eq + 1)];
    })
);

const CONCURRENCY = Math.max(1, Number.parseInt(args.concurrency || '50', 10));
const TOTAL_REQUESTS = Math.max(CONCURRENCY, Number.parseInt(args.requests || '1500', 10));
const SCENARIO_FILTER = (args.scenario || 'all').toLowerCase();
const JSON_OUTPUT = args.json === 'true';

// ── Utilities & Metrics ──────────────────────────────────────────────────────
function listen0(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve(server.address().port);
        });
    });
}

function trackServerSockets(server, { tlsServer = false } = {}) {
    const sockets = new Set();
    const event = tlsServer ? 'secureConnection' : 'connection';
    server.on(event, (soc) => {
        sockets.add(soc);
        soc.once('close', () => sockets.delete(soc));
    });
    return sockets;
}

function generateSelfSignedPem(hostname) {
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

function forceGc() {
    if (typeof global.gc === 'function') {
        global.gc();
        global.gc();
    }
}

function formatMb(bytes) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

async function runPool({ total, concurrency, worker }) {
    const latencies = new Float64Array(total);
    let completed = 0;
    let errors = 0;
    let bytesReceived = 0;
    let nextIndex = 0;

    const eld = monitorEventLoopDelay({ resolution: 10 });
    eld.enable();
    const startMem = process.memoryUsage();
    const t0 = performance.now();

    const runners = Array.from({ length: Math.min(concurrency, total) }, async () => {
        while (true) {
            const idx = nextIndex++;
            if (idx >= total) break;
            const reqStart = performance.now();
            try {
                const bytes = await worker(idx);
                latencies[idx] = performance.now() - reqStart;
                bytesReceived += bytes || 0;
                completed++;
            } catch {
                latencies[idx] = performance.now() - reqStart;
                errors++;
            }
        }
    });

    await Promise.all(runners);
    const elapsedMs = performance.now() - t0;
    eld.disable();
    const endMem = process.memoryUsage();

    const sorted = Array.from(latencies).sort((a, b) => a - b);
    return {
        total,
        concurrency,
        completed,
        errors,
        elapsedMs,
        rps: completed / (elapsedMs / 1000),
        throughputMBps: bytesReceived / (1024 * 1024) / (elapsedMs / 1000),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: sorted[sorted.length - 1] || 0,
        eldP99Ms: eld.percentile(99) / 1e6,
        eldMaxMs: eld.max / 1e6,
        heapDeltaMB: (endMem.heapUsed - startMem.heapUsed) / (1024 * 1024),
        rssMB: endMem.rss / (1024 * 1024)
    };
}

/**
 * Custom HTTPS Agent that tunnels through Checkout-Proxy via HTTP CONNECT
 * and reuses keep-alive TLS sockets across requests (like Chrome/Node clients).
 */
class MitmClientAgent extends https.Agent {
    constructor({ proxyPort, ca, keepAlive = true, maxSockets = Infinity }) {
        super({ keepAlive, maxSockets, ca, rejectUnauthorized: true });
        this.proxyPort = proxyPort;
    }

    createConnection(options, cb) {
        const targetHost = options.servername || options.host || options.hostname;
        const targetPort = options.port || 443;
        const tcp = net.connect(this.proxyPort, '127.0.0.1', () => {
            tcp.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
        });
        let buf = Buffer.alloc(0);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const end = buf.indexOf('\r\n\r\n');
            if (end === -1) return;
            tcp.removeListener('data', onData);
            const statusLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
            if (!statusLine.startsWith('HTTP/1.1 200')) {
                const err = new Error(`CONNECT rejected: ${statusLine}`);
                tcp.destroy();
                cb(err);
                return;
            }
            const rest = buf.subarray(end + 4);
            if (rest.length > 0) tcp.unshift(rest);
            const tlsSocket = tls.connect({
                ...options,
                socket: tcp,
                servername: targetHost
            });
            cb(null, tlsSocket);
        };
        tcp.on('data', onData);
        tcp.once('error', (err) => cb(err));
    }
}

function httpGetViaProxy({ proxyPort, url, agent, headers = {} }) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port: proxyPort,
                method: 'GET',
                path: url,
                agent,
                headers
            },
            (res) => {
                let bytes = 0;
                res.on('data', (c) => {
                    bytes += c.length;
                });
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 400) resolve(bytes);
                    else reject(new Error(`HTTP ${res.statusCode}`));
                });
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        req.end();
    });
}

function httpsGetViaMitm({ host, port = 443, path: reqPath = '/', agent, decompress = false }) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                hostname: host,
                port,
                path: reqPath,
                method: 'GET',
                agent,
                headers: {
                    Host: port === 443 ? host : `${host}:${port}`,
                    ...(decompress ? { 'Accept-Encoding': 'gzip' } : {})
                }
            },
            (res) => {
                const chunks = [];
                let bytes = 0;
                res.on('data', (c) => {
                    bytes += c.length;
                    if (decompress) chunks.push(c);
                });
                res.on('end', () => {
                    if (res.statusCode < 200 || res.statusCode >= 400) {
                        reject(new Error(`HTTPS ${res.statusCode}`));
                        return;
                    }
                    if (decompress) {
                        try {
                            const raw = Buffer.concat(chunks);
                            const text =
                                res.headers['content-encoding'] === 'gzip'
                                    ? zlib.gunzipSync(raw).toString('utf8')
                                    : raw.toString('utf8');
                            if (!text.includes('PROD_ENV_REPLACED')) {
                                reject(new Error('Body rewrite verification failed'));
                                return;
                            }
                        } catch (e) {
                            reject(e);
                            return;
                        }
                    }
                    resolve(bytes);
                });
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        req.end();
    });
}

// ── Setup Local Upstream Fixture Servers ─────────────────────────────────────
const JSON_PAYLOAD = Buffer.from(
    JSON.stringify({
        ok: true,
        service: 'checkout-service',
        items: Array.from({ length: 40 }, (_, i) => ({
            id: `sku-${i}`,
            name: `Performance Benchmark Item #${i}`,
            price: 1980 + i,
            tags: ['perf', 'load-test', 'checkout-proxy']
        }))
    })
); // ~4.2 KB realistic API JSON

const HTML_TEMPLATE = `<!doctype html><html><head><meta charset="utf-8"><title>STG_ENV_TOKEN Store</title></head><body>${'<div class="card"><p>Welcome to STG_ENV_TOKEN storefront item block.</p></div>'.repeat(120)}</body></html>`;
const GZIP_HTML_PAYLOAD = zlib.gzipSync(Buffer.from(HTML_TEMPLATE, 'utf8'));
const LARGE_GZIP_JSON = zlib.gzipSync(
    Buffer.from(JSON.stringify({ rows: Array.from({ length: 1200 }, (_, i) => ({ i, text: 'x'.repeat(200) })) }))
); // ~250KB decoded

const caStart = performance.now();
const { key: caKey, cert: caCert, keyIdentifier } = generateRootCA();
loadRootCA(caKey, caCert, keyIdentifier);
const caPem = getRootCAString();
const caGenMs = performance.now() - caStart;

const httpUpstream = http.createServer((req, res) => {
    if (req.url === '/gzip-large') {
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Encoding': 'gzip',
            'Content-Length': LARGE_GZIP_JSON.length
        });
        res.end(LARGE_GZIP_JSON);
        return;
    }
    if (req.url === '/slow-stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.write('chunk-1-'.repeat(512));
        const timer = setTimeout(() => {
            if (!res.destroyed) res.end('chunk-2');
        }, 500);
        res.on('close', () => clearTimeout(timer));
        return;
    }
    res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': JSON_PAYLOAD.length
    });
    res.end(JSON_PAYLOAD);
});
httpUpstream.on('upgrade', (req, socket, head) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    if (head?.length) socket.write(head);
    socket.pipe(socket);
});
const httpUpstreamSockets = trackServerSockets(httpUpstream);
const httpUpstreamPort = await listen0(httpUpstream);

const httpsUpstreamPem = generateSelfSignedPem('localhost');
const httpsUpstream = https.createServer(httpsUpstreamPem, (req, res) => {
    if (req.url === '/html-gzip') {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Encoding': 'gzip',
            'Content-Length': GZIP_HTML_PAYLOAD.length
        });
        res.end(GZIP_HTML_PAYLOAD);
        return;
    }
    res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': JSON_PAYLOAD.length
    });
    res.end(JSON_PAYLOAD);
});
const httpsUpstreamRawSockets = trackServerSockets(httpsUpstream);
const httpsUpstreamPort = await listen0(httpsUpstream);

// Upstream HTTP CONNECT forward proxy
const forwardProxy = http.createServer();
const forwardProxySockets = trackServerSockets(forwardProxy);
forwardProxy.on('connect', (req, clientSocket, head) => {
    clientSocket.allowHalfOpen = false;
    const idx = req.url.lastIndexOf(':');
    const host = req.url.slice(0, idx);
    const port = Number(req.url.slice(idx + 1)) || 443;
    const serverSocket = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) serverSocket.write(head);
        serverSocket.pipe(clientSocket);
        clientSocket.pipe(serverSocket);
    });
    forwardProxySockets.add(serverSocket);
    serverSocket.once('close', () => forwardProxySockets.delete(serverSocket));
    serverSocket.on('error', () => clientSocket.destroy());
    serverSocket.on('close', () => clientSocket.destroy());
    clientSocket.on('error', () => serverSocket.destroy());
    clientSocket.on('close', () => serverSocket.destroy());
});
const forwardProxyPort = await listen0(forwardProxy);

// Reusable hack functions (including useBody rewrite & built-in Evidence toolbar)
const reusableFns = getReusableHackFunctions({
    functions: [
        ...(defaultConfig.reusableHackFunctions?.functions || []),
        {
            name: 'replaceEnvInBody',
            description: '/** Replace token in body */',
            body: "(from,to)=>(req,res)=>{if(typeof res.body==='string')res.body=res.body.replaceAll(from,to);return res};",
            options: { useBody: true }
        }
    ]
});

function buildProfile({ recording = false } = {}) {
    return {
        name: 'perf-benchmark-profile',
        fromGlobal: { recording, addAgentHeader: false },
        proxy: {
            proxyUrl: '',
            hostUsingProxy: [],
            hostBypassProxy: [],
            httpFixedRule: {
                'http-api.perf.test:80': {
                    target: `http://127.0.0.1:${httpUpstreamPort}`
                },
                'ws.perf.test:80': {
                    target: `http://127.0.0.1:${httpUpstreamPort}`
                }
            },
            httpsFixedRule: {
                'https-api.perf.test:443': {
                    target: `https://127.0.0.1:${httpsUpstreamPort}`
                },
                '*.cold-sni.perf.test:443': {
                    target: `https://127.0.0.1:${httpsUpstreamPort}`
                },
                'via-proxy.perf.test:443': {
                    target: `https://127.0.0.1:${httpsUpstreamPort}`,
                    customizedProxy: `http://127.0.0.1:${forwardProxyPort}`
                },
                'rewrite.perf.test:443': {
                    target: `https://127.0.0.1:${httpsUpstreamPort}`,
                    hackResponse: createHackFunction(
                        reusableFns,
                        ["replaceEnvInBody('STG_ENV_TOKEN', 'PROD_ENV_REPLACED')", 'injectEvidenceToolbarToBody()'],
                        (_, res) => res
                    )
                }
            }
        }
    };
}

const results = [];
const shouldRun = (name) => SCENARIO_FILTER === 'all' || SCENARIO_FILTER === name;

async function withProxyServer(profile, fn) {
    const startServers = getStartServers(
        () => {},
        (err) => console.error('[RuntimeServerError]', err)
    );
    const started = await startServers('127.0.0.1', [0], profile);
    const proxyPort = started.startedHttpServer.address().port;
    const proxyTcpSockets = trackServerSockets(started.startedHttpServer);
    const proxyTlsSockets = trackServerSockets(started.startedHttpsServer, { tlsServer: true });

    try {
        return await fn({ proxyPort, started, proxyTcpSockets, proxyTlsSockets });
    } finally {
        await new Promise((r) => started.startedHttpServer.forceShutdown(r));
        await new Promise((r) => started.startedHttpsServer.forceShutdown(r));
        clearAgentCache();
    }
}

// ── Execute Benchmark Scenarios ──────────────────────────────────────────────
if (!JSON_OUTPUT) {
    console.log('================================================================================');
    console.log(' Checkout-Proxy Load & Leak Benchmark');
    console.log(
        ` Node ${process.version} | Concurrency=${CONCURRENCY} | Requests=${TOTAL_REQUESTS} | RootCA Gen=${caGenMs.toFixed(0)}ms`
    );
    console.log(
        ` GC Exposed: ${typeof global.gc === 'function' ? 'YES (--expose-gc)' : 'NO (run with node --expose-gc for exact heap delta)'}`
    );
    console.log('================================================================================\n');
}

// 1. Plain HTTP Keep-Alive
if (shouldRun('http-keepalive') || shouldRun('http')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const clientAgent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
        // Warmup
        await Promise.all(
            Array.from({ length: Math.min(20, CONCURRENCY) }, () =>
                httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/items', agent: clientAgent })
            )
        );
        const res = await runPool({
            total: TOTAL_REQUESTS,
            concurrency: CONCURRENCY,
            worker: () => httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/items', agent: clientAgent })
        });
        clientAgent.destroy();
        results.push({ scenario: '1. HTTP Fixed-Rule (Keep-Alive)', ...res });
    });
}

// 2. HTTPS MITM Keep-Alive
if (shouldRun('https-keepalive') || shouldRun('https')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const clientAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: true, maxSockets: CONCURRENCY });
        // Warmup (triggers one-time shared RSA-4096 leaf keygen + initial TLS tunnels)
        await Promise.all(
            Array.from({ length: Math.min(20, CONCURRENCY) }, () =>
                httpsGetViaMitm({ host: 'https-api.perf.test', path: '/items', agent: clientAgent })
            )
        );
        const res = await runPool({
            total: TOTAL_REQUESTS,
            concurrency: CONCURRENCY,
            worker: () => httpsGetViaMitm({ host: 'https-api.perf.test', path: '/items', agent: clientAgent })
        });
        clientAgent.destroy();
        results.push({ scenario: '2. HTTPS MITM (Keep-Alive Reuse)', ...res });
    });
}

// 3. HTTPS MITM Cold Multi-Host SNI Burst (Cert Gen + Fresh TLS 1.3 Handshakes)
if (shouldRun('https-cold-sni') || shouldRun('cold-tls')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const coldTotal = Math.min(TOTAL_REQUESTS, 200);
        const coldConc = Math.min(CONCURRENCY, 25);
        // Prime sharedLeafKeys once so we measure per-host cert signing + full TLS 1.3 handshake
        const warmAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: false });
        await httpsGetViaMitm({ host: 'warmup.cold-sni.perf.test', path: '/items', agent: warmAgent });
        warmAgent.destroy();

        const noKeepAliveAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: false });
        const res = await runPool({
            total: coldTotal,
            concurrency: coldConc,
            worker: (i) =>
                httpsGetViaMitm({
                    host: `host-${i}.cold-sni.perf.test`,
                    path: '/items',
                    agent: noKeepAliveAgent
                })
        });
        noKeepAliveAgent.destroy();
        results.push({ scenario: '3. HTTPS MITM Cold SNI (New Host/TLS)', ...res });
    });
}

// 4. HTTPS MITM -> Upstream HTTP CONNECT Proxy (CustomHttpsProxyAgent)
if (shouldRun('upstream-proxy')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const clientAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: true, maxSockets: CONCURRENCY });
        await Promise.all(
            Array.from({ length: Math.min(20, CONCURRENCY) }, () =>
                httpsGetViaMitm({ host: 'via-proxy.perf.test', path: '/items', agent: clientAgent })
            )
        );
        const res = await runPool({
            total: TOTAL_REQUESTS,
            concurrency: CONCURRENCY,
            worker: () => httpsGetViaMitm({ host: 'via-proxy.perf.test', path: '/items', agent: clientAgent })
        });
        clientAgent.destroy();
        results.push({ scenario: '4. HTTPS MITM via Upstream Proxy', ...res });
    });
}

// 5. Gzip HTML Body Rewriting (*Body Hack + Evidence Toolbar Injection)
if (shouldRun('body-rewrite-gzip') || shouldRun('body-rewrite')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const rewriteTotal = Math.min(TOTAL_REQUESTS, 600);
        const rewriteConc = Math.min(CONCURRENCY, 32);
        const clientAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: true, maxSockets: rewriteConc });
        await httpsGetViaMitm({ host: 'rewrite.perf.test', path: '/html-gzip', agent: clientAgent, decompress: true });

        const res = await runPool({
            total: rewriteTotal,
            concurrency: rewriteConc,
            worker: () => httpsGetViaMitm({ host: 'rewrite.perf.test', path: '/html-gzip', agent: clientAgent, decompress: true })
        });
        clientAgent.destroy();
        results.push({ scenario: '5. Gzip Body Rewrite + Evidence', ...res });
    });
}

// 6. Recording Overhead Comparison (recording=false vs recording=true on ~250KB gzipped JSON)
if (shouldRun('recording-overhead') || shouldRun('recording')) {
    const recTotal = Math.min(TOTAL_REQUESTS, 600);
    const recConc = Math.min(CONCURRENCY, 32);

    for (const recEnabled of [false, true]) {
        const logBuf = new Map();
        const bodyBuf = createBodyStorage();
        setConsoleLogCallback((entry) => {
            if (!entry?.__ID__) return;
            logBuf.set(entry.__ID__, { ...logBuf.get(entry.__ID__), ...entry });
            while (logBuf.size > 1000) {
                const k = logBuf.keys().next().value;
                logBuf.delete(k);
                bodyBuf.delete(k);
            }
        });
        setBodyStorageCallback(
            (id, type, body) => {
                if (!logBuf.has(id)) return;
                bodyBuf.set(id, type, body);
            },
            { lazy: true }
        );

        await withProxyServer(buildProfile({ recording: recEnabled }), async ({ proxyPort }) => {
            const clientAgent = new http.Agent({ keepAlive: true, maxSockets: recConc });
            await httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/gzip-large', agent: clientAgent });
            const res = await runPool({
                total: recTotal,
                concurrency: recConc,
                worker: () => httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/gzip-large', agent: clientAgent })
            });
            if (recEnabled) {
                const sampleId = logBuf.keys().next().value;
                const sampleBodies = sampleId ? bodyBuf.get(sampleId) : null;
                const decoded = sampleBodies ? await resolveStoredBody(sampleBodies.resBody) : undefined;
                if (typeof decoded !== 'string' || !decoded.includes('"rows"')) {
                    throw new Error('Lazy body storage verification failed in recording=ON scenario');
                }
            }
            clientAgent.destroy();
            results.push({
                scenario: recEnabled ? '6b. Gzip 250KB (recording=ON)' : '6a. Gzip 250KB (recording=OFF)',
                ...res
            });
        });

        setConsoleLogCallback(null);
        setBodyStorageCallback(null);
        logBuf.clear();
        bodyBuf.clear();
    }
}

// 7. Raw TCP CONNECT Tunnel + WebSocket Relay
if (shouldRun('ws-and-tunnel')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort }) => {
        const wsTotal = Math.min(TOTAL_REQUESTS, 400);
        const wsConc = Math.min(CONCURRENCY, 32);

        const res = await runPool({
            total: wsTotal,
            concurrency: wsConc,
            worker: (i) =>
                new Promise((resolve, reject) => {
                    if (i % 2 === 0) {
                        // Raw TCP CONNECT passthrough (host without rules)
                        const sock = net.connect(proxyPort, '127.0.0.1', () => {
                            sock.write(
                                `CONNECT 127.0.0.1:${httpUpstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${httpUpstreamPort}\r\n\r\n`
                            );
                        });
                        let stage = 0;
                        let buf = Buffer.alloc(0);
                        sock.on('data', (chunk) => {
                            buf = Buffer.concat([buf, chunk]);
                            if (stage === 0) {
                                const end = buf.indexOf('\r\n\r\n');
                                if (end === -1) return;
                                stage = 1;
                                buf = buf.subarray(end + 4);
                                sock.write('GET /items HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
                            }
                        });
                        sock.on('end', () => {
                            const bytes = buf.length;
                            sock.destroy();
                            if (bytes > 100) resolve(bytes);
                            else reject(new Error('Short tunnel response'));
                        });
                        sock.on('error', reject);
                    } else {
                        // WebSocket Upgrade + 5 frame round-trips
                        const sock = net.connect(proxyPort, '127.0.0.1', () => {
                            sock.write(
                                'GET http://ws.perf.test/echo HTTP/1.1\r\n' +
                                    'Host: ws.perf.test\r\n' +
                                    'Upgrade: websocket\r\n' +
                                    'Connection: Upgrade\r\n' +
                                    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
                                    'Sec-WebSocket-Version: 13\r\n\r\n'
                            );
                        });
                        const payload = Buffer.alloc(256, 0x61);
                        const expectedBytes = payload.length * 5;
                        let upgraded = false;
                        let echoed = 0;
                        let buf = Buffer.alloc(0);
                        sock.on('data', (chunk) => {
                            if (!upgraded) {
                                buf = Buffer.concat([buf, chunk]);
                                const end = buf.indexOf('\r\n\r\n');
                                if (end === -1) return;
                                upgraded = true;
                                echoed += buf.length - (end + 4);
                                buf = Buffer.alloc(0);
                                for (let k = 0; k < 5; k++) sock.write(payload);
                            } else {
                                echoed += chunk.length;
                            }
                            if (upgraded && echoed >= expectedBytes) {
                                sock.destroy();
                                resolve(echoed);
                            }
                        });
                        sock.on('error', reject);
                    }
                })
        });
        results.push({ scenario: '7. Raw CONNECT + WebSocket Relay', ...res });
    });
}

// 8. Multi-Wave Leak & Socket-Cleanup Audit (including mid-stream client aborts)
let leakReport = null;
if (shouldRun('abort-and-leak') || shouldRun('leak')) {
    await withProxyServer(buildProfile({ recording: false }), async ({ proxyPort, proxyTcpSockets, proxyTlsSockets }) => {
        const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
        const httpsAgent = new MitmClientAgent({ proxyPort, ca: caPem, keepAlive: true, maxSockets: 32 });

        // Warmup wave
        await Promise.all(
            Array.from({ length: 60 }, (_, i) =>
                i % 2 === 0
                    ? httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/items', agent: httpAgent })
                    : httpsGetViaMitm({ host: 'rewrite.perf.test', path: '/html-gzip', agent: httpsAgent, decompress: true })
            )
        );
        forceGc();
        const baselineMem = process.memoryUsage();
        const waveHeaps = [];

        // 4 sustained waves + mid-stream client aborts in each wave
        for (let wave = 1; wave <= 4; wave++) {
            await Promise.all([
                ...Array.from({ length: 150 }, () =>
                    httpGetViaProxy({ proxyPort, url: 'http://http-api.perf.test/items', agent: httpAgent })
                ),
                ...Array.from({ length: 100 }, () =>
                    httpsGetViaMitm({ host: 'rewrite.perf.test', path: '/html-gzip', agent: httpsAgent, decompress: true })
                ),
                ...Array.from(
                    { length: 30 },
                    () =>
                        new Promise((resolve) => {
                            const req = http.request({
                                host: '127.0.0.1',
                                port: proxyPort,
                                method: 'GET',
                                path: 'http://http-api.perf.test/slow-stream'
                            });
                            req.on('response', (res) => {
                                res.once('data', () => {
                                    req.destroy();
                                    resolve();
                                });
                            });
                            req.on('error', () => resolve());
                            req.end();
                        })
                )
            ]);
            forceGc();
            waveHeaps.push(process.memoryUsage().heapUsed);
        }

        // Destroy client agents and wait briefly for FIN/close propagation
        httpAgent.destroy();
        httpsAgent.destroy();
        await new Promise((r) => setTimeout(r, 150));
        forceGc();
        const finalMem = process.memoryUsage();

        leakReport = {
            baselineHeapMB: +(baselineMem.heapUsed / (1024 * 1024)).toFixed(2),
            waveHeapsMB: waveHeaps.map((h) => +(h / (1024 * 1024)).toFixed(2)),
            finalHeapMB: +(finalMem.heapUsed / (1024 * 1024)).toFixed(2),
            heapGrowthAfterGcMB: +((finalMem.heapUsed - baselineMem.heapUsed) / (1024 * 1024)).toFixed(2),
            openProxyClientTcpSockets: proxyTcpSockets.size,
            openProxyClientTlsSockets: proxyTlsSockets.size,
            openHttpUpstreamSockets: httpUpstreamSockets.size,
            bufferedRewriteBytesInFlight: getBufferedBytesInFlight()
        };
    });
    // Wait a tick after forceShutdown + clearAgentCache to check all upstream sockets closed
    await new Promise((r) => setTimeout(r, 100));
    leakReport.afterShutdownHttpUpstreamSockets = httpUpstreamSockets.size;
    leakReport.afterShutdownHttpsUpstreamSockets = httpsUpstreamRawSockets.size;
    leakReport.afterShutdownForwardProxySockets = forwardProxySockets.size;

    // Probe in-flight upstream tunnel teardown on req.destroy() + agent.destroy()
    const stalledHttpProxySockets = new Set();
    const stalledHttpProxy = http.createServer();
    stalledHttpProxy.on('connection', (s) => {
        stalledHttpProxySockets.add(s);
        s.once('close', () => stalledHttpProxySockets.delete(s));
    });
    stalledHttpProxy.on('connect', (_req, s) => {
        // Intentionally stall CONNECT response, while closing server half when client closes/aborts
        s.once('end', () => s.destroy());
        s.resume();
        s.on('error', () => {});
    });
    const stalledHttpProxyPort = await listen0(stalledHttpProxy);

    const httpsProxyAgent = new CustomHttpsProxyAgent({
        keepAlive: true,
        proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${stalledHttpProxyPort}` },
        rejectUnauthorized: false
    });
    const inflightHttpsReq = https.request({ hostname: 'example.com', port: 443, path: '/', agent: httpsProxyAgent });
    inflightHttpsReq.on('error', () => {});
    inflightHttpsReq.end();

    const stalledSocksSockets = new Set();
    const stalledSocksServer = net.createServer((s) => {
        stalledSocksSockets.add(s);
        s.resume();
        s.on('error', () => {});
        s.once('close', () => stalledSocksSockets.delete(s));
    });
    const stalledSocksPort = await listen0(stalledSocksServer);

    const socksAgent = new CustomMixedAgent(
        'https:',
        {
            host: '127.0.0.1',
            port: stalledSocksPort,
            protocol: 'socks5h',
            href: `socks5h://127.0.0.1:${stalledSocksPort}`,
            isSocks: true
        },
        { keepAlive: true, timeout: 1_200_000 }
    );
    const inflightSocksReq = https.request({ hostname: 'example.com', port: 443, path: '/', agent: socksAgent });
    inflightSocksReq.on('error', () => {});
    inflightSocksReq.end();

    await new Promise((r) => setTimeout(r, 80));
    inflightHttpsReq.destroy();
    httpsProxyAgent.destroy();
    inflightSocksReq.destroy();
    socksAgent.destroy();
    await new Promise((r) => setTimeout(r, 80));

    leakReport.lingeringInflightConnectProxySockets = stalledHttpProxySockets.size;
    leakReport.lingeringInflightSocksProxySockets = stalledSocksSockets.size;

    stalledHttpProxySockets.forEach((s) => s.destroy());
    stalledSocksSockets.forEach((s) => s.destroy());
    await Promise.all([new Promise((r) => stalledHttpProxy.close(r)), new Promise((r) => stalledSocksServer.close(r))]);
}

// Teardown fixture servers
setEvidenceHack(null);
clearCertCache();
clearAgentCache();
httpUpstream.closeAllConnections?.();
httpsUpstream.closeAllConnections?.();
forwardProxy.closeAllConnections?.();
await Promise.all([
    new Promise((r) => httpUpstream.close(r)),
    new Promise((r) => httpsUpstream.close(r)),
    new Promise((r) => forwardProxy.close(r))
]);

// ── Render Report ────────────────────────────────────────────────────────────
if (JSON_OUTPUT) {
    console.log(JSON.stringify({ config: { CONCURRENCY, TOTAL_REQUESTS }, results, leakReport }, null, 2));
} else {
    const tableRows = results.map((r) => ({
        Scenario: r.scenario,
        'Reqs (OK/Err)': `${r.completed}/${r.errors}`,
        'RPS (req/s)': Math.round(r.rps),
        'MB/s': +r.throughputMBps.toFixed(2),
        'p50 (ms)': +r.p50Ms.toFixed(2),
        'p95 (ms)': +r.p95Ms.toFixed(2),
        'p99 (ms)': +r.p99Ms.toFixed(2),
        'Max (ms)': +r.maxMs.toFixed(2),
        'ELD p99 (ms)': +r.eldP99Ms.toFixed(2)
    }));
    console.table(tableRows);

    if (leakReport) {
        console.log('\n── Multi-Wave Memory & Socket Cleanup Audit ──────────────────────────────────');
        console.log(`  Baseline Heap (after warmup)      : ${formatMb(leakReport.baselineHeapMB * 1024 * 1024)}`);
        console.log(`  Wave 1..4 Heap Used (MB)          : [${leakReport.waveHeapsMB.join(' -> ')}]`);
        console.log(
            `  Final Heap (after idle & GC)      : ${formatMb(leakReport.finalHeapMB * 1024 * 1024)} (Δ ${leakReport.heapGrowthAfterGcMB >= 0 ? '+' : ''}${leakReport.heapGrowthAfterGcMB} MB)`
        );
        console.log(`  Rewrite Buffered Bytes In-Flight  : ${leakReport.bufferedRewriteBytesInFlight} bytes`);
        console.log(
            `  Proxy Client Sockets (before stop): TCP=${leakReport.openProxyClientTcpSockets}, TLS=${leakReport.openProxyClientTlsSockets}`
        );
        console.log(
            `  Upstream Sockets (after shutdown) : HTTP=${leakReport.afterShutdownHttpUpstreamSockets}, HTTPS=${leakReport.afterShutdownHttpsUpstreamSockets}, Proxy=${leakReport.afterShutdownForwardProxySockets}`
        );
        console.log(
            `  In-Flight Proxy Tunnel After Abort: HTTPS_PROXY=${leakReport.lingeringInflightConnectProxySockets}, SOCKS=${leakReport.lingeringInflightSocksProxySockets}`
        );
        console.log('──────────────────────────────────────────────────────────────────────────────\n');
    }
}
