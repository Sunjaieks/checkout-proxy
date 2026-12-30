/**
 * generate rootCA.key : openssl genrsa -out rootCA.key 4096
 * generate rootCA.crt : openssl req -x509 -new -nodes -key rootCA.key -sha384 -days 27199 -out rootCA.crt -config root_ca.cnf
 * generate inherited key and cert: openssl req -nodes -x509 -new -out fallbackCA.crt -keyout fallbackCA.key -config fallback_ca.cnf -days 27199 -sha384 -CA rootCA.crt -CAkey rootCA.key -newkey rsa:4096
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { URL } from 'node:url';
import { pipeline } from 'node:stream';
import {
    compileProfileRouting,
    getUrlFactor,
    isHttp,
    isRelativePath,
    findHeaderWithIgnoreCase,
    EVIDENCE_TOOLBAR_HACK,
    markWithBodyHack,
    once,
    stripHopByHopHeaders,
    removeHeaderWithIgnoreCase
} from '../util/sharedUtil.js';
import { formatUrl, logError, logInfo, safeWrite, safeDestroy, CERT_COMMON_NAME } from '../util/nodeUtil.js';
import fs from 'fs';
import { addShutdown } from './http-shutdown.js';
import forge from 'node-forge';
import tls from 'node:tls';
import { LRUCache } from './cache.js';
import {
    ASK_TO_RENEW_CA,
    ASK_TO_RENEW_CA_LONG,
    HEADER_CHECKOUT_PROXY_USE_AGENT,
    IGNORED_ERROR_CODE,
    MAX_HEADER_SIZE,
    ONE_DAY_MS,
    USE_NO_AGENT
} from '../constant/constant.js';
import { pipeResponseAndMaybeAddTrailers } from './trailer-forwarding.js';
import { CustomHttpProxyAgent, CustomHttpsProxyAgent, CustomMixedAgent, isSocksProxy } from './agent.js';
import { clearDnsCache, lookupCached } from './dns-cache.js';
import {
    isDisplayableContentType,
    parseCharset,
    isSupportedCharset,
    isUtf8Charset,
    isEucJpCharset,
    isLatin1Charset,
    parseMetaCharset
} from './body-decoder.js';
import {
    chainWantsBody,
    collectStream,
    decodeBody,
    decodeCodecOf,
    dropStaleRepresentationHeaders,
    encodeBody,
    encodeCodecOf,
    finalizeBodyHeaders,
    isTextHtmlContentType,
    MAX_REWRITE_DECODED_BYTES,
    MAX_REWRITE_RAW_BYTES,
    MAX_REWRITE_WAIT_MS,
    planBodyRewrite,
    requestHasBody,
    reserveReadonlyReqBytes,
    responseBodyRewritable,
    restoreEncodingHeaders,
    runHackChain,
    tapReadonlyStream,
    transformBody,
    wantsBody
} from './body-rewriter.js';
import { createMultibyteDecoder } from '@exodus/bytes/multi-byte.js';

let rootCertPath;
let rootKeyPath;
let serverErrorHandler;
let errorStateHandler;
let fallbackRootCASubjectKeyIdentifier;
let fallbackRootCA;
let fallbackRootCAKey;
let fallbackRootCAString;
let fallbackRootCAKeyString;
let rootCASubjectKeyIdentifier;
let rootCA;
let rootCAKey;
let rootCAString;
let rootCAKeyString;

const certCache = new LRUCache(10000, 1000 * 3600 * 240); // 10,000 entries, 10 day TTL
const agentCache = new LRUCache(200, 1000 * 1200, (item) => safeDestroy(item, null, '[AgentCache]', true)); // 200 entries, 20min ttl (refreshed on access)
const MAX_SECURE_CONTEXTS = 256; // cached per-host tls.SecureContext objects (~28 KB each) before LRU eviction
const secureContextCache = new LRUCache(MAX_SECURE_CONTEXTS, 1000 * 3600 * 24); // per-host tls.SecureContext, 1 day TTL (matches certCache)

const RSA_KEY_BITS = 4096;

// One RSA-4096 keypair reused for every generated leaf cert — only the subject/SAN differs per host.
// This turns each cache-miss cert into a cheap native sign instead of a ~400 ms keygen. Sharing one key
// across MITM leaf certs is standard (e.g. mitmproxy) and safe here: the proxy already terminates
// all TLS, and the trust anchor is the user-installed root CA, not the leaf key.
let sharedLeafKeys = null; // { publicKey, keyPem } — pre-warmed in background or generated lazily
let sharedLeafKeysPromise = null;
let sharedLeafKeysEpoch = 0;

// Managed keep-alive agents for direct upstream connections (no upstream proxy).
// Avoids falling back to Node's process-wide http.globalAgent / https.globalAgent so
// `clearAgentCache()` / server shutdown can explicitly destroy and reclaim all idle sockets.
let directHttpAgent = null;
let directHttpsAgent = null;

const SERVER_REQUEST_TIMEOUT_SEC = 1200; // seconds
// Reaching the target (DNS lookup + TCP connect) must not take longer, or the client gets a 504.
const CONNECT_TIMEOUT_MS = 20_000;
// Bounds two pre-HTTP phases after CONNECT 200 that are not covered by httpServer/httpsServer
// `requestTimeout`: (1) waiting for the client's first protocol-sniff byte, and (2) completing
// the inline MITM `tls.TLSSocket` handshake before `'secure'` fires.
const MITM_HANDSHAKE_TIMEOUT_MS = 30_000;

const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const inflateRawAsync = promisify(zlib.inflateRaw);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const zstdDecompressAsync = typeof zlib.zstdDecompress === 'function' ? promisify(zlib.zstdDecompress) : null;

function generateRsaKeyPair() {
    const { publicKey: publicKeyPem, privateKey: privateKeyPem } = crypto.generateKeyPairSync('rsa', {
        modulusLength: RSA_KEY_BITS,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
    });
    return {
        publicKey: forge.pki.publicKeyFromPem(publicKeyPem),
        privateKey: forge.pki.privateKeyFromPem(privateKeyPem),
        privateKeyPem,
        nativePrivateKey: crypto.createPrivateKey(privateKeyPem)
    };
}

function generateLeafKeyPairAsync() {
    return new Promise((resolve, reject) => {
        crypto.generateKeyPair(
            'rsa',
            {
                modulusLength: RSA_KEY_BITS,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
            },
            (err, publicKeyPem, privateKeyPem) => {
                if (err) return reject(err);
                try {
                    resolve({
                        publicKey: forge.pki.publicKeyFromPem(publicKeyPem),
                        keyPem: privateKeyPem
                    });
                } catch (parseErr) {
                    reject(parseErr);
                }
            }
        );
    });
}

export function ensureSharedLeafKeys() {
    if (sharedLeafKeys) return Promise.resolve(sharedLeafKeys);
    if (sharedLeafKeysPromise) return sharedLeafKeysPromise;
    const epoch = sharedLeafKeysEpoch;
    sharedLeafKeysPromise = generateLeafKeyPairAsync()
        .then((kp) => {
            if (epoch === sharedLeafKeysEpoch) {
                sharedLeafKeys = kp;
            }
            return sharedLeafKeys ?? kp;
        })
        .finally(() => {
            if (epoch === sharedLeafKeysEpoch) {
                sharedLeafKeysPromise = null;
            }
        });
    return sharedLeafKeysPromise;
}

// Sign TBSCertificate DER bytes with Node's native OpenSSL/BoringSSL RSA-SHA384 (~3.6 ms vs ~137 ms in pure-JS forge).
function signCertificate(cert, nativePrivateKey) {
    cert.signatureOid = forge.pki.oids.sha384WithRSAEncryption;
    cert.siginfo.algorithmOid = forge.pki.oids.sha384WithRSAEncryption;
    cert.tbsCertificate = forge.pki.getTBSCertificate(cert);
    const tbsDer = Buffer.from(forge.asn1.toDer(cert.tbsCertificate).getBytes(), 'binary');
    cert.signature = crypto.sign('sha384', tbsDer, nativePrivateKey).toString('binary');
}

export function clearCertCache() {
    certCache.clear();
    clearSecureContextCache();
}

function clearSecureContextCache() {
    secureContextCache.clear();
    sharedLeafKeys = null;
    sharedLeafKeysPromise = null;
    sharedLeafKeysEpoch++;
}

export function clearAgentCache() {
    agentCache.clear();
    // Explicitly destroy managed direct keep-alive agents so idle direct upstream sockets
    // are closed immediately on profile switch / stopServers instead of lingering in Node's globalAgent.
    if (directHttpAgent) {
        safeDestroy(directHttpAgent, null, '[DirectHttpAgent]', true);
        directHttpAgent = null;
    }
    if (directHttpsAgent) {
        safeDestroy(directHttpsAgent, null, '[DirectHttpsAgent]', true);
        directHttpsAgent = null;
    }
}

// Return a dedicated keep-alive agent (with cached DNS lookup and timeout) for direct connections
// instead of leaving `agent: undefined`, which would pool sockets in Node's unmanaged globalAgent.
const getDirectAgent = (protocol) => {
    if (protocol === 'https') {
        if (!directHttpsAgent) {
            directHttpsAgent = new https.Agent({
                keepAlive: true,
                lookup: lookupCached,
                timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000,
                rejectUnauthorized: false
            });
        }
        return directHttpsAgent;
    }
    if (!directHttpAgent) {
        directHttpAgent = new http.Agent({
            keepAlive: true,
            lookup: lookupCached,
            timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000
        });
    }
    return directHttpAgent;
};

export function generateRootCA() {
    const keys = generateRsaKeyPair();
    const cert = forge.pki.createCertificate();

    cert.publicKey = keys.publicKey;
    cert.serialNumber = generateSerialNumber();
    const now = new Date();
    cert.validity.notBefore = new Date(now.getTime() - 30 * ONE_DAY_MS);
    cert.validity.notAfter = new Date(now.getTime() + 700 * ONE_DAY_MS);

    const attrs = [
        { name: 'commonName', value: CERT_COMMON_NAME },
        { name: 'organizationName', value: 'Checkout Proxy, Inc.' }
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    const keyIdentifier = cert.generateSubjectKeyIdentifier().getBytes();
    cert.setExtensions([
        { name: 'basicConstraints', cA: true, critical: true },
        {
            name: 'keyUsage',
            digitalSignature: true,
            keyCertSign: true,
            cRLSign: true,
            critical: true
        },
        { name: 'subjectKeyIdentifier' },
        { name: 'authorityKeyIdentifier', keyIdentifier }
    ]);
    signCertificate(cert, keys.nativePrivateKey);
    return { key: keys.privateKey, cert: cert, keyIdentifier };
}

export async function writeRootCA(key, cert) {
    const certPem = forge.pki.certificateToPem(cert);
    const keyPem = forge.pki.privateKeyToPem(key);
    try {
        fs.writeFileSync(rootCertPath, certPem.replaceAll('\r\n', '\n'));
        fs.writeFileSync(rootKeyPath, keyPem.replaceAll('\r\n', '\n'));
    } catch (error) {
        logError('write certificate error:', error);
        throw new Error(
            `Failed to save Root CA: ${error.message || 'Unknown error occurred.'} ${ASK_TO_RENEW_CA} Current CA will be used continuously.`
        );
    }
}

export function loadRootCA(key, cert, keyIdentifier) {
    if (key && cert) {
        rootCA = cert;
        rootCAKey = key;
        rootCAString = forge.pki.certificateToPem(cert);
        rootCAKeyString = forge.pki.privateKeyToPem(key);
        rootCASubjectKeyIdentifier = keyIdentifier ?? cert.generateSubjectKeyIdentifier().getBytes();
        return rootCA;
    }
    try {
        rootCAString = fs.readFileSync(rootCertPath, 'utf8');
        rootCAKeyString = fs.readFileSync(rootKeyPath, 'utf8');
        rootCA = forge.pki.certificateFromPem(rootCAString);
        rootCAKey = forge.pki.privateKeyFromPem(rootCAKeyString);
        rootCASubjectKeyIdentifier = rootCA.generateSubjectKeyIdentifier().getBytes();
        logInfo('Root CA loaded successfully.');
    } catch (e) {
        logError('Failed to load Root CA:', e);
        const { key, cert, keyIdentifier } = generateRootCA();
        fallbackRootCA = cert;
        fallbackRootCAKey = key;
        fallbackRootCAString = forge.pki.certificateToPem(fallbackRootCA);
        fallbackRootCAKeyString = forge.pki.privateKeyToPem(fallbackRootCAKey);
        fallbackRootCASubjectKeyIdentifier = keyIdentifier;
        throw new Error(
            `Failed to load Root CA: ${e.message || 'Unknown error occurred'}. A fallback CA will be used tentatively. ${ASK_TO_RENEW_CA_LONG}`
        );
    }
    return rootCA;
}

export const setPaths = (rootCertPathFromMain, rootKeyPathFromMain) => {
    rootCertPath = rootCertPathFromMain;
    rootKeyPath = rootKeyPathFromMain;
};

export function getRootCAString() {
    return (rootCAString || fallbackRootCAString || '').replaceAll('\r\n', '\n');
}

export const setConsoleLogCallback = (callback) => {
    consoleLogCallback = callback;
};

export const setBodyStorageCallback = (callback, { lazy = false } = {}) => {
    bodyStorageCallback = callback;
    bodyStorageLazyMode = Boolean(callback && lazy);
};

// Response hack run on every rule-matched response while Evidence Mode is on, BEFORE the rule's
// own hackResponse functions (they see, and may further change, its result). A failure in it
// must never break the page, so it is wrapped to fall back to the response as-is.
let evidenceHack = null;
export const setEvidenceHack = (fn) => {
    evidenceHack =
        typeof fn === 'function'
            ? (requestOptions, response) => {
                  try {
                      return fn(requestOptions, response) ?? response;
                  } catch (e) {
                      logError('[Evidence Mode] hack function failed:', e);
                      return response;
                  }
              }
            : null;
};

export function generateSerialNumber() {
    // RFC 5280: positive integer, ≤20 bytes, minimal-length DER encoding (no redundant leading 0x00).
    const buf = crypto.randomBytes(16);
    buf[0] &= 0x7f; // clear MSB so the integer is positive
    buf[0] |= 0x01; // ensure first byte is non-zero so DER encoding stays minimal-length
    return buf.toString('hex');
}

export const getGenerateServerCertificate = () => {
    const localCA = rootCA || fallbackRootCA;
    const localCAKey = rootCAKey || fallbackRootCAKey;
    const localCAKeyPem = rootCA ? rootCAKeyString : fallbackRootCAKeyString;
    const localCASubjectKeyIdentifier = rootCASubjectKeyIdentifier || fallbackRootCASubjectKeyIdentifier;
    let caSigningKey = null;
    return {
        localCA,
        localCAKey,
        generateServerCertificate: (hostname) => {
            const cached = certCache.get(hostname);
            if (cached) return cached;

            if (!caSigningKey) {
                caSigningKey = crypto.createPrivateKey(localCAKeyPem || forge.pki.privateKeyToPem(localCAKey));
            }
            if (!sharedLeafKeys) {
                const kp = generateRsaKeyPair();
                sharedLeafKeys = { publicKey: kp.publicKey, keyPem: kp.privateKeyPem };
            }

            const cert = forge.pki.createCertificate();
            cert.publicKey = sharedLeafKeys.publicKey;
            cert.serialNumber = generateSerialNumber();
            const now = new Date();
            cert.validity.notBefore = new Date(now.getTime() - 20 * ONE_DAY_MS);
            cert.validity.notAfter = new Date(now.getTime() + 20 * ONE_DAY_MS);

            const attrs = [
                { name: 'commonName', value: hostname },
                { name: 'organizationName', value: `${hostname}, Inc.` }
            ];
            cert.setSubject(attrs);
            cert.setIssuer(localCA.subject.attributes);
            cert.setExtensions([
                { name: 'basicConstraints', cA: false },
                {
                    name: 'keyUsage',
                    digitalSignature: true,
                    keyEncipherment: true,
                    critical: true
                },
                {
                    name: 'extKeyUsage',
                    serverAuth: true,
                    clientAuth: true
                },
                {
                    name: 'subjectAltName',
                    altNames: net.isIP(hostname) ? [{ type: 7, ip: hostname }] : [{ type: 2, value: hostname }]
                },
                { name: 'subjectKeyIdentifier' },
                { name: 'authorityKeyIdentifier', keyIdentifier: localCASubjectKeyIdentifier }
            ]);

            signCertificate(cert, caSigningKey);

            const tlsCert = {
                key: sharedLeafKeys.keyPem,
                cert: forge.pki.certificateToPem(cert)
            };

            certCache.set(hostname, tlsCert);
            logInfo(`Generated certificate for ${hostname}`);
            return tlsCert;
        }
    };
};

const getSNICallback = (generateServerCertificate) => {
    return (host, cb) => {
        try {
            let ctx = secureContextCache.get(host);
            if (!ctx) {
                const { key, cert } = generateServerCertificate(host || 'unknown.fallback.local');
                ctx = tls.createSecureContext({ key, cert });
                secureContextCache.set(host, ctx);
            }
            return cb(null, ctx);
        } catch (err) {
            logError(`Error in SNICallback for ${host}:`, err);
            // cb(err); // This might crash the server, better to log and potentially use a default context or fail gracefully
            // To avoid crashing, don't call cb(err) directly if generateServerCertificate can throw.
            errorStateHandler?.(`Cannot generate certificate for ${host}: ${err?.code}-${err?.message}.`, true);
            return cb(null, tls.createSecureContext({}));
        }
    };
};

// A rule-matched response's hack chain: Evidence Mode's hack first, unless the rule already calls the
// toolbar itself; it needs the body of HTML pages only.
const responseHackChain = (ruleHacks, hasRule) => {
    if (!evidenceHack || !hasRule || (ruleHacks || []).some((fn) => fn?.[EVIDENCE_TOOLBAR_HACK])) return ruleHacks;
    const wrappedEvidence = markWithBodyHack(evidenceHack, isTextHtmlContentType);
    // Tag the Evidence Mode wrapper so `responseChainWantsRequestBody` treats it identically to
    // a manual `injectEvidenceToolbarToBody()` call and never taps request bodies for it.
    wrappedEvidence[EVIDENCE_TOOLBAR_HACK] = true;
    return [wrappedEvidence, ...(ruleHacks || [])];
};

// Decide at request time whether `mapping.hackResponse` contains at least one non-evidence
// `useBody` function that may read `requestOptions.body`. Evidence Mode and the built-in
// `injectEvidenceToolbarToBody` never read `requestOptions.body`, so they are exempt to avoid
// tapping request bodies across all POST/PUT traffic when Evidence Mode is active.
// Uses `wantsBody(fn, {})` rather than `fn[WITH_BODY_HACK] === true` so predicate-wrapped
// functions (e.g. dynamic `markWithBodyHack(fn, predicate)` wrappers) are evaluated accurately.
const responseChainWantsRequestBody = (ruleHacks) =>
    (ruleHacks || []).some((fn) => !fn?.[EVIDENCE_TOOLBAR_HACK] && wantsBody(fn, {}));

export const processBypassCorsAndUserHackForOption = (
    requestOrigin,
    requestOptions,
    hackResponseFunctions,
    logPrefix = '[Proxy]'
) => {
    const preflightHeaders = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
        'Access-Control-Allow-Headers':
            requestOptions.headers['access-control-request-headers'] ||
            'Content-Type, Authorization, X-Requested-With, Accept, Origin, Cache-Control, Pragma, Expires, X-CSRF-Token, Range, If-Match, If-None-Match, If-Modified-Since, If-Unmodified-Since',
        'Access-Control-Max-Age': '3600' // 1 hour
    };
    if (requestOrigin) {
        preflightHeaders['Access-Control-Allow-Origin'] = requestOrigin;
        preflightHeaders['Access-Control-Allow-Credentials'] = 'true';
        // Echoing a specific Origin requires `Vary: Origin` so caches do not reuse this preflight for other origins.
        preflightHeaders['Vary'] = 'Origin';
    } else {
        preflightHeaders['Access-Control-Allow-Origin'] = '*';
    }
    const originalResponse = { code: 204, headers: preflightHeaders };
    // Run through `runHackChain` (instead of bare `.reduce()`) so an exception inside a user
    // `hackResponse` function is logged and skipped rather than rejecting the async request handler
    // and leaving the browser's OPTIONS preflight hanging indefinitely.
    const responseChain = runHackChain(hackResponseFunctions, originalResponse, (f, acc) => f(requestOptions, acc), {
        requestOptions,
        headers: preflightHeaders,
        onError: (err) => logError(`${logPrefix} OPTIONS hackResponse function failed:`, err)
    });
    const hackedResponse = responseChain.result;
    return {
        code: hackedResponse?.code ?? 204,
        headers: hackedResponse?.headers ?? preflightHeaders
    };
};

const setHeaderNameIgnoreCase = (responseHeaders, headerKey, newValue) => {
    if (!headerKey) return;
    const actuallyKey = Object.keys(responseHeaders).find((key) => key.toLowerCase() === headerKey.toLowerCase());
    responseHeaders[actuallyKey ? actuallyKey : headerKey] = newValue;
};

const processBypassCors = (requestOrigin, responseHeaders) => {
    if (requestOrigin) {
        setHeaderNameIgnoreCase(responseHeaders, 'Access-Control-Allow-Origin', requestOrigin);
        setHeaderNameIgnoreCase(responseHeaders, 'Access-Control-Allow-Credentials', 'true');
        // When ACAO is dynamic, Vary: Origin is important for caching.
        // It tells caches that the response varies based on the Origin header.
        // Concatenate if Vary already exists.
        const varyKey = findHeaderWithIgnoreCase(responseHeaders, 'Vary');
        responseHeaders[varyKey ?? 'Vary'] = responseHeaders[varyKey] ? `${responseHeaders[varyKey]}, Origin` : 'Origin';
    } else {
        setHeaderNameIgnoreCase(responseHeaders, 'Access-Control-Allow-Origin', '*');
        // If ACAO is '*', credentials cannot be allowed.
        removeHeaderWithIgnoreCase(responseHeaders, 'Access-Control-Allow-Credentials');
    }
    removeHeaderWithIgnoreCase(responseHeaders, 'content-security-policy');
    removeHeaderWithIgnoreCase(responseHeaders, 'x-frame-options');
};

// Build a `proxy` descriptor (host/port/credentials/protocol) from a proxy URL,
// as expected by `CustomHttpProxyAgent` and `CustomMixedAgent`. Ports default to the
// protocol convention (SOCKS 1080, https 443, http 80). Credentials stay percent-encoded
// here — the agent decodes them when building SOCKS auth / Proxy-Authorization.
const buildProxyDescriptor = (proxyUrl, isSocksProxy) => {
    const u = new URL(proxyUrl);
    const proxyProtocol = u.protocol.replace(':', '').toLowerCase();
    const port = u.port ? Number(u.port) : isSocksProxy ? 1080 : proxyProtocol === 'https' ? 443 : 80;
    return {
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port,
        username: u.username || undefined,
        password: u.password || undefined,
        protocol: proxyProtocol,
        href: u.href,
        isSocks: isSocksProxy
    };
};

const getProxyAgent = (protocol, proxyUrl) => {
    if (!getUrlFactor(proxyUrl)) return undefined;
    const cacheKey = `${protocol}|${proxyUrl}`;
    const cached = agentCache.get(cacheKey, true);
    if (cached) return cached;
    const isHttps = protocol === 'https';
    const useSocksProxy = isSocksProxy(proxyUrl);

    if (useSocksProxy) {
        const agent = new CustomMixedAgent(isHttps ? 'https:' : 'http:', buildProxyDescriptor(proxyUrl, true), {
            keepAlive: true,
            lookup: lookupCached,
            timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000,
            ...(isHttps ? { rejectUnauthorized: false } : {})
        });
        return agentCache.set(cacheKey, agent);
    }

    // Plain-HTTP targets use `CustomHttpProxyAgent` (subclass of `http.Agent` without `proxyEnv`):
    // Node's built-in `proxyEnv` runs `rewriteForProxiedHttp` / `validateRequestAuthority`, which
    // requires an explicit `Host` header to match the connection authority (`host:port`) and throws
    // synchronously otherwise — incompatible with `keepHostHeader: true` and `hackRequest` Host
    // rewrites. `CustomHttpProxyAgent` builds the absolute-URI from the connection authority while
    // leaving `Host` untouched.
    if (!isHttps) {
        const agent = new CustomHttpProxyAgent(buildProxyDescriptor(proxyUrl, false), {
            keepAlive: true,
            lookup: lookupCached,
            timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000,
            rejectUnauthorized: false
        });
        return agentCache.set(cacheKey, agent);
    }

    const agent = new CustomHttpsProxyAgent({
        keepAlive: true,
        proxyEnv: { HTTPS_PROXY: proxyUrl },
        lookup: lookupCached,
        // check: test/agent-no-timeout.test.mjs
        timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000,
        rejectUnauthorized: false
    });
    return agentCache.set(cacheKey, agent);
};

// Request logging helper - logs MITM'd requests to console window
let consoleLogCallback = null;
let bodyStorageCallback = null;
let bodyStorageLazyMode = false;
const MAX_FIELD_LENGTH = 10240; // 10k characters max per field
const BODY_COLLECT_TIMEOUT_MS = 30_000; // 30 seconds max to collect body
const FIELD_TRUNCATION_SUFFIX = '... [[Checkout-Proxy]Field Truncated: over 10kb]';
const COLLECT_TIMEOUT_PREFIX = '[Checkout-Proxy]Body collection timed out after 30s, showing partial data:\n\n';

const MAX_STREAM_SIZE_FACTOR = 3; // 3MB max raw stream
const MAX_STREAM_SIZE = MAX_STREAM_SIZE_FACTOR * 1024 * 1024;
const MAX_BODY_SIZE_FACTOR = MAX_STREAM_SIZE_FACTOR * 2; // 6MB max decoded body string
const MAX_BODY_SIZE = MAX_BODY_SIZE_FACTOR * 1024 * 1024;
const BODY_TRUNCATION_SUFFIX = `... [[Checkout-Proxy]Body Truncated: over ${MAX_BODY_SIZE_FACTOR}mb]`;
const RAW_STREAM_TOO_BIG_PREFIX = `[Checkout-Proxy]Raw stream is too big: over ${MAX_STREAM_SIZE_FACTOR}mb...\n\n`;

// Truncate a string if it exceeds MAX_FIELD_LENGTH
const truncateField = (value) => {
    if (typeof value === 'undefined' || value === null) return value;
    const str = String(value);
    if (str.length > MAX_FIELD_LENGTH) {
        return str.substring(0, MAX_FIELD_LENGTH) + FIELD_TRUNCATION_SUFFIX;
    }
    return str;
};

// Log all requests that go through the MITM proxy
const CONSOLE_LOG_MAX_ID = 99999;
let consoleLogId = 0;
const logRequestToConsole = (hackedOptions, protocol, shouldLog, requestedAt = new Date()) => {
    if (!shouldLog || !consoleLogCallback) return null;

    try {
        const reqHeadersStr = hackedOptions.headers || null;
        const __ID__ = consoleLogId >= CONSOLE_LOG_MAX_ID ? 1 : consoleLogId + 1;
        consoleLogId = __ID__;

        const logEntry = {
            __ID__,
            timestamp: requestedAt.toISOString(),
            protocol: truncateField(protocol), // Will be updated with version after response
            code: null, // Will be updated after response or set to 'failed' on error
            method: truncateField(hackedOptions.method),
            host: truncateField(hackedOptions.hostname),
            port: truncateField(hackedOptions.port),
            path: truncateField(hackedOptions.path),
            proxyUrl: truncateField(hackedOptions.proxyUrl),
            reqHeaders: reqHeadersStr,
            resHeaders: null, // Will be updated after response
            resTrailer: null // Will be updated after response (if any)
        };

        consoleLogCallback(logEntry);
        return __ID__;
    } catch (e) {
        logError('[Console Log] Error in logRequestToConsole:', e);
    }
    return null;
};

const formatProtocolLabel = (baseProtocol, proxyRes) => {
    const version = proxyRes?.httpVersion;
    return version ? `${baseProtocol}/${version}` : baseProtocol;
};

const updateConsoleLogEntry = (id, updates, shouldLog) => {
    if (!shouldLog || !consoleLogCallback || !id || !updates) return;
    consoleLogCallback({
        __ID__: id,
        ...updates
    });
};

// Console body storage — 3 tiers by input shape and size:
//  1) `storeBodyData`:    low-level direct write for short, already-plain strings (empty strings or
//                         fixed `[Checkout-Proxy]...` status/error notices). Performs no truncation
//                         or off-heap wrapping; also used as the `<= 4KB` fast path of `storeFinalBody`.
//  2) `storeBodyPayload`: raw wire-byte `{ __lazyBody }` descriptors from passthrough or abandoned-rewrite
//                         streams. Keeps compressed bytes off-heap in lazy mode (or resolves them eagerly
//                         in non-lazy mode) so decompression + charset decoding wait until inspection.
//  3) `storeFinalBody`:   real HTTP request/response text already decoded into a JS string (after
//                         `hackRequest`/`hackResponse` read or rewrote the body). Truncates to
//                         `MAX_BODY_SIZE` and moves `> 4KB` text off the V8 heap as a `{ __lazyUtf8 }`
//                         Buffer (UTF-8 is only a lossless internal container, unrelated to wire charset).
const storeBodyData = (id, type, body, shouldLog) => {
    if (!shouldLog || !bodyStorageCallback || !id) return;
    bodyStorageCallback(id, type, body);
};

// Use when storing raw, un-decoded wire bytes wrapped in a `{ __lazyBody: true, buffer, ... }`
// descriptor (passthrough traffic or abandoned body rewrites). In lazy mode (`bodyStorageLazyMode`),
// stores the descriptor as-is so decompression and charset decoding are deferred until the user
// inspects the entry in Request Console; otherwise resolves to a display string asynchronously.
// Do NOT use for already-decoded body text (use `storeFinalBody`) or short notices (use `storeBodyData`).
const storeBodyPayload = (id, type, payload, shouldLog) => {
    if (!shouldLog || !bodyStorageCallback || !id) return;
    if (bodyStorageLazyMode) {
        bodyStorageCallback(id, type, payload);
        return;
    }
    const activeCb = bodyStorageCallback;
    resolveStoredBody(payload).then((text) => {
        if (bodyStorageCallback === activeCb) {
            activeCb(id, type, text);
        }
    });
};

const eucJpDecodeForDisplay = createMultibyteDecoder('euc-jp', true);
const decodeBufferToString = (buffer, charset) => {
    const prefix = buffer.msg ? `${buffer.msg}\n\n` : '';
    if (isUtf8Charset(charset)) return `${prefix}${buffer.decomp.toString('utf-8')}`;
    if (isEucJpCharset(charset)) return `${prefix}${eucJpDecodeForDisplay(buffer.decomp)}`;
    if (isLatin1Charset(charset)) return `${prefix}${buffer.decomp.toString('latin1')}`;
    return `${prefix}${buffer.decomp.toString('utf-8')}`;
};

// Bounded so a small compressed body (a zip bomb) cannot decode into gigabytes just for display.
const CONSOLE_DECOMPRESS_LIMIT = { maxOutputLength: MAX_REWRITE_DECODED_BYTES };

const decompressBufferAsync = async (buffer, encoding) => {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
        try {
            return { decomp: await gunzipAsync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'Z_BUF_ERROR') {
                return {
                    decomp: await inflateRawAsync(buffer.subarray(10), {
                        ...CONSOLE_DECOMPRESS_LIMIT,
                        finishFlush: zlib.constants.Z_SYNC_FLUSH
                    }),
                    msg: '[Checkout-Proxy]Z_BUF_ERROR - attempted inflateRawSync on buffer.subarray(10)'
                };
            }
            throw e;
        }
    } else if (encoding === 'deflate') {
        try {
            return { decomp: await inflateAsync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'ERR_BUFFER_TOO_LARGE') throw e;
            return {
                decomp: await inflateRawAsync(buffer, CONSOLE_DECOMPRESS_LIMIT),
                msg: '[Checkout-Proxy]Failed to inflateSync, falling back to inflateRawSync'
            };
        }
    } else if (encoding === 'br') {
        try {
            return { decomp: await brotliDecompressAsync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'ERR_BUFFER_TOO_LARGE') throw e;
            return {
                decomp: await brotliDecompressAsync(buffer, {
                    ...CONSOLE_DECOMPRESS_LIMIT,
                    finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH
                }),
                msg: '[Checkout-Proxy]Brotli decompression error - attempted partial decompression with BROTLI_OPERATION_FLUSH'
            };
        }
    } else if (encoding === 'zstd' && zstdDecompressAsync) {
        try {
            return { decomp: await zstdDecompressAsync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'ERR_BUFFER_TOO_LARGE') throw e;
            try {
                const partial = await zstdDecompressAsync(buffer, {
                    ...CONSOLE_DECOMPRESS_LIMIT,
                    finishFlush: zlib.constants.ZSTD_e_flush
                });
                if (partial.length > 0) {
                    return {
                        decomp: partial,
                        msg: '[Checkout-Proxy]Zstd decompression error - attempted partial decompression with ZSTD_e_flush'
                    };
                }
            } catch {
                // fall through and report original zstd error
            }
            throw e;
        }
    }
    return { decomp: null };
};

/**
 * Resolve a recorded body payload into its display string on demand (asynchronously off the main loop).
 */
