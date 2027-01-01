#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');

const removeIfExists = (targetPath) => {
    if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true });
        return true;
    }
    return false;
};

/**
 * electron-builder afterPack hook.
 * 1. Ensures all Chromium/app locale files except English are removed to reduce installer size.
 *    - Windows/Linux: locales/<lang>.pak  (kept: en-US.pak)
 *    - macOS:         both <App>/Contents/Resources/<lang>.lproj/ and
 *                     <App>/Contents/Frameworks/Electron Framework.framework/
 *                     Versions/A/Resources/<lang>.lproj/  (kept: en.lproj)
 * 2. Removes unused SwiftShader software 3D rasterizer / legacy runtime libraries
 *    (LICENSES.chromium.html is intentionally retained).
 * 3. Sets DMG format to ULMO (LZMA) on DmgTarget after schema validation, since
 *    dmg-builder/dmgbuild natively supports ULMO while app-builder-lib's JSON schema
 *    enum omits it.
 */
exports.default = async function afterPack({ appOutDir, electronPlatformName, packager, targets }) {
    const productName = packager.appInfo.productName;

    if (electronPlatformName === 'darwin') {
        if (Array.isArray(targets)) {
            for (const target of targets) {
                if (target && target.name === 'dmg' && target.options && !target.options.format) {
                    target.options = { ...target.options, format: 'ULMO' };
                    console.log('[after-pack] darwin: configured DMG target format = ULMO');
                }
            }
        }

        const appContentsDir = path.join(appOutDir, `${productName}.app`, 'Contents');
        const frameworkVerDir = path.join(appContentsDir, 'Frameworks', 'Electron Framework.framework', 'Versions', 'A');
        const keep = new Set(['en.lproj']);
        const lprojDirs = [path.join(appContentsDir, 'Resources'), path.join(frameworkVerDir, 'Resources')];
        for (const resourcesDir of lprojDirs) {
            if (!fs.existsSync(resourcesDir)) {
                console.log('[after-pack] macOS Resources dir not found:', resourcesDir);
                continue;
            }
            const entries = fs.readdirSync(resourcesDir).filter((f) => f.endsWith('.lproj'));
            let removed = 0;
            for (const entry of entries) {
                if (!keep.has(entry)) {
                    fs.rmSync(path.join(resourcesDir, entry), { recursive: true, force: true });
                    removed++;
                }
            }
            console.log(
                `[after-pack] darwin (${path.relative(appContentsDir, resourcesDir)}): removed ${removed} .lproj(s), kept ${entries.length - removed}`
            );
        }

        const swiftShaderFiles = ['libvk_swiftshader.dylib', 'vk_swiftshader_icd.json'];
        let removedLibs = 0;
        for (const file of swiftShaderFiles) {
            if (removeIfExists(path.join(frameworkVerDir, 'Libraries', file))) {
                removedLibs++;
            }
        }
        console.log(`[after-pack] darwin: removed ${removedLibs} unused runtime library file(s)`);
    } else {
        const localesDir = path.join(appOutDir, 'locales');
        if (!fs.existsSync(localesDir)) {
            console.log('[after-pack] locales dir not found:', localesDir);
        } else {
            const keep = new Set(['en-US.pak']);
            const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.pak'));
            let removed = 0;
            for (const file of files) {
                if (!keep.has(file)) {
                    fs.rmSync(path.join(localesDir, file));
                    removed++;
                }
            }
            console.log(`[after-pack] ${electronPlatformName}: removed ${removed} locale(s), kept ${files.length - removed}`);
        }

        if (electronPlatformName === 'win32') {
            const winUnusedFiles = ['vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'd3dcompiler_47.dll'];
            let removedLibs = 0;
            for (const file of winUnusedFiles) {
                if (removeIfExists(path.join(appOutDir, file))) {
                    removedLibs++;
                }
            }
            console.log(`[after-pack] win32: removed ${removedLibs} unused runtime library file(s)`);
        }
    }
};
