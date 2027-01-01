/**
 * Unit tests for the pure hack-function helpers behind `manage_hack_function`: building the
 * stored `{ name, description, body, options: { useBody } }` entry and finding the rules that
 * call a function.
 */

const { buildHackFunctionEntry, findHackFunctionReferences } = require('../hack-function-entry.js');
const { getReusableHackFunctions, WITH_BODY_HACK } = require('../../util/sharedUtil.js');

describe('buildHackFunctionEntry', () => {
    test('minifies an arrow definition into a v4 entry (default useBody: false) that the runtime instantiates and runs', async () => {
        const entry = await buildHackFunctionEntry({
            name: 'addHeader',
            usage: '/** Adds one request header. */',
            definition:
                '(key, value) => (requestOptions) => {\n  requestOptions.headers[key] = value;\n  return requestOptions;\n}'
        });
        expect(entry).toEqual({
            name: 'addHeader',
            description: '/** Adds one request header. */',
            body: '(key,value)=>requestOptions=>{requestOptions.headers[key]=value;return requestOptions};',
            options: { useBody: false }
        });
        const { addHeader } = getReusableHackFunctions({ functions: [entry] });
        expect(addHeader[WITH_BODY_HACK]).toBeUndefined();
        expect(addHeader('x-a', '1')({ headers: {} })).toEqual({ headers: { 'x-a': '1' } });
    });

    test('sets options.useBody: true when requested and marks the instantiated function', async () => {
        const entry = await buildHackFunctionEntry({
            name: 'rewriteText',
            usage: '/** Rewrites body text. */',
            definition: '(s) => (req, res) => ({ ...res, body: s })',
            useBody: true
        });
        expect(entry.options).toEqual({ useBody: true });
        const { rewriteText } = getReusableHackFunctions({ functions: [entry] });
        expect(rewriteText[WITH_BODY_HACK]).toBe(true);
    });

    test('rejects a non-boolean useBody value', async () => {
        await expect(
            buildHackFunctionEntry({ name: 'f', usage: '/** u */', definition: 'a=>b=>b', useBody: 'true' })
        ).rejects.toThrow(/"useBody" for "f" must be a boolean/);
    });

    test.each([
        ['anonymous function expression', 'function (x) { return (req) => req; }'],
        ['named function expression', 'function other(x) { return (req) => req; }'],
        ['async function expression', 'async function (x) { return (req) => req; }']
    ])('rejects a %s definition', async (_label, definition) => {
        await expect(buildHackFunctionEntry({ name: 'keep', usage: '/** keep */', definition })).rejects.toThrow(
            /Top-level "function" keyword definitions are not allowed/
        );
    });

    test('wraps plain-text usage into a JSDoc block', async () => {
        const entry = await buildHackFunctionEntry({
            name: 'f',
            usage: '  Line one\n\nLine two  ',
            definition: 'a=>b=>b'
        });
        expect(entry.description).toBe('/**\n * Line one\n *\n * Line two\n */');
    });

    test.each([
        ['plain text closing the comment', 'oops */ alert(1)', /must not contain "\*\/"/],
        ['two comment blocks', '/** a */ code(); /** b */', /ONE comment block/],
        ['an unterminated block', '/** never closed', /does not end with "\*\/"/],
        ['an empty usage', '   ', /"usage" is required/]
    ])('rejects %s', async (_label, usage, error) => {
        await expect(buildHackFunctionEntry({ name: 'f', usage, definition: 'a=>b=>b' })).rejects.toThrow(error);
    });

    test.each(['1abc', 'a-b', '', 'has space'])('rejects the invalid identifier %p', async (name) => {
        await expect(buildHackFunctionEntry({ name, usage: '/** u */', definition: 'a=>b=>b' })).rejects.toThrow(
            /not a valid JavaScript identifier/
        );
    });

    test('rejects a name starting with "__"', async () => {
        await expect(buildHackFunctionEntry({ name: '__x', usage: '/** u */', definition: 'a=>b=>b' })).rejects.toThrow(
            /must not start with "__"/
        );
    });

    test('surfaces a syntax error as an Error message', async () => {
        const promise = buildHackFunctionEntry({ name: 'f', usage: '/** u */', definition: '(a) => { return' });
        await expect(promise).rejects.toBeInstanceOf(Error);
        await expect(promise).rejects.toThrow(/does not compile/);
    });

    test.each(['42', "'a string'", '{ a: 1 }'])('rejects the non-function body %p', async (definition) => {
        await expect(buildHackFunctionEntry({ name: 'f', usage: '/** u */', definition })).rejects.toThrow(/not a function/);
    });

    test('rejects a definition that smuggles in a second function', async () => {
        await expect(
            buildHackFunctionEntry({ name: 'f', usage: '/** u */', definition: 'a=>a; const g = () => 1' })
        ).rejects.toThrow(/also declares: g/);
    });

    test.each([
        ['single-level arrow', '(requestOptions) => requestOptions'],
        ['single-level block arrow', '(requestOptions) => { return requestOptions; }'],
        ['outer arrow returning function keyword', '() => function (req) { return req; }'],
        ['outer async arrow', 'async () => (req) => req'],
        ['inner async arrow', '() => async (req) => req']
    ])('rejects %s that does not return a synchronous arrow function', async (_label, definition) => {
        await expect(buildHackFunctionEntry({ name: 'f', usage: '/** u */', definition })).rejects.toThrow(
            /must be an arrow function that returns an arrow function/
        );
    });

    test('accepts parameterless outer arrow and outer block returning an arrow function', async () => {
        const simple = await buildHackFunctionEntry({
            name: 'noArgs',
            usage: '/** u */',
            definition: '() => (requestOptions) => requestOptions'
        });
        expect(simple.name).toBe('noArgs');
        const withBlock = await buildHackFunctionEntry({
            name: 'withSetup',
            usage: '/** u */',
            definition: '() => { const tag = "x"; return (req, res) => res; }'
        });
        expect(withBlock.name).toBe('withSetup');
    });
});

