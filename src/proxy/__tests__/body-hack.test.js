/**
 * Integration tests for body modification by hack functions, through the real proxy-server.js
 * request path: a plain HTTP fixed rule and an HTTPS (MITM) fixed rule targeting a local
 * upstream, with hack functions that edit `body` on requestOptions / the response. Only hack
 * functions marked "with body" (by a name ending with "Body" in a real config, by `withBody` here)
 * may change it.
 */

jest.mock('electron', () => ({
    app: {
        getPath: () => require('os').tmpdir()
    }
}));

// Lets a test shorten the rewrite wait or shrink the readonly request budget without waiting 30s / 128MB.
let mockRewriteWaitMs;
let mockReadonlyTotalBytes;
jest.mock('../body-rewriter.js', () => {
    const actual = jest.requireActual('../body-rewriter.js');
    return {
        ...actual,
        collectStream: (stream, opts) =>
            actual.collectStream(stream, { maxWaitMs: mockRewriteWaitMs ?? actual.MAX_REWRITE_WAIT_MS, ...opts }),
        tapReadonlyStream: (stream, opts) =>
            actual.tapReadonlyStream(stream, {
                maxWaitMs: mockRewriteWaitMs ?? actual.MAX_REWRITE_WAIT_MS,
                maxTotalBytes: mockReadonlyTotalBytes ?? actual.MAX_READONLY_REQ_TOTAL_BYTES,
                ...opts
            }),
        reserveReadonlyReqBytes: (byteLength, maxTotalBytes) =>
            actual.reserveReadonlyReqBytes(
                byteLength,
                maxTotalBytes ?? mockReadonlyTotalBytes ?? actual.MAX_READONLY_REQ_TOTAL_BYTES
            )
    };
});

const http = require('node:http');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { createMultibyteDecoder } = require('@exodus/bytes/multi-byte.js');
const {
    getStartServers,
    generateRootCA,
    loadRootCA,
    clearAgentCache,
    setBodyStorageCallback,
    setConsoleLogCallback,
    setEvidenceHack
} = require('../proxy-server.js');
const { createHackFunction, getReusableHackFunctions, markWithBodyHack } = require('../../util/sharedUtil');
const { getBufferedBytesInFlight, getReadonlyReqBytesInFlight, wantsBody } = require('../body-rewriter.js');

const withBody = (fn) => markWithBodyHack(fn);
// A rule slot running the hack the current test put in it; "with body" exactly when that hack is.
const slot = (current, fallback) =>
    markWithBodyHack(
        (...args) => (current() ? current()(...args) : fallback(...args)),
        (headers) => wantsBody(current(), headers)
    );

const listen0 = (server) =>
    new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });

// Per-path upstream behaviour and per-test hacks, switched by the test.
const upstreamRoutes = {};
const upstreamHeadHooks = {};
let requestHack = null;
let responseHacks = [];
const upstreamSeen = {};

const bodies = new Map(); // logId -> { reqBody, resBody }
const pathById = new Map();
const trailersByPath = new Map();
const bodyWaiters = [];
const resolveBodyWaiters = () => {
    for (let i = bodyWaiters.length - 1; i >= 0; i--) {
        const w = bodyWaiters[i];
        const id = [...pathById.entries()].find(([, p]) => p === w.path)?.[0];
        const stored = id !== undefined && bodies.get(id)?.[w.type];
        if (stored !== undefined && stored !== false) {
            bodyWaiters.splice(i, 1);
            w.resolve(stored);
        }
    }
};
const waitForBody = (path, type) =>
    new Promise((resolve) => {
        bodyWaiters.push({ path, type, resolve });
        resolveBodyWaiters();
    });

const request = ({ path, method = 'GET', headers = {}, body, host = 'body-hack.test' }) =>
    new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port: proxyPort,
                method,
                path: `http://${host}${path}`,
                headers: { Host: host, ...headers }
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () =>
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        trailers: res.trailers,
                        raw: Buffer.concat(chunks)
                    })
                );
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });

let upstream;
let upstreamPort;
let profile;
let started;
let proxyPort;

beforeAll(async () => {
    const { key, cert, keyIdentifier } = generateRootCA();
    loadRootCA(key, cert, keyIdentifier);

    upstream = http.createServer((req, res) => {
        upstreamHeadHooks[req.url]?.(req);
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            upstreamSeen[req.url] = { headers: req.headers, body: Buffer.concat(chunks) };
            const route = upstreamRoutes[req.url];
            if (!route) {
                res.writeHead(404);
                res.end();
                return;
            }
            route(req, res);
        });
    });
    upstreamPort = await listen0(upstream);

    setConsoleLogCallback((entry) => {
        if (entry.path) pathById.set(entry.__ID__, entry.path);
        if (entry.resTrailer) trailersByPath.set(pathById.get(entry.__ID__), entry.resTrailer);
    });
    setBodyStorageCallback((id, type, body) => {
        bodies.set(id, { ...bodies.get(id), [type]: body });
        resolveBodyWaiters();
    });

    const rule = {
        target: `http://127.0.0.1:${upstreamPort}`,
        hackRequest: [
            slot(
                () => requestHack,
                (opts) => opts
            )
        ],
        hackResponse: [0, 1].map((i) =>
            slot(
                () => responseHacks[i],
                (opts, res) => res
            )
        )
    };
    // Hack functions referenced by name and compiled like a real configuration's rules.
    const reusable = getReusableHackFunctions({
        functions: [
            {
                name: 'appendText',
                description: '',
                body: '(s) => (opts, res) => { res.body += s; return res; }',
                options: { useBody: true }
            },
            {
                name: 'appendBodyIgnored',
                description: '',
                body: "(s) => (opts, res) => { res.headers['x-append-saw'] = String(res.body); res.headers['x-append-has-body'] = String('body' in res); res.body = 'ignored' + s; return res; }",
                options: { useBody: false }
            },
            {
                name: 'tagJson',
                description: '',
                body: "(key) => (opts) => { opts.body = JSON.stringify({ ...JSON.parse(opts.body || '{}'), [key]: true }); return opts; }",
                options: { useBody: true }
            }
        ]
    });
    const namedRule = {
        target: `http://127.0.0.1:${upstreamPort}`,
        hackRequest: createHackFunction(reusable, ["tagJson('tagged')"]),
        hackResponse: createHackFunction(reusable, ["appendBodyIgnored('?')", "appendText('!')"], (_, res) => res)
    };
    // A rule calling the built-in Evidence Mode toolbar itself.
    const toolbarRule = {
        target: `http://127.0.0.1:${upstreamPort}`,
        hackResponse: createHackFunction(
            getReusableHackFunctions(require('../../constant/default-config.json').reusableHackFunctions),
            ['injectEvidenceToolbarToBody()']
        )
    };
    profile = {
        name: 'body-hack-test',
        fromGlobal: { recording: true },
        proxy: {
            proxyUrl: '',
            hostUsingProxy: [],
            hostBypassProxy: [],
            httpFixedRule: {
                'body-hack.test:80': rule,
                'named-hack.test:80': namedRule,
                'toolbar-hack.test:80': toolbarRule
            },
            httpsFixedRule: { 'body-hack-secure.test:443': rule }
        }
    };
    const startServers = getStartServers(
        () => {},
        () => {}
    );
    started = await startServers('127.0.0.1', [0], profile);
    proxyPort = started.startedHttpServer.address().port;
});

