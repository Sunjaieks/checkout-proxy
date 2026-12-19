import path from 'node:path';

// `npm run <script>` (how a dev build of this app is started) leaves npm's own bookkeeping in the
// environment, and every child inherits it. The one that does damage is `npm_config_prefix`: cloudcli's
// in-UI update runs `npm install -g @cloudcli-ai/cloudcli@latest`, and npm obeys that variable over the
// prefix of the Node that cloudcli runs on, so the update lands in whichever Node the dev terminal
// happened to use and the restarted cloudcli is still the old version. A packaged app opened from the
// Finder has none of this, which is why only the dev build misbehaves.

const NPM_RUN_VARIABLES = ['INIT_CWD', 'NODE'];

// The directories `npm run` puts at the front of PATH: every `node_modules/.bin` from the project up to
// the root, and the node-gyp shim bundled with the npm that ran the script.
const NPM_RUN_PATH_ENTRY = /[\\/](node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/;

// Variable names are case-insensitive on Windows only. `npm_` is matched as npm writes it (lowercase),
// so a `NPM_CONFIG_*` variable set deliberately by the user is kept.
const sameName = (key, name) => (process.platform === 'win32' ? key.toUpperCase() === name : key === name);

/**
 * Remove what `npm run` added to `env`, so a process spawned with it behaves as if started from a
 * plain terminal. Mutates and returns `env`.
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