export async function resolveStoredBody(stored) {
    if (stored === undefined || stored === null) return null;
    if (typeof stored === 'string') return stored;
    if (stored.__lazyUtf8 && Buffer.isBuffer(stored.buffer)) {
        return stored.buffer.toString('utf8');
    }
    if (!stored.__lazyBody || !Buffer.isBuffer(stored.buffer)) {
        return String(stored);
    }

    const { buffer, isCompressed, contentEncoding, contentType, charset, prefix = '', streamTooBig, timedOut } = stored;
    const streamTooBigPrefix = streamTooBig ? RAW_STREAM_TOO_BIG_PREFIX : '';
    const timeoutPrefix = timedOut ? COLLECT_TIMEOUT_PREFIX : '';
    try {
        let decompressedResult;
        if (isCompressed && buffer.length > 0) {
            decompressedResult = await decompressBufferAsync(buffer, contentEncoding);
            if (!decompressedResult.decomp) {
                return `${prefix}${timeoutPrefix}[Checkout-Proxy]Unsupported compression(${contentEncoding})...`;
            }
        } else {
            decompressedResult = { decomp: buffer };
        }
        let bodyStr = decodeBufferToString(decompressedResult, charset);
        // Re-decode based on HTML meta charset when Content-Type didn't specify one
        if (!charset && contentType) {
            const mimeType = contentType.split(';')[0].trim().toLowerCase();
            if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') {
                const metaCharset = parseMetaCharset(bodyStr);
                if (metaCharset && !isUtf8Charset(metaCharset) && isSupportedCharset(metaCharset)) {
                    bodyStr = decodeBufferToString(decompressedResult, metaCharset);
                }
            }
        }
        if (bodyStr.length > MAX_BODY_SIZE) {
            bodyStr = bodyStr.substring(0, MAX_BODY_SIZE) + BODY_TRUNCATION_SUFFIX;
        }
        return prefix + timeoutPrefix + streamTooBigPrefix + bodyStr;
    } catch (e) {
        const reason =
            e.code === 'ERR_BUFFER_TOO_LARGE'
                ? `Decoded body is over ${MAX_REWRITE_DECODED_BYTES / 1024 / 1024}mb, not shown`
                : `Error(${e.message})`;
        return `${prefix}${timeoutPrefix}${streamTooBigPrefix}[Checkout-Proxy]${reason}...`;
    }
}

