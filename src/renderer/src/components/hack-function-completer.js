/**
 * Custom Ace Editor autocompletion provider for Hack Function editors
 * (`Edit Config -> hack functions`).
 *
 * ## Why a single custom completer instead of Ace's built-in completers?
 * Ace's default `ext-language_tools` bundle enables three completers (`snippetCompleter`,
 * `textCompleter`, and `keyWordCompleter`), which cause several UX issues in hack functions:
 *   1. `textCompleter` splits raw text (including JSDoc comments and hyphenated string literals)
 *      with a regex that treats `-` as a word char, polluting completions with English prose from
 *      sample comments (`representing`, `milliseconds`) and invalid identifiers (`set-cookie`).
 *   2. `keyWordCompleter` for `mode-javascript` suggests browser/module globals (`window`,
 *      `document`, `alert`, `import`, `export`) that do not exist in the proxy's `new Function`
 *      runtime, and still fires right after `.` unless filtered.
 *   3. Ace's `FilteredList` only deduplicates *adjacent* items after sorting by `score`, so
 *      combining multiple completers that return the same identifier at different scores creates
 *      duplicate rows in the dropdown.
 *
 * ## Why lightweight scanning instead of a full JS AST parser?
 * Autocompletion runs while the user is mid-keystroke (e.g. `req.` followed by `}`), when the
 * buffer is temporarily syntactically invalid and a strict parser like `@babel/parser` would
 * fail. A character-level comment/string masker plus small structural helpers tolerate incomplete
 * edits while still understanding nested arrow functions and custom parameter names.
 *
 * ## Completion score hierarchy (higher = ranked first inside Ace's popup)
 *   - `1100+`   : Exact domain fields on `requestOptions` / `originalResponse`
 *   - `1050`    : Active inner parameter names (`req`, `res`), `headers.*`, `Object.*`/`Array.*`/`JSON.*`
 *   - `565–600` : Common JS String/Array/RegExp/URL instance members (only on `expr.<prefix>`)
 *   - `500–600` : Local code identifiers from the current editor, weighted by proximity to cursor
 *   - `450`     : Safe standard JS globals (`URL`, `RegExp`, `Object`, `JSON`, ...)
 *   - `400`     : Curated JS language keywords (`const`, `return`, `if`, ...)
 */

import { escapeHtml } from '../../../util/sharedUtil';

// Single valid JS identifier (used to double-check inferred parameter names).
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

// Extracts JS identifiers from comment/string-masked code when building local word suggestions.
const GLOBAL_IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;

// Ace tokenizer `token.type` values where live autocompletion should stay silent.
// Example Ace token types: "comment", "comment.doc", "string", "string.regexp".
// Note: inside template literal `${expr}` interpolations, Ace switches back to JS code tokens
// (e.g. "identifier", "punctuation.operator"), so `${req.}` still gets completions.
const NON_CODE_TOKEN_RE = /\b(comment|string|regexp)\b/;

// Detects trailing dots that are NOT member access:
//   - `..` / `...` (spread or rest operator, e.g. `(...anyArgs)`, `[...arr]`)
//   - `<digit>.`   (numeric decimal literal, e.g. `0.5`, `1.`)
// Because `.` is in `triggerCharacters`, this prevents popups on `...` or `0.`.
const NON_MEMBER_DOT_RE = /(\.\.|[0-9]\.)\s*$/;

// Matches a `.headers.` / `?.headers.` member access chain right before the completion prefix:
//   - `requestOptions.headers.` / `req?.headers.`
//   - `originalResponse.headers.` / `res.headers.`
//   - standalone `headers.` (e.g. `const headers = originalResponse.headers; headers.`)
// `(?:^|[^\w$.])` ensures we don't accidentally match something like `myheaders.`.
const HEADERS_CHAIN_RE = /(?:^|[^\w$.])(?:[A-Za-z_$][\w$]*(?:\?\.|\.))?headers(?:\?\.|\.)\s*$/;

// Matches a direct `<identifier>.` or `<identifier>?.` right before the completion prefix
// (e.g. `req.`, `res?.`, `Object.`).
// The leading `(?:^|[^\w$.])` boundary intentionally rejects chained properties like `foo.req.`
// so `foo.req.` is NOT misidentified as top-level `req.` (`requestOptions`).
const MEMBER_RECEIVER_RE = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)(?:\?\.|\.)\s*$/;

// Fallback detector for any other trailing member dot such as `foo().`, `arr[0].`, or `'abc'.`.
const ANY_MEMBER_DOT_RE = /(?:\?\.|\.)\s*$/;

// Registered on every returned completion item so Ace matches `completer.id` if `getDocTooltip`
// is ever queried (our items also attach `docHTML` directly).
const COMPLETER_ID = 'hackFunctionCompleter';

