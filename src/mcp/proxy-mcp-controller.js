/**
 * Proxy MCP controller — pure, transport-agnostic logic for the MCP tools that
 * let an AI client drive Checkout-Proxy. It owns:
 *   - the MCP tool definitions (name / description / JSON-Schema input),
 *   - `callTool(name, args)` which validates arguments and delegates to injected
 *     proxy-control handlers, then formats an MCP tool result,
 *   - profile-reference resolution and `toBeDecided` defaulting that mirror the
 *     app's UI behaviour,
 *   - serialization of tool calls so concurrent requests cannot interleave
 *     proxy start/stop operations.
 *
 * This module intentionally has NO dependency on Electron, Node `http`, or the
 * main process, so it can be unit-tested in isolation. The integration layer
 * (main process) supplies `handlers` that actually mutate/read proxy state.
 *
 * Active profile index convention (shared with the main process):
 *   -9 = nothing running, -1 = Direct Connect, >= 0 = profile at that index.
 */

import { buildHackFunctionEntry, findHackFunctionReferences } from './hack-function-entry';

export const TOOL_NAMES = Object.freeze({
    START_PROFILE: 'start_profile',
    STOP_PROXY: 'stop_proxy',
    DIRECT_CONNECT: 'direct_connect',
    LIST_PROFILES: 'list_profiles',
    GET_EFFECTIVE_PROFILE: 'get_effective_profile',
    GET_CONFIGURATION: 'get_configuration',
    GET_USAGE_GUIDE: 'get_usage_guide',
    MANAGE_PROFILE: 'manage_profile',
    GET_HACK_FUNCTION_GUIDE: 'get_hack_function_guide',
    MANAGE_HACK_FUNCTION: 'manage_hack_function'
});

const ACTIVE_INDEX_NONE = -9;
const ACTIVE_INDEX_DIRECT = -1;

export const PROFILE_ACTIONS = Object.freeze(['add', 'edit', 'remove']);
export const HACK_FUNCTION_ACTIONS = Object.freeze(['add', 'edit', 'remove']);
const HACK_FUNCTION_CHANGE_KEYS = Object.freeze(['action', 'name', 'usage', 'definition', 'useBody']);
// Each add/edit compiles and minifies on the Electron main thread, so one call is kept small.
const MAX_HACK_FUNCTION_CHANGES = 20;

// The only `globalSettings` sections this tool may rewrite. `ai` is deliberately absent:
// it holds the MCP server's own enable flag/port and the AI Desktop launcher command, so
// letting a client edit it would let an AI switch off (or relocate) the very channel the
// user controls it through. Everything else under globalSettings is shared configuration
// the user legitimately wants an assistant to maintain.
export const EDITABLE_GLOBAL_SETTINGS_KEYS = Object.freeze(['others', 'substitute', 'profileSet']);

// Keys that belong to the configuration root, not to a single profile. A profile body
// carrying any of these is either the whole configuration passed by mistake or an attempt
// to reach global state through the wrong argument — both are rejected before anything is
// written. (globalSettings has its own argument; see `globalSettingsJson`.)
const NON_PROFILE_KEYS = Object.freeze(['globalSettings', 'reusableHackFunctions', 'appPort', 'configVersion', 'profile']);

const POSITION_KEYS = Object.freeze(['index', 'insertAfter', 'insertBefore']);

/**
 * Describe the running mode from the active profile index.
 */
export const describeMode = (activeProfileIndex) => {
    if (activeProfileIndex === ACTIVE_INDEX_DIRECT) return 'direct-connect';
    if (Number.isInteger(activeProfileIndex) && activeProfileIndex >= 0) return 'profile';
    return 'stopped';
};

/**
 * Parse a profile's `toBeDecided` array (e.g. ["proxyPort=5801,5802", "env=stg,prod"])
 * into a structured list of `{ name, options }`. Malformed entries are skipped.
 */
export const parseToBeDecidedSpec = (toBeDecided) => {
    if (!Array.isArray(toBeDecided)) return [];
    return toBeDecided.reduce((acc, item) => {
        if (typeof item !== 'string' || !item.trim()) return acc;
        const eq = item.indexOf('=');
        const name = (eq === -1 ? item : item.slice(0, eq)).trim();
        if (!name) return acc;
        const optionsStr = eq === -1 ? '' : item.slice(eq + 1);
        const options = optionsStr
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        acc.push({ name, options });
        return acc;
    }, []);
};

/**
 * Resolve a profile reference (exact name, or zero-based index as number or
 * numeric string) to a valid profile index, or `null` when not found.
 * Name matches take precedence over numeric-string indices.
 */
export const resolveProfileIndex = (profiles, profileRef) => {
    const list = Array.isArray(profiles) ? profiles : [];
    if (Number.isInteger(profileRef)) {
        return profileRef >= 0 && profileRef < list.length ? profileRef : null;
    }
    if (typeof profileRef === 'string') {
        const trimmed = profileRef.trim();
        if (!trimmed) return null;
        const byName = list.findIndex((p) => p && p.name === trimmed);
        if (byName >= 0) return byName;
        if (/^\d+$/.test(trimmed)) {
            const idx = Number.parseInt(trimmed, 10);
            return idx >= 0 && idx < list.length ? idx : null;
        }
    }
    return null;
};

/**
 * Read the `functions` array out of a v4 `reusableHackFunctions` object (`{ functions: [...] }`).
 */
const getHackFunctionList = (container) => (Array.isArray(container?.functions) ? container.functions : []);

/**
 * Read one `reusableHackFunctions.functions` entry (`{ name, description, body, options: { useBody } }`).
 */
const readHackEntry = (entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { name: '', usage: '', definition: '', useBody: false };
    }
    return {
        name: typeof entry.name === 'string' ? entry.name.trim() : '',
        usage: typeof entry.description === 'string' ? entry.description.trim() : '',
        definition: typeof entry.body === 'string' ? entry.body.trim() : '',
        useBody: entry.options?.useBody === true
    };
};

/**
 * Describe the hack functions a profile can actually call, so an AI client can use them
 * without guessing at their signatures.
 *
 * Only functions present in the *live* configuration are listed — a built-in the user
 * deleted is not callable and must not be advertised. `factory` is the shipped
 * `default-config.json` `reusableHackFunctions` object, used solely to mark which entries
 * are built-ins.
 *
 * An entry whose `description` comment is missing or empty is reported with `usage: null`
 * and `doNotUse: true`. Its documentation is its contract, so without one there is no way
 * to know what arguments it takes; it is surfaced (rather than hidden) only so a client can
 * see it exists and tell the user to document it.
 */
export const describeHackFunctions = (current, factory) => {
    const currentList = getHackFunctionList(current);
    const factoryNames = new Set(
        getHackFunctionList(factory)
            .map((f) => (typeof f?.name === 'string' ? f.name.trim() : ''))
            .filter(Boolean)
    );
    return currentList.reduce((acc, item) => {
        const { name, usage, definition, useBody } = readHackEntry(item);
        if (!name || !definition) return acc; // no name or body -> nothing is registered at runtime
        acc.push({
            name,
            builtIn: factoryNames.has(name),
            useBody,
            usage: usage || null,
            definition,
            ...(usage ? {} : { doNotUse: true })
        });
        return acc;
    }, []);
};

/**
 * Validate the profile body supplied to `manage_profile`. Returns an error message
 * string, or `null` when the body is shaped like a single profile. Deeper validation
 * (wildcards, toBeDecided limits, decorator type) is left to the app's own
 * `checkProfile`, which runs on the main-process side just as it does for the UI.
 */
export const validateProfileBody = (profileJson) => {
    if (!profileJson || typeof profileJson !== 'object' || Array.isArray(profileJson)) {
        return 'Argument "profileJson" must be a profile object, e.g. {"name":"my-profile","proxy":{ ... }}.';
    }
    const offending = NON_PROFILE_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(profileJson, key));
    if (offending.length > 0) {
        return (
            `"profileJson" must contain only the fields of ONE profile, but it carries configuration-root key(s): ` +
            `${offending.join(', ')}. This tool edits the "profile" array only — it can never change globalSettings ` +
            'or reusableHackFunctions. Pass just the profile object (name, decorator, toBeDecided, substitute, proxy).'
        );
    }
    if (typeof profileJson.name !== 'string' || !profileJson.name.trim()) {
        return 'The profile object requires a non-empty "name".';
    }
    return null;
};

/**
 * Validate the `globalSettings` body supplied to `manage_profile`'s
 * `edit-global-settings` action. Returns an error message string, or `null` when the body
 * is an object made up only of editable sections.
 *
 * The body is a *partial* globalSettings: each section it carries replaces the stored one
 * wholesale, and sections it omits are left untouched. Deeper validation (fixed-rule
 * wildcards inside profileSet) is left to the app's own `checkGlobalSettings`, which runs
 * main-process side exactly as it does for the UI.
 */
