const zlib = require('node:zlib');
const { createMultibyteDecoder, createMultibyteEncoder } = require('@exodus/bytes/multi-byte.js');
const { PassThrough } = require('node:stream');
const { markWithBodyHack } = require('../../util/sharedUtil.js');
const {
    canonicalEncoding,
    chainWantsBody,
    collectStream,
    decodeBody,
    decodeCodecOf,
    encodeBody,
    encodeCodecOf,
    finalizeBodyHeaders,
    planBodyRewrite,
    requestHasBody,
    responseBodyRewritable,
    restoreEncodingHeaders,
    dropStaleRepresentationHeaders,
    getBufferedBytesInFlight,
    getReadonlyReqBytesInFlight,
    MAX_READONLY_REQ_TOTAL_BYTES,
    MAX_REWRITE_TOTAL_BYTES,
    reserveReadonlyReqBytes,
    runHackChain,
    tapReadonlyStream,
    transformBody
} = require('../body-rewriter.js');

const toEucJp = (text) => Buffer.from(createMultibyteEncoder('euc-jp')(text));
const fromEucJp = createMultibyteDecoder('euc-jp');
const html = (headers = {}) => ({ 'content-type': 'text/html; charset=utf-8', ...headers });
const run = (fns, body, headers = html()) => runHackChain(fns, { headers: {} }, (f, acc) => f(acc), { body, headers });

