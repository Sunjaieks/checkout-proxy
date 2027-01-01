/**
 * Tests for the AI/MCP config helpers in sharedUtil, which read/validate the
 * `ai` field inside `globalSettings`. `ai` holds the MCP server settings
 * (`mcpEnabled`, `mcpPort`) plus the AI Desktop launcher settings (`guiCommand`,
 * `guiPort`).
 */

const {
    getMcpServerSettings,
    isMcpServerSettingsChanged,
    getAiGuiSettings,
    checkAiSettings,
    checkGlobalSettings,
    checkConfig,
    checkProfile,
    checkWildcardForFixedRule,
    decodeUrlEucJpText,
    buildCurlCommandFromEntry,
    profileMoveTarget,
    movedIndex,
    resolveProfileIndex
} = require('../sharedUtil.js');
const {
    createHackFunction,
    EVIDENCE_TOOLBAR_HACK,
    extractHackFunctionNameFromSource,
    getReusableHackFunctions,
    hackFunctionName,
    markWithBodyHack,
    WITH_BODY_HACK
} = require('../sharedUtil.js');
const { MCP_DEFAULT_HOST } = require('../../constant/constant.js');

describe('checkProfile decorator', () => {
    test('accepts a missing decorator and any string (including UTF-8 icons)', () => {
        expect(() => checkProfile({ name: 'p' })).not.toThrow();
        expect(checkProfile({ name: 'p', decorator: '🔥' }).decorator).toBe('🔥');
        expect(() => checkProfile({ name: 'p', decorator: '' })).not.toThrow();
    });

    test('rejects a non-string decorator', () => {
        expect(() => checkProfile({ name: 'p', decorator: 123 })).toThrow(/decorator/);
        expect(() => checkProfile({ name: 'p', decorator: {} })).toThrow(/decorator/);
    });
});

describe('getMcpServerSettings (reads from globalSettings.ai)', () => {
    test('reads explicit mcpEnabled/mcpPort and always returns the loopback host', () => {
        expect(getMcpServerSettings({ globalSettings: { ai: { mcpEnabled: true, mcpPort: 9000 } } })).toEqual({
            enabled: true,
            port: 9000,
            host: MCP_DEFAULT_HOST
        });
    });

    test('defaults enabled to false unless mcpEnabled is explicitly true', () => {
        expect(getMcpServerSettings({ globalSettings: { ai: {} } }).enabled).toBe(false);
        expect(getMcpServerSettings({ globalSettings: { ai: { mcpEnabled: 'true' } } }).enabled).toBe(false);
        expect(getMcpServerSettings({ globalSettings: { ai: { mcpEnabled: false } } }).enabled).toBe(false);
        expect(getMcpServerSettings({ globalSettings: { ai: { mcpEnabled: true } } }).enabled).toBe(true);
    });

    test('falls back to disabled loopback defaults when globalSettings/ai is missing', () => {
        expect(getMcpServerSettings({}).enabled).toBe(false);
        expect(getMcpServerSettings(undefined)).toEqual({ enabled: false, port: undefined, host: MCP_DEFAULT_HOST });
        // The old `mcpServer` location is intentionally ignored now.
        expect(getMcpServerSettings({ globalSettings: { mcpServer: { enabled: true, port: 9000 } } }).enabled).toBe(false);
    });
});

describe('isMcpServerSettingsChanged (gates rebinding the MCP server)', () => {
    const base = { enabled: true, port: 18888, host: MCP_DEFAULT_HOST };

    test('reports no change for identical settings, so an unrelated save leaves the server alone', () => {
        expect(isMcpServerSettingsChanged(base, { ...base })).toBe(false);
    });

    test('a profile-only edit does not change the MCP settings derived from the config', () => {
        // What `manage_profile` does: the same globalSettings, a different profile array.
        const before = { globalSettings: { ai: { mcpEnabled: true, mcpPort: 18888 } }, profile: [{ name: 'a' }] };
        const after = { ...before, profile: [{ name: 'a' }, { name: 'b' }] };
        expect(isMcpServerSettingsChanged(getMcpServerSettings(before), getMcpServerSettings(after))).toBe(false);
    });

    test('reports a change when enabled, port or host differs', () => {
        expect(isMcpServerSettingsChanged(base, { ...base, enabled: false })).toBe(true);
        expect(isMcpServerSettingsChanged(base, { ...base, port: 18889 })).toBe(true);
        expect(isMcpServerSettingsChanged(base, { ...base, host: '0.0.0.0' })).toBe(true);
    });

    test('treats a never-configured server as changed so the first apply always binds', () => {
        expect(isMcpServerSettingsChanged(null, base)).toBe(true);
        expect(isMcpServerSettingsChanged(undefined, base)).toBe(true);
        expect(isMcpServerSettingsChanged(base, undefined)).toBe(true);
    });
});

