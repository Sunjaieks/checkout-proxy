const { prepareProfile } = require('../prepare-profile.js');
const { getReusableHackFunctions } = require('../../util/sharedUtil.js');

describe('prepareProfile (globalProfile placeholders, merge order, deduplication)', () => {
    const makeReusable = () =>
        getReusableHackFunctions({
            functions: [
                {
                    name: 'tag',
                    description: '',
                    body: '(label) => (opts) => ({ ...opts, tags: [...(opts.tags || []), label] })',
                    options: { useBody: false }
                },
                {
                    name: 'tagRes',
                    description: '',
                    body: '(label) => (_req, res) => ({ ...res, tags: [...(res.tags || []), label] })',
                    options: { useBody: false }
                }
            ]
        });

    test('substitutes placeholders in globalProfile and merges rules', () => {
        const config = {
            profile: [
                {
                    name: 'p-{{env}}',
                    proxy: {
                        globalProfile: ['{{env}}Tool'],
                        httpsFixedRule: {}
                    }
                }
            ],
            globalSettings: {
                profileSet: {
                    stgTool: {
                        httpsFixedRule: {
                            'api.*:{{port}}': {
                                target: 'https://backend.local:8443',
                                hackRequest: ["tag('stg')"]
                            }
                        }
                    }
                }
            }
        };
        const prepared = prepareProfile(config, 0, { env: 'stg', port: '443' }, makeReusable());
        expect(prepared.proxy.globalProfile).toEqual(['stgTool']);
        expect(prepared.proxy.httpsFixedRule['api.*:443']).toBeDefined();
        expect(prepared.proxy.httpsFixedRule['api.*:443'].target).toBe('https://backend.local:8443');
        expect(prepared.proxy.httpsFixedRule['api.*:443'].rawHackRequest).toEqual(["tag('stg')"]);
    });

    test('preserves forward order [setA, setB, profile] for multiple globalProfiles and deduplicates repeats', () => {
        const config = {
            profile: [
                {
                    name: 'multi',
                    proxy: {
                        globalProfile: ['setA', 'setB', '{{dup}}'],
                        httpsFixedRule: {
                            'shared.test:443': {
                                target: 'https://own.target:443',
                                hackRequest: ["tag('own')"],
                                hackResponse: ["tagRes('own')"]
                            }
                        }
                    }
                }
            ],
            globalSettings: {
                profileSet: {
                    setA: {
                        httpsFixedRule: {
                            'only-global.test:443': {
                                target: 'https://from-a:443',
                                hackRequest: ["tag('A')"],
                                hackResponse: ["tagRes('A')"]
                            },
                            'shared.test:443': {
                                target: 'https://ignored-a:443',
                                hackRequest: ["tag('A')"],
                                hackResponse: ["tagRes('A')"]
                            }
                        }
                    },
                    setB: {
                        httpsFixedRule: {
                            'only-global.test:443': {
                                target: 'https://from-b:443',
                                hackRequest: ["tag('B')"],
                                hackResponse: ["tagRes('B')"]
                            },
                            'shared.test:443': {
                                target: 'https://ignored-b:443',
                                hackRequest: ["tag('B')"],
                                hackResponse: ["tagRes('B')"]
                            }
                        }
                    }
                }
            }
        };
        const prepared = prepareProfile(config, 0, { dup: 'setA' }, makeReusable());
        expect(prepared.proxy.globalProfile).toEqual(['setA', 'setB']);

        const onlyGlobal = prepared.proxy.httpsFixedRule['only-global.test:443'];
        expect(onlyGlobal.target).toBe('https://from-a:443');
        expect(onlyGlobal.rawHackRequest).toEqual(["tag('A')", "tag('B')"]);
        expect(onlyGlobal.rawHackResponse).toEqual(["tagRes('A')", "tagRes('B')"]);

        const sharedRule = prepared.proxy.httpsFixedRule['shared.test:443'];
        expect(sharedRule.target).toBe('https://own.target:443');
        expect(sharedRule.rawHackRequest).toEqual(["tag('A')", "tag('B')", "tag('own')"]);
        expect(sharedRule.rawHackResponse).toEqual(["tagRes('A')", "tagRes('B')", "tagRes('own')"]);
    });

    test('rejects unresolved or wildcard port placeholders after substitution', () => {
        const config = {
            profile: [
                {
                    name: 'bad-port',
                    proxy: {
                        httpsFixedRule: { 'api.*:{{port}}': { target: 'https://127.0.0.1:443' } }
                    }
                }
            ]
        };
        expect(() => prepareProfile(config, 0, { port: '*' }, makeReusable())).toThrow(/cannot use wildcards/i);
        expect(() => prepareProfile(config, 0, {}, makeReusable())).toThrow(/Invalid port/);
    });
});