const storeLazyConsoleStreamBuffer = (
    logId,
    bodyType,
    buffer,
    headers,
    shouldLog,
    { prefix = '', streamTooBig = false, timedOut = false } = {}
) => {
    if (!shouldLog || !logId) return;
    const contentType = headers[findHeaderWithIgnoreCase(headers, 'content-type')];
    const charset = parseCharset(contentType);
    const contentEncoding = headers[findHeaderWithIgnoreCase(headers, 'content-encoding')];
    const isCompressed = contentEncoding && !['identity', 'undefined', ''].includes(contentEncoding.toLowerCase());
    storeBodyPayload(
        logId,
        bodyType,
        {
            __lazyBody: true,
            buffer,
            byteLength: buffer.byteLength,
            isCompressed: Boolean(isCompressed),
            contentEncoding: contentEncoding ? contentEncoding.toLowerCase() : '',
            contentType: contentType || '',
            charset: charset || null,
            prefix,
            streamTooBig,
            timedOut: Boolean(timedOut)
        },
        shouldLog
    );
};

// Copy at most `limit` bytes from `chunks` (plus optional `extraChunk`) into a standalone Buffer
// so long-lived Console `bodyStorage` never retains a larger underlying ArrayBuffer via subarray().
const sliceFirstBytes = (chunks, extraChunk, limit) => {
    const parts = [];
    let total = 0;
    const append = (chunk) => {
        if (!chunk || total >= limit) return;
        const room = limit - total;
        if (chunk.length > room) {
            parts.push(chunk.subarray(0, room));
            total = limit;
        } else {
            parts.push(chunk);
            total += chunk.length;
        }
    };
    for (const chunk of chunks || []) {
        append(chunk);
        if (total >= limit) break;
    }
    if (extraChunk && total < limit) append(extraChunk);
    if (parts.length === 0) return Buffer.alloc(0);
    if (parts.length === 1) return Buffer.from(parts[0]);
    return Buffer.concat(parts, total);
};

// `prefix` is put in front of whatever is stored. `initialChunks` are bytes of this body that were
// already read from `stream` (a body rewrite that gave up), collected before any further data.
const collectBodyFromStream = (stream, headers, logId, bodyType, shouldLog, { prefix = '', initialChunks = [] } = {}) => {
    if (!shouldLog || !logId) return;
    const store = (text) => storeBodyData(logId, bodyType, prefix + text, shouldLog);

    const contentType = headers[findHeaderWithIgnoreCase(headers, 'content-type')];
    if (contentType && !isDisplayableContentType(contentType)) {
        store(`[Checkout-Proxy]Unsupported content-type(${contentType})...`);
        return;
    }
    const charset = parseCharset(contentType);
    if (charset && !isSupportedCharset(charset)) {
        store(`[Checkout-Proxy]Unsupported charset(${charset})...`);
        return;
    }

    const chunks = [];
    let streamTooBig = false;
    let totalSize = 0;
    let stored = false;
    let bodyCollectTimer = null;
    for (const chunk of initialChunks) {
        const room = MAX_STREAM_SIZE - totalSize;
        if (chunk.length > room) {
            chunks.push(chunk.subarray(0, room));
            totalSize = MAX_STREAM_SIZE;
            streamTooBig = true;
            break;
        }
        chunks.push(chunk);
        totalSize += chunk.length;
    }

    const cleanup = () => {
        if (bodyCollectTimer) {
            clearTimeout(bodyCollectTimer);
            bodyCollectTimer = null;
        }
        // Remove listeners to release closure references (chunks, etc.)
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('close', onClose);
        stream.removeListener('error', onError);
    };

    const storeResult = (timedOut) => {
        if (stored) return;
        stored = true;
        cleanup();
        // Node's `Buffer.concat([singleBuf])` still allocates and copies a new Buffer; reuse
        // `chunks[0]` directly on the common single-chunk path (e.g. `[prefetched.raw]`), except
        // when `streamTooBig` sliced it via `subarray(0, room)` so long-lived `bodyStorage` never
        // pins a larger backing `ArrayBuffer` (e.g. an 8 MB `prefetched.raw`).
        const buffer = chunks.length === 1 && !streamTooBig ? chunks[0] : Buffer.concat(chunks);
        // Release chunk references early; actual decompression/charset decoding is deferred until viewed
        chunks.length = 0;
        storeLazyConsoleStreamBuffer(logId, bodyType, buffer, headers, shouldLog, {
            prefix,
            streamTooBig,
            timedOut: Boolean(timedOut)
        });
    };

    const onData = (chunk) => {
        if (totalSize > MAX_STREAM_SIZE) {
            streamTooBig = true;
            storeResult(false);
            return;
        }
        chunks.push(chunk);
        totalSize += chunk.length;
    };

    const onEnd = () => storeResult(false);
    const onClose = () => storeResult(false);
    const onError = (e) => {
        if (stored) return;
        stored = true;
        cleanup();
        store(`[Checkout-Proxy]Stream error(${e?.message})...`);
    };

    // Skip attaching any stream listeners when `initialChunks` already hit the 3 MB Console cap
    // (`streamTooBig`) or the stream has already ended/destroyed (`stream.readableEnded` after
    // `readBodyForHacks` drained the stream, or `stream.destroyed` after an early abort).
    if (streamTooBig || stream.readableEnded || stream.destroyed) {
        storeResult(false);
        return;
    }

    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);

    // Safety timeout: if storeResult is not called within BODY_COLLECT_TIMEOUT_MS,
    // force-process whatever data we have and release memory.
    bodyCollectTimer = setTimeout(() => {
        bodyCollectTimer = null;
        if (!stored) storeResult(true);
    }, BODY_COLLECT_TIMEOUT_MS);
    bodyCollectTimer.unref?.();
};

// Set up request body collection
const setupRequestBodyCollection = (clientReq, logId, shouldLog) => {
    collectBodyFromStream(clientReq, clientReq.headers || {}, logId, 'reqBody', shouldLog);
};

// Set up response body + trailer collection from an HTTP/1.1 proxyRes
const setupResponseCollection = (proxyRes, logId, shouldLog) => {
    if (!shouldLog || !logId) return;

    const resHeaders = proxyRes.headers || {};
    const contentType = resHeaders[findHeaderWithIgnoreCase(resHeaders, 'content-type')];

    // Check if content type is displayable
    if (contentType && !isDisplayableContentType(contentType)) {
        storeBodyData(logId, 'resBody', `[Checkout-Proxy]Unsupported content-type(${contentType})...`, shouldLog);
        proxyRes.once('end', () => {
            const trailers = proxyRes.trailers;
            if (trailers && Object.keys(trailers).length > 0) {
                updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
            }
        });
        return;
    }

    const charset = parseCharset(contentType);
    if (charset && !isSupportedCharset(charset)) {
        storeBodyData(logId, 'resBody', `[Checkout-Proxy]Unsupported charset(${charset})...`, shouldLog);
        proxyRes.once('end', () => {
            const trailers = proxyRes.trailers;
            if (trailers && Object.keys(trailers).length > 0) {
                updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
            }
        });
        return;
    }

    // Collect body
    collectBodyFromStream(proxyRes, resHeaders, logId, 'resBody', shouldLog);

    // Trailers (HTTP/1.1)
    proxyRes.once('end', () => {
        const trailers = proxyRes.trailers;
        if (trailers && Object.keys(trailers).length > 0) {
            updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
        }
    });
};

const BODY_REWRITE_IGNORED_PREFIX = '[Checkout-Proxy]Body modification ignored';
const BODY_REWRITE_OVERFLOW_REASONS = {
    size: `raw body is over ${MAX_REWRITE_RAW_BYTES / 1024 / 1024}mb`,
    budget: 'too many bodies are being modified at the same time',
    timeout: `body was still arriving after ${MAX_REWRITE_WAIT_MS / 1000}s`
};
const ignoredNotice = (reason) =>
    `${BODY_REWRITE_IGNORED_PREFIX}: ${reason}. The original body was forwarded untouched, shown below:\n\n`;
const overflowReason = (reason) => BODY_REWRITE_OVERFLOW_REASONS[reason] || reason;

// The ORIGINAL body is forwarded: show it decoded the way the Console decodes any body, below the
// notice when a body change was given up for `reason`. `readChunks` were already read from
// `stream`; a stream that has not ended yet is followed further while it is piped on.
// Note: `[Checkout-Proxy]Body modification ignored` is only stored for the Request Console (never sent
// on the wire) when `reason` is non-empty — i.e. a `useBody` hack attempted/failed a rewrite, or a
// `planBodyRewrite` runtime transcode failed/overflowed. When `planBodyRewrite` statically returns
// `null` (unsupported original/target codec), headers are rolled back silently with no Console banner.
const storeForwardedBody = (stream, headers, readChunks, logId, bodyType, shouldLog, reason) =>
    collectBodyFromStream(stream, headers || {}, logId, bodyType, shouldLog, {
        prefix: reason ? ignoredNotice(reason) : '',
        initialChunks: readChunks
    });

// Last line of defence for an unexpected throw inside a rewrite helper: never leave the client hanging.
const failRewrite = (clientRes, upstream, err, logPrefix) => {
    logError(`${logPrefix} body rewrite crashed:`, err);
    try {
        if (!clientRes.headersSent && !clientRes.destroyed) {
            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
            clientRes.end(`[Checkout-Proxy]Body modification failed: ${err?.message}`);
        } else {
            safeDestroy(clientRes, err, logPrefix);
        }
    } catch (e) {
        safeDestroy(clientRes, e, logPrefix);
    }
    safeDestroy(upstream, err, logPrefix);
};

// Use when storing a real request/response body that is already decoded into a JS string (e.g. after
// `hackRequest`/`hackResponse` read or rewrote it). Enforces `MAX_BODY_SIZE` truncation and, in lazy
// mode, packs strings `> 4KB` into an off-heap `{ __lazyUtf8: true, buffer }` wrapper (UTF-8 is only
// an internal lossless encoding to save V8 heap memory, independent of the HTTP wire charset); smaller
// strings fall through to `storeBodyData`. For raw wire bytes use `storeBodyPayload`; for short
// internal notices or empty strings use `storeBodyData` directly.
const storeFinalBody = (logId, type, text, shouldLog) => {
    if (!shouldLog || !bodyStorageCallback || !logId) return;
    const body = text.length > MAX_BODY_SIZE ? text.substring(0, MAX_BODY_SIZE) + BODY_TRUNCATION_SUFFIX : text;
    if (bodyStorageLazyMode && body.length > 4096) {
        const utf8Buf = Buffer.from(body, 'utf8');
        bodyStorageCallback(logId, type, { __lazyUtf8: true, buffer: utf8Buf, byteLength: utf8Buf.byteLength });
        return;
    }
    storeBodyData(logId, type, body, shouldLog);
};

// Manages the read-only request body offered to `hackResponse` (`options.useBody: true`):
//  - Reuses already-decoded text from `hackRequest` (`setText`), or
//  - Passively taps `clientReq` while it streams upstream (`startTap`), also feeding Console
//    recording from the same single stream pass / Buffer to avoid duplicate collection.
// Bytes remain accounted in the independent 128 MB readonly budget across upstream TTFB and are
// guaranteed to be released when `consume()` finishes or when the request/response tears down.
const createReqBodyForResponseHolder = () => {
    let released = false;
    let hasHeldText = false;
    let heldText;
    let textReservation = null;
    let activeTap = null;
    let tapCodec = null;
    let consoleTimer = null;

    const clearConsoleTimer = () => {
        if (consoleTimer) {
            clearTimeout(consoleTimer);
            consoleTimer = null;
        }
    };

    const release = () => {
        if (released) return;
        released = true;
        clearConsoleTimer();
        textReservation?.release();
        textReservation = null;
        activeTap?.release();
        activeTap = null;
        tapCodec = null;
        heldText = undefined;
        hasHeldText = false;
    };

    // Reuses already-decoded text from `hackRequest` (`prefetchedRequest` / `sendRewrittenRequest`)
    // or `''` for body-less requests (0 bytes reserved -> always succeeds even if the 128 MB cap is full).
    const setText = (text) => {
        if (released || typeof text !== 'string') return;
        const byteLen = Buffer.byteLength(text, 'utf8');
        const res = reserveReadonlyReqBytes(byteLen);
        if (!res.ok) return;
        textReservation?.release();
        textReservation = res;
        heldText = text;
        hasHeldText = true;
    };

    const startTap = (clientReq, headers, codec, logId, shouldLog) => {
        if (released) return;
        tapCodec = codec;
        let consoleStored = !(shouldLog && logId);

        const storeConsoleOnce = (buf, { streamTooBig = false, timedOut = false } = {}) => {
            if (consoleStored) return;
            consoleStored = true;
            clearConsoleTimer();
            storeLazyConsoleStreamBuffer(logId, 'reqBody', buf, headers, shouldLog, { streamTooBig, timedOut });
        };

        activeTap = tapReadonlyStream(clientReq, {
            onEnd: (raw) => {
                if (consoleStored) return;
                const streamTooBig = raw.length > MAX_STREAM_SIZE;
                // Share the exact same `raw` Buffer when <= 3 MB; copy only the 3 MB prefix when
                // 3 MB < size <= 8 MB so long-lived `bodyStorage` never pins the 8 MB ArrayBuffer.
                const consoleBuf = streamTooBig ? Buffer.from(raw.subarray(0, MAX_STREAM_SIZE)) : raw;
                storeConsoleOnce(consoleBuf, { streamTooBig, timedOut: false });
            },
            onAbort: ({ chunks, size, extraChunk, reason }) => {
                clearConsoleTimer();
                if (consoleStored) return;
                const totalWithExtra = size + (extraChunk ? extraChunk.length : 0);
                if (reason === 'aborted') {
                    // Client stream closed prematurely before 'end': store whatever arrived so far.
                    storeConsoleOnce(sliceFirstBytes(chunks, null, MAX_STREAM_SIZE), {
                        streamTooBig: size > MAX_STREAM_SIZE,
                        timedOut: false
                    });
                } else if (reason === 'released') {
                    // Transaction itself is tearing down; nothing left to record for Console.
                    consoleStored = true;
                } else if (totalWithExtra > MAX_STREAM_SIZE) {
                    // Already past Console's 3 MB cap (e.g. > 8 MB `size` overflow): slice the
                    // first 3 MB right away and avoid attaching any further stream listeners.
                    storeConsoleOnce(sliceFirstBytes(chunks, extraChunk, MAX_STREAM_SIZE), {
                        streamTooBig: true,
                        timedOut: false
                    });
                } else {
                    // Readonly 128 MB budget or short tap wait tripped before Console's 3 MB cap:
                    // hand off the chunks already read to `collectBodyFromStream` without re-reading.
                    consoleStored = true;
                    collectBodyFromStream(clientReq, headers, logId, 'reqBody', shouldLog, {
                        initialChunks: extraChunk ? [...chunks, extraChunk] : [...chunks]
                    });
                }
            },
            onError: (err) => {
                clearConsoleTimer();
                if (consoleStored) return;
                consoleStored = true;
                storeBodyData(logId, 'reqBody', `[Checkout-Proxy]Stream error(${err?.message})...`, shouldLog);
            }
        });

        // Console's 20 s safety timeout (`BODY_COLLECT_TIMEOUT_MS`) is shorter than the tap's 30 s
        // `MAX_REWRITE_WAIT_MS`, so snapshot chunks independently for Console if 20 s elapses first.
        if (!consoleStored && !clientReq.readableEnded) {
            consoleTimer = setTimeout(() => {
                consoleTimer = null;
                if (consoleStored || !activeTap) return;
                const snap = activeTap.getSnapshot();
                storeConsoleOnce(sliceFirstBytes(snap.chunks, null, MAX_STREAM_SIZE), {
                    streamTooBig: snap.size > MAX_STREAM_SIZE,
                    timedOut: true
                });
            }, BODY_COLLECT_TIMEOUT_MS);
            consoleTimer.unref?.();
        }
    };

    // Defer decompression & UTF-8/charset decoding until `proxyRes` arrives and `hackResponse` is
    // actually about to run: keeps raw bytes off V8's string heap during TTFB and avoids wasted
    // decode CPU if upstream fails or the client aborts. `finally { release(); }` frees both the
    // raw Buffer and its 128 MB budget reservation before response streaming begins.
    const consume = async ({ cancelIfUnread = false } = {}) => {
        if (released) return undefined;
        try {
            if (hasHeldText) return heldText;
            if (!activeTap || !tapCodec) return undefined;
            const codec = tapCodec;
            const { raw, overflow } = await activeTap.waitResult({ cancelIfUnread });
            if (!raw || overflow) return undefined;
            try {
                const decoded = await decodeBody(raw, codec);
                return decoded.text;
            } catch {
                return undefined;
            }
        } finally {
            release();
        }
    };

    return { setText, startTap, consume, release };
};