afterEach(() => {
    requestHack = null;
    responseHacks = [];
    mockRewriteWaitMs = undefined;
    mockReadonlyTotalBytes = undefined;
    setEvidenceHack(null);
});

const IGNORED_NOTICE = (reason) =>
    `[Checkout-Proxy]Body modification ignored: ${reason}. The original body was forwarded untouched, shown below:\n\n`;

afterAll(async () => {
    clearAgentCache();
    await new Promise((r) => upstream.close(r));
    await new Promise((r) => started.startedHttpServer.shutdown(r));
    setConsoleLogCallback(null);
    setBodyStorageCallback(null);
});

describe('response body', () => {
    test('a "with body" hack edits a gzip HTML response as a string, re-gzipped with a fixed Content-Length', async () => {
        upstreamRoutes['/gz'] = (req, res) => {
            const body = zlib.gzipSync('<html><body>Hello world</body></html>');
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-encoding': 'gzip',
                'content-length': body.length
            });
            res.end(body);
        };
        responseHacks[0] = withBody((opts, res) => {
            res.body = res.body.replace('Hello', 'Goodbye');
            return res;
        });
        const res = await request({ path: '/gz' });
        expect(res.headers['content-encoding']).toBe('gzip');
        expect(Number(res.headers['content-length'])).toBe(res.raw.length);
        expect(zlib.gunzipSync(res.raw).toString()).toBe('<html><body>Goodbye world</body></html>');
        await expect(waitForBody('/gz', 'resBody')).resolves.toBe('<html><body>Goodbye world</body></html>');
    });

    test('several "with body" hacks change the body in order, each seeing the previous result', async () => {
        upstreamRoutes['/chain'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('a');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: res.body + 'b' }));
        responseHacks[1] = withBody((opts, res) => ({ ...res, body: res.body + 'c' }));
        const res = await request({ path: '/chain' });
        expect(res.raw.toString()).toBe('abc');
    });

    test('body = null removes the body', async () => {
        upstreamRoutes['/null'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 7 });
            res.end('{"a":1}');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: null }));
        const res = await request({ path: '/null' });
        expect(res.raw.length).toBe(0);
        expect(res.headers['content-length']).toBe('0');
    });

    test('a header-only hack keeps streaming the original bytes (pipe path)', async () => {
        upstreamRoutes['/pipe'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked', trailer: 'x-t' });
            res.write('part1-');
            res.addTrailers({ 'x-t': 'v' });
            res.end('part2');
        };
        responseHacks[0] = (opts, res) => {
            res.headers['x-hacked'] = '1';
            res.body = undefined;
            return res;
        };
        const res = await request({ path: '/pipe' });
        expect(res.headers['x-hacked']).toBe('1');
        expect(res.raw.toString()).toBe('part1-part2');
        expect(res.trailers['x-t']).toBe('v');
        await expect(waitForBody('/pipe', 'resBody')).resolves.toBe('part1-part2');
    });

    test('a non-text body is not offered: the hack finds no body and its change is ignored', async () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        upstreamRoutes['/png'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
            res.end(png);
        };
        const seen = [];
        responseHacks[0] = withBody((opts, res) => {
            seen.push(res.body);
            return { ...res, body: 'x' };
        });
        const res = await request({ path: '/png' });
        expect(res.raw.equals(png)).toBe(true);
        expect(seen).toEqual([undefined]);
        await expect(waitForBody('/png', 'resBody')).resolves.toBe(
            `${IGNORED_NOTICE('the Content-Type (image/png) is not text')}[Checkout-Proxy]Unsupported content-type(image/png)...`
        );
    });

    test('a body that fails to decode is forwarded untouched', async () => {
        upstreamRoutes['/badgz'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': 6 });
            res.end('notgz!');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: 'replaced' }));
        const res = await request({ path: '/badgz' });
        expect(res.raw.toString()).toBe('notgz!');
        await expect(waitForBody('/badgz', 'resBody')).resolves.toMatch(/Body modification ignored/);
    });

    test('when the rewrite fails, the original bytes keep their original Content-Encoding', async () => {
        upstreamRoutes['/badgz-relabel'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': 6 });
            res.end('notgz!');
        };
        responseHacks[0] = (opts, res) => {
            res.headers['content-encoding'] = 'identity';
            return res;
        };
        const res = await request({ path: '/badgz-relabel' });
        expect(res.headers['content-encoding']).toBe('gzip');
        expect(res.raw.toString()).toBe('notgz!');
    });

    test('a rewritten body drops validators of the original representation', async () => {
        upstreamRoutes['/etag'] = (req, res) => {
            res.writeHead(200, {
                'content-type': 'text/plain',
                etag: '"v1"',
                'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
            });
            res.end('a');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: res.body + 'b' }));
        const res = await request({ path: '/etag' });
        expect(res.raw.toString()).toBe('ab');
        expect(res.headers.etag).toBeUndefined();
        expect(res.headers['last-modified']).toBeUndefined();
    });

    test('changing only the charset header transcodes the body', async () => {
        upstreamRoutes['/charset'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('日本語');
        };
        responseHacks[0] = (opts, res) => {
            res.headers['content-type'] = 'text/plain; charset=EUC-JP';
            return res;
        };
        const res = await request({ path: '/charset' });
        expect(createMultibyteDecoder('euc-jp')(res.raw)).toBe('日本語');
        expect(res.raw.equals(Buffer.from('日本語'))).toBe(false);
    });

    test('changing only Content-Encoding recompresses the body', async () => {
        upstreamRoutes['/reenc'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
            res.end(zlib.gzipSync('compressed text'));
        };
        responseHacks[0] = (opts, res) => {
            res.headers['content-encoding'] = 'br';
            return res;
        };
        const res = await request({ path: '/reenc' });
        expect(zlib.brotliDecompressSync(res.raw).toString()).toBe('compressed text');
    });

    test('chunked upstream with trailers stays chunked and keeps its trailers', async () => {
        upstreamRoutes['/trailers'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked', trailer: 'x-sum' });
            res.write('one ');
            res.addTrailers({ 'x-sum': 'abc' });
            res.end('two');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: res.body.toUpperCase() }));
        const res = await request({ path: '/trailers' });
        expect(res.raw.toString()).toBe('ONE TWO');
        expect(res.headers['transfer-encoding']).toBe('chunked');
        expect(res.headers['content-length']).toBeUndefined();
        expect(res.trailers['x-sum']).toBe('abc');
    });

    test('HEAD responses are never rewritten', async () => {
        upstreamRoutes['/head'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 5 });
            res.end(req.method === 'HEAD' ? undefined : 'hello');
        };
        const seen = [];
        responseHacks[0] = withBody((opts, res) => {
            seen.push(res.body);
            return { ...res, body: 'x' };
        });
        const res = await request({ path: '/head', method: 'HEAD' });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-length']).toBe('5');
        expect(seen).toEqual([undefined]);
    });

    test('a body over the rewrite cap is forwarded untouched', async () => {
        const big = Buffer.alloc(9 * 1024 * 1024, 'a');
        upstreamRoutes['/big'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': big.length });
            res.end(big);
        };
        const seen = [];
        responseHacks[0] = withBody((opts, res) => {
            seen.push(res.body);
            return { ...res, body: 'x' };
        });
        const res = await request({ path: '/big' });
        expect(res.raw.length).toBe(big.length);
        expect(res.raw.equals(big)).toBe(true);
        expect(seen).toEqual([undefined]);
        const shown = await waitForBody('/big', 'resBody');
        const head = `${IGNORED_NOTICE('raw body is over 8mb')}[Checkout-Proxy]Raw stream is too big: over 3mb...\n\n`;
        expect(shown.startsWith(head)).toBe(true);
        expect(shown.slice(head.length)).toBe('a'.repeat(3 * 1024 * 1024));
    });

    test('when a "with body" hack throws, the body change is given up; other hacks still apply', async () => {
        upstreamRoutes['/throws'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' });
            res.end(zlib.gzipSync('original 日本語'));
        };
        responseHacks[0] = withBody((opts, res) => {
            res.body = 'half done';
            throw new Error('boom');
        });
        responseHacks[1] = (opts, res) => {
            res.headers['x-after'] = '1';
            return res;
        };
        const res = await request({ path: '/throws' });
        expect(res.headers['x-after']).toBe('1');
        expect(zlib.gunzipSync(res.raw).toString()).toBe('original 日本語');
        await expect(waitForBody('/throws', 'resBody')).resolves.toBe(`${IGNORED_NOTICE('boom')}original 日本語`);
    });

    test('a body still arriving when the rewrite gives up is shown in full: what was read plus the rest', async () => {
        mockRewriteWaitMs = 50;
        let finishUpstream;
        upstreamRoutes['/slow'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked', trailer: 'x-t' });
            res.write('first-');
            finishUpstream = () => {
                res.addTrailers({ 'x-t': 'late' });
                res.end('second');
            };
        };
        const seen = [];
        responseHacks[0] = withBody((opts, res) => {
            seen.push(res.body);
            return { ...res, body: 'x' };
        });
        const raw = await new Promise((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port: proxyPort,
                    path: 'http://body-hack.test/slow',
                    headers: { Host: 'body-hack.test' }
                },
                (res) => {
                    const chunks = [];
                    res.on('data', (c) => {
                        chunks.push(c);
                        if (chunks.length === 1) finishUpstream();
                    });
                    res.on('end', () => resolve(Buffer.concat(chunks).toString()));
                    res.on('error', reject);
                }
            );
            req.on('error', reject);
            req.end();
        });
        expect(raw).toBe('first-second');
        expect(seen).toEqual([undefined]);
        await expect(waitForBody('/slow', 'resBody')).resolves.toBe(
            `${IGNORED_NOTICE('body was still arriving after 30s')}first-second`
        );
        expect(trailersByPath.get('/slow')).toEqual({ 'x-t': 'late' });
    });

    test('the Console does not decode a compressed body beyond 32mb', async () => {
        const bomb = zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024, 'a'));
        upstreamRoutes['/bomb'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
            res.end(bomb);
        };
        const res = await request({ path: '/bomb' });
        expect(res.raw.equals(bomb)).toBe(true);
        await expect(waitForBody('/bomb', 'resBody')).resolves.toBe('[Checkout-Proxy]Decoded body is over 32mb, not shown...');
    });

    // Resolves once the client got the whole body. `firstChunk` lets the upstream finish only after the
    // client received its first chunk, which can only happen when the body is streamed, not buffered.
    const streamedRequest = (path) =>
        new Promise((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port: proxyPort,
                    path: `http://body-hack.test${path}`,
                    headers: { Host: 'body-hack.test' }
                },
                (res) => {
                    const chunks = [];
                    res.on('data', (c) => {
                        chunks.push(c);
                        if (chunks.length === 1) upstreamFinish[path]();
                    });
                    res.on('end', () => resolve({ headers: res.headers, raw: Buffer.concat(chunks).toString() }));
                    res.on('error', reject);
                }
            );
            req.on('error', reject);
            req.end();
        });
    const upstreamFinish = {};
    const slowRoute = (path, contentType) => {
        upstreamRoutes[path] = (req, res) => {
            res.writeHead(200, { 'content-type': contentType, 'transfer-encoding': 'chunked' });
            res.write('first-');
            upstreamFinish[path] = () => res.end('second');
        };
    };

    test('a body change by a hack without options.useBody is ignored and the body is streamed', async () => {
        slowRoute('/stream', 'text/plain');
        responseHacks[0] = (opts, res) => {
            res.headers['x-hacked'] = String(res.body);
            res.body = 'ignored';
            return res;
        };
        const res = await streamedRequest('/stream');
        expect(res.raw).toBe('first-second');
        expect(res.headers['x-hacked']).toBe('undefined');
        await expect(waitForBody('/stream', 'resBody')).resolves.toBe('first-second');
    });

    test('in a chain with a "with body" hack, other hacks do not receive body and their body writes are ignored', async () => {
        upstreamRoutes['/mixed'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('orig');
        };
        responseHacks[0] = (opts, res) => {
            res.headers['x-first-saw'] = String(res.body);
            res.headers['x-first-has-body'] = String('body' in res);
            res.body = 'dropped';
            return res;
        };
        responseHacks[1] = withBody((opts, res) => {
            res.headers['x-second-saw'] = res.body;
            res.body += '+';
            return res;
        });
        const res = await request({ path: '/mixed' });
        expect(res.headers['x-first-saw']).toBe('undefined');
        expect(res.headers['x-first-has-body']).toBe('false');
        expect(res.headers['x-second-saw']).toBe('orig');
        expect(res.raw.toString()).toBe('orig+');
        await expect(waitForBody('/mixed', 'resBody')).resolves.toBe('orig+');
    });

    test('hacks referenced by name: only a function with options.useBody: true receives and changes the body', async () => {
        upstreamRoutes['/named'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('a');
        };
        const res = await request({ path: '/named', host: 'named-hack.test' });
        expect(res.headers['x-append-saw']).toBe('undefined');
        expect(res.headers['x-append-has-body']).toBe('false');
        expect(res.raw.toString()).toBe('a!');
    });

    test('a body of another type than string or null is ignored with a notice', async () => {
        upstreamRoutes['/invalid'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('keep');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: { not: 'text' } }));
        const res = await request({ path: '/invalid' });
        expect(res.raw.toString()).toBe('keep');
        await expect(waitForBody('/invalid', 'resBody')).resolves.toBe(
            `${IGNORED_NOTICE('a body must be a string, null or undefined, got object')}keep`
        );
    });

    test('a body change is ignored when a hack turns the status into one without a body', async () => {
        upstreamRoutes['/to304'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 4 });
            res.end('body');
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, code: 304, body: 'changed' }));
        const res = await request({ path: '/to304' });
        expect(res.statusCode).toBe(304);
        expect(res.raw.length).toBe(0);
    });

    test.each([
        ['/evidence-js', 'application/javascript'],
        ['/evidence-xhtml', 'application/xhtml+xml']
    ])('under Evidence Mode only text/html is read before the hacks run: %s keeps streaming', async (path, type) => {
        slowRoute(path, type);
        const seen = [];
        setEvidenceHack((opts, res) => {
            seen.push(res.body);
            return res;
        });
        const res = await streamedRequest(path);
        expect(res.raw).toBe('first-second');
        expect(seen).toEqual([undefined]);
    });

    test('an upstream that dies while its body is read for a "with body" hack gets the client a 502', async () => {
        upstreamRoutes['/dies'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 100 });
            res.write('0123456789', () => res.socket.destroy());
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: 'never' }));
        const res = await request({ path: '/dies' });
        expect(res.statusCode).toBe(502);
        expect(res.raw.toString()).toMatch(/^\[Checkout-Proxy\]Failed to read the upstream response body/);
    });

    test('the evidence hack runs before every rule hack on rule-matched responses', async () => {
        upstreamRoutes['/evidence'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>x</body></html>');
        };
        responseHacks[0] = withBody((opts, res) => {
            res.headers['x-seen-by-rule'] = res.headers['x-evidence'] || 'missing';
            res.body = res.body.replace('</body>', '<b>rule</b></body>');
            return res;
        });
        setEvidenceHack((opts, res) => {
            res.headers['x-evidence'] = '1';
            res.body = res.body.replace('</body>', `<i>${opts.proxyUrl}</i></body>`);
            return res;
        });
        const res = await request({ path: '/evidence' });
        expect(res.headers['x-seen-by-rule']).toBe('1');
        expect(res.raw.toString()).toBe('<html><body>x<i>none</i><b>rule</b></body></html>');
    });

    test('a throwing evidence hack leaves the response untouched', async () => {
        upstreamRoutes['/evidence-throws'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>ok</body></html>');
        };
        setEvidenceHack(() => {
            throw new Error('broken built-in');
        });
        const res = await request({ path: '/evidence-throws' });
        expect(res.statusCode).toBe(200);
        expect(res.raw.toString()).toBe('<html><body>ok</body></html>');
    });

    test('the built-in evidence toolbar is injected once and shows the time the response arrived', async () => {
        const { getReusableHackFunctions } = require('../../util/sharedUtil');
        const defaultConfig = require('../../constant/default-config.json');
        upstreamRoutes['/evidence-builtin'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<!doctype html><html><body>page</body></html>');
        };
        let respondedAt;
        upstreamHeadHooks['/evidence-builtin'] = () => (respondedAt = Date.now());
        setEvidenceHack(getReusableHackFunctions(defaultConfig.reusableHackFunctions).injectEvidenceToolbarToBody());
        const res = await request({ path: '/evidence-builtin' });
        const html = res.raw.toString();
        expect(html.match(/data-checkout-proxy-evidence/g)).toHaveLength(1);
        const cfg = JSON.parse(/\)\((\{[^()]*\})\);<\/script>/.exec(html)[1]);
        expect(Date.parse(cfg.respondedAt)).toBeGreaterThanOrEqual(respondedAt);
        expect(Date.parse(cfg.respondedAt)).toBeLessThanOrEqual(Date.now());
    });
});