export const validateGlobalSettingsBody = (globalSettingsJson) => {
    if (!globalSettingsJson || typeof globalSettingsJson !== 'object' || Array.isArray(globalSettingsJson)) {
        return (
            'Argument "globalSettingsJson" must be an object holding the globalSettings sections to replace, ' +
            'e.g. {"substitute":{ ... }} or {"profileSet":{ ... }}.'
        );
    }
    const keys = Object.keys(globalSettingsJson);
    if (keys.length === 0) {
        return `"globalSettingsJson" is empty. Include at least one of: ${EDITABLE_GLOBAL_SETTINGS_KEYS.join(', ')}.`;
    }
    const forbidden = keys.filter((key) => !EDITABLE_GLOBAL_SETTINGS_KEYS.includes(key));
    if (forbidden.length > 0) {
        const mentionsAi = forbidden.includes('ai');
        return (
            `"globalSettingsJson" may only contain ${EDITABLE_GLOBAL_SETTINGS_KEYS.join(', ')}, but it carries: ` +
            `${forbidden.join(', ')}. ` +
            (mentionsAi
                ? '"ai" holds the MCP server and AI Desktop settings and can never be changed through this tool — ' +
                  'propose the JSON and ask the user to apply it in [Edit Config]->[global settings]->[AI]. '
                : '') +
            'Pass only the sections you intend to replace; anything else must be edited by the user in [Edit Config].'
        );
    }
    const notAnObject = keys.filter((key) => {
        const section = globalSettingsJson[key];
        return !section || typeof section !== 'object' || Array.isArray(section);
    });
    if (notAnObject.length > 0) {
        return `Each globalSettings section must be an object; these are not: ${notAnObject.join(', ')}.`;
    }
    return null;
};

/**
 * Work out where an `add` lands. The underlying save operation inserts at
 * `anchorIndex + 1`, so every positioning form is normalised to that anchor:
 *   - `index`        — the zero-based slot the new profile should occupy
 *   - `insertAfter`  — name/index of the profile that should precede it
 *   - `insertBefore` — name/index of the profile that should follow it
 *   - none of them   — append to the end of the list
 * Returns `{ anchorIndex, targetIndex }`, or `{ error }` when the request is ambiguous
 * or the referenced neighbour does not exist.
 */
export const resolveInsertAnchor = (profiles, args = {}) => {
    const list = Array.isArray(profiles) ? profiles : [];
    const given = POSITION_KEYS.filter((key) => args[key] !== undefined && args[key] !== null && args[key] !== '');
    if (given.length > 1) {
        return { error: `Provide at most one of "index", "insertAfter", "insertBefore" (got: ${given.join(', ')}).` };
    }
    if (given.length === 0) {
        return { anchorIndex: list.length - 1, targetIndex: list.length };
    }
    if (given[0] === 'index') {
        const { index } = args;
        if (!Number.isInteger(index) || index < 0 || index > list.length) {
            return {
                error: `"index" must be an integer between 0 and ${list.length} — the position the new profile occupies after insertion.`
            };
        }
        return { anchorIndex: index - 1, targetIndex: index };
    }
    const ref = args[given[0]];
    const neighbour = resolveProfileIndex(list, ref);
    if (neighbour === null) {
        return {
            error: `Profile not found for "${given[0]}": ${JSON.stringify(ref)}. Call "list_profiles" to see available names and indices.`
        };
    }
    return given[0] === 'insertAfter'
        ? { anchorIndex: neighbour, targetIndex: neighbour + 1 }
        : { anchorIndex: neighbour - 1, targetIndex: neighbour };
};

/**
 * Build the effective `toBeDecided` value map for starting a profile, mirroring
 * the UI: provided values win; omitted placeholders default to their first
 * suggested option (or empty string). Returns the value map plus human-readable
 * warnings about defaulting / unknown keys / off-list values.
 */
export const buildDecided = (spec, provided) => {
    const decided = {};
    const warnings = [];
    const providedObj = provided && typeof provided === 'object' && !Array.isArray(provided) ? provided : {};
    spec.forEach(({ name, options }) => {
        if (Object.prototype.hasOwnProperty.call(providedObj, name) && providedObj[name] != null) {
            decided[name] = String(providedObj[name]);
            if (options.length > 0 && !options.includes(decided[name])) {
                warnings.push(
                    `Value "${decided[name]}" for "${name}" is not among suggested options [${options.join(', ')}]; using it anyway.`
                );
            }
        } else {
            decided[name] = options.length > 0 ? options[0] : '';
            if (options.length > 0) {
                warnings.push(`"${name}" not provided; defaulting to first option "${options[0]}".`);
            } else {
                warnings.push(`"${name}" not provided and has no suggested options; defaulting to empty string.`);
            }
        }
    });
    Object.keys(providedObj).forEach((key) => {
        if (!spec.find((s) => s.name === key)) {
            warnings.push(`Provided toBeDecided key "${key}" is not used by this profile and was ignored.`);
        }
    });
    return { decided, warnings };
};

/**
 * Produce a JSON-serializable copy of a prepared/effective profile. The prepared
 * profile carries instantiated hack functions (non-serializable); we drop those
 * and surface the original hack source strings (kept by the main process as
 * `rawHackRequest` / `rawHackResponse`) under `hackRequest` / `hackResponse`.
 */
export const toSerializableProfile = (profile) => {
    if (!profile || typeof profile !== 'object') return null;
    const clone = JSON.parse(JSON.stringify(profile, (key, value) => (typeof value === 'function' ? undefined : value)));
    const restoreRawHacks = (rules) => {
        if (!rules || typeof rules !== 'object') return;
        Object.values(rules).forEach((rule) => {
            if (!rule || typeof rule !== 'object') return;
            if ('rawHackRequest' in rule) {
                rule.hackRequest = rule.rawHackRequest;
                delete rule.rawHackRequest;
            }
            if ('rawHackResponse' in rule) {
                rule.hackResponse = rule.rawHackResponse;
                delete rule.rawHackResponse;
            }
        });
    };
    restoreRawHacks(clone && clone.proxy && clone.proxy.httpFixedRule);
    restoreRawHacks(clone && clone.proxy && clone.proxy.httpsFixedRule);
    return clone;
};