describe('runHackChain', () => {
    test('only "with body" functions receive the body; other functions do not see it and their body writes are ignored', () => {
        const seen = [];
        const hasBody = [];
        const fns = [
            (acc) => {
                seen.push(acc.body);
                hasBody.push('body' in acc);
                acc.body = 'ignored';
                return acc;
            },
            markWithBodyHack((acc) => {
                seen.push(acc.body);
                hasBody.push('body' in acc);
                acc.body += '1';
                return acc;
            }),
            (acc) => {
                seen.push(acc.body);
                hasBody.push('body' in acc);
                return { ...acc, body: Promise.resolve('also ignored') };
            },
            markWithBodyHack((acc) => {
                seen.push(acc.body);
                hasBody.push('body' in acc);
                return { ...acc, body: acc.body + '2' };
            })
        ];
        const { result, body, error } = run(fns, 'a');
        expect(seen).toEqual([undefined, 'a', undefined, 'a1']);
        expect(hasBody).toEqual([false, true, false, true]);
        expect(body).toBe('a12');
        expect(error).toBeNull();
        expect('body' in result).toBe(false);
    });

    test('null empties, undefined or a deleted field keeps the body', () => {
        const set = (value) =>
            markWithBodyHack((acc) => {
                if (value === 'delete') delete acc.body;
                else acc.body = value;
                return acc;
            });
        expect(run([set(null)], 'a').body).toBeNull();
        expect(run([set(null), set(undefined)], 'a').body).toBeNull();
        expect(run([set('x'), set('delete')], 'a').body).toBe('x');
    });

    test('an invalid body is an error and later valid changes do not clear it', () => {
        const fns = [
            markWithBodyHack((acc) => ({ ...acc, body: Promise.resolve('x') })),
            markWithBodyHack((acc) => ({ ...acc, body: 'y' }))
        ];
        const { body, error } = run(fns, 'a');
        expect(error).toMatch(/got a Promise/);
        expect(body).toBe('y');
        expect(run([markWithBodyHack((acc) => ({ ...acc, body: 42 }))], 'a').error).toMatch(/got number/);
    });

    test('a throw gives up the body change: always from a "with body" function, from another only after a change', () => {
        const thrower = () => {
            throw new Error();
        };
        const append = markWithBodyHack((acc) => ({ ...acc, body: acc.body + '!' }));
        expect(run([append, thrower], 'a').error).toBe('Error');
        expect(run([thrower, append], 'a').error).toBe('Error');
        expect(run([append, markWithBodyHack(thrower)], 'a').error).toBe('Error');
        expect(run([markWithBodyHack(thrower)], 'a').error).toBe('Error');
        const headerOnly = run([thrower, (acc) => ({ ...acc, headers: { x: '1' } })], 'a');
        expect(headerOnly.error).toBeNull();
        expect(headerOnly.result.headers).toEqual({ x: '1' });
    });

    test('without an offered body no function sees one and a "with body" change is only reported', () => {
        const seen = [];
        const fns = [
            markWithBodyHack((acc) => {
                seen.push('body' in acc);
                return { ...acc, body: 'x' };
            }),
            (acc) => ({ ...acc, body: 'y' })
        ];
        const { result, body, attempted } = run(fns, undefined);
        expect(seen).toEqual([false]);
        expect(body).toBeUndefined();
        expect(attempted).toBe(true);
        expect('body' in result).toBe(false);
        expect(run([(acc) => ({ ...acc, body: 'y' })], undefined).attempted).toBe(false);
    });

    test('a "with body" predicate is evaluated on the original headers', () => {
        const seen = [];
        const htmlOnly = markWithBodyHack(
            (acc) => {
                seen.push('body' in acc ? acc.body : '<absent>');
                return { ...acc, body: 'x' };
            },
            (h) => h['content-type'] === 'text/html'
        );
        expect(run([htmlOnly], 'a', { 'content-type': 'text/html' }).body).toBe('x');
        expect(run([htmlOnly], 'a', { 'content-type': 'text/css' }).body).toBe('a');
        expect(seen).toEqual(['a', '<absent>']);
        expect(chainWantsBody([htmlOnly], { 'content-type': 'text/css' })).toBe(false);
        expect(chainWantsBody([(acc) => acc, htmlOnly], { 'content-type': 'text/html' })).toBe(true);
        expect(chainWantsBody(undefined, {})).toBe(false);
    });

    test('keeps the old reduce semantics when a hack returns nothing', () => {
        const { result, body } = run([() => undefined], 'a');
        expect(result).toBeUndefined();
        expect(body).toBe('a');
    });

    test('exposes read-only requestOptions.body only to "with body" functions and isolates/ignores mutations', () => {
        const reqOptions = { method: 'POST', path: '/graphql', headers: {} };
        const seenReq = [];
        const hasReqBody = [];
        const fns = [
            (req, res) => {
                seenReq.push(req.body);
                hasReqBody.push('body' in req);
                req.body = 'spoofed-by-non-body';
                return res;
            },
            markWithBodyHack((req, res) => {
                seenReq.push(req.body);
                hasReqBody.push('body' in req);
                req.body = 12345; // invalid type on read-only requestOptions.body must NOT error
                res.body = `${res.body}:${req.body}`;
                return res;
            }),
            (req, res) => {
                seenReq.push(req.body);
                hasReqBody.push('body' in req);
                return res;
            },
            markWithBodyHack((req, res) => {
                seenReq.push(req.body);
                hasReqBody.push('body' in req);
                delete req.body;
                return { ...res, body: `${res.body}|${req.body}` };
            })
        ];
        const out = runHackChain(fns, { code: 200, headers: {} }, (f, acc) => f(reqOptions, acc), {
            body: 'resp',
            requestOptions: reqOptions,
            requestBody: '{"op":"GetCart"}',
            headers: html()
        });
        expect(seenReq).toEqual([undefined, '{"op":"GetCart"}', undefined, '{"op":"GetCart"}']);
        expect(hasReqBody).toEqual([false, true, false, true]);
        expect(out.error).toBeNull();
        expect(out.attempted).toBe(false);
        expect(out.body).toBe('resp:12345|undefined');
        expect('body' in reqOptions).toBe(false);
    });

    test('offers requestOptions.body even when response body is undefined, and vice versa', () => {
        const reqOptions = { method: 'POST', headers: {} };
        const seen = [];
        const out1 = runHackChain(
            [
                markWithBodyHack((req, res) => {
                    seen.push({ reqHas: 'body' in req, reqBody: req.body, resHas: 'body' in res, resBody: res.body });
                    res.headers['x-req'] = req.body;
                    return res;
                })
            ],
            { code: 204, headers: {} },
            (f, acc) => f(reqOptions, acc),
            { body: undefined, requestOptions: reqOptions, requestBody: '{"a":1}', headers: {} }
        );
        expect(seen[0]).toEqual({ reqHas: true, reqBody: '{"a":1}', resHas: false, resBody: undefined });
        expect(out1.result.headers['x-req']).toBe('{"a":1}');
        expect(out1.attempted).toBe(false);
        expect('body' in reqOptions).toBe(false);

        const out2 = runHackChain(
            [
                markWithBodyHack((req, res) => {
                    seen.push({ reqHas: 'body' in req, reqBody: req.body, resHas: 'body' in res, resBody: res.body });
                    res.body = res.body + '!';
                    return res;
                })
            ],
            { code: 200, headers: {} },
            (f, acc) => f(reqOptions, acc),
            { body: 'ok', requestOptions: reqOptions, requestBody: undefined, headers: html() }
        );
        expect(seen[1]).toEqual({ reqHas: false, reqBody: undefined, resHas: true, resBody: 'ok' });
        expect(out2.body).toBe('ok!');
    });
});

