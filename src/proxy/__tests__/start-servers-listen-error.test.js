/**
 * Starting the proxy on a port that is already taken must fail fast: the start promise rejects
 * with the listen error (tagged with the server type and port) instead of never settling, so a
 * queued start/stop operation can never be blocked by it.
 */

jest.mock('electron', () => ({
    app: {
        getPath: () => require('os').tmpdir()
    }
}));

const net = require('node:net');
const { getStartServers, generateRootCA, loadRootCA } = require('../proxy-server.js');

const profile = {
    name: 'listen-error-test',
    fromGlobal: {},
    proxy: { proxyUrl: '', hostUsingProxy: [], hostBypassProxy: [], httpFixedRule: {}, httpsFixedRule: {} }
};

test('a port already in use rejects the start promise and does not report through the runtime handler', async () => {
    const { key, cert, keyIdentifier } = generateRootCA();
    loadRootCA(key, cert, keyIdentifier);
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = blocker.address().port;
    const runtimeErrors = [];
    const startServers = getStartServers(
        () => {},
        (err) => runtimeErrors.push(err)
    );
    try {
        await expect(startServers('127.0.0.1', [port], profile)).rejects.toMatchObject({
            code: 'EADDRINUSE',
            serverType: 'HTTP',
            port
        });
        expect(runtimeErrors).toEqual([]);
    } finally {
        await new Promise((resolve) => blocker.close(resolve));
    }
});