const buildToolDefinitions = () => [
    {
        name: TOOL_NAMES.START_PROFILE,
        description:
            'Start a Checkout-Proxy profile by name or index — the same effect as a user clicking "Start" on a ' +
            'profile in the app. If the profile defines "toBeDecided" placeholders, supply their chosen values via ' +
            'the "toBeDecided" object (e.g. {"proxyPort":"5801"}); any omitted placeholder defaults to its first ' +
            'suggested option. The suggested options reported by "list_profiles" are hints, not a restrictive enum ' +
            '— if the user names a value that is not among them, do NOT stop and ask the user to confirm; call this ' +
            'tool with that value exactly as given. The profile still starts and the result carries a warning ' +
            'noting the value fell outside the suggested list — relay that warning to the user AFTER starting, ' +
            'as a heads-up rather than a gate. Starting a profile stops any currently running proxy first. Use ' +
            '"list_profiles" to discover profile names and their required placeholders.',
        inputSchema: {
            type: 'object',
            properties: {
                profile: {
                    description: 'The profile to start: either its exact name (string) or its zero-based index (integer).',
                    type: ['string', 'integer']
                },
                toBeDecided: {
                    description:
                        'Optional map of placeholder name to chosen value for this profile\'s "toBeDecided" fields, ' +
                        'e.g. {"proxyPort":"5801"}. Any string is accepted, including one outside the suggested ' +
                        'options "list_profiles" reports — pass the user\'s value straight through without asking ' +
                        'for confirmation first; the tool call still succeeds and reports a warning you can relay ' +
                        'afterward.',
                    type: 'object',
                    additionalProperties: { type: 'string' }
                }
            },
            required: ['profile'],
            additionalProperties: false
        }
    },
    {
        name: TOOL_NAMES.STOP_PROXY,
        description:
            'Stop all running Checkout-Proxy servers — the same effect as clicking "Stop" in the app. Safe to call ' +
            'even when nothing is running.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.DIRECT_CONNECT,
        description:
            'Start the proxy in "Direct Connect" mode: it runs with no fixed routing rules and no upstream proxy, ' +
            'tunneling traffic directly to its destination. The same effect as clicking "Direct Connect" in the app.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.LIST_PROFILES,
        description:
            'List all available proxy profiles (index, name, and any required "toBeDecided" placeholders with their ' +
            'suggested options) and report which profile, if any, is currently running.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.GET_EFFECTIVE_PROFILE,
        description:
            'Return the effective (fully-resolved) profile of the currently running proxy — with placeholders ' +
            'substituted and global profiles merged — along with the current run status. Returns no effective ' +
            'profile when the proxy is stopped or in Direct Connect mode.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.GET_CONFIGURATION,
        description:
            'Return the entire current Checkout-Proxy configuration as JSON — every profile plus globalSettings ' +
            '(profileSet, substitute, others, ai), reusableHackFunctions, appPort and configVersion — exactly as ' +
            "stored on disk, with placeholders NOT substituted. Use this to read the user's existing setup before " +
            'editing it, to answer questions about how it is configured, or as the starting point for proposing ' +
            'configuration changes. For the resolved (placeholder-substituted, global-profile-merged) profile of the ' +
            'running proxy, use "get_effective_profile" instead.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.GET_USAGE_GUIDE,
        description:
            'Return the full Checkout-Proxy user guide (the README) as Markdown: how the configuration JSON is ' +
            'structured and what every field means, profiles, global profiles / profileSet, placeholders ' +
            '(toBeDecided / substitute), fixed rules, wildcard matching, hack functions, the MCP tools, and Tips for ' +
            'designing profiles. Read this FIRST whenever the user asks how to configure Checkout-Proxy, what a field ' +
            "does, or how to design a profile, so your guidance and any configuration you produce follow the app's " +
            'rules. Pair it with "get_configuration" to inspect the user\'s current setup.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: TOOL_NAMES.MANAGE_PROFILE,
        description:
            'Write to the user\'s configuration in ONE atomic save: a single proxy profile (via "action") and/or the ' +
            'shared globalSettings sections (via "globalSettingsJson"). Both parameters are independent, so one call ' +
            'can do either or both: (a) profile only — "action" plus its profile arguments; (b) globalSettings only ' +
            '— "globalSettingsJson" and NO "action"; (c) both together — "action" plus "globalSettingsJson", which ' +
            'is the right shape for "define a shared rule set and make this profile use it": it applies as one write ' +
            '(all or nothing) and stops/restarts the proxy once instead of twice. WHICH PART DOES THE CHANGE BELONG ' +
            'IN? Put it in the PROFILE when it affects only that profile: its proxyUrl, its own ' +
            'hostUsingProxy/hostBypassProxy, its own httpFixedRule/httpsFixedRule entries, which global profiles it ' +
            'pulls in via proxy.globalProfile, its toBeDecided placeholders, its own substitute, its name/decorator. ' +
            'Put it in globalSettings when it is SHARED ACROSS profiles: a named rule set under "profileSet" that ' +
            'several profiles reference by name, a "substitute" value many profiles interpolate, or an app-wide ' +
            'toggle under "others" (addAgentHeader, recording). Rule of thumb: "for this profile" means the profile; ' +
            '"everywhere", "for all profiles", "globally", or a value already referenced from more than one profile ' +
            'means globalSettings. When a shared rule is duplicated across profiles, prefer moving it into ' +
            'profileSet over copying it again. GLOBAL SETTINGS SCOPE. "globalSettingsJson" may carry ONLY "others", ' +
            '"substitute" and "profileSet". This tool can NEVER touch globalSettings.ai (the MCP server enable ' +
            'flag/port and the AI Desktop command), reusableHackFunctions, appPort or configVersion — for ai, ' +
            'appPort and configVersion, propose the JSON and ask the user to apply it in [Edit Config]; hack ' +
            'functions in reusableHackFunctions are written only with "manage_hack_function". Each section you send REPLACES the ' +
            'stored one entirely; sections you omit are left untouched. So to add one key to "substitute", send the ' +
            'existing substitute object from "get_configuration" plus your new key — sending only the new key ' +
            'deletes the rest. PROTOCOL IS MANDATORY, PORT IS NOT. Every URL-valued field ("proxyUrl", a fixed ' +
            'rule\'s "target" / "customizedProxy") MUST carry an explicit scheme — "https://new.example.com"; a ' +
            'missing port is fine and defaults (80 for http, 443 for https, 1080 for socks). If the user names a ' +
            'domain without saying http, https, or (for an upstream proxy only) a SOCKS variant, STOP and ASK THEM ' +
            'before calling this tool — do not guess. The scheme also decides which fixed-rule bucket a domain ' +
            'belongs in: "httpFixedRule" for http, "httpsFixedRule" for https. FIXED-RULE KEYS. In "httpFixedRule" / ' +
            '"httpsFixedRule" (both in a profile and in globalSettings.profileSet), wildcard "*" is allowed ONLY at ' +
            'the start and/or end of the domain part (e.g. "*.example.com", "api.*:8080", "api.*:{{port}}", ' +
            '"*internal*"), never in the middle of a domain ("a.*.com") and NEVER in the port ("example.com:*" is ' +
            'rejected). Each rule matches a SINGLE port: it must be omitted (defaults to 80/443), a concrete integer ' +
            '1-65535, or a "{{placeholder}}" (which must resolve to 1-65535 on start). HOST PROXY LISTS. ' +
            '"hostUsingProxy" and "hostBypassProxy" take hostnames only (NO ":port" — an entry like ' +
            '"example.com:8080" never matches) and match ALL ports across HTTP/HTTPS/WS/WSS. Local hosts ' +
            '("localhost", "127.0.0.1", "::1") are NOT automatically excluded, and "hostUsingProxy" matches are still ' +
            'TLS-MITM intercepted even when "proxyUrl" is empty — so avoid putting "*" in "hostUsingProxy" unless ' +
            'explicitly requested (prefer targeted empty "{}" fixed rules for direct-connect inspection, and list ' +
            'local hosts in "hostBypassProxy" when using "*"). Multiple "globalProfile" entries (which also ' +
            'support "{{placeholder}}") merge in order ([...firstGlobal, ...secondGlobal, ...profile] for hacks; the ' +
            'first global profile wins non-hack fields when the profile itself does not define that key). ' +
            'PREREQUISITE CALLS. Two are MANDATORY ' +
            'before every call to this tool: (1) "get_usage_guide" — it defines what every profile field means and ' +
            'the design conventions your profile must follow, so never write a profile from memory; (2) ' +
            '"get_configuration" — the profiles as actually stored, so you edit the real thing instead of an assumed ' +
            'one. A third, "get_hack_function_guide", is MANDATORY whenever hacks are involved at all: either the ' +
            'profile you are editing/removing already contains hackRequest or hackResponse, or the profile you are ' +
            'about to write will contain them. Otherwise it is not needed. "hackRequest" AND "hackResponse" ARE THE ' +
            "LAST RESORT. They can run arbitrary JavaScript against the user's live traffic. Satisfy the " +
            'requirement with ANY OTHER FIELD of the profile first — every field except "hackRequest" and ' +
            '"hackResponse" is fair game (the rule key itself, "target", "customizedProxy", "keepHostHeader", ' +
            '"bypassCors", "proxyUrl", "hostUsingProxy", "hostBypassProxy", "globalProfile", "substitute", ' +
            '"toBeDecided", ...). Add "hackRequest" or "hackResponse" ONLY when no other field can express what the ' +
            'user asked for, and say plainly why the other fields fell short. action="edit" REPLACES the whole ' +
            'target profile, so send the complete profile object (start from the existing one and apply your ' +
            'changes) — omitted fields are dropped. action="add" inserts a new profile; position it with exactly one ' +
            'of "index", "insertAfter" or "insertBefore", or omit all three to append at the end. action="remove" ' +
            'deletes the target profile permanently — confirm with the user first. Omitting "action" entirely means ' +
            '"change only globalSettings"; the profile arguments must then be omitted too. Every save stops the ' +
            'running proxy. It is restarted afterwards when the change allows it: editing a profile other than the ' +
            'running one, or changing globalSettings without an "add"/"remove", restarts the running profile; ' +
            'editing the running profile itself restarts it only when its placeholder values still fit the new ' +
            'toBeDecided. "add" and "remove" always leave the proxy stopped (profile indices shift), even when ' +
            'combined with a globalSettings change — call "start_profile" afterwards if the user wants it running. ' +
            "ALWAYS GET THE USER'S EXPLICIT CONFIRMATION BEFORE CALLING THIS TOOL — it writes to their " +
            'configuration file and there is no undo. YOU MUST SHOW THEM WHAT WILL CHANGE FIRST: for "edit" a diff ' +
            'of the stored profile against your new one, for "add" the complete new profile JSON and where it will ' +
            'be inserted, for "remove" the name and JSON of the profile about to be deleted, and for any ' +
            '"globalSettingsJson" a diff of each stored section against your replacement. When a call does both, ' +
            'show both halves. Wait for the user to approve, then call. A globalSettings change deserves extra care: ' +
            'profileSet and substitute are shared, so one change can alter the routing of EVERY profile that ' +
            'references them — say which profiles are affected.',
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    description:
                        'What to do with a profile: "add" a new one, "edit" (fully replace) an existing one, or ' +
                        '"remove" one. Omit it entirely when the call changes only globalSettings.',
                    type: 'string',
                    enum: [...PROFILE_ACTIONS]
                },
                profile: {
                    description:
                        'For "edit" and "remove": the profile to target, either its exact name (string, first match ' +
                        'wins) or its zero-based index (integer). Not used by "add".',
                    type: ['string', 'integer']
                },
                profileJson: {
                    description:
                        'For "add" and "edit": the complete profile object — {"name": "...", "decorator"?, ' +
                        '"toBeDecided"?, "substitute"?, "proxy": { ... }}. Must NOT contain globalSettings, ' +
                        'reusableHackFunctions, appPort, configVersion or profile. Every URL inside "proxy" ' +
                        '("proxyUrl", a fixed rule\'s "target"/"customizedProxy") MUST include an explicit scheme ' +
                        '(http/https, or SOCKS for an upstream proxy). Ask the user if they have not clarified. ' +
                        'Fixed-rule keys allow "*" only at the start/end of the domain (never in ports); the port ' +
                        'must be omitted, 1-65535, or a {{placeholder}}.',
                    type: 'object'
                },
                globalSettingsJson: {
                    description:
                        'OPTIONAL, and independent of "action": the globalSettings sections to replace. Supply it ' +
                        'alone to change only globalSettings, or together with an "action" to change a profile and ' +
                        'globalSettings in one atomic save. Allowed keys are "others", "substitute" and ' +
                        '"profileSet" — "ai" is rejected. Each section given replaces the stored one in full (send ' +
                        'the existing content plus your change, or you will delete the rest); sections omitted are ' +
                        'left untouched. Every URL inside a "profileSet" entry\'s fixed rules MUST include an ' +
                        'explicit scheme, same as in a profile\'s "proxy". Ask the user if they have not clarified. ' +
                        'Fixed-rule keys allow "*" only at the start/end of the domain (never in ports); the port ' +
                        'must be omitted, 1-65535, or a {{placeholder}}.',
                    type: 'object'
                },
                index: {
                    description:
                        'For "add" only: the zero-based position the new profile should occupy after insertion ' +
                        '(0 puts it first, the profile count appends it last).',
                    type: 'integer',
                    minimum: 0
                },
                insertAfter: {
                    description:
                        'For "add" only: name or zero-based index of the profile the new one should be placed ' +
                        'immediately AFTER.',
                    type: ['string', 'integer']
                },
                insertBefore: {
                    description:
                        'For "add" only: name or zero-based index of the profile the new one should be placed ' +
                        'immediately BEFORE.',
                    type: ['string', 'integer']
                }
            },
            additionalProperties: false
        }
    },
    {
        name: TOOL_NAMES.GET_HACK_FUNCTION_GUIDE,
        description:
            'The guide to hack functions: list the reusable hack functions this configuration makes available to a ' +
            'profile, each with its usage documentation (parameters, what it modifies, and a ready-to-paste example) ' +
            'and its source, plus an "authoring" section with the exact signatures, the requestOptions / response ' +
            'data model, and the body contract (how a function reads and replaces a request or response body). ' +
            'Pass "name" to get just one function. Hack functions are called from a fixed rule\'s "hackRequest" / ' +
            '"hackResponse" arrays as "functionName(initArgs)" — hackRequest runs just before the request goes to ' +
            'the target server, hackResponse just after its response comes back. Checkout-Proxy ships built-ins ' +
            '(such as overwriteCookiesInRequestHeaders, overwriteCookiesInResponseHeaders, overwriteRuleForPath); ' +
            'the user may have added more, and "manage_hack_function" writes new ones. ' +
            'YOU MUST CALL THIS TOOL BEFORE YOU USE OR EVEN SUGGEST ANY "hackRequest" OR "hackResponse" ENTRY — ' +
            'whether you are writing one with "manage_profile" or only proposing one in chat — and also before you ' +
            'edit or remove a profile that already contains one, so you understand what its existing hacks do, and ' +
            'before every "manage_hack_function" call. ' +
            'Never rely on signatures you remember; the user may have edited, renamed or deleted a function. ' +
            'A function reported with "doNotUse": true (its "usage" comment is null) MUST NOT be used or suggested: ' +
            'without its documented contract you cannot know its arguments. Prefer an existing documented function ' +
            'over inventing new inline code — and prefer no hack at all: "hackRequest" and "hackResponse" are the ' +
            'last resort, so first try to satisfy the requirement with any other field of the profile (every field ' +
            'except "hackRequest" and "hackResponse"), and use a hack only when none of them can express what the ' +
            'user asked for.',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    description:
                        'Optional: the exact name of one hack function to return. Omit it to list them all. An ' +
                        'unknown name is an error.',
                    type: 'string'
                }
            },
            additionalProperties: false
        }
    },
    {
        name: TOOL_NAMES.MANAGE_HACK_FUNCTION,
        description:
            "Add, edit or remove one or more NAMED reusable hack functions in the configuration's " +
            '"reusableHackFunctions.functions" — the only way to write that section. It never replaces the section as a ' +
            'whole: every change names the one function it touches, and functions you do not name are left exactly ' +
            'as stored. Pass "changes", an array of 1 to 20 items {action, name, usage?, definition?, useBody?}; each name ' +
            'may appear only once per call. All changes are validated first and saved together in ONE atomic write ' +
            '— if any change is invalid, nothing is saved. Each function is stored as ' +
            '{name, description, body, options: {useBody}}: "usage" is stored as "description", its JSDoc contract ' +
            '(parameters, what it modifies, and a ready-to-paste call example — the only thing that lets a rule call ' +
            'it correctly), "definition" is stored as "body", a synchronous NESTED arrow function expression whose ' +
            'return value MUST itself be a synchronous arrow function even when taking no initialization parameters ' +
            '(outer or inner "async" arrow functions are rejected), e.g. ' +
            '"() => (requestOptions) => requestOptions" or "(newHeaders) => (requestOptions) => requestOptions" for ' +
            'hackRequest and "() => (requestOptions, response) => response" or ' +
            '"(from, to) => (requestOptions, response) => response" for hackResponse, and "useBody" is stored as ' +
            '"options.useBody" (boolean, true ONLY when the function reads or modifies requestOptions.body / response.body). ' +
            'The definition is validated (it must compile and evaluate to a function) and minified before saving, so what ' +
            'is stored is not byte-for-byte what you sent; the result reports the stored entry. action="add" creates a new ' +
            'function: "name" must be a valid JavaScript identifier not starting with "__" and not already used, both ' +
            '"usage" and "definition" are required, and "useBody" defaults to false when omitted. action="edit" changes an ' +
            'existing function: give "usage", "definition", "useBody" or any combination — the parts you omit keep their ' +
            'stored values. action="remove" deletes an existing function; pass only "name". PREREQUISITE CALLS: call ' +
            '"get_hack_function_guide" (signatures, data model, body contract and the existing functions) and ' +
            '"get_configuration" (to find every rule that calls the function) first, every time. PREFER EXISTING FUNCTIONS: ' +
            'never add a function when an existing documented one, or any other field of a profile, already does the job — ' +
            'hacks are the last resort. Editing or removing a function changes EVERY rule that calls it, across all ' +
            'profiles and globalSettings.profileSet; a removed function that is still called breaks those profiles when ' +
            "they start. ALWAYS GET THE USER'S EXPLICIT APPROVAL BEFORE CALLING THIS TOOL — it writes to their " +
            'configuration file, the code runs against their live traffic, and there is no undo. YOU MUST SHOW THEM ' +
            'FIRST, for every function in the call: for "add" the full new source (usage comment, definition, and useBody), ' +
            'for "edit" the full new source AND a diff against the stored one, for "remove" the function being ' +
            'removed; in every case list the rules that reference it. Wait for the user to approve, then call. ' +
            'Every save stops the running proxy and restarts it with the new functions.',
        inputSchema: {
            type: 'object',
            properties: {
                changes: {
                    description:
                        `One to ${MAX_HACK_FUNCTION_CHANGES} changes, each to ONE named function. Names must be ` +
                        'unique within the call. ' +
                        'Applied together as one save; any invalid change rejects the whole call.',
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_HACK_FUNCTION_CHANGES,
                    items: {
                        type: 'object',
                        properties: {
                            action: {
                                description: '"add" a new function, "edit" an existing one, or "remove" an existing one.',
                                type: 'string',
                                enum: [...HACK_FUNCTION_ACTIONS]
                            },
                            name: {
                                description:
                                    'The function name: a valid JavaScript identifier, not starting with "__". It is ' +
                                    'how rules call it — "name(initArgs)".',
                                type: 'string'
                            },
                            usage: {
                                description:
                                    'For "add" (required) and "edit" (optional): the JSDoc comment documenting the ' +
                                    'function — its parameters, which of hackRequest / hackResponse it belongs in, ' +
                                    'what it changes, and a call example. Plain text is wrapped into a /** */ block; ' +
                                    'it must not contain "*/" before its end. Not allowed for "remove".',
                                type: 'string'
                            },
                            definition: {
                                description:
                                    'For "add" (required) and "edit" (optional): a synchronous nested arrow function ' +
                                    'expression whose return value is ALSO a synchronous arrow function (even when ' +
                                    'taking no initialization parameters), e.g. "() => (requestOptions) => ' +
                                    'requestOptions" or "(a) => (requestOptions) => requestOptions" (top-level ' +
                                    '"function" keyword definitions, single-level arrow functions, and outer or ' +
                                    'inner "async" arrow functions are not allowed). Only the ' +
                                    'expression — no "const name =". Not allowed for "remove".',
                                type: 'string'
                            },
                            useBody: {
                                description:
                                    'Optional boolean for "add" (defaults to false) and "edit" (keeps the stored ' +
                                    'options.useBody when omitted): set to true ONLY when the function reads or ' +
                                    'modifies requestOptions.body / response.body (stored as options.useBody). ' +
                                    'Not allowed for "remove".',
                                type: 'boolean'
                            }
                        },
                        required: ['action', 'name'],
                        additionalProperties: false
                    }
                }
            },
            required: ['changes'],
            additionalProperties: false
        }
    }
];

