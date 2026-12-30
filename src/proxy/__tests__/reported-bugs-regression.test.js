import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { duplexPair } from 'node:stream';
import forge from 'node-forge';
import { SocksClient } from 'socks';
import { CustomHttpsProxyAgent, CustomMixedAgent } from '../agent.js';
import { processBypassCorsAndUserHackForOption } from '../proxy-server.js';
import { planBodyRewrite, restoreEncodingHeaders } from '../body-rewriter.js';
import { GlobalSettingsForm } from '../../renderer/src/components/config-form.js';
import { MCP_DEFAULT_PORT } from '../../constant/constant.js';

jest.mock('electron-vite', () => ({
    defineConfig: (fn) => fn
}));
const electronViteConfig = require('../../../electron.vite.config.js').default;

describe('Bug #2: CustomHttpsProxyAgent destroys underlying proxy socket on non-200 CONNECT', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('destroys pendingProxySocket and removes it from _pendingTunnelSockets on CONNECT 407', async () => {
        const [clientSide, proxySide] = duplexPair();
        clientSide.setTimeout = jest.fn(() => clientSide);
        clientSide.setKeepAlive = jest.fn(() => clientSide);
        clientSide.setNoDelay = jest.fn(() => clientSide);
        clientSide.unref = jest.fn(() => clientSide);
        clientSide.ref = jest.fn(() => clientSide);

        proxySide.once('data', () => {
            // Reply 407 and intentionally keep socket open (simulating proxy keep-alive auth challenge)
            proxySide.write(
                'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n'
            );
        });

        jest.spyOn(net, 'connect').mockImplementation((_opts, onConnect) => {
            if (typeof onConnect === 'function') {
                setImmediate(() => onConnect());
            }
            return clientSide;
        });

        const agent = new CustomHttpsProxyAgent({
            keepAlive: true,
            proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:8888' }
        });

        const err = await new Promise((resolve) => {
            const req = https.request({ host: 'example.com', port: 443, path: '/', agent });
            req.on('error', resolve);
            req.end();
        });

        expect(err.code).toBe('ERR_PROXY_TUNNEL');
        expect(err.statusCode).toBe(407);
        expect(clientSide.destroyed).toBe(true);
        expect(agent._pendingTunnelSockets.size).toBe(0);

        proxySide.destroy();
        agent.destroy();
    });
});

describe('Bug #3: processBypassCorsAndUserHackForOption isolates throwing hackResponse and adds Vary: Origin', () => {
    test('continues chain when a hackResponse throws and sets Vary: Origin for credentialed origin', () => {
        const throwingHack = () => {
            throw new Error('boom in options');
        };
        const headerHack = (_req, res) => {
            res.headers['X-After-Throw'] = 'ok';
            return res;
        };
        const result = processBypassCorsAndUserHackForOption(
            'https://app.example.com',
            { headers: {} },
            [throwingHack, headerHack],
            '[Test]'
        );
        expect(result.code).toBe(204);
        expect(result.headers['Access-Control-Allow-Origin']).toBe('https://app.example.com');
        expect(result.headers['Access-Control-Allow-Credentials']).toBe('true');
        expect(result.headers['Vary']).toBe('Origin');
        expect(result.headers['X-After-Throw']).toBe('ok');
    });

    test('uses wildcard ACAO without Vary when requestOrigin is absent', () => {
        const result = processBypassCorsAndUserHackForOption(undefined, { headers: {} }, [], '[Test]');
        expect(result.code).toBe(204);
        expect(result.headers['Access-Control-Allow-Origin']).toBe('*');
        expect(result.headers['Vary']).toBeUndefined();
    });
});

describe('Bug #4: restoreEncodingHeaders rolls back incompatible header mutations when planBodyRewrite returns null', () => {
    test('restores deleted Content-Encoding on binary image and unsupported target charset on text', () => {
        const origBinary = { 'content-type': 'image/png', 'content-encoding': 'gzip' };
        const mutatedBinary = { 'content-type': 'image/png' };
        expect(planBodyRewrite({ originalHeaders: origBinary, finalHeaders: mutatedBinary, hasBody: true })).toBeNull();
        restoreEncodingHeaders(mutatedBinary, origBinary);
        expect(mutatedBinary['content-encoding']).toBe('gzip');

        const origHtml = { 'content-type': 'text/html; charset=utf-8' };
        const mutatedHtml = { 'content-type': 'text/html; charset=shift_jis' };
        expect(planBodyRewrite({ originalHeaders: origHtml, finalHeaders: mutatedHtml, hasBody: true })).toBeNull();
        restoreEncodingHeaders(mutatedHtml, origHtml);
        expect(mutatedHtml['content-type']).toBe('text/html; charset=utf-8');
    });
});