/**
 * Blank out comments (`//...`, `/* ... *\/`) and string literals (`'...'`, `"..."`, `` `...` ``)
 * with ASCII spaces while preserving:
 *   1. Exact string length and `\n` line breaks (so cursor `(row, column)` offsets match 1:1).
 *   2. `${ ... }` code expressions inside template literals (so `` `${req.path}` `` remains
 *      visible to parameter inference and local-identifier scanning).
 *
 * Example:
 *   Input : `/** @param req *\/\nconst f = () => (r) => `${r.path}`;`
 *   Output: `                  \nconst f = () => (r) =>    r.path  ;`
 *
 * @param {string} source - Raw editor source text.
 * @returns {string} Masked copy with comments and string contents replaced by spaces.
 */
export function maskCommentsAndStrings(source) {
    if (typeof source !== 'string' || !source) return '';
    const out = new Array(source.length);
    const len = source.length;

    // Stack for nested template-literal `${ ... }` expressions.
    // Each entry tracks the nested `{` brace depth *inside* one active `${ ... }` block:
    //   - Entering `${` pushes `0`.
    //   - Any inner `{` (e.g. object literal `${{ a: 1 }}`) increments the top counter.
    //   - Inner `}` decrements it; when `}` is seen while top === 0, that `}` closes `${...}`
    //     and resumes scanning the enclosing template literal's string text!
    const templateBraceDepths = [];
    let i = 0;

    while (i < len) {
        const ch = source[i];
        const next = source[i + 1];

        // 1. Single-line comment: `// ...` until newline (newline itself is kept on next iteration).
        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') {
                out[i] = ' ';
                i++;
            }
            continue;
        }

        // 2. Block / JSDoc comment: `/* ... */` (preserving `\n` to keep row numbers aligned).
        if (ch === '/' && next === '*') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            while (i < len) {
                if (source[i] === '*' && source[i + 1] === '/') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    i += 2;
                    break;
                }
                out[i] = source[i] === '\n' ? '\n' : ' ';
                i++;
            }
            continue;
        }

        // 3. Single- or double-quoted string: `'...'` / `"..."` (honoring `\"`, `\'`, `\\` escapes).
        if (ch === "'" || ch === '"') {
            const quote = ch;
            out[i] = ' ';
            i++;
            while (i < len) {
                const c = source[i];
                if (c === '\\' && i + 1 < len) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                out[i] = c === '\n' ? '\n' : ' ';
                i++;
                if (c === quote) break;
            }
            continue;
        }

        // 4. Template literal: either starting at `` ` `` or resuming after the closing `}` of `${...}`.
        const resumingTemplate =
            ch === '}' && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === 0;

        if (ch === '`' || resumingTemplate) {
            if (resumingTemplate) {
                templateBraceDepths.pop();
            }
            out[i] = ' ';
            i++;
            while (i < len) {
                const c = source[i];
                if (c === '\\' && i + 1 < len) {
                    out[i] = ' ';
                    out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
                    i += 2;
                    continue;
                }
                // Pause string masking when `${` opens an embedded JS expression.
                if (c === '$' && source[i + 1] === '{') {
                    out[i] = ' ';
                    out[i + 1] = ' ';
                    i += 2;
                    templateBraceDepths.push(0);
                    break;
                }
                out[i] = c === '\n' ? '\n' : ' ';
                i++;
                if (c === '`') break;
            }
            continue;
        }

        // Track nested `{ ... }` inside an active `${ ... }` template expression so inner braces
        // don't prematurely terminate the interpolation.
        if (templateBraceDepths.length > 0) {
            if (ch === '{') {
                templateBraceDepths[templateBraceDepths.length - 1]++;
            } else if (ch === '}') {
                templateBraceDepths[templateBraceDepths.length - 1]--;
            }
        }

        // Ordinary code character: keep verbatim.
        out[i] = ch;
        i++;
    }

    return out.join('');
}

/** Advance `start` past any whitespace characters and return the first non-whitespace index. */
const skipWhitespace = (str, start) => {
    let i = start;
    while (i < str.length && /\s/.test(str[i])) i++;
    return i;
};

/**
 * Find the matching closing delimiter (`)` or `}`) for an opening delimiter at `openIdx`
 * in comment/string-masked code. Returns `-1` if unbalanced (e.g. while user is mid-edit).
 */
