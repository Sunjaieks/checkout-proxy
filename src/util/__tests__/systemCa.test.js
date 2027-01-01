/**
 * Tests for the environment switch that lets cloudcli's in-UI update (`npm install -g`) trust the
 * operating system's certificate store, which is where a TLS-inspecting corporate proxy's root CA lives.
 */

const { enableSystemCa } = require('../systemCa.js');
const { executeCommand, getClipboardCaCommand } = require('../nodeUtil.js');

const realPlatform = process.platform;
const setPlatform = (platform) => Object.defineProperty(process, 'platform', { value: platform });

afterEach(() => setPlatform(realPlatform));

describe('enableSystemCa', () => {
    test('sets NODE_USE_SYSTEM_CA=1 when it is absent, leaving the rest of the environment alone', () => {
        const env = enableSystemCa({ HOME: '/Users/me', NODE_OPTIONS: '--max-old-space-size=128' });

        expect(env).toEqual({ HOME: '/Users/me', NODE_OPTIONS: '--max-old-space-size=128', NODE_USE_SYSTEM_CA: '1' });
    });

    test.each(['0', '1', ''])('replaces a value already present (%p)', (value) => {
        expect(enableSystemCa({ NODE_USE_SYSTEM_CA: value })).toEqual({ NODE_USE_SYSTEM_CA: '1' });
    });

    test('mutates and returns the object it was given', () => {
        const env = {};

        expect(enableSystemCa(env)).toBe(env);
        expect(env.NODE_USE_SYSTEM_CA).toBe('1');
    });

    test('on Windows an existing variable is replaced whatever its case, and no second one is added', () => {
        setPlatform('win32');

        expect(enableSystemCa({ Node_Use_System_Ca: '0' })).toEqual({ Node_Use_System_Ca: '1' });
    });

    test('elsewhere variable names are case-sensitive, so a differently-cased one does not count', () => {
        setPlatform('linux');

        expect(enableSystemCa({ Node_Use_System_Ca: '0' })).toEqual({
            Node_Use_System_Ca: '0',
            NODE_USE_SYSTEM_CA: '1'
        });
    });
});

describe('getClipboardCaCommand & executeCommand', () => {
    test('quotes macOS downloadPath containing spaces', () => {
        const cmd = getClipboardCaCommand('/Users/me/My Certs/rootCA.crt', 'darwin', 'checkoutproxy.com(Mac)');
        expect(cmd).toContain('"/Users/me/My Certs/rootCA.crt"');
        expect(cmd).toContain('-c "checkoutproxy.com(Mac)"');
    });

    test('escapes PowerShell regex metacharacters in CERT_COMMON_NAME on Windows', () => {
        const cmd = getClipboardCaCommand('C:\\My Certs\\rootCA.crt', 'win32', 'checkoutproxy.com(Win-PC)');
        expect(cmd).toContain('[regex]::Escape("checkoutproxy.com(Win-PC)")');
        expect(cmd).toContain('"C:\\My Certs\\rootCA.crt"');
    });

    test('executeCommand rejects with an Error instance when stderr is non-empty and exit code is 0', async () => {
        let caught = null;
        try {
            await executeCommand('echo "warning on stderr" 1>&2');
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught.message).toContain('warning on stderr');
    });
});
