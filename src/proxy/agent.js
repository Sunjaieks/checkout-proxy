// Upstream proxy agents:
//  - CustomHttpProxyAgent  (extends http.Agent)  : plain-HTTP targets via http:// or https:// proxy
//  - CustomHttpsProxyAgent (extends https.Agent) : HTTPS targets via http:// or https:// proxy
//  - CustomMixedAgent      (extends http.Agent)  : HTTP and HTTPS targets via SOCKS4/4a/5/5h proxy
import http from 'node:http';
import net from 'node:net';
import { Agent as HttpsAgent } from 'node:https';
import { URL } from 'node:url';
import tls from 'node:tls';
import dns from 'node:dns';
import { logError, safeDestroy } from '../util/nodeUtil.js';
import { SocksClient } from 'socks';

const INTERNAL = Symbol('AgentBaseInternalState');

function createFakeSocket() {
    const s = new net.Socket({ writable: false });
    s.__isFake = true;
    return s;
}

function setServernameFromNonIpHost(options) {
    if (typeof options.servername === 'undefined' && options.host && !net.isIP(options.host)) {
        return { ...options, servername: options.host };
    }
    return { ...options };
}

/**
 * Detect whether a proxy URL is SOCKS.
 */
export function isSocksProxy(proxyUrl) {
    if (!proxyUrl) return false;
    try {
        const u = new URL(proxyUrl);
        const p = u.protocol.replace(':', '').toLowerCase();
        return p === 'socks' || p === 'socks4' || p === 'socks4a' || p === 'socks5' || p === 'socks5h';
    } catch {
        return false;
    }
}

/**
 * Parse SOCKS protocol string into type and DNS lookup configuration.
 * Follows RFC 1928 and the conventions established by socks-proxy-agent:
 *  - socks4:  type 4, client-side DNS lookup  (SOCKS4 only accepts IPs)
 *  - socks4a: type 4, proxy-side DNS          (SOCKS4a extension)
 *  - socks5:  type 5, client-side DNS lookup
 *  - socks5h: type 5, proxy-side DNS          ("h" = host resolved by proxy)
 *  - socks:   type 5, proxy-side DNS          (alias for socks5h)
 */
function parseSocksProtocol(protocol) {
    switch (protocol) {
        case 'socks4':
            return { type: 4, shouldLookup: true };
        case 'socks4a':
            return { type: 4, shouldLookup: false };
        case 'socks5':
            return { type: 5, shouldLookup: true };
        case 'socks5h':
        case 'socks':
        default:
            return { type: 5, shouldLookup: false };
    }
}

/**
 * Promisified DNS lookup helper that honours a custom `lookup` function
 * (matching the signature used by Node's `net.connect` and `tls.connect`).
 */
function dnsLookupAsync(host, lookupFn, lookupOptions = {}) {
    const fn = lookupFn || dns.lookup;
    return new Promise((resolve, reject) => {
        fn(host, lookupOptions, (err, address) => {
            if (err) reject(err);
            else {
                resolve(typeof address === 'string' ? address : address[0].address);
            }
        });
    });
}

/**
 * Establish a SOCKS connection to the destination through the given proxy.
 * Handles protocol type, DNS lookup, authentication, and timeout —
 * matching the behaviour of the reference `socks-proxy-agent` package.
 *
 * In-flight cancellation (`onCancelRegister`): while client-side DNS lookup or the SOCKS
 * handshake is still pending, the underlying TCP socket is not yet tracked in Node's
 * `http.Agent.sockets`. We instantiate `new SocksClient(socksOpts)` directly (rather than
 * `SocksClient.createConnection`) and expose a cancel hook so `req.destroy()` or
 * `agent.destroy()` can call `socksClient.closeSocket()` immediately and avoid leaking
 * hung upstream handshake sockets.
 */
