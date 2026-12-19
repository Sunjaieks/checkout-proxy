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
import { URL } from 'node:url';
import { pipeline } from 'node:stream';
import {
    gethttpFixedRule,
    gethttpsFixedRule,
    getUrlFactor,
    getWildcardRule,
    inHostBypassProxy,
    inHostUsingProxy,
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
    responseBodyRewritable,
    restoreEncodingHeaders,
    runHackChain,
    transformBody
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
let sharedLeafKeys = null; // { publicKey, keyPem } — generated lazily on first cert

const SERVER_REQUEST_TIMEOUT_SEC = 1200; // seconds
// Reaching the target (DNS lookup + TCP connect) must not take longer, or the client gets a 504.
const CONNECT_TIMEOUT_MS = 20_000;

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
}

export function clearAgentCache() {
    agentCache.clear();
}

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

export const setBodyStorageCallback = (callback) => {
    bodyStorageCallback = callback;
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
    return [markWithBodyHack(evidenceHack, isTextHtmlContentType), ...(ruleHacks || [])];
};

const processBypassCorsAndUserHackForOption = (requestOrigin, requestOptions, hackResponseFunctions) => {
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
    } else {
        preflightHeaders['Access-Control-Allow-Origin'] = '*';
    }
    const originalResponse = { code: 204, headers: preflightHeaders };
    const hackedResponse = (hackResponseFunctions || []).reduce((acc, f) => f(requestOptions, acc), originalResponse);
    return { code: hackedResponse?.code, headers: hackedResponse?.headers };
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