describe('Evidence Mode and the toolbar called by a rule', () => {
    const html = (body) => (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body>${body}</body></html>`);
    };
    const tagging = (tag) => (opts, res) => ({ ...res, body: res.body.replace('</body>', `<${tag}/></body>`) });

    test('a host without a rule gets no evidence step and no Console entry', async () => {
        upstreamRoutes['/no-rule'] = html('plain');
        const evidence = jest.fn(tagging('evidence'));
        setEvidenceHack(evidence);
        const res = await request({ host: `127.0.0.1:${upstreamPort}`, path: '/no-rule' });
        expect(res.raw.toString()).toBe('<html><body>plain</body></html>');
        expect(evidence).not.toHaveBeenCalled();
        expect([...pathById.values()]).not.toContain('/no-rule');
    });

    test('with recording off a rule-matched response still gets the evidence step but no Console entry', async () => {
        upstreamRoutes['/not-recorded'] = html('page');
        setEvidenceHack(tagging('evidence'));
        profile.fromGlobal.recording = false;
        try {
            const res = await request({ path: '/not-recorded' });
            expect(res.raw.toString()).toBe('<html><body>page<evidence/></body></html>');
        } finally {
            profile.fromGlobal.recording = true;
        }
        expect([...pathById.values()]).not.toContain('/not-recorded');
    });

    test('a rule calling the toolbar itself does not get the Evidence Mode step a second time', async () => {
        upstreamRoutes['/manual-toolbar'] = html('page');
        const evidence = jest.fn(tagging('evidence'));
        setEvidenceHack(evidence);
        const res = await request({ host: 'toolbar-hack.test', path: '/manual-toolbar' });
        expect(res.raw.toString().match(/data-checkout-proxy-evidence/g)).toHaveLength(1);
        expect(evidence).not.toHaveBeenCalled();
    });

    test('a non-HTML response of a rule calling the toolbar itself is passed on unchanged', async () => {
        upstreamRoutes['/manual-toolbar.json'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 12, etag: '"v1"' });
            res.end('{"part":"1"}');
        };
        const res = await request({ host: 'toolbar-hack.test', path: '/manual-toolbar.json' });
        expect(res.raw.toString()).toBe('{"part":"1"}');
        expect(res.headers['content-length']).toBe('12');
        expect(res.headers.etag).toBe('"v1"');
    });

    test('Evidence Mode does not make the proxy wait for the whole body of a non-HTML response', async () => {
        let finish;
        upstreamRoutes['/evidence.json'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 12, etag: '"v1"' });
            res.write('{"part":');
            finish = () => res.end('"1"}');
        };
        setEvidenceHack(tagging('evidence'));
        const res = await new Promise((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port: proxyPort,
                    path: 'http://body-hack.test/evidence.json',
                    headers: { Host: 'body-hack.test' }
                },
                (r) => {
                    const chunks = [];
                    r.on('data', (c) => {
                        chunks.push(c);
                        finish(); // only sent once the first part has reached the client
                    });
                    r.on('end', () => resolve({ headers: r.headers, raw: Buffer.concat(chunks) }));
                    r.on('error', reject);
                }
            );
            req.on('error', reject);
            req.end();
        });
        expect(res.raw.toString()).toBe('{"part":"1"}');
        expect(res.headers['content-length']).toBe('12');
        expect(res.headers.etag).toBe('"v1"');
    });
});

describe('request body', () => {
    test('a "with body" hackRequest edits the body sent upstream', async () => {
        upstreamRoutes['/post'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        };
        requestHack = withBody((opts) => {
            opts.body = JSON.stringify({ ...JSON.parse(opts.body), injected: true });
            return opts;
        });
        const res = await request({
            path: '/post',
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': 7 },
            body: '{"a":1}'
        });
        expect(res.raw.toString()).toBe('ok');
        const seen = upstreamSeen['/post'];
        expect(JSON.parse(seen.body.toString())).toEqual({ a: 1, injected: true });
        expect(Number(seen.headers['content-length'])).toBe(seen.body.length);
        await expect(waitForBody('/post', 'reqBody')).resolves.toBe('{"a":1,"injected":true}');
    });

    test('a chunked request body stays chunked after rewriting', async () => {
        upstreamRoutes['/post-chunked'] = (req, res) => res.end('ok');
        requestHack = withBody((opts) => ({ ...opts, body: opts.body + '&b=2' }));
        await request({
            path: '/post-chunked',
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'a=1'
        });
        const seen = upstreamSeen['/post-chunked'];
        expect(seen.body.toString()).toBe('a=1&b=2');
        expect(seen.headers['transfer-encoding']).toBe('chunked');
        expect(seen.headers['content-length']).toBeUndefined();
    });

    test('a GET without body stays without body when no op is set', async () => {
        upstreamRoutes['/get'] = (req, res) => res.end('fine');
        requestHack = (opts) => {
            opts.headers['x-req'] = '1';
            return opts;
        };
        const res = await request({ path: '/get' });
        expect(res.raw.toString()).toBe('fine');
        expect(upstreamSeen['/get'].headers['x-req']).toBe('1');
        expect(upstreamSeen['/get'].headers['content-length']).toBeUndefined();
    });

    test('a "with body" hackRequest can give a GET a body, sent with its Content-Length', async () => {
        upstreamRoutes['/get-body'] = (req, res) => res.end('ok');
        requestHack = withBody((opts) => ({ ...opts, body: opts.body === '' ? 'q=1' : 'unexpected' }));
        await request({ path: '/get-body' });
        expect(upstreamSeen['/get-body'].body.toString()).toBe('q=1');
        expect(upstreamSeen['/get-body'].headers['content-length']).toBe('3');
    });

    test('a client that aborts while its body is read for a "with body" hack is never sent upstream', async () => {
        const nodeUtil = require('../../util/nodeUtil.js');
        const failed = new Promise((resolve) => {
            const spy = jest.spyOn(nodeUtil, 'logError').mockImplementation((...args) => {
                if (String(args[0]).includes('failed to read the request body')) {
                    spy.mockRestore();
                    resolve(args[0]);
                }
            });
        });
        requestHack = withBody((opts) => ({ ...opts, body: 'never' }));
        const req = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: 'http://body-hack.test/aborted',
            headers: { Host: 'body-hack.test', 'content-type': 'text/plain', 'content-length': 100 }
        });
        req.on('error', () => {});
        req.write('0123456789', () => req.destroy());
        await expect(failed).resolves.toMatch(/\[HTTP Proxy\]\[127\.0\.0\.1:\d+\] failed to read the request body/);
        expect(upstreamSeen['/aborted']).toBeUndefined();
    });

    test('a hackRequest with options.useBody: true edits the request body even without a "Body" name suffix', async () => {
        upstreamRoutes['/named-post'] = (req, res) => res.end('ok');
        await request({
            path: '/named-post',
            host: 'named-hack.test',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"a":1}'
        });
        expect(JSON.parse(upstreamSeen['/named-post'].body.toString())).toEqual({ a: 1, tagged: true });
    });

    test('a body set on a request whose body is not text is ignored', async () => {
        upstreamRoutes['/upload'] = (req, res) => res.end('stored');
        requestHack = withBody((opts) => ({ ...opts, body: 'replaced' }));
        const payload = Buffer.from([0, 1, 2, 3, 255]);
        await request({
            path: '/upload',
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: payload
        });
        expect(upstreamSeen['/upload'].body.equals(payload)).toBe(true);
    });

    test('when a "with body" hackRequest throws (even a non-Error), the Console shows the notice and the original body', async () => {
        upstreamRoutes['/post-throws'] = (req, res) => res.end('ok');
        requestHack = withBody(() => {
            throw 'bad json';
        });
        await request({
            path: '/post-throws',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"a":1}'
        });
        expect(upstreamSeen['/post-throws'].body.toString()).toBe('{"a":1}');
        await expect(waitForBody('/post-throws', 'reqBody')).resolves.toBe(`${IGNORED_NOTICE('bad json')}{"a":1}`);
    });

    test('a request body still arriving when the rewrite gives up is forwarded and shown in full', async () => {
        mockRewriteWaitMs = 50;
        upstreamRoutes['/post-slow'] = (req, res) => res.end('ok');
        const seen = [];
        requestHack = withBody((opts) => {
            seen.push(opts.body);
            return { ...opts, body: 'x' };
        });
        const req = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: 'http://body-hack.test/post-slow',
            headers: { Host: 'body-hack.test', 'content-type': 'application/x-www-form-urlencoded' }
        });
        upstreamHeadHooks['/post-slow'] = () => req.end('&b=2');
        const done = new Promise((resolve, reject) => {
            req.on('response', (res) => {
                res.resume();
                res.on('end', resolve);
            });
            req.on('error', reject);
        });
        req.write('a=1');
        await done;
        expect(upstreamSeen['/post-slow'].body.toString()).toBe('a=1&b=2');
        expect(seen).toEqual([undefined]);
        await expect(waitForBody('/post-slow', 'reqBody')).resolves.toBe(
            `${IGNORED_NOTICE('body was still arriving after 30s')}a=1&b=2`
        );
    });
});

describe('HTTPS (MITM) path', () => {
    test('a "with body" hack edits a response served through the CONNECT tunnel', async () => {
        upstreamRoutes['/secure'] = (req, res) => {
            const body = '<html><body>secure</body></html>';
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length });
            res.end(body);
        };
        responseHacks[0] = withBody((opts, res) => ({ ...res, body: res.body.replace('secure', 'rewritten') }));

        const connectSocket = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: proxyPort,
                method: 'CONNECT',
                path: 'body-hack-secure.test:443'
            });
            req.on('connect', (res, socket) => resolve(socket));
            req.on('error', reject);
            req.end();
        });
        const tlsSocket = tls.connect({
            socket: connectSocket,
            servername: 'body-hack-secure.test',
            rejectUnauthorized: false
        });
        await new Promise((resolve, reject) => {
            tlsSocket.once('secureConnect', resolve);
            tlsSocket.once('error', reject);
        });
        const raw = await new Promise((resolve, reject) => {
            const chunks = [];
            tlsSocket.on('data', (c) => chunks.push(c));
            tlsSocket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            tlsSocket.on('error', reject);
            tlsSocket.write('GET /secure HTTP/1.1\r\nHost: body-hack-secure.test\r\nConnection: close\r\n\r\n');
        });
        const [head, body] = raw.split('\r\n\r\n');
        expect(head).toMatch(/^HTTP\/1\.1 200/);
        expect(head).toMatch(new RegExp(`content-length: ${Buffer.byteLength(body)}`, 'i'));
        expect(body).toBe('<html><body>rewritten</body></html>');
    });

    test('the evidence hack runs on rule-matched responses served through the CONNECT tunnel', async () => {
        upstreamRoutes['/secure-evidence'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/html', 'content-length': 27 });
            res.end('<html><body>t</body></html>');
        };
        setEvidenceHack((opts, res) => ({ ...res, body: res.body.replace('t<', 'evidence<') }));
        const connectSocket = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: proxyPort,
                method: 'CONNECT',
                path: 'body-hack-secure.test:443'
            });
            req.on('connect', (res, socket) => resolve(socket));
            req.on('error', reject);
            req.end();
        });
        const tlsSocket = tls.connect({
            socket: connectSocket,
            servername: 'body-hack-secure.test',
            rejectUnauthorized: false
        });
        await new Promise((resolve, reject) => {
            tlsSocket.once('secureConnect', resolve);
            tlsSocket.once('error', reject);
        });
        const raw = await new Promise((resolve, reject) => {
            const chunks = [];
            tlsSocket.on('data', (c) => chunks.push(c));
            tlsSocket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            tlsSocket.on('error', reject);
            tlsSocket.write('GET /secure-evidence HTTP/1.1\r\nHost: body-hack-secure.test\r\nConnection: close\r\n\r\n');
        });
        expect(raw.split('\r\n\r\n')[1]).toBe('<html><body>evidence</body></html>');
    });
});

describe('requestOptions.body in hackResponse (read-only reference)', () => {
    test('plain and gzipped POST JSON bodies are readable in hackResponse (useBody: true) on HTTP and HTTPS MITM', async () => {
        upstreamRoutes['/gql'] = (req, res) => {
            const payload = JSON.stringify({ data: { price: 100 } });
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
            res.end(payload);
        };
        responseHacks[0] = withBody((opts, res) => {
            const payload = JSON.parse(opts.body);
            if (payload.operationName === 'GetCart') {
                const body = JSON.parse(res.body);
                body.data.price = payload.coupon === 'VIP' ? 50 : 100;
                res.body = JSON.stringify(body);
            }
            return res;
        });

        // 1. Plain JSON POST over HTTP
        const r1 = await request({
            path: '/gql',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operationName: 'GetCart', coupon: 'VIP' })
        });
        expect(JSON.parse(r1.raw.toString())).toEqual({ data: { price: 50 } });
        await expect(waitForBody('/gql', 'reqBody')).resolves.toBe('{"operationName":"GetCart","coupon":"VIP"}');

        // 2. Gzipped JSON POST over HTTP
        upstreamRoutes['/gql-gz'] = upstreamRoutes['/gql'];
        const gzReq = zlib.gzipSync(JSON.stringify({ operationName: 'GetCart', coupon: 'VIP' }));
        const r2 = await request({
            path: '/gql-gz',
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': gzReq.length },
            body: gzReq
        });
        expect(JSON.parse(r2.raw.toString())).toEqual({ data: { price: 50 } });
        await expect(waitForBody('/gql-gz', 'reqBody')).resolves.toBe('{"operationName":"GetCart","coupon":"VIP"}');

        // 3. POST over HTTPS MITM CONNECT tunnel
        upstreamRoutes['/gql-https'] = upstreamRoutes['/gql'];
        const connectSocket = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: proxyPort,
                method: 'CONNECT',
                path: 'body-hack-secure.test:443'
            });
            req.on('connect', (_res, socket) => resolve(socket));
            req.on('error', reject);
            req.end();
        });
        const tlsSocket = tls.connect({
            socket: connectSocket,
            servername: 'body-hack-secure.test',
            rejectUnauthorized: false
        });
        await new Promise((resolve, reject) => {
            tlsSocket.once('secureConnect', resolve);
            tlsSocket.once('error', reject);
        });
        const postPayload = JSON.stringify({ operationName: 'GetCart', coupon: 'VIP' });
        const rawHttps = await new Promise((resolve, reject) => {
            const chunks = [];
            tlsSocket.on('data', (c) => chunks.push(c));
            tlsSocket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            tlsSocket.on('error', reject);
            tlsSocket.write(
                `POST /gql-https HTTP/1.1\r\nHost: body-hack-secure.test\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(postPayload)}\r\nConnection: close\r\n\r\n${postPayload}`
            );
        });
        expect(JSON.parse(rawHttps.split('\r\n\r\n')[1])).toEqual({ data: { price: 50 } });
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('passive tap does NOT block upstream request streaming when only hackResponse uses useBody', async () => {
        // Upstream receives chunk 1 BEFORE client sends chunk 2: this would deadlock if the proxy buffered the request first.
        let onFirstUpstreamChunk;
        const firstChunkReceived = new Promise((resolve) => {
            onFirstUpstreamChunk = resolve;
        });
        upstreamHeadHooks['/stream-req-for-resp'] = (req) => {
            req.once('data', (chunk) => {
                if (chunk.toString().includes('part1')) onFirstUpstreamChunk();
            });
        };
        upstreamRoutes['/stream-req-for-resp'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('base');
        };
        responseHacks[0] = withBody((opts, res) => {
            res.body = `${res.body}:${opts.body}`;
            return res;
        });

        const req = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: 'http://body-hack.test/stream-req-for-resp',
            headers: { Host: 'body-hack.test', 'content-type': 'text/plain' }
        });
        const responsePromise = new Promise((resolve, reject) => {
            req.on('response', (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve(Buffer.concat(chunks).toString()));
                res.on('error', reject);
            });
            req.on('error', reject);
        });
        req.write('part1-');
        await firstChunkReceived;
        req.end('part2');

        expect(await responsePromise).toBe('base:part1-part2');
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('Evidence Mode and manual injectEvidenceToolbarToBody do NOT tap request bodies', async () => {
        let inFlightDuringEvidence = -1;
        let inFlightDuringToolbar = -1;
        upstreamRoutes['/ev-post'] = (req, res) => {
            inFlightDuringEvidence = getReadonlyReqBytesInFlight();
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>ok</body></html>');
        };
        upstreamRoutes['/tb-post'] = (req, res) => {
            inFlightDuringToolbar = getReadonlyReqBytesInFlight();
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>ok</body></html>');
        };

        setEvidenceHack((opts, res) => res);
        await request({
            path: '/ev-post',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"x":"evidence-only"}'
        });
        expect(inFlightDuringEvidence).toBe(0);

        setEvidenceHack(null);
        await request({
            host: 'toolbar-hack.test',
            path: '/tb-post',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"x":"toolbar-only"}'
        });
        expect(inFlightDuringToolbar).toBe(0);
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('reuses hackRequest final body (modified, cleared, rolled back, or header-reencoded) without double collection', async () => {
        upstreamRoutes['/combo-mod'] = (req, res) => res.end('ok');
        requestHack = withBody((opts) => {
            opts.body = JSON.stringify({ ...JSON.parse(opts.body), env: 'prod' });
            return opts;
        });
        const seenMod = [];
        responseHacks[0] = withBody((opts, res) => {
            seenMod.push(opts.body);
            return res;
        });
        await request({
            path: '/combo-mod',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"env":"stg"}'
        });
        expect(seenMod).toEqual(['{"env":"prod"}']);

        // hackRequest removes body (null) -> hackResponse sees ''
        upstreamRoutes['/combo-null'] = (req, res) => res.end('ok');
        requestHack = withBody((opts) => ({ ...opts, body: null }));
        const seenNull = [];
        responseHacks[0] = withBody((opts, res) => {
            seenNull.push(opts.body);
            return res;
        });
        await request({
            path: '/combo-null',
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'remove-me'
        });
        expect(seenNull).toEqual(['']);

        // hackRequest throws (rollback to original) -> hackResponse sees original text
        upstreamRoutes['/combo-throw'] = (req, res) => res.end('ok');
        requestHack = withBody((opts) => {
            opts.body = 'broken';
            throw new Error('req fail');
        });
        const seenRollback = [];
        responseHacks[0] = withBody((opts, res) => {
            seenRollback.push(opts.body);
            return res;
        });
        await request({
            path: '/combo-throw',
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'original-req'
        });
        expect(seenRollback).toEqual(['original-req']);

        // hackRequest (useBody: false) re-encodes via requestPlan -> hackResponse sees decoded text
        upstreamRoutes['/combo-plan'] = (req, res) => res.end('ok');
        requestHack = (opts) => {
            opts.headers['content-encoding'] = 'gzip';
            return opts;
        };
        const seenPlan = [];
        responseHacks[0] = withBody((opts, res) => {
            seenPlan.push(opts.body);
            return res;
        });
        await request({
            path: '/combo-plan',
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'reencode-me'
        });
        expect(seenPlan).toEqual(['reencode-me']);
        expect(zlib.gunzipSync(upstreamSeen['/combo-plan'].body).toString()).toBe('reencode-me');
        await expect(waitForBody('/combo-plan', 'reqBody')).resolves.toBe('reencode-me');
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('isolates requestOptions.body from non-useBody hacks and ignores read-only mutations in hackResponse', async () => {
        upstreamRoutes['/ro-isolate'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('resp');
        };
        const log = [];
        responseHacks[0] = (opts, res) => {
            log.push({ fn: 0, has: 'body' in opts, val: opts.body });
            opts.body = 'spoof';
            return res;
        };
        responseHacks[1] = withBody((opts, res) => {
            log.push({ fn: 1, has: 'body' in opts, val: opts.body });
            opts.body = 'mutated-readonly';
            res.body = `${res.body}:${opts.body}`;
            return res;
        });
        const res = await request({
            path: '/ro-isolate',
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'secret-req'
        });
        expect(log).toEqual([
            { fn: 0, has: false, val: undefined },
            { fn: 1, has: true, val: 'secret-req' }
        ]);
        expect(res.raw.toString()).toBe('resp:mutated-readonly');
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('handles GET (empty string), binary POST, 204/binary responses, and 4MB Console truncation without duplicate collection', async () => {
        // 1. GET without body -> requestOptions.body === ''
        upstreamRoutes['/get-ref'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        };
        const getSeen = [];
        responseHacks[0] = withBody((opts, res) => {
            getSeen.push({ has: 'body' in opts, val: opts.body });
            return res;
        });
        await request({ path: '/get-ref', method: 'GET' });
        expect(getSeen).toEqual([{ has: true, val: '' }]);

        // 2. Binary POST -> JSON response: requestOptions.body is undefined, response.body still rewritten
        upstreamRoutes['/bin-req'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":false}');
        };
        const binReqSeen = [];
        responseHacks[0] = withBody((opts, res) => {
            binReqSeen.push({ has: 'body' in opts, val: opts.body });
            res.body = '{"ok":true}';
            return res;
        });
        const rBin = await request({
            path: '/bin-req',
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: Buffer.from([0, 1, 2, 255])
        });
        expect(binReqSeen).toEqual([{ has: false, val: undefined }]);
        expect(rBin.raw.toString()).toBe('{"ok":true}');

        // 3. JSON POST -> 204 No Content and image/png responses: requestOptions.body still offered for header edits
        upstreamRoutes['/to-204'] = (req, res) => {
            res.writeHead(204);
            res.end();
        };
        responseHacks[0] = withBody((opts, res) => {
            res.headers['x-echo-id'] = JSON.parse(opts.body).id;
            return res;
        });
        const r204 = await request({
            path: '/to-204',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"id":"req-204"}'
        });
        expect(r204.statusCode).toBe(204);
        expect(r204.headers['x-echo-id']).toBe('req-204');

        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
        upstreamRoutes['/to-png'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
            res.end(png);
        };
        const rPng = await request({
            path: '/to-png',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"id":"req-png"}'
        });
        expect(rPng.headers['x-echo-id']).toBe('req-png');
        expect(rPng.raw.equals(png)).toBe(true);

        // 4. 4MB POST (between 3MB Console cap and 8MB tap cap): hackResponse gets full 4MB, Console stores 3MB prefix
        const fourMb = 'x'.repeat(4 * 1024 * 1024);
        upstreamRoutes['/four-mb'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('done');
        };
        let seenLen = 0;
        responseHacks[0] = withBody((opts, res) => {
            seenLen = opts.body.length;
            res.body = `len=${seenLen}`;
            return res;
        });
        const r4m = await request({
            path: '/four-mb',
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': fourMb.length },
            body: fourMb
        });
        expect(seenLen).toBe(4 * 1024 * 1024);
        expect(r4m.raw.toString()).toBe(`len=${4 * 1024 * 1024}`);
        const storedReq = await waitForBody('/four-mb', 'reqBody');
        const truncHead = '[Checkout-Proxy]Raw stream is too big: over 3mb...\n\n';
        expect(storedReq.startsWith(truncHead)).toBe(true);
        expect(storedReq.slice(truncHead.length).length).toBe(3 * 1024 * 1024);
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('degrades requestOptions.body to undefined when > 8MB raw, > 32MB decoded, or > maxWaitMs while still rewriting response.body', async () => {
        // 1. > 8MB raw request body
        const nineMb = Buffer.alloc(9 * 1024 * 1024, 'b');
        upstreamRoutes['/req-9mb'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        };
        const seen9m = [];
        responseHacks[0] = withBody((opts, res) => {
            seen9m.push(opts.body);
            res.body = 'rewritten-9m';
            return res;
        });
        const r9m = await request({
            path: '/req-9mb',
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': nineMb.length },
            body: nineMb
        });
        expect(seen9m).toEqual([undefined]);
        expect(r9m.raw.toString()).toBe('rewritten-9m');
        const shown9m = await waitForBody('/req-9mb', 'reqBody');
        expect(shown9m.startsWith('[Checkout-Proxy]Raw stream is too big: over 3mb...\n\n')).toBe(true);
        expect(shown9m).not.toContain('Body modification ignored');
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // 2. Compressed request body <= 8MB raw that decompresses > 32MB (MAX_REWRITE_DECODED_BYTES)
        const gzBomb = zlib.gzipSync(Buffer.alloc(36 * 1024 * 1024, 'a'));
        upstreamRoutes['/req-bomb'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        };
        const seenBomb = [];
        responseHacks[0] = withBody((opts, res) => {
            seenBomb.push(opts.body);
            res.body = 'rewritten-bomb';
            return res;
        });
        const rBomb = await request({
            path: '/req-bomb',
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': gzBomb.length },
            body: gzBomb
        });
        expect(seenBomb).toEqual([undefined]);
        expect(rBomb.raw.toString()).toBe('rewritten-bomb');
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // 3. Slow request body exceeding mockRewriteWaitMs
        mockRewriteWaitMs = 50;
        upstreamRoutes['/req-slow-tap'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        };
        const seenSlow = [];
        responseHacks[0] = withBody((opts, res) => {
            seenSlow.push(opts.body);
            res.body = 'rewritten-slow';
            return res;
        });
        const slowReq = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: 'http://body-hack.test/req-slow-tap',
            headers: { Host: 'body-hack.test', 'content-type': 'text/plain' }
        });
        const slowDone = new Promise((resolve, reject) => {
            slowReq.on('response', (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve(Buffer.concat(chunks).toString()));
                res.on('error', reject);
            });
            slowReq.on('error', reject);
        });
        slowReq.write('first-');
        await new Promise((r) => setTimeout(r, 90));
        slowReq.end('second');
        expect(await slowDone).toBe('rewritten-slow');
        expect(seenSlow).toEqual([undefined]);
        await expect(waitForBody('/req-slow-tap', 'reqBody')).resolves.toBe('first-second');
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('independent readonly budget holds across TTFB, never starves response rewriting, and cleans up on abort', async () => {
        mockReadonlyTotalBytes = 1000;
        let releaseSlow1;
        let slow1Arrived;
        const waitSlow1 = new Promise((resolve) => {
            slow1Arrived = resolve;
        });
        upstreamRoutes['/budget-1'] = (req, res) => {
            slow1Arrived();
            releaseSlow1 = () => {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end('r1');
            };
        };
        upstreamRoutes['/budget-2'] = (req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('r2');
        };

        const seenByPath = {};
        responseHacks[0] = withBody((opts, res) => {
            seenByPath[opts.path] = opts.body;
            res.body = `${res.body}-rewritten`;
            return res;
        });

        // Req 1 holds 800 bytes in readonly budget while waiting on slow upstream TTFB
        const p1 = request({
            path: '/budget-1',
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': 800 },
            body: 'a'.repeat(800)
        });
        await waitSlow1;
        expect(getReadonlyReqBytesInFlight()).toBe(800);

        // Req 2 (500 bytes: 800 + 500 > 1000) degrades requestOptions.body to undefined,
        // yet STILL rewrites its own response body (independent of the 256MB rewrite pool!)
        const r2 = await request({
            path: '/budget-2',
            method: 'POST',
            headers: { 'content-type': 'text/plain', 'content-length': 500 },
            body: 'b'.repeat(500)
        });
        expect(seenByPath['/budget-2']).toBeUndefined();
        expect(r2.raw.toString()).toBe('r2-rewritten');
        await expect(waitForBody('/budget-2', 'reqBody')).resolves.toBe('b'.repeat(500));

        // Release Req 1: it gets its 800-byte requestOptions.body and frees the readonly budget
        releaseSlow1();
        const r1 = await p1;
        expect(seenByPath['/budget-1']).toBe('a'.repeat(800));
        expect(r1.raw.toString()).toBe('r1-rewritten');
        expect(getReadonlyReqBytesInFlight()).toBe(0);
        expect(getBufferedBytesInFlight()).toBe(0);

        // Client abort during slow TTFB releases readonly budget immediately
        let abortArrived;
        const waitAbortArrived = new Promise((resolve) => {
            abortArrived = resolve;
        });
        upstreamRoutes['/abort-ttfb'] = (req, res) => {
            abortArrived();
            const timer = setTimeout(() => {
                if (!res.destroyed) res.end('late');
            }, 5000);
            res.on('close', () => clearTimeout(timer));
        };
        const abortReq = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: 'http://body-hack.test/abort-ttfb',
            headers: { Host: 'body-hack.test', 'content-type': 'text/plain', 'content-length': 400 }
        });
        abortReq.on('error', () => {});
        abortReq.end('z'.repeat(400));
        await waitAbortArrived;
        expect(getReadonlyReqBytesInFlight()).toBe(400);
        abortReq.destroy();
        await new Promise((r) => setTimeout(r, 80));
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });
});