async function socksConnect({
    proxyHost,
    proxyPort,
    proxyProtocol,
    userId,
    password,
    destHost,
    destPort,
    timeout,
    lookup,
    socketOptions,
    onCancelRegister
}) {
    const { type, shouldLookup } = parseSocksProtocol(proxyProtocol);
    let cancelled = false;
    let socksClient = null;
    // Register cancellation before any await so an early abort during DNS or SOCKS
    // negotiation immediately tears down the in-flight TCP connection.
    onCancelRegister?.(() => {
        cancelled = true;
        if (socksClient) {
            try {
                socksClient.closeSocket('SOCKS connection cancelled');
            } catch {
                safeDestroy(socksClient.socket, null, '[SocksAgent]', true);
            }
        }
    });

    // Client-side DNS resolution when required by the protocol variant.
    // Pure SOCKS4 frames only carry a 4-byte IPv4 address (no hostname or IPv6). If `dns.lookup`
    // returns an IPv6 address first on a dual-stack host (e.g. `::1` for `localhost`), the `socks`
    // library sees `net.isIPv4(host) === false` and silently falls back to a SOCKS4a domain frame
    // (`0.0.0.1` + `"::1\0"`), which strict SOCKS4 proxies reject. Force IPv4 lookup for `type === 4`
    // and reject literal IPv6 targets up front (use `socks5://` / `socks5h://` for IPv6).
    let host = destHost;
    if (shouldLookup && host && net.isIP(host) === 0) {
        host = await dnsLookupAsync(host, lookup, type === 4 ? { family: 4 } : {});
        if (cancelled) {
            throw new Error('SOCKS connection cancelled');
        }
    }
    if (type === 4 && net.isIPv6(host)) {
        throw new Error(`SOCKS4 proxy does not support IPv6 destination: ${host}`);
    }

    const proxy = {
        host: proxyHost,
        port: Number(proxyPort),
        type
    };
    if (userId) {
        Object.defineProperty(proxy, 'userId', { value: userId, enumerable: false });
    }
    if (password != null) {
        Object.defineProperty(proxy, 'password', { value: password, enumerable: false });
    }

    const resolvedSocketOptions = typeof lookup === 'function' ? { ...socketOptions, lookup } : (socketOptions ?? undefined);
    const socksOpts = {
        proxy,
        command: 'connect',
        destination: { host, port: Number(destPort) },
        socket_options: resolvedSocketOptions
    };
    if (timeout != null && timeout > 0) {
        socksOpts.timeout = timeout;
    }

    if (cancelled) {
        throw new Error('SOCKS connection cancelled');
    }

    const { socket } = await new Promise((resolve, reject) => {
        try {
            socksClient = new SocksClient(socksOpts);
            socksClient.once('established', (info) => {
                socksClient.removeAllListeners();
                resolve(info);
            });
            socksClient.once('error', (err) => {
                socksClient.removeAllListeners();
                reject(err);
            });
            socksClient.connect();
        } catch (err) {
            reject(err);
        }
    });

    // Guard against cancellation racing right as the SOCKS handshake resolves.
    if (cancelled) {
        safeDestroy(socket, null, '[SocksAgent]', true);
        throw new Error('SOCKS connection cancelled');
    }

    // Do NOT hard-bind `socket.setTimeout(timeout)` + `socket.on('timeout', () => socket.destroy())`
    // on this raw SOCKS socket. Legacy `socks-proxy-agent` did that because `agent-base` <= v6 did not
    // use Node's native `http.Agent` pooling pipeline. Here `CustomMixedAgent` extends `http.Agent` via
    // `super.createSocket()`, which already reaps idle `freeSockets` and emits `req`'s `'timeout'` on
    // the top-level socket; destroying the inner `socksSocket` behind an HTTPS `TLSSocket` breaks
    // keep-alive pooling and bypasses `proxyReq`'s timeout handler. Timeout is armed on the managed
    // top-level socket in `CustomMixedAgent.createConnection(options)` instead.
    return socket;
}

/**
 * SOCKS proxy agent for HTTP and HTTPS targets (kept under `CustomMixedAgent`
 * for compatibility with existing callers and tests).
 */
export class CustomMixedAgent extends http.Agent {
    proxyUsername;
    proxyPassword;
    proxyProtocol;
    socketOptions;
    proxyUrl;
    // Track cancel callbacks for async SOCKS handshakes not yet registered in `this.sockets`,
    // so `destroy()` can immediately close every pending upstream connection.
    _pendingCancels = new Set();
    _destroyed = false;

    constructor(protocol, proxy, opts) {
        super(opts);
        this[INTERNAL] = { protocol };
        this.connectOpts = {
            host: proxy.host,
            port: proxy.port
        };
        this.proxyUsername = proxy.username;
        this.proxyPassword = proxy.password;
        this.proxyProtocol = proxy.protocol;
        this.proxyUrl = proxy.href;
        this.socketOptions = opts?.socketOptions ?? null;
    }

    destroy(err) {
        // Mark destroyed and abort all in-flight SOCKS handshakes before draining pooled sockets.
        this._destroyed = true;
        for (const cancel of this._pendingCancels) {
            try {
                cancel();
            } catch {}
        }
        this._pendingCancels.clear();
        return super.destroy(err);
    }

