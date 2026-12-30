import {
    EVIDENCE_HACK_FUNCTION_NAME,
    MCP_DEFAULT_HOST,
    MCP_DEFAULT_PORT,
    STANDARD_LIGHTNESS,
    STANDARD_SATURATION,
    USE_NO_AGENT
} from '../constant/constant';

export const gethostUsingProxy = (profile) => profile?.proxy?.hostUsingProxy || [];
export const gethostBypassProxy = (profile) => profile?.proxy?.hostBypassProxy || [];
export const gethttpFixedRule = (profile) => profile?.proxy?.httpFixedRule || Object.create(null);
export const gethttpsFixedRule = (profile) => profile?.proxy?.httpsFixedRule || Object.create(null);
export const isRelativePath = (u) => typeof u === 'string' && u.startsWith('/');
export const escapeHtml = (str) => {
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
};
export const once = (fn) => {
    let called = false;
    return (...args) => {
        if (called) return;
        called = true;
        return fn(...args);
    };
};
export const nextTick = (cb, ...args) => {
    if (typeof cb !== 'function') return;
    process.nextTick(() => cb(...args));
};
export const isHttp = (url) => {
    const rawUrl = url?.toLowerCase() || '';
    return rawUrl.startsWith('http://') || rawUrl.startsWith('https://');
};

/**
 * Parse an HTTP/HTTPS URL into its connection components (`protocol`, `host`, `port`, credentials).
 * Strips surrounding brackets from IPv6 hostnames so `host` can be passed directly to `net.connect` / `net.isIP`,
 * and fills in the default port (`'80'` for HTTP, `'443'` for HTTPS) when omitted.
 *
 * @param {string} url - Full URL string to parse.
 * @returns {{ protocol: string, host: string, port: string, username: string, password: string } | null}
 *   Parsed URL components, or `null` when `url` is empty or malformed.
 *
 * @example
 * getUrlFactor('https://user:pass@api.example.com/v1')
 * // => { protocol: 'https', host: 'api.example.com', port: '443', username: 'user', password: 'pass' }
 *
 * getUrlFactor('http://[::1]:8080/health')
 * // => { protocol: 'http', host: '::1', port: '8080', username: '', password: '' }
 *
 * getUrlFactor('not-a-valid-url')
 * // => null
 */
export const getUrlFactor = (url) => {
    try {
        if (!url) return null;
        const urlObj = new URL(url);
        if (!urlObj.hostname || !urlObj.protocol) return null;
        return {
            protocol: urlObj.protocol.slice(0, -1),
            host: urlObj.hostname.replace(/^\[|\]$/g, ''),
            port: urlObj.port || (urlObj.protocol === 'https:' ? '443' : '80'),
            username: urlObj.username,
            password: urlObj.password
        };
    } catch (e) {
        return null;
    }
};

/**
 * Split a fixed-rule key into `[hostRule, portRule]`, safely handling bracketed IPv6 literals
 * without confusing the colons inside an IPv6 address for a port separator.
 *
 * @param {string} key - Rule key from `httpFixedRule` or `httpsFixedRule`.
 * @returns {[string, string | undefined]} Tuple of `[unbracketedHost, portOrUndefined]`.
 *
 * @example
 * splitRuleHostPort('*.example.com:443') // => ['*.example.com', '443']
 * splitRuleHostPort('example.com')       // => ['example.com', undefined]
 * splitRuleHostPort('[::1]:8080')        // => ['::1', '8080']
 * splitRuleHostPort('[2001:db8::1]')     // => ['2001:db8::1', undefined]
 * splitRuleHostPort('')                  // => ['', undefined]
 */
export const splitRuleHostPort = (key) => {
    if (!key) return ['', undefined];
    if (key.startsWith('[')) {
        const closeIdx = key.indexOf(']');
        if (closeIdx > 0) {
            const hostRule = key.slice(1, closeIdx);
            const portRule = key[closeIdx + 1] === ':' ? key.slice(closeIdx + 2) : undefined;
            return [hostRule, portRule];
        }
    }
    const colonIdx = key.indexOf(':');
    if (colonIdx === -1) return [key, undefined];
    return [key.slice(0, colonIdx), key.slice(colonIdx + 1)];
};

/**
 * Compile a host wildcard pattern (supporting leading `*` and/or trailing `*`) into a numeric
 * match mode and stripped substring so hot-path request routing avoids repeated string slicing.
 *
 * Modes:
 * - `0`: exact match (`host === sub`)
 * - `1`: suffix match (`host.endsWith(sub)`, from leading `*`)
 * - `2`: prefix match (`host.startsWith(sub)`, from trailing `*`)
 * - `3`: substring match (`host.includes(sub)`, from `*...*`)
 *
 * @param {string} hostRule - Host pattern from rule key or proxy host list.
 * @returns {{ mode: 0 | 1 | 2 | 3, sub: string }} Compiled pattern descriptor.
 *
 * @example
 * compileWildcardPattern('api.example.com') // => { mode: 0, sub: 'api.example.com' }
 * compileWildcardPattern('*.example.com')   // => { mode: 1, sub: '.example.com' }
 * compileWildcardPattern('api.*')           // => { mode: 2, sub: 'api.' }
 * compileWildcardPattern('*internal*')      // => { mode: 3, sub: 'internal' }
 */