describe('findHackFunctionReferences', () => {
    const config = {
        profile: [
            {
                name: 'alpha',
                proxy: {
                    httpsFixedRule: {
                        'a.com:443': { hackRequest: ["myHack('x')"], hackResponse: ['myHack(1)', 'myHack(2)'] }
                    },
                    httpFixedRule: { 'b.com:80': { hackRequest: ['myHackLonger()', 'notmyHack()'] } }
                }
            },
            { name: 'beta' },
            { name: 'gamma', proxy: { httpFixedRule: { 'c.com:80': { hackRequest: ['  myHack ({})'] } } } }
        ],
        globalSettings: {
            profileSet: { stgTool: { httpsFixedRule: { 'd.com:443': { hackResponse: ['myHack()'] } } } }
        }
    };

    test('finds calls across profiles and profileSet, one entry per rule field', () => {
        expect(findHackFunctionReferences(config, 'myHack')).toEqual([
            'profile[0] alpha > httpsFixedRule[a.com:443] hackRequest',
            'profile[0] alpha > httpsFixedRule[a.com:443] hackResponse',
            'profile[2] gamma > httpFixedRule[c.com:80] hackRequest',
            'globalSettings.profileSet[stgTool] > httpsFixedRule[d.com:443] hackResponse'
        ]);
    });

    test('matches the exact name only, and tolerates a missing configuration', () => {
        expect(findHackFunctionReferences(config, 'myHackLonger')).toEqual([
            'profile[0] alpha > httpFixedRule[b.com:80] hackRequest'
        ]);
        expect(findHackFunctionReferences(config, 'unused')).toEqual([]);
        expect(findHackFunctionReferences(null, 'myHack')).toEqual([]);
    });
});
