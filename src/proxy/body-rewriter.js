/**
 * Body rewriting for hack functions.
 *
 * Only a hack function marked "with body" (options.useBody: true) receives and may change a
 * body. When a chain holds one, the whole body is read and decoded BEFORE the chain runs, and each
 * "with body" function finds it as a string in `requestOptions.body` / `response.body`. In a
 * `hackResponse` chain, each "with body" function also receives the decoded request body (read-only)
 * in `requestOptions.body`; mutations to `requestOptions.body` inside `hackResponse` are ignored.
 * After a "with body" function the mutable `body` field means
 *   - a string             -> the body is replaced by it
 *   - null                 -> the body is removed
 *   - undefined / deleted  -> unchanged by this function
 * Other functions in the chain do not receive `body` (on either `requestOptions` or `response`),
 * and any value they assign to it is discarded.
 * Without a "with body" function the chain runs as soon as the headers are known and the body is
 * streamed untouched.
 * The body is only offered when the ORIGINAL body is one the Console can display (same
 * Content-Type / charset rules as `collectBodyFromStream`) and decodes losslessly; otherwise
 * `body` stays undefined and the original bytes are forwarded. The result is re-encoded with the
 * FINAL headers' charset and Content-Encoding. A header-only change of Content-Encoding or
 * charset goes through the same encoding path so the bytes match what the headers announce.
 */
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createMultibyteDecoder, createMultibyteEncoder } from '@exodus/bytes/multi-byte.js';
import { findHeaderWithIgnoreCase, removeHeaderWithIgnoreCase, WITH_BODY_HACK } from '../util/sharedUtil.js';
import { isDisplayableContentType, isSupportedCharset, parseCharset, parseMetaCharset } from './body-decoder.js';

// Raw (still compressed) bytes buffered before giving up on a rewrite and streaming instead.
export const MAX_REWRITE_RAW_BYTES = 8 * 1024 * 1024;
// Raw bytes buffered across ALL rewrites in flight; past it new chunks fall back to streaming.
export const MAX_REWRITE_TOTAL_BYTES = 256 * 1024 * 1024;
// Independent global raw-byte cap for read-only request bodies tapped/retained for `hackResponse`
// (separate from the 256 MB `MAX_REWRITE_TOTAL_BYTES` rewrite pool -> 384 MB combined capacity).
// Keeping this budget isolated matters because read-only request bodies stay reserved across the
// entire upstream TTFB wait (seconds, vs milliseconds for stream reads): sharing the 256 MB pool
// would allow slow upstream POSTs to starve unrelated response rewrites and even self-starve
// `collectStream(proxyRes)` when the response arrives before `requestOptions.body` can be released.
export const MAX_READONLY_REQ_TOTAL_BYTES = 128 * 1024 * 1024;
// Decompression output cap, so a small compressed body cannot expand without bound.
export const MAX_REWRITE_DECODED_BYTES = 32 * 1024 * 1024;
// A body still arriving after this long (streamed HTML, long polling) is streamed instead.
export const MAX_REWRITE_WAIT_MS = 30_000;

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotliDecompress = promisify(zlib.brotliDecompress);
const gzip = promisify(zlib.gzip);
const deflate = promisify(zlib.deflate);
const brotliCompress = promisify(zlib.brotliCompress);
const zstdDecompress = typeof zlib.zstdDecompress === 'function' ? promisify(zlib.zstdDecompress) : null;
const zstdCompress = typeof zlib.zstdCompress === 'function' ? promisify(zlib.zstdCompress) : null;

const SUPPORTED_ENCODINGS = new Set(['identity', 'gzip', 'deflate', 'br', ...(zstdDecompress && zstdCompress ? ['zstd'] : [])]);
const SUPPORTED_CHARSETS = new Set(['utf8', 'eucjp', 'latin1']);
// 206 is excluded too: rewriting a byte range would contradict its Content-Range.
const NOT_REWRITABLE_STATUS = new Set([204, 206, 304]);
// Headers describing the ORIGINAL representation; they are wrong once the bytes change, and a
// kept validator would let the browser revalidate a rewritten copy into staying cached.
const STALE_AFTER_REWRITE = ['etag', 'last-modified', 'content-md5', 'digest', 'content-digest', 'repr-digest'];
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let bufferedBytesInFlight = 0;
let readonlyReqBytesInFlight = 0;