describe('codecs', () => {
    test('decodeCodecOf refuses bodies the Console could not display or decode', () => {
        expect(decodeCodecOf({ 'content-type': 'image/png' }).reason).toMatch(/not text/);
        expect(decodeCodecOf({ 'content-type': 'text/html; charset=shift_jis' }).reason).toMatch(/charset/);
        expect(decodeCodecOf(html({ 'content-encoding': 'gzip, br' })).reason).toMatch(/Content-Encoding/);
        expect(decodeCodecOf({}).codec).toMatchObject({ encoding: 'identity', charset: null });
        expect(decodeCodecOf(html({ 'content-encoding': 'x-gzip' })).codec).toMatchObject({
            encoding: 'gzip',
            charset: 'utf8',
            html: true
        });
    });

    test('encodeCodecOf refuses final headers it cannot encode and falls back to the original type', () => {
        expect(encodeCodecOf({ 'content-type': 'text/plain; charset=shift_jis' }).reason).toMatch(/charset/);
        expect(encodeCodecOf(html({ 'content-encoding': 'compress' })).reason).toMatch(/Content-Encoding/);
        expect(encodeCodecOf({}, html()).codec).toMatchObject({ charset: 'utf8', html: true });
    });
});

describe('planBodyRewrite (header-only re-encoding)', () => {
    test('pipes when the encoding and charset are unchanged', () => {
        expect(planBodyRewrite({ originalHeaders: html(), finalHeaders: html({ 'x-a': '1' }) })).toBeNull();
    });

    test('plans when encoding or charset changed', () => {
        expect(planBodyRewrite({ originalHeaders: html(), finalHeaders: html({ 'Content-Encoding': 'gzip' }) })).toMatchObject({
            decode: { encoding: 'identity' },
            encode: { encoding: 'gzip' }
        });
        expect(
            planBodyRewrite({
                originalHeaders: html(),
                finalHeaders: { 'content-type': 'text/html; charset=EUC-JP' }
            })
        ).toMatchObject({ decode: { charset: 'utf8' }, encode: { charset: 'eucjp' } });
    });

    test('x-gzip equals gzip and identity equals no header', () => {
        expect(canonicalEncoding('x-gzip')).toBe('gzip');
        expect(
            planBodyRewrite({
                originalHeaders: html({ 'content-encoding': 'identity' }),
                finalHeaders: html()
            })
        ).toBeNull();
    });

    test('no plan for bodies that cannot be decoded or re-encoded, nor without a body', () => {
        const gz = { 'content-encoding': 'gzip' };
        expect(
            planBodyRewrite({
                originalHeaders: { 'content-type': 'image/png' },
                finalHeaders: { 'content-type': 'image/png', ...gz }
            })
        ).toBeNull();
        expect(
            planBodyRewrite({
                originalHeaders: html(),
                finalHeaders: { 'content-type': 'text/html; charset=shift_jis' }
            })
        ).toBeNull();
        expect(planBodyRewrite({ originalHeaders: html(), finalHeaders: html(gz), hasBody: false })).toBeNull();
    });
});

