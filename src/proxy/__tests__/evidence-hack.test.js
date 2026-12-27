/**
 * Tests for the built-in response hack function injectEvidenceToolbarToBody, instantiated from default-config.json
 * the same way the main process does it.
 */
import fs from 'fs';
import path from 'path';
import defaultConfig from '../../constant/default-config.json';
import { getReusableHackFunctions } from '../../util/sharedUtil';
import { compressToObject } from '../../generator/generator';

const NAME = 'injectEvidenceToolbarToBody';
const hackFunctions = getReusableHackFunctions(defaultConfig.reusableHackFunctions);

const requestOptions = (proxyUrl) => ({
    hostname: 'www.example.com',
    port: '443',
    path: '/',
    method: 'GET',
    headers: {},
    protocol: 'https',
    proxyUrl
});
const DOC = '<!doctype html><html><head></head><body><p>hi</p></body></html>';
const respond = (headers, proxyUrl, body) => hackFunctions[NAME]()(requestOptions(proxyUrl), { code: 200, headers, body });
const run = (headers, proxyUrl = 'none') => respond(headers, proxyUrl, DOC);
const inject = (html, proxyUrl = 'none') => respond({ 'content-type': 'text/html' }, proxyUrl, html).body;
const injectedNonce = (response) => /<script nonce="([0-9a-f]+)"/.exec(response.body)[1];
const scriptText = (html) => /<script nonce="[0-9a-f]+" data-checkout-proxy-evidence>([\s\S]*)<\/script>/.exec(html)[1];
const cfgOf = (html) => JSON.parse(/\)\((\{[^()]*\})\);$/.exec(scriptText(html))[1]);
const cspOf = (headers) => {
    const response = run(headers);
    return { response, nonce: `'nonce-${injectedNonce(response)}'` };
};

describe('injectEvidenceToolbarToBody: response filtering', () => {
    test('non-html responses are returned untouched', () => {
        const headers = { 'content-type': 'application/json', 'content-security-policy': "script-src 'self'" };
        const response = run(headers);
        expect(response.body).toBe(DOC);
        expect(response.headers).toEqual({
            'content-type': 'application/json',
            'content-security-policy': "script-src 'self'"
        });
    });

    test('responses without content-type are ignored', () => {
        expect(run({}).body).toBe(DOC);
    });

    test('html with charset and mixed-case header key gets the toolbar and no CSP is added', () => {
        const response = run({ 'Content-Type': ['text/html; charset=euc-jp'] });
        expect(response.body).toContain('data-checkout-proxy-evidence');
        expect(Object.keys(response.headers)).toEqual(['Content-Type']);
    });

    test('without a page to inject into, the CSP is left unchanged', () => {
        const headers = () => ({ 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" });
        for (const body of [undefined, null, '<div>fragment</div>']) {
            const response = respond(headers(), 'none', body);
            expect(response.body).toBe(body);
            expect(response.headers).toEqual(headers());
        }
    });
});

describe('injectEvidenceToolbarToBody: phones and tablets', () => {
    test.each([
        'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36'
    ])('%s gets the toolbar', (userAgent) => {
        const response = hackFunctions[NAME]()(
            { ...requestOptions('none'), headers: { 'user-agent': userAgent, 'sec-ch-ua-mobile': '?1' } },
            { code: 200, headers: { 'content-type': 'text/html' }, body: DOC }
        );
        expect(response.body).toContain('data-checkout-proxy-evidence');
    });
});

describe('injectEvidenceToolbarToBody: Content-Security-Policy', () => {
    test('strict nonce policy gets the nonce appended to script-src only, keeping key casing', () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'Content-Security-Policy': "script-src 'self' 'nonce-abc'; style-src 'self'"
        });
        expect(response.headers['Content-Security-Policy']).toBe(`script-src 'self' 'nonce-abc' ${nonce}; style-src 'self'`);
    });

    test("'unsafe-inline' only policy is left unchanged", () => {
        const policy = "script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'";
        const { response } = cspOf({ 'content-type': 'text/html', 'content-security-policy': policy });
        expect(response.headers['content-security-policy']).toBe(policy);
    });

    test("'unsafe-inline' together with 'strict-dynamic' still gets the nonce", () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': "script-src 'unsafe-inline' 'strict-dynamic'"
        });
        expect(response.headers['content-security-policy']).toBe(`script-src 'unsafe-inline' 'strict-dynamic' ${nonce}`);
    });

    test("'none' is replaced by the nonce and absent directives stay absent", () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': "script-src 'none'; img-src *"
        });
        expect(response.headers['content-security-policy']).toBe(`script-src ${nonce}; img-src *`);
    });

    test('default-src is the fallback and is patched only once', () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': "default-src 'self'; img-src *"
        });
        expect(response.headers['content-security-policy']).toBe(`default-src 'self' ${nonce}; img-src *`);
    });

    test('script-src-elem wins over script-src and default-src', () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': "script-src-elem 'self'; script-src 'self'; default-src 'self'"
        });
        expect(response.headers['content-security-policy']).toBe(
            `script-src-elem 'self' ${nonce}; script-src 'self'; default-src 'self'`
        );
    });

    test('array header values are patched element by element', () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': ["script-src 'self'", "style-src 'unsafe-inline'"]
        });
        expect(response.headers['content-security-policy']).toEqual([`script-src 'self' ${nonce}`, "style-src 'unsafe-inline'"]);
    });

    test('comma separated policies are patched independently', () => {
        const { response, nonce } = cspOf({
            'content-type': 'text/html',
            'content-security-policy': "script-src 'self', default-src 'none'"
        });
        expect(response.headers['content-security-policy']).toBe(`script-src 'self' ${nonce}, default-src ${nonce}`);
    });

    test('report-only policies get the same nonce, so the toolbar is not reported to the site', () => {
        const { response } = cspOf({
            'content-type': 'text/html',
            'content-security-policy-report-only': "script-src 'self'"
        });
        const nonce = injectedNonce(response);
        expect(response.headers['content-security-policy-report-only']).toBe(`script-src 'self' 'nonce-${nonce}'`);
    });

    test('each response gets its own nonce', () => {
        const headers = () => ({ 'content-type': 'text/html' });
        expect(injectedNonce(run(headers()))).not.toBe(injectedNonce(run(headers())));
    });
});

