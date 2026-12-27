describe('resolveSystemProxyHost and systemProxyManager', () => {
    const loadForPlatform = (platform) => {
        let mod;
        let executeCommand;
        jest.isolateModules(() => {
            executeCommand = jest.fn().mockResolvedValue('');
            jest.doMock('../../util/nodeUtil.js', () => {
                const actual = jest.requireActual('../../util/nodeUtil.js');
                return {
                    ...actual,
                    executeCommand,
                    logError: jest.fn(),
                    createOsFunction: (macFn, winFn) => (platform === 'darwin' ? macFn : winFn)
                };
            });
            mod = require('../system-proxy.js');
        });
        return { ...mod, executeCommand };
    };

    test('maps empty, missing, and wildcard IPv4/IPv6 bind addresses to 127.0.0.1', () => {
        const { resolveSystemProxyHost } = loadForPlatform('darwin');
        expect(resolveSystemProxyHost(undefined)).toBe('127.0.0.1');
        expect(resolveSystemProxyHost(null)).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('   ')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('0.0.0.0')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost(' 0.0.0.0 ')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('::')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('[::]')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('::0')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('0:0:0:0:0:0:0:0')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('::ffff:0.0.0.0')).toBe('127.0.0.1');
    });

    test('preserves specific bind addresses and hostnames', () => {
        const { resolveSystemProxyHost } = loadForPlatform('darwin');
        expect(resolveSystemProxyHost('127.0.0.1')).toBe('127.0.0.1');
        expect(resolveSystemProxyHost('192.168.1.50')).toBe('192.168.1.50');
        expect(resolveSystemProxyHost('localhost')).toBe('localhost');
        expect(resolveSystemProxyHost('::1')).toBe('::1');
        expect(resolveSystemProxyHost('[::1]')).toBe('::1');
    });

    test('enableSystemProxy on Windows normalizes 0.0.0.0 to 127.0.0.1 and brackets IPv6 literals', async () => {
        const { systemProxyManager, executeCommand } = loadForPlatform('win32');

        await systemProxyManager.enableSystemProxy('0.0.0.0', 18881);
        expect(executeCommand).toHaveBeenCalledWith(expect.stringContaining('"http://127.0.0.1:18881"'));

        executeCommand.mockClear();
        await systemProxyManager.enableSystemProxy('::1', 18881);
        expect(executeCommand).toHaveBeenCalledWith(expect.stringContaining('"http://[::1]:18881"'));
    });

    test('enableSystemProxy on macOS normalizes 0.0.0.0 to 127.0.0.1', async () => {
        const { systemProxyManager, executeCommand } = loadForPlatform('darwin');

        await systemProxyManager.enableSystemProxy('0.0.0.0', 18881);
        expect(executeCommand).toHaveBeenCalledWith('networksetup -setwebproxy "Wi-Fi" 127.0.0.1 18881');
        expect(executeCommand).toHaveBeenCalledWith('networksetup -setsecurewebproxy "Wi-Fi" 127.0.0.1 18881');
        expect(executeCommand).toHaveBeenCalledWith('networksetup -setwebproxy "Ethernet" 127.0.0.1 18881');
        expect(executeCommand).toHaveBeenCalledWith('networksetup -setsecurewebproxy "Ethernet" 127.0.0.1 18881');
    });
});