// How to write a hack function — returned by `get_hack_function_guide` so an AI client
// authors functions against the proxy's real contract rather than a remembered one.
const HACK_FUNCTION_AUTHORING = Object.freeze({
    shape:
        'A hack function MUST be a synchronous NESTED arrow function expression whose return value is itself a ' +
        'synchronous arrow function — even when it takes no initialization parameters, e.g. ' +
        '"() => (requestOptions) => requestOptions" (top-level "function" keyword definitions, single-level arrow ' +
        'functions, and outer or inner "async" arrow functions are rejected). The outer arrow ' +
        'function receives the initArgs written in the rule and runs once, when the profile starts; the inner arrow ' +
        'function it returns runs on every matching request (hackRequest) or response (hackResponse). Write new ' +
        'ones with "manage_hack_function".',
    hackRequest: {
        signature: '(...initArgs) => (requestOptions) => requestOptions',
        runs: 'Immediately before the request is sent to the target server. It must return the (modified) requestOptions.',
        requestOptions: {
            hostname: "string — host of the request target, e.g. 'aa.bb.com'",
            port: "string — port of the request target, e.g. '443'",
            path: "string — full path starting with '/', e.g. '/cc/dd/ee.js?x=1'",
            method: "string — HTTP method, e.g. 'GET'",
            headers: "object — request headers, e.g. {'origin': 'aa.bb.com'}",
            protocol: "'http' | 'https' — protocol used towards the target",
            proxyUrl: "string — upstream proxy URL, e.g. 'http://xx.yy.com:80' (null/empty = direct)",
            timeout: 'number — socket timeout in milliseconds, e.g. 5000',
            body: 'string | undefined — the decoded request body, only for a function with options.useBody: true; see "bodyContract"'
        }
    },
    hackResponse: {
        signature: '(...initArgs) => (requestOptions, response) => response',
        runs: 'Immediately after the target server responds, before the response goes back to the browser. It must return the (modified) response.',
        requestOptions:
            'The same object hackRequest functions saw; for a hackResponse function with options.useBody: true, requestOptions.body also holds the decoded request body (read-only).',
        response: {
            code: 'number — HTTP status code',
            headers: 'object — response headers',
            body: 'string | undefined — the decoded response body, only for a function with options.useBody: true; see "bodyContract"'
        }
    },
    bodyContract: {
        useBody:
            'Only a hack function with options.useBody: true (set via useBody: true in manage_hack_function, or the ' +
            '"useBody" checkbox in [Edit Config] -> [hack functions]) receives and may change a body. When a rule\'s ' +
            'hackRequest (or hackResponse) list calls at least one such function, the proxy first reads and decodes ' +
            'the whole body, then runs the list (when only hackResponse uses useBody, the request itself still streams ' +
            'upstream while a read-only copy is passively tapped for requestOptions.body). Otherwise the list runs as ' +
            'soon as the headers are known and the body is streamed untouched.',
        where:
            'The decoded body is the string requestOptions.body (hackRequest) / response.body (hackResponse). In a ' +
            'hackResponse function with options.useBody: true, requestOptions.body is also provided as a read-only ' +
            'string (the final decoded request body sent upstream; mutations to it in hackResponse are ignored). Edit ' +
            'the target body directly inside the function and return the object; no callback is needed.',
        values: {
            string: 'Replace the body with this string.',
            null: 'Remove the whole body.',
            undefined: 'Leave the body as it is (also when the field is deleted).'
        },
        otherFunctions:
            'Functions of the same list with options.useBody: false do NOT receive body (the field is absent / ' +
            'undefined on both requestOptions and response), and if they assign to body anyway the value is ignored and discarded.',
        chaining: 'Functions run in array order; each useBody function finds the body as the previous useBody function left it.',
        errors:
            'A function that throws is skipped (the error is logged) and the remaining functions still run. All body ' +
            'changes of that list are discarded (original bytes forwarded, Content-Encoding/charset restored) when a ' +
            'useBody function throws or sets an invalid body (anything other than string, null or undefined, such ' +
            'as a Buffer, object or Promise), or when a non-useBody function throws while the body was modified by ' +
            'a useBody function. If a non-useBody function throws while the body is untouched, surviving ' +
            "functions' changes (including header-only encoding/charset changes) still apply. Hack functions must be " +
            'synchronous.',
        timing:
            'Reading the whole body first delays the request until the client has sent all of it (when hackRequest ' +
            'uses useBody), and delays the response until the target server has sent all of it (when hackResponse uses ' +
            'useBody). When only hackResponse uses useBody, request streaming is not delayed (a read-only copy is ' +
            'tapped passively under an independent 128MB global budget). Set useBody: true only when the function really ' +
            'reads or changes bodies.',
        appliesOnlyWhen:
            'body is offered only when the ORIGINAL body has no Content-Type or a text-like one (text/*, json, xml, ' +
            'javascript, form-urlencoded, graphql, svg...), its charset is absent, utf-8, euc-jp or iso-8859-1, it ' +
            'decompresses (gzip/deflate/br/zstd) and decodes losslessly, it is at most 8MB raw (32MB decoded) and fully ' +
            'arrives within 30s. Otherwise body is undefined (check it before using it), any body set is ignored and ' +
            'the original bytes are forwarded with their original Content-Encoding and charset.',
        encoding:
            "The final body is re-encoded with the FINAL headers' charset and Content-Encoding, and Content-Length " +
            'is recalculated (chunked stays chunked); text the final charset cannot encode makes the change ' +
            'ignored. Changing only Content-Encoding or the charset in the headers also re-encodes the body (for any ' +
            'function, useBody or not); if the original body is undecodable (e.g. binary image/*) or the target ' +
            'encoding/charset is unsupported, that encoding/charset header change is ignored and rolled back to the ' +
            'original headers so forwarded raw bytes still match the headers. When the bytes change, ETag / ' +
            'Last-Modified / content digests of the original are removed.',
        neverModified:
            'Responses to HEAD requests and 204 / 206 / 304 responses have no body (response.body stays undefined in ' +
            'hackResponse, though requestOptions.body is still offered when decodable); a body change is also ignored ' +
            'when a hack changes the status code to one of them.',
        visibility:
            'In hackResponse, requestOptions.body is offered (read-only) only to functions with options.useBody: true ' +
            'and is hidden from options.useBody: false functions; mutations to requestOptions.body inside hackResponse ' +
            'are ignored. The Console shows the final body; when a body change is ignored it shows a "Body modification ' +
            'ignored: <reason>" notice followed by the original body that was forwarded.'
    },
    calling:
        'Call a function from a fixed rule\'s "hackRequest" / "hackResponse" array as "functionName(initArgs)", ' +
        "e.g. \"replaceTextInBody('stg', 'prod')\". The arguments are JavaScript evaluated when the profile " +
        'starts; several entries run in array order.',
    example: {
        name: 'replaceTextInBody',
        usage:
            '/**\n * Replace every occurrence of a string in the response body (use in hackResponse).\n' +
            ' * Has options.useBody: true, so the proxy reads the whole response before calling it.\n' +
            ' * @param {string} from text to find\n * @param {string} to replacement text\n' +
            ' * @example "hackResponse": ["replaceTextInBody(\'stg.example.com\', \'prod.example.com\')"]\n */',
        definition:
            "(from, to) => (requestOptions, response) => { if (typeof response.body === 'string') " +
            'response.body = response.body.split(from).join(to); return response; }',
        useBody: true
    }
});

