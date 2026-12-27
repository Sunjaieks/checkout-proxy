const SYSTEM_CA_VARIABLE = 'NODE_USE_SYSTEM_CA';

const findEnvKey = (env, name) =>
    process.platform === 'win32' ? (Object.keys(env).find((key) => key.toUpperCase() === name) ?? name) : name;

/**
 * Make Node processes spawned with `env` trust the operating system's certificate store by setting
 * `NODE_USE_SYSTEM_CA=1`, replacing any value already present.
 *
 * cloudcli's in-UI update runs `npm install -g @cloudcli-ai/cloudcli@latest`. Behind a
 * TLS-inspecting corporate proxy, the registry certificate is signed by a root CA that only the OS
 * trusts, so npm (and cloudcli's own HTTPS calls) fail unless Node also reads the system trust
 * store. The environment variable is preferred over `--use-system-ca` in `NODE_OPTIONS` because
 * older Node versions refuse to start on an unknown CLI flag, whereas they ignore an unknown env var.
 *
 * @param {NodeJS.ProcessEnv} env - Environment object to update in place.
 * @returns {NodeJS.ProcessEnv} The mutated `env`.
 */
export const enableSystemCa = (env) => {
    env[findEnvKey(env, SYSTEM_CA_VARIABLE)] = '1';
    return env;
};