    isSecureEndpoint() {
        return this[INTERNAL].protocol === 'https:';
    }

    // In order to support async signatures in `connect()` and Node's native
    // connection pooling in `http.Agent`, the array of sockets for each origin
    // has to be updated synchronously when `maxSockets` / `maxTotalSockets` is finite.
    incrementSockets(name) {
        if (this.maxSockets === Infinity && this.maxTotalSockets === Infinity) {
            return null;
        }
        if (!this.sockets[name]) {
            this.sockets[name] = [];
        }
        const fakeSocket = createFakeSocket();
        this.sockets[name].push(fakeSocket);
        this.totalSocketCount++;
        return fakeSocket;
    }

    decrementSockets(name, socket) {
        const socketsArr = this.sockets[name];
        if (!socket || !socketsArr) return;
        if (socketsArr.length < 1) {
            delete this.sockets[name];
            return;
        }
        const index = socketsArr.indexOf(socket);
        if (index !== -1) {
            socketsArr.splice(index, 1);
            this.totalSocketCount--;
            if (socketsArr.length === 0) {
                delete this.sockets[name];
            }
        }
        try {
            if (socket.__isFake) socket.destroy();
        } catch (e) {
            logError('Error occurred while destroying fake socket:', e);
        }
    }

    getName(options) {
        if (this.isSecureEndpoint()) {
            return HttpsAgent.prototype.getName.call(this, options);
        }
        return super.getName(options);
    }

    createSocket(req, options, cb) {
        if (this._destroyed || req.destroyed) {
            cb(new Error('Agent or request already destroyed'));
            return;
        }
        // Because `this.connect()` is async, an in-flight SOCKS connection is not yet in
        // `this.sockets`. Bind cancellation to both `agent.destroy()` (via `_pendingCancels`)
        // and `req.once('close')` so an aborted client request never leaks a stalled SOCKS socket.
        let cancelInFlight = null;
        const cancelWrapper = () => cancelInFlight?.();
        this._pendingCancels.add(cancelWrapper);
        const onReqClose = () => {
            this._pendingCancels.delete(cancelWrapper);
            cancelWrapper();
        };
        req.once('close', onReqClose);

        // `this.connect()` runs before `super.createSocket()` merges `this.options`, so merge
        // `this.options` and resolve `timeout` explicitly so the async SOCKS handshake itself
        // honours the configured request/agent timeout.
        const connectOpts = {
            ...this.options,
            ...options,
            timeout: req.timeout || options.timeout || this.options.timeout || undefined,
            secureEndpoint: this.isSecureEndpoint(),
            onCancelRegister: (fn) => {
                cancelInFlight = fn;
                if (this._destroyed || req.destroyed) fn();
            }
        };
        const name = this.getName(connectOpts);
        const fakeSocket = this.incrementSockets(name);
        Promise.resolve()
            .then(() => this.connect(req, connectOpts))
            .then(
                (socket) => {
                    req.removeListener('close', onReqClose);
                    this._pendingCancels.delete(cancelWrapper);
                    this.decrementSockets(name, fakeSocket);
                    // Fallback teardown if the agent or request was destroyed right before resolution.
                    if (this._destroyed || req.destroyed) {
                        safeDestroy(socket?._parentSocksSocket, null, '[SocksAgent]', true);
                        safeDestroy(socket, null, '[SocksAgent]', true);
                        return;
                    }
                    this[INTERNAL].currentSocket = socket;
                    super.createSocket(req, options, cb);
                },
                (err) => {
                    req.removeListener('close', onReqClose);
                    this._pendingCancels.delete(cancelWrapper);
                    this.decrementSockets(name, fakeSocket);
                    cb(err);
                }
            );
    }

    createConnection(options) {
        const socket = this[INTERNAL].currentSocket;
        this[INTERNAL].currentSocket = undefined;
        if (!socket) {
            throw new Error('No socket was returned in the `connect()` function');
        }
        // Native `http.Agent.createSocket()` expects `createConnection(options)` (like `net.connect`)
        // to arm `options.timeout` on the returned top-level socket (`net.Socket` for HTTP,
        // `tls.TLSSocket` for HTTPS). Unlike stock `agent-base` v7 — which ignores `options` here —
        // setting it lets Node's built-in `http.Agent` listeners reap idle sockets in `freeSockets`
        // and surface in-flight timeouts on `proxyReq` identically to native `http.Agent`/`https.Agent`.
        if (options?.timeout) {
            socket.setTimeout(options.timeout);
        }
        return socket;
    }