const textResult = (payload, isError = false) => ({
    content: [
        {
            type: 'text',
            text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
        }
    ],
    isError
});

const errorResult = (message) => textResult({ ok: false, error: message }, true);

/**
 * Create a proxy MCP controller.
 *
 * @param {object} handlers Injected proxy-control bridge:
 *   - getProfiles(): Array<{ name, toBeDecided? }>  raw config profiles
 *   - getState(): { activeProfileIndex, profileName, decided, isRunning }
 *   - getEffectiveProfile(): serializable effective profile or null
 *   - getConfiguration(): the full config JSON object (or null when unavailable)
 *   - getUsageGuide(): the user guide (README) as a Markdown string (or null when unavailable)
 *   - start(index, toBeDecided): Promise<{ success, error? }>
 *   - stop(): Promise<{ success, error? }>
 *   - getHackFunctions(): { current, factory }  live and factory `reusableHackFunctions` objects ({ functions: [...] })
 *   - saveProfile({ index, profileJson, asNew, globalSettingsJson }):
 *         Promise<{ success, error?, globalSettings? }>
 *       One atomic write covering both halves of a `manage_profile` call:
 *         asNew === true      -> insert `profileJson` immediately after `index`
 *         asNew === false     -> replace the profile at `index`
 *         asNew === null      -> remove the profile at `index`
 *         asNew === undefined -> leave the profile array alone (globalSettings-only call)
 *       `globalSettingsJson`, when present, replaces each section it carries (only
 *       `others`, `substitute` and `profileSet` ever reach it) and preserves everything
 *       else, `ai` included. When absent, globalSettings must be written back unchanged.
 *   - saveHackFunctions({ changes }): Promise<{ success, error? }>
 *       Persist already-validated `reusableHackFunctions` changes in ONE write. `changes` is
 *       `[{ action, name, entry }]` with unique names: `entry` is the
 *       `{ name, description, body, options: { useBody } }` object to store (add/edit), or
 *       null for remove. Functions not named are left untouched — the handler must never
 *       replace the section as a whole.
 * @returns {{ tools: Array, callTool: (name, args) => Promise<object>, getToolNames: () => string[] }}
 */