const compileWildcardPattern = (hostRule) => {
    let sub = hostRule;
    let matchEnd = false;
    let matchStart = false;
    if (hostRule.startsWith('*')) {
        sub = sub.slice(1);
        matchEnd = true;
    }
    if (hostRule.endsWith('*')) {
        sub = sub.slice(0, -1);
        matchStart = true;
    }
    const mode = matchEnd && matchStart ? 3 : matchEnd ? 1 : matchStart ? 2 : 0;
    return { mode, sub };
};

/**
 * Test a hostname against a descriptor produced by {@link compileWildcardPattern}.
 *
 * @param {string} host - Target hostname (unbracketed, e.g. `'app.example.com'` or `'::1'`).
 * @param {0 | 1 | 2 | 3} mode - Match mode (`0` exact, `1` endsWith, `2` startsWith, `3` includes).
 * @param {string} sub - Stripped pattern literal.
 * @returns {boolean} `true` if `host` satisfies the pattern, otherwise `false`.
 *
 * @example
 * matchCompiledPattern('a.example.com', 1, '.example.com') // => true
 * matchCompiledPattern('example.com',   1, '.example.com') // => false
 * matchCompiledPattern('api.local',     2, 'api.')         // => true
 * matchCompiledPattern('my-corp-svc',   3, 'corp')         // => true
 */
const matchCompiledPattern = (host, mode, sub) => {
    if (mode === 0) return host === sub;
    if (mode === 1) return host.endsWith(sub);
    if (mode === 2) return host.startsWith(sub);
    return host.includes(sub);
};

export const isMatchWildcardRule = (host, port, hostRule, portRule) => {
    if (!host || !hostRule) return false;
    if (portRule && String(port) !== String(portRule)) return false;
    const { mode, sub } = compileWildcardPattern(hostRule);
    return matchCompiledPattern(host, mode, sub);
};
export const getWildcardRule = (ruleObj, host, port) => {
    if (!ruleObj || !host) return undefined;
    return Object.entries(ruleObj).find(([key]) => {
        const [hostRule, portRule] = splitRuleHostPort(key);
        return isMatchWildcardRule(host, port, hostRule, portRule);
    })?.[1];
};

/**
 * Partition a fixed-rule map (`httpFixedRule` or `httpsFixedRule`) into:
 * - `exact`: O(1) `Map` keyed by `"host:port"` for concrete host+port rules (no `*` and explicit port),
 * - `wildcards`: ordered list of wildcard or port-less rules evaluated in declaration order,
 * while pre-computing `getUrlFactor(rule.target)` once per rule.
 *
 * @param {Record<string, { target?: string, [key: string]: any }> | undefined} ruleObj - Raw fixed-rule object.
 * @returns {{
 *   exact: Map<string, { rule: object, urlFactor: ReturnType<typeof getUrlFactor> }>,
 *   wildcards: Array<{ portRule: string | null, mode: 0 | 1 | 2 | 3, sub: string, entry: { rule: object, urlFactor: ReturnType<typeof getUrlFactor> } }>
 * }} Compiled lookup bucket.
 *
 * @example
 * const bucket = compileFixedRuleBucket({
 *     'api.test:80':   { target: 'http://127.0.0.1:3000' },
 *     '[::1]:8080':    { target: 'http://[::1]:18080' },
 *     '*.sub.test:80': { target: 'http://127.0.0.1:4000' }
 * });
 * bucket.exact.get('api.test:80')
 * // => { rule: { target: 'http://127.0.0.1:3000' }, urlFactor: { protocol: 'http', host: '127.0.0.1', port: '3000', username: '', password: '' } }
 * bucket.exact.get('::1:8080')
 * // => { rule: { target: 'http://[::1]:18080' }, urlFactor: { protocol: 'http', host: '::1', port: '18080', username: '', password: '' } }
 * bucket.wildcards
 * // => [{ portRule: '80', mode: 1, sub: '.sub.test', entry: { rule: { target: 'http://127.0.0.1:4000' }, urlFactor: { ... } } }]
 */
const compileFixedRuleBucket = (ruleObj) => {
    const exact = new Map();
    const wildcards = [];
    if (!ruleObj || typeof ruleObj !== 'object') {
        return { exact, wildcards };
    }
    for (const [key, rule] of Object.entries(ruleObj)) {
        const [hostRule, portRule] = splitRuleHostPort(key);
        if (!hostRule) continue;
        const entry = { rule, urlFactor: getUrlFactor(rule?.target) };
        const hasWildcard = hostRule.includes('*') || !portRule;
        if (!hasWildcard) {
            const normalizedKey = `${hostRule}:${portRule}`;
            if (!exact.has(normalizedKey)) {
                exact.set(normalizedKey, entry);
            }
        } else {
            const { mode, sub } = compileWildcardPattern(hostRule);
            wildcards.push({ portRule: portRule ? String(portRule) : null, mode, sub, entry });
        }
    }
    return { exact, wildcards };
};