describe('getAiGuiSettings (reads from globalSettings.ai)', () => {
    test('trims guiCommand (may carry an inline env prefix) and reads the integer guiPort', () => {
        expect(
            getAiGuiSettings({
                globalSettings: { ai: { guiCommand: '  SERVER_PORT=18887 cloudcli ', guiPort: 18887 } }
            })
        ).toEqual({ command: 'SERVER_PORT=18887 cloudcli', port: 18887 });
    });

    test('returns empty command and undefined port when ai is missing', () => {
        expect(getAiGuiSettings({})).toEqual({ command: '', port: undefined });
        expect(getAiGuiSettings(undefined)).toEqual({ command: '', port: undefined });
    });
});

describe('checkAiSettings', () => {
    test('accepts absence and well-formed objects', () => {
        expect(checkAiSettings(undefined)).toBeUndefined();
        expect(checkAiSettings(null)).toBeNull();
        expect(() => checkAiSettings({ mcpEnabled: true, mcpPort: 18888, guiCommand: 'cloudcli', guiPort: 18887 })).not.toThrow();
        expect(() => checkAiSettings({})).not.toThrow();
    });

    test('rejects malformed mcpEnabled/mcpPort', () => {
        expect(() => checkAiSettings({ mcpEnabled: 'yes' })).toThrow(/mcpEnabled/);
        expect(() => checkAiSettings({ mcpPort: 0 })).toThrow(/mcpPort/);
        expect(() => checkAiSettings({ mcpPort: 65536 })).toThrow(/mcpPort/);
        expect(() => checkAiSettings([])).toThrow(/Must be an object/);
    });

    test('rejects malformed guiCommand/guiPort', () => {
        expect(() => checkAiSettings({ guiCommand: 123 })).toThrow(/guiCommand/);
        expect(() => checkAiSettings({ guiPort: 0 })).toThrow(/guiPort/);
        expect(() => checkAiSettings({ guiPort: 70000 })).toThrow(/guiPort/);
        expect(() => checkAiSettings({ guiPort: 'x' })).toThrow(/guiPort/);
    });

    test('accepts empty guiCommand/guiPort (AI Desktop unconfigured by default)', () => {
        expect(() => checkAiSettings({ guiCommand: '', guiPort: '' })).not.toThrow();
    });
});

describe('checkGlobalSettings validates the nested ai', () => {
    test('throws on an invalid ai inside globalSettings', () => {
        expect(() => checkGlobalSettings({ ai: { mcpEnabled: 'nope' } })).toThrow(/mcpEnabled/);
        expect(() => checkGlobalSettings({ ai: { mcpPort: -1 } })).toThrow(/mcpPort/);
        expect(() => checkGlobalSettings({ ai: { guiPort: -1 } })).toThrow(/guiPort/);
    });

    test('accepts globalSettings with a valid ai', () => {
        expect(() =>
            checkGlobalSettings({ ai: { mcpEnabled: true, mcpPort: 12345, guiCommand: 'cloudcli', guiPort: 18887 } })
        ).not.toThrow();
        expect(() => checkGlobalSettings({})).not.toThrow();
    });
});

describe('checkConfig with ai under globalSettings', () => {
    const baseConfig = {
        appPort: [18881],
        profile: [{ name: 'p', proxy: {} }],
        globalSettings: { ai: { mcpEnabled: true, mcpPort: 18888, guiCommand: 'cloudcli', guiPort: 18887 } }
    };

    test('passes for a valid nested ai', () => {
        const out = checkConfig(JSON.stringify(baseConfig));
        expect(out.globalSettings.ai).toEqual({
            mcpEnabled: true,
            mcpPort: 18888,
            guiCommand: 'cloudcli',
            guiPort: 18887
        });
    });

    test('throws when the nested ai mcpPort is invalid', () => {
        const bad = { ...baseConfig, globalSettings: { ai: { mcpPort: 70000 } } };
        expect(() => checkConfig(JSON.stringify(bad))).toThrow(/mcpPort/);
    });
});