const headerValue = (headers, name) => {
    const value = headers?.[findHeaderWithIgnoreCase(headers, name)];
    return Array.isArray(value) ? value.join(', ') : value;
};

export const canonicalEncoding = (value) => {
    const v = String(value ?? '')
        .trim()
        .toLowerCase();
    if (!v || v === 'identity' || v === 'undefined') return 'identity';
    return v === 'x-gzip' ? 'gzip' : v;
};

export const canonicalCharset = (charset) => {
    if (!charset) return null;
    const n = String(charset).toLowerCase().replace(/[_-]/g, '');
    if (n === 'iso88591') return 'latin1';
    return n;
};

const isHtmlMime = (contentType) => {
    const mime = String(contentType || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    return mime === 'text/html' || mime === 'application/xhtml+xml';
};

export const isTextHtmlContentType = (headers) =>
    String(headerValue(headers, 'content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase() === 'text/html';

export const wantsBody = (fn, originalHeaders) => {
    const when = fn?.[WITH_BODY_HACK];
    return typeof when === 'function' ? !!when(originalHeaders) : when === true;
};

export const chainWantsBody = (fns, originalHeaders) => (fns || []).some((fn) => wantsBody(fn, originalHeaders));

const bodyValueError = (value) => {
    const kind = typeof value?.then === 'function' ? 'a Promise (async hack functions are not supported)' : typeof value;
    return `a body must be a string, null or undefined, got ${kind}`;
};

/**
 * Run a hack chain exactly like the former `reduce`. `body` is the decoded original body when the
 * chain may change it (undefined otherwise): it is put in the `body` field ONLY before each "with
 * body" function (other functions do not receive `body`, and any value they assign to it is
 * discarded). When `requestOptions` and `requestBody` are provided (used by `hackResponse`),
 * `requestOptions.body` is exposed read-only ONLY to "with body" functions; any mutation to it is
 * ignored and restored/cleaned up before subsequent functions and on exit. Neither `body` field
 * ever leaves the chain. Returns
 *   result     the chain's result, without `body`
 *   body       the final body (string or null) when it was offered, otherwise undefined
 *   error      why the body change must be ignored: a "with body" function set an invalid value or
 *              threw, or another function threw while the body was changed (a throwing function is
 *              skipped and `onError` receives what it threw)
 *   attempted  a "with body" function set a body although none was offered
 */
export const runHackChain = (fns, initial, invoke, { body, requestOptions, requestBody, headers, onError } = {}) => {
    const offered = body !== undefined;
    const hasReqOptions = Boolean(requestOptions && typeof requestOptions === 'object');
    const reqBodyOffered = hasReqOptions && requestBody !== undefined;
    let current = body;
    let error = null;
    let thrown = null;
    let attempted = false;
    let acc = initial;
    for (const fn of fns || []) {
        const canAccessBody = wantsBody(fn, headers);
        if (acc && typeof acc === 'object') {
            if (offered && canAccessBody) acc.body = current;
            else delete acc.body;
        }
        // Re-apply or delete `requestOptions.body` on every step: hides it from `useBody: false`
        // functions and restores the true read-only value if an earlier `hackResponse` function
        // mutated or deleted `requestOptions.body` (even if that function then threw).
        if (hasReqOptions) {
            if (reqBodyOffered && canAccessBody) requestOptions.body = requestBody;
            else delete requestOptions.body;
        }
        try {
            acc = invoke(fn, acc);
        } catch (err) {
            onError?.(err);
            const message = err?.message || String(err);
            if (canAccessBody) error = error || message;
            else thrown = thrown || message;
            continue;
        }
        if (!acc || typeof acc !== 'object') continue;
        const value = acc.body;
        delete acc.body;
        if (value === undefined || !canAccessBody) continue;
        if (!offered) attempted = true;
        else if (value === null || typeof value === 'string') current = value;
        else error = error || bodyValueError(value);
    }
    if (acc && typeof acc === 'object') delete acc.body;
    // `requestOptions.body` is intentionally never read back after `invoke` and is stripped on exit:
    // the request was already sent upstream, so mutations to it in `hackResponse` must not mark
    // `attempted` or `error` on the response body rewrite.
    if (hasReqOptions) delete requestOptions.body;
    // `error` causes the caller to discard the body rewrite, restore encoding/charset headers, and show a
    // "Body modification ignored" notice in the Console:
    // - A throw from a non-body function while the body is untouched (current === body) must not set `error`,
    //   otherwise the Console shows a misleading notice and other functions' valid Content-Encoding/charset
    //   changes get rolled back.
    // - If the body was modified (current !== body), conservatively promote `thrown` to `error` and abandon
    //   the rewrite in case the failing function was meant to pair header/option updates with the new body.
    if (thrown && current !== body) error = error || thrown;
    return { result: acc, body: offered ? current : undefined, error, attempted };
};

const codecOf = (headers, fallbackType) => {
    const type = headerValue(headers, 'content-type') ?? fallbackType;
    return {
        type,
        encoding: canonicalEncoding(headerValue(headers, 'content-encoding')),
        charset: canonicalCharset(parseCharset(type)),
        html: isHtmlMime(type)
    };
};

/** How the ORIGINAL body is decoded, or `{ reason }` when it cannot be offered to hack functions. */
export const decodeCodecOf = (headers) => {
    const codec = codecOf(headers);
    if (codec.type && !isDisplayableContentType(codec.type)) {
        return { reason: `the Content-Type (${codec.type}) is not text` };
    }
    if (codec.charset && !isSupportedCharset(codec.charset)) return { reason: `unsupported charset ${codec.charset}` };
    if (!SUPPORTED_ENCODINGS.has(codec.encoding)) return { reason: `unsupported Content-Encoding ${codec.encoding}` };
    return { codec };
};

/** How the body is encoded for the FINAL headers, or `{ reason }` when they cannot be honoured. */
export const encodeCodecOf = (finalHeaders, originalHeaders) => {
    const codec = codecOf(finalHeaders, headerValue(originalHeaders, 'content-type'));
    if (codec.charset && !SUPPORTED_CHARSETS.has(codec.charset)) {
        return { reason: `the final charset ${codec.charset} cannot be encoded` };
    }
    if (!SUPPORTED_ENCODINGS.has(codec.encoding)) {
        return { reason: `the final Content-Encoding ${codec.encoding} cannot be encoded` };
    }
    return { codec };
};

/**
 * Decide whether a body nobody may change must still be re-encoded because the hack functions
 * changed Content-Encoding or the charset. Returns `null` for the untouched pipe path: nothing to
 * change, no body, or an encoding/charset that cannot be decoded or re-encoded (that change is
 * ignored and the original headers are put back by the caller).
 */
export const planBodyRewrite = ({ originalHeaders, finalHeaders, hasBody = true }) => {
    if (!hasBody) return null;
    const original = codecOf(originalHeaders);
    const final = codecOf(finalHeaders, original.type);
    if (original.encoding === final.encoding && original.charset === final.charset) return null;
    const decode = decodeCodecOf(originalHeaders).codec;
    const encode = encodeCodecOf(finalHeaders, originalHeaders).codec;
    return decode && encode ? { decode, encode } : null;
};

const decompress = async (raw, encoding) => {
    if (raw.length === 0 || encoding === 'identity') return raw;
    const opts = { maxOutputLength: MAX_REWRITE_DECODED_BYTES };
    if (encoding === 'gzip') return gunzip(raw, opts);
    if (encoding === 'br') return brotliDecompress(raw, opts);
    if (encoding === 'zstd') return zstdDecompress(raw, opts);
    try {
        return await inflate(raw, opts);
    } catch {
        // Servers commonly send raw deflate (no zlib header) for "Content-Encoding: deflate".
        return inflateRaw(raw, opts);
    }
};

const compress = (buffer, encoding) => {
    if (encoding === 'gzip') return gzip(buffer);
    if (encoding === 'deflate') return deflate(buffer);
    if (encoding === 'zstd') return zstdCompress(buffer);
    if (encoding === 'br') {
        return brotliCompress(buffer, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.length
            }
        });
    }
    return Promise.resolve(buffer);
};

const metaCharsetOf = (text) => {
    const meta = parseMetaCharset(text);
    if (!meta) return null;
    const charset = canonicalCharset(meta);
    if (!SUPPORTED_CHARSETS.has(charset)) throw new Error(`unsupported charset "${meta}" in HTML meta tag`);
    return charset;
};

// Decoding and encoding must be lossless: a lenient decoder would turn bytes of another charset
// into U+FFFD and the rewrite would then ship that damage. Any loss throws, so the caller
// forwards the original bytes instead.
// The EUC-JP codecs follow the WHATWG Encoding Standard (what browsers do) and throw on any loss.
const eucJpDecode = createMultibyteDecoder('euc-jp');
const eucJpEncode = createMultibyteEncoder('euc-jp');
const decodeText = (buffer, charset) => {
    if (charset === 'latin1') return buffer.toString('latin1');
    try {
        return charset === 'eucjp' ? eucJpDecode(buffer) : strictUtf8.decode(buffer);
    } catch {
        throw new Error(`body is not valid ${charset === 'eucjp' ? 'EUC-JP' : 'UTF-8'}`);
    }
};

const encodeText = (text, charset) => {
    if (charset === 'utf8') return Buffer.from(text, 'utf8');
    const cannotEncode = new Error(`the new body has characters that ${charset} cannot encode`);
    if (charset === 'eucjp') {
        try {
            const bytes = eucJpEncode(text);
            return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        } catch {
            throw cannotEncode;
        }
    }
    const buffer = Buffer.from(text, 'latin1');
    if (buffer.toString('latin1') !== text) throw cannotEncode;
    return buffer;
};

/**
 * Decode `raw` per `codec` (from `decodeCodecOf`). Throws when it does not decompress or decode
 * losslessly. The result is what `encodeBody` needs to keep the original bytes when nothing changed.
 */
export const decodeBody = async (raw, codec) => {
    const decompressed = await decompress(raw, codec.encoding);
    const charset = codec.charset || (codec.html && metaCharsetOf(decompressed.subarray(0, 1024).toString('latin1'))) || 'utf8';
    return { raw, codec, charset, text: decodeText(decompressed, charset) };
};

/**
 * Encode `text` per `codec` (from `encodeCodecOf`). Throws when the text cannot be encoded.
 * `changed` is false when the original bytes of `decoded` are returned as they were.
 */
export const encodeBody = async (text, decoded, codec) => {
    const charset = codec.charset || (codec.html && metaCharsetOf(text)) || 'utf8';
    if (text === decoded.text && charset === decoded.charset && codec.encoding === decoded.codec.encoding) {
        return { buffer: decoded.raw, changed: false };
    }
    return { buffer: await compress(encodeText(text, charset), codec.encoding), changed: true };
};

/**
 * Decode `raw` per `plan.decode` and re-encode it per `plan.encode` (see `planBodyRewrite`).
 * Throws when decoding or encoding fails — the caller then forwards the original bytes untouched.
 */
export const transformBody = async (raw, plan) => {
    const decoded = await decodeBody(raw, plan.decode);
    const { buffer, changed } = await encodeBody(decoded.text, decoded, plan.encode);
    return { buffer, text: decoded.text, changed };
};

export const dropStaleRepresentationHeaders = (headers) => {
    STALE_AFTER_REWRITE.forEach((name) => removeHeaderWithIgnoreCase(headers, name));
    return headers;
};

/**
 * When a rewrite is abandoned the ORIGINAL bytes are forwarded, so Content-Encoding and the
 * charset must announce what those bytes really are, even if a hack changed them.
 */
export const restoreEncodingHeaders = (headers, originalHeaders) => {
    if (!headers) return headers;
    const originalEncoding = headerValue(originalHeaders, 'content-encoding');
    if (canonicalEncoding(headerValue(headers, 'content-encoding')) !== canonicalEncoding(originalEncoding)) {
        removeHeaderWithIgnoreCase(headers, 'content-encoding');
        if (originalEncoding !== undefined) headers['content-encoding'] = originalEncoding;
    }
    const originalType = headerValue(originalHeaders, 'content-type');
    const finalCharset = canonicalCharset(parseCharset(headerValue(headers, 'content-type')));
    if (finalCharset !== canonicalCharset(parseCharset(originalType))) {
        removeHeaderWithIgnoreCase(headers, 'content-type');
        if (originalType !== undefined) headers['content-type'] = originalType;
    }
    return headers;
};

/**
 * Point the framing headers at a body of `byteLength` bytes: chunked bodies stay chunked
 * (Content-Length is dropped), everything else gets an exact Content-Length. A body-less
 * request (`allowNoLength` and an empty body) keeps carrying no length at all.
 */
export const finalizeBodyHeaders = (headers, byteLength, { allowNoLength = false } = {}) => {
    const transferEncoding = headerValue(headers, 'transfer-encoding');
    const hadLength = findHeaderWithIgnoreCase(headers, 'content-length') !== undefined;
    removeHeaderWithIgnoreCase(headers, 'content-length');
    if (transferEncoding && /chunked/i.test(transferEncoding)) return headers;
    if (allowNoLength && byteLength === 0 && !hadLength && !transferEncoding) return headers;
    headers['content-length'] = String(byteLength);
    return headers;
};

export const responseBodyRewritable = (method, ...statusCodes) =>
    String(method || '').toUpperCase() !== 'HEAD' &&
    statusCodes.every((code) => !NOT_REWRITABLE_STATUS.has(Number(code)) && !(Number(code) >= 100 && Number(code) < 200));

export const requestHasBody = (headers) =>
    !!headerValue(headers, 'transfer-encoding') || Number(headerValue(headers, 'content-length')) > 0;

/**
 * Buffer a readable stream. Resolves `{ chunks, overflow: false }` at its end, or
 * `{ chunks, overflow: <reason> }` once it is over `maxBytes` ('size'), the shared in-flight
 * budget is exhausted ('budget') or it is still arriving after `maxWaitMs` ('timeout'). On
 * overflow the stream is left paused with no listeners of ours, so the caller can forward the
 * chunks read so far and pipe the rest. Rejects when the stream errors or closes before ending.
 */
export const collectStream = (stream, { maxBytes = MAX_REWRITE_RAW_BYTES, maxWaitMs = MAX_REWRITE_WAIT_MS } = {}) =>
    new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let timer = null;
        let settled = false;
        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            stream.removeListener('data', onData);
            stream.removeListener('end', onEnd);
            stream.removeListener('error', onError);
            stream.removeListener('close', onClose);
            clearTimeout(timer);
            bufferedBytesInFlight -= size;
            fn(value);
        };
        const overflow = (reason) => {
            stream.pause();
            settle(resolve, { chunks, overflow: reason });
        };
        const onData = (chunk) => {
            chunks.push(chunk);
            size += chunk.length;
            bufferedBytesInFlight += chunk.length;
            if (size > maxBytes) overflow('size');
            else if (bufferedBytesInFlight > MAX_REWRITE_TOTAL_BYTES) overflow('budget');
        };
        const onEnd = () => settle(resolve, { chunks, overflow: false });
        const onError = (err) => settle(reject, err);
        const onClose = () => settle(reject, new Error('stream closed before the body was complete'));
        if (stream.readableEnded) {
            resolve({ chunks, overflow: false });
            return;
        }
        stream.on('data', onData);
        stream.once('end', onEnd);
        stream.once('error', onError);
        stream.once('close', onClose);
        timer = setTimeout(() => overflow('timeout'), maxWaitMs);
    });