describe('body presence', () => {
    test('responseBodyRewritable', () => {
        expect(responseBodyRewritable('GET', 200, 200)).toBe(true);
        expect(responseBodyRewritable('HEAD', 200)).toBe(false);
        expect(responseBodyRewritable('GET', 200, 304)).toBe(false);
        expect(responseBodyRewritable('GET', 204)).toBe(false);
        expect(responseBodyRewritable('GET', 101)).toBe(false);
        expect(responseBodyRewritable('GET', 206)).toBe(false);
    });

    test('requestHasBody', () => {
        expect(requestHasBody({ 'content-length': '3' })).toBe(true);
        expect(requestHasBody({ 'transfer-encoding': 'chunked' })).toBe(true);
        expect(requestHasBody({ 'content-length': '0' })).toBe(false);
        expect(requestHasBody({})).toBe(false);
    });
});

describe('finalizeBodyHeaders', () => {
    test('replaces Content-Length case-insensitively', () => {
        const headers = { 'Content-Length': '99' };
        finalizeBodyHeaders(headers, 5);
        expect(headers).toEqual({ 'content-length': '5' });
    });

    test('keeps chunked bodies chunked', () => {
        const headers = { 'transfer-encoding': 'chunked', 'content-length': '1' };
        finalizeBodyHeaders(headers, 5);
        expect(headers).toEqual({ 'transfer-encoding': 'chunked' });
    });

    test('a body-less request stays body-less when the result is empty', () => {
        const headers = {};
        finalizeBodyHeaders(headers, 0, { allowNoLength: true });
        expect(headers).toEqual({});
        finalizeBodyHeaders(headers, 4, { allowNoLength: true });
        expect(headers).toEqual({ 'content-length': '4' });
    });
});

const rewrite = async (raw, originalHeaders, finalHeaders, edit = (t) => t) => {
    const decoded = await decodeBody(raw, decodeCodecOf(originalHeaders).codec);
    return encodeBody(edit(decoded.text), decoded, encodeCodecOf(finalHeaders, originalHeaders).codec);
};

describe('decodeBody / encodeBody', () => {
    test('gzip in, brotli out, edited text', async () => {
        const { buffer, changed } = await rewrite(
            zlib.gzipSync('<p>Hello</p>'),
            html({ 'content-encoding': 'gzip' }),
            html({ 'content-encoding': 'br' }),
            (t) => t.replace('Hello', 'Bye')
        );
        expect(changed).toBe(true);
        expect(zlib.brotliDecompressSync(buffer).toString()).toBe('<p>Bye</p>');
    });

    test('raw deflate (no zlib header) is accepted', async () => {
        const deflate = html({ 'content-encoding': 'deflate' });
        const { buffer } = await rewrite(zlib.deflateRawSync('abc'), deflate, deflate, (t) => t + '!');
        expect(zlib.inflateSync(buffer).toString()).toBe('abc!');
    });

    test('decodes and re-encodes EUC-JP declared only by an HTML meta tag', async () => {
        const page = '<html><head><meta charset="EUC-JP"></head><body>日本語</body></html>';
        const type = { 'content-type': 'text/html' };
        const { buffer } = await rewrite(toEucJp(page), type, type, (t) => t.replace('日本語', '日本語テスト'));
        expect(fromEucJp(buffer)).toContain('<body>日本語テスト</body>');
    });

    test('an unsupported meta charset is a decode failure', async () => {
        await expect(
            decodeBody(Buffer.from('<meta charset="shift_jis">x'), decodeCodecOf({ 'content-type': 'text/html' }).codec)
        ).rejects.toThrow(/shift_jis/);
    });

    test('a body that is not what its Content-Encoding claims fails', async () => {
        await expect(
            decodeBody(Buffer.from('not gzip'), decodeCodecOf(html({ 'content-encoding': 'gzip' })).codec)
        ).rejects.toThrow();
    });

    test('decompression output is capped', async () => {
        const bomb = zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024));
        await expect(decodeBody(bomb, decodeCodecOf(html({ 'content-encoding': 'gzip' })).codec)).rejects.toThrow();
    });

    test('transformBody re-encodes for changed headers only', async () => {
        const plan = planBodyRewrite({
            originalHeaders: html({ 'content-encoding': 'gzip' }),
            finalHeaders: html({ 'content-encoding': 'br' })
        });
        const { buffer, text, changed } = await transformBody(zlib.gzipSync('same'), plan);
        expect(changed).toBe(true);
        expect(text).toBe('same');
        expect(zlib.brotliDecompressSync(buffer).toString()).toBe('same');
    });
});

