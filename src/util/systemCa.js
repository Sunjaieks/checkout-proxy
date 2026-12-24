// cloudcli's in-UI update runs `npm install -g @cloudcli-ai/cloudcli@latest`. Behind a TLS-inspecting corporate
// proxy the registry's certificate is signed by a root CA that only the operating system trusts, so npm (and
// cloudcli's own HTTPS calls) fail unless Node also reads the system trust store. The variable is preferred
// over a `--use-system-ca` option in NODE_OPTIONS because a Node too old to know the option refuses to start
// with it, whereas it ignores an unknown environment variable.

const SYSTEM_CA_VARIABLE = 'NODE_USE_SYSTEM_CA';

const findEnvKey = (env, name) =>
    process.platform === 'win32' ? (Object.keys(env).find((key) => key.toUpperCase() === name) ?? name) : name;

/**
 * Make Node processes spawned with `env` trust the system certificate store, replacing any value already
 * there. Mutates and returns `env`.
 */
export const enableSystemCa = (env) => {
    env[findEnvKey(env, SYSTEM_CA_VARIABLE)] = '1';
    return env;
};
