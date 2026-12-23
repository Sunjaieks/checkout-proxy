import { compressToObject, restoreFromCompressedObject } from '../generator';
import { getReusableHackFunctions } from '../../util/sharedUtil';

describe('generator comment preservation', () => {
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

        const compressed = await compressToObject(source);
        const expectedComments = [
            '// leading comment',
            '/* block comment */',
            '// inline comment',
            '// comment in empty block',
            '// trailing comment'
        ];
        for (const c of expectedComments) {
            expect(compressed.myHack[1]).toContain(c);
        }

        const restored = await restoreFromCompressedObject(compressed);
        for (const c of expectedComments) {
            expect(restored).toContain(c);
        }

        const recompressed = await compressToObject(restored);
        for (const c of expectedComments) {
            expect(recompressed.myHack[1]).toContain(c);
        }

        const { myHack } = getReusableHackFunctions(recompressed);
        expect(myHack('x-a', '中文')({ headers: {}, path: '/' })).toEqual({
            headers: { 'x-a': '中文' },
            path: '/'
        });
    });

    test('includes body usage guidance in sample request and response templates', async () => {
        const restored = await restoreFromCompressedObject({});
        expect(restored).toContain("body?: string}  // only passed to hack functions whose name ends with 'Body'");
        expect(restored).toContain('leave unchanged or set to undefined to make no change to the body');
    });

    test.each([
        ['function declaration', 'function myHack(a) { return (req) => req; }'],
        ['exported function declaration', 'export function myHack(a) { return (req) => req; }'],
        ['anonymous function expression', 'const myHack = function (a) { return (req) => req; };'],
        ['named function expression', 'const fn2 = function fn(a) { return (req) => req; };'],
        ['parenthesized function expression', '(function (a) { return (req) => req; });']
    ])('rejects top-level %s', async (_label, source) => {
        await expect(compressToObject(source)).rejects.toThrow(/Top-level "function" keyword definitions are not allowed/);
    });
});
