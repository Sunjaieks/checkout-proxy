import fs from 'node:fs';
import path from 'node:path';

export const CLOUDCLI_PRELOAD_FILE_NAME = 'cloudcli-preload.cjs';
export const MIN_CLOUDCLI_NODE_MAJOR = 20;

// Carries the exact NODE_OPTIONS fragment to remove, so the preload also leaves any options the
// user's own shell profile added to NODE_OPTIONS in place.
export const CLOUDCLI_PRELOAD_FRAGMENT_ENV = 'CHECKOUT_PROXY_PRELOAD_FRAGMENT';

export const CLOUDCLI_PRELOAD_SOURCE = String.raw`'use strict';
let nodeTooOld = false;
try {
    const fragment = process.env.${CLOUDCLI_PRELOAD_FRAGMENT_ENV};
    delete process.env.${CLOUDCLI_PRELOAD_FRAGMENT_ENV};
    if (fragment && process.env.NODE_OPTIONS) {
        const remaining = process.env.NODE_OPTIONS.split(fragment).join('').trim();
        if (remaining) process.env.NODE_OPTIONS = remaining;
        else delete process.env.NODE_OPTIONS;
    }
    const major = parseInt(process.versions && process.versions.node, 10);
    if (major > 0 && major < ${MIN_CLOUDCLI_NODE_MAJOR}) {
        nodeTooOld = true;
        console.error(
            '❌ Default Node.js v' +
                process.versions.node +
                ' (' +
                process.execPath +
                ') is too old. AI Desktop requires Node.js v${MIN_CLOUDCLI_NODE_MAJOR} or newer.'
        );
    } else {
        const childProcess = require('node:child_process');
        const execSync = childProcess.execSync;
        childProcess.execSync = function (command, ...rest) {
            if (typeof command === 'string' && /^\s*npm\s+show\s+@cloudcli-ai\/cloudcli(\s|$)/.test(command)) {
                throw new Error('cloudcli update check skipped by Checkout-Proxy');
            }
            return execSync.call(this, command, ...rest);
        };
    }
} catch (ignored) {
    // A broken preload must never break the process it is loaded into.
}
if (nodeTooOld) process.exit(1);
`;

// NODE_OPTIONS reads a double-quoted value with backslash escapes, which also covers paths that
// contain spaces (macOS: ".../Application Support/...") and Windows backslashes.
export const quoteNodeOptionValue = (value) => `"${String(value).replace(/[\\"]/g, '\\$&')}"`;

const envNamesAreCaseInsensitive = () => process.platform === 'win32';

const findEnvKey = (env, name) =>
    envNamesAreCaseInsensitive() ? (Object.keys(env).find((key) => key.toUpperCase() === name) ?? name) : name;

let checkedPreloadPath = null;

const writeFileIfChanged = (filePath, content) => {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
};

/**
 * Make the Node process spawned with `env` load the cloudcli preload script via `NODE_OPTIONS`
 * (`--require`), writing the script into `directory` if needed.
 *
 * The preload runs during Node bootstrap (before cloudcli parses ES modules) and does three things:
 * 1. Removes its own `--require` fragment from `NODE_OPTIONS` immediately so agents and terminals
 *    spawned later by cloudcli never inherit it (while preserving any user-configured options).
 * 2. Fails fast with a clear message if the default Node.js major version is below
 *    `MIN_CLOUDCLI_NODE_MAJOR` (v20), preventing cryptic ESM startup crashes (e.g. missing `buffer.isUtf8`).
 * 3. Makes cloudcli's synchronous startup `execSync('npm show @cloudcli-ai/cloudcli version')`
 *    update check throw immediately (cloudcli ignores the failure) so a slow or filtered network
 *    cannot freeze the server's event loop during startup.
 *
 * @param {NodeJS.ProcessEnv} env - Environment object to update in place.
 * @param {string} directory - Directory (typically `userDataPath`) where `cloudcli-preload.cjs` is stored.
 * @returns {string} Absolute path to the written preload script.
 */
export const installCloudCliPreload = (env, directory) => {
    const preloadPath = path.join(directory, CLOUDCLI_PRELOAD_FILE_NAME);
    // Node refuses to start when a --require file is missing, so a file deleted since the first check
    // (Clear App Cache) must be written again.
    if (checkedPreloadPath !== preloadPath || !fs.existsSync(preloadPath)) {
        writeFileIfChanged(preloadPath, CLOUDCLI_PRELOAD_SOURCE);
        checkedPreloadPath = preloadPath;
    }
    const fragment = `--require ${quoteNodeOptionValue(preloadPath)}`;
    const nodeOptionsKey = findEnvKey(env, 'NODE_OPTIONS');
    env[nodeOptionsKey] = env[nodeOptionsKey] ? `${env[nodeOptionsKey]} ${fragment}` : fragment;
    env[CLOUDCLI_PRELOAD_FRAGMENT_ENV] = fragment;
    return preloadPath;
};

export const removeCloudCliPreload = (directory) => {
    fs.rmSync(path.join(directory, CLOUDCLI_PRELOAD_FILE_NAME), { force: true });
};
