/**
 * Tests for the scrub that keeps `npm run`'s bookkeeping out of the environment cloudcli is spawned
 * with. Left in, `npm_config_prefix` makes cloudcli's in-UI `npm install -g` update land in the Node
 * of the terminal that started a dev build instead of the Node cloudcli runs on.
 */

const path = require('node:path');
const { applyInlineEnvPrefix, removeNpmRunEnvironment } = require('../npmRunEnvironment.js');

const realPlatform = process.platform;
const setPlatform = (platform) => Object.defineProperty(process, 'platform', { value: platform });

afterEach(() => setPlatform(realPlatform));

const joinPath = (...entries) => entries.join(path.delimiter);

// What `npm run watch` really hands its children (trimmed).
const npmRunEnvironment = () => ({
    HOME: '/Users/me',
    SHELL: '/bin/zsh',
    NODE_OPTIONS: '--max-old-space-size=128',
    NODE_ENV: 'development',
    NVM_DIR: '/Users/me/.nvm',
    SERVER_PORT: '18887',
    NODE: '/Users/me/.nvm/versions/node/v24.21.0/bin/node',
    INIT_CWD: '/Users/me/checkout-proxy',
    npm_config_prefix: '/Users/me/.nvm/versions/node/v24.21.0',
    npm_config_global_prefix: '/Users/me/.nvm/versions/node/v24.21.0',
    npm_node_execpath: '/Users/me/.nvm/versions/node/v24.21.0/bin/node',
    npm_lifecycle_event: 'watch',
    npm_package_version: '1.8.0',
    PATH: joinPath(
        '/Users/me/checkout-proxy/node_modules/.bin',
        '/Users/me/node_modules/.bin',
        '/node_modules/.bin',
        '/Users/me/.nvm/versions/node/v24.21.0/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin',
        '/Users/me/.nvm/versions/node/v24.21.0/bin',
        '/usr/local/bin',
        '/usr/bin'
    )
});

describe('removeNpmRunEnvironment', () => {
    test('removes every npm_* variable, including the prefix that redirects `npm install -g`', () => {
        const env = removeNpmRunEnvironment(npmRunEnvironment());

        expect(Object.keys(env).filter((key) => key.startsWith('npm_'))).toEqual([]);
    });

    test('removes INIT_CWD and NODE, which only name the terminal Node and directory of the npm run', () => {
        const env = removeNpmRunEnvironment(npmRunEnvironment());

        expect(env).not.toHaveProperty('INIT_CWD');
        expect(env).not.toHaveProperty('NODE');
    });

    test('removes the node_modules/.bin and node-gyp-bin entries npm run put in front of PATH, keeps the rest in order', () => {
        const env = removeNpmRunEnvironment(npmRunEnvironment());

        expect(env.PATH).toBe(joinPath('/Users/me/.nvm/versions/node/v24.21.0/bin', '/usr/local/bin', '/usr/bin'));
    });

    test('leaves the user environment alone, NODE_OPTIONS and NODE_ENV included', () => {
        const env = removeNpmRunEnvironment(npmRunEnvironment());

        expect(env).toMatchObject({
            HOME: '/Users/me',
            SHELL: '/bin/zsh',
            NODE_OPTIONS: '--max-old-space-size=128',
            NODE_ENV: 'development',
            NVM_DIR: '/Users/me/.nvm',
            SERVER_PORT: '18887'
        });
    });

    test("keeps a PATH entry that merely contains node_modules, only the .bin directory is npm run's", () => {
        const env = removeNpmRunEnvironment({
            PATH: joinPath('/opt/node_modules/bin', '/opt/node_modules/.bin-extra', '/opt/tools/node-gyp-bin-extra')
        });

        expect(env.PATH).toBe(joinPath('/opt/node_modules/bin', '/opt/node_modules/.bin-extra', '/opt/tools/node-gyp-bin-extra'));
    });

    test('keeps an NPM_CONFIG_* variable the user set on purpose: npm_ is matched as npm writes it', () => {
        setPlatform('linux');

        const env = removeNpmRunEnvironment({
            NPM_CONFIG_REGISTRY: 'https://registry.example.com',
            npm_config_prefix: '/x'
        });

        expect(env).toEqual({ NPM_CONFIG_REGISTRY: 'https://registry.example.com' });
    });

    test('on Windows matches NODE, INIT_CWD and PATH whatever their case', () => {
        setPlatform('win32');

        const env = removeNpmRunEnvironment({
            Node: '\\node\\node.exe',
            Init_Cwd: '\\project',
            Path: joinPath('\\project\\node_modules\\.bin', '\\Windows')
        });

        expect(env).toEqual({ Path: '\\Windows' });
    });

    test('elsewhere variable names are case-sensitive, so a lowercase node is not NODE', () => {
        setPlatform('linux');

        const env = removeNpmRunEnvironment({ node: 'kept', Path: '/node_modules/.bin' });

        expect(env).toEqual({ node: 'kept', Path: '/node_modules/.bin' });
    });

    test('copes with an environment that has no PATH or an empty one', () => {
        expect(removeNpmRunEnvironment({ npm_config_prefix: '/x' })).toEqual({});
        expect(removeNpmRunEnvironment({ PATH: '' })).toEqual({ PATH: '' });
    });

    test('mutates and returns the object it was given', () => {
        const env = npmRunEnvironment();

        expect(removeNpmRunEnvironment(env)).toBe(env);
        expect(env).not.toHaveProperty('npm_config_prefix');
    });
});

describe('applyInlineEnvPrefix', () => {
    test('extracts SERVER_PORT=18887 into env and returns the remaining command', () => {
        const env = { HOME: '/Users/me' };

        expect(applyInlineEnvPrefix('  SERVER_PORT=18887 cloudcli ', env)).toBe('cloudcli');
        expect(env).toEqual({ HOME: '/Users/me', SERVER_PORT: '18887' });
    });

    test('extracts multiple bare and quoted assignments while keeping trailing args and compound commands', () => {
        const env = {};

        expect(applyInlineEnvPrefix(`HOST=127.0.0.1 TITLE="my \\"app\\"" TAG='a b' cloudcli --port 18887 && echo ok`, env)).toBe(
            'cloudcli --port 18887 && echo ok'
        );
        expect(env).toEqual({ HOST: '127.0.0.1', TITLE: 'my "app"', TAG: 'a b' });
    });

    test('leaves commands without leading assignments untouched', () => {
        const env = { EXISTING: '1' };

        expect(applyInlineEnvPrefix('cloudcli --port 18887', env)).toBe('cloudcli --port 18887');
        expect(env).toEqual({ EXISTING: '1' });
    });

    test('replaces an existing key case-insensitively on Windows', () => {
        setPlatform('win32');
        const env = { Server_Port: '3001' };

        expect(applyInlineEnvPrefix('SERVER_PORT=18887 cloudcli', env)).toBe('cloudcli');
        expect(env).toEqual({ Server_Port: '18887' });
    });

    test('returns empty string when only assignments are given', () => {
        const env = {};

        expect(applyInlineEnvPrefix('SERVER_PORT=18887', env)).toBe('');
        expect(env).toEqual({ SERVER_PORT: '18887' });
    });
});