describe('profileMoveTarget', () => {
    test('wraps around', () => {
        expect(profileMoveTarget(0, -1, 4)).toBe(3);
        expect(profileMoveTarget(3, 1, 4)).toBe(0);
        expect(profileMoveTarget(1, 1, 4)).toBe(2);
        expect(profileMoveTarget(2, -1, 4)).toBe(1);
    });
    test('returns -1 for invalid input', () => {
        for (const args of [
            [0, 1, 1],
            [4, 1, 4],
            [-1, 1, 4],
            [1, 2, 4],
            [1, 1.5, 4],
            [1.5, 1, 4]
        ]) {
            expect(profileMoveTarget(...args)).toBe(-1);
        }
    });
});

describe('movedIndex', () => {
    test('leaves -1 and out-of-range indexes unchanged', () => {
        expect(movedIndex(-1, 0, 2)).toBe(-1);
        expect(movedIndex(-9, 2, 0)).toBe(-9);
    });
    test('matches splice semantics for every from/to pair', () => {
        for (let n = 2; n <= 5; n++) {
            for (let from = 0; from < n; from++) {
                for (let to = 0; to < n; to++) {
                    const arr = Array.from({ length: n }, (_, k) => k);
                    const [item] = arr.splice(from, 1);
                    arr.splice(to, 0, item);
                    for (let k = 0; k < n; k++) {
                        expect(arr[movedIndex(k, from, to)]).toBe(k);
                    }
                }
            }
        }
    });
});

describe('resolveProfileIndex', () => {
    const list = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
    test('keeps the index while the profile is still there', () => {
        expect(resolveProfileIndex(list, 1, 'b')).toBe(1);
    });
    test('follows the profile by name after it moved', () => {
        expect(resolveProfileIndex([{ name: 'b' }, { name: 'a' }, { name: 'c' }], 1, 'b')).toBe(0);
    });
    test('returns -2 (invalid) when the profile is gone', () => {
        expect(resolveProfileIndex([{ name: 'a' }, { name: 'c' }], 1, 'b')).toBe(-2);
    });
    test('Direct Connect and unknown names pass through unchanged', () => {
        expect(resolveProfileIndex(list, -1, undefined)).toBe(-1);
        expect(resolveProfileIndex(list, 7, undefined)).toBe(7);
    });
});

describe('checkConfig with reusableHackFunctions', () => {
    const baseConfig = {
        appPort: [18881],
        profile: [{ name: 'p', proxy: {} }]
    };

    test('accepts valid v4 reusableHackFunctions and omitted reusableHackFunctions', () => {
        const valid = {
            ...baseConfig,
            reusableHackFunctions: {
                functions: [
                    {
                        name: 'myHack',
                        description: '/** doc */',
                        body: 'a=>req=>req;',
                        options: { useBody: true }
                    },
                    {
                        name: 'noDocHack',
                        description: '',
                        body: '()=>req=>req;',
                        options: { useBody: false }
                    }
                ]
            }
        };
        expect(() => checkConfig(JSON.stringify(baseConfig))).not.toThrow();
        expect(checkConfig(JSON.stringify(valid)).reusableHackFunctions).toEqual(valid.reusableHackFunctions);
    });

    test.each([
        ['legacy v3 object map', { legacyFn: ['', 'a=>b=>b'] }, /Invalid reusableHackFunctions/],
        ['array root', [], /Invalid reusableHackFunctions/],
        ['non-array functions', { functions: {} }, /Invalid reusableHackFunctions/],
        [
            'duplicate function names',
            {
                functions: [
                    { name: 'dup', description: '', body: '()=>x=>x', options: { useBody: false } },
                    { name: 'dup', description: '', body: '()=>x=>x', options: { useBody: true } }
                ]
            },
            /Duplicate hack function name "dup"/
        ],
        [
            '__-prefixed sample name',
            { functions: [{ name: '__hackRequestSample', description: '', body: '()=>x=>x', options: { useBody: false } }] },
            /Must not start with "__"/
        ],
        [
            'non-boolean options.useBody',
            { functions: [{ name: 'fn', description: '', body: '()=>x=>x', options: { useBody: 'true' } }] },
            /useBody.*boolean/
        ],
        [
            'empty body',
            { functions: [{ name: 'fn', description: '', body: '  ', options: { useBody: false } }] },
            /body.*non-empty string/
        ]
    ])('rejects %s', (_label, reusableHackFunctions, error) => {
        expect(() => checkConfig(JSON.stringify({ ...baseConfig, reusableHackFunctions }))).toThrow(error);
    });
});