    get defaultPort() {
        return this.isSecureEndpoint() ? 443 : 80;
    }
    set defaultPort(v) {}

    get protocol() {
        return this[INTERNAL].protocol;
    }
    set protocol(v) {}

    async connect(req, opts) {
        const decodedUser = this.proxyUsername ? decodeURIComponent(this.proxyUsername) : undefined;
        const decodedPass = this.proxyPassword ? decodeURIComponent(this.proxyPassword) : undefined;

        if (!opts.secureEndpoint) {
            const socket = await socksConnect({
                proxyHost: this.connectOpts.host,
                proxyPort: this.connectOpts.port,
                proxyProtocol: this.proxyProtocol,
                userId: decodedUser,
                password: decodedPass,
                destHost: opts.host || opts.hostname,
                destPort: opts.port || 80,
                timeout: opts.timeout,
                lookup: opts.lookup,
                socketOptions: this.socketOptions,
                onCancelRegister: opts.onCancelRegister
            });
            req.emit('proxy', { proxy: this.proxyUrl, socket });
            return socket;
        }

        if (!opts.host) {
            throw new TypeError('No "host" provided');
        }

        const socksSocket = await socksConnect({
            proxyHost: this.connectOpts.host,
            proxyPort: this.connectOpts.port,
            proxyProtocol: this.proxyProtocol,
            userId: decodedUser,
            password: decodedPass,
            destHost: opts.host,
            destPort: opts.port || 443,
            timeout: opts.timeout,
            lookup: opts.lookup,
            socketOptions: this.socketOptions,
            onCancelRegister: opts.onCancelRegister
        });
        req.emit('proxy', { proxy: this.proxyUrl, socket: socksSocket });
        const copiedOpts = setServernameFromNonIpHost(opts);
        ['host', 'path', 'port', 'onCancelRegister'].forEach((key) => void delete copiedOpts[key]);
        const tlsSocket = tls.connect({ ...copiedOpts, socket: socksSocket });
        // Expose underlying SOCKS socket so protocol upgrades (wss://) can clear its idle timeout.
        tlsSocket._parentSocksSocket = socksSocket;
        // Memory-leak fix: do NOT capture `req` (the initial ClientRequest) inside this listener.
        // Previously, `tlsSocket.once('error', (err) => req.destroy(err))` retained the completed
        // first request and its closure context for the entire lifetime of a pooled keep-alive
        // TLSSocket. Node's `http.Agent` already forwards socket errors to whichever request
        // currently owns the socket, so we only tear down the socket pair here.
        tlsSocket.on('error', (error) => {
            logError('[socks-agent-error]', error.message);
            safeDestroy(socksSocket, null, '[SocksAgent]', true);
            safeDestroy(tlsSocket, null, '[SocksAgent]', true);
        });
        tlsSocket.once('close', () => safeDestroy(socksSocket, null, '[SocksAgent]', true));
        return tlsSocket;
    }
}

/**
 * Subclass of Node's built-in `http.Agent` for forwarding plain-HTTP targets (and `ws://`
 * upgrades) through an `http://` or `https://` upstream proxy.
 *
 * `proxyEnv` is intentionally omitted so `ClientRequest` skips `rewriteForProxiedHttp` /
 * `validateRequestAuthority` (which throws `ERR_INVALID_ARG_VALUE` or overwrites `Host`
 * whenever `keepHostHeader: true` or `hackRequest` sets a custom `Host` header). Instead,
 * `addRequest()` rewrites `req.path` into absolute-URI form from the target authority while
 * leaving `Host` untouched, and `createConnection()` synchronously connects to the proxy.
 */
export class CustomHttpProxyAgent extends http.Agent {
    proxyConnectOpts;
    proxyProtocol;
    proxyAuth;

    constructor(proxy, options) {
        super(options);
        this.proxyProtocol = proxy.protocol;
        this.proxyConnectOpts = {
            host: proxy.host,
            port: proxy.port,
            ...(proxy.protocol === 'https'
                ? {
                      ALPNProtocols: ['http/1.1'],
                      rejectUnauthorized: options?.rejectUnauthorized ?? false,
                      ...(proxy.host && !net.isIP(proxy.host) ? { servername: proxy.host } : {})
                  }
                : {})
        };
        if (proxy.username || proxy.password) {
            const auth = `${decodeURIComponent(proxy.username ?? '')}:${decodeURIComponent(proxy.password ?? '')}`;
            this.proxyAuth = `Basic ${Buffer.from(auth).toString('base64')}`;
        } else {
            this.proxyAuth = null;
        }
    }