describe('injectEvidenceToolbarToBody: body rewriting', () => {
    test('inserts the snippet before the last </body>', () => {
        const html = '<html><body><script>var s = "</body>";</script><p>x</p></BODY >\n</html>';
        const out = inject(html);
        const at = out.indexOf('<script nonce=');
        expect(out.slice(0, at)).toBe('<html><body><script>var s = "</body>";</script><p>x</p>');
        expect(out.slice(out.indexOf('</script>', at) + '</script>'.length)).toBe('</BODY >\n</html>');
    });

    test('falls back to before </html>, then to appending', () => {
        expect(inject('<html><p>x</p></html>')).toMatch(/<p>x<\/p><script nonce=[\s\S]*<\/script><\/html>$/);
        expect(inject('<!DOCTYPE html><p>x</p>')).toMatch(/^<!DOCTYPE html><p>x<\/p><script nonce=[\s\S]*<\/script>$/);
    });

    test('leaves fragments, non-strings and already injected documents unchanged', () => {
        expect(inject('<div>fragment</div>')).toBe('<div>fragment</div>');
        expect(inject(undefined)).toBeUndefined();
        expect(inject(null)).toBeNull();
        const once = inject(DOC);
        expect(inject(once)).toBe(once);
    });

    test('snippet is ASCII-only, compiles, and carries a single closing script tag', () => {
        const out = inject(DOC, 'http://us\u00e9r:p\u00e4ss@proxy.example.com:8080/</script>');
        expect(/^[\x00-\x7e]*$/.test(out)).toBe(true);
        expect(out.match(/<\/script/gi)).toHaveLength(1);
        const text = scriptText(out);
        let compileError = null;
        try {
            new Function(text);
        } catch (e) {
            compileError = e;
        }
        expect(compileError).toBeNull();
    });

    test('cfg carries only the masked proxy and the response time', () => {
        const response = run({ 'content-type': 'text/html' }, 'http://user:secret@proxy.example.com:8080');
        const out = response.body;
        const cfg = cfgOf(out);
        expect(Object.keys(cfg)).toEqual(['proxy', 'respondedAt']);
        expect(cfg.proxy).toBe('http://user:***@proxy.example.com:8080');
        expect(out).not.toContain('secret');
    });

    describe('cfg.respondedAt is the time the hack ran', () => {
        const t0 = new Date('2026-03-04T05:06:07.890Z');
        beforeEach(() => {
            jest.useFakeTimers();
            jest.setSystemTime(t0);
        });
        afterEach(() => {
            jest.useRealTimers();
        });

        test('even when a caller passes a 3rd argument', () => {
            const response = hackFunctions[NAME]()(
                requestOptions('none'),
                { code: 200, headers: { 'content-type': 'text/html' }, body: DOC },
                new Date('2026-01-02T03:04:05.678Z')
            );
            expect(cfgOf(response.body).respondedAt).toBe(t0.toISOString());
        });
    });

    test("cfg proxy is 'none' when proxyUrl is 'none' or missing", () => {
        expect(cfgOf(inject(DOC, 'none')).proxy).toBe('none');
        expect(cfgOf(inject(DOC, undefined)).proxy).toBe('none');
        expect(cfgOf(inject(DOC, 'http://proxy.example.com:9000')).proxy).toBe('http://proxy.example.com:9000');
    });
});

describe('injectEvidenceToolbarToBody: archive source and default config stay in sync', () => {
    test('compressToObject of useful-hack-functions.js equals the default-config entry', async () => {
        const archive = path.resolve(__dirname, '../../../hack-function-archieve/useful-hack-functions.js');
        const compressed = await compressToObject(fs.readFileSync(archive, 'utf8'));
        const entry = defaultConfig.reusableHackFunctions.functions.find((fn) => fn.name === NAME);
        expect(defaultConfig.configVersion).toBe(4);
        expect(entry).toBeDefined();
        expect([entry.description, entry.body]).toEqual(compressed[NAME]);
        expect(entry.options).toEqual({ useBody: true });
    });
});