describe('extractHackFunctionNameFromSource', () => {
    test('extracts name after JSDoc, multiple line comments, or no comment', () => {
        expect(extractHackFunctionNameFromSource('/**\n * doc\n */\nconst myHack = (a) => (req) => req;')).toBe('myHack');
        expect(extractHackFunctionNameFromSource('// line 1\n// line 2\nconst $fn_2 = () => (req) => {')).toBe('$fn_2');
        expect(extractHackFunctionNameFromSource('const plain = () => (req) => req;')).toBe('plain');
    });

    test('returns empty string when declaration is missing or comment is unterminated', () => {
        expect(extractHackFunctionNameFromSource('')).toBe('');
        expect(extractHackFunctionNameFromSource('/* unterminated\nconst a = () => {}')).toBe('');
        expect(extractHackFunctionNameFromSource('function legacy() {}')).toBe('');
    });
});

describe('createHackFunction: options.useBody', () => {
    const shared = (opts) => opts;
    const env = getReusableHackFunctions({
        functions: [
            {
                name: 'rewriteHtml',
                description: '',
                body: '(suffix) => (opts) => ({ ...opts, body: opts.body + suffix })',
                options: { useBody: true }
            },
            {
                name: 'legacyBody',
                description: '',
                body: '() => (opts) => opts',
                options: { useBody: false }
            },
            {
                name: 'headerOnly',
                description: '',
                body: '() => (opts) => opts',
                options: { useBody: false }
            }
        ]
    });

    test('the name is the leading identifier of the call', () => {
        expect(hackFunctionName("  editBody('x', 1)")).toBe('editBody');
        expect(hackFunctionName('$fn_2()')).toBe('$fn_2');
        expect(hackFunctionName('')).toBe('');
    });

    test('only a function with options.useBody: true is marked (independent of "Body" suffix), and it still runs', () => {
        const [rewrite, legacyBody, header, empty] = createHackFunction(env, [
            "rewriteHtml('!')",
            'legacyBody()',
            'headerOnly()',
            ' '
        ]);
        expect(rewrite[WITH_BODY_HACK]).toBe(true);
        expect(rewrite({ body: 'a' }).body).toBe('a!');
        expect(legacyBody[WITH_BODY_HACK]).toBeUndefined();
        expect(header[WITH_BODY_HACK]).toBeUndefined();
        expect(empty({ a: 1 })).toEqual({ a: 1 });
        expect(empty[WITH_BODY_HACK]).toBeUndefined();
    });

    test('the Evidence Mode toolbar called by its name is marked as useBody and as the toolbar', () => {
        const toolbarEnv = {
            injectEvidenceToolbarToBody: markWithBodyHack(() => (opts, res) => res),
            otherWithBody: markWithBodyHack(() => shared)
        };
        const [toolbar, other] = createHackFunction(toolbarEnv, ['injectEvidenceToolbarToBody()', 'otherWithBody()']);
        expect(toolbar[WITH_BODY_HACK]).toBe(true);
        expect(toolbar[EVIDENCE_TOOLBAR_HACK]).toBe(true);
        expect(other[WITH_BODY_HACK]).toBe(true);
        expect(other[EVIDENCE_TOOLBAR_HACK]).toBeUndefined();
    });

    test('marking wraps the inner function instead of tagging a function that may be shared', () => {
        const sharedEnv = { sharedWithBody: markWithBodyHack(() => shared) };
        const [marked] = createHackFunction(sharedEnv, ['sharedWithBody()']);
        expect(marked).not.toBe(shared);
        expect(shared[WITH_BODY_HACK]).toBeUndefined();
    });

    test('getReusableHackFunctions gracefully returns an empty object for outdated/missing shapes', () => {
        expect(getReusableHackFunctions(null)).toEqual({});
        expect(getReusableHackFunctions({})).toEqual({});
        expect(getReusableHackFunctions({ legacyKey: ['', 'a=>b=>b'] })).toEqual({});
    });
});