// Read and decode a body before a "with body" hack chain runs. Never rejects; resolves one of
//   { unread: true, reason, chunks: [] }   not text: the stream is left untouched
//   { overflow: true, reason, chunks }     too big / too slow: `chunks` were read, the rest is unread
//   { raw, reason }                        fully read but it does not decode losslessly
//   { raw, decoded }                       fully read and decoded (see decodeBody)
//   { streamError }                        the stream failed or closed early
const readBodyForHacks = async (stream, headers) => {
    const { codec, reason } = decodeCodecOf(headers);
    if (!codec) return { unread: true, reason, chunks: [] };
    let collected;
    try {
        collected = await collectStream(stream);
    } catch (err) {
        return { streamError: err };
    }
    const { chunks, overflow } = collected;
    if (overflow) return { overflow: true, reason: overflowReason(overflow), chunks };
    const raw = Buffer.concat(chunks);
    chunks.length = 0;
    try {
        return { raw, decoded: await decodeBody(raw, codec) };
    } catch (err) {
        return { raw, reason: err?.message ?? String(err) };
    }
};

// The body to send after a "with body" chain over a fully read body: `{ buffer, text, changed }`
// for the (re-encoded) final text, or `{ buffer: raw, reason }` when the original bytes go out
// (`reason` is the Console notice, null when no change was given up).
const settlePrefetchedBody = async (prefetched, chain, finalHeaders, originalHeaders) => {
    const { raw, decoded } = prefetched;
    if (!decoded) return { buffer: raw, reason: chain.attempted ? prefetched.reason : null };
    if (chain.error) return { buffer: raw, reason: chain.error };
    const text = chain.body ?? '';
    const { codec, reason } = encodeCodecOf(finalHeaders, originalHeaders);
    if (!codec) return { buffer: raw, reason: text === decoded.text ? null : reason };
    try {
        const { buffer, changed } = await encodeBody(text, decoded, codec);
        return { buffer, text, changed };
    } catch (err) {
        return { buffer: raw, reason: err?.message ?? String(err) };
    }
};

const BODY_READ_FAILED = '[Checkout-Proxy]Failed to read the';
const failBodyRead = (clientRes, err, what, logPrefix) => {
    logError(`${logPrefix} failed to read the ${what} body: ${err?.message ?? String(err)}`);
    if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
        clientRes.end(`${BODY_READ_FAILED} ${what} body: ${err?.message}`);
    } else if (!clientRes.writableEnded) {
        safeDestroy(clientRes, err, logPrefix);
    }
};