describe('collectStream', () => {
    test('resolves all chunks at end', async () => {
        const stream = new PassThrough();
        const done = collectStream(stream, { maxBytes: 100 });
        stream.write('ab');
        stream.end('cd');
        const { chunks, overflow } = await done;
        expect(overflow).toBe(false);
        expect(Buffer.concat(chunks).toString()).toBe('abcd');
        expect(stream.listenerCount('data')).toBe(0);
    });

    test('stops at the cap, leaves the stream paused and the rest unread', async () => {
        const stream = new PassThrough();
        const done = collectStream(stream, { maxBytes: 3 });
        stream.write('abcd');
        stream.write('efgh');
        const { chunks, overflow } = await done;
        expect(overflow).toBe('size');
        expect(Buffer.concat(chunks).toString()).toBe('abcd');
        expect(stream.isPaused()).toBe(true);
        expect(stream.listenerCount('data')).toBe(0);
        stream.end();
        const rest = [];
        stream.on('data', (c) => rest.push(c));
        const ended = new Promise((r) => stream.once('end', r));
        stream.resume();
        await ended;
        expect(Buffer.concat(rest).toString()).toBe('efgh');
    });

    test('rejects when the stream errors', async () => {
        const stream = new PassThrough();
        const done = collectStream(stream, { maxBytes: 100 });
        stream.destroy(new Error('gone'));
        await expect(done).rejects.toThrow('gone');
    });
});

describe('lossless decoding/encoding (review fixes)', () => {
    test('bytes that are not valid UTF-8 fail instead of being replaced by U+FFFD', async () => {
        // EUC-JP page whose <meta charset> sits beyond the first 1024 bytes: decoded as UTF-8 it is invalid.
        const page = `<html><head>${' '.repeat(1100)}<meta charset="EUC-JP"></head><body>日本語</body></html>`;
        await expect(decodeBody(toEucJp(page), decodeCodecOf({ 'content-type': 'text/html' }).codec)).rejects.toThrow(
            /not valid UTF-8/
        );
    });

    test('an EUC-JP rewrite keeps the byte forms browsers use (A1C1 "～", ADE2 "№", F9A1 "纊")', async () => {
        const euc = { 'content-type': 'text/html; charset=EUC-JP' };
        const raw = Buffer.concat([toEucJp('<p>初日'), Buffer.from([0xa1, 0xc1, 0xad, 0xe2, 0xf9, 0xa1]), toEucJp('末日</p>')]);
        const { buffer } = await rewrite(raw, euc, euc, (t) => t + '!');
        expect(fromEucJp(buffer)).toBe('<p>初日～№纊末日</p>!');
        expect(buffer.equals(Buffer.concat([raw, Buffer.from('!')]))).toBe(true);
    });

    test('characters EUC-JP cannot encode fail the rewrite', async () => {
        const euc = { 'content-type': 'text/html; charset=EUC-JP' };
        await expect(rewrite(toEucJp('<p>a</p>'), euc, euc, (t) => t + '\ud55c')).rejects.toThrow(/cannot encode/);
    });

    test('invalid EUC-JP bytes fail instead of being replaced by U+FFFD', async () => {
        const euc = { 'content-type': 'text/html; charset=EUC-JP' };
        for (const bytes of [[0xa1, 0x41], [0x80], [0x8f, 0xa1, 0xa1]]) {
            await expect(decodeBody(Buffer.from(bytes), decodeCodecOf(euc).codec)).rejects.toThrow(/not valid EUC-JP/);
        }
    });

    test('a UTF-8 BOM survives a rewrite', async () => {
        const { buffer } = await rewrite(Buffer.from('\ufeffhi', 'utf8'), html(), html(), (t) => t + '!');
        expect(buffer.equals(Buffer.from('\ufeffhi!', 'utf8'))).toBe(true);
    });

    test('characters the target charset cannot encode fail the rewrite', async () => {
        const latin1 = { 'content-type': 'text/plain; charset=iso-8859-1' };
        await expect(rewrite(Buffer.from('abc', 'latin1'), latin1, latin1, (t) => t + '日本')).rejects.toThrow(/cannot encode/);
    });

    test('an unchanged body keeps its original bytes', async () => {
        const raw = zlib.gzipSync('<p>same</p>');
        const gz = html({ 'content-encoding': 'gzip' });
        const { buffer, changed } = await rewrite(raw, gz, gz);
        expect(changed).toBe(false);
        expect(buffer).toBe(raw);
    });

    test('zstd bodies can be rewritten', async () => {
        const zstd = html({ 'content-encoding': 'zstd' });
        const { buffer } = await rewrite(zlib.zstdCompressSync('hi'), zstd, zstd, (t) => t + '!');
        expect(zlib.zstdDecompressSync(buffer).toString()).toBe('hi!');
    });
});

