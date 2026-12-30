import { checkWildcardForFixedRule, createHackFunction } from '../util/sharedUtil.js';

const replaceForStringOrArray = (placeHolders, item, decorator) => {
    if (typeof item === 'string') {
        return Object.entries(placeHolders || {}).reduce((acc, [placeHolderKey, placeHolderValue]) => {
            return acc.replaceAll(`{{${placeHolderKey}}}`, decorator ? `{${placeHolderValue}}` : placeHolderValue);
        }, item);
    } else if (Array.isArray(item)) {
        return item.map((subItem) => replaceForStringOrArray(placeHolders, subItem, decorator));
    }
    return item;
};

const replacePlaceholdersForRules =
    (placeHolders, defaultPort) =>
    (acc, [ruleKey, ruleValue]) => {
        let newRuleKey = ruleKey;
        let newRuleValue = ruleValue;
        // replace placeholders in rule key and rule value
        newRuleKey = replaceForStringOrArray(placeHolders, newRuleKey);
        const hasPort = newRuleKey.startsWith('[') ? newRuleKey.includes(']:') : newRuleKey.includes(':');
        newRuleKey = hasPort ? newRuleKey : `${newRuleKey}:${defaultPort}`;
        newRuleValue = Object.entries(newRuleValue || {}).reduce((ruleItemAcc, [key, value]) => {
            ruleItemAcc[key] = replaceForStringOrArray(placeHolders, value);
            return ruleItemAcc;
        }, Object.create(null));
        newRuleValue.hackRequest = replaceForStringOrArray(placeHolders, newRuleValue.hackRequest) || [];
        newRuleValue.hackResponse = replaceForStringOrArray(placeHolders, newRuleValue.hackResponse) || [];
        acc[newRuleKey] = newRuleValue;
        return acc;
    };