/**
 * Compile a list of host patterns (`hostUsingProxy` or `hostBypassProxy`) into a fast predicate
 * backed by an O(1) `Set` for exact hosts and pre-compiled descriptors for wildcard entries.
 * Bracketed IPv6 entries such as `"[::1]"` are normalized to `"::1"`.
 *
 * @param {string[] | undefined} list - Array of host strings / wildcard patterns.
 * @returns {(hostname: string) => boolean} Matcher returning `true` when `hostname` matches any entry.
 *
 * @example
 * const matches = compileHostList(['localhost', '[::1]', '*.corp.internal']);
 * matches('localhost')         // => true
 * matches('::1')               // => true
 * matches('git.corp.internal') // => true
 * matches('example.com')       // => false
 * matches('')                  // => false
 */
const compileHostList = (list) => {
    const exact = new Set();
    const wildcards = [];
    if (Array.isArray(list)) {
        for (const item of list) {
            if (!item || typeof item !== 'string') continue;
            const normalized = item.replace(/^\[|\]$/g, '');
            if (!normalized) continue;
            if (!normalized.includes('*')) {
                exact.add(normalized);
            } else {
                wildcards.push(compileWildcardPattern(normalized));
            }
        }
    }
    return (hostname) => {
        if (!hostname) return false;
        if (exact.has(hostname)) return true;
        for (let i = 0; i < wildcards.length; i++) {
            const p = wildcards[i];
            if (matchCompiledPattern(hostname, p.mode, p.sub)) return true;
        }
        return false;
    };
};

const compiledProfileCache = new WeakMap();

/**
 * Pre-compile a profile's HTTP/HTTPS fixed rules, wildcard matchers, target URL factors,
 * and `hostUsingProxy` / `hostBypassProxy` matchers once per profile configuration.
 *
 * Results are cached in a `WeakMap` keyed by `profile` (and invalidated automatically if any of
 * the underlying rule/list object references on `profile.proxy` are replaced), so `profile`
 * carries zero extra enumerable properties when serialized to JSON or sent over IPC.
 *
 * @param {object | null | undefined} profile - Active proxy profile object (`{ name, proxy: { ... } }`).
 * @returns {{
 *   httpRef: object | undefined,
 *   httpsRef: object | undefined,
 *   usingRef: string[] | undefined,
 *   bypassRef: string[] | undefined,
 *   matchHttpRule: (host: string, port: string | number) => { rule: object, urlFactor: ReturnType<typeof getUrlFactor> } | null,
 *   matchHttpsRule: (host: string, port: string | number) => { rule: object, urlFactor: ReturnType<typeof getUrlFactor> } | null,
 *   isUsingProxy: (host: string) => boolean
 * } | null} Compiled routing helpers, or `null` if `profile` is not an object.
 *
 * @example
 * const routing = compileProfileRouting({
 *     name: 'dev',
 *     proxy: {
 *         hostUsingProxy: ['*.corp.internal'],
 *         hostBypassProxy: ['direct.corp.internal'],
 *         httpFixedRule: {
 *             '*.api.test:80': { target: 'http://127.0.0.1:3000' }
 *         },
 *         httpsFixedRule: {
 *             'secure.test:443': { target: 'https://127.0.0.1:8443' }
 *         }
 *     }
 * });
 *
 * routing.matchHttpRule('v1.api.test', 80)
 * // => {
 * //   rule: { target: 'http://127.0.0.1:3000' },
 * //   urlFactor: { protocol: 'http', host: '127.0.0.1', port: '3000', username: '', password: '' }
 * // }
 *
 * routing.matchHttpsRule('unknown.test', 443)
 * // => null
 *
 * routing.isUsingProxy('app.corp.internal')    // => true  (matches hostUsingProxy)
 * routing.isUsingProxy('direct.corp.internal') // => false (excluded by hostBypassProxy)
 * routing.isUsingProxy('public.example.com')   // => false
 *
 * compileProfileRouting(null)                  // => null
 */
export const compileProfileRouting = (profile) => {
    if (!profile || typeof profile !== 'object') return null;
    const proxy = profile.proxy;
    const cached = compiledProfileCache.get(profile);
    if (
        cached &&
        cached.httpRef === proxy?.httpFixedRule &&
        cached.httpsRef === proxy?.httpsFixedRule &&
        cached.usingRef === proxy?.hostUsingProxy &&
        cached.bypassRef === proxy?.hostBypassProxy
    ) {
        return cached;
    }
    const httpBucket = compileFixedRuleBucket(proxy?.httpFixedRule);
    const httpsBucket = compileFixedRuleBucket(proxy?.httpsFixedRule);
    const matchUsingProxy = compileHostList(proxy?.hostUsingProxy);
    const matchBypassProxy = compileHostList(proxy?.hostBypassProxy);
    const lookupRule = (bucket, host, port) => {
        if (!host) return null;
        const portStr = String(port);
        const exactHit = bucket.exact.get(`${host}:${portStr}`);
        if (exactHit) return exactHit;
        const list = bucket.wildcards;
        for (let i = 0; i < list.length; i++) {
            const w = list[i];
            if (w.portRule && w.portRule !== portStr) continue;
            if (matchCompiledPattern(host, w.mode, w.sub)) return w.entry;
        }
        return null;
    };
    const compiled = {
        httpRef: proxy?.httpFixedRule,
        httpsRef: proxy?.httpsFixedRule,
        usingRef: proxy?.hostUsingProxy,
        bypassRef: proxy?.hostBypassProxy,
        matchHttpRule: (host, port) => lookupRule(httpBucket, host, port),
        matchHttpsRule: (host, port) => lookupRule(httpsBucket, host, port),
        isUsingProxy: (host) => matchUsingProxy(host) && !matchBypassProxy(host)
    };
    compiledProfileCache.set(profile, compiled);
    return compiled;
};
export const getProfileByIndex = (config, index) => config?.profile?.[index];
export const inHostUsingProxy = (profile, hostname) =>
    gethostUsingProxy(profile).find((item) => isMatchWildcardRule(hostname, null, item, null));