describe('checkWildcardForFixedRule (fixed-rule wildcards and port constraints)', () => {
    test.each([
        'example.com',
        '*.example.com',
        'api.*',
        '*internal*',
        '*',
        'example.com:443',
        '*.example.com:8443',
        'api.*:8080',
        'api.*:{{port}}',
        '*.example.com:{{proxyPort}}',
        'example.com:{{port}}',
        '[::1]',
        '[::1]:8080',
        '[::1]:{{port}}'
    ])('accepts valid fixed rule key %p', (key) => {
        expect(() => checkWildcardForFixedRule({ httpsFixedRule: { [key]: {} } }, 'p')).not.toThrow();
    });

    test.each([
        ['port wildcard on exact host', 'example.com:*', /cannot use wildcards/i],
        ['port wildcard on wildcard host', 'api.*:*', /cannot use wildcards/i],
        ['port wildcard on IPv6 host', '[::1]:*', /cannot use wildcards/i],
        ['partial port wildcard', 'example.com:80*', /cannot use wildcards/i],
        ['empty port after colon', 'example.com:', /Invalid port/],
        ['zero port', 'example.com:0', /Invalid port/],
        ['out-of-range port', 'example.com:65536', /Invalid port/],
        ['non-numeric port', 'example.com:abc', /Invalid port/],
        ['mid-domain wildcard', 'a.*.com', /Wildcards must be placed at the start or end/],
        ['mid-domain wildcard with port', 'a.*.com:8080', /Wildcards must be placed at the start or end/],
        ['malformed IPv6 bracket', '[::1', /Invalid IPv6/]
    ])('rejects %s (%p)', (_label, key, errorPattern) => {
        expect(() => checkWildcardForFixedRule({ httpFixedRule: { [key]: {} } }, 'p')).toThrow(errorPattern);
    });

    test('rejects unreplaced port placeholders when allowPortPlaceholder is false', () => {
        expect(() =>
            checkWildcardForFixedRule({ httpsFixedRule: { 'api.*:{{port}}': {} } }, 'p', { allowPortPlaceholder: false })
        ).toThrow(/Invalid port/);
    });
});

describe('decodeUrlEucJpText', () => {
    const { createMultibyteDecoder } = require('@exodus/bytes/multi-byte.js');
    const eucJpDecoder = createMultibyteDecoder('euc-jp', true);

    test('decodes EUC-JP percent-encoded runs without corrupting literal Japanese/Chinese characters', () => {
        expect(decodeUrlEucJpText('%A5%C6%A5%B9%A5%C8', eucJpDecoder)).toBe('テスト');
        expect(decodeUrlEucJpText('title=テスト&cn=中文&q=%A5%C6%A5%B9%A5%C8', eucJpDecoder)).toBe(
            'title=テスト&cn=中文&q=テスト'
        );
        expect(decodeUrlEucJpText('100%25%20ok%ZZ%', eucJpDecoder)).toBe('100% ok%ZZ%');
    });
});

describe('buildCurlCommandFromEntry', () => {
    test('brackets IPv6 hosts, respects explicit http/1.1 on port 443, strips Content-Encoding, and strips Body modification ignored banner', () => {
        const ipv6Cmd = buildCurlCommandFromEntry(
            {
                method: 'POST',
                host: '::1',
                port: 8080,
                path: '/api',
                protocol: 'http/1.1',
                reqHeaders: {
                    'Content-Type': 'application/json',
                    'Content-Encoding': 'gzip',
                    'Accept-Encoding': 'gzip, br',
                    'Content-Length': '12'
                }
            },
            '{"ok":true}'
        );
        expect(ipv6Cmd).toContain("'http://[::1]:8080/api'");
        expect(ipv6Cmd).not.toMatch(/Content-Encoding/i);
        expect(ipv6Cmd).not.toMatch(/Accept-Encoding/i);
        expect(ipv6Cmd).not.toMatch(/Content-Length/i);
        expect(ipv6Cmd).toContain(`--data-raw '{"ok":true}'`);

        const http443Cmd = buildCurlCommandFromEntry(
            {
                method: 'GET',
                host: 'example.com',
                port: 443,
                path: '/plain',
                protocol: 'http/1.1',
                reqHeaders: {}
            },
            ''
        );
        expect(http443Cmd).toContain("'http://example.com:443/plain'");
        expect(http443Cmd).not.toContain('--data-raw');

        const httpsDefaultCmd = buildCurlCommandFromEntry(
            {
                method: 'POST',
                host: 'example.com',
                port: 443,
                path: '/secure',
                protocol: '',
                reqHeaders: {}
            },
            '[Checkout-Proxy]Body modification ignored: raw body is over 8mb. The original body was forwarded untouched, shown below:\n\n{"a":1}'
        );
        expect(httpsDefaultCmd).toContain("'https://example.com/secure'");
        expect(httpsDefaultCmd).toContain(`--data-raw '{"a":1}'`);

        const passthroughCmd = buildCurlCommandFromEntry(
            { method: 'POST', host: 'example.com', port: 80, path: '/bin', protocol: 'http/1.1', reqHeaders: {} },
            '[Checkout-Proxy]Unsupported content-type(image/png)...'
        );
        expect(passthroughCmd).toContain(`--data-raw '[Checkout-Proxy]Unsupported content-type(image/png)...'`);
    });
});