// Store body data for an entry
const storeBodyData = (id, type, body, shouldLog) => {
    if (!shouldLog || !bodyStorageCallback || !id) return;
    bodyStorageCallback(id, type, body);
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

const decompressBuffer = (buffer, encoding) => {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
        try {
            return { decomp: zlib.gunzipSync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'Z_BUF_ERROR') {
                return {
                    decomp: zlib.inflateRawSync(buffer.subarray(10), {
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
            return { decomp: zlib.inflateSync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'ERR_BUFFER_TOO_LARGE') throw e;
            return {
                decomp: zlib.inflateRawSync(buffer, CONSOLE_DECOMPRESS_LIMIT),
                msg: '[Checkout-Proxy]Failed to inflateSync, falling back to inflateRawSync'
            };
        }
    } else if (encoding === 'br') {
        try {
            return { decomp: zlib.brotliDecompressSync(buffer, CONSOLE_DECOMPRESS_LIMIT) };
        } catch (e) {
            if (e.code === 'ERR_BUFFER_TOO_LARGE') throw e;
            return {
                decomp: zlib.brotliDecompressSync(buffer, {
                    ...CONSOLE_DECOMPRESS_LIMIT,
                    finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH
                }),
                msg: '[Checkout-Proxy]Brotli decompression error - attempted partial decompression with BROTLI_OPERATION_FLUSH'
            };
        }
    }
    return { decomp: null };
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

    const contentEncoding = headers[findHeaderWithIgnoreCase(headers, 'content-encoding')];
    const isCompressed = contentEncoding && !['identity', 'undefined', ''].includes(contentEncoding.toLowerCase());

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
        const streamTooBigPrefix = streamTooBig ? RAW_STREAM_TOO_BIG_PREFIX : '';
        const timeoutPrefix = timedOut ? COLLECT_TIMEOUT_PREFIX : '';
        try {
            const buffer = Buffer.concat(chunks);
            // Release chunk references early
            chunks.length = 0;
            let bodyStr;
            let decompressedResult;
            if (isCompressed && buffer.length > 0) {
                decompressedResult = decompressBuffer(buffer, contentEncoding.toLowerCase());
                if (!decompressedResult.decomp) {
                    store(`${timeoutPrefix}[Checkout-Proxy]Unsupported compression(${contentEncoding})...`);
                    return;
                }
            } else {
                decompressedResult = { decomp: buffer };
            }
            bodyStr = decodeBufferToString(decompressedResult, charset);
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
            store(timeoutPrefix + streamTooBigPrefix + bodyStr);
        } catch (e) {
            const reason =
                e.code === 'ERR_BUFFER_TOO_LARGE'
                    ? `Decoded body is over ${MAX_REWRITE_DECODED_BYTES / 1024 / 1024}mb, not shown`
                    : `Error(${e.message})`;
            store(`${timeoutPrefix}${streamTooBigPrefix}[Checkout-Proxy]${reason}...`);
        }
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

    if (streamTooBig) {
        setImmediate(() => storeResult(false));
        return;
    }

    stream.on('data', onData);

    // Fix: for HTTP/2 body-less GET requests (endStream:true), the stream may have
    // already ended by the time we attach listeners (race between endStream frame and
    // async work like ALPN/profile lookup). In that case readableEnded is already true
    // and the 'end' event will never fire again.
    // Also attach 'close' as a fallback because some Node.js HTTP/2 Duplex streams
    // emit 'close' without re-emitting 'end' (known quirk, see nodejs/node#40193).
    if (stream.readableEnded) {
        process.nextTick(() => storeResult(false));
    } else {
        stream.once('end', onEnd);
        stream.once('close', onClose);

        // Safety timeout: if storeResult is not called within 20 seconds,
        // force-process whatever data we have and release memory.
        bodyCollectTimer = setTimeout(() => {
            bodyCollectTimer = null;
            if (!stored) storeResult(true);
        }, BODY_COLLECT_TIMEOUT_MS);
    }

    stream.once('error', onError);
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

const storeFinalBody = (logId, type, text, shouldLog) => {
    const body = text.length > MAX_BODY_SIZE ? text.substring(0, MAX_BODY_SIZE) + BODY_TRUNCATION_SUFFIX : text;
    storeBodyData(logId, type, body, shouldLog);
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
    logId,
    shouldLog,
    logPrefix,
    onPipelineDone
}) => {
    const originalHeaders = clientReq.headers;
    options.headers = options.headers || {};
    if (prefetched.unread || prefetched.overflow) {
        const reason = chain.attempted ? prefetched.reason : null;
        storeForwardedBody(clientReq, originalHeaders, prefetched.chunks, logId, 'reqBody', shouldLog, reason);
        if (prefetched.overflow) restoreEncodingHeaders(options.headers, originalHeaders);
        const proxyReq = startProxyRequest();
        prefetched.chunks.forEach((chunk) => proxyReq.write(chunk));
        pipeline(clientReq, proxyReq, onPipelineDone);
        return;
    }
    const settled = await settlePrefetchedBody(prefetched, chain, options.headers, originalHeaders);
    if (settled.text === undefined) {
        if (settled.reason) logError(`${logPrefix} request body change ignored: ${settled.reason}`);
        restoreEncodingHeaders(options.headers, originalHeaders);
        storeForwardedBody(clientReq, originalHeaders, [prefetched.raw], logId, 'reqBody', shouldLog, settled.reason);
    } else {
        if (settled.changed) dropStaleRepresentationHeaders(options.headers);
        finalizeBodyHeaders(options.headers, settled.buffer.length, { allowNoLength: true });
        storeFinalBody(logId, 'reqBody', settled.text, shouldLog);
        updateConsoleLogEntry(logId, { reqHeaders: options.headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) return;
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
    const originalHeaders = proxyRes.headers;
    if (prefetched.unread || prefetched.overflow) {
        if (prefetched.unread && !chain.attempted) {
            setupResponseCollection(proxyRes, logId, shouldLog);
        } else {
            const reason = chain.attempted ? prefetched.reason : null;
            storeForwardedBody(proxyRes, originalHeaders, prefetched.chunks, logId, 'resBody', shouldLog, reason);
            storeTrailersOnEnd(proxyRes, logId, shouldLog);
        }
        if (prefetched.overflow) restoreEncodingHeaders(headers, originalHeaders);
        if (!writeRewrittenHead(clientRes, proxyRes, code, headers, logPrefix)) return;
        prefetched.chunks.forEach((chunk) => clientRes.write(chunk));
        pipeResponseAndMaybeAddTrailers(proxyRes, clientRes, logPrefix, logError);
        return;
    }
    const settled = responseBodyRewritable(method, proxyRes.statusCode, code)
        ? await settlePrefetchedBody(prefetched, chain, headers, originalHeaders)
        : { buffer: prefetched.raw, reason: null, untouchedHeaders: true };
    if (settled.text === undefined) {
        if (settled.reason) logError(`${logPrefix} response body change ignored: ${settled.reason}`);
        if (!settled.untouchedHeaders) restoreEncodingHeaders(headers, originalHeaders);
        storeForwardedBody(proxyRes, originalHeaders, [prefetched.raw], logId, 'resBody', shouldLog, settled.reason);
    } else {
        if (settled.changed) dropStaleRepresentationHeaders(headers);
        finalizeBodyHeaders(headers, settled.buffer.length);
        storeFinalBody(logId, 'resBody', settled.text, shouldLog);
        updateConsoleLogEntry(logId, { resHeaders: headers }, shouldLog);
    }
    if (clientRes.destroyed || clientRes.writableEnded) return;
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
    if (clientRes.destroyed) return;
    const { chunks, overflow } = collected;
    if (overflow) {
        storeForwardedBody(clientReq, clientReq.headers, chunks, logId, 'reqBody', shouldLog, overflowReason(overflow));
        restoreEncodingHeaders(options.headers, clientReq.headers);
        const proxyReq = startProxyRequest();
        chunks.forEach((chunk) => proxyReq.write(chunk));
        pipeline(clientReq, proxyReq, onPipelineDone);
        return;
    }
    const raw = Buffer.concat(chunks);
    chunks.length = 0;
    let body = raw;
    let finalText = null;
    try {
        const { buffer, text, changed } = await transformBody(raw, plan);
        options.headers = options.headers || {};
        if (changed) dropStaleRepresentationHeaders(options.headers);
        finalizeBodyHeaders(options.headers, buffer.length, { allowNoLength: true });
        body = buffer;
        finalText = text;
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
    if (clientRes.destroyed || clientRes.writableEnded) return;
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
    if (clientRes.destroyed || clientRes.writableEnded) return;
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

// Where an Upgrade (WebSocket) handshake goes. Only the rule's target, keepHostHeader and upstream proxy
// apply; hack functions, bypassCors and addAgentHeader do not.
const upgradeRoute = (profile, fixedRules, host, port, secure) => {
    const defaultPort = secure ? '443' : '80';
    const mapping = fixedRules[`${host}:${port || defaultPort}`] || getWildcardRule(fixedRules, host, port || defaultPort);
    const urlFactor = getUrlFactor(mapping?.target);
    const usingProxy = !mapping && !!profile && inHostUsingProxy(profile, host) && !inHostBypassProxy(profile, host);
    const protocol = (secure ? urlFactor?.protocol !== 'http' : urlFactor?.protocol === 'https') ? 'https' : 'http';
    const hostname = urlFactor?.host || host;
    const targetPort = urlFactor?.port || port || (protocol === 'https' ? '443' : '80');
    const isDefaultPort = targetPort === (protocol === 'https' ? '443' : '80');
    return {
        hasRule: !!mapping || usingProxy,
        protocol,
        hostname,
        port: targetPort,
        proxyUrl: mapping ? mapping.customizedProxy : usingProxy ? profile.proxy?.proxyUrl : undefined,
        host: mapping && !mapping.keepHostHeader && urlFactor ? `${hostname}${isDefaultPort ? '' : `:${targetPort}`}` : null
    };
};

const UPGRADE_FRAMES_NOT_RECORDED = '[Checkout-Proxy]Data after the protocol switch is relayed, not recorded.';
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
        // alpnProtocol stays null until the handshake has finished (then false or the protocol name).
        if (socket.encrypted && socket.alpnProtocol === null) socket.once('secureConnect', stop);
        else if (socket.connecting) socket.once('connect', stop);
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
    const agent = route.proxyUrl ? getProxyAgent(route.protocol, route.proxyUrl) : undefined;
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
            proxyUrl: agent ? route.proxyUrl : USE_NO_AGENT[0]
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
        // A socket after a protocol switch may stay idle for a long time.
        upSocket.setTimeout(0);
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
                // https:// so that an explicit :80 is kept (an http:// URL drops it as the default port).
                const url = new URL(`https://${formatUrl(cliReq.url)}`);
                const port = url.port || '443';
                const hostname = url.hostname;
                logInfo(`[HTTP Proxy][${hostname}:${port}] CONNECT request received.`);
                const httpsRule =
                    gethttpsFixedRule(profile)[`${hostname}:${port}`] ||
                    getWildcardRule(gethttpsFixedRule(profile), hostname, port);
                const httpRule =
                    gethttpFixedRule(profile)[`${hostname}:${port}`] ||
                    getWildcardRule(gethttpFixedRule(profile), hostname, port);
                const usingProxy = !!profile && inHostUsingProxy(profile, hostname) && !inHostBypassProxy(profile, hostname);
                const hasHttpsRule = !!httpsRule || usingProxy; // for https:// and wss://
                const hasHttpRule = !!httpRule || usingProxy; // for http:// and ws://

                // HTTP server sets allowHalfOpen=true on sockets by default.
                // For CONNECT tunnels, when the browser sends FIN it means the connection is done
                // (TLS close_notify was already handled inside the tunnel). Disable half-open so
                // the proxy sends FIN back immediately, preventing lingering FIN_WAIT_2 states.
                cliSoc.allowHalfOpen = false;

                const startTlsMitm = () => {
                    // MITM path: TLS-terminate directly on cliSoc and inject into httpsServer.
                    const logPrefix = `[HTTP Proxy][MITM][${hostname}:${port}]`;
                    let tlsSocket = null;
                    const cleanup = once((err) => {
                        safeDestroy(tlsSocket, err, logPrefix);
                        safeDestroy(cliSoc, err, logPrefix);
                    });
                    cliSoc.on('error', (err) => {
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`${logPrefix} client socket error:${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    cliSoc.on('close', () => cleanup());
                    const secureContext = getSecureContext(hostname, (_, ctx) => ctx);
                    tlsSocket = new tls.TLSSocket(cliSoc, {
                        isServer: true,
                        server: httpsServer,
                        secureContext
                    });
                    tlsSocket.on('error', (err) => {
                        if (!IGNORED_ERROR_CODE[err?.code]) {
                            logError(`${logPrefix} TLS error: ${JSON.stringify(err)}`);
                        }
                        cleanup(err);
                    });
                    tlsSocket.on('close', () => cleanup());
                    tlsSocket.on('secure', () => {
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
                        // Let the shared cleanup handle teardown; avoid extra destroy paths racing with pipeline().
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

                        // pipeline() already manages stream teardown on error; keep teardown idempotent via cleanup().
                        pipeline(cliSoc, svrSoc, (err) => {
                            if (err && !IGNORED_ERROR_CODE[err.code]) {
                                logError(
                                    `[HTTP Proxy][${hostname}:${port}] Error piping clientSocket to serverSocket:${JSON.stringify(err)}`
                                );
                            }
                            if (err) cleanup(err);
                        });
                        pipeline(svrSoc, cliSoc, (err) => {
                            if (err && !IGNORED_ERROR_CODE[err.code]) {
                                logError(
                                    `[HTTP Proxy][${hostname}:${port}] Error piping serverSocket to clientSocket:${JSON.stringify(err)}`
                                );
                            }
                            if (err) cleanup(err);
                        });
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
                const onEarlyError = (err) => safeDestroy(cliSoc, err, `[HTTP Proxy][${hostname}:${port}]`);
                cliSoc.on('error', onEarlyError);
                const handToHttpServer = () => {
                    cliSoc.tunnelAuthority = `${hostname}:${port}`;
                    httpServer.emit('connection', cliSoc);
                    cliSoc.resume();
                };
                const route = (first) => {
                    cliSoc.off('error', onEarlyError);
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
                    if (cliHead?.length) route(cliHead);
                    else cliSoc.once('data', route);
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
                const { host, port, pathname, search } = new URL(requestUrl);
                const path = pathname + search;
                let targetHost = host.split(':')[0];
                let targetPort = port;
                logInfo(`[HTTP Proxy][${targetHost}:${targetPort}] request received.`);
                let agentUrl;
                const httpFixedRule = gethttpFixedRule(profile);
                const originalHostPort = `${targetHost}:${targetPort || '80'}`;
                const mapping = httpFixedRule[originalHostPort] || getWildcardRule(httpFixedRule, targetHost, targetPort || '80');
                const urlFactor = getUrlFactor(mapping?.target);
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
                    } else if (inHostUsingProxy(profile, targetHost) && !inHostBypassProxy(profile, targetHost)) {
                        hasRule = true;
                        agentUrl = profile?.proxy?.proxyUrl;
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
                    const isDefaultPort = isTargetHttps ? targetPort === '443' : targetPort === '80';
                    changeableOptions.headers.host = `${targetHost}${isDefaultPort ? '' : `:${targetPort}`}`;
                }

                const recording = profile?.fromGlobal?.recording && hasRule;
                if (clientReq.method === 'OPTIONS' && mapping?.bypassCors) {
                    const hackedResponse = processBypassCorsAndUserHackForOption(
                        requestOrigin,
                        changeableOptions,
                        mapping?.hackResponse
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
                    clientRes.writeHead(hackedResponse.code, hackedResponse.headers);
                    clientRes.end();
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
                const requestPlan = prefetchedRequest
                    ? null
                    : planBodyRewrite({
                          originalHeaders: clientReq.headers,
                          finalHeaders: hackedOptions.headers,
                          hasBody: requestHasBody(clientReq.headers)
                      });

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

                const savedProxyUrl = options.agent ? options.proxyUrl : USE_NO_AGENT[0];
                hackedOptions.proxyUrl = savedProxyUrl;
                const consoleLogId = logRequestToConsole(hackedOptions, hackedOptions.protocol, recording, requestedAt);
                // Set up request body collection (a rewritten body is stored once it is final)
                if (!requestPlan && !prefetchedRequest) setupRequestBodyCollection(clientReq, consoleLogId, recording);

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
                            const err = prefetchedResponse.streamError;
                            storeBodyData(consoleLogId, 'resBody', `[Checkout-Proxy]Stream error(${err?.message})...`, recording);
                            failBodyRead(clientRes, err, 'upstream response', logPrefix);
                            return;
                        }
                        const responseChain = runHackChain(responseFns, originalResponse, (f, acc) => f(hackedOptions, acc), {
                            body: prefetchedResponse?.decoded?.text,
                            headers: proxyRes.headers,
                            onError: (err) => logError(`${logPrefix} hackResponse function failed:`, err)
                        });
                        const hackedResponse = responseChain.result;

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
                        const responsePlan = planBodyRewrite({
                            originalHeaders: proxyRes.headers,
                            finalHeaders: hackedResponse?.headers,
                            hasBody: responseBodyRewritable(hackedOptions.method, proxyRes.statusCode, hackedResponse?.code)
                        });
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
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => failRewrite(clientRes, null, e, logPrefix));
                } else if (requestPlan) {
                    sendRewrittenRequest({
                        clientReq,
                        clientRes,
                        plan: requestPlan,
                        options,
                        startProxyRequest,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => failRewrite(clientRes, null, e, logPrefix));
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
                const route = upgradeRoute(profile, gethttpFixedRule(profile), host, url.port, false);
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
                let targetHost, targetPort;
                // IPv6-safe host:port parsing — e.g. [::1]:443
                if (originalHost && originalHost.startsWith('[')) {
                    const bracketEnd = originalHost.indexOf(']');
                    targetHost = bracketEnd > 0 ? originalHost.slice(1, bracketEnd) : originalHost;
                    targetPort =
                        bracketEnd > 0 && originalHost[bracketEnd + 1] === ':' ? originalHost.slice(bracketEnd + 2) : undefined;
                } else {
                    targetHost = originalHost?.split(':')[0] || originalHost;
                    targetPort = originalHost?.split(':')[1];
                }
                let agentUrl;
                const httpsFixedRule = gethttpsFixedRule(profile);
                const originalHostPort = `${targetHost}:${targetPort || '443'}`;
                const mapping =
                    httpsFixedRule[originalHostPort] || getWildcardRule(httpsFixedRule, targetHost, targetPort || '443');
                const urlFactor = getUrlFactor(mapping?.target);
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
                    } else if (inHostUsingProxy(profile, targetHost) && !inHostBypassProxy(profile, targetHost)) {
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
                    const isDefaultPort = isTargetHttp ? targetPort === '80' : targetPort === '443';
                    changeableOptions.headers.host = `${targetHost}${isDefaultPort ? '' : `:${targetPort}`}`;
                }

                const recording = profile?.fromGlobal?.recording && hasRule;
                if (clientReq.method === 'OPTIONS' && mapping?.bypassCors) {
                    const hackedResponse = processBypassCorsAndUserHackForOption(
                        requestOrigin,
                        changeableOptions,
                        mapping?.hackResponse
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
                    clientRes.writeHead(hackedResponse.code, hackedResponse.headers);
                    clientRes.end();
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
                const requestPlan = prefetchedRequest
                    ? null
                    : planBodyRewrite({
                          originalHeaders: clientReq.headers,
                          finalHeaders: hackedOptions.headers,
                          hasBody: requestHasBody(clientReq.headers)
                      });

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

                const savedProxyUrl = options.agent ? options.proxyUrl : USE_NO_AGENT[0];
                hackedOptions.proxyUrl = savedProxyUrl;
                const consoleLogId = logRequestToConsole(hackedOptions, hackedOptions.protocol, recording, requestedAt);
                // Set up request body collection (a rewritten body is stored once it is final)
                if (!requestPlan && !prefetchedRequest) setupRequestBodyCollection(clientReq, consoleLogId, recording);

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
                            const err = prefetchedResponse.streamError;
                            storeBodyData(consoleLogId, 'resBody', `[Checkout-Proxy]Stream error(${err?.message})...`, recording);
                            failBodyRead(clientRes, err, 'upstream response', logPrefix);
                            return;
                        }
                        const responseChain = runHackChain(responseFns, originalResponse, (f, acc) => f(hackedOptions, acc), {
                            body: prefetchedResponse?.decoded?.text,
                            headers: proxyRes.headers,
                            onError: (err) => logError(`${logPrefix} hackResponse function failed:`, err)
                        });
                        const hackedResponse = responseChain.result;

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
                        const responsePlan = planBodyRewrite({
                            originalHeaders: proxyRes.headers,
                            finalHeaders: hackedResponse?.headers,
                            hasBody: responseBodyRewritable(hackedOptions.method, proxyRes.statusCode, hackedResponse?.code)
                        });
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
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => failRewrite(clientRes, null, e, logPrefix));
                } else if (requestPlan) {
                    sendRewrittenRequest({
                        clientReq,
                        clientRes,
                        plan: requestPlan,
                        options,
                        startProxyRequest,
                        logId: consoleLogId,
                        shouldLog: recording,
                        logPrefix,
                        onPipelineDone: onRequestPipelineDone
                    }).catch((e) => failRewrite(clientRes, null, e, logPrefix));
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
                const hostHeader = req.headers[findHeaderWithIgnoreCase(req.headers, 'host')] || '';
                // IPv6-safe host:port parsing — e.g. [::1]:443
                const bracketEnd = hostHeader.startsWith('[') ? hostHeader.indexOf(']') : -1;
                const host = bracketEnd > 0 ? hostHeader.slice(1, bracketEnd) : hostHeader.split(':')[0];
                const port = bracketEnd > 0 ? hostHeader.slice(bracketEnd + 2) : hostHeader.split(':')[1];
                const route = upgradeRoute(profile, gethttpsFixedRule(profile), host, port, true);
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