export const inHostBypassProxy = (profile, hostname) =>
    gethostBypassProxy(profile).find((item) => isMatchWildcardRule(hostname, null, item, null));
export const isLocalHost = (hostname) =>
    hostname?.includes('localhost') || hostname?.includes('127.0.0.1') || hostname?.includes('::1');
export const isConfigVersionOutdated = (currentConfig, defaultConfig) =>
    Number.isInteger(defaultConfig.configVersion) &&
    (!Number.isInteger(currentConfig?.configVersion) || currentConfig.configVersion !== defaultConfig.configVersion);
export const isPortInvalid = (config) =>
    !config.appPort || !Array.isArray(config.appPort) || config.appPort.length < 1 || !Number.isInteger(config.appPort[0]);
export const hashStringSegment = (str) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    return hash;
};
export const stringToColorArray = (str) => {
    const segments = str.split(/[\s,|.;:/_-]+/);
    let finalHash = 0;

    const weights = [1.0, 0.5, 0.3, 0.1, 0.05];
    const FALLBACK_WEIGHT = 0.01;

    segments.forEach((segment, index) => {
        const segmentHash = hashStringSegment(segment);
        const weight = weights[index] !== undefined ? weights[index] : FALLBACK_WEIGHT;
        finalHash += segmentHash * weight;
    });

    const hue = Math.abs(Math.round(finalHash) % 360);
    return [hue, STANDARD_SATURATION, STANDARD_LIGHTNESS];
};
export const toColorString = (obj) => {
    return `hsl(${obj[0]}, ${obj[1]}%, ${obj[2]}%)`;
};
export const getReusableHackFunctions = (reusableHackFunctions) => {
    const list = Array.isArray(reusableHackFunctions?.functions) ? reusableHackFunctions.functions : [];
    return list.reduce((acc, item) => {
        const name = typeof item?.name === 'string' ? item.name.trim() : '';
        const body = typeof item?.body === 'string' ? item.body.trim() : '';
        if (name && body) {
            const fn = createReusableFunction(body);
            if (item?.options?.useBody === true && typeof fn === 'function') {
                fn[WITH_BODY_HACK] = true;
            }
            acc[name] = fn;
        }
        return acc;
    }, Object.create(null));
};
// A hack function configured with `options.useBody: true` receives and may change the body: the
// proxy then reads the whole body before running the hack chain. Any other hack function does not
// receive the body (and without a `useBody` function in the chain, the body is streamed untouched).
export const WITH_BODY_HACK = Symbol.for('checkout-proxy.withBodyHack');
export const hackFunctionName = (entry) => /^\s*([A-Za-z_$][\w$]*)/.exec(entry ?? '')?.[1] ?? '';
// Extract the declared function name from a single hack-function editor source string (stripping
// any leading whitespace and // or /* */ comments). Tolerates incomplete/syntax-error bodies so
// the UI list header can update cleanly on editor blur.
export const extractHackFunctionNameFromSource = (sourceCode) => {
    if (typeof sourceCode !== 'string') return '';
    let rest = sourceCode;
    while (true) {
        const trimmed = rest.trimStart();
        if (trimmed.startsWith('//')) {
            const nl = trimmed.indexOf('\n');
            rest = nl === -1 ? '' : trimmed.slice(nl + 1);
        } else if (trimmed.startsWith('/*')) {
            const end = trimmed.indexOf('*/', 2);
            if (end === -1) return '';
            rest = trimmed.slice(end + 2);
        } else {
            rest = trimmed;
            break;
        }
    }
    const match = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(rest);
    return match ? match[1] : '';
};
// `when` is true, or a predicate on the original headers deciding whether this call needs the body.
export const markWithBodyHack = (fn, when = true) => {
    if (typeof fn !== 'function') return fn;
    const marked = (...args) => fn(...args);
    marked[WITH_BODY_HACK] = when;
    return marked;
};
// Marks a rule's own call of the Evidence Mode toolbar, so Evidence Mode does not add it a second time.
export const EVIDENCE_TOOLBAR_HACK = Symbol.for('checkout-proxy.evidenceToolbarHack');
export const createHackFunction = (fEnv, functionStrings, fallback = (arg) => arg) =>
    Array.isArray(functionStrings)
        ? functionStrings.map((f) => {
              if (!f?.trim()) return fallback;
              const fn = new Function('return this.' + f.trim()).call(fEnv);
              const name = hackFunctionName(f);
              const hack = fEnv?.[name]?.[WITH_BODY_HACK] === true ? markWithBodyHack(fn) : fn;
              if (name === EVIDENCE_HACK_FUNCTION_NAME && typeof hack === 'function') hack[EVIDENCE_TOOLBAR_HACK] = true;
              return hack;
          })
        : [];
