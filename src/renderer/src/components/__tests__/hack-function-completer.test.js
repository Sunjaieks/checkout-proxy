import { createHackFunctionCompleter, extractHackInnerParamNames, maskCommentsAndStrings } from '../hack-function-completer';

const makeSession = (source, tokenType = 'identifier') => {
    const lines = source.split('\n');
    return {
        getValue: () => source,
        getLine: (row) => lines[row] || '',
        getTokenAt: (row, column) => {
            if (typeof tokenType === 'function') return tokenType(row, column);
            return tokenType ? { type: tokenType, value: '' } : null;
        }
    };
};

const runCompleter = (completer, source, pos, prefix, { tokenType = 'identifier', autoShown = true } = {}) => {
    let captured = [];
    const editor = { completer: { autoShown } };
    const session = makeSession(source, tokenType);
    completer.getCompletions(editor, session, pos, prefix, (_err, results) => {
        captured = results || [];
    });
    return captured;
};

describe('hack-function-completer', () => {
    describe('maskCommentsAndStrings & extractHackInnerParamNames', () => {
        test('masks comments and strings while preserving template ${...} expressions and line offsets', () => {
            const src = [
                '/** @returns {function(requestOptions, originalResponse)} */',
                'const fn = () => (req, res) => {',
                '  // ignore requestOptions comment',
                '  const s = "hello";',
                '  const t = `prefix ${req.path} suffix`;',
                '  return res;',
                '};'
            ].join('\n');
            const masked = maskCommentsAndStrings(src);
            expect(masked.length).toBe(src.length);
            expect(masked.split('\n').length).toBe(src.split('\n').length);
            expect(masked).not.toContain('requestOptions');
            expect(masked).not.toContain('hello');
            expect(masked).not.toContain('prefix');
            expect(masked).toContain('req.path');
        });

        test('extracts inner parameter names across common hack function shapes', () => {
            expect(
                extractHackInnerParamNames(`
                    /** @returns {function(requestOptions, originalResponse): modifiedResponse} */
                    const h1 = (...args) => (requestOptions) => { return requestOptions; };
                `)
            ).toEqual({ requestParam: 'requestOptions', responseParam: null, hasResponseParam: false });

            expect(
                extractHackInnerParamNames(`
                    /** @returns {function(requestOptions, originalResponse): modifiedResponse} */
                    const h2 = (a, b) => (req, res) => { return res; };
                `)
            ).toEqual({ requestParam: 'req', responseParam: 'res', hasResponseParam: true });

            expect(extractHackInnerParamNames('const h3 = () => req => req;')).toEqual({
                requestParam: 'req',
                responseParam: null,
                hasResponseParam: false
            });

            expect(extractHackInnerParamNames('const h4 = (x) => (req = { a: 1, b: 2 }, res = null) => res;')).toEqual({
                requestParam: 'req',
                responseParam: 'res',
                hasResponseParam: true
            });

            expect(
                extractHackInnerParamNames(`
                    const h5 = () => {
                        const helper = (x) => x + 1;
                        return (r1, r2) => {
                            return r2;
                        };
                    };
                `)
            ).toEqual({ requestParam: 'r1', responseParam: 'r2', hasResponseParam: true });

            expect(
                extractHackInnerParamNames(`
                    const h6 = () => {
                        const handler = (myReq, myRes) => myRes;
                        return handler;
                    };
                `)
            ).toEqual({ requestParam: 'myReq', responseParam: 'myRes', hasResponseParam: true });
        });
    });

    describe('member completions', () => {
        const completer = createHackFunctionCompleter();

        test('suggests all 9 requestOptions fields (including body) for 1-param hackRequest functions', () => {
            const src = 'const h = () => (req) => {\n  req.\n  return req;\n};';
            const results = runCompleter(completer, src, { row: 1, column: 6 }, '', { tokenType: 'punctuation.operator' });
            const names = results.map((r) => r.value);
            expect(names).toEqual(['hostname', 'port', 'path', 'method', 'headers', 'protocol', 'proxyUrl', 'timeout', 'body']);
            expect(results.find((r) => r.value === 'body').docHTML).toContain('useBody');
        });

        test('suggests read-only body on requestOptions and code/headers/body on originalResponse for 2-param hackResponse', () => {
            const src = 'const h = () => (req, res) => {\n  req.\n  res.\n  return res;\n};';
            const reqResults = runCompleter(completer, src, { row: 1, column: 6 }, '', { tokenType: 'punctuation.operator' });
            expect(reqResults.map((r) => r.value)).toEqual([
                'hostname',
                'port',
                'path',
                'method',
                'headers',
                'protocol',
                'proxyUrl',
                'timeout',
                'body'
            ]);
            const reqBodyItem = reqResults.find((r) => r.value === 'body');
            expect(reqBodyItem.docHTML).toContain('useBody');
            expect(reqBodyItem.docHTML).toContain('read-only');

            const resResults = runCompleter(completer, src, { row: 2, column: 6 }, '', { tokenType: 'punctuation.operator' });
            expect(resResults.map((r) => r.value)).toEqual(['code', 'headers', 'body']);
            expect(resResults.find((r) => r.value === 'code').meta).toBe('number');
            expect(resResults.find((r) => r.value === 'body').docHTML).toContain('useBody');
        });

        test('supports optional chaining, headers chain, and built-in static namespaces', () => {
            const src = [
                'const h = () => (req, res) => {',
                '  req?.',
                '  req.headers.',
                '  Object.',
                '  Array.',
                '  JSON.',
                '};'
            ].join('\n');

            expect(
                runCompleter(completer, src, { row: 1, column: 7 }, '', { tokenType: 'punctuation.operator' }).map((r) => r.value)
            ).toContain('hostname');
            expect(
                runCompleter(completer, src, { row: 2, column: 14 }, '', { tokenType: 'punctuation.operator' }).map(
                    (r) => r.value
                )
            ).toContain('host');
            expect(
                runCompleter(completer, src, { row: 3, column: 9 }, '', { tokenType: 'punctuation.operator' }).map((r) => r.value)
            ).toContain('entries');
            expect(
                runCompleter(completer, src, { row: 4, column: 8 }, '', { tokenType: 'punctuation.operator' }).map((r) => r.value)
            ).toContain('isArray');
            expect(
                runCompleter(completer, src, { row: 5, column: 7 }, '', { tokenType: 'punctuation.operator' }).map((r) => r.value)
            ).toContain('stringify');
        });

        test('suppresses completions in comments, strings, regexes, spread, decimals, and unknown empty dots', () => {
            const src = [
                'const h = (...args) => (req) => {',
                '  // req.',
                '  const u = "https://aa.";',
                '  const r = /abc./;',
                '  const n = 0.',
                '  const s = [...',
                '  const u2 = unknownObj.',
                '};'
            ].join('\n');

            expect(runCompleter(completer, src, { row: 1, column: 9 }, '', { tokenType: 'comment' })).toEqual([]);
            expect(runCompleter(completer, src, { row: 2, column: 25 }, '', { tokenType: 'string' })).toEqual([]);
            expect(runCompleter(completer, src, { row: 3, column: 17 }, '', { tokenType: 'string.regexp' })).toEqual([]);
            expect(runCompleter(completer, src, { row: 4, column: 14 }, '', { tokenType: 'constant.numeric' })).toEqual([]);
            expect(runCompleter(completer, src, { row: 5, column: 16 }, '', { tokenType: 'punctuation.operator' })).toEqual([]);
            expect(runCompleter(completer, src, { row: 6, column: 24 }, '', { tokenType: 'punctuation.operator' })).toEqual([]);

            // Typing >= 1 char after an unknown dot unlocks common instance methods
            const withPrefix = 'const h = () => (req) => {\n  targetUrl.st\n};';
            expect(
                runCompleter(completer, withPrefix, { row: 1, column: 14 }, 'st', { tokenType: 'identifier' }).map((r) => r.value)
            ).toContain('startsWith');
        });
    });

    describe('non-member completions', () => {
        const completer = createHackFunctionCompleter();

        test('suggests active params, local code identifiers, and safe globals without JSDoc prose or browser/Node globals', () => {
            const src = [
                '/**',
                ' * representing milliseconds unchanged set-cookie',
                ' */',
                'const myHack = () => (req, res) => {',
                '  const cookieHeader = "set-cookie";',
                '  co',
                '  return res;',
                '};'
            ].join('\n');

            const results = runCompleter(completer, src, { row: 5, column: 4 }, 'co', { tokenType: 'identifier' });
            const values = results.map((r) => r.value);

            expect(values).toContain('req');
            expect(values).toContain('res');
            expect(values).toContain('cookieHeader');
            expect(values).toContain('const');
            expect(values).toContain('URL');

            // No JSDoc prose or hyphenated string fragments
            expect(values).not.toContain('representing');
            expect(values).not.toContain('milliseconds');
            expect(values).not.toContain('set-cookie');

            // No misleading browser/Node/module keywords
            for (const forbidden of ['window', 'document', 'alert', 'import', 'export', 'eval']) {
                expect(values).not.toContain(forbidden);
            }

            // No duplicate values
            expect(new Set(values).size).toBe(values.length);
        });

        test('suppresses live empty-prefix completions outside dot, while manual Ctrl+Space still returns suggestions', () => {
            const src = 'const h = () => (req) => {\n  \n};';
            expect(runCompleter(completer, src, { row: 1, column: 2 }, '', { autoShown: true })).toEqual([]);
            const manual = runCompleter(completer, src, { row: 1, column: 2 }, '', { autoShown: false });
            expect(manual.map((r) => r.value)).toContain('req');
        });
    });
});
