import fs from 'node:fs';
import path from 'node:path';
import {
    checkAndValidateConfig,
    compressToObject,
    formatHackFunctionsList,
    formatSingleHackFunction,
    getHackFunctionSamples,
    minifyHackFunctionsList,
    minifySingleHackFunction,
    validateHackFunctionBodyAst,
    validateStoredHackFunctions
} from '../generator';
import defaultConfig from '../../constant/default-config.json';
import { checkReusableHackFunctions, getReusableHackFunctions, WITH_BODY_HACK } from '../../util/sharedUtil';
const { buildStringifiedFunctions } = require('../../../hack-function-archieve/generate-function-string.js');

describe('generator single-function & list format/minify', () => {
    test('preserves comments inside hackFunction body across save and restore', async () => {
        const source = `
/**
 * Add custom header
 */
const myHack = (key, val) => (requestOptions) => {
    // leading comment
    /* block comment */
    requestOptions.headers[key] = val; // inline comment
    if (!requestOptions.path) {
        // comment in empty block
    }
    return requestOptions;
    // trailing comment
};`;

        const minified = await minifySingleHackFunction(source);
        expect(minified.name).toBe('myHack');
        expect(minified.description).toContain('Add custom header');
        const expectedComments = [
            '// leading comment',
            '/* block comment */',
            '// inline comment',
            '// comment in empty block',
            '// trailing comment'
        ];
        for (const c of expectedComments) {
            expect(minified.body).toContain(c);
        }

        const restored = await formatSingleHackFunction(minified);
        for (const c of expectedComments) {
            expect(restored).toContain(c);
        }

        const recompressed = await minifySingleHackFunction(restored);
        for (const c of expectedComments) {
            expect(recompressed.body).toContain(c);
        }

        const { myHack } = getReusableHackFunctions({
            functions: [{ ...recompressed, options: { useBody: true } }]
        });
        expect(myHack[WITH_BODY_HACK]).toBe(true);
        expect(myHack('x-a', '中文')({ headers: {}, path: '/' })).toEqual({
            headers: { 'x-a': '中文' },
            path: '/'
        });
    });

    test('allows omitting leading comments above const', async () => {
        const entry = await minifySingleHackFunction('const noDoc = () => (req) => req;');
        expect(entry).toEqual({
            name: 'noDoc',
            description: '',
            body: '()=>req=>req;'
        });
    });

    test('includes full requestOptions model and useBody guidance in both sample templates', () => {
        const samples = getHackFunctionSamples();
        expect(samples.request).toContain('const __hackRequestSample');
        expect(samples.response).toContain('const __hackResponseSample');
        expect(samples.request).toContain('body?: string}  // only passed to hack functions with "useBody" enabled');
        expect(samples.response).toContain('body?: string}  // only passed to hack functions with "useBody" enabled');
        expect(samples.request).toContain('leave unchanged or set to undefined to make no change to the body');
        expect(samples.response).not.toContain('same as the one in function of __hackRequestSample');

        const sharedRequestOptionsFields = [
            "hostname: string,  // host name of request target. e.g. 'aa.bb.com'",
            "port: string,  // port number of request target. e.g. '443'",
            "path: string,  // full path of request target, start from '/'. e.g. '/cc/dd/ee.js'",
            "method: string,  // http method of request target. e.g. 'GET'",
            "headers: object,  //  object representing a http request header. e.g. \"{'origin': 'aa.bb.com'}",
            "protocol: 'http' | 'https',  // request protocol. e.g. 'https'",
            "proxyUrl: string,  // proxy url. e.g. 'http://xx.yy.com:80'"
        ];
        for (const field of sharedRequestOptionsFields) {
            expect(samples.request).toContain(field);
            expect(samples.response).toContain(field);
        }
        expect(samples.request).toContain(
            'timeout: number,  // a number specifying the socket timeout in milliseconds e.g. 5000'
        );
        expect(samples.response).toContain(
            'timeout: number,  // a number specifying the socket timeout in milliseconds e.g. 5000'
        );
        expect(samples.response).toContain('read-only in hackResponse');
    });

    test.each([
        ['function declaration', 'function myHack(a) { return (req) => req; }'],
        ['exported function declaration', 'export function myHack(a) { return (req) => req; }'],
        ['anonymous function expression', 'const myHack = function (a) { return (req) => req; };'],
        ['named function expression', 'const fn2 = function fn(a) { return (req) => req; };'],
        ['parenthesized function expression', '(function (a) { return (req) => req; });']
    ])('rejects top-level %s in both minifySingleHackFunction and compressToObject', async (_label, source) => {
        await expect(minifySingleHackFunction(source)).rejects.toThrow(
            /Top-level "function" keyword definitions are not allowed/
        );
        await expect(compressToObject(source)).rejects.toThrow(/Top-level "function" keyword definitions are not allowed/);
    });

    test('minifySingleHackFunction rejects empty source, multiple functions, and __-prefixed sample names', async () => {
        await expect(minifySingleHackFunction('   ')).rejects.toThrow(/cannot be empty/);
        await expect(minifySingleHackFunction('const a = () => x => x; const b = () => x => x;')).rejects.toThrow(
            /exactly one arrow function/
        );
        await expect(minifySingleHackFunction('const __hackRequestSample = () => req => req;')).rejects.toThrow(
            /must not start with "__"/
        );
    });

    test('formatHackFunctionsList and minifyHackFunctionsList handle mixed untouched + edited items and reject duplicates', async () => {
        const stored = {
            functions: [
                { name: 'firstFn', description: '/** first */', body: '()=>req=>req;', options: { useBody: false } },
                { name: 'secondFn', description: '', body: '()=>(req,res)=>res;', options: { useBody: true } }
            ]
        };
        const { items, samples } = await formatHackFunctionsList(stored);
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ name: 'firstFn', useBody: false });
        expect(items[1]).toMatchObject({ name: 'secondFn', useBody: true });
        expect(samples.request).toContain('__hackRequestSample');

        const minified = await minifyHackFunctionsList([
            { name: items[0].name, description: items[0].description, body: items[0].body, useBody: true },
            { source: '/** edited */\nconst renamedFn = () => (req, res) => res;', useBody: false }
        ]);
        expect(minified).toEqual({
            functions: [
                { name: 'firstFn', description: '/** first */', body: '()=>req=>req;', options: { useBody: true } },
                { name: 'renamedFn', description: '/** edited */', body: '()=>(req,res)=>res;', options: { useBody: false } }
            ]
        });

        await expect(
            minifyHackFunctionsList([
                { source: 'const dup = () => req => req;', useBody: false },
                { source: 'const dup = () => req => req;', useBody: true }
            ])
        ).rejects.toMatchObject({ message: expect.stringMatching(/Duplicate hack function name "dup"/), failedIndex: 1 });
    });

    test('accepts nested arrow functions with or without init args, outer blocks, local const arrows, and default-config built-ins', async () => {
        await expect(minifySingleHackFunction('const noInit = () => (req) => req;')).resolves.toMatchObject({ name: 'noInit' });
        await expect(
            minifySingleHackFunction('const withBlock = () => { const k = 1; return (req, res) => res; };')
        ).resolves.toMatchObject({ name: 'withBlock' });
        await expect(
            minifySingleHackFunction('const viaConst = () => { const handler = (req) => req; return handler; };')
        ).resolves.toMatchObject({ name: 'viaConst' });
        await expect(
            minifySingleHackFunction('const conditional = (flag) => (flag ? (req) => req : (req) => ({ ...req }));')
        ).resolves.toMatchObject({ name: 'conditional' });
        expect(() => validateStoredHackFunctions(defaultConfig.reusableHackFunctions)).not.toThrow();
    });

    test.each([
        ['single-level expression arrow', 'const bad = (requestOptions) => requestOptions;'],
        ['single-level block arrow', 'const bad = (requestOptions) => { return requestOptions; };'],
        ['outer block returning nothing', 'const bad = () => { const x = 1; };'],
        ['outer arrow returning function keyword', 'const bad = () => function (req) { return req; };'],
        ['outer block returning function keyword', 'const bad = () => { return function (req) { return req; }; };'],
        ['async outer arrow', 'const bad = async () => (req) => req;'],
        ['outer block returning non-arrow const', 'const bad = () => { const x = 42; return x; };']
    ])('rejects %s (must return an arrow function)', async (_label, source) => {
        await expect(minifySingleHackFunction(source)).rejects.toThrow(
            /must be an arrow function that returns an arrow function/
        );
    });

    test('validateStoredHackFunctions rejects single-level arrow bodies in stored config', () => {
        expect(() =>
            validateStoredHackFunctions({
                functions: [{ name: 'badFn', description: '', body: '(req)=>req;', options: { useBody: false } }]
            })
        ).toThrow(/must be an arrow function that returns an arrow function/);
    });

    test('checkAndValidateConfig runs both schema validation and hack-function AST validation', () => {
        const parsed = checkAndValidateConfig(JSON.stringify(defaultConfig));
        expect(parsed.configVersion).toBe(defaultConfig.configVersion);

        expect(() => checkAndValidateConfig(JSON.stringify({ ...defaultConfig, appPort: [] }))).toThrow(/Invalid appPort format/);

        const badAstConfig = {
            ...defaultConfig,
            reusableHackFunctions: {
                functions: [{ name: 'badFn', description: '', body: '(req)=>req;', options: { useBody: false } }]
            }
        };
        expect(() => checkAndValidateConfig(JSON.stringify(badAstConfig))).toThrow(
            /must be an arrow function that returns an arrow function/
        );
    });

    test('hack-function-archieve/generate-function-string.js produces v4 format and applies fn.options overrides', async () => {
        const sampleSource = `
/** Doc for first */
const firstFn = (a) => (req) => req; // inline trailing comment
firstFn.options = { useBody: true, tag: 'v1', limit: -1, nested: { enabled: true }, list: [1, null] };

/** Doc for second */
const secondFn = () => (req, res) => res;
const __ignoredSample = () => (req) => req;
__ignoredSample.options = { useBody: true };
`;
        const built = buildStringifiedFunctions(sampleSource);
        expect(built).toEqual({
            functions: [
                {
                    name: 'firstFn',
                    description: '/** Doc for first */',
                    body: 'a=>req=>req;',
                    options: { useBody: true, tag: 'v1', limit: -1, nested: { enabled: true }, list: [1, null] }
                },
                {
                    name: 'secondFn',
                    description: '/** Doc for second */',
                    body: '()=>(req,res)=>res;',
                    options: { useBody: false }
                }
            ]
        });
        expect(() => checkReusableHackFunctions(built)).not.toThrow();
        expect(() => validateStoredHackFunctions(built)).not.toThrow();

        const archivePath = path.resolve(__dirname, '../../../hack-function-archieve/useful-hack-functions.js');
        const archiveSource = fs.readFileSync(archivePath, 'utf-8');
        const generated = buildStringifiedFunctions(archiveSource);
        const compressed = await compressToObject(archiveSource);

        expect(generated.functions.map((f) => f.name)).toEqual(Object.keys(compressed));
        for (const fn of generated.functions) {
            expect(fn.options).toEqual({ useBody: fn.name === 'injectEvidenceToolbarToBody' });
            expect([fn.description, fn.body]).toEqual(compressed[fn.name]);
        }

        const blockMatch = archiveSource.match(
            /\/\/ ----- Generated By Tool -----\s*\n(?:\s*\/\/ prettier-ignore\s*\n)?const stringifiedFunctions = ([\s\S]+);\s*$/
        );
        expect(blockMatch).not.toBeNull();
        const parsedBlock = JSON.parse(blockMatch[1]);
        expect(parsedBlock).toEqual(generated);
        expect(() => checkReusableHackFunctions(parsedBlock)).not.toThrow();
        expect(() => validateStoredHackFunctions(parsedBlock)).not.toThrow();
        const instantiated = getReusableHackFunctions(parsedBlock);
        expect(Object.keys(instantiated)).toEqual(generated.functions.map((f) => f.name));
    });

    test('hack-function-archieve/generate-function-string.js ignores unknown or non-object fn.options declarations', () => {
        const built = buildStringifiedFunctions(`
const fn = () => (req) => req;
unknownFn.options = { useBody: true };
fn.options = true;
`);
        expect(built.functions[0].options).toEqual({ useBody: false });
    });

    test('rejects inner async arrow functions in AST validation and minifySingleHackFunction', async () => {
        expect(() => validateHackFunctionBodyAst('bad1', '() => async (req) => req')).toThrow(/arrow function/);
        expect(() => validateHackFunctionBodyAst('bad2', '(flag) => flag ? async (req) => req : (req) => req')).toThrow(
            /arrow function/
        );
        expect(() => validateHackFunctionBodyAst('bad3', '() => { const h = async (req) => req; return h; }')).toThrow(
            /arrow function/
        );
        await expect(minifySingleHackFunction('const badAsync = () => async (req) => req;')).rejects.toThrow(/arrow function/);
    });

    test('useful-hack-functions.js generated block stays valid JSON after Prettier formatting', () => {
        const { execFileSync } = require('node:child_process');
        const prettierBin = path.resolve(__dirname, '../../../node_modules/prettier/bin/prettier.cjs');
        const archivePath = path.resolve(__dirname, '../../../hack-function-archieve/useful-hack-functions.js');
        const archiveSource = fs.readFileSync(archivePath, 'utf-8');
        const formatted = execFileSync(process.execPath, [prettierBin, '--stdin-filepath', archivePath], {
            input: archiveSource,
            encoding: 'utf-8'
        });
        const blockMatch = formatted.match(
            /\/\/ ----- Generated By Tool -----\s*\n(?:\s*\/\/ prettier-ignore\s*\n)?const stringifiedFunctions = ([\s\S]+);\s*$/
        );
        expect(blockMatch).not.toBeNull();
        expect(() => JSON.parse(blockMatch[1])).not.toThrow();
    });

    test('default-config.json has valid proxy URLs and overwriteRuleForPath handles IPv6 targets properly', () => {
        const defaultConfig = require('../../constant/default-config.json');
        const { getUrlFactor } = require('../../util/sharedUtil.js');

        expect(() => checkAndValidateConfig(JSON.stringify(defaultConfig))).not.toThrow();
        expect(defaultConfig.profile[0].proxy.proxyHost).toBeUndefined();
        expect(defaultConfig.profile[0].proxy.proxyPort).toBeUndefined();
        expect(getUrlFactor(defaultConfig.profile[0].proxy.proxyUrl)).not.toBeNull();
        for (const rule of [
            ...Object.values(defaultConfig.profile[0].proxy.httpsFixedRule),
            ...Object.values(defaultConfig.profile[0].proxy.httpFixedRule)
        ]) {
            if (rule.customizedProxy) {
                expect(getUrlFactor(rule.customizedProxy)).not.toBeNull();
            }
        }

        const fns = getReusableHackFunctions(defaultConfig.reusableHackFunctions);
        const rewriteNonDefault = fns.overwriteRuleForPath({ '/v1': { target: 'http://[::1]:8080' } });
        const req1 = rewriteNonDefault({ path: '/v1/ping', protocol: 'https', hostname: 'a.test', port: '443', headers: {} });
        expect(req1.hostname).toBe('::1');
        expect(req1.port).toBe('8080');
        expect(req1.headers.host).toBe('[::1]:8080');

        const rewriteDefault = fns.overwriteRuleForPath({ '/v1': { target: 'https://[::1]:443' } });
        const req2 = rewriteDefault({ path: '/v1/ping', protocol: 'http', hostname: 'a.test', port: '80', headers: {} });
        expect(req2.hostname).toBe('::1');
        expect(req2.port).toBe('443');
        expect(req2.headers.host).toBe('[::1]');
    });
});