export const createReusableFunction = (functionString) => Function.call(null, 'return ' + functionString)();
const HACK_FUNCTION_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
export const checkReusableHackFunctions = (reusableHackFunctions) => {
    if (reusableHackFunctions === undefined || reusableHackFunctions === null) return reusableHackFunctions;
    if (typeof reusableHackFunctions !== 'object' || Array.isArray(reusableHackFunctions)) {
        throw new Error('Invalid reusableHackFunctions. Must be an object of the form { "functions": [ ... ] }.');
    }
    const unknownKeys = Object.keys(reusableHackFunctions).filter((key) => key !== 'functions');
    if (unknownKeys.length > 0 || !Array.isArray(reusableHackFunctions.functions)) {
        throw new Error('Invalid reusableHackFunctions. Must be an object of the form { "functions": [ ... ] }.');
    }
    const seenNames = new Set();
    reusableHackFunctions.functions.forEach((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error(`Invalid reusableHackFunctions.functions[${index}]. Must be an object.`);
        }
        if (typeof item.name !== 'string' || !HACK_FUNCTION_IDENTIFIER.test(item.name)) {
            throw new Error(`Invalid reusableHackFunctions.functions[${index}].name. Must be a valid JavaScript identifier.`);
        }
        if (item.name.startsWith('__')) {
            throw new Error(`Invalid reusableHackFunctions.functions[${index}].name ("${item.name}"). Must not start with "__".`);
        }
        if (seenNames.has(item.name)) {
            throw new Error(`Duplicate hack function name "${item.name}" in reusableHackFunctions.functions.`);
        }
        seenNames.add(item.name);
        if (typeof item.description !== 'string') {
            throw new Error(`Invalid reusableHackFunctions.functions[${index}].description. Must be a string.`);
        }
        if (typeof item.body !== 'string' || !item.body.trim()) {
            throw new Error(`Invalid reusableHackFunctions.functions[${index}].body. Must be a non-empty string.`);
        }
        if (!item.options || typeof item.options !== 'object' || Array.isArray(item.options)) {
            throw new Error(
                `Invalid reusableHackFunctions.functions[${index}].options. Must be an object with boolean "useBody".`
            );
        }
        if (typeof item.options.useBody !== 'boolean') {
            throw new Error(
                `Invalid reusableHackFunctions.functions[${index}].options.useBody. Must be a boolean (true or false).`
            );
        }
    });
    return reusableHackFunctions;
};
export const checkConfig = (config) => {
    const configObj = JSON.parse(config);
    if (isPortInvalid(configObj)) {
        throw new Error('Invalid appPort format. Must be an array with a valid port number.');
    }
    if (!Array.isArray(configObj.profile)) {
        throw new Error('Invalid profile format. Must be an array.');
    }
    if (configObj.profile.find((item) => !item?.name)) {
        throw new Error('Invalid profile name. Name is required for each profile.');
    }
    configObj.profile.forEach(checkProfile);
    checkGlobalSettings(configObj.globalSettings);
    checkReusableHackFunctions(configObj.reusableHackFunctions);
    return configObj;
};
export const setDefaultField = (config) => {
    config.globalSettings = config.globalSettings ?? {};
    config.globalSettings.ai = config.globalSettings.ai ?? {};
    if (!isPortValid(config.globalSettings.ai.mcpPort)) {
        config.globalSettings.ai.mcpPort = MCP_DEFAULT_PORT;
    }
    config.reusableHackFunctions = config.reusableHackFunctions ?? { functions: [] };
};
export const checkProfile = (profile) => {
    if (!profile?.name) {
        throw new Error('Invalid profile name. Name is required for each profile.');
    }
    if (profile?.decorator && typeof profile.decorator !== 'string') {
        throw new Error('Invalid profile decorator. It must be a string (any text, including UTF-8 icons).');
    }
    if (profile?.toBeDecided?.length > 2) {
        throw new Error('Invalid profile. Maximum 2 items in field of toBeDecided are allowed.');
    }
    checkWildcardForFixedRule(profile.proxy, profile.name);
    return profile;
};

export const checkGlobalSettings = (globalSettings) => {
    Object.entries(globalSettings?.profileSet || {}).forEach(([profileName, profile]) => {
        checkWildcardForFixedRule(profile, `globalSettings.profileSet[${profileName}]`);
    });
    checkAiSettings(globalSettings?.ai);
    return globalSettings;
};

export const isPortValid = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;

/**
 * Validate the optional `globalSettings.ai` config field.
 * The field is optional; absence is valid and yields built-in defaults at runtime.
 * When present it must be an object with optional `mcpEnabled` (boolean),
 * `mcpPort` (integer 1-65535), `guiCommand` (string) and `guiPort` (integer 1-65535)
 * members. The first two control the built-in MCP server; the last two control the
 * AI Desktop (cloudcli) launcher. Throws on malformed input.
 */
