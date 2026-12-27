import fs from 'fs';
import os from 'os';
import path from 'path';
import { upgradeConfigV3ToV4AndSave } from '../migrate-config-v3-to-v4.js';

describe('upgradeConfigV3ToV4AndSave', () => {
    let tmpDir;
    let configFilePath;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-proxy-migrate-'));
        configFilePath = path.join(tmpDir, 'checkout-proxy-config-v1.json');
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('upgrades a v3 config to v4, sets useBody to false unconditionally, preserves order/fields, and saves to disk', () => {
        const config = {
            configVersion: 3,
            appPort: [18881],
            profile: [{ name: 'dev', proxy: {} }],
            globalSettings: { others: { recording: true } },
            reusableHackFunctions: {
                overwriteCookiesInResponseHeaders: ['/** resp cookies */', 'a=>(req,res)=>res;'],
                injectEvidenceToolbarToBody: ['/** toolbar */', '()=>(req,res)=>res;'],
                legacyBareFn: 'a=>req=>req;',
                legacyBareBody: 'a=>(req,res)=>res;'
            }
        };
        fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));

        const upgraded = upgradeConfigV3ToV4AndSave(config, configFilePath);

        expect(upgraded).toBe(true);
        expect(config.configVersion).toBe(4);
        expect(config.appPort).toEqual([18881]);
        expect(config.profile).toEqual([{ name: 'dev', proxy: {} }]);
        expect(config.globalSettings).toEqual({ others: { recording: true } });
        expect(config.reusableHackFunctions).toEqual({
            functions: [
                {
                    name: 'overwriteCookiesInResponseHeaders',
                    description: '/** resp cookies */',
                    body: 'a=>(req,res)=>res;',
                    options: { useBody: false }
                },
                {
                    name: 'injectEvidenceToolbarToBody',
                    description: '/** toolbar */',
                    body: '()=>(req,res)=>res;',
                    options: { useBody: false }
                },
                {
                    name: 'legacyBareFn',
                    description: '',
                    body: 'a=>req=>req;',
                    options: { useBody: false }
                },
                {
                    name: 'legacyBareBody',
                    description: '',
                    body: 'a=>(req,res)=>res;',
                    options: { useBody: false }
                }
            ]
        });

        const persisted = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));
        expect(persisted).toEqual(config);
    });

    test('handles v3 config with missing or empty reusableHackFunctions', () => {
        const config = { configVersion: 3, appPort: [18881], profile: [] };
        fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));

        expect(upgradeConfigV3ToV4AndSave(config, configFilePath)).toBe(true);
        expect(config.configVersion).toBe(4);
        expect(config.reusableHackFunctions).toEqual({ functions: [] });
        expect(JSON.parse(fs.readFileSync(configFilePath, 'utf-8')).reusableHackFunctions).toEqual({ functions: [] });
    });

    test.each([
        [
            'v3 with functions array already inside reusableHackFunctions',
            {
                configVersion: 3,
                appPort: [18881],
                profile: [],
                reusableHackFunctions: {
                    functions: [{ name: 'a', description: '', body: '()=>req=>req;', options: { useBody: false } }]
                }
            }
        ],
        [
            'v3 with a functions key inside reusableHackFunctions',
            {
                configVersion: 3,
                appPort: [18881],
                profile: [],
                reusableHackFunctions: {
                    functions: ['/** doc */', '()=>req=>req;']
                }
            }
        ],
        ['version 2', { configVersion: 2, appPort: [18881], profile: [], reusableHackFunctions: { a: ['', 'x=>y=>y'] } }],
        ['version 1', { configVersion: 1, appPort: [18881], profile: [] }],
        ['missing configVersion', { appPort: [18881], profile: [] }],
        [
            'version 4 (already current)',
            { configVersion: 4, appPort: [18881], profile: [], reusableHackFunctions: { functions: [] } }
        ]
    ])('aborts auto-upgrade and does not save when config is %s', (_label, config) => {
        const snapshot = JSON.stringify(config);
        fs.writeFileSync(configFilePath, 'SENTINEL');

        expect(upgradeConfigV3ToV4AndSave(config, configFilePath)).toBe(false);
        expect(JSON.stringify(config)).toBe(snapshot);
        expect(fs.readFileSync(configFilePath, 'utf-8')).toBe('SENTINEL');
    });
});