const findMatchingClose = (str, openIdx, openChar, closeChar) => {
    let depth = 0;
    for (let i = openIdx; i < str.length; i++) {
        if (str[i] === openChar) depth++;
        else if (str[i] === closeChar) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
};

/**
 * Attempt to read an arrow function parameter list + `=>` starting at `startIdx` in masked code.
 * Supports:
 *   - Parenthesized params: `(a, b) =>`, `() =>`, `async (req, res) =>`
 *   - Single bare identifier: `req =>`, `async req =>`
 *
 * @returns {{ rawParams: string, afterArrow: number } | null}
 *   `rawParams` is the raw text inside `(...)` (or the bare identifier), and `afterArrow` is the
 *   index immediately following `=>`. Returns `null` if no arrow starts at `startIdx`.
 */
const readArrowParamsAt = (masked, startIdx) => {
    let i = skipWhitespace(masked, startIdx);
    if (i >= masked.length) return null;

    // Skip optional `async` keyword when not part of a longer identifier like `asyncReq`.
    if (masked.startsWith('async', i) && !/[\w$]/.test(masked[i + 5] || '')) {
        i = skipWhitespace(masked, i + 5);
    }

    let rawParams = null;
    if (masked[i] === '(') {
        const closeIdx = findMatchingClose(masked, i, '(', ')');
        if (closeIdx < 0) return null;
        rawParams = masked.slice(i + 1, closeIdx);
        i = skipWhitespace(masked, closeIdx + 1);
    } else {
        const idMatch = /^[A-Za-z_$][\w$]*/.exec(masked.slice(i));
        if (!idMatch) return null;
        rawParams = idMatch[0];
        i = skipWhitespace(masked, i + idMatch[0].length);
    }

    if (masked.slice(i, i + 2) !== '=>') return null;
    return { rawParams, afterArrow: i + 2 };
};

/**
 * Split a raw parameter list by top-level commas only, so default values containing commas
 * (e.g. `req = { a: 1, b: 2 }, res = fn(1, 2)`) stay intact as single parameter segments.
 */
const splitTopLevelParams = (rawParams) => {
    if (!rawParams || !rawParams.trim()) return [];
    const parts = [];
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let start = 0;

    for (let i = 0; i < rawParams.length; i++) {
        const ch = rawParams[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren--;
        else if (ch === '{') brace++;
        else if (ch === '}') brace--;
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket--;
        else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
            parts.push(rawParams.slice(start, i).trim());
            start = i + 1;
        }
    }
    const tail = rawParams.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
};

/**
 * Extract the 1st (`requestParam`) and 2nd (`responseParam`) plain identifier names from an
 * inner arrow's parameter list. Rest (`...args`) and destructuring (`{ headers }`, `[a]`)
 * yield `null` for that slot, while `hasResponseParam` still records whether >= 2 parameters
 * were declared (used to distinguish 1-arg `hackRequest` from 2-arg `hackResponse`).
 */
const parseParamNames = (rawParams) => {
    const parts = splitTopLevelParams(rawParams);
    const extractLeadingIdent = (segment) => {
        if (!segment || segment.startsWith('...') || segment.startsWith('{') || segment.startsWith('[')) {
            return null;
        }
        const m = /^([A-Za-z_$][\w$]*)/.exec(segment);
        return m ? m[1] : null;
    };
    return {
        requestParam: parts.length >= 1 ? extractLeadingIdent(parts[0]) : null,
        responseParam: parts.length >= 2 ? extractLeadingIdent(parts[1]) : null,
        hasResponseParam: parts.length >= 2
    };
};

/**
 * Extract inner arrow parameters when the outer arrow uses a block body `{ ... }`:
 *   - Direct return: `() => { const helper = ...; return (req, res) => { ... }; }`
 *   - Local variable return: `() => { const handler = (req, res) => ...; return handler; }`
 *
 * When multiple `return` statements exist (for example, inside earlier helper closures like
 * `injectEvidenceToolbarToBody`'s `toolbarMain`), the *last* arrow-returning `return` wins
 * because the outer closure's returned handler is at the bottom of the block.
 */
const extractInnerParamsFromBlock = (blockBody) => {
    let lastArrowParams = null;
    const returnRe = /\breturn\b/g;
    let match;
    while ((match = returnRe.exec(blockBody)) !== null) {
        const afterReturn = skipWhitespace(blockBody, match.index + 6);
        const arrow = readArrowParamsAt(blockBody, afterReturn);
        if (arrow) {
            lastArrowParams = arrow.rawParams;
            continue;
        }
        // Fallback: `return someHandler;` — look up `const someHandler = (...) =>` in the same block.
        const identMatch = /^([A-Za-z_$][\w$]*)\s*(?:;|\r|\n|$)/.exec(blockBody.slice(afterReturn));
        if (identMatch) {
            const varName = identMatch[1];
            const declRe = new RegExp(`\\b(?:const|let|var)\\s+${varName}\\s*=`, 'g');
            let declMatch;
            while ((declMatch = declRe.exec(blockBody)) !== null) {
                const declArrow = readArrowParamsAt(blockBody, declMatch.index + declMatch[0].length);
                if (declArrow) {
                    lastArrowParams = declArrow.rawParams;
                }
            }
        }
    }
    return lastArrowParams !== null ? parseParamNames(lastArrowParams) : null;
};

/**
 * Infer the inner arrow function's 1st and 2nd parameter names (corresponding to `requestOptions`
 * and `originalResponse`) from a hack function's source code, tolerating incomplete edits.
 *
 * Supported hack-function forms:
 *   1. `const fn = (...args) => (requestOptions) => { ... }`           -> `{ requestParam: 'requestOptions', responseParam: null, hasResponseParam: false }`
 *   2. `const fn = (a, b) => (req, res) => { ... }`                    -> `{ requestParam: 'req', responseParam: 'res', hasResponseParam: true }`
 *   3. `const fn = () => req => req`                                   -> `{ requestParam: 'req', responseParam: null, hasResponseParam: false }`
 *   4. `const fn = () => (req = { a: 1 }, res = null) => res`          -> `{ requestParam: 'req', responseParam: 'res', hasResponseParam: true }`
 *   5. `const fn = () => { ...; return (r1, r2) => { ... }; }`         -> `{ requestParam: 'r1', responseParam: 'r2', hasResponseParam: true }`
 *   6. `const fn = () => { const h = (r1, r2) => r2; return h; }`      -> `{ requestParam: 'r1', responseParam: 'r2', hasResponseParam: true }`
 *
 * @param {string} source - Current Ace editor buffer text.
 * @returns {{ requestParam: string | null, responseParam: string | null, hasResponseParam: boolean }}
 */
export function extractHackInnerParamNames(source) {
    const fallback = { requestParam: null, responseParam: null, hasResponseParam: false };
    if (typeof source !== 'string' || !source) return fallback;

    // Mask comments & strings first so JSDoc like `@returns {function(requestOptions, originalResponse)}`
    // is never mistaken for the real code signature.
    const masked = maskCommentsAndStrings(source);

    // Find the top-level declaration `const myHack = ...` (allow `let`/`var` while user is mid-edit).
    const declMatch = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/.exec(masked);
    if (!declMatch) return fallback;

    // Step 1: skip the outer initialization arrow `(...initArgs) =>`.
    const outerArrow = readArrowParamsAt(masked, declMatch.index + declMatch[0].length);
    if (!outerArrow) return fallback;

    // Step 2: inspect what follows the outer `=>`.
    let bodyStart = skipWhitespace(masked, outerArrow.afterArrow);

    // Handle both direct `(req, res) =>` and extra grouping parens `((req, res) => ...)`.
    while (masked[bodyStart] === '(') {
        const directArrow = readArrowParamsAt(masked, bodyStart);
        if (directArrow) {
            return parseParamNames(directArrow.rawParams);
        }
        bodyStart = skipWhitespace(masked, bodyStart + 1);
    }

    // Outer block body `{ ... return (...) => ... }` (e.g. `injectEvidenceToolbarToBody`).
    if (masked[bodyStart] === '{') {
        const closeBrace = findMatchingClose(masked, bodyStart, '{', '}');
        // If `{` is still unclosed while typing, scan until EOF so completion still works.
        const blockBody = closeBrace > bodyStart ? masked.slice(bodyStart + 1, closeBrace) : masked.slice(bodyStart + 1);
        return extractInnerParamsFromBlock(blockBody) || fallback;
    }

    // Bare single-param inner arrow without parens: `() => req => ...`.
    const innerArrow = readArrowParamsAt(masked, bodyStart);
    if (innerArrow) {
        return parseParamNames(innerArrow.rawParams);
    }
    return fallback;
}

/**
 * Render the HTML card injected into Ace's `#doc-tooltip` popup (`Autocomplete.showDocTooltip`).
 * Any dynamic text (`name`, `type`, `badge`) is HTML-escaped; `desc` is trusted static markup
 * defined in this module. Styled by `.hack-ac-doc*` in `src/renderer/style/config-form.css`.
 */
const buildDocHtml = ({ name, type, badge = '', desc }) =>
    `<div class="hack-ac-doc">` +
    `<div class="hack-ac-doc-head">` +
    `<span class="hack-ac-doc-name">${escapeHtml(name)}</span>` +
    `<span class="hack-ac-doc-type">${escapeHtml(type)}</span>` +
    (badge ? `<span class="hack-ac-doc-badge">${escapeHtml(badge)}</span>` : '') +
    `</div>` +
    `<div class="hack-ac-doc-desc">${desc}</div>` +
    `</div>`;

/** Build a domain property completion item with right-aligned type `meta` and rich `docHTML`. */
const makeFieldItem = ({ name, type, badge = '', desc, score }) => ({
    caption: name,
    value: name,
    meta: badge ? `${type} (${badge})` : type,
    score,
    completerId: COMPLETER_ID,
    docHTML: buildDocHtml({ name, type, badge, desc })
});

// Core `requestOptions` properties always present in both `hackRequest` and `hackResponse`.
// Scores descend from 1109 -> 1102 to preserve the same logical display order as the sample docs.
const REQUEST_OPTIONS_CORE_ITEMS = [
    makeFieldItem({
        name: 'hostname',
        type: 'string',
        desc: `Host name of request target (without port), e.g. <code>'aa.bb.com'</code>.`,
        score: 1109
    }),
    makeFieldItem({
        name: 'port',
        type: 'string',
        desc: `Port number of request target as a string, e.g. <code>'443'</code> or <code>'80'</code>.`,
        score: 1108
    }),
    makeFieldItem({
        name: 'path',
        type: 'string',
        desc: `Full path of request target (including query string), starting with <code>'/'</code>, e.g. <code>'/cc/dd/ee.js'</code>.`,
        score: 1107
    }),
    makeFieldItem({
        name: 'method',
        type: 'string',
        desc: `HTTP method of the request, e.g. <code>'GET'</code>, <code>'POST'</code>, <code>'OPTIONS'</code>.`,
        score: 1106
    }),
    makeFieldItem({
        name: 'headers',
        type: 'object',
        desc: `HTTP request headers object (keys are typically lowercase), e.g. <code>{ host: 'aa.bb.com', cookie: '...' }</code>.`,
        score: 1105
    }),
    makeFieldItem({
        name: 'protocol',
        type: "'http' | 'https'",
        desc: `Request protocol without trailing colon: <code>'http'</code> or <code>'https'</code>.`,
        score: 1104
    }),
    makeFieldItem({
        name: 'proxyUrl',
        type: 'string | null',
        desc: `Upstream proxy URL, e.g. <code>'http://xx.yy.com:80'</code>. Set to <code>null</code> or <code>''</code> to bypass proxy.`,
        score: 1103
    }),
    makeFieldItem({
        name: 'timeout',
        type: 'number',
        desc: `Socket timeout in milliseconds, e.g. <code>5000</code>.`,
        score: 1102
    })
];

// `requestOptions.body` is writable in `hackRequest` (1-param) and read-only in `hackResponse` (2-param).
const REQUEST_OPTIONS_BODY_RW_ITEM = makeFieldItem({
    name: 'body',
    type: 'string?',
    badge: 'useBody',
    desc:
        `Decoded request body string — <b>only passed when <code>useBody</code> is enabled</b> (<code>options.useBody: true</code>). ` +
        `Set to a string to replace, <code>null</code> to remove, or leave unchanged / <code>undefined</code> to keep as-is.`,
    score: 1101
});

const REQUEST_OPTIONS_BODY_RO_ITEM = makeFieldItem({
    name: 'body',
    type: 'string?',
    badge: 'useBody',
    desc:
        `Decoded request body string (<b>read-only</b> in <code>hackResponse</code>) — <b>only passed when <code>useBody</code> is enabled</b> (<code>options.useBody: true</code>). ` +
        `Reflects the final request body sent upstream; mutations to <code>requestOptions.body</code> here are ignored.`,
    score: 1101
});

const REQUEST_OPTIONS_HACK_REQUEST_ITEMS = [...REQUEST_OPTIONS_CORE_ITEMS, REQUEST_OPTIONS_BODY_RW_ITEM];
const REQUEST_OPTIONS_HACK_RESPONSE_ITEMS = [...REQUEST_OPTIONS_CORE_ITEMS, REQUEST_OPTIONS_BODY_RO_ITEM];

// `originalResponse` properties (2nd argument of `hackResponse`).
const ORIGINAL_RESPONSE_ITEMS = [
    makeFieldItem({
        name: 'code',
        type: 'number',
        desc: `HTTP response status code, e.g. <code>200</code>, <code>302</code>, <code>404</code>.`,
        score: 1109
    }),
    makeFieldItem({
        name: 'headers',
        type: 'object',
        desc: `HTTP response headers object, e.g. <code>{ 'content-type': 'text/html', 'set-cookie': [...] }</code>.`,
        score: 1108
    }),
    makeFieldItem({
        name: 'body',
        type: 'string?',
        badge: 'useBody',
        desc:
            `Decoded response body string — <b>only passed when <code>useBody</code> is enabled</b> (<code>options.useBody: true</code>). ` +
            `Set to any string to replace, <code>null</code> to remove, or leave unchanged / <code>undefined</code> to keep as-is.`,
        score: 1107
    })
];

// Only identifier-safe (non-hyphenated) HTTP header names are suggested after `.headers.`;
// the tooltip reminds users to use bracket notation for hyphenated headers and handle casing.
const HEADERS_NOTE =
    ` Tip: hyphenated headers (e.g. <code>headers['content-type']</code>, <code>headers['set-cookie']</code>) ` +
    `require bracket notation; header casing may vary.`;

const HEADERS_COMMON_ITEMS = [
    makeFieldItem({
        name: 'host',
        type: 'string',
        desc: `Target <code>Host</code> header value, e.g. <code>'aa.bb.com'</code>.${HEADERS_NOTE}`,
        score: 1050
    }),
    makeFieldItem({
        name: 'cookie',
        type: 'string',
        desc: `Request <code>Cookie</code> header string.${HEADERS_NOTE}`,
        score: 1049
    }),
    makeFieldItem({
        name: 'origin',
        type: 'string',
        desc: `Request <code>Origin</code> header value.${HEADERS_NOTE}`,
        score: 1048
    }),
    makeFieldItem({
        name: 'referer',
        type: 'string',
        desc: `Request <code>Referer</code> header value.${HEADERS_NOTE}`,
        score: 1047
    }),
    makeFieldItem({
        name: 'authorization',
        type: 'string',
        desc: `Request <code>Authorization</code> header value.${HEADERS_NOTE}`,
        score: 1046
    }),
    makeFieldItem({
        name: 'accept',
        type: 'string',
        desc: `Request <code>Accept</code> header value.${HEADERS_NOTE}`,
        score: 1045
    })
];

const makeSimpleItem = (name, meta, score, desc = '') => ({
    caption: name,
    value: name,
    meta,
    score,
    completerId: COMPLETER_ID,
    ...(desc ? { docHTML: buildDocHtml({ name, type: meta, desc }) } : {})
});

// Static methods on standard JS namespaces frequently used inside hack functions.
const BUILTIN_STATIC_MEMBERS = {
    Object: [
        makeSimpleItem('keys', 'Object', 1050, `Returns an array of an object's own enumerable property names.`),
        makeSimpleItem('entries', 'Object', 1049, `Returns an array of <code>[key, value]</code> pairs.`),
        makeSimpleItem('values', 'Object', 1048, `Returns an array of an object's own enumerable property values.`),
        makeSimpleItem('assign', 'Object', 1047, `Copies own enumerable properties from source objects to a target object.`),
        makeSimpleItem('fromEntries', 'Object', 1046, `Transforms a list of <code>[key, value]</code> pairs into an object.`),
        makeSimpleItem('hasOwn', 'Object', 1045, `Returns <code>true</code> if the object has the specified own property.`),
        makeSimpleItem('create', 'Object', 1044, `Creates a new object with the specified prototype.`)
    ],
    Array: [
        makeSimpleItem('isArray', 'Array', 1050, `Returns <code>true</code> if the value is an Array.`),
        makeSimpleItem('from', 'Array', 1049, `Creates a new Array from an iterable or array-like object.`)
    ],
    JSON: [
        makeSimpleItem('parse', 'JSON', 1050, `Parses a JSON string into a JavaScript value.`),
        makeSimpleItem('stringify', 'JSON', 1049, `Serializes a JavaScript value into a JSON string.`)
    ]
};

// Common String / Array / RegExp / URL instance members offered ONLY after an unknown `<expr>.`
// once the user has typed at least 1 character (`prefix.length >= 1`, e.g. `targetUrl.ho` -> `hostname`).
const COMMON_INSTANCE_MEMBERS = [
    'startsWith',
    'endsWith',
    'includes',
    'replace',
    'replaceAll',
    'split',
    'slice',
    'trim',
    'toLowerCase',
    'toUpperCase',
    'match',
    'indexOf',
    'length',
    'forEach',
    'map',
    'filter',
    'find',
    'findIndex',
    'some',
    'every',
    'push',
    'pop',
    'splice',
    'concat',
    'join',
    'test',
    'exec',
    'protocol',
    'hostname',
    'port',
    'pathname',
    'search',
    'searchParams',
    'href',
    'origin',
    'host'
].map((name, i) => makeSimpleItem(name, 'member', 600 - i));

// Curated JS language keywords valid inside a `new Function(...)` hack body.
// Intentionally excludes ES module keywords (`import`, `export`) and obsolete/unsafe ones (`with`, `eval`).
const SAFE_JS_KEYWORDS = [
    'const',
    'let',
    'return',
    'if',
    'else',
    'for',
    'while',
    'switch',
    'case',
    'break',
    'continue',
    'try',
    'catch',
    'finally',
    'throw',
    'new',
    'typeof',
    'instanceof',
    'in',
    'of',
    'true',
    'false',
    'null',
    'undefined',
    'async',
    'await'
].map((kw) => makeSimpleItem(kw, 'keyword', 400));

// Safe JS built-in globals available in Node's `new Function` runtime.
// Intentionally excludes browser DOM globals (`window`, `document`, `alert`) and CommonJS `require`.
const SAFE_JS_GLOBALS = [
    'URL',
    'URLSearchParams',
    'RegExp',
    'Object',
    'Array',
    'JSON',
    'Map',
    'Set',
    'Date',
    'Math',
    'Number',
    'String',
    'Boolean',
    'Error',
    'Promise',
    'parseInt',
    'parseFloat',
    'isNaN',
    'isFinite',
    'encodeURIComponent',
    'decodeURIComponent',
    'encodeURI',
    'decodeURI'
].map((name) => makeSimpleItem(name, 'global', 450));

/** Convert Ace's 0-based `{ row, column }` cursor position into a 1D character offset in `docText`. */
const getCursorOffset = (session, pos) => {
    let offset = 0;
    for (let row = 0; row < pos.row; row++) {
        // +1 accounts for the `\n` newline separator (editor uses `newLineMode: 'unix'`).
        offset += session.getLine(row).length + 1;
    }
    return offset + pos.column;
};

/**
 * Collect identifier tokens from `maskedSource` (ignoring comments and strings) and score them
 * between `500` and `600` based on how close they appear to the cursor.
 *
 * The exact token currently being typed at the cursor is skipped so typing `co` does not suggest
 * the half-typed fragment `co` back to the user as a "local" variable.
 */
const collectLocalCodeIdentifiers = (maskedSource, session, pos, prefix) => {
    const cursorOffset = getCursorOffset(session, pos);
    const activeStart = cursorOffset - (prefix?.length || 0);
    const scores = new Map();
    const docLen = Math.max(1, maskedSource.length);
    GLOBAL_IDENTIFIER_RE.lastIndex = 0;

    let match;
    while ((match = GLOBAL_IDENTIFIER_RE.exec(maskedSource)) !== null) {
        const word = match[0];
        const start = match.index;
        const end = start + word.length;
        // Skip the exact occurrence currently under the cursor.
        if (start <= cursorOffset && end >= activeStart && start >= activeStart - 1 && word === prefix) {
            continue;
        }
        // Ignore single-letter loop variables (`i`, `k`, `x`) to reduce dropdown clutter.
        if (word.length < 2) continue;
        const distance = Math.abs(start - cursorOffset);
        const score = 500 + Math.round((1 - Math.min(distance, docLen) / docLen) * 100);
        const prev = scores.get(word);
        if (prev === undefined || score > prev) {
            scores.set(word, score);
        }
    }

    const items = [];
    for (const [word, score] of scores.entries()) {
        items.push(makeSimpleItem(word, 'local', score));
    }
    return items;
};

/**
 * Merge multiple completion lists and keep only the first occurrence of each `item.value`.
 * Earlier lists take precedence (e.g. `paramItems` with `docHTML` beat plain `locals`, and
 * `locals` beat `SAFE_JS_KEYWORDS`). Needed because Ace's `FilteredList` only deduplicates
 * adjacent rows after sorting by score.
 */
const deduplicateByValue = (lists) => {
    const seen = new Set();
    const result = [];
    for (const list of lists) {
        for (const item of list) {
            if (!item?.value || seen.has(item.value)) continue;
            seen.add(item.value);
            result.push(item);
        }
    }
    return result;
};

/** Build a top-level completion item for an active inner parameter (e.g. `req` or `res`) with a field summary tooltip. */
const buildParamSummaryItem = (paramName, kind) => {
    const isRequest = kind === 'request';
    const fields = isRequest
        ? 'hostname, port, path, method, headers, protocol, proxyUrl, timeout, body?'
        : 'code, headers, body?';
    const label = isRequest ? 'requestOptions' : 'originalResponse';
    return {
        caption: paramName,
        value: paramName,
        meta: isRequest ? 'param (request)' : 'param (response)',
        score: 1050,
        completerId: COMPLETER_ID,
        docHTML: buildDocHtml({
            name: paramName,
            type: label,
            desc: `Fields: <code>{ ${fields} }</code>. Type <code>${escapeHtml(paramName)}.</code> to inspect fields.`
        })
    };
};

/**
 * Create the Ace custom completer passed to `enableBasicAutocompletion` and
 * `enableLiveAutocompletion` on each Hack Function AceEditor.
 *
 * Ace Completer contract:
 *   - `id`: unique completer identifier (`COMPLETER_ID`).
 *   - `triggerCharacters: ['.']`: tells Ace's `showLiveAutocomplete` to open immediately when `.`
 *     is typed, even though `prefix` is empty and `liveAutocompletionThreshold` is `2`.
 *   - `getCompletions(editor, session, pos, prefix, callback)`: computes candidate items for the
 *     current cursor position and invokes `callback(null, items)`. Returning `[]` suppresses the
 *     live popup completely.
 */
export function createHackFunctionCompleter() {
    return {
        id: COMPLETER_ID,
        triggerCharacters: ['.'],
        getCompletions(editor, session, pos, prefix, callback) {
            try {
                // Stage 0: Never trigger inside comments, JSDoc, strings, or regex literals.
                // (e.g. typing `https://aa.` inside `'https://aa.'` or `e.g.` in a comment).
                if (pos.column > 0 && typeof session.getTokenAt === 'function') {
                    const token = session.getTokenAt(pos.row, pos.column);
                    if (token?.type && NON_CODE_TOKEN_RE.test(token.type)) {
                        callback(null, []);
                        return;
                    }
                }

                // Slice the current line up to the start of the identifier prefix being typed.
                // Example: on `  req.pa|` (`pos.column = 8`, `prefix = 'pa'`), `lineBeforePrefix` is `'  req.'`.
                const line = session.getLine(pos.row) || '';
                const safePrefix = typeof prefix === 'string' ? prefix : '';
                const beforePrefixEnd = Math.max(0, pos.column - safePrefix.length);
                const lineBeforePrefix = line.slice(0, beforePrefixEnd);

                // Stage 1: Ignore dots that are spread/rest (`...`) or numeric decimals (`0.5`).
                if (NON_MEMBER_DOT_RE.test(lineBeforePrefix)) {
                    callback(null, []);
                    return;
                }

                const docText = session.getValue() || '';
                const params = extractHackInnerParamNames(docText);

                // Stage 2: `<obj>.headers.` / `<obj>?.headers.` / `headers.` -> common HTTP header keys.
                if (HEADERS_CHAIN_RE.test(lineBeforePrefix)) {
                    callback(null, HEADERS_COMMON_ITEMS);
                    return;
                }

                // Stage 3: `<receiver>.` or `<receiver>?.` -> match inferred params or built-in namespaces.
                const receiverMatch = MEMBER_RECEIVER_RE.exec(lineBeforePrefix);
                if (receiverMatch) {
                    const receiver = receiverMatch[1];

                    // Match the inferred 1st inner param (e.g. `req`) or canonical `requestOptions`
                    // (guarded so if someone oddly named their 2nd param `requestOptions`, it stays response).
                    const isRequestReceiver =
                        (params.requestParam && receiver === params.requestParam) ||
                        (receiver === 'requestOptions' && receiver !== params.responseParam);
                    if (isRequestReceiver) {
                        callback(
                            null,
                            params.hasResponseParam ? REQUEST_OPTIONS_HACK_RESPONSE_ITEMS : REQUEST_OPTIONS_HACK_REQUEST_ITEMS
                        );
                        return;
                    }

                    // Match the inferred 2nd inner param (e.g. `res`) or canonical `originalResponse`.
                    const isResponseReceiver =
                        (params.responseParam && receiver === params.responseParam) ||
                        (receiver === 'originalResponse' && receiver !== params.requestParam);
                    if (isResponseReceiver) {
                        callback(null, ORIGINAL_RESPONSE_ITEMS);
                        return;
                    }

                    // Static methods on `Object.`, `Array.`, `JSON.`.
                    if (Object.prototype.hasOwnProperty.call(BUILTIN_STATIC_MEMBERS, receiver)) {
                        callback(null, BUILTIN_STATIC_MEMBERS[receiver]);
                        return;
                    }

                    // Unknown receiver (e.g. `targetUrl.`): stay silent on bare `.` to avoid noise;
                    // once the user types >= 1 char (`targetUrl.ho`), suggest common instance members + locals.
                    if (!safePrefix) {
                        callback(null, []);
                        return;
                    }
                    const masked = maskCommentsAndStrings(docText);
                    const locals = collectLocalCodeIdentifiers(masked, session, pos, safePrefix);
                    callback(null, deduplicateByValue([COMMON_INSTANCE_MEMBERS, locals]));
                    return;
                }

                // Stage 4: Any other member access dot (e.g. `foo().`, `arr[0].`, `'abc'.`).
                // Same rule as unknown receivers: silent on empty prefix, helpful once >= 1 char is typed.
                if (ANY_MEMBER_DOT_RE.test(lineBeforePrefix)) {
                    if (!safePrefix) {
                        callback(null, []);
                        return;
                    }
                    const masked = maskCommentsAndStrings(docText);
                    const locals = collectLocalCodeIdentifiers(masked, session, pos, safePrefix);
                    callback(null, deduplicateByValue([COMMON_INSTANCE_MEMBERS, locals]));
                    return;
                }

                // Stage 5: Non-member identifier position (not after `.`).
                // Live autocomplete (`autoShown === true`) should never open on an empty prefix;
                // manual invocation via `Ctrl+Space` (`autoShown === false`) still shows suggestions.
                if (!safePrefix && editor?.completer?.autoShown) {
                    callback(null, []);
                    return;
                }

                // Promote only the parameter names actually declared in scope (so typing `return req`
                // does not keep the popup open with an out-of-scope phantom `requestOptions` match).
                const paramItems = [];
                if (params.requestParam && IDENTIFIER_RE.test(params.requestParam)) {
                    paramItems.push(buildParamSummaryItem(params.requestParam, 'request', params.hasResponseParam));
                }
                if (params.responseParam && IDENTIFIER_RE.test(params.responseParam)) {
                    paramItems.push(buildParamSummaryItem(params.responseParam, 'response', true));
                }

                const masked = maskCommentsAndStrings(docText);
                const locals = collectLocalCodeIdentifiers(masked, session, pos, safePrefix);
                callback(null, deduplicateByValue([paramItems, locals, SAFE_JS_GLOBALS, SAFE_JS_KEYWORDS]));
            } catch (_err) {
                // Never throw out of an Ace completer callback (would leave Ace's popup stuck in loading state).
                callback(null, []);
            }
        }
    };
}