export const checkAiSettings = (ai) => {
    if (ai === undefined || ai === null) return ai;
    if (typeof ai !== 'object' || Array.isArray(ai)) {
        throw new Error(
            'Invalid ai. Must be an object with optional "mcpEnabled" (boolean), "mcpPort" (integer), "guiCommand" (string) and "guiPort" (integer) fields.'
        );
    }
    if ('mcpEnabled' in ai && typeof ai.mcpEnabled !== 'boolean') {
        throw new Error('Invalid ai.mcpEnabled. Must be a boolean (true or false).');
    }
    if ('mcpPort' in ai && ai.mcpPort !== undefined && ai.mcpPort !== null && !isPortValid(ai.mcpPort)) {
        throw new Error('Invalid ai.mcpPort. Must be an integer between 1 and 65535.');
    }
    if ('guiCommand' in ai && ai.guiCommand !== undefined && ai.guiCommand !== null && typeof ai.guiCommand !== 'string') {
        throw new Error('Invalid ai.guiCommand. Must be a string.');
    }
    // guiPort may be left empty (''/undefined/null) to mean "AI Desktop not configured".
    // When set it is the plain port (1-65535) that AI Desktop serves on / the window loads.
    if ('guiPort' in ai && ai.guiPort !== undefined && ai.guiPort !== null && ai.guiPort !== '' && !isPortValid(ai.guiPort)) {
        throw new Error('Invalid ai.guiPort. Must be an integer between 1 and 65535.');
    }
    return ai;
};

/**
 * Resolve the effective MCP server settings from the optional `globalSettings.ai`
 * config field. The MCP server always binds to loopback for safety, so `host` is not
 * user-configurable. `enabled` defaults to false unless `ai.mcpEnabled` is explicitly
 * true. `port` is read as-is from `ai.mcpPort`; the factory config and the settings UI
 * supply/validate a valid port.
 */
export const getMcpServerSettings = (config) => {
    const ai = config?.globalSettings?.ai;
    const raw = (typeof ai === 'object' && ai) || {};
    return {
        enabled: raw.mcpEnabled === true,
        port: raw.mcpPort,
        host: MCP_DEFAULT_HOST
    };
};

/**
 * Whether a configuration change actually requires the MCP server to be rebound.
 *
 * Saving the configuration must not bounce the MCP server for unrelated edits. An MCP
 * client's `manage_profile` call is served *by* that server, and the save it triggers runs
 * inside the request: closing the server there waits for the in-flight connection to end,
 * while that connection waits for the save to finish — a deadlock the client only sees as
 * a timeout. Only `enabled`, `port` and `host` affect the listener, so only those are
 * compared. A missing `applied` means the server has never been configured, which counts
 * as a change.
 */
export const isMcpServerSettingsChanged = (applied, next) =>
    !applied || !next || applied.enabled !== next.enabled || applied.port !== next.port || applied.host !== next.host;

/**
 * Resolve the AI Desktop (cloudcli) launcher settings from `globalSettings.ai`.
 * `command` is the full command the AI Desktop tool spawns (trimmed; empty when unset). It
 * may carry an inline env prefix, e.g. `SERVER_PORT=18887 cloudcli`.
 * `port` is the plain port AI Desktop serves on — where the window loads (`http://localhost:<port>`)
 * and what readiness is probed against. It is `undefined` when unconfigured.
 */
export const getAiGuiSettings = (config) => {
    const ai = config?.globalSettings?.ai;
    const raw = (typeof ai === 'object' && ai) || {};
    return {
        command: typeof raw.guiCommand === 'string' ? raw.guiCommand.trim() : '',
        port: raw.guiPort
    };
};

/**
 * Find the actual property key on a headers object matching `headerKey` case-insensitively.
 * Uses an O(1) `hasOwnProperty` fast-path for exact and lowercase keys (standard on Node's
 * `IncomingMessage.headers`) before falling back to a full key scan for mixed-case objects.
 *
 * Note: returns the **matched key name** (not the header value) so callers can read, overwrite,
 * or delete the exact property on `responseHeaders`.
 *
 * @param {Record<string, any> | null | undefined} responseHeaders - Headers map to search.
 * @param {string} headerKey - Header name to look up (any casing).
 * @returns {string | undefined} The existing property key in `responseHeaders`, or `undefined` if absent.
 *
 * @example
 * const headers = { 'content-type': 'application/json', 'X-Custom-Token': 'abc' };
 * findHeaderWithIgnoreCase(headers, 'Content-Type')   // => 'content-type'
 * findHeaderWithIgnoreCase(headers, 'x-custom-token') // => 'X-Custom-Token'
 * findHeaderWithIgnoreCase(headers, 'Authorization')  // => undefined
 * findHeaderWithIgnoreCase(null, 'Content-Type')      // => undefined
 */
export const findHeaderWithIgnoreCase = (responseHeaders, headerKey) => {
    if (!headerKey || !responseHeaders) return undefined;
    if (Object.prototype.hasOwnProperty.call(responseHeaders, headerKey)) return headerKey;
    const lower = headerKey.toLowerCase();
    if (lower !== headerKey && Object.prototype.hasOwnProperty.call(responseHeaders, lower)) return lower;
    return Object.keys(responseHeaders).find((key) => key.toLowerCase() === lower);
};

