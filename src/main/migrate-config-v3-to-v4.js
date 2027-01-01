/**
 * One-time automatic migration from configVersion 3 to configVersion 4.
 *
 * Kept self-contained in this single module so the entire upgrade path can be removed
 * cleanly in the future by deleting this file and its single call inside `loadConfig()`.
 */

import fs from 'fs';
import { logInfo } from '../util/nodeUtil.js';

/**
 * Upgrade a v3 configuration object in-place to v4 format and persist it to disk.
 *
 * Only runs when `config.configVersion === 3`. Any other version (e.g. 1, 2, 4, missing)
 * or a v3 config whose `reusableHackFunctions` already carries a `functions` key (or is
 * malformed) is left untouched and returns `false` so `CONFIG_OUTDATED_MESSAGE` is shown.
 * Every migrated function receives `options: { useBody: false }`.
 *
 * @param {object} config - Parsed configuration object loaded from disk.
 * @param {string} configFilePath - Absolute path to the configuration JSON file.
 * @returns {boolean} `true` if upgraded and saved, otherwise `false`.
 */
export function upgradeConfigV3ToV4AndSave(config, configFilePath) {
    if (!config || typeof config !== 'object' || Array.isArray(config) || config.configVersion !== 3) {
        return false;
    }

    const raw = config.reusableHackFunctions;
    if (raw !== undefined && raw !== null) {
        if (typeof raw !== 'object' || Array.isArray(raw) || Object.prototype.hasOwnProperty.call(raw, 'functions')) {
            return false;
        }
    }

    const functions =
        raw && typeof raw === 'object'
            ? Object.entries(raw).map(([key, value]) => ({
                  name: key,
                  description: Array.isArray(value) ? (typeof value[0] === 'string' ? value[0] : '') : '',
                  body: Array.isArray(value)
                      ? typeof value[1] === 'string'
                          ? value[1]
                          : ''
                      : typeof value === 'string'
                        ? value
                        : '',
                  options: {
                      useBody: false
                  }
              }))
            : [];

    config.configVersion = 4;
    config.reusableHackFunctions = { functions };

    fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));
    logInfo('Configuration automatically upgraded from v3 to v4 and saved to:', configFilePath);
    return true;
}