export const getBufferedBytesInFlight = () => bufferedBytesInFlight;

export const getReadonlyReqBytesInFlight = () => readonlyReqBytesInFlight;

/**
 * Reserve `byteLength` against the independent read-only request-body budget
 * (`MAX_READONLY_REQ_TOTAL_BYTES`) so retained request bodies stay bounded across slow upstream
 * TTFB waits without competing with `MAX_REWRITE_TOTAL_BYTES`.
 */
export const reserveReadonlyReqBytes = (byteLength, maxTotalBytes = MAX_READONLY_REQ_TOTAL_BYTES) => {
    if (!byteLength || byteLength <= 0) {
        return { ok: true, release: () => {} };
    }
    if (readonlyReqBytesInFlight + byteLength > maxTotalBytes) {
        return { ok: false, release: () => {} };
    }
    readonlyReqBytesInFlight += byteLength;
    let released = false;
    return {
        ok: true,
        release: () => {
            if (released) return;
            released = true;
            readonlyReqBytesInFlight -= byteLength;
        }
    };
};

/**
 * Passively tap a readable stream for read-only request-body reference in `hackResponse` without
 * ever calling `stream.pause()` (the stream continues piping upstream at full speed).
 *
 * Unlike `collectStream`, reserved bytes remain accounted in `readonlyReqBytesInFlight` even after
 * `'end'` (across upstream TTFB) until the caller invokes `release()`. On overflow (`size`,
 * `budget`, `timeout`), stream `'error'`, or premature `'close'`, listeners are detached and
 * reserved bytes are freed immediately.
 */
