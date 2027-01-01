/**
 * Tests for the built-in response hack function injectEvidenceToolbarToBody, instantiated from default-config.json
 * the same way the main process does it.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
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

describe('injectEvidenceToolbarToBody: compression and crisp header redraw', () => {
    const MAX_BYTES = 2 * 1024 * 1024;

    const runToolbarCapture = async ({
        vw = 1440,
        vh = 900,
        scrollHeight = vh,
        full = false,
        download = false,
        blobSize,
        clipboardWrite
    }) => {
        const timers = new Set();
        const intervals = new Set();
        const canvases = [];
        const downloads = [];
        let clipboardResult = null;
        let fakeNow = 1000;

        const makeStyle = () => {
            const props = new Map();
            return {
                cssText: '',
                setProperty: (k, v) => props.set(k, v),
                getPropertyValue: (k) => props.get(k) || '',
                getPropertyPriority: () => '',
                removeProperty: (k) => props.delete(k)
            };
        };

        const makeNode = (tag) => {
            const listeners = new Map();
            const attrs = new Map();
            const children = [];
            const node = {
                tagName: tag.toUpperCase(),
                nodeType: 1,
                className: '',
                textContent: '',
                disabled: false,
                checked: false,
                style: makeStyle(),
                children,
                isConnected: true,
                classList: { add() {}, remove() {}, toggle() {} },
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => attrs.get(k),
                hasAttribute: (k) => attrs.has(k),
                removeAttribute: (k) => attrs.delete(k),
                append: (...items) => children.push(...items),
                appendChild: (item) => {
                    children.push(item);
                    return item;
                },
                remove: () => {},
                addEventListener: (ev, fn) => {
                    if (!listeners.has(ev)) listeners.set(ev, []);
                    listeners.get(ev).push(fn);
                },
                removeEventListener: () => {},
                dispatch: (ev, arg = {}) => (listeners.get(ev) || []).forEach((fn) => fn(arg)),
                getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }),
                getAnimations: () => [],
                attachShadow: () => {
                    const shadow = makeNode('#shadow-root');
                    shadow.adoptedStyleSheets = [];
                    node.shadow = shadow;
                    return shadow;
                },
                click: () => {
                    if (tag === 'a') downloads.push({ href: node.href, download: node.download });
                    node.dispatch('click');
                }
            };
            if (tag === 'canvas') {
                node.width = 0;
                node.height = 0;
                const record = {
                    canvas: node,
                    initialWidth: 0,
                    initialHeight: 0,
                    fillRects: [],
                    texts: [],
                    drawImages: [],
                    blobs: []
                };
                canvases.push(record);
                const ctx = {
                    fillStyle: '',
                    font: '',
                    textBaseline: '',
                    imageSmoothingEnabled: true,
                    imageSmoothingQuality: '',
                    measureText: (s) => ({ width: String(s).length * 8 }),
                    fillRect: (x, y, w, h) => record.fillRects.push({ x, y, w, h, fillStyle: ctx.fillStyle }),
                    fillText: (text, x, y) => record.texts.push({ text, x, y, font: ctx.font, fillStyle: ctx.fillStyle }),
                    drawImage: (...args) => record.drawImages.push(args),
                    createLinearGradient: () => ({ addColorStop() {} })
                };
                node.getContext = () => {
                    if (node.width > 0 && node.height > 0 && record.initialWidth === 0) {
                        record.initialWidth = node.width;
                        record.initialHeight = node.height;
                    }
                    return ctx;
                };
                node.toBlob = (cb, type, quality) => {
                    const size = blobSize({
                        width: node.width,
                        height: node.height,
                        type,
                        quality,
                        callIndex: record.blobs.length
                    });
                    const blob = { size, type, quality, width: node.width, height: node.height };
                    record.blobs.push(blob);
                    cb(blob);
                };
            }
            if (tag === 'video') {
                node.videoWidth = vw;
                node.videoHeight = vh;
                let frameCb = null;
                let nextHandle = 1;
                node.play = async () => {};
                node.requestVideoFrameCallback = (cb) => {
                    frameCb = cb;
                    const id = nextHandle++;
                    const t = setTimeout(() => {
                        timers.delete(t);
                        if (frameCb === cb) {
                            fakeNow += 120;
                            cb(fakeNow);
                        }
                    }, 1);
                    timers.add(t);
                    return id;
                };
                node.cancelVideoFrameCallback = () => {
                    frameCb = null;
                };
            }
            return node;
        };

        const findInTree = (root, predicate) => {
            if (!root || typeof root !== 'object') return null;
            if (predicate(root)) return root;
            for (const child of root.children || []) {
                const hit = findInTree(child, predicate);
                if (hit) return hit;
            }
            return null;
        };

        const docEl = makeNode('html');
        docEl.scrollHeight = scrollHeight;
        const body = makeNode('body');
        body.scrollHeight = scrollHeight;
        const track = {
            readyState: 'live',
            getSettings: () => ({ displaySurface: 'browser' }),
            stop: () => {}
        };
        const stream = { getVideoTracks: () => [track], getTracks: () => [track] };

        let clipDone = null;
        const clipWritten = new Promise((resolve) => {
            clipDone = resolve;
        });

        const sandbox = {
            innerWidth: vw,
            innerHeight: vh,
            devicePixelRatio: 1,
            isSecureContext: true,
            scrollX: 0,
            scrollY: 0,
            scrollTo: (x, y) => {
                sandbox.scrollX = x;
                sandbox.scrollY = Math.min(y, Math.max(0, scrollHeight - vh));
            },
            addEventListener: () => {},
            removeEventListener: () => {},
            sessionStorage: { getItem: () => null, setItem: () => {} },
            document: {
                body,
                documentElement: docEl,
                createElement: (tag) => makeNode(tag),
                createElementNS: (_ns, tag) => makeNode(tag),
                querySelectorAll: () => [],
                addEventListener: () => {}
            },
            MutationObserver: class {
                observe() {}
                disconnect() {}
            },
            navigator: {
                userAgent: 'TestBrowser/1.0',
                vendor: 'Google Inc.',
                mediaDevices: { getDisplayMedia: async () => stream },
                clipboard: {
                    write:
                        clipboardWrite ||
                        (async (items) => {
                            clipboardResult = await items[0].map['image/png'];
                            clipDone();
                        })
                }
            },
            location: { href: 'https://www.example.com/checkout/confirm' },
            performance: { now: () => fakeNow },
            CSSStyleSheet: class {
                replaceSync() {}
            },
            ResizeObserver: class {
                observe() {}
                disconnect() {}
            },
            ClipboardItem: class {
                constructor(map) {
                    this.map = map;
                }
            },
            URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
            requestAnimationFrame: (cb) => {
                const t = setTimeout(() => {
                    timers.delete(t);
                    fakeNow += 16;
                    cb(fakeNow);
                }, 0);
                timers.add(t);
            },
            setTimeout: (fn, ms) => {
                const t = setTimeout(
                    () => {
                        timers.delete(t);
                        fakeNow += Math.max(16, ms || 0);
                        fn();
                    },
                    Math.min(ms || 0, 5)
                );
                timers.add(t);
                return t;
            },
            clearTimeout: (t) => {
                clearTimeout(t);
                timers.delete(t);
            },
            setInterval: (fn, ms) => {
                const id = setInterval(fn, ms);
                intervals.add(id);
                return id;
            },
            clearInterval: (id) => {
                clearInterval(id);
                intervals.delete(id);
            },
            Date,
            Math,
            Object,
            Array,
            String,
            Number,
            Promise,
            Error,
            JSON,
            isFinite
        };
        sandbox.window = sandbox;
        sandbox.top = sandbox;

        try {
            vm.runInNewContext(scriptText(inject(DOC, 'http://proxy.example.com:8080')), sandbox);
            const host = docEl.children.find((n) => n.tagName === 'CHECKOUT-PROXY-EVIDENCE');
            const checkbox = findInTree(host.shadow, (n) => n.tagName === 'INPUT');
            const labelPrefix = full ? 'Scroll screenshot' : 'Screenshot';
            const shotBtn = findInTree(
                host.shadow,
                (n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label')?.startsWith(labelPrefix)
            );
            const statusEl = findInTree(host.shadow, (n) => n.className.startsWith('status'));

            checkbox.checked = download;
            shotBtn.click();

            // Wait until runCapture finishes (shotBtn re-enabled in finally).
            for (let i = 0; i < 200 && shotBtn.disabled; i++) {
                await new Promise((r) => setTimeout(r, 5));
            }
            if (!download) await Promise.race([clipWritten, new Promise((r) => setTimeout(r, 50))]);

            const encodedCanvases = canvases.filter((c) => c.blobs.length > 0);
            return { encodedCanvases, downloads, clipboardResult, status: statusEl.textContent };
        } finally {
            timers.forEach((t) => clearTimeout(t));
            intervals.forEach((id) => clearInterval(id));
        }
    };

    test('clipboard PNG over 2MB scales only the page area and redraws a sharp header with divider inside header', async () => {
        const { encodedCanvases, clipboardResult, status } = await runToolbarCapture({
            vw: 1440,
            vh: 900,
            download: false,
            blobSize: ({ width, height }) => Math.round(width * height * 3)
        });

        expect(encodedCanvases.length).toBeGreaterThanOrEqual(2);
        const orig = encodedCanvases[0];
        const final = encodedCanvases[encodedCanvases.length - 1];

        // Every attempt uses PNG with no JPEG quality argument.
        for (const rec of encodedCanvases) {
            expect(rec.blobs[0].type).toBe('image/png');
            expect(rec.blobs[0].quality).toBeUndefined();
        }
        expect(clipboardResult.size).toBeLessThanOrEqual(MAX_BYTES);
        expect(status).toMatch(/^Copied to clipboard\. \(reduced to \d+% to stay within 2MB\)$/);

        // Divider fillRect sits strictly inside [0, headerH), never bleeding into the page area.
        const origHeaderH = orig.initialHeight - 900;
        const origDivider = orig.fillRects.find((r) => r.fillStyle === '#dee2e6');
        expect(origDivider.y + origDivider.h).toBe(origHeaderH);

        // Scaled canvas crops ONLY the page slice [origHeaderH, origHeight) and draws fresh crisp header text.
        const drawCall = final.drawImages[0];
        expect(drawCall[1]).toBe(0);
        expect(drawCall[2]).toBe(origHeaderH);
        expect(drawCall[3]).toBe(1440);
        expect(drawCall[4]).toBe(900);
        expect(final.texts.length).toBeGreaterThanOrEqual(4);
        const fontPx = Number(/(\d+)px/.exec(final.texts[0].font)[1]);
        expect(fontPx).toBeGreaterThanOrEqual(14);
        expect(drawCall[6]).toBe(final.initialHeight - drawCall[8]);
    });

    test('download mode always encodes JPEG at quality 0.8 and redraws a sharp header when scaled down', async () => {
        const { encodedCanvases, downloads, status } = await runToolbarCapture({
            vw: 1440,
            vh: 900,
            download: true,
            blobSize: ({ width, height }) => Math.round(width * height * 3)
        });

        expect(encodedCanvases.length).toBeGreaterThanOrEqual(2);
        for (const rec of encodedCanvases) {
            expect(rec.blobs[0].type).toBe('image/jpeg');
            expect(rec.blobs[0].quality).toBe(0.8);
        }
        expect(downloads).toHaveLength(1);
        expect(downloads[0].download).toMatch(/^evidence_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.jpg$/);
        expect(status).toMatch(/^Downloaded evidence_.*\.jpg \(reduced to \d+% to stay within 2MB\)$/);

        const final = encodedCanvases[encodedCanvases.length - 1];
        expect(final.blobs[0].size).toBeLessThanOrEqual(MAX_BYTES);
        expect(final.texts.length).toBeGreaterThanOrEqual(4);
    });

    test('narrow-width fallback keeps canvas width >= 480px while still scaling and centering the page screenshot', async () => {
        const { encodedCanvases, clipboardResult } = await runToolbarCapture({
            vw: 1200,
            vh: 900,
            download: false,
            // Force heavy scaling until scaled page width drops below 480px (~300px)
            blobSize: ({ width, height }) => {
                // Simulate page-dominant PNG size: white sidebars cost ~0 bytes
                const approxPageArea = Math.min(width, 1200) * Math.max(1, height - 100);
                return approxPageArea > 120000 ? Math.round(approxPageArea * 25) : 1000000;
            }
        });

        expect(clipboardResult.size).toBeLessThanOrEqual(MAX_BYTES);
        const final = encodedCanvases[encodedCanvases.length - 1];
        const [, , , , , dx, , dw] = final.drawImages[0];
        expect(dw).toBeLessThan(480);
        expect(final.initialWidth).toBe(480);
        expect(dx).toBe((480 - dw) >> 1);
        expect(final.texts.length).toBeGreaterThanOrEqual(4);
    });

    test('narrow original viewport (< 480px) never widens beyond original width when scaled down', async () => {
        const { encodedCanvases, clipboardResult } = await runToolbarCapture({
            vw: 360,
            vh: 800,
            download: false,
            blobSize: ({ height }) => (height > 650 ? MAX_BYTES * 3 : 1000000)
        });

        expect(clipboardResult.size).toBeLessThanOrEqual(MAX_BYTES);
        const final = encodedCanvases[encodedCanvases.length - 1];
        const [, , , , , dx, , dw] = final.drawImages[0];
        expect(dw).toBeLessThan(360);
        expect(final.initialWidth).toBe(360);
        expect(dx).toBe((360 - dw) >> 1);
    });

    test('scroll screenshot (captureFull) uses makeFramed and redraws header sharply when JPEG 0.8 exceeds 2MB', async () => {
        const { encodedCanvases, downloads, status } = await runToolbarCapture({
            vw: 1440,
            vh: 900,
            scrollHeight: 2700,
            full: true,
            download: true,
            blobSize: ({ width, height }) => Math.round(width * height * 1.2)
        });

        expect(encodedCanvases.length).toBeGreaterThanOrEqual(2);
        const orig = encodedCanvases[0];
        const origHeaderH = orig.initialHeight - 2700;
        expect(orig.drawImages).toHaveLength(3);
        expect(orig.drawImages[0][6]).toBe(origHeaderH);

        const final = encodedCanvases[encodedCanvases.length - 1];
        expect(final.blobs[0].type).toBe('image/jpeg');
        expect(final.blobs[0].quality).toBe(0.8);
        expect(final.blobs[0].size).toBeLessThanOrEqual(MAX_BYTES);
        expect(final.drawImages[0][2]).toBe(origHeaderH);
        expect(final.drawImages[0][4]).toBe(2700);
        expect(final.texts.length).toBeGreaterThanOrEqual(4);
        expect(downloads).toHaveLength(1);
        expect(status).toMatch(/^Downloaded evidence_.*\.jpg \(reduced to \d+% to stay within 2MB\)$/);
    });

    test('clipboard write rejection surfaces failed:<native err.message> in status', async () => {
        const { status } = await runToolbarCapture({
            vw: 800,
            vh: 600,
            download: false,
            blobSize: () => 50000,
            clipboardWrite: async () => {
                throw new Error('Document is not focused.');
            }
        });

        expect(status).toBe('failed:Document is not focused.');
    });
});