    addRequest(req, opts, ...rest) {
        const normalizedOpts = typeof opts === 'string' ? { host: opts, port: rest[0], localAddress: rest[1] } : (opts ?? {});
        const prevHeader = req._header;
        req._header = null;

        if (req.method !== 'CONNECT' && !(req.method === 'OPTIONS' && req.path === '*')) {
            if (!/^https?:\/\//i.test(req.path)) {
                const rawHost = String(normalizedOpts.host || normalizedOpts.hostname || 'localhost').replace(/^\[|\]$/g, '');
                const host = net.isIPv6(rawHost) ? `[${rawHost}]` : rawHost;
                const portPart = normalizedOpts.port && Number(normalizedOpts.port) !== 80 ? `:${normalizedOpts.port}` : '';
                const pathPart = req.path.startsWith('/') ? req.path : `/${req.path}`;
                req.path = `http://${host}${portPart}${pathPart}`;
            }
        }

        if (this.proxyAuth) {
            req.setHeader('Proxy-Authorization', this.proxyAuth);
        }
        req.setHeader('Proxy-Connection', this.keepAlive ? 'keep-alive' : 'close');

        if (prevHeader) {
            let bodyTail = '';
            if (req.outputData && req.outputData.length > 0) {
                const first = req.outputData[0].data;
                if (typeof first === 'string' && first.startsWith(prevHeader)) {
                    bodyTail = first.slice(prevHeader.length);
                    req.outputSize -= first.length;
                    req.outputData.shift();
                }
            }
            req._headerSent = false;
            req._implicitHeader();
            if (bodyTail) {
                req.outputData.push({ data: bodyTail, encoding: 'latin1', callback: null });
                req.outputSize += bodyTail.length;
            }
        }

        return super.addRequest(req, opts, ...rest);
    }

    createConnection(...args) {
        const normalized = net._normalizeArgs(args);
        const opts = normalized[0];
        const cb = normalized[1];
        const lookup = opts?.lookup ?? this.options?.lookup;
        const connectOpts = {
            ...this.proxyConnectOpts,
            ...(opts?.keepAlive ? { keepAlive: opts.keepAlive, keepAliveInitialDelay: opts.keepAliveInitialDelay } : {}),
            ...(opts?.noDelay !== undefined ? { noDelay: opts.noDelay } : {}),
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
            ...(typeof lookup === 'function' ? { lookup } : {})
        };
        if (this.proxyProtocol === 'https') {
            return tls.connect(connectOpts, cb);
        }
        return net.connect(connectOpts, cb);
    }
}

/**
 * Subclass of Node's built-in `https.Agent` (`proxyEnv`) for HTTPS targets via an `http://` or
 * `https://` upstream proxy. Forwards custom `lookup` (`lookupCached`) and TLS proxy options
 * (`ALPNProtocols`, SNI `servername`, `rejectUnauthorized`) into `proxyConnectionOptions`, which
 * Node's internal `ProxyConfig` otherwise initializes with `{ host, port }` only.
 *
 * In-flight tunnel teardown fix: while waiting for the upstream proxy's `CONNECT 200` response,
 * Node marks the proxy TCP/TLS socket with `kWaitForProxyTunnel = true` and intentionally withholds
 * it from `this.sockets` until the tunnel is established. Because of that, calling `req.destroy()`
 * or `agent.destroy()` mid-CONNECT would leak the pending upstream socket. We track every socket
 * created by `createConnection()` in `_pendingTunnelSockets` and link it to `req.once('close')`
 * and `destroy()` so aborted or shut-down tunnels are destroyed immediately.
 */
export class CustomHttpsProxyAgent extends HttpsAgent {
    proxyConnectionOptions;
    // Pending proxy-connection sockets awaiting CONNECT 200 (not yet tracked by `this.sockets`).
    _pendingTunnelSockets = new Set();
    _captureNextTunnelSocket = null;
    _destroyed = false;