describe('fallback and stale headers', () => {
    test('restoreEncodingHeaders puts back the original Content-Encoding and charset', () => {
        const headers = { 'Content-Encoding': 'br', 'content-type': 'text/html; charset=euc-jp', 'x-a': '1' };
        restoreEncodingHeaders(headers, { 'content-encoding': 'gzip', 'content-type': 'text/html; charset=utf-8' });
        expect(headers).toEqual({ 'x-a': '1', 'content-encoding': 'gzip', 'content-type': 'text/html; charset=utf-8' });
        const noEncoding = { 'content-encoding': 'gzip' };
        restoreEncodingHeaders(noEncoding, {});
        expect(noEncoding).toEqual({});
    });

    test('dropStaleRepresentationHeaders removes validators and digests only', () => {
        const headers = { ETag: '"1"', 'Last-Modified': 'x', 'content-digest': 'd', 'cache-control': 'no-cache' };
        expect(dropStaleRepresentationHeaders(headers)).toEqual({ 'cache-control': 'no-cache' });
    });
});

describe('collectStream limits', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('a body still arriving after maxWaitMs falls back to streaming and releases its budget', async () => {
        const stream = new PassThrough();
        const done = collectStream(stream, { maxWaitMs: 1000 });
        stream.write('partial');
        expect(getBufferedBytesInFlight()).toBe(7);
        jest.advanceTimersByTime(1000);
        const { chunks, overflow } = await done;
        expect(overflow).toBe('timeout');
        expect(Buffer.concat(chunks).toString()).toBe('partial');
        expect(stream.isPaused()).toBe(true);
        expect(getBufferedBytesInFlight()).toBe(0);
        expect(stream.listenerCount('data')).toBe(0);
    });

    test('ending clears the timer', async () => {
        const stream = new PassThrough();
        const done = collectStream(stream, { maxWaitMs: 1000 });
        stream.end('x');
        await done;
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('tapReadonlyStream and independent 128MB readonly request budget', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('independent budget constant is 128MB outside 256MB MAX_REWRITE_TOTAL_BYTES (384MB combined)', () => {
        expect(MAX_REWRITE_TOTAL_BYTES).toBe(256 * 1024 * 1024);
        expect(MAX_READONLY_REQ_TOTAL_BYTES).toBe(128 * 1024 * 1024);
    });

    test('holds readonlyReqBytesInFlight across stream end (TTFB wait) until idempotent release()', async () => {
        const stream = new PassThrough();
        const tap = tapReadonlyStream(stream, { maxWaitMs: 5000 });
        stream.write('hello ');
        stream.end('world');
        const { raw, overflow } = await tap.waitResult();
        expect(overflow).toBeNull();
        expect(raw.toString()).toBe('hello world');
        // Still accounted across TTFB until explicitly released
        expect(getReadonlyReqBytesInFlight()).toBe(11);
        expect(getBufferedBytesInFlight()).toBe(0);
        expect(jest.getTimerCount()).toBe(0);

        tap.release();
        expect(getReadonlyReqBytesInFlight()).toBe(0);
        // Idempotent second release must not underflow
        tap.release();
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('overflowing maxBytes never pauses the stream and immediately releases its budget', async () => {
        const stream = new PassThrough();
        const piped = [];
        stream.on('data', (c) => piped.push(c));
        const tap = tapReadonlyStream(stream, { maxBytes: 5, maxWaitMs: 5000 });
        stream.write('1234');
        expect(getReadonlyReqBytesInFlight()).toBe(4);
        stream.write('5678');
        expect(stream.isPaused()).toBe(false);
        expect(getReadonlyReqBytesInFlight()).toBe(0);
        stream.end('9');
        const { raw, overflow } = await tap.waitResult();
        expect(overflow).toBe('size');
        expect(raw).toBeNull();
        expect(Buffer.concat(piped).toString()).toBe('123456789');
    });

    test('exhausting readonly maxTotalBytes degrades only new readonly taps and never starves collectStream', async () => {
        const s1 = new PassThrough();
        const tap1 = tapReadonlyStream(s1, { maxTotalBytes: 10, maxWaitMs: 5000 });
        s1.end('12345678'); // 8 bytes held across TTFB
        await tap1.waitResult();
        expect(getReadonlyReqBytesInFlight()).toBe(8);

        const s2 = new PassThrough();
        const tap2 = tapReadonlyStream(s2, { maxTotalBytes: 10, maxWaitMs: 5000 });
        s2.end('abcd'); // 8 + 4 > 10 -> budget overflow
        const r2 = await tap2.waitResult();
        expect(r2).toEqual({ raw: null, overflow: 'budget' });
        expect(s2.isPaused()).toBe(false);
        expect(getReadonlyReqBytesInFlight()).toBe(8);

        // Meanwhile collectStream uses its own independent 256MB budget and still succeeds
        const respStream = new PassThrough();
        const respDone = collectStream(respStream, { maxWaitMs: 5000 });
        respStream.end('response-payload');
        const collected = await respDone;
        expect(collected.overflow).toBe(false);
        expect(Buffer.concat(collected.chunks).toString()).toBe('response-payload');

        tap1.release();
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });

    test('releases reserved bytes on timeout, stream error, premature close, and cancelIfUnread', async () => {
        // Timeout
        const sTimeout = new PassThrough();
        const tapTimeout = tapReadonlyStream(sTimeout, { maxWaitMs: 1000 });
        sTimeout.write('abc');
        expect(getReadonlyReqBytesInFlight()).toBe(3);
        jest.advanceTimersByTime(1000);
        expect(await tapTimeout.waitResult()).toEqual({ raw: null, overflow: 'timeout' });
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // Stream error
        const sErr = new PassThrough();
        const tapErr = tapReadonlyStream(sErr, { maxWaitMs: 1000 });
        sErr.write('xy');
        sErr.destroy(new Error('boom'));
        expect(await tapErr.waitResult()).toEqual({ raw: null, overflow: 'error' });
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // Premature close without end
        const sClose = new PassThrough();
        const tapClose = tapReadonlyStream(sClose, { maxWaitMs: 1000 });
        sClose.write('z');
        sClose.destroy();
        expect(await tapClose.waitResult()).toEqual({ raw: null, overflow: 'aborted' });
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // cancelIfUnread (Expect: 100-continue early rejection)
        const sUnread = new PassThrough();
        const tapUnread = tapReadonlyStream(sUnread, { maxWaitMs: 1000 });
        expect(await tapUnread.waitResult({ cancelIfUnread: true })).toEqual({ raw: null, overflow: 'unread' });
        expect(getReadonlyReqBytesInFlight()).toBe(0);

        // reserveReadonlyReqBytes direct check
        const r1 = reserveReadonlyReqBytes(6, 10);
        expect(r1.ok).toBe(true);
        expect(getReadonlyReqBytesInFlight()).toBe(6);
        expect(reserveReadonlyReqBytes(5, 10).ok).toBe(false);
        expect(reserveReadonlyReqBytes(0, 10).ok).toBe(true);
        r1.release();
        r1.release();
        expect(getReadonlyReqBytesInFlight()).toBe(0);
    });
});