export function prepareProfile(config, profileIndex, toBeDecided, reusableHackFunctions, profileColors = []) {
    let profile = config?.profile?.[profileIndex];
    if (!profile) {
        return null;
    }
    profile = JSON.parse(JSON.stringify(profile));
    profile.proxy = profile.proxy || {};

    const globalSubstitute = Object.entries(config.globalSettings?.substitute ?? {}).reduce((acc, cur) => {
        acc[cur[0]] = replaceForStringOrArray(toBeDecided ?? {}, cur[1]);
        return acc;
    }, {});
    const profileSubstitute = Object.entries(profile.substitute ?? {}).reduce((acc, cur) => {
        acc[cur[0]] = replaceForStringOrArray(toBeDecided ?? {}, cur[1]);
        return acc;
    }, {});

    const placeholders = { ...globalSubstitute, ...profileSubstitute, ...(toBeDecided ?? {}) };

    // Resolve placeholders on `profile.proxy.globalProfile` itself (not only on `globalProfileSet`
    // keys) so entries like `"{{env}}Tool"` match during merge below, and deduplicate in declaration
    // order so repeated names (e.g. `["stgTool", "stgTool"]`) cannot merge the same rules twice.
    const resolvedGlobalProfiles = Array.isArray(profile.proxy.globalProfile)
        ? [...new Set(replaceForStringOrArray(placeholders, profile.proxy.globalProfile))]
        : [];
    if (Array.isArray(profile.proxy.globalProfile)) {
        profile.proxy.globalProfile = resolvedGlobalProfiles;
    }

    // Copy and filter global profile set
    const globalProfileSet = resolvedGlobalProfiles.reduce((acc, newValue) => {
        if (config.globalSettings?.profileSet?.[newValue] && !acc[newValue]) {
            acc[newValue] = JSON.parse(JSON.stringify(config.globalSettings.profileSet[newValue]));
        }
        return acc;
    }, Object.create(null));

    // Replace placeholders in profile
    profile.name = replaceForStringOrArray(placeholders, profile.name, true);
    profile.color = profileColors[profileIndex];
    profile.proxy.proxyUrl = replaceForStringOrArray(placeholders, profile.proxy.proxyUrl);
    profile.proxy.hostUsingProxy = replaceForStringOrArray(placeholders, profile.proxy.hostUsingProxy);
    profile.proxy.hostBypassProxy = replaceForStringOrArray(placeholders, profile.proxy.hostBypassProxy);
    profile.proxy.httpsFixedRule = Object.entries(profile.proxy.httpsFixedRule || {}).reduce(
        replacePlaceholdersForRules(placeholders, '443'),
        Object.create(null)
    );
    profile.proxy.httpFixedRule = Object.entries(profile.proxy.httpFixedRule || {}).reduce(
        replacePlaceholdersForRules(placeholders, '80'),
        Object.create(null)
    );
    Object.entries(globalProfileSet).forEach(([ruleName]) => {
        globalProfileSet[ruleName].httpsFixedRule = Object.entries(globalProfileSet[ruleName].httpsFixedRule || {}).reduce(
            replacePlaceholdersForRules(placeholders, '443'),
            Object.create(null)
        );
        globalProfileSet[ruleName].httpFixedRule = Object.entries(globalProfileSet[ruleName].httpFixedRule || {}).reduce(
            replacePlaceholdersForRules(placeholders, '80'),
            Object.create(null)
        );
    });

    // Two-pass merge to preserve declaration order `[...setA, ...setB, ...profile]` and avoid shared references:
    //  1) Fold global profiles forward into `mergedGlobalMap` (appending later global hacks and cloning
    //     each rule object). Previously, prepending inside a forward loop over `["setA", "setB"]` reversed
    //     global hack order to `["hackB", "hackA"]` (or `["hackB", "hackA", "hackOwn"]`), and assigning
    //     `globalFixedPerRule` by reference caused duplicate names to double hacks exponentially (`2^(n-1)x`).
    //  2) Merge `mergedGlobalMap` into the individual profile so global hacks run before individual hacks,
    //     while non-hack fields (`target`, `customizedProxy`, etc.) come from the profile (or the first
    //     matching global profile when the individual profile does not define that `domain:port`).
    const mergedGlobalHttp = Object.create(null);
    const mergedGlobalHttps = Object.create(null);
    resolvedGlobalProfiles
        .filter((g) => globalProfileSet[g])
        .forEach((globalRuleName) => {
            const globalRule = globalProfileSet[globalRuleName];
            [
                [globalRule.httpFixedRule, mergedGlobalHttp],
                [globalRule.httpsFixedRule, mergedGlobalHttps]
            ].forEach(([globalFixedRule, mergedGlobalMap]) => {
                Object.entries(globalFixedRule || {}).forEach(([domain, globalFixedPerRule]) => {
                    const existing = mergedGlobalMap[domain];
                    if (!existing) {
                        mergedGlobalMap[domain] = {
                            ...globalFixedPerRule,
                            hackRequest: [...(globalFixedPerRule.hackRequest || [])],
                            hackResponse: [...(globalFixedPerRule.hackResponse || [])]
                        };
                    } else {
                        existing.hackRequest = [...existing.hackRequest, ...(globalFixedPerRule.hackRequest || [])];
                        existing.hackResponse = [...existing.hackResponse, ...(globalFixedPerRule.hackResponse || [])];
                    }
                });
            });
        });

    [
        [mergedGlobalHttp, profile.proxy.httpFixedRule],
        [mergedGlobalHttps, profile.proxy.httpsFixedRule]
    ].forEach(([mergedGlobalMap, profileFixedRule]) => {
        Object.entries(mergedGlobalMap).forEach(([domain, mergedGlobalPerRule]) => {
            const profileFixedPerRule = profileFixedRule[domain];
            if (!profileFixedPerRule) {
                profileFixedRule[domain] = mergedGlobalPerRule;
            } else {
                profileFixedPerRule.hackRequest = [
                    ...mergedGlobalPerRule.hackRequest,
                    ...(profileFixedPerRule.hackRequest || [])
                ];
                profileFixedPerRule.hackResponse = [
                    ...mergedGlobalPerRule.hackResponse,
                    ...(profileFixedPerRule.hackResponse || [])
                ];
            }
        });
    });

    // Re-validate fixed rules AFTER placeholder substitution with `allowPortPlaceholder: false`:
    // save-time validation permits `{{port}}` placeholders, so every resolved port must now be a
    // concrete integer in 1-65535 (catching unset placeholders or invalid substituted values).
    checkWildcardForFixedRule(profile.proxy, profile.name, { allowPortPlaceholder: false });

    // Instantiate hack functions
    [...Object.values(profile.proxy.httpFixedRule), ...Object.values(profile.proxy.httpsFixedRule)].forEach((newRuleValue) => {
        newRuleValue.rawHackRequest = newRuleValue.hackRequest;
        newRuleValue.rawHackResponse = newRuleValue.hackResponse;
        newRuleValue.hackRequest = createHackFunction(reusableHackFunctions, newRuleValue.hackRequest);
        newRuleValue.hackResponse = createHackFunction(reusableHackFunctions, newRuleValue.hackResponse, (_, arg) => arg);
    });

    profile.fromGlobal = { ...config.globalSettings?.others };
    return profile;
}