export const createProxyMcpController = (handlers = {}) => {
    const tools = buildToolDefinitions();

    const safeGetState = () => {
        try {
            const s = (handlers.getState && handlers.getState()) || {};
            return {
                activeProfileIndex: Number.isInteger(s.activeProfileIndex) ? s.activeProfileIndex : ACTIVE_INDEX_NONE,
                profileName: s.profileName == null ? null : s.profileName,
                decided: s.decided && typeof s.decided === 'object' ? s.decided : {},
                isRunning: !!s.isRunning,
                mode: describeMode(Number.isInteger(s.activeProfileIndex) ? s.activeProfileIndex : ACTIVE_INDEX_NONE)
            };
        } catch (e) {
            return {
                activeProfileIndex: ACTIVE_INDEX_NONE,
                profileName: null,
                decided: {},
                isRunning: false,
                mode: 'stopped'
            };
        }
    };

    const getProfiles = () => {
        const profiles = handlers.getProfiles && handlers.getProfiles();
        return Array.isArray(profiles) ? profiles : [];
    };

    const handleStartProfile = async (args) => {
        const profiles = getProfiles();
        const ref = args.profile;
        if (ref === undefined || ref === null || ref === '') {
            return errorResult('Missing required argument "profile" (a profile name or zero-based index).');
        }
        const index = resolveProfileIndex(profiles, ref);
        if (index === null) {
            return errorResult(
                `Profile not found: ${JSON.stringify(ref)}. Call "list_profiles" to see available profile names and indices.`
            );
        }
        const spec = parseToBeDecidedSpec(profiles[index].toBeDecided);
        const { decided, warnings } = buildDecided(spec, args.toBeDecided);
        const startRes = (await handlers.start(index, decided)) || {};
        const status = safeGetState();
        const ok = startRes.success === true;
        return textResult(
            {
                ok,
                message: ok
                    ? `Started profile "${profiles[index].name}" (index ${index}).`
                    : `Failed to start profile "${profiles[index].name}" (index ${index}).`,
                error: ok ? undefined : startRes.error || 'Proxy did not reach a running state.',
                profile: profiles[index].name,
                index,
                toBeDecided: decided,
                warnings: warnings.length ? warnings : undefined,
                status
            },
            !ok
        );
    };

    const handleDirectConnect = async () => {
        const startRes = (await handlers.start(ACTIVE_INDEX_DIRECT, {})) || {};
        const status = safeGetState();
        const ok = startRes.success === true;
        return textResult(
            {
                ok,
                message: ok
                    ? 'Direct Connect started: the proxy is running with no fixed rules or upstream proxy.'
                    : 'Failed to start Direct Connect.',
                error: ok ? undefined : startRes.error || 'Proxy did not reach a running state.',
                status
            },
            !ok
        );
    };

    const handleStopProxy = async () => {
        const stopRes = (await handlers.stop()) || {};
        const status = safeGetState();
        const ok = stopRes.success !== false;
        return textResult(
            {
                ok,
                message: ok ? 'Proxy servers stopped.' : 'Failed to stop proxy servers.',
                error: ok ? undefined : stopRes.error || 'Unknown error while stopping.',
                status
            },
            !ok
        );
    };

    const handleListProfiles = () => {
        const profiles = getProfiles();
        const status = safeGetState();
        const list = profiles.map((p, index) => ({
            index,
            name: p && p.name,
            requiresToBeDecided: parseToBeDecidedSpec(p && p.toBeDecided),
            active: status.activeProfileIndex === index
        }));
        return textResult({
            ok: true,
            mode: status.mode,
            activeProfileIndex: status.activeProfileIndex,
            runningProfile: status.activeProfileIndex >= 0 ? status.profileName : null,
            decided: status.decided,
            profileCount: list.length,
            profiles: list
        });
    };

    const handleGetEffectiveProfile = () => {
        const status = safeGetState();
        let message;
        if (status.mode === 'stopped') {
            message = 'No profile is running. Start a profile or Direct Connect first.';
        } else if (status.mode === 'direct-connect') {
            message =
                'Direct Connect is active: traffic is tunneled directly with no fixed rules or upstream proxy, so there is no effective profile.';
        } else {
            message = `Profile "${status.profileName}" is running.`;
        }
        const effectiveProfile =
            status.mode === 'profile' && handlers.getEffectiveProfile ? handlers.getEffectiveProfile() : null;
        return textResult({
            ok: true,
            mode: status.mode,
            activeProfileIndex: status.activeProfileIndex,
            runningProfile: status.activeProfileIndex >= 0 ? status.profileName : null,
            decided: status.decided,
            message,
            effectiveProfile
        });
    };

    const handleGetConfiguration = () => {
        const configuration = handlers.getConfiguration ? handlers.getConfiguration() : null;
        if (configuration == null || typeof configuration !== 'object') {
            return errorResult('Configuration is not available.');
        }
        return textResult({
            ok: true,
            message:
                'The current Checkout-Proxy configuration (raw, as stored on disk; placeholders are NOT substituted). ' +
                'Call "get_usage_guide" to learn what each field means before editing.',
            configuration
        });
    };

    const handleGetUsageGuide = () => {
        const guide = handlers.getUsageGuide ? handlers.getUsageGuide() : null;
        if (typeof guide !== 'string' || !guide.trim()) {
            return errorResult('Usage guide is not available.');
        }
        // Return the guide verbatim as Markdown so the client can read it directly.
        return textResult(guide);
    };

    const getHackFunctionMaps = () => (handlers.getHackFunctions && handlers.getHackFunctions()) || {};

    const handleGetHackFunctionGuide = (args) => {
        const source = getHackFunctionMaps();
        const functions = describeHackFunctions(source.current, source.factory);
        const unusable = functions.filter((f) => f.doNotUse);
        const filterName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null;
        if (args.name !== undefined && args.name !== null && typeof args.name !== 'string') {
            return errorResult('Argument "name" must be a string: the exact name of one hack function.');
        }
        const selected = filterName ? functions.filter((f) => f.name === filterName) : functions;
        if (filterName && selected.length === 0) {
            return errorResult(
                `Hack function not found: ${JSON.stringify(filterName)}. Available: ` +
                    `${functions.map((f) => f.name).join(', ') || '(none)'}.`
            );
        }
        return textResult({
            ok: true,
            message:
                functions.length > 0
                    ? 'Hack functions callable from a profile\'s "hackRequest" / "hackResponse" arrays. Call one as ' +
                      '"functionName(initArgs)"; the arguments are evaluated when the profile starts. Reuse these ' +
                      'rather than inventing new inline code, and read each "usage" comment for its exact parameters.'
                    : 'This configuration defines no reusable hack functions, so do not write any "hackRequest" or ' +
                      '"hackResponse" entry unless you first add a function with "manage_hack_function".',
            filteredBy: filterName || undefined,
            rule:
                'A function\'s "usage" comment is its contract. NEVER use or suggest a function marked ' +
                '"doNotUse": true (its "usage" is null) — you cannot know what arguments it takes, and guessing ' +
                "breaks the user's traffic at runtime. If one of those is the only fit, tell the user to document " +
                'it first in the "description" field of its reusableHackFunctions.functions entry (or in ' +
                '[Edit Config] -> [hack functions]), and propose nothing until they do.',
            callingConvention: {
                hackRequest: 'Runs immediately before the request is sent to the target server; modifies requestOptions.',
                hackResponse: 'Runs immediately after the target server responds; modifies the response.',
                example: {
                    'httpsFixedRule["a.example.com:443"]': {
                        target: 'https://b.example.com:443',
                        hackRequest: ["overwriteCookiesInRequestHeaders(['aa=0000'])"]
                    }
                }
            },
            authoring: HACK_FUNCTION_AUTHORING,
            functionCount: functions.length,
            usableFunctionCount: functions.length - unusable.length,
            doNotUseFunctions: unusable.map((f) => f.name),
            functions: selected
        });
    };

    /**
     * Validate one `manage_hack_function` change against the stored functions and build the
     * entry to store. Returns `{ action, name, entry }` or `{ error }`; nothing is saved here.
     */
    const prepareHackFunctionChange = async (change, currentByName) => {
        if (!change || typeof change !== 'object' || Array.isArray(change)) {
            return { error: 'each change must be an object {action, name, usage?, definition?, useBody?}.' };
        }
        const unknownKeys = Object.keys(change).filter((key) => !HACK_FUNCTION_CHANGE_KEYS.includes(key));
        if (unknownKeys.length > 0) {
            return { error: `unknown key(s) ${unknownKeys.map((k) => `"${k}"`).join(', ')}.` };
        }
        const action = typeof change.action === 'string' ? change.action.trim().toLowerCase() : '';
        if (!HACK_FUNCTION_ACTIONS.includes(action)) {
            return {
                error:
                    `"action" must be one of ${HACK_FUNCTION_ACTIONS.map((a) => `"${a}"`).join(', ')}.` +
                    ` Received ${JSON.stringify(change.action)}.`
            };
        }
        const name = typeof change.name === 'string' ? change.name.trim() : '';
        if (!name) return { error: '"name" is required: the hack function name.' };
        const given = (key) => change[key] !== undefined && change[key] !== null;
        const notString = ['usage', 'definition'].filter((key) => given(key) && typeof change[key] !== 'string');
        if (notString.length > 0) {
            return { error: `${notString.map((k) => `"${k}"`).join(', ')} must be strings.` };
        }
        if (given('useBody') && typeof change.useBody !== 'boolean') {
            return { error: '"useBody" must be a boolean (true or false).' };
        }
        const exists = Object.prototype.hasOwnProperty.call(currentByName, name);
        if (action === 'add') {
            if (exists) return { error: `hack function "${name}" already exists. Use action "edit" to change it.` };
            if (!given('usage') || !change.usage.trim() || !given('definition') || !change.definition.trim()) {
                return { error: 'action "add" requires both "usage" (its JSDoc contract) and "definition".' };
            }
        } else if (!exists) {
            return {
                error:
                    `hack function not found: ${JSON.stringify(name)}. Call "get_hack_function_guide" to see the ` +
                    'existing functions.'
            };
        } else if (action === 'edit' && !given('usage') && !given('definition') && !given('useBody')) {
            return { error: 'action "edit" needs "usage", "definition" or "useBody"; the part you omit is kept.' };
        } else if (action === 'remove' && (given('usage') || given('definition') || given('useBody'))) {
            return { error: 'action "remove" takes only "name"; "usage", "definition" and "useBody" are not used.' };
        }
        if (action === 'remove') return { action, name, entry: null };
        const stored = exists ? readHackEntry(currentByName[name]) : { usage: '', definition: '', useBody: false };
        try {
            const entry = await buildHackFunctionEntry({
                name,
                usage: given('usage') ? change.usage : stored.usage,
                definition: given('definition') ? change.definition : stored.definition,
                useBody: given('useBody') ? change.useBody : stored.useBody
            });
            return { action, name, entry };
        } catch (e) {
            return { error: (e && e.message) || String(e) };
        }
    };

    /**
     * Add / edit / remove one or more NAMED `reusableHackFunctions` entries. Every change is
     * validated here — each entry compiled, minified and proven callable by
     * `buildHackFunctionEntry` — before `handlers.saveHackFunctions` persists them all in one
     * write. The call can only ever touch the functions it names: there is no argument that
     * carries the section as a whole, and one invalid change saves nothing.
     */
    const handleManageHackFunction = async (args) => {
        if (typeof handlers.saveHackFunctions !== 'function') {
            return errorResult('Hack function editing is not available: no save handler is wired up.');
        }
        const unknownArgs = Object.keys(args).filter((key) => key !== 'changes');
        if (unknownArgs.length > 0) {
            return errorResult(
                `Unknown argument(s) ${unknownArgs.map((k) => `"${k}"`).join(', ')}. This tool takes only ` +
                    '"changes": an array of {action, name, usage?, definition?, useBody?}, each changing ONE named function. ' +
                    'reusableHackFunctions cannot be replaced as a whole. Nothing was saved.'
            );
        }
        const { changes } = args;
        if (!Array.isArray(changes) || changes.length === 0) {
            return errorResult(
                'Argument "changes" is required: a non-empty array of {action, name, usage?, definition?, useBody?}, each ' +
                    'changing ONE named function. Nothing was saved.'
            );
        }
        if (changes.length > MAX_HACK_FUNCTION_CHANGES) {
            return errorResult(
                `Too many changes (${changes.length}): at most ${MAX_HACK_FUNCTION_CHANGES} per call. Split them ` +
                    'into several calls. Nothing was saved.'
            );
        }

        const currentByName = getHackFunctionList(getHackFunctionMaps().current).reduce((acc, item) => {
            const name = typeof item?.name === 'string' ? item.name.trim() : '';
            if (name) acc[name] = item;
            return acc;
        }, Object.create(null));
        const prepared = [];
        const seen = new Set();
        for (const [i, change] of changes.entries()) {
            const label =
                change && typeof change.name === 'string' && change.name.trim()
                    ? `changes[${i}] ("${change.name.trim()}")`
                    : `changes[${i}]`;
            const result = await prepareHackFunctionChange(change, currentByName);
            if (result.error) return errorResult(`${label}: ${result.error} Nothing was saved.`);
            if (seen.has(result.name)) {
                return errorResult(
                    `${label}: "${result.name}" appears more than once; change each function once per call. ` +
                        'Nothing was saved.'
                );
            }
            seen.add(result.name);
            prepared.push(result);
        }

        const config = handlers.getConfiguration && handlers.getConfiguration();
        const saveRes = (await handlers.saveHackFunctions({ changes: prepared })) || {};
        if (saveRes.success !== true) {
            return errorResult(
                `Failed to save ${prepared.length} hack function change(s): ${saveRes.error || 'unknown error.'} ` +
                    'Nothing was saved.'
            );
        }
        const verbs = { add: 'Added', edit: 'Updated', remove: 'Removed' };
        const results = prepared.map(({ action, name, entry }) => {
            const referencedBy = findHackFunctionReferences(config, name);
            const impact =
                referencedBy.length === 0
                    ? 'No rule calls it yet.'
                    : action === 'remove'
                      ? `${referencedBy.length} rule(s) still call it and will fail when their profile starts — ` +
                        'update or remove those entries with "manage_profile".'
                      : `${referencedBy.length} rule(s) call it and now run the new code.`;
            return {
                action,
                name,
                message: `${verbs[action]} hack function "${name}". ${impact}`,
                entry: entry || undefined,
                referencedBy
            };
        });
        return textResult({
            ok: true,
            message: `Saved ${results.length} hack function change(s) in one write. The configuration has been saved.`,
            results,
            status: safeGetState()
        });
    };

    /**
     * Write configuration in ONE atomic save: an optional profile mutation (add / edit /
     * remove) and/or an optional replacement of the editable globalSettings sections.
     *
     * Both parts go to `handlers.saveProfile` together — the same save operation the app's
     * profile editor uses, which likewise writes the profile and globalSettings in one go.
     * That matters for the common "define a shared rule set and make this profile use it"
     * request: as one save it either fully applies or fully fails, and the proxy stops and
     * restarts once instead of twice.
     *
     * `action` is required for a profile change and omitted for a globalSettings-only
     * change; at least one of the two must be present.
     */
    const handleManageProfile = async (args) => {
        if (typeof handlers.saveProfile !== 'function') {
            return errorResult('Configuration editing is not available: no save handler is wired up.');
        }
        const hasAction = args.action !== undefined && args.action !== null && args.action !== '';
        const hasGlobalSettings = args.globalSettingsJson !== undefined && args.globalSettingsJson !== null;
        if (!hasAction && !hasGlobalSettings) {
            return errorResult(
                `Nothing to do: supply "action" (${PROFILE_ACTIONS.map((a) => `"${a}"`).join(', ')}) to change a ` +
                    'profile, "globalSettingsJson" to change the shared globalSettings sections, or both to do ' +
                    'them together in one save.'
            );
        }

        // Validate the globalSettings part first so a bad body is rejected before any
        // profile work is done — the save is atomic, so nothing must be half-applied.
        let globalSections = null;
        if (hasGlobalSettings) {
            const bodyError = validateGlobalSettingsBody(args.globalSettingsJson);
            if (bodyError) return errorResult(bodyError);
            globalSections = Object.keys(args.globalSettingsJson);
        }

        const action = hasAction && typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        if (hasAction && !PROFILE_ACTIONS.includes(action)) {
            return errorResult(
                `Argument "action" must be one of ${PROFILE_ACTIONS.map((a) => `"${a}"`).join(', ')}.` +
                    ` Received ${JSON.stringify(args.action)}.`
            );
        }

        // globalSettings-only: no profile is touched.
        if (!hasAction) {
            const strayProfileArgs = ['profile', 'profileJson', ...POSITION_KEYS].filter(
                (key) => args[key] !== undefined && args[key] !== null && args[key] !== ''
            );
            if (strayProfileArgs.length > 0) {
                return errorResult(
                    `Argument(s) ${strayProfileArgs.map((k) => `"${k}"`).join(', ')} need an "action" ` +
                        `(${PROFILE_ACTIONS.map((a) => `"${a}"`).join(', ')}) saying what to do with the profile. ` +
                        'Omit them to change globalSettings alone, or add "action" to change both at once.'
                );
            }
            const saveRes = (await handlers.saveProfile({ globalSettingsJson: args.globalSettingsJson, asNew: undefined })) || {};
            if (saveRes.success !== true) {
                return errorResult(
                    `Failed to update globalSettings (${globalSections.join(', ')}): ${saveRes.error || 'unknown error.'}`
                );
            }
            return textResult({
                ok: true,
                action: null,
                message:
                    `Replaced globalSettings section(s): ${globalSections.join(', ')}. The configuration has been ` +
                    'saved. globalSettings.ai, reusableHackFunctions, appPort and every profile were left ' +
                    'untouched. profileSet and substitute are shared, so this may change the effective rules of ' +
                    'any profile that references them — suggest checking [Effective Profile] (or call ' +
                    '"get_effective_profile").',
                updatedGlobalSettingsSections: globalSections,
                globalSettings: saveRes.globalSettings,
                status: safeGetState()
            });
        }

        const profiles = getProfiles();
        const positionGiven = POSITION_KEYS.filter((key) => args[key] !== undefined && args[key] !== null && args[key] !== '');
        const targetGiven = args.profile !== undefined && args.profile !== null && args.profile !== '';

        // Reject arguments that do not belong to the chosen action rather than silently
        // ignoring them — a misplaced position would otherwise put the profile elsewhere
        // than the caller intended.
        if (action === 'add' && targetGiven) {
            return errorResult(
                'Argument "profile" is not used by action "add". Position the new profile with "index", ' +
                    '"insertAfter" or "insertBefore" instead, or omit all three to append it at the end.'
            );
        }
        if (action !== 'add' && positionGiven.length > 0) {
            return errorResult(
                `Argument(s) ${positionGiven.map((k) => `"${k}"`).join(', ')} are only used by action "add". ` +
                    `For "${action}", identify the profile with "profile" (name or zero-based index).`
            );
        }
        if (action === 'remove' && args.profileJson !== undefined) {
            return errorResult('Argument "profileJson" is not used by action "remove".');
        }

        let index;
        let asNew;
        let targetIndex;
        let targetName;

        if (action === 'add') {
            const bodyError = validateProfileBody(args.profileJson);
            if (bodyError) return errorResult(bodyError);
            const anchor = resolveInsertAnchor(profiles, args);
            if (anchor.error) return errorResult(anchor.error);
            index = anchor.anchorIndex;
            targetIndex = anchor.targetIndex;
            targetName = args.profileJson.name;
            asNew = true;
        } else {
            if (!targetGiven) {
                return errorResult(`Argument "profile" is required for action "${action}" (a profile name or zero-based index).`);
            }
            const found = resolveProfileIndex(profiles, args.profile);
            if (found === null) {
                return errorResult(
                    `Profile not found: ${JSON.stringify(args.profile)}. Call "list_profiles" to see available profile names and indices.`
                );
            }
            index = found;
            targetIndex = found;
            if (action === 'edit') {
                const bodyError = validateProfileBody(args.profileJson);
                if (bodyError) return errorResult(bodyError);
                targetName = args.profileJson.name;
                asNew = false;
            } else {
                targetName = profiles[found] && profiles[found].name;
                asNew = null; // the save operation's "remove this index" signal
            }
        }

        const saveRes =
            (await handlers.saveProfile({
                index,
                profileJson: args.profileJson,
                asNew,
                globalSettingsJson: hasGlobalSettings ? args.globalSettingsJson : undefined
            })) || {};
        const ok = saveRes.success === true;
        if (!ok) {
            return errorResult(
                `Failed to ${action} profile ${JSON.stringify(targetName)}` +
                    (globalSections ? ` (with globalSettings ${globalSections.join(', ')})` : '') +
                    `: ${saveRes.error || 'unknown error.'} Nothing was saved.`
            );
        }

        const updated = getProfiles();
        const messages = {
            add: `Added profile "${targetName}" at index ${targetIndex}.`,
            edit: `Replaced the profile at index ${targetIndex} with "${targetName}".`,
            remove: `Removed profile "${targetName}" (was index ${targetIndex}).`
        };
        return textResult({
            ok: true,
            action,
            message:
                `${messages[action]}` +
                (globalSections
                    ? ` Also replaced globalSettings section(s): ${globalSections.join(', ')} — shared, so this may ` +
                      'change the effective rules of any profile that references them.'
                    : ' globalSettings was left untouched.') +
                ' The configuration has been saved in one atomic write. globalSettings.ai, reusableHackFunctions ' +
                'and appPort are never modified by this tool.',
            profile: targetName,
            index: action === 'remove' ? undefined : targetIndex,
            updatedGlobalSettingsSections: globalSections || undefined,
            globalSettings: saveRes.globalSettings,
            profileCount: updated.length,
            profiles: updated.map((p, i) => ({ index: i, name: p && p.name })),
            status: safeGetState()
        });
    };

    const dispatch = async (name, rawArgs) => {
        const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
        try {
            switch (name) {
                case TOOL_NAMES.START_PROFILE:
                    return await handleStartProfile(args);
                case TOOL_NAMES.DIRECT_CONNECT:
                    return await handleDirectConnect();
                case TOOL_NAMES.STOP_PROXY:
                    return await handleStopProxy();
                case TOOL_NAMES.LIST_PROFILES:
                    return handleListProfiles();
                case TOOL_NAMES.GET_EFFECTIVE_PROFILE:
                    return handleGetEffectiveProfile();
                case TOOL_NAMES.GET_CONFIGURATION:
                    return handleGetConfiguration();
                case TOOL_NAMES.GET_USAGE_GUIDE:
                    return handleGetUsageGuide();
                case TOOL_NAMES.MANAGE_PROFILE:
                    return await handleManageProfile(args);
                case TOOL_NAMES.GET_HACK_FUNCTION_GUIDE:
                    return handleGetHackFunctionGuide(args);
                case TOOL_NAMES.MANAGE_HACK_FUNCTION:
                    return await handleManageHackFunction(args);
                default:
                    return errorResult(`Unknown tool "${name}". Available tools: ${Object.values(TOOL_NAMES).join(', ')}.`);
            }
        } catch (e) {
            return errorResult(`Tool "${name}" failed: ${(e && e.message) || String(e)}`);
        }
    };

    // Serialize tool calls so concurrent HTTP requests cannot interleave
    // proxy start/stop operations. `dispatch` never throws (errors become
    // isError results), so the chain stays alive.
    let queue = Promise.resolve();
    const callTool = (name, args) => {
        const run = () => dispatch(name, args);
        const result = queue.then(run, run);
        queue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    };

    return {
        tools,
        callTool,
        getToolNames: () => tools.map((t) => t.name)
    };
};