export const tapReadonlyStream = (
    stream,
    {
        maxBytes = MAX_REWRITE_RAW_BYTES,
        maxTotalBytes = MAX_READONLY_REQ_TOTAL_BYTES,
        maxWaitMs = MAX_REWRITE_WAIT_MS,
        onEnd: onStreamEnd,
        onAbort,
        onError: onStreamError
    } = {}
) => {
    const chunks = [];
    let size = 0;
    let reserved = 0;
    let settled = false;
    let heldRaw = null;
    let timer = null;
    let resolveDone;
    const done = new Promise((resolve) => {
        resolveDone = resolve;
    });

    const releaseReserved = () => {
        if (reserved > 0) {
            readonlyReqBytesInFlight -= reserved;
            reserved = 0;
        }
    };

    const detach = () => {
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onError);
        stream.removeListener('close', onClose);
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const abort = (reason, extraChunk = null) => {
        if (settled) return;
        settled = true;
        // Never call `stream.pause()` here: unlike `collectStream`, `stream` (`clientReq`) is
        // concurrently piped upstream via `pipeline(clientReq, proxyReq)`, so pausing on overflow
        // would stall the live request.
        detach();
        onAbort?.({ chunks, size, extraChunk, reason });
        chunks.length = 0;
        heldRaw = null;
        releaseReserved();
        resolveDone({ overflow: reason });
    };

    const onData = (chunk) => {
        if (settled) return;
        const nextSize = size + chunk.length;
        if (nextSize > maxBytes) {
            abort('size', chunk);
            return;
        }
        if (readonlyReqBytesInFlight + chunk.length > maxTotalBytes) {
            abort('budget', chunk);
            return;
        }
        chunks.push(chunk);
        size = nextSize;
        reserved += chunk.length;
        readonlyReqBytesInFlight += chunk.length;
    };

    const onEnd = () => {
        if (settled) return;
        settled = true;
        detach();
        heldRaw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        chunks.length = 0;
        onStreamEnd?.(heldRaw);
        // Intentionally do NOT decrement `reserved` here: bytes stay accounted in
        // `readonlyReqBytesInFlight` across slow upstream TTFB until `release()` runs.
        // Also omit `heldRaw` from the resolved Promise payload so nulling `heldRaw` in
        // `release()` makes the Buffer immediately eligible for GC.
        resolveDone({ overflow: null });
    };

    const onError = (err) => {
        if (settled) return;
        settled = true;
        detach();
        onStreamError?.(err);
        chunks.length = 0;
        heldRaw = null;
        releaseReserved();
        resolveDone({ overflow: 'error', error: err });
    };

    const onClose = () => abort('aborted', null);

    if (stream.readableEnded) {
        settled = true;
        heldRaw = Buffer.alloc(0);
        onStreamEnd?.(heldRaw);
        resolveDone({ overflow: null });
    } else {
        stream.on('data', onData);
        stream.once('end', onEnd);
        stream.once('error', onError);
        stream.once('close', onClose);
        timer = setTimeout(() => abort('timeout', null), maxWaitMs);
        timer.unref?.();
    }

    const release = () => {
        if (!settled) {
            abort('released', null);
        }
        heldRaw = null;
        chunks.length = 0;
        releaseReserved();
    };

    const waitResult = ({ cancelIfUnread = false } = {}) => {
        // Early-rejection guard (e.g. `Expect: 100-continue` answered with 401/413 instead of 100):
        // the client withheld the request body waiting for 100 Continue, so stop waiting immediately
        // instead of hanging up to `maxWaitMs` before forwarding the final response.
        if (cancelIfUnread && !settled && size === 0) {
            release();
            return Promise.resolve({ raw: null, overflow: 'unread' });
        }
        return done.then((result) => ({ raw: heldRaw, overflow: result.overflow }));
    };

    const getSnapshot = () => ({ chunks, size });

    return { waitResult, release, getSnapshot };
};