describe('Bug #10: CustomMixedAgent SOCKS4 IPv4 DNS and Keep-Alive pool timeout lifecycle', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('passes { family: 4 } to lookup for socks4 and rejects literal IPv6 destination', async () => {
        const seenLookupCalls = [];
        const fakeLookup = (host, opts, cb) => {
            seenLookupCalls.push({ host, opts });
            cb(null, '127.0.0.1', 4);
        };

        let capturedDest = null;
        jest.spyOn(SocksClient.prototype, 'connect').mockImplementation(function () {
            capturedDest = this.options.destination;
            setImmediate(() => this.emit('error', new Error('stop after handshake capture')));
        });

        const agent = new CustomMixedAgent(
            'http:',
            { host: '127.0.0.1', port: 1080, protocol: 'socks4', href: 'socks4://127.0.0.1:1080', isSocks: true },
            { keepAlive: false }
        );

        await expect(
            agent.connect(new EventEmitter(), {
                host: 'localhost',
                port: 80,
                lookup: fakeLookup,
                secureEndpoint: false
            })
        ).rejects.toThrow('stop after handshake capture');

        expect(seenLookupCalls).toEqual([{ host: 'localhost', opts: { family: 4 } }]);
        expect(capturedDest).toEqual({ host: '127.0.0.1', port: 80 });

        await expect(
            agent.connect(new EventEmitter(), {
                host: '::1',
                port: 80,
                lookup: fakeLookup,
                secureEndpoint: false
            })
        ).rejects.toThrow(/SOCKS4 proxy does not support IPv6/);

        agent.destroy();
    });

    test('resets per-request short timeout back to agent timeout on pooled HTTPS-over-SOCKS socket and reaps idle sockets', async () => {
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = '01';
        cert.validity.notBefore = new Date(Date.now() - 60_000);
        cert.validity.notAfter = new Date(Date.now() + 3_600_000);
        cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
        cert.setIssuer([{ name: 'commonName', value: 'localhost' }]);
        cert.sign(keys.privateKey);

        const httpsServer = https.createServer(
            {
                key: forge.pki.privateKeyToPem(keys.privateKey),
                cert: forge.pki.certificateToPem(cert),
                keepAliveTimeout: 0
            },
            (_req, res) => {
                res.writeHead(200, { 'Content-Length': '2', Connection: 'keep-alive' });
                res.end('ok');
            }
        );

        jest.spyOn(SocksClient.prototype, 'connect').mockImplementation(function () {
            const [clientRaw, serverRaw] = duplexPair();
            for (const s of [clientRaw, serverRaw]) {
                s.setKeepAlive = () => s;
                s.setNoDelay = () => s;
                s.unref = () => s;
                s.ref = () => s;
            }
            httpsServer.emit('connection', serverRaw);
            setImmediate(() => this.emit('established', { socket: clientRaw }));
        });

        const agent = new CustomMixedAgent(
            'https:',
            { host: '127.0.0.1', port: 1080, protocol: 'socks5', href: 'socks5://127.0.0.1:1080', isSocks: true },
            { keepAlive: true, timeout: 250, rejectUnauthorized: false }
        );

        const doReq = (reqTimeout) =>
            new Promise((resolve, reject) => {
                const opts = { protocol: 'https:', host: 'localhost', port: 443, path: '/', agent };
                if (reqTimeout !== undefined) opts.timeout = reqTimeout;
                const req = https.request(opts, (res) => {
                    const inFlight = req.socket.timeout;
                    const innerTimeout = req.socket._parentSocksSocket?.timeout;
                    let body = '';
                    res.on('data', (c) => (body += c));
                    res.on('end', () =>
                        setImmediate(() => {
                            const key = Object.keys(agent.freeSockets)[0];
                            const free = agent.freeSockets[key]?.[0];
                            resolve({ body, inFlight, innerTimeout, freedTimeout: free?.timeout });
                        })
                    );
                });
                req.on('error', reject);
                req.end();
            });

        const r1 = await doReq(80);
        expect(r1).toEqual({ body: 'ok', inFlight: 80, innerTimeout: undefined, freedTimeout: 250 });

        // Wait longer than req1's 80ms timeout to prove the pooled socket was NOT prematurely destroyed
        await new Promise((r) => setTimeout(r, 120));
        const r2 = await doReq(undefined);
        expect(r2).toEqual({ body: 'ok', inFlight: 250, innerTimeout: undefined, freedTimeout: 250 });

        // Idle socket should be automatically reaped by http.Agent after agent timeout (250ms)
        await new Promise((r) => setTimeout(r, 320));
        expect(Object.keys(agent.freeSockets)).toEqual([]);

        agent.destroy();
        httpsServer.close();
    });
});

describe('Bug #9b & #12d: GlobalSettingsForm.collectAi empty MCP port and electron.vite.config.js drop condition', () => {
    test('collectAi falls back to MCP_DEFAULT_PORT when mcpPort input is cleared to empty string', () => {
        const values = {
            '[data-path="ai.mcpEnabled"]': { checked: true },
            '[data-path="ai.mcpPort"]': { value: '' },
            '[data-path="ai.guiCommand"]': { value: '  custom-cli  ' },
            '[data-path="ai.guiPort"]': { value: '' }
        };
        const fakeForm = { querySelector: (sel) => values[sel] };
        const collected = GlobalSettingsForm.prototype.collectAi.call({}, fakeForm);
        expect(collected).toEqual({
            mcpEnabled: true,
            mcpPort: MCP_DEFAULT_PORT,
            guiCommand: 'custom-cli',
            guiPort: ''
        });
    });

    test('electron.vite.config.js drops console/debugger in production and keeps them in development', () => {
        const prodCfg = electronViteConfig({ command: 'build', mode: 'production' });
        const devCfg = electronViteConfig({ command: 'serve', mode: 'development' });
        expect(prodCfg.esbuild.drop).toEqual(['console', 'debugger']);
        expect(devCfg.esbuild.drop).toEqual([]);
    });
});