export const removeHeaderWithIgnoreCase = (responseHeaders, headerKey) => {
    if (!headerKey || !responseHeaders) return;
    const actuallyKey = findHeaderWithIgnoreCase(responseHeaders, headerKey);
    if (typeof actuallyKey !== 'undefined') delete responseHeaders[actuallyKey];
};

/**
 * Remove hop-by-hop headers (RFC 7230) before forwarding between hops.
 *
 * This proxy intentionally preserves negotiated `TE` / `Transfer-Encoding` and `Trailer`
 * (even though they are hop-by-hop by spec), per product requirements.
 *
 * Also removes any headers nominated by `Connection: ...`.
 */
export const stripHopByHopHeaders = (headers, { preserve = [] } = {}) => {
    if (!headers) return;
    const preserveSet = new Set((preserve || []).map((h) => String(h).toLowerCase()));

    const baseHopByHop = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'upgrade'];

    // Remove Connection itself but also remove all header fields it nominates.
    const connectionKey = findHeaderWithIgnoreCase(headers, 'connection');
    const connectionVal = headers[connectionKey];
    const nominated = String(connectionVal || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    baseHopByHop.forEach((h) => {
        if (!preserveSet.has(h)) removeHeaderWithIgnoreCase(headers, h);
    });

    nominated.forEach((h) => {
        const lower = h.toLowerCase();
        if (preserveSet.has(lower)) return;
        removeHeaderWithIgnoreCase(headers, h);
    });
};

const PORT_PLACEHOLDER_RE = /^\{\{[^{}*:\s]+\}\}$/;

export const checkWildcardForFixedRule = (profileHavingFixedRule, profileName, { allowPortPlaceholder = true } = {}) => {
    [
        ...Object.entries(profileHavingFixedRule?.httpsFixedRule || {}),
        ...Object.entries(profileHavingFixedRule?.httpFixedRule || {})
    ].forEach(([key]) => {
        if (key.startsWith('[')) {
            const closeIdx = key.indexOf(']');
            // Bracketed IPv6 syntax check (portless `"[::1]"` IS valid because `closeIdx === key.length - 1`
            // short-circuits the right branch, defaulting to port 80/443):
            //  - `closeIdx <= 1` rejects missing `']'` (`"[::1"`) and empty brackets (`"[]"`, `"[]:8080"`).
            //  - `closeIdx < key.length - 1 && key[closeIdx + 1] !== ':'` rejects trailing characters not
            //    starting with `':'` (`"[::1]8080"`, `"[::1]abc"`), which `splitRuleHostPort` would silently drop.
            if (closeIdx <= 1 || (closeIdx < key.length - 1 && key[closeIdx + 1] !== ':')) {
                throw new Error(`Invalid IPv6 rule key "${key}" in profile "${profileName}".`);
            }
        }
        // Use `splitRuleHostPort` so colons inside `[ipv6]` literals are never mistaken for `:port`.
        const [hostRule, portRule] = splitRuleHostPort(key);
        if (!hostRule) {
            throw new Error(`Invalid rule key "${key}" in profile "${profileName}". Domain is required.`);
        }
        for (let i = 0; i < hostRule.length; i++) {
            if (hostRule[i] === '*' && i !== 0 && i !== hostRule.length - 1) {
                throw new Error(
                    `Invalid wildcard in profile "${profileName}". Wildcards must be placed at the start or end of the domain.`
                );
            }
        }
        if (portRule !== undefined) {
            // Wildcards are forbidden in ports: `"example.com:*"` previously slipped past validation and
            // ended up in `compileFixedRuleBucket`'s `exact` Map keyed by literal `"*"`, never matching.
            if (portRule.includes('*')) {
                throw new Error(`Invalid wildcard in profile "${profileName}". Port in rule "${key}" cannot use wildcards.`);
            }
            // Accept only a concrete port (1-65535) or, before placeholder substitution at save time, a
            // `{{placeholder}}` token (e.g. `"api.*:{{port}}"`, which previously failed `Number()` -> `NaN`).
            const isConcretePort = /^\d+$/.test(portRule) && isPortValid(Number(portRule));
            const isPlaceholderPort = allowPortPlaceholder && PORT_PLACEHOLDER_RE.test(portRule);
            if (!isConcretePort && !isPlaceholderPort) {
                throw new Error(
                    `Invalid port "${portRule}" in rule "${key}" of profile "${profileName}". ` +
                        (allowPortPlaceholder
                            ? 'Port must be omitted, a valid port number (1-65535), or a {{placeholder}}.'
                            : 'Port must be a valid port number (1-65535).')
                );
            }
        }
    });
};

// Decode ONLY contiguous `%XX` percent-encoded byte runs as EUC-JP while leaving surrounding plaintext
// characters untouched. Pushing `text.charCodeAt(i)` for raw non-ASCII characters (UTF-16 code units
// > 0xFF, e.g. already-decoded Japanese/Chinese in mixed text) into a `Uint8Array` would truncate them
// modulo 256 and corrupt them into mojibake.
export const decodeUrlEucJpText = (text, decoder) =>
    String(text ?? '').replace(/(?:%[0-9a-fA-F]{2})+/g, (encodedRun) => {
        const bytes = new Uint8Array(encodedRun.length / 3);
        for (let i = 0, j = 0; i < encodedRun.length; i += 3, j++) {
            bytes[j] = parseInt(encodedRun.slice(i + 1, i + 3), 16);
        }
        return decoder(bytes);
    });

