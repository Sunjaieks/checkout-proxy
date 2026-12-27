/**
 * Pure helpers for the MCP `manage_hack_function` tool: turn an AI-supplied hack function
 * (name + usage comment + nested function expression + optional useBody flag) into the exact
 * `{ name, description, body, options: { useBody } }` entry stored in
 * `reusableHackFunctions.functions`, and find the fixed rules that call a function by name.
 *
 * No Electron imports: the entry is built with the same generator used by the editor and
 * proven callable with the same `createReusableFunction` the runtime uses, so a function
 * that passes here instantiates exactly as one written in [Edit Config]->[hack functions].
 */

import { compressToObject, validateHackFunctionBodyAst } from '../generator/generator';
import { createReusableFunction } from '../util/sharedUtil';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const RULE_BUCKETS = Object.freeze(['httpFixedRule', 'httpsFixedRule']);
const HACK_FIELDS = Object.freeze(['hackRequest', 'hackResponse']);

/**
 * Normalise a usage comment into a block comment. A full `/* ... *\/` block is kept as-is;
 * plain text is wrapped into a JSDoc block line by line. A `*\/` anywhere but the very end
 * would close the comment early and turn the rest into code, so it is rejected.
 */
const toBlockComment = (usage) => {
    const text = usage.trim();
    if (text.startsWith('/*')) {
        if (!text.endsWith('*/') || text.length < 4) {
            throw new Error('"usage" starts a /* */ comment block but does not end with "*/".');
        }
        if (text.slice(2, -2).includes('*/')) {
            throw new Error('"usage" must be ONE comment block: it contains "*/" before its end.');
        }
        return text;
    }
    if (text.includes('*/')) {
        throw new Error('"usage" must not contain "*/" — it would end the comment block early.');
    }
    const lines = text.split(/\r?\n/).map((line) => ` * ${line}`.trimEnd());
    return `/**\n${lines.join('\n')}\n */`;
};

/**
 * Build the stored `reusableHackFunctions.functions` entry for one function.
 *
 * @param {{ name: string, usage: string, definition: string, useBody?: boolean }} fn
 * @returns {Promise<{ name: string, description: string, body: string, options: { useBody: boolean } }>}
 * @throws {Error} with a message fit to show the caller when anything is invalid
 */
export async function buildHackFunctionEntry({ name, usage, definition, useBody = false }) {
    if (typeof name !== 'string' || !IDENTIFIER.test(name)) {
        throw new Error(`Hack function name ${JSON.stringify(name)} is not a valid JavaScript identifier.`);
    }
    if (name.startsWith('__')) {
        throw new Error(`Hack function name "${name}" must not start with "__" — those are editor-only samples.`);
    }
    if (typeof usage !== 'string' || !usage.trim()) {
        throw new Error(`"usage" is required for "${name}": a JSDoc comment documenting its parameters.`);
    }
    if (typeof definition !== 'string' || !definition.trim()) {
        throw new Error(
            `"definition" is required for "${name}": a nested function expression such as ` +
                '"(a) => (requestOptions) => requestOptions".'
        );
    }
    if (typeof useBody !== 'boolean') {
        throw new Error(`"useBody" for "${name}" must be a boolean (true or false).`);
    }
    const comment = toBlockComment(usage);
    const source = `${comment}\nconst ${name} = ${definition.trim()};`;

    let compressed;
    try {
        compressed = await compressToObject(source);
    } catch (e) {
        if (e instanceof SyntaxError) {
            throw new Error(`Hack function "${name}" does not compile: ${e.message}`);
        }
        throw new Error(`Hack function "${name}": ${(e && e.message) || String(e)}`);
    }
    const names = Object.keys(compressed);
    if (names.length !== 1 || names[0] !== name) {
        throw new Error(
            `"definition" of "${name}" must be exactly one arrow function expression; ` +
                (names.length === 0
                    ? 'it is not a function.'
                    : `it also declares: ${names.filter((n) => n !== name).join(', ')}.`)
        );
    }
    const [storedComment, minified] = compressed[name];
    validateHackFunctionBodyAst(name, minified);

    let instance;
    try {
        instance = createReusableFunction(minified);
    } catch (e) {
        throw new Error(`Hack function "${name}" cannot be instantiated: ${(e && e.message) || String(e)}`);
    }
    if (typeof instance !== 'function') {
        throw new Error(`"definition" of "${name}" does not evaluate to a function.`);
    }
    return {
        name,
        description: storedComment,
        body: minified,
        options: {
            useBody
        }
    };
}

const escapeRegExp = (s) => s.replace(/[$]/g, '\\$&');

/**
 * List every fixed rule whose `hackRequest` / `hackResponse` calls `name(...)`, across the
 * profiles and the `globalSettings.profileSet` rule sets, e.g.
 *   "profile[0] alpha > httpsFixedRule[a.com:443] hackRequest"
 *   "globalSettings.profileSet[stgTool] > httpFixedRule[b.com:80] hackResponse"
 */
export function findHackFunctionReferences(config, name) {
    if (!config || typeof config !== 'object' || typeof name !== 'string' || !name) return [];
    const callPattern = new RegExp(`^${escapeRegExp(name)}\\s*\\(`);
    const refs = [];
    const scan = (label, ruleOwner) => {
        if (!ruleOwner || typeof ruleOwner !== 'object') return;
        RULE_BUCKETS.forEach((bucket) => {
            const rules = ruleOwner[bucket];
            if (!rules || typeof rules !== 'object') return;
            Object.entries(rules).forEach(([key, rule]) => {
                if (!rule || typeof rule !== 'object') return;
                HACK_FIELDS.forEach((field) => {
                    const items = Array.isArray(rule[field]) ? rule[field] : [];
                    if (items.some((item) => typeof item === 'string' && callPattern.test(item.trim()))) {
                        refs.push(`${label} > ${bucket}[${key}] ${field}`);
                    }
                });
            });
        });
    };
    (Array.isArray(config.profile) ? config.profile : []).forEach((profile, i) =>
        scan(`profile[${i}] ${profile && profile.name}`, profile && profile.proxy)
    );
    const profileSet = config.globalSettings && config.globalSettings.profileSet;
    if (profileSet && typeof profileSet === 'object') {
        Object.entries(profileSet).forEach(([setName, set]) => scan(`globalSettings.profileSet[${setName}]`, set));
    }
    return refs;
}
