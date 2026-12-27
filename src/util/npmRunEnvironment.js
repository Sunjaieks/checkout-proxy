import path from 'node:path';

const NPM_RUN_VARIABLES = ['INIT_CWD', 'NODE'];

// The directories `npm run` puts at the front of PATH: every `node_modules/.bin` from the project up to
// the root, and the node-gyp shim bundled with the npm that ran the script.
const NPM_RUN_PATH_ENTRY = /[\\/](node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/;

// Variable names are case-insensitive on Windows only. `npm_` is matched as npm writes it (lowercase),
// so a `NPM_CONFIG_*` variable set deliberately by the user is kept.
const sameName = (key, name) => (process.platform === 'win32' ? key.toUpperCase() === name.toUpperCase() : key === name);

const findEnvKey = (env, name) =>
    process.platform === 'win32' ? (Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase()) ?? name) : name;

const LEADING_ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:\\"|[^"])*)"|'([^']*)'|([^\s|&;<>()`$]*))(?:\s+|$)/;

/**
 * Strip leading POSIX-style `KEY=VALUE` assignments from `command`, write them into `env`,
 * and return the remaining command string. Lets defaults like `SERVER_PORT=18887 cloudcli`
 * work on Windows `cmd.exe`, which rejects inline `VAR=VAL cmd` syntax.
 */
export const applyInlineEnvPrefix = (command, env) => {
    let rest = typeof command === 'string' ? command.trim() : '';
    while (rest) {
        const match = LEADING_ENV_ASSIGNMENT.exec(rest);
        if (!match) break;
        const [, key, doubleQuoted, singleQuoted, bare] = match;
        const value =
            doubleQuoted !== undefined ? doubleQuoted.replace(/\\"/g, '"') : singleQuoted !== undefined ? singleQuoted : bare;
        env[findEnvKey(env, key)] = value;
        rest = rest.slice(match[0].length).trimStart();
    }
    return rest;
};

/**
 * Remove what `npm run <script>` (how a dev build of this app is started) added to `env`, so a
 * child process spawned with it behaves as if started from a plain terminal.
 *
 * Without this, inherited npm bookkeeping — most notably `npm_config_prefix` — causes cloudcli's
 * in-UI update (`npm install -g @cloudcli-ai/cloudcli@latest`) to obey the dev terminal's prefix
 * instead of the prefix of the Node that cloudcli actually runs on, so the update lands in the
 * wrong Node and the restarted cloudcli stays on the old version. A packaged app opened from
 * Finder has none of these variables, so only dev builds are affected.
 *
 * Strips lowercase `npm_*` variables (preserving deliberate uppercase `NPM_CONFIG_*`), `INIT_CWD`,
 * `NODE`, and `node_modules/.bin` / `node-gyp-bin` entries prepended to `PATH`.
 *
 * @param {NodeJS.ProcessEnv} env - Environment object to sanitize in place.
 * @returns {NodeJS.ProcessEnv} The mutated `env`.
 */
export const removeNpmRunEnvironment = (env) => {
    for (const key of Object.keys(env)) {
        if (key.startsWith('npm_') || NPM_RUN_VARIABLES.some((name) => sameName(key, name))) {
            delete env[key];
        } else if (sameName(key, 'PATH') && env[key]) {
            env[key] = env[key]
                .split(path.delimiter)
                .filter((entry) => !NPM_RUN_PATH_ENTRY.test(entry))
                .join(path.delimiter);
        }
    }
    return env;
};