// Request side after a "with body" hack chain: forward the final body with corrected framing headers,
// or the original bytes (what was read so far plus the rest piped) when the change cannot be made.
const sendPrefetchedRequest = async ({
    clientReq,
    clientRes,
    prefetched,
    chain,
    options,
    startProxyRequest,
    reqBodyHolder,
    logId,
    shouldLog,
    logPrefix,
    onPipelineDone
}) => {
    // Guard up front before any unread/overflow fallback branch: if the client already aborted
    // while `collectStream` was prefetching, skip launching an orphaned upstream request.
    if (clientRes.destroyed || clientRes.writableEnded) return;
    const originalHeaders = clientReq.headers;
    options.headers = options.headers || {};
    if (prefetched.unread || prefetched.overflow) {
        const reason = chain.attempted ? prefetched.reason : null;
        storeForwardedBody(clientReq, originalHeaders, prefetched.chunks, logId, 'reqBody', shouldLog, reason);
        // Roll back `Content-Encoding` / `charset` for BOTH `unread` (e.g. binary/unsupported codec)
        // and `overflow`: original raw bytes are forwarded untouched, so any header-only encoding
        // change made by `hackRequest` must be reverted and synced to Console `reqHeaders`.
        restoreEncodingHeaders(options.headers, originalHeaders);
        updateConsoleLogEntry(logId, { reqHeaders: options.headers }, shouldLog);
        const proxyReq = startProxyRequest();
        // Replay bytes already drained from clientReq before collectStream paused on overflow (empty when unread),
        // then resume & pipe the remaining stream to proxyReq (handling backpressure, errors, and final .end()).
        prefetched.chunks.forEach((chunk) => proxyReq.write(chunk));
        pipeline(clientReq, proxyReq, onPipelineDone);
        return;
    }
    const settled = await settlePrefetchedBody(prefetched, chain, options.headers, originalHeaders);
    if (settled.text === undefined) {
        if (settled.reason) logError(`${logPrefix} request body change ignored: ${settled.reason}`);
        restoreEncodingHeaders(options.headers, originalHeaders);
        updateConsoleLogEntry(logId, { reqHeaders: options.headers }, shouldLog);
        storeForwardedBody(clientReq, originalHeaders, [prefetched.raw], logId, 'reqBody', shouldLog, settled.reason);
    } else {
        if (settled.changed) dropStaleRepresentationHeaders(options.headers);
        finalizeBodyHeaders(options.headers, settled.buffer.length, { allowNoLength: true });
        storeFinalBody(logId, 'reqBody', settled.text, shouldLog);
        updateConsoleLogEntry(logId, { reqHeaders: options.headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) return;
    // Reuse the final text actually sent upstream for `hackResponse`'s read-only `requestOptions.body`:
    // `settled.text` when the rewrite succeeded (including `''` for body = null), or the original
    // decoded text when `hackRequest` threw/rolled back — zero re-collection or re-decoding.
    const finalReqText = settled.text !== undefined ? settled.text : prefetched.decoded?.text;
    if (finalReqText !== undefined) reqBodyHolder?.setText(finalReqText);
    startProxyRequest().end(settled.buffer);
};

const storeTrailersOnEnd = (proxyRes, logId, shouldLog) =>
    proxyRes.once('end', () => {
        const trailers = proxyRes.trailers;
        if (trailers && Object.keys(trailers).length > 0) {
            updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
        }
    });

// Response side after a "with body" hack chain: answer with the final body and corrected framing
// headers (and trailers), or with the original bytes when the change cannot be made.
const sendPrefetchedResponse = async ({
    proxyRes,
    clientRes,
    prefetched,
    chain,
    method,
    code,
    headers = {},
    logId,
    shouldLog,
    logPrefix
}) => {
    // Socket-cleanup fix: check downstream disconnect BEFORE entering the `unread || overflow`
    // fallback paths (and again after async `settlePrefetchedBody`). Writing/piping into an
    // already-closed `clientRes` could otherwise fail to destroy `proxyRes`, leaking the upstream socket.
    if (clientRes.destroyed || clientRes.writableEnded) {
        safeDestroy(proxyRes, null, logPrefix);
        return;
    }
    const originalHeaders = proxyRes.headers;
    if (prefetched.unread || prefetched.overflow) {
        if (prefetched.unread && !chain.attempted) {
            setupResponseCollection(proxyRes, logId, shouldLog);
        } else {
            const reason = chain.attempted ? prefetched.reason : null;
            storeForwardedBody(proxyRes, originalHeaders, prefetched.chunks, logId, 'resBody', shouldLog, reason);
            storeTrailersOnEnd(proxyRes, logId, shouldLog);
        }
        // Roll back `Content-Encoding` / `charset` for BOTH `unread` and `overflow` whenever the
        // response still carries a rewritable body (skipping 1xx/204/206/304 where no rewritten body
        // is expected), and sync Console `resHeaders` with the headers actually sent downstream.
        if (responseBodyRewritable(method, proxyRes.statusCode, code)) {
            restoreEncodingHeaders(headers, originalHeaders);
            updateConsoleLogEntry(logId, { resHeaders: headers }, shouldLog);
        }
        if (!writeRewrittenHead(clientRes, proxyRes, code, headers, logPrefix)) return;
        // Replay bytes already drained from proxyRes before collectStream paused on overflow (empty when unread),
        // then resume & pipe the rest of proxyRes to clientRes (plus any trailing headers and final .end()).
        prefetched.chunks.forEach((chunk) => clientRes.write(chunk));
        pipeResponseAndMaybeAddTrailers(proxyRes, clientRes, logPrefix, logError);
        return;
    }
    const settled = responseBodyRewritable(method, proxyRes.statusCode, code)
        ? await settlePrefetchedBody(prefetched, chain, headers, originalHeaders)
        : { buffer: prefetched.raw, reason: null, untouchedHeaders: true };
    if (settled.text === undefined) {
        if (settled.reason) logError(`${logPrefix} response body change ignored: ${settled.reason}`);
        // When settlePrefetchedBody fell back to the original raw bytes (error / undecodable / unencodable),
        // roll back Content-Encoding & charset so the headers match those raw bytes. When untouchedHeaders is
        // true, a hack turned the status into 1xx/204/206/304 (body not rewritable or omitted on the wire),
        // so keep the hack's headers as-is instead of overwriting them with originalHeaders.
        if (!settled.untouchedHeaders) {
            restoreEncodingHeaders(headers, originalHeaders);
            updateConsoleLogEntry(logId, { resHeaders: headers }, shouldLog);
        }
        storeForwardedBody(proxyRes, originalHeaders, [prefetched.raw], logId, 'resBody', shouldLog, settled.reason);
    } else {
        if (settled.changed) dropStaleRepresentationHeaders(headers);
        finalizeBodyHeaders(headers, settled.buffer.length);
        storeFinalBody(logId, 'resBody', settled.text, shouldLog);
        updateConsoleLogEntry(logId, { resHeaders: headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) {
        safeDestroy(proxyRes, null, logPrefix);
        return;
    }
    if (!writeRewrittenHead(clientRes, proxyRes, code, headers, logPrefix)) return;
    const trailers = proxyRes.trailers;
    if (trailers && Object.keys(trailers).length > 0) {
        try {
            clientRes.addTrailers(trailers);
        } catch (e) {
            logError(`${logPrefix} AddTrailers failed: ${e?.code || ''} ${e?.message || e}`);
        }
        updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
    }
    clientRes.end(settled.buffer);
};

// Request side of a body rewrite: buffer the client's body, rewrite it, then send the request
// with corrected framing headers. Too-big bodies are forwarded as read so far plus the rest piped.
const sendRewrittenRequest = async ({
    clientReq,
    clientRes,
    plan,
    options,
    startProxyRequest,
    reqBodyHolder,
    logId,
    shouldLog,
    logPrefix,
    onPipelineDone
}) => {
    let collected;
    try {
        collected = await collectStream(clientReq);
    } catch (err) {
        storeBodyData(logId, 'reqBody', `[Checkout-Proxy]Stream error(${err?.message})...`, shouldLog);
        if (!clientRes.headersSent && !clientRes.destroyed) {
            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
            clientRes.end(`[Checkout-Proxy]Failed to read the request body: ${err?.message}`);
        }
        return;
    }
    if (clientRes.destroyed || clientRes.writableEnded) return;
    const { chunks, overflow } = collected;
    if (overflow) {
        storeForwardedBody(clientReq, clientReq.headers, chunks, logId, 'reqBody', shouldLog, overflowReason(overflow));
        restoreEncodingHeaders(options.headers, clientReq.headers);
        const proxyReq = startProxyRequest();
        // collectStream paused clientReq on overflow after draining `chunks`: flush those leading bytes first,
        // then resume & pipe the remaining unread tail of clientReq to proxyReq (and call .end() at EOF).
        chunks.forEach((chunk) => proxyReq.write(chunk));
        pipeline(clientReq, proxyReq, onPipelineDone);
        return;
    }
    const raw = Buffer.concat(chunks);
    chunks.length = 0;
    let body = raw;
    let finalText = null;
    let decodedText;
    try {
        // Split `decodeBody` and `encodeBody` so `decodedText` is still preserved for `hackResponse`
        // if re-encoding fails and the proxy falls back to forwarding the original raw bytes.
        const decoded = await decodeBody(raw, plan.decode);
        decodedText = decoded.text;
        const { buffer, changed } = await encodeBody(decoded.text, decoded, plan.encode);
        options.headers = options.headers || {};
        if (changed) dropStaleRepresentationHeaders(options.headers);
        finalizeBodyHeaders(options.headers, buffer.length, { allowNoLength: true });
        body = buffer;
        finalText = decoded.text;
    } catch (err) {
        logError(`${logPrefix} request body rewrite failed: ${err?.message ?? String(err)}`);
        storeForwardedBody(clientReq, clientReq.headers, [raw], logId, 'reqBody', shouldLog, err?.message ?? String(err));
        restoreEncodingHeaders(options.headers, clientReq.headers);
    }
    if (finalText !== null) {
        storeFinalBody(logId, 'reqBody', finalText, shouldLog);
        updateConsoleLogEntry(logId, { reqHeaders: options.headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) return;
    // Reuse the already-decoded request body text for `hackResponse` without reading the stream twice.
    const textForResp = finalText !== null ? finalText : decodedText;
    if (textForResp !== undefined) reqBodyHolder?.setText(textForResp);
    startProxyRequest().end(body);
};

const writeRewrittenHead = (clientRes, proxyRes, code, headers, logPrefix) => {
    try {
        clientRes.writeHead(code, headers);
        return true;
    } catch (e) {
        logError(`${logPrefix} writeHead failed: ${e?.code || ''} ${e?.message || e}`);
        if (!clientRes.headersSent) {
            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
        }
        clientRes.end(
            `[Checkout-Proxy]Proxy error: failed to write response headers.\nerror:${JSON.stringify({
                code: e?.code,
                message: e?.message
            })}`
        );
        safeDestroy(proxyRes, e, logPrefix);
        return false;
    }
};

// Response side of a body rewrite: buffer the upstream body, rewrite it, then answer with
// corrected framing headers (and trailers). On any decode/encode/hack failure the original bytes
// are forwarded with the hacked headers (encoding/charset put back), i.e. the body change is ignored.
const sendRewrittenResponse = async ({ proxyRes, clientRes, plan, code, headers = {}, logId, shouldLog, logPrefix }) => {
    let collected;
    try {
        collected = await collectStream(proxyRes);
    } catch (err) {
        storeBodyData(logId, 'resBody', `[Checkout-Proxy]Stream error(${err?.message})...`, shouldLog);
        if (!clientRes.headersSent && !clientRes.destroyed) {
            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
            clientRes.end(`[Checkout-Proxy]Failed to read the upstream response body: ${err?.message}`);
        } else if (!clientRes.writableEnded) {
            safeDestroy(clientRes, err, logPrefix);
        }
        return;
    }
    // Re-check after async `collectStream(proxyRes)` / `transformBody`: if the client disconnected
    // while buffering, destroy `proxyRes` immediately so the upstream response socket is released.
    if (clientRes.destroyed || clientRes.writableEnded) {
        safeDestroy(proxyRes, null, logPrefix);
        return;
    }
    const { chunks, overflow } = collected;
    if (overflow) {
        storeForwardedBody(proxyRes, proxyRes.headers, chunks, logId, 'resBody', shouldLog, overflowReason(overflow));
        proxyRes.once('end', () => {
            const trailers = proxyRes.trailers;
            if (trailers && Object.keys(trailers).length > 0) {
                updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
            }
        });
        restoreEncodingHeaders(headers, proxyRes.headers);
        if (!writeRewrittenHead(clientRes, proxyRes, code, headers, logPrefix)) return;
        // collectStream paused proxyRes on overflow after draining `chunks`: flush those leading bytes first,
        // then resume & pipe the remaining unread tail of proxyRes to clientRes (plus trailers and final .end()).
        chunks.forEach((chunk) => clientRes.write(chunk));
        pipeResponseAndMaybeAddTrailers(proxyRes, clientRes, logPrefix, logError);
        return;
    }
    const raw = Buffer.concat(chunks);
    chunks.length = 0;
    let body = raw;
    let finalText = null;
    try {
        const { buffer, text, changed } = await transformBody(raw, plan);
        if (changed) dropStaleRepresentationHeaders(headers);
        finalizeBodyHeaders(headers, buffer.length);
        body = buffer;
        finalText = text;
    } catch (err) {
        logError(`${logPrefix} response body rewrite failed: ${err?.message ?? String(err)}`);
        storeForwardedBody(proxyRes, proxyRes.headers, [raw], logId, 'resBody', shouldLog, err?.message ?? String(err));
        restoreEncodingHeaders(headers, proxyRes.headers);
    }
    if (finalText !== null) {
        storeFinalBody(logId, 'resBody', finalText, shouldLog);
        updateConsoleLogEntry(logId, { resHeaders: headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) {
        safeDestroy(proxyRes, null, logPrefix);
        return;
    }
    if (!writeRewrittenHead(clientRes, proxyRes, code, headers, logPrefix)) return;
    const trailers = proxyRes.trailers;
    if (trailers && Object.keys(trailers).length > 0) {
        try {
            clientRes.addTrailers(trailers);
        } catch (e) {
            logError(`${logPrefix} AddTrailers failed: ${e?.code || ''} ${e?.message || e}`);
        }
        updateConsoleLogEntry(logId, { resTrailer: trailers }, shouldLog);
    }
    clientRes.end(body);
};

const formatHostHeader = (hostname, port, isHttps) => {
    const isDefaultPort = String(port) === (isHttps ? '443' : '80');
    const hostPart = hostname && net.isIPv6(hostname) ? `[${hostname}]` : hostname;
    return `${hostPart}${isDefaultPort ? '' : `:${port}`}`;
};

const parseConnectTarget = (rawTarget) => {
    if (!rawTarget || typeof rawTarget !== 'string' || rawTarget.startsWith('/') || rawTarget.includes('://')) {
        return null;
    }
    try {
        // https:// so that an explicit :80 is kept (an http:// URL drops it as the default port).
        const url = new URL(`https://${formatUrl(rawTarget)}`);
        if (!url.hostname || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
            return null;
        }
        return {
            hostname: url.hostname.replace(/^\[|\]$/g, ''),
            port: url.port || '443'
        };
    } catch {
        return null;
    }
};

/**
 * Parse an HTTPS / WSS request's `Host` header into `{ host, port }`, or return `null` when
 * the header is malformed and no valid fallback authority is available (so the caller replies 400).
 *
 * Handling rules:
 * - Bracketed IPv6 (`"[::1]"`, `"[::1]:8443"`): strips surrounding `[` `]` and validates an optional `:<digits>` port.
 * - Hostname / IPv4 (`"example.com"`, `"example.com:8443"`): splits on `:`, rejecting empty hosts or
 *   non-numeric ports (`":443"`, `"a:b:c"`). A trailing bare colon (`"example.com:"`) yields `port: undefined`.
 * - Missing or blank `Host` (e.g. HTTP/1.0 inside a MITM TLS tunnel): falls back to `socket.mitmAuthority`
 *   (the `{ hostname, port }` recorded from the outer `CONNECT` request) or TLS SNI (`socket.servername`).
 *
 * @param {string | undefined} hostHeader - Raw `Host` header value from the incoming request.
 * @param {{ mitmAuthority?: { hostname?: string, port?: string }, servername?: string } | undefined} socket
 *   Client TLS socket carrying optional MITM authority / SNI fallback metadata.
 * @returns {{ host: string, port: string | undefined } | null}
 *   Parsed unbracketed `host` and digit-string `port` (or `undefined` if omitted), or `null` if invalid/missing.
 *
 * @example
 * parseHostHeader('api.example.com:8443', socket)      // => { host: 'api.example.com', port: '8443' }
 * parseHostHeader('[::1]:8443', socket)                // => { host: '::1', port: '8443' }
 * parseHostHeader('[2001:db8::1]', socket)             // => { host: '2001:db8::1', port: undefined }
 * parseHostHeader(undefined, { mitmAuthority: { hostname: 'a.test', port: '443' } })
 * // => { host: 'a.test', port: '443' }
 * parseHostHeader(':443', socket)                      // => null
 * parseHostHeader('bad:host:443', socket)              // => null
 */
const parseHostHeader = (hostHeader, socket) => {
    const raw = typeof hostHeader === 'string' ? hostHeader.trim() : '';
    if (raw) {
        if (raw.startsWith('[')) {
            const bracketEnd = raw.indexOf(']');
            if (bracketEnd <= 1) return null;
            const rest = raw.slice(bracketEnd + 1);
            if (rest && !/^:\d+$/.test(rest)) return null;
            return {
                host: raw.slice(1, bracketEnd),
                port: rest ? rest.slice(1) : undefined
            };
        }
        const colonIdx = raw.indexOf(':');
        if (colonIdx === -1) return { host: raw, port: undefined };
        const host = raw.slice(0, colonIdx);
        const port = raw.slice(colonIdx + 1);
        if (!host || (port && !/^\d+$/.test(port))) return null;
        return { host, port: port || undefined };
    }
    const fallbackHost = socket?.mitmAuthority?.hostname || (socket?.servername ? socket.servername.replace(/^\[|\]$/g, '') : '');
    if (fallbackHost) {
        return { host: fallbackHost, port: socket?.mitmAuthority?.port };
    }
    return null;
};

// Where an Upgrade (WebSocket) handshake goes. Only the rule's target, keepHostHeader and upstream proxy
// apply; hack functions, bypassCors and addAgentHeader do not.
const upgradeRoute = (profile, compiledRouting, host, port, secure) => {
    const defaultPort = secure ? '443' : '80';
    const matched = compiledRouting
        ? secure
            ? compiledRouting.matchHttpsRule(host, port || defaultPort)
            : compiledRouting.matchHttpRule(host, port || defaultPort)
        : null;
    const mapping = matched?.rule;
    const urlFactor = matched?.urlFactor;
    const usingProxy = !mapping && Boolean(compiledRouting?.isUsingProxy(host));
    const protocol = (secure ? urlFactor?.protocol !== 'http' : urlFactor?.protocol === 'https') ? 'https' : 'http';
    const hostname = urlFactor?.host || host;
    const targetPort = urlFactor?.port || port || (protocol === 'https' ? '443' : '80');
    return {
        hasRule: !!mapping || usingProxy,
        protocol,
        hostname,
        port: targetPort,
        proxyUrl: mapping ? mapping.customizedProxy : usingProxy ? profile.proxy?.proxyUrl : undefined,
        host:
            mapping && !mapping.keepHostHeader && urlFactor ? formatHostHeader(hostname, targetPort, protocol === 'https') : null
    };
};

const UPGRADE_FRAMES_NOT_RECORDED = '[Checkout-Proxy]Data after the protocol switch is relayed, not recorded.';
// Serializes an upstream http.IncomingMessage's status line and headers into raw HTTP wire format
// ending with CRLF CRLF so it can be written directly to a raw clientSocket.
//   - res:        upstream http.IncomingMessage (reads httpVersion, statusCode, statusMessage, and rawHeaders).
//   - extraLines: optional array of extra "Header-Name: value" lines appended after res.rawHeaders (default: []).
//   - skip:       optional predicate (lowerCaseHeaderName) => boolean; matching headers are omitted (default: keep all).
const rawResponseHead = (res, extraLines = [], skip = () => false) => {
    const lines = [`HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage || ''}`.trimEnd()];
    for (let i = 0; i < res.rawHeaders.length; i += 2) {
        if (!skip(res.rawHeaders[i].toLowerCase())) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    }
    return [...lines, ...extraLines].join('\r\n') + '\r\n\r\n';
};

const connectTimeoutError = (host, port) => {
    const err = new Error(`no connection to ${host}:${port} within ${CONNECT_TIMEOUT_MS / 1000}s (DNS lookup + TCP connect)`);
    err.code = 'ETIMEDOUT';
    return err;
};

// Gives up on a request whose connection to the target (through its upstream proxy, if any) is not up within
// CONNECT_TIMEOUT_MS. For an https target that means the TLS handshake is done: a network filter (e.g. Zscaler)
// may accept the TCP connection itself, so only the target's handshake answer proves it was reached.
// A socket reused from the keep-alive pool is already up.
const limitConnectTime = (proxyReq, onTimeout) => {
    const timer = setTimeout(onTimeout, CONNECT_TIMEOUT_MS);
    const stop = () => clearTimeout(timer);
    proxyReq.once('socket', (socket) => {
        // Branch 1 — HTTPS / TLSSocket whose TLS handshake has not finished yet:
        //   - Checked before `socket.connecting` because a TLSSocket wrapped over an already-open proxy/SOCKS
        //     tunnel has `connecting === false` while still mid-handshake, and for direct HTTPS we still want
        //     to wait for 'secureConnect' (not just TCP 'connect').
        //   - `alpnProtocol` is `null` only before the TLS handshake completes (afterwards Node sets it to
        //     either the negotiated protocol name or `false`, never `null`). We cannot use `socket.authorized`
        //     because `rejectUnauthorized: false` leaves it `false` even after a completed handshake.
        if (socket.encrypted && socket.alpnProtocol === null) socket.once('secureConnect', stop);
        // Branch 2 — Plain HTTP / net.Socket still performing DNS lookup or TCP 3-way handshake.
        else if (socket.connecting) socket.once('connect', stop);
        // Branch 3 — Socket is already ready (reused from the keep-alive pool, or already connected before
        // being handed to proxyReq by an async agent like SOCKS): clear the timer immediately, since
        // 'connect'/'secureConnect' already fired earlier and would never fire again.
        else stop();
    });
    proxyReq.once('close', stop);
};

// Passes an Upgrade request (a WebSocket handshake) on to the target. Once the target switches protocols
// both sockets are piped to each other untouched; any other answer is relayed and the connection closed.
const relayUpgrade = ({ clientReq, clientSocket, head, path, route, profile, logPrefix }) => {
    const headers = { ...clientReq.headers };
    stripHopByHopHeaders(headers, { preserve: ['connection', 'upgrade'] });
    if (route.host) headers[findHeaderWithIgnoreCase(headers, 'host') ?? 'host'] = route.host;
    const proxyAgent = route.proxyUrl ? getProxyAgent(route.protocol, route.proxyUrl) : undefined;
    const agent = proxyAgent ?? getDirectAgent(route.protocol);
    const recording = profile?.fromGlobal?.recording && route.hasRule;
    const isWebSocket = /websocket/i.test(headers[findHeaderWithIgnoreCase(headers, 'upgrade')] || '');
    const label = isWebSocket ? (route.protocol === 'https' ? 'wss' : 'ws') : route.protocol;
    const logId = logRequestToConsole(
        {
            method: clientReq.method,
            hostname: route.hostname,
            port: route.port,
            path,
            headers,
            proxyUrl: proxyAgent ? route.proxyUrl : USE_NO_AGENT[0]
        },
        label,
        recording
    );
    storeBodyData(logId, 'reqBody', '', recording);

    let answered = false;
    const fail = () => {
        if (answered) return false;
        answered = true;
        updateConsoleLogEntry(logId, { code: 'failed' }, recording);
        return true;
    };
    const answer = (statusLine, message) => {
        if (fail() && !clientSocket.destroyed) {
            clientSocket.end(
                `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n[Checkout-Proxy]${message}`
            );
        }
    };
    let proxyReq;
    try {
        proxyReq = (route.protocol === 'https' ? https : http).request({
            hostname: route.hostname,
            port: route.port,
            method: clientReq.method,
            path,
            headers,
            agent,
            lookup: lookupCached,
            rejectUnauthorized: false,
            maxHeaderSize: MAX_HEADER_SIZE,
            insecureHTTPParser: true,
            timeout: SERVER_REQUEST_TIMEOUT_SEC * 1000
        });
    } catch (err) {
        logError(`${logPrefix} invalid upgrade request:`, err);
        answer('400 Bad Request', `Invalid upgrade request: ${err?.message}`);
        return;
    }
    clientSocket.on('error', (err) => {
        if (!IGNORED_ERROR_CODE[err?.code]) logError(`${logPrefix} client socket error:`, err);
    });
    clientSocket.once('close', () => {
        if (fail()) safeDestroy(proxyReq, null, logPrefix);
    });
    // When called: Node's ClientRequest emits 'upgrade' (instead of 'response') when the upstream accepts the
    //   protocol switch (e.g. WebSocket) with `101 Switching Protocols` and detaches the socket from HTTP parsing.
    //   - res:      http.IncomingMessage for the upstream's 101 handshake response (status line & headers).
    //   - upSocket: raw duplex net.Socket/tls.TLSSocket to the upstream, detached from HTTP parsing.
    //   - upHead:   Buffer of any leading post-upgrade bytes already received from the upstream after the 101 headers.
    // What it does: records the 101 handshake in Console, clears idle timeouts on both ends for the long-lived
    //   tunnel, writes the 101 response head plus any buffered leading bytes (upHead -> client, client's head ->
    //   upstream), pipes both sockets bidirectionally, and couples their close events to destroy both ends together.
    proxyReq.on('upgrade', (res, upSocket, upHead) => {
        answered = true;
        updateConsoleLogEntry(
            logId,
            { protocol: formatProtocolLabel(label, res), code: String(res.statusCode), resHeaders: res.headers },
            recording
        );
        storeBodyData(logId, 'resBody', UPGRADE_FRAMES_NOT_RECORDED, recording);
        const cleanup = once((err) => {
            safeDestroy(upSocket, err, logPrefix);
            safeDestroy(clientSocket, err, logPrefix);
        });
        if (clientSocket.destroyed) return cleanup();
        // A socket after a protocol switch may stay idle for a long time (clear outer TLS and any inner proxy/SOCKS timer).
        upSocket.setTimeout(0);
        upSocket._parentSocksSocket?.setTimeout?.(0);
        upSocket._parent?.setTimeout?.(0);
        clientSocket.setTimeout(0);
        upSocket.on('error', (err) => {
            if (!IGNORED_ERROR_CODE[err?.code]) logError(`${logPrefix} upstream socket error:`, err);
        });
        clientSocket.write(rawResponseHead(res));
        if (upHead?.length) clientSocket.write(upHead);
        if (head?.length) upSocket.write(head);
        // pipe() instead of pipeline(): a pipeline in each direction puts ten 'close' listeners on the TLS socket.
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
        upSocket.once('close', () => cleanup());
        clientSocket.once('close', () => cleanup());
    });
    // When called: Node's ClientRequest emits 'response' (instead of 'upgrade') when the upstream does NOT switch
    //   protocols and replies with a normal non-101 HTTP response (e.g. 401/403/404 rejection or 200).
    //   - res: http.IncomingMessage for the upstream's HTTP response (headers + decoded body stream).
    // What it does: records the status/headers/body in Console, strips hop-by-hop framing headers (since `res`
    //   emits an already-dechunked body stream and `clientSocket` is a raw socket), writes the response head with
    //   `Connection: close`, and pipelines the body to `clientSocket` (closing the socket when done to delimit EOF).
    proxyReq.on('response', (res) => {
        answered = true;
        updateConsoleLogEntry(
            logId,
            { protocol: formatProtocolLabel(label, res), code: String(res.statusCode), resHeaders: res.headers },
            recording
        );
        setupResponseCollection(res, logId, recording);
        // The body is passed on decoded, so it is delimited by closing the connection.
        const skip = (name) => name === 'transfer-encoding' || name === 'connection' || name === 'keep-alive';
        clientSocket.write(rawResponseHead(res, ['Connection: close'], skip));
        pipeline(res, clientSocket, (err) => {
            if (err) safeDestroy(clientSocket, err, logPrefix);
        });
    });
    const onTimeout = () => {
        answer('504 Gateway Timeout', `Upgrade request timed out connecting to ${route.hostname}:${route.port}`);
        safeDestroy(proxyReq, null, logPrefix);
    };
    proxyReq.on('timeout', onTimeout);
    limitConnectTime(proxyReq, onTimeout);
    proxyReq.on('error', (err) => {
        if (!answered) logError(`${logPrefix} upgrade request error:`, err);
        answer('502 Bad Gateway', `Upgrade request error!\nerror:${JSON.stringify({ code: err?.code, message: err?.message })}`);
    });
    proxyReq.end();
};

const CONNECTION_ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\nProxy-agent: Checkout-Proxy\r\n\r\n';
const TLS_HANDSHAKE_RECORD = 0x16;
// A request sent in plain text inside a CONNECT tunnel names only its path: the tunnel names the host.
const absoluteRequestUrl = (req) =>
    req.socket.tunnelAuthority && isRelativePath(req.url) ? `http://${req.socket.tunnelAuthority}${req.url}` : req.url;

export const getStartServers = (errorStateCallback, serverErrorCallback) => {
    clearCertCache();
    // Kick off background RSA-4096 leaf keypair generation on libuv's threadpool without blocking
    // getStartServers(). If the first HTTPS request arrives before completion, startTlsMitm awaits it.
    ensureSharedLeafKeys().catch((err) => logError('Background leaf key generation failed:', err));
    const { generateServerCertificate } = getGenerateServerCertificate();
    const getSecureContext = getSNICallback(generateServerCertificate);
    errorStateHandler = errorStateCallback;
    serverErrorHandler = serverErrorCallback;
    const usingFallbackCert = !rootCAKeyString || !rootCAString;
    const localCAKeyString = usingFallbackCert ? fallbackRootCAKeyString : rootCAKeyString;
    const localCAString = usingFallbackCert ? fallbackRootCAString : rootCAString;
    return (listenOn, appPort, currentProfile) =>
        new Promise((resolve, reject) => {
            clearAgentCache();
            clearDnsCache();
            const httpPort = appPort[0];
            const profile = currentProfile;
            const compiledRouting = compileProfileRouting(profile);
            const httpServer = addShutdown(
                http.createServer({
                    requestTimeout: SERVER_REQUEST_TIMEOUT_SEC * 1000
                })
            );
            const httpsServer = addShutdown(
                https.createServer({
                    key: localCAKeyString,
                    cert: localCAString,
                    ciphers: 'ALL:!LOW:!DSS:!EXP',
                    requestTimeout: SERVER_REQUEST_TIMEOUT_SEC * 1000
                }),
                { suppressCloseErrors: ['ERR_SERVER_NOT_RUNNING'] }
            );
            httpServer.on('connect', (cliReq, cliSoc, cliHead) => {
                const parsedTarget = parseConnectTarget(cliReq.url);
                if (!parsedTarget) {
                    logError(`[HTTP Proxy] invalid CONNECT target: ${cliReq.url}`);
                    safeWrite(
                        cliSoc,
                        'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n[Checkout-Proxy]Invalid CONNECT target.\r\n',
                        '[HTTP Proxy]'
                    );
                    safeDestroy(cliSoc, null, '[HTTP Proxy]', true);
                    return;
                }
                const { hostname, port } = parsedTarget;
                logInfo(`[HTTP Proxy][${hostname}:${port}] CONNECT request received.`);
                const httpsMatched = compiledRouting ? compiledRouting.matchHttpsRule(hostname, port) : null;
                const httpMatched = compiledRouting ? compiledRouting.matchHttpRule(hostname, port) : null;
                const usingProxy = Boolean(compiledRouting?.isUsingProxy(hostname));
                const hasHttpsRule = !!httpsMatched || usingProxy; // for https:// and wss://
                const hasHttpRule = !!httpMatched || usingProxy; // for http:// and ws://

                // HTTP server sets allowHalfOpen=true on sockets by default.
                // For CONNECT tunnels, when the browser sends FIN it means the connection is done
                // (TLS close_notify was already handled inside the tunnel). Disable half-open so
                // the proxy sends FIN back immediately, preventing lingering FIN_WAIT_2 states.
                cliSoc.allowHalfOpen = false;

                const startTlsMitm = async () => {
                    // MITM path: TLS-terminate directly on cliSoc and inject into httpsServer.
                    const logPrefix = `[HTTP Proxy][MITM][${hostname}:${port}]`;
                    let tlsSocket = null;
                    let handshakeTimer = null;
                    const clearHandshakeTimer = () => {
                        if (handshakeTimer) {
                            clearTimeout(handshakeTimer);
                            handshakeTimer = null;
                        }
                    };
                    const cleanup = once((err) => {
                        clearHandshakeTimer();
                        safeDestroy(tlsSocket, err, logPrefix);
                        safeDestroy(cliSoc, err, logPrefix);
                    });
                    // Timeout protection: an inline `tls.TLSSocket` is not yet owned by `httpsServer`
                    // (so HTTP `requestTimeout` does not apply yet). Abort stalled TLS handshakes after
                    // `MITM_HANDSHAKE_TIMEOUT_MS` and destroy both sockets; cleared when `'secure'` fires.
                    handshakeTimer = setTimeout(() => {
                        cleanup(new Error(`TLS handshake timed out after ${MITM_HANDSHAKE_TIMEOUT_MS / 1000}s`));
                    }, MITM_HANDSHAKE_TIMEOUT_MS);
                    handshakeTimer.unref?.();

                    cliSoc.on('error', (err) => {
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`${logPrefix} client socket error:${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    cliSoc.on('close', () => cleanup());

                    if (!secureContextCache.get(hostname) && !sharedLeafKeys) {
                        try {
                            await ensureSharedLeafKeys();
                        } catch (err) {
                            logError(`${logPrefix} background leaf key generation failed:`, err);
                        }
                        if (cliSoc.destroyed) return;
                    }

                    const secureContext = getSecureContext(hostname, (_, ctx) => ctx);
                    tlsSocket = new tls.TLSSocket(cliSoc, {
                        isServer: true,
                        server: httpsServer,
                        secureContext
                    });
                    tlsSocket.mitmAuthority = { hostname, port };
                    tlsSocket.on('error', (err) => {
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`${logPrefix} TLS error: ${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    tlsSocket.on('close', () => cleanup());
                    tlsSocket.on('secure', () => {
                        clearHandshakeTimer();
                        httpsServer.emit('secureConnection', tlsSocket);
                    });
                };

                // `established`: the 200 was already sent and the client's first bytes are back in cliSoc.
                const openTunnel = (established) => {
                    const connectionEstablished = [false];
                    let svrSoc = null;
                    const logPrefix = `[HTTP Proxy][${hostname}:${port}]`;
                    const cleanup = once((err) => {
                        safeDestroy(svrSoc, err, logPrefix);
                        safeDestroy(cliSoc, err, logPrefix);
                    });

                    const failConnect = once((err, statusLine = '502 Bad Gateway') => {
                        const error = JSON.stringify({ code: err?.code, message: err?.message });
                        logError(`${logPrefix} Connection to target server failed: ${error}`);
                        if (!established) {
                            safeWrite(
                                cliSoc,
                                `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain\r\n\r\n` +
                                    `server socket error occurred in http proxy when accessing ${hostname}:${port}!\nerror:${error}\r\n\r\n`,
                                logPrefix
                            );
                        }
                        cleanup(err);
                    });

                    cliSoc.on('error', (err) => {
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`[HTTP Proxy][${hostname}:${port}] client socket error occurred:${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    cliSoc.on('close', () => cleanup());

                    const target = { port, host: hostname, lookup: lookupCached, timeout: CONNECT_TIMEOUT_MS };
                    svrSoc = net.connect(target, () => {
                        connectionEstablished[0] = true;
                        // The timeout limits reaching the target; the tunnel itself may stay idle for long.
                        svrSoc.setTimeout(0);
                        if (!established) {
                            cliSoc.write(CONNECTION_ESTABLISHED);
                            if (cliHead && cliHead.length > 0) {
                                safeWrite(svrSoc, cliHead, logPrefix);
                            }
                        }

                        // MaxListenersExceededWarning fix: `openTunnel` already attaches idempotent
                        // `error`/`close` teardown (`cleanup()`) to both `cliSoc` and `svrSoc`. Using
                        // bidirectional `stream.pipeline()` registered internal `eos()` `'close'` listeners
                        // twice, reaching 11 `'close'` listeners on `cliSoc` and triggering Node's leak
                        // warning under load. Plain `pipe()` reuses `cleanup()` without listener bloat.
                        cliSoc.pipe(svrSoc);
                        svrSoc.pipe(cliSoc);
                    });

                    svrSoc.once('timeout', () => {
                        if (!connectionEstablished[0]) {
                            failConnect(connectTimeoutError(hostname, port), '504 Gateway Timeout');
                        }
                    });
                    svrSoc.on('error', (err) => {
                        if (!connectionEstablished[0]) return failConnect(err);
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`[HTTP Proxy][${hostname}:${port}] server socket error occurred:${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    svrSoc.on('close', () => cleanup());
                };

                if (!hasHttpsRule && !hasHttpRule) {
                    openTunnel(false);
                    return;
                }
                // A host with a rule: answer first, then let the client's first bytes decide. TLS goes to the
                // HTTPS rules; plain text (e.g. a browser's ws://) is handed to this HTTP server like a new
                // connection, so its requests and Upgrades go through the HTTP rules.
                let sniffTimer = null;
                const clearSniffTimer = () => {
                    if (sniffTimer) {
                        clearTimeout(sniffTimer);
                        sniffTimer = null;
                    }
                };
                const onEarlyClose = () => clearSniffTimer();
                const onEarlyError = (err) => {
                    clearSniffTimer();
                    safeDestroy(cliSoc, err, `[HTTP Proxy][${hostname}:${port}]`);
                };
                cliSoc.on('error', onEarlyError);
                cliSoc.once('close', onEarlyClose);
                const handToHttpServer = () => {
                    const authorityHost = net.isIPv6(hostname) ? `[${hostname}]` : hostname;
                    cliSoc.tunnelAuthority = `${authorityHost}:${port}`;
                    httpServer.emit('connection', cliSoc);
                    cliSoc.resume();
                };
                const route = (first) => {
                    clearSniffTimer();
                    cliSoc.off('error', onEarlyError);
                    cliSoc.off('close', onEarlyClose);
                    // Paused, so the bytes put back stay buffered until the new owner reads them.
                    cliSoc.pause();
                    cliSoc.unshift(first);
                    const isTls = first[0] === TLS_HANDSHAKE_RECORD;
                    if (!(isTls ? hasHttpsRule : hasHttpRule)) {
                        openTunnel(true); // no rule for this protocol: tunnelled like a host without rules
                    } else if (isTls) {
                        startTlsMitm(); // https:// and wss:// -> httpsServer
                    } else {
                        handToHttpServer(); // http:// and ws:// -> httpServer
                    }
                };
                cliSoc.write(CONNECTION_ESTABLISHED, () => {
                    if (cliSoc.destroyed) return;
                    if (cliHead?.length) {
                        route(cliHead);
                    } else {
                        // Timeout protection (`sniffTimer`): after sending `200 Connection Established`,
                        // `cliSoc` is between servers while waiting for the client's first byte to sniff
                        // TLS (`0x16`) vs plaintext, so neither server's `requestTimeout` applies yet.
                        // Without this timer, a silent client would hold `cliSoc` open indefinitely.
                        sniffTimer = setTimeout(() => {
                            sniffTimer = null;
                            // `socket.off()` (alias for `removeListener()`) detaches the pending sniff
                            // listeners before tearing down `cliSoc` so no late `data`/`error`/`close`
                            // event can still trigger `route` or duplicate cleanup.
                            cliSoc.off('data', route);
                            cliSoc.off('error', onEarlyError);
                            cliSoc.off('close', onEarlyClose);
                            safeDestroy(cliSoc, null, `[HTTP Proxy][${hostname}:${port}]`);
                        }, MITM_HANDSHAKE_TIMEOUT_MS);
                        // `unref()` tells Node's event loop not to keep the process alive solely for this
                        // timer (e.g. during shutdown or test exit); `?.()` guards against mocked numeric IDs.
                        sniffTimer.unref?.();
                        cliSoc.once('data', route);
                    }
                });
            });
            httpServer.on('request', async (clientReq, clientRes) => {
                const requestUrl = absoluteRequestUrl(clientReq);
                // Handle CA certificate download
                if (requestUrl === '/download-ca') {
                    const caString = getRootCAString();
                    if (caString) {
                        clientRes.writeHead(200, {
                            'Content-Type': 'application/x-x509-ca-cert',
                            'Content-Disposition': 'attachment; filename="checkout-proxy-rootCA.crt"',
                            'Content-Length': Buffer.byteLength(caString)
                        });
                        clientRes.end(caString);
                    } else {
                        clientRes.writeHead(404, { 'Content-Type': 'text/plain' });
                        clientRes.end('No CA certificate available.');
                    }
                    return;
                }
                if (!isHttp(requestUrl)) {
                    logError(`[HTTP Proxy] unsupported request:${requestUrl}`);
                    clientRes.writeHead(403, { 'Content-Type': 'text/plain' });
                    clientRes.end('[Checkout-Proxy]Forbidden: only http/https schemes allowed through this proxy.');
                    return;
                }
                let parsedUrl;
                try {
                    parsedUrl = new URL(requestUrl);
                } catch {
                    logError(`[HTTP Proxy] invalid request URL:${requestUrl}`);
                    clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
                    clientRes.end('[Checkout-Proxy]Bad Request: invalid request URL.');
                    return;
                }
                const { port, pathname, search } = parsedUrl;
                const path = pathname + search;
                let targetHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
                if (!targetHost) {
                    clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
                    clientRes.end('[Checkout-Proxy]Bad Request: missing target host.');
                    return;
                }
                let targetPort = port;
                logInfo(`[HTTP Proxy][${targetHost}:${targetPort}] request received.`);
                let agentUrl;
                const matched = compiledRouting ? compiledRouting.matchHttpRule(targetHost, targetPort || '80') : null;
                const mapping = matched?.rule;
                const urlFactor = matched?.urlFactor;
                //default is http
                const isTargetHttps = urlFactor?.protocol === 'https';
                let hasRule = false;
                if (profile) {
                    if (mapping) {
                        hasRule = true;
                        targetPort = urlFactor?.port || targetPort;
                        targetHost = urlFactor?.host || targetHost;
                        if (mapping.customizedProxy) {
                            agentUrl = mapping.customizedProxy;
                        }
                    } else if (compiledRouting?.isUsingProxy(targetHost)) {
                        hasRule = true;
                        agentUrl = profile.proxy?.proxyUrl;
                    }
                }
                targetPort = targetPort || (isTargetHttps ? '443' : '80');
                const requestOrigin = clientReq.headers.origin;
                const changeableOptions = {
                    hostname: targetHost,
                    port: targetPort,
                    method: clientReq.method,
                    path,
                    headers: { ...clientReq.headers },
                    protocol: isTargetHttps ? 'https' : 'http',
                    proxyUrl: agentUrl
                };

                // Preserve TE/Transfer-Encoding/Trailer per requirements.
                stripHopByHopHeaders(changeableOptions.headers, { preserve: ['te', 'transfer-encoding', 'trailer'] });

                if (profile && !mapping?.keepHostHeader && urlFactor) {
                    changeableOptions.headers.host = formatHostHeader(targetHost, targetPort, isTargetHttps);
                }

                const recording = profile?.fromGlobal?.recording && hasRule;
                if (clientReq.method === 'OPTIONS' && mapping?.bypassCors) {
                    const hackedResponse = processBypassCorsAndUserHackForOption(
                        requestOrigin,
                        changeableOptions,
                        mapping?.hackResponse,
                        `[HTTP Proxy][${targetHost}:${targetPort}]`
                    );
                    if (profile?.fromGlobal?.addAgentHeader) {
                        hackedResponse.headers = {
                            ...hackedResponse.headers,
                            [HEADER_CHECKOUT_PROXY_USE_AGENT]: USE_NO_AGENT[1]
                        };
                    }
                    const protocolLabel = formatProtocolLabel(changeableOptions.protocol, clientReq);
                    const logId = logRequestToConsole(changeableOptions, protocolLabel, recording);
                    updateConsoleLogEntry(
                        logId,
                        { code: String(hackedResponse.code), resHeaders: hackedResponse.headers },
                        recording
                    );
                    storeBodyData(logId, 'reqBody', '[Checkout-Proxy]Ignored...', recording);
                    storeBodyData(logId, 'resBody', '', recording);
                    // Guard `writeHead` in case a `hackResponse` function returned an invalid status
                    // code or header value; reply 502 instead of letting an unhandled rejection hang the preflight.
                    try {
                        clientRes.writeHead(hackedResponse.code, hackedResponse.headers);
                        clientRes.end();
                    } catch (e) {
                        logError(
                            `[HTTP Proxy][${targetHost}:${targetPort}] OPTIONS writeHead failed: ${e?.code || ''} ${e?.message || e}`
                        );
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                        }
                        clientRes.end(
                            `[Checkout-Proxy]Http Proxy error: failed to write OPTIONS response headers.\nerror:${JSON.stringify({
                                code: e?.code,
                                message: e?.message
                            })}`
                        );
                    }
                    return;
                }

                const requestedAt = new Date();
                const prefetchedRequest = chainWantsBody(mapping?.hackRequest, clientReq.headers)
                    ? await readBodyForHacks(clientReq, clientReq.headers)
                    : null;
                if (prefetchedRequest?.streamError) {
                    failBodyRead(
                        clientRes,
                        prefetchedRequest.streamError,
                        'request',
                        `[HTTP Proxy][${targetHost}:${targetPort}]`
                    );
                    return;
                }
                const requestChain = runHackChain(mapping?.hackRequest, changeableOptions, (f, acc) => f(acc), {
                    body: prefetchedRequest?.decoded?.text,
                    headers: clientReq.headers,
                    onError: (err) => logError(`[HTTP Proxy][${targetHost}:${targetPort}] hackRequest function failed:`, err)
                });
                const hackedOptions = requestChain.result ?? {};
                const logPrefix = `[HTTP Proxy][${hackedOptions.hostname}:${hackedOptions.port}]`;
                const hasReqBody = requestHasBody(clientReq.headers);
                const requestPlan = prefetchedRequest
                    ? null
                    : planBodyRewrite({
                          originalHeaders: clientReq.headers,
                          finalHeaders: hackedOptions.headers,
                          hasBody: hasReqBody
                      });
                // `planBodyRewrite` returns `null` not only when encoding/charset is unchanged, but also
                // when original bytes cannot be decoded (`!decode`, e.g. binary or unsupported charset) or
                // the new header asks for an unsupported target (`!encode`, e.g. `charset=gbk` or removed
                // `Content-Type` when original declared a charset). Since the original bytes will be piped
                // untouched, call `restoreEncodingHeaders` unconditionally when `hasReqBody && !requestPlan`;
                // it is idempotent (a no-op when normalized encoding/charset did not change).
                if (!prefetchedRequest && hasReqBody && !requestPlan) {
                    restoreEncodingHeaders(hackedOptions.headers, clientReq.headers);
                }

                const options = {
                    ...hackedOptions,
                    lookup: lookupCached,
                    rejectUnauthorized: false,
                    maxHeaderSize: MAX_HEADER_SIZE,
                    insecureHTTPParser: true
                };
                if (typeof options.timeout === 'undefined') options.timeout = SERVER_REQUEST_TIMEOUT_SEC * 1000;
                if (options.proxyUrl) {
                    options.agent = getProxyAgent(options.protocol, options.proxyUrl);
                }
                const usingUpstreamAgent = !!options.agent;
                if (!options.agent) {
                    options.agent = getDirectAgent(options.protocol);
                }

                const savedProxyUrl = usingUpstreamAgent ? options.proxyUrl : USE_NO_AGENT[0];
                hackedOptions.proxyUrl = savedProxyUrl;
                const consoleLogId = logRequestToConsole(hackedOptions, hackedOptions.protocol, recording, requestedAt);

                // Prepare read-only request body capture when a user `hackResponse` enables `useBody`.
                // Binding `release()` to `clientRes` `'close'` guarantees the 128 MB readonly budget
                // is reclaimed even if the client aborts mid-TTFB or upstream never responds.
                const wantReqBodyInResponse = responseChainWantsRequestBody(mapping?.hackResponse);
                const reqBodyHolder = wantReqBodyInResponse ? createReqBodyForResponseHolder() : null;
                if (reqBodyHolder) {
                    if (clientRes.destroyed) reqBodyHolder.release();
                    else clientRes.once('close', () => reqBodyHolder.release());
                }
                const reqDecodeCodec =
                    !requestPlan && !prefetchedRequest && reqBodyHolder ? decodeCodecOf(clientReq.headers).codec : null;
                const willTapReqStream = Boolean(reqBodyHolder && hasReqBody && reqDecodeCodec);

                // Single-pass request body collection: when `willTapReqStream` is true, skip
                // `setupRequestBodyCollection` so `startTap` feeds both Console recording and
                // `hackResponse` from one listener/Buffer. Body-less requests (e.g. GET) take the
                // zero-listener `setText('')` fast path; binary/undecodable requests stay `undefined`.
                if (!requestPlan && !prefetchedRequest) {
                    if (willTapReqStream) {
                        reqBodyHolder.startTap(clientReq, clientReq.headers, reqDecodeCodec, consoleLogId, recording);
                    } else {
                        setupRequestBodyCollection(clientReq, consoleLogId, recording);
                        if (reqBodyHolder && !hasReqBody && reqDecodeCodec) reqBodyHolder.setText('');
                    }
                }

                const httpOrHttps = options?.protocol === 'https' ? https : http;
                const savedHttpOrHttps = options?.protocol;
                ['protocol', 'proxyUrl'].forEach((key) => delete options[key]);

                const startProxyRequest = () => {
                    const proxyReq = httpOrHttps.request(options, async (proxyRes) => {
                        const responseHeaders = { ...proxyRes.headers };
                        if (mapping?.bypassCors) {
                            processBypassCors(requestOrigin, responseHeaders);
                        }
                        const originalResponse = { code: proxyRes.statusCode, headers: responseHeaders };
                        if (profile?.fromGlobal?.addAgentHeader) {
                            originalResponse.headers = {
                                ...originalResponse.headers,
                                [HEADER_CHECKOUT_PROXY_USE_AGENT]: savedProxyUrl
                            };
                        }
                        // Preserve TE/Transfer-Encoding/Trailer per requirements.
                        stripHopByHopHeaders(originalResponse.headers, {
                            preserve: ['te', 'transfer-encoding', 'trailer']
                        });

                        const responseFns = responseHackChain(mapping?.hackResponse, hasRule);
                        const prefetchedResponse =
                            responseBodyRewritable(hackedOptions.method, proxyRes.statusCode) &&
                            chainWantsBody(responseFns, proxyRes.headers)
                                ? await readBodyForHacks(proxyRes, proxyRes.headers)
                                : null;
                        if (prefetchedResponse?.streamError) {
                            reqBodyHolder?.release();
                            const err = prefetchedResponse.streamError;
                            storeBodyData(consoleLogId, 'resBody', `[Checkout-Proxy]Stream error(${err?.message})...`, recording);
                            failBodyRead(clientRes, err, 'upstream response', logPrefix);
                            return;
                        }
                        // Decode the captured request body (and immediately release its raw Buffer
                        // and 128 MB budget slot). For `Expect: 100-continue`, `cancelIfUnread`
                        // prevents hanging when upstream rejects early without sending 100 Continue.
                        const expectHeader = clientReq.headers[findHeaderWithIgnoreCase(clientReq.headers, 'expect')];
                        const reqBodyForResponse = reqBodyHolder
                            ? await reqBodyHolder.consume({
                                  cancelIfUnread: /100-continue/i.test(String(expectHeader || ''))
                              })
                            : undefined;
                        const responseChain = runHackChain(responseFns, originalResponse, (f, acc) => f(hackedOptions, acc), {
                            body: prefetchedResponse?.decoded?.text,
                            requestOptions: hackedOptions,
                            requestBody: reqBodyForResponse,
                            headers: proxyRes.headers,
                            onError: (err) => logError(`${logPrefix} hackResponse function failed:`, err)
                        });
                        const hackedResponse = responseChain.result;
                        const hasResBody = responseBodyRewritable(
                            hackedOptions.method,
                            proxyRes.statusCode,
                            hackedResponse?.code
                        );
                        const responsePlan = prefetchedResponse
                            ? null
                            : planBodyRewrite({
                                  originalHeaders: proxyRes.headers,
                                  finalHeaders: hackedResponse?.headers,
                                  hasBody: hasResBody
                              });
                        // Mirror the request-side rollback: if `planBodyRewrite` returned `null` because
                        // `!decode` or `!encode` (unsupported original/target encoding or charset), restore
                        // original encoding headers before logging/sending so headers match the untouched bytes.
                        if (!prefetchedResponse && hasResBody && !responsePlan) {
                            restoreEncodingHeaders(hackedResponse?.headers, proxyRes.headers);
                        }

                        // Update console log with protocol version, http code and response headers
                        updateConsoleLogEntry(
                            consoleLogId,
                            {
                                protocol: formatProtocolLabel(savedHttpOrHttps, proxyRes),
                                code: String(hackedResponse?.code ?? null),
                                resHeaders: hackedResponse?.headers || null
                            },
                            recording
                        );

                        if (prefetchedResponse) {
                            sendPrefetchedResponse({
                                proxyRes,
                                clientRes,
                                prefetched: prefetchedResponse,
                                chain: responseChain,
                                method: hackedOptions.method,
                                code: hackedResponse?.code,
                                headers: hackedResponse?.headers,
                                logId: consoleLogId,
                                shouldLog: recording,
                                logPrefix: `[HTTP Proxy][${targetHost}:${targetPort}]`
                            }).catch((e) => failRewrite(clientRes, proxyRes, e, logPrefix));
                            return;
                        }
                        if (responsePlan) {
                            sendRewrittenResponse({
                                proxyRes,
                                clientRes,
                                plan: responsePlan,
                                code: hackedResponse?.code,
                                headers: hackedResponse?.headers,
                                logId: consoleLogId,
                                shouldLog: recording,
                                logPrefix: `[HTTP Proxy][${targetHost}:${targetPort}]`
                            }).catch((e) => failRewrite(clientRes, proxyRes, e, logPrefix));
                            return;
                        }

                        // Set up response body collection
                        setupResponseCollection(proxyRes, consoleLogId, recording);

                        try {
                            clientRes.writeHead(hackedResponse?.code, hackedResponse?.headers);
                        } catch (e) {
                            logError(
                                `[HTTP Proxy][${targetHost}:${targetPort}] writeHead failed: ${e?.code || ''} ${e?.message || e}`
                            );
                            if (!clientRes.headersSent) {
                                clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                            }
                            clientRes.end(
                                `[Checkout-Proxy]Http Proxy error: failed to write response headers.\nerror:${JSON.stringify({
                                    code: e?.code,
                                    message: e?.message
                                })}`
                            );
                            safeDestroy(proxyRes, e, logPrefix);
                            return;
                        }
                        pipeResponseAndMaybeAddTrailers(
                            proxyRes,
                            clientRes,
                            `[HTTP Proxy][${targetHost}:${targetPort}]`,
                            logError
                        );
                    });
                    clientRes.on('close', () => {
                        if (!clientRes.writableFinished) {
                            safeDestroy(proxyReq, null, logPrefix);
                        }
                    });
                    proxyReq.on('error', (err) => {
                        reqBodyHolder?.release();
                        updateConsoleLogEntry(consoleLogId, { code: 'failed' }, recording);
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                            clientRes.end(
                                `[Checkout-Proxy]http proxy request error!\nerror:${JSON.stringify({
                                    code: err?.code,
                                    message: err?.message
                                })}`
                            );
                        }
                    });
                    const onTimeout = () => {
                        reqBodyHolder?.release();
                        updateConsoleLogEntry(consoleLogId, { code: 'failed' }, recording);
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(504, { 'Content-Type': 'text/plain' }); // Gateway Timeout
                            clientRes.end(
                                `[Checkout-Proxy]Http Proxy error: socket timeout connecting to target ${targetHost}:${targetPort}`
                            );
                        }
                        safeDestroy(proxyReq, null, logPrefix);
                    };
                    proxyReq.on('timeout', onTimeout);
                    limitConnectTime(proxyReq, onTimeout);
                    return proxyReq;
                };
                const onRequestPipelineDone = (err) => {
                    if (err) {
                        logError(
                            `[HTTP Proxy][${targetHost}:${targetPort}] Error piping original request to proxy request: ${JSON.stringify(err)}`
                        );
                    }
                };
                if (prefetchedRequest) {
                    sendPrefetchedRequest({
                        clientReq,
                        clientRes,
                        prefetched: prefetchedRequest,
                        chain: requestChain,
                        options,
                        startProxyRequest,
                        reqBodyHolder,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => {
                        reqBodyHolder?.release();
                        failRewrite(clientRes, null, e, logPrefix);
                    });
                } else if (requestPlan) {
                    sendRewrittenRequest({
                        clientReq,
                        clientRes,
                        plan: requestPlan,
                        options,
                        startProxyRequest,
                        reqBodyHolder,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => {
                        reqBodyHolder?.release();
                        failRewrite(clientRes, null, e, logPrefix);
                    });
                } else {
                    pipeline(clientReq, startProxyRequest(), onRequestPipelineDone);
                }
            });
            httpServer.on('clientError', (err, soc) => {
                logError(`[HTTP Proxy] clientError occurred:${JSON.stringify(err)}`);
                safeDestroy(soc, err, '[HTTP Proxy]');
            });
            httpServer.on('error', (err) => {
                if (httpServer.listening) {
                    serverErrorHandler?.(err, 'HTTP', httpPort);
                    return;
                }
                if (err && typeof err === 'object') Object.assign(err, { serverType: 'HTTP', port: httpPort });
                reject(err);
            });
            httpServer.on('upgrade', (req, socket, head) => {
                const requestUrl = absoluteRequestUrl(req);
                logInfo(`[HTTP Proxy][${requestUrl}] upgrade request received.`);
                if (!isHttp(requestUrl)) {
                    socket.write(
                        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n[Checkout-Proxy]Only http/https upgrade targets allowed.\r\n'
                    );
                    safeDestroy(socket, null, `[HTTP Proxy][${requestUrl}]`);
                    return;
                }
                let url;
                try {
                    url = new URL(requestUrl);
                } catch {
                    socket.end(
                        'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n[Checkout-Proxy]Invalid upgrade target.\r\n'
                    );
                    return;
                }
                const host = url.hostname.replace(/^\[|\]$/g, '');
                if (!host) {
                    socket.end(
                        'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n[Checkout-Proxy]Invalid upgrade target.\r\n'
                    );
                    return;
                }
                const route = upgradeRoute(profile, compiledRouting, host, url.port, false);
                relayUpgrade({
                    clientReq: req,
                    clientSocket: socket,
                    head,
                    path: url.pathname + url.search,
                    route,
                    profile,
                    logPrefix: `[HTTP Proxy][Upgrade][${route.hostname}:${route.port}]`
                });
            });
            httpServer.listen(httpPort, listenOn || '127.0.0.1', () => {
                logInfo(`HTTP Proxy server listening on ${listenOn || '127.0.0.1'}:${httpPort}`);
                resolve({
                    startedHttpServer: httpServer,
                    startedHttpsServer: httpsServer,
                    usingFallbackCert
                });
            });

            httpsServer.on('request', async (clientReq, clientRes) => {
                if (!isRelativePath(clientReq.url) && !isHttp(clientReq.url)) {
                    logError(`[HTTPS Proxy] unsupported request:${clientReq.url}`);
                    clientRes.writeHead(403, { 'Content-Type': 'text/plain' });
                    clientRes.end('[Checkout-Proxy]Forbidden: only http/https schemes allowed through this proxy.');
                    return;
                }
                const originalHost = clientReq.headers[findHeaderWithIgnoreCase(clientReq.headers, 'host')];
                const parsedHost = parseHostHeader(originalHost, clientReq.socket);
                if (!parsedHost || !parsedHost.host) {
                    logError(`[HTTPS Proxy] missing or invalid Host header: ${originalHost}`);
                    clientRes.writeHead(400, { 'Content-Type': 'text/plain' });
                    clientRes.end('[Checkout-Proxy]Bad Request: missing or invalid Host header.');
                    return;
                }
                let targetHost = parsedHost.host;
                let targetPort = parsedHost.port;
                let agentUrl;
                const matched = compiledRouting ? compiledRouting.matchHttpsRule(targetHost, targetPort || '443') : null;
                const mapping = matched?.rule;
                const urlFactor = matched?.urlFactor;
                //default is https
                const isTargetHttp = urlFactor?.protocol === 'http';
                let hasRule = false;
                if (profile) {
                    if (mapping) {
                        hasRule = true;
                        targetPort = urlFactor?.port || targetPort;
                        targetHost = urlFactor?.host || targetHost;
                        if (mapping.customizedProxy) {
                            agentUrl = mapping.customizedProxy;
                        }
                    } else if (compiledRouting?.isUsingProxy(targetHost)) {
                        hasRule = true;
                        agentUrl = profile.proxy?.proxyUrl;
                    }
                }
                targetPort = targetPort || (isTargetHttp ? '80' : '443');

                const requestOrigin = clientReq.headers.origin;
                const changeableOptions = {
                    hostname: targetHost,
                    port: targetPort,
                    path: clientReq.url,
                    method: clientReq.method,
                    headers: { ...clientReq.headers },
                    protocol: isTargetHttp ? 'http' : 'https',
                    proxyUrl: agentUrl
                };

                // Preserve TE/Transfer-Encoding/Trailer per requirements.
                stripHopByHopHeaders(changeableOptions.headers, { preserve: ['te', 'transfer-encoding', 'trailer'] });

                if (!mapping?.keepHostHeader && urlFactor) {
                    changeableOptions.headers.host = formatHostHeader(targetHost, targetPort, !isTargetHttp);
                }

                const recording = profile?.fromGlobal?.recording && hasRule;
                if (clientReq.method === 'OPTIONS' && mapping?.bypassCors) {
                    const hackedResponse = processBypassCorsAndUserHackForOption(
                        requestOrigin,
                        changeableOptions,
                        mapping?.hackResponse,
                        `[HTTPS Proxy][${targetHost}:${targetPort}]`
                    );
                    if (profile?.fromGlobal?.addAgentHeader) {
                        hackedResponse.headers = {
                            ...hackedResponse.headers,
                            [HEADER_CHECKOUT_PROXY_USE_AGENT]: USE_NO_AGENT[1]
                        };
                    }
                    const protocolLabel = formatProtocolLabel(changeableOptions.protocol, clientReq);
                    const logId = logRequestToConsole(changeableOptions, protocolLabel, recording);
                    updateConsoleLogEntry(
                        logId,
                        { code: String(hackedResponse.code), resHeaders: hackedResponse.headers },
                        recording
                    );
                    storeBodyData(logId, 'reqBody', '[Checkout-Proxy]Ignored...', recording);
                    storeBodyData(logId, 'resBody', '', recording);
                    // Guard `writeHead` in case a `hackResponse` function returned an invalid status
                    // code or header value; reply 502 instead of letting an unhandled rejection hang the preflight.
                    try {
                        clientRes.writeHead(hackedResponse.code, hackedResponse.headers);
                        clientRes.end();
                    } catch (e) {
                        logError(
                            `[HTTPS Proxy][${targetHost}:${targetPort}] OPTIONS writeHead failed: ${e?.code || ''} ${e?.message || e}`
                        );
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                        }
                        clientRes.end(
                            `[Checkout-Proxy]Https proxy error: failed to write OPTIONS response headers.\nerror:${JSON.stringify(
                                {
                                    code: e?.code,
                                    message: e?.message
                                }
                            )}`
                        );
                    }
                    return;
                }
                const requestedAt = new Date();
                const prefetchedRequest = chainWantsBody(mapping?.hackRequest, clientReq.headers)
                    ? await readBodyForHacks(clientReq, clientReq.headers)
                    : null;
                if (prefetchedRequest?.streamError) {
                    failBodyRead(
                        clientRes,
                        prefetchedRequest.streamError,
                        'request',
                        `[HTTPS Proxy][${targetHost}:${targetPort}]`
                    );
                    return;
                }
                const requestChain = runHackChain(mapping?.hackRequest, changeableOptions, (f, acc) => f(acc), {
                    body: prefetchedRequest?.decoded?.text,
                    headers: clientReq.headers,
                    onError: (err) => logError(`[HTTPS Proxy][${targetHost}:${targetPort}] hackRequest function failed:`, err)
                });
                const hackedOptions = requestChain.result ?? {};
                const logPrefix = `[HTTPS Proxy][${hackedOptions.hostname}:${hackedOptions.port}]`;
                const hasReqBody = requestHasBody(clientReq.headers);
                const requestPlan = prefetchedRequest
                    ? null
                    : planBodyRewrite({
                          originalHeaders: clientReq.headers,
                          finalHeaders: hackedOptions.headers,
                          hasBody: hasReqBody
                      });
                // `planBodyRewrite` returns `null` not only when encoding/charset is unchanged, but also
                // when original bytes cannot be decoded (`!decode`, e.g. binary or unsupported charset) or
                // the new header asks for an unsupported target (`!encode`, e.g. `charset=gbk` or removed
                // `Content-Type` when original declared a charset). Since the original bytes will be piped
                // untouched, call `restoreEncodingHeaders` unconditionally when `hasReqBody && !requestPlan`;
                // it is idempotent (a no-op when normalized encoding/charset did not change).
                if (!prefetchedRequest && hasReqBody && !requestPlan) {
                    restoreEncodingHeaders(hackedOptions.headers, clientReq.headers);
                }

                const options = {
                    ...hackedOptions,
                    lookup: lookupCached,
                    rejectUnauthorized: false,
                    maxHeaderSize: MAX_HEADER_SIZE,
                    insecureHTTPParser: true
                };
                if (typeof options.timeout === 'undefined') options.timeout = SERVER_REQUEST_TIMEOUT_SEC * 1000;
                if (options.proxyUrl) {
                    options.agent = getProxyAgent(options.protocol, options.proxyUrl);
                }
                const usingUpstreamAgent = !!options.agent;
                if (!options.agent) {
                    options.agent = getDirectAgent(options.protocol);
                }

                const savedProxyUrl = usingUpstreamAgent ? options.proxyUrl : USE_NO_AGENT[0];
                hackedOptions.proxyUrl = savedProxyUrl;
                const consoleLogId = logRequestToConsole(hackedOptions, hackedOptions.protocol, recording, requestedAt);

                // Prepare read-only request body capture when a user `hackResponse` enables `useBody`.
                // Binding `release()` to `clientRes` `'close'` guarantees the 128 MB readonly budget
                // is reclaimed even if the client aborts mid-TTFB or upstream never responds.
                const wantReqBodyInResponse = responseChainWantsRequestBody(mapping?.hackResponse);
                const reqBodyHolder = wantReqBodyInResponse ? createReqBodyForResponseHolder() : null;
                if (reqBodyHolder) {
                    if (clientRes.destroyed) reqBodyHolder.release();
                    else clientRes.once('close', () => reqBodyHolder.release());
                }
                const reqDecodeCodec =
                    !requestPlan && !prefetchedRequest && reqBodyHolder ? decodeCodecOf(clientReq.headers).codec : null;
                const willTapReqStream = Boolean(reqBodyHolder && hasReqBody && reqDecodeCodec);

                // Single-pass request body collection: when `willTapReqStream` is true, skip
                // `setupRequestBodyCollection` so `startTap` feeds both Console recording and
                // `hackResponse` from one listener/Buffer. Body-less requests (e.g. GET) take the
                // zero-listener `setText('')` fast path; binary/undecodable requests stay `undefined`.
                if (!requestPlan && !prefetchedRequest) {
                    if (willTapReqStream) {
                        reqBodyHolder.startTap(clientReq, clientReq.headers, reqDecodeCodec, consoleLogId, recording);
                    } else {
                        setupRequestBodyCollection(clientReq, consoleLogId, recording);
                        if (reqBodyHolder && !hasReqBody && reqDecodeCodec) reqBodyHolder.setText('');
                    }
                }

                const httpOrHttps = options?.protocol === 'http' ? http : https;
                const savedHttpOrHttps = options?.protocol;

                ['protocol', 'proxyUrl'].forEach((key) => delete options[key]);

                const startProxyRequest = () => {
                    const proxyReq = httpOrHttps.request(options, async (proxyRes) => {
                        const responseHeaders = { ...proxyRes.headers };
                        if (mapping?.bypassCors) {
                            processBypassCors(requestOrigin, responseHeaders);
                        }
                        const originalResponse = { code: proxyRes.statusCode, headers: responseHeaders };
                        if (profile?.fromGlobal?.addAgentHeader) {
                            originalResponse.headers = {
                                ...originalResponse.headers,
                                [HEADER_CHECKOUT_PROXY_USE_AGENT]: savedProxyUrl
                            };
                        }
                        // Preserve TE/Transfer-Encoding/Trailer per requirements.
                        stripHopByHopHeaders(originalResponse.headers, {
                            preserve: ['te', 'transfer-encoding', 'trailer']
                        });

                        const responseFns = responseHackChain(mapping?.hackResponse, hasRule);
                        const prefetchedResponse =
                            responseBodyRewritable(hackedOptions.method, proxyRes.statusCode) &&
                            chainWantsBody(responseFns, proxyRes.headers)
                                ? await readBodyForHacks(proxyRes, proxyRes.headers)
                                : null;
                        if (prefetchedResponse?.streamError) {
                            reqBodyHolder?.release();
                            const err = prefetchedResponse.streamError;
                            storeBodyData(consoleLogId, 'resBody', `[Checkout-Proxy]Stream error(${err?.message})...`, recording);
                            failBodyRead(clientRes, err, 'upstream response', logPrefix);
                            return;
                        }
                        // Decode the captured request body (and immediately release its raw Buffer
                        // and 128 MB budget slot). For `Expect: 100-continue`, `cancelIfUnread`
                        // prevents hanging when upstream rejects early without sending 100 Continue.
                        const expectHeader = clientReq.headers[findHeaderWithIgnoreCase(clientReq.headers, 'expect')];
                        const reqBodyForResponse = reqBodyHolder
                            ? await reqBodyHolder.consume({
                                  cancelIfUnread: /100-continue/i.test(String(expectHeader || ''))
                              })
                            : undefined;
                        const responseChain = runHackChain(responseFns, originalResponse, (f, acc) => f(hackedOptions, acc), {
                            body: prefetchedResponse?.decoded?.text,
                            requestOptions: hackedOptions,
                            requestBody: reqBodyForResponse,
                            headers: proxyRes.headers,
                            onError: (err) => logError(`${logPrefix} hackResponse function failed:`, err)
                        });
                        const hackedResponse = responseChain.result;
                        const hasResBody = responseBodyRewritable(
                            hackedOptions.method,
                            proxyRes.statusCode,
                            hackedResponse?.code
                        );
                        const responsePlan = prefetchedResponse
                            ? null
                            : planBodyRewrite({
                                  originalHeaders: proxyRes.headers,
                                  finalHeaders: hackedResponse?.headers,
                                  hasBody: hasResBody
                              });
                        // Mirror the HTTP request/response rollback: restore original `Content-Encoding` /
                        // `charset` when `planBodyRewrite` returns `null` (idempotent if unchanged; reverts
                        // unsupported `!decode`/`!encode` edits so headers match the piped raw bytes).
                        if (!prefetchedResponse && hasResBody && !responsePlan) {
                            restoreEncodingHeaders(hackedResponse?.headers, proxyRes.headers);
                        }

                        // Update console log with protocol version, http code and response headers
                        updateConsoleLogEntry(
                            consoleLogId,
                            {
                                protocol: formatProtocolLabel(savedHttpOrHttps, proxyRes),
                                code: String(hackedResponse?.code ?? null),
                                resHeaders: hackedResponse?.headers || null
                            },
                            recording
                        );

                        if (prefetchedResponse) {
                            sendPrefetchedResponse({
                                proxyRes,
                                clientRes,
                                prefetched: prefetchedResponse,
                                chain: responseChain,
                                method: hackedOptions.method,
                                code: hackedResponse?.code,
                                headers: hackedResponse?.headers,
                                logId: consoleLogId,
                                shouldLog: recording,
                                logPrefix: `[HTTPS Proxy][${targetHost}:${targetPort}]`
                            }).catch((e) => failRewrite(clientRes, proxyRes, e, logPrefix));
                            return;
                        }
                        if (responsePlan) {
                            sendRewrittenResponse({
                                proxyRes,
                                clientRes,
                                plan: responsePlan,
                                code: hackedResponse?.code,
                                headers: hackedResponse?.headers,
                                logId: consoleLogId,
                                shouldLog: recording,
                                logPrefix: `[HTTPS Proxy][${targetHost}:${targetPort}]`
                            }).catch((e) => failRewrite(clientRes, proxyRes, e, logPrefix));
                            return;
                        }

                        // Set up response body collection
                        setupResponseCollection(proxyRes, consoleLogId, recording);

                        try {
                            clientRes.writeHead(hackedResponse?.code, hackedResponse?.headers);
                        } catch (e) {
                            logError(
                                `[HTTPS Proxy][${targetHost}:${targetPort}] writeHead failed: ${e?.code || ''} ${e?.message || e}`
                            );
                            if (!clientRes.headersSent) {
                                clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
                            }
                            clientRes.end(
                                `[Checkout-Proxy]Https proxy error: failed to write response headers.\nerror:${JSON.stringify({
                                    code: e?.code,
                                    message: e?.message
                                })}`
                            );
                            safeDestroy(proxyRes, e, logPrefix);
                            return;
                        }
                        pipeResponseAndMaybeAddTrailers(
                            proxyRes,
                            clientRes,
                            `[HTTPS Proxy][${targetHost}:${targetPort}]`,
                            logError
                        );
                    });
                    clientRes.on('close', () => {
                        if (!clientRes.writableFinished) {
                            safeDestroy(proxyReq, null, logPrefix);
                        }
                    });
                    proxyReq.on('error', (err) => {
                        reqBodyHolder?.release();
                        updateConsoleLogEntry(consoleLogId, { code: 'failed' }, recording);
                        const errorResponseHeaders = { 'Content-Type': 'text/plain' };
                        if (mapping?.bypassCors) {
                            if (requestOrigin) {
                                errorResponseHeaders['Access-Control-Allow-Origin'] = requestOrigin;
                                errorResponseHeaders['Access-Control-Allow-Credentials'] = 'true';
                                errorResponseHeaders['Vary'] = 'Origin';
                            } else {
                                errorResponseHeaders['Access-Control-Allow-Origin'] = '*';
                            }
                        }
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(502, errorResponseHeaders);
                            clientRes.end(
                                `[Checkout-Proxy]Https proxy request error!\nerror:${JSON.stringify({
                                    code: err?.code,
                                    message: err?.message
                                })}`
                            );
                        }
                    });
                    const onTimeout = () => {
                        reqBodyHolder?.release();
                        updateConsoleLogEntry(consoleLogId, { code: 'failed' }, recording);
                        if (!clientRes.headersSent) {
                            clientRes.writeHead(504, { 'Content-Type': 'text/plain' }); // Gateway Timeout
                            clientRes.end(
                                `[Checkout-Proxy]Https Proxy error: socket timeout connecting to target ${targetHost}:${targetPort}`
                            );
                        }
                        safeDestroy(proxyReq, null, logPrefix);
                    };
                    proxyReq.on('timeout', onTimeout);
                    limitConnectTime(proxyReq, onTimeout);
                    return proxyReq;
                };
                const onRequestPipelineDone = (err) => {
                    if (err && !IGNORED_ERROR_CODE[err.code]) {
                        logError(
                            `[HTTPS Proxy][${targetHost}:${targetPort}] Error piping http proxy request to target request: ${JSON.stringify(err)}`
                        );
                    }
                };
                if (prefetchedRequest) {
                    sendPrefetchedRequest({
                        clientReq,
                        clientRes,
                        prefetched: prefetchedRequest,
                        chain: requestChain,
                        options,
                        startProxyRequest,
                        reqBodyHolder,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => {
                        reqBodyHolder?.release();
                        failRewrite(clientRes, null, e, logPrefix);
                    });
                } else if (requestPlan) {
                    sendRewrittenRequest({
                        clientReq,
                        clientRes,
                        plan: requestPlan,
                        options,
                        startProxyRequest,
                        reqBodyHolder,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => {
                        reqBodyHolder?.release();
                        failRewrite(clientRes, null, e, logPrefix);
                    });
                } else {
                    pipeline(clientReq, startProxyRequest(), onRequestPipelineDone);
                }
            });
            httpsServer.on('error', (err) => {
                serverErrorHandler?.(err, 'HTTPS', httpPort);
            });
            httpsServer.on('clientError', (err, soc) => {
                logError(`[HTTPS Proxy] clientError error occurred:${JSON.stringify(err)}`);
                safeDestroy(soc, err, '[HTTPS Proxy]');
            });
            httpsServer.on('upgrade', (req, socket, head) => {
                logInfo(`[HTTPS Proxy][${req.url}] upgrade request received.`);
                const hostHeader = req.headers[findHeaderWithIgnoreCase(req.headers, 'host')];
                const parsedHost = parseHostHeader(hostHeader, socket);
                if (!parsedHost || !parsedHost.host) {
                    socket.end(
                        'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n[Checkout-Proxy]Missing or invalid Host header.\r\n'
                    );
                    return;
                }
                const route = upgradeRoute(profile, compiledRouting, parsedHost.host, parsedHost.port, true);
                relayUpgrade({
                    clientReq: req,
                    clientSocket: socket,
                    head,
                    path: req.url,
                    route,
                    profile,
                    logPrefix: `[HTTPS Proxy][Upgrade][${route.hostname}:${route.port}]`
                });
            });
        });
};
