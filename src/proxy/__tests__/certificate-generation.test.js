/**
 * Tests for RSA-4096 Root CA and dynamic MITM Leaf Certificate generation in proxy-server.js.
 */

jest.mock('electron', () => ({
    app: {
        getPath: (name) => {
            const os = require('node:os');
            const path = require('node:path');
            if (name === 'userData') {
                return path.join(os.tmpdir(), 'checkout-proxy-cert-test');
            }
            return os.tmpdir();
        }
    }
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const tls = require('node:tls');
const stream = require('node:stream');
const forge = require('node-forge');
const {
    generateRootCA,
    writeRootCA,
    loadRootCA,
    setPaths,
    getRootCAString,
    clearCertCache,
    getGenerateServerCertificate
} = require('../proxy-server.js');

function verifyTlsHandshake({ key, cert, ca, servername }) {
    return new Promise((resolve, reject) => {
        const [clientRaw, serverRaw] = stream.duplexPair();
        const secureContext = tls.createSecureContext({ key, cert });
        const serverSocket = new tls.TLSSocket(serverRaw, { isServer: true, secureContext });
        const clientSocket = tls.connect({
            socket: clientRaw,
            servername,
            ca
        });
        clientSocket.on('secureConnect', () => {
            const result = {
                authorized: clientSocket.authorized,
                authorizationError: clientSocket.authorizationError,
                protocol: clientSocket.getProtocol(),
                ephemeralKeyInfo: clientSocket.getEphemeralKeyInfo()
            };
            clientSocket.destroy();
            serverSocket.destroy();
            resolve(result);
        });
        clientSocket.on('error', reject);
        serverSocket.on('error', reject);
    });
}

describe('RSA-4096 certificate generation', () => {
    let tmpDir;
    let certFile;
    let keyFile;

    let sharedCa;

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-rsa4096-'));
        certFile = path.join(tmpDir, 'rootCA.crt');
        keyFile = path.join(tmpDir, 'rootCA.key');
        setPaths(certFile, keyFile);
        sharedCa = generateRootCA();
    }, 30000);

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('generateRootCA produces a valid self-signed RSA-4096 SHA-384 Root CA without extKeyUsage', () => {
        const { key, cert, keyIdentifier } = sharedCa;

        expect(cert.publicKey.n.bitLength()).toBe(4096);
        expect(key.n.bitLength()).toBe(4096);
        expect(cert.signatureOid).toBe(forge.pki.oids.sha384WithRSAEncryption);
        expect(cert.siginfo.algorithmOid).toBe(forge.pki.oids.sha384WithRSAEncryption);
        expect(typeof keyIdentifier).toBe('string');
        expect(keyIdentifier.length).toBeGreaterThan(0);

        const bc = cert.getExtension('basicConstraints');
        expect(bc).toMatchObject({ cA: true, critical: true });
        expect(cert.getExtension('extKeyUsage')).toBeNull();
        expect(cert.getExtension('keyUsage')).toMatchObject({
            digitalSignature: true,
            keyCertSign: true,
            cRLSign: true,
            critical: true
        });
        expect(cert.getExtension('subjectKeyIdentifier')).not.toBeNull();
        expect(cert.getExtension('authorityKeyIdentifier')).not.toBeNull();

        expect(cert.verify(cert)).toBe(true);
        const pem = forge.pki.certificateToPem(cert);
        const x509 = new crypto.X509Certificate(pem);
        expect(x509.publicKey.asymmetricKeyType).toBe('rsa');
        expect(x509.publicKey.asymmetricKeyDetails.modulusLength).toBe(4096);
        expect(x509.verify(x509.publicKey)).toBe(true);
    });

    test('writeRootCA and loadRootCA persist and reload the RSA-4096 Root CA cleanly', async () => {
        const { key, cert } = sharedCa;
        await writeRootCA(key, cert);

        expect(fs.existsSync(certFile)).toBe(true);
        expect(fs.existsSync(keyFile)).toBe(true);

        const loaded = loadRootCA();
        expect(loaded.publicKey.n.bitLength()).toBe(4096);
        expect(loaded.verify(loaded)).toBe(true);

        const caPem = getRootCAString();
        const x509 = new crypto.X509Certificate(caPem);
        expect(x509.publicKey.asymmetricKeyDetails.modulusLength).toBe(4096);
        expect(x509.verify(x509.publicKey)).toBe(true);
    });

    test('generateServerCertificate issues RSA-4096 SHA-384 leaf certificates that complete TLS 1.3 handshake', async () => {
        clearCertCache();
        const { key: caKey, cert: caCert, keyIdentifier } = sharedCa;
        loadRootCA(caKey, caCert, keyIdentifier);
        const caPem = getRootCAString();
        const caX509 = new crypto.X509Certificate(caPem);

        const { generateServerCertificate } = getGenerateServerCertificate();
        const leaf1 = generateServerCertificate('run.relax.com');
        const leaf2 = generateServerCertificate('walk.relax.net');
        const ipLeaf = generateServerCertificate('127.0.0.1');

        // Shared 4096-bit leaf private key reused across hosts within the session
        expect(leaf1.key).toBe(leaf2.key);
        const parsedLeaf1 = forge.pki.certificateFromPem(leaf1.cert);
        expect(parsedLeaf1.publicKey.n.bitLength()).toBe(4096);
        expect(parsedLeaf1.signatureOid).toBe(forge.pki.oids.sha384WithRSAEncryption);
        expect(caCert.verify(parsedLeaf1)).toBe(true);

        const leaf1X509 = new crypto.X509Certificate(leaf1.cert);
        expect(leaf1X509.publicKey.asymmetricKeyDetails.modulusLength).toBe(4096);
        expect(leaf1X509.verify(caX509.publicKey)).toBe(true);
        expect(leaf1X509.subjectAltName).toBe('DNS:run.relax.com');

        const ipLeafX509 = new crypto.X509Certificate(ipLeaf.cert);
        expect(ipLeafX509.subjectAltName).toBe('IP Address:127.0.0.1');

        const handshake = await verifyTlsHandshake({
            key: leaf1.key,
            cert: leaf1.cert,
            ca: caPem,
            servername: 'run.relax.com'
        });
        expect(handshake.authorized).toBe(true);
        expect(handshake.authorizationError).toBeNull();
        expect(handshake.protocol).toBe('TLSv1.3');
    }, 30000);

    test('backward compatibility: legacy on-disk RSA-2048 Root CA still signs new RSA-4096 leaf certificates', async () => {
        clearCertCache();
        const legacyCaKeys = forge.pki.rsa.generateKeyPair(2048);
        const legacyCaCert = forge.pki.createCertificate();
        legacyCaCert.publicKey = legacyCaKeys.publicKey;
        legacyCaCert.serialNumber = '01020304';
        legacyCaCert.validity.notBefore = new Date(Date.now() - 86400000);
        legacyCaCert.validity.notAfter = new Date(Date.now() + 86400000 * 365);
        const attrs = [{ name: 'commonName', value: 'Legacy RSA-2048 Root CA' }];
        legacyCaCert.setSubject(attrs);
        legacyCaCert.setIssuer(attrs);
        const kid = legacyCaCert.generateSubjectKeyIdentifier().getBytes();
        legacyCaCert.setExtensions([
            { name: 'basicConstraints', cA: true, critical: true },
            { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
            { name: 'subjectKeyIdentifier' }
        ]);
        legacyCaCert.sign(legacyCaKeys.privateKey, forge.md.sha256.create());

        loadRootCA(legacyCaKeys.privateKey, legacyCaCert, kid);
        const { generateServerCertificate } = getGenerateServerCertificate();
        const leaf = generateServerCertificate('legacy-ca-compat.example.com');

        const leafX509 = new crypto.X509Certificate(leaf.cert);
        expect(leafX509.publicKey.asymmetricKeyDetails.modulusLength).toBe(4096);

        const handshake = await verifyTlsHandshake({
            key: leaf.key,
            cert: leaf.cert,
            ca: getRootCAString(),
            servername: 'legacy-ca-compat.example.com'
        });
        expect(handshake.authorized).toBe(true);
        expect(handshake.protocol).toBe('TLSv1.3');
    }, 30000);
});