const IGNORED_REWRITE_MARKER = 'shown below:\n\n';
// Strip the Console-only `[Checkout-Proxy]Body modification ignored: ... shown below:\n\n` diagnostic
// banner (written by `storeForwardedBody` when a body rewrite was abandoned) so `--data-raw` contains
// only the actual original request body that went out on the wire.
const sanitizeCurlReqBody = (reqBody) => {
    if (typeof reqBody !== 'string' || reqBody.length === 0) return '';
    let body = reqBody;
    if (body.startsWith('[Checkout-Proxy]Body modification ignored:')) {
        const idx = body.indexOf(IGNORED_REWRITE_MARKER);
        if (idx !== -1) {
            body = body.slice(idx + IGNORED_REWRITE_MARKER.length);
        }
    }
    return body;
};

export const buildCurlCommandFromEntry = (item, reqBody) => {
    const method = (item.method || 'GET').toUpperCase();
    const host = item.host || '';
    const port = item.port != null ? String(item.port) : '';
    const path = item.path || '/';
    const protocol = item.protocol || '';
    const proxyUrl = USE_NO_AGENT.includes(item.proxyUrl) ? null : item.proxyUrl;
    const reqHeaders = { ...item.reqHeaders };

    // Prefer the recorded `protocol` label (`http/1.1`, `https/1.1`, `h2`, etc.) over port heuristics so
    // plain HTTP traffic on port 443 stays `http://host:443/...` instead of being forced to `https://`.
    // Fall back to `port === '443'` only when `protocol` is absent.
    const isHttps = protocol ? /^(?:https|wss|h2)\b/i.test(protocol) : port === '443';
    const scheme = isHttps ? 'https' : 'http';
    const defaultPort = isHttps ? '443' : '80';
    const portStr = port && port !== defaultPort ? `:${port}` : '';
    // Wrap bare IPv6 literals (`::1` -> `[::1]`) so the generated URL is valid for curl.
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const url = `${scheme}://${formattedHost}${portStr}${path}`;

    // Shell-safe single-quote escape: replace ' with '\''
    const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

    const parts = ['curl'];
    parts.push('-i --insecure --compressed');

    if (method !== 'GET') {
        parts.push(`-X ${method}`);
    }

    parts.push(sq(url));
    stripHopByHopHeaders(reqHeaders);
    // Request headers:
    //  - Skip HTTP/2 pseudo-headers (`:authority`, `:path`, ...).
    //  - Skip `accept-encoding` (`--compressed` manages response compression negotiation) and `content-length`
    //    (curl computes it from `--data-raw`).
    //  - Skip `content-encoding`: Console stores `reqBody` as already-decompressed plaintext, and curl does
    //    NOT auto-compress `--data-raw` when `-H 'Content-Encoding: gzip'` is passed (`--compressed` only
    //    applies to responses). Keeping it would send plaintext bytes labeled as compressed, causing 400/500
    //    decompression failures on the server.
    for (const [key, value] of Object.entries(reqHeaders)) {
        if (key.startsWith(':') || ['accept-encoding', 'content-length', 'content-encoding'].includes(key.toLowerCase()))
            continue;
        parts.push(`-H ${sq(`${key}: ${value}`)}`);
    }

    // Request body (with any Console rewrite-ignored diagnostic prefix stripped)
    const cleanReqBody = sanitizeCurlReqBody(reqBody);
    if (cleanReqBody.length > 0) {
        parts.push(`--data-raw ${sq(cleanReqBody)}`);
    }

    // Upstream proxy
    if (proxyUrl) {
        parts.push(`--proxy ${sq(proxyUrl)}`);
    }

    return parts.join(' \\\n  ');
};

export const waitFor = (predicate, { interval = 10, timeout = 100 } = {}) => {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
            try {
                if (predicate()) return resolve();
                if (Date.now() - start >= timeout) return reject(new Error('timeout'));
                setTimeout(tick, interval);
            } catch (err) {
                reject(err);
            }
        };
        tick();
    });
};
export const profileMoveTarget = (index, step, length) =>
    length >= 2 && Number.isInteger(index) && index >= 0 && index < length && (step === 1 || step === -1)
        ? (index + step + length) % length
        : -1;
export const movedIndex = (i, from, to) => {
    if (i === from) return to;
    if (from < i && i <= to) return i - 1;
    if (to <= i && i < from) return i + 1;
    return i;
};
// Index of the profile named `name` that was at `index` when an operation was queued: the same
// index while it is still there, its new index after a move, -2 (invalid) after it was removed.
export const resolveProfileIndex = (profiles, index, name) => {
    if (!Number.isInteger(index) || index < 0 || name === undefined) return index;
    if (profiles?.[index]?.name === name) return index;
    const found = (profiles ?? []).findIndex((profile) => profile?.name === name);
    return found >= 0 ? found : -2;
};