    constructor(options) {
        super(options);
        const sym = Object.getOwnPropertySymbols(this).find((s) => s.description === 'kProxyConfig');
        const proxyConfig = sym ? this[sym] : null;
        this.proxyConnectionOptions = proxyConfig?.proxyConnectionOptions ?? null;
        if (this.proxyConnectionOptions) {
            if (typeof options?.lookup === 'function') {
                this.proxyConnectionOptions.lookup = options.lookup;
            }
            if (proxyConfig.protocol === 'https:') {
                this.proxyConnectionOptions.ALPNProtocols ??= ['http/1.1'];
                if (this.proxyConnectionOptions.host && !net.isIP(this.proxyConnectionOptions.host)) {
                    this.proxyConnectionOptions.servername ??= this.proxyConnectionOptions.host;
                }
                if (options?.rejectUnauthorized !== undefined) {
                    this.proxyConnectionOptions.rejectUnauthorized = options.rejectUnauthorized;
                }
            }
        }
    }

    destroy(err) {
        // Destroy in-flight CONNECT tunnel sockets that Node's `super.destroy()` does not know about yet.
        this._destroyed = true;
        for (const s of this._pendingTunnelSockets) {
            safeDestroy(s, null, '[CustomHttpsProxyAgent]', true);
        }
        this._pendingTunnelSockets.clear();
        return super.destroy(err);
    }

    createSocket(req, options, cb) {
        if (this._destroyed || req.destroyed) {
            cb(new Error('Agent or request already destroyed'));
            return;
        }
        // Capture the underlying proxy socket created synchronously inside `super.createSocket`
        // so aborting `req` before CONNECT 200 tears down the stalled upstream socket immediately.
        let pendingProxySocket = null;
        let tunnelSettled = false;
        const onReqClose = () => {
            if (!tunnelSettled && pendingProxySocket && !pendingProxySocket.destroyed) {
                safeDestroy(pendingProxySocket, null, '[CustomHttpsProxyAgent]', true);
            }
        };
        req.once('close', onReqClose);

        const prevCapture = this._captureNextTunnelSocket;
        this._captureNextTunnelSocket = (sock) => {
            pendingProxySocket = sock;
        };
        try {
            super.createSocket(req, options, (err, tlsOrRawSocket) => {
                tunnelSettled = true;
                req.removeListener('close', onReqClose);
                if (pendingProxySocket) {
                    this._pendingTunnelSockets.delete(pendingProxySocket);
                }
                // On non-200 CONNECT responses (e.g. 407/403/502), Node 24's built-in `https.Agent`
                // (`proxyEnv`) clears `socket.setTimeout(0)` before returning `err`, leaving the
                // underlying TCP connection open and unmanaged if the proxy keeps it alive. Explicitly
                // destroy both handles here so failed tunnels never leak sockets/FDs.
                if (err) {
                    safeDestroy(tlsOrRawSocket, null, '[CustomHttpsProxyAgent]', true);
                    safeDestroy(pendingProxySocket, null, '[CustomHttpsProxyAgent]', true);
                    cb(err);
                    return;
                }
                // Secondary guard: if the tunnel completed right after `req` or `agent` was destroyed,
                // tear down both the upgraded TLS socket and the raw proxy socket instead of pooling them.
                if (tlsOrRawSocket && (this._destroyed || req.destroyed)) {
                    safeDestroy(tlsOrRawSocket, null, '[CustomHttpsProxyAgent]', true);
                    safeDestroy(pendingProxySocket, null, '[CustomHttpsProxyAgent]', true);
                    return;
                }
                cb(null, tlsOrRawSocket);
            });
        } finally {
            this._captureNextTunnelSocket = prevCapture;
        }
    }

    createConnection(...args) {
        if (this.proxyConnectionOptions) {
            const opts =
                (args[0] !== null && typeof args[0] === 'object' && args[0]) ||
                (args[1] !== null && typeof args[1] === 'object' && args[1]) ||
                (args[2] !== null && typeof args[2] === 'object' && args[2]) ||
                null;
            const lookup = opts?.lookup ?? this.options?.lookup;
            if (typeof lookup === 'function') {
                this.proxyConnectionOptions.lookup = lookup;
            } else {
                delete this.proxyConnectionOptions.lookup;
            }
        }
        const socket = super.createConnection(...args);
        if (socket) {
            if (this._destroyed) {
                safeDestroy(socket, null, '[CustomHttpsProxyAgent]', true);
                return socket;
            }
            // Register the newly opened proxy socket for in-flight abort / agent.destroy() cleanup.
            this._captureNextTunnelSocket?.(socket);
            this._pendingTunnelSockets.add(socket);
            socket.once('close', () => this._pendingTunnelSockets.delete(socket));
        }
        return socket;
    }
}
