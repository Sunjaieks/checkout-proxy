/**
 * Integration tests for Upgrade (WebSocket) requests through the real proxy-server.js: the handshake goes to
 * the rule's target / upstream proxy, then both sockets are piped untouched. The upstream is a raw echo
 * server that answers 101 and sends back every byte it receives.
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
const forge = require('node-forge');
const {
    getStartServers,
    generateRootCA,
    loadRootCA,
    clearAgentCache,
    setBodyStorageCallback,
    setConsoleLogCallback
} = require('../proxy-server.js');

const listen0 = (server) =>
    new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });

const handshakes = []; // what the echo upstream received: { url, headers }
const echoSockets = new Set();
const onEchoUpgrade = (req, socket, head) => {
    handshakes.push({ url: req.url, headers: req.headers });
    echoSockets.add(socket);
    socket.once('close', () => echoSockets.delete(socket));
    if (req.url === '/forbidden') {
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nno');
        return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    if (head.length) socket.write(head);
    socket.pipe(socket);
};

const entries = new Map(); // logId -> merged Console entry
const bodies = new Map();
const entryFor = (path) => [...entries.values()].find((e) => e.path === path);

let profile;
let echo;
let echoPort;
let plainEcho;
let tlsEcho;
let upstreamProxy;
let upstreamProxySeen = [];
let started;
let proxyPort;
let closedPort;

beforeAll(async () => {
    const { key, cert, keyIdentifier } = generateRootCA();
    loadRootCA(key, cert, keyIdentifier);

    echo = http.createServer((req, res) => res.end(`plain ${req.url}`));
    echo.on('upgrade', onEchoUpgrade);
    echoPort = await listen0(echo);
    plainEcho = http.createServer((req, res) => res.end());
    plainEcho.on('upgrade', onEchoUpgrade);
    await listen0(plainEcho);
    tlsEcho = https.createServer({ key: forge.pki.privateKeyToPem(key), cert: forge.pki.certificateToPem(cert) }, (req, res) =>
        res.end()
    );
    tlsEcho.on('upgrade', onEchoUpgrade);
    const tlsEchoPort = await listen0(tlsEcho);

    // A plain HTTP proxy that only tunnels CONNECT, remembering where it was asked to go.
    upstreamProxy = http.createServer((req, res) => res.end());
    upstreamProxy.on('connect', (req, socket) => {
        upstreamProxySeen.push(req.url);
        const [host, port] = req.url.split(':');
        const out = net.connect(Number(port), host, () => {
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            out.pipe(socket).pipe(out);
        });
        out.on('error', () => socket.destroy());
        socket.on('error', () => out.destroy());
    });
    // ...and passes on an absolute-form Upgrade (a ws:// handshake) to its target.
    upstreamProxy.on('upgrade', (req, socket, head) => {
        upstreamProxySeen.push(`upgrade ${req.url}`);
        const target = new URL(req.url);
        const out = net.connect(Number(target.port), target.hostname, () => {
            const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
            for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
            out.write(lines.join('\r\n') + '\r\n\r\n');
            if (head.length) out.write(head);
            out.pipe(socket).pipe(out);
        });
        out.on('error', () => socket.destroy());
        socket.on('error', () => out.destroy());
    });
    const upstreamProxyPort = await listen0(upstreamProxy);

    const closed = net.createServer();
    closedPort = await listen0(closed);
    await new Promise((r) => closed.close(r));

    setConsoleLogCallback((entry) => entries.set(entry.__ID__, { ...entries.get(entry.__ID__), ...entry }));
    setBodyStorageCallback((id, type, body) => bodies.set(id, { ...bodies.get(id), [type]: body }));

    profile = {
        name: 'websocket-relay-test',
        fromGlobal: { recording: true },
        proxy: {
            proxyUrl: `http://127.0.0.1:${upstreamProxyPort}`,
            hostUsingProxy: ['localhost'],
            hostBypassProxy: [],
            httpFixedRule: {
                'ws-plain.test:80': {
                    target: `http://127.0.0.1:${echoPort}`,
                    hackRequest: [() => ({ hostname: 'never.used' })]
                },
                'ws-down.test:80': { target: `http://127.0.0.1:${closedPort}` },
                'http-in-tunnel.test:80': { target: `http://127.0.0.1:${echoPort}` }
            },
            httpsFixedRule: {
                'ws-secure.test:443': { target: `https://localhost:${tlsEchoPort}` },
                'ws-keep-host.test:443': { target: `https://localhost:${tlsEchoPort}`, keepHostHeader: true },
                'ws-custom-proxy.test:443': {
                    target: `https://localhost:${tlsEchoPort}`,
                    customizedProxy: `http://127.0.0.1:${upstreamProxyPort}`
                },
                // An HTTPS rule only: plain text sent through a CONNECT to it is tunnelled as is.
                [`127.0.0.1:${echoPort}`]: { target: 'https://localhost:1' }
            }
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
    handshakes.length = 0;
    upstreamProxySeen = [];
});

afterAll(async () => {
    clearAgentCache();
    echoSockets.forEach((socket) => socket.destroy());
    await new Promise((r) => echo.close(r));
    await new Promise((r) => plainEcho.close(r));
    await new Promise((r) => tlsEcho.close(r));
    await new Promise((r) => upstreamProxy.close(r));
    await new Promise((r) => started.startedHttpServer.shutdown(r));
    setConsoleLogCallback(null);
    setBodyStorageCallback(null);
});

const HANDSHAKE_HEADERS = 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n';

// Reads from `socket` until the response head is complete; resolves { head, rest }.
const readHead = (socket) =>
    new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const end = buf.indexOf('\r\n\r\n');
            if (end < 0) return;
            socket.off('data', onData);
            resolve({ head: buf.subarray(0, end).toString(), rest: buf.subarray(end + 4) });
        };
        socket.on('data', onData);
        socket.once('error', reject);
        socket.once('close', () => resolve({ head: buf.toString(), rest: Buffer.alloc(0) }));
    });

const readExactly = (socket, length, initial = Buffer.alloc(0)) =>
    new Promise((resolve, reject) => {
        let buf = initial;
        if (buf.length >= length) return resolve(buf);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (buf.length < length) return;
            socket.off('data', onData);
            resolve(buf);
        };
        socket.on('data', onData);
        socket.once('error', reject);
    });

const readToEnd = (socket, initial) =>
    new Promise((resolve) => {
        const chunks = [initial];
        socket.on('data', (c) => chunks.push(c));
        socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
    });

// ws:// in absolute form to the proxy port, as non-browser clients send it (browsers tunnel ws:// with CONNECT).
const openPlain = async (url, host) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    await new Promise((r) => socket.once('connect', r));
    socket.write(`GET ${url} HTTP/1.1\r\nHost: ${host}\r\n${HANDSHAKE_HEADERS}\r\n`);
    return { socket, ...(await readHead(socket)) };
};

const connectTunnel = (authority) =>
    new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: authority });
        req.on('connect', (res, socket) => resolve(socket));
        req.on('error', reject);
        req.end();
    });

// ws:// as browsers send it: plain text inside a CONNECT tunnel, the handshake in origin form.
const openTunnelled = async (authority, path) => {
    const socket = await connectTunnel(authority);
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${authority.replace(/:80$/, '')}\r\n${HANDSHAKE_HEADERS}\r\n`);
    return { socket, ...(await readHead(socket)) };
};

// wss://: CONNECT, TLS terminated by the proxy, then the handshake in origin form.
const openSecure = async (host, path = '/socket', port = 443) => {
    const authority = port === 443 ? host : `${host}:${port}`;
    const connectSocket = await connectTunnel(`${host}:${port}`);
    const socket = tls.connect({ socket: connectSocket, servername: host, rejectUnauthorized: false });
    await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
    });
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${authority}\r\n${HANDSHAKE_HEADERS}\r\n`);
    return { socket, ...(await readHead(socket)) };
};

const expectEcho = async ({ socket, rest }) => {
    socket.write('ping-1');
    expect((await readExactly(socket, 6, rest)).toString()).toBe('ping-1');
    socket.write('ping-2');
    expect((await readExactly(socket, 6)).toString()).toBe('ping-2');
};

describe('WebSocket relay', () => {
    test('ws:// through the HTTP port reaches the rule target, without running hack functions', async () => {
        const conn = await openPlain('http://ws-plain.test/chat?x=1', 'ws-plain.test');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(handshakes[0].url).toBe('/chat?x=1');
        expect(handshakes[0].headers.upgrade).toBe('websocket');
        expect(handshakes[0].headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
    });

    test('wss:// through the CONNECT tunnel reaches the rule target and is recorded as a handshake', async () => {
        const conn = await openSecure('ws-secure.test', '/live');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(handshakes[0].headers.host).toMatch(/^localhost:\d+$/);
        const entry = entryFor('/live');
        expect(entry).toMatchObject({ method: 'GET', code: '101', protocol: 'wss/1.1', proxyUrl: 'none' });
        expect(entry.resHeaders.upgrade).toBe('websocket');
        expect(bodies.get(entry.__ID__).resBody).toMatch(/relayed, not recorded/);
    });

    test('with recording off the handshake is relayed but not recorded', async () => {
        profile.fromGlobal.recording = false;
        try {
            const conn = await openSecure('ws-secure.test', '/quiet');
            expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
            await expectEcho(conn);
            conn.socket.destroy();
        } finally {
            profile.fromGlobal.recording = true;
        }
        expect(entryFor('/quiet')).toBeUndefined();
    });

    test('keepHostHeader keeps the Host header the browser sent', async () => {
        const conn = await openSecure('ws-keep-host.test');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        conn.socket.destroy();
        expect(handshakes[0].headers.host).toBe('ws-keep-host.test');
    });

    test("the rule's customizedProxy carries the handshake", async () => {
        const conn = await openSecure('ws-custom-proxy.test', '/custom');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(upstreamProxySeen).toEqual([expect.stringMatching(/^localhost:\d+$/)]);
        expect(entryFor('/custom').proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    });

    test("a host in hostUsingProxy goes through the profile's proxyUrl", async () => {
        const port = tlsEcho.address().port;
        const conn = await openSecure('localhost', '/profile-proxy', port);
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(upstreamProxySeen).toEqual([`localhost:${port}`]);
    });

    test('an answer other than 101 is passed on and the connection closed', async () => {
        const conn = await openSecure('ws-secure.test', '/forbidden');
        expect(conn.head).toMatch(/^HTTP\/1\.1 403 /);
        expect(await readToEnd(conn.socket, conn.rest)).toBe('no');
        expect(entryFor('/forbidden').code).toBe('403');
    });

    test('an unreachable target gets the client a 502', async () => {
        const conn = await openPlain('http://ws-down.test/down', 'ws-down.test');
        expect(conn.head).toMatch(/^HTTP\/1\.1 502 /);
        expect(await readToEnd(conn.socket, conn.rest)).toMatch(/^\[Checkout-Proxy\]Upgrade request error!/);
        expect(entryFor('/down').code).toBe('failed');
    });

    test('closing the client closes the upstream connection', async () => {
        const conn = await openSecure('ws-secure.test', '/close');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        const upstreamClosed = new Promise((resolve) => {
            tlsEcho.once('upgrade', (req, socket) => socket.once('close', () => resolve('closed')));
        });
        const second = await openSecure('ws-secure.test', '/close-2');
        second.socket.destroy();
        await expect(upstreamClosed).resolves.toBe('closed');
        conn.socket.destroy();
    });

    test('a host without a rule is relayed directly and not recorded', async () => {
        const port = echo.address().port;
        const conn = await openPlain(`http://127.0.0.1:${port}/no-rule`, `127.0.0.1:${port}`);
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(upstreamProxySeen).toEqual([]);
        expect(entryFor('/no-rule')).toBeUndefined();
    });

    test('an upgrade target the URL parser rejects gets a 400', async () => {
        const conn = await openPlain('http://a%zz/bad', 'a');
        expect(conn.head).toMatch(/^HTTP\/1\.1 400 /);
        conn.socket.destroy();
    });

    test("a browser's ws:// (CONNECT host:80, then plain text) follows the HTTP rule and is recorded", async () => {
        const conn = await openTunnelled('ws-plain.test:80', '/browser?x=1');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(handshakes[0].url).toBe('/browser?x=1');
        expect(handshakes[0].headers.host).toBe(`127.0.0.1:${echoPort}`);
        expect(entryFor('/browser?x=1')).toMatchObject({ code: '101', protocol: 'ws/1.1', host: '127.0.0.1' });
    });

    test("a browser's ws:// to a host in hostUsingProxy goes through the profile's proxyUrl", async () => {
        const conn = await openTunnelled(`localhost:${echoPort}`, '/tunnelled-profile-proxy');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(upstreamProxySeen).toEqual([`upgrade http://localhost:${echoPort}/tunnelled-profile-proxy`]);
    });

    test('a plain request inside the tunnel follows the HTTP rule; /download-ca is passed on', async () => {
        const socket = await connectTunnel('http-in-tunnel.test:80');
        socket.write('GET /download-ca HTTP/1.1\r\nHost: http-in-tunnel.test\r\nConnection: close\r\n\r\n');
        const { head, rest } = await readHead(socket);
        expect(head).toMatch(/^HTTP\/1\.1 200 /);
        expect(await readToEnd(socket, rest)).toBe('plain /download-ca');
        expect(entryFor('/download-ca')).toMatchObject({ code: '200', host: '127.0.0.1' });
    });

    test('plain text through a CONNECT to a host with an HTTPS rule only is tunnelled as is', async () => {
        const conn = await openTunnelled(`127.0.0.1:${echoPort}`, '/mismatch');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(entryFor('/mismatch')).toBeUndefined();
    });

    test('a CONNECT to a host without a rule is still tunnelled untouched', async () => {
        const conn = await openTunnelled(`127.0.0.1:${plainEcho.address().port}`, '/no-rule-tunnel');
        expect(conn.head).toMatch(/^HTTP\/1\.1 101 /);
        await expectEcho(conn);
        conn.socket.destroy();
        expect(entryFor('/no-rule-tunnel')).toBeUndefined();
    });

    test('an upgrade to a relative path on the HTTP port is refused', async () => {
        const socket = net.connect(proxyPort, '127.0.0.1');
        await new Promise((r) => socket.once('connect', r));
        socket.write(`GET /relative HTTP/1.1\r\nHost: x\r\n${HANDSHAKE_HEADERS}\r\n`);
        const { head } = await readHead(socket);
        expect(head).toMatch(/^HTTP\/1\.1 403 /);
        socket.destroy();
    });
});
