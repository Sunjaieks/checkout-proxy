import { isConfigVersionOutdated } from '../../util/sharedUtil.js';
import ace from 'ace-builds/src-min-noconflict/ace';
import 'ace-builds/src-min-noconflict/ext-searchbox';
import 'ace-builds/src-min-noconflict/ext-language_tools';
import 'ace-builds/src-min-noconflict/mode-javascript';
import 'ace-builds/src-min-noconflict/mode-json';
import 'ace-builds/src-min-noconflict/theme-xcode';
import jsWorker from 'ace-builds/src-min-noconflict/worker-javascript?url';
import jsonWorker from 'ace-builds/src-min-noconflict/worker-json?url';
import { CONFIG_OUTDATED_MESSAGE, EDITOR_WINDOW_NAME } from '../../constant/constant.js';
import { GlobalSettingsForm, HackFunctionsForm } from './components/config-form.js';

ace.config.setModuleUrl('ace/mode/json_worker', jsonWorker);
ace.config.setModuleUrl('ace/mode/javascript_worker', jsWorker);
ace.config.set('sharedPopups', true);

const TAB_COUNT = 4;

const editorEl = document.getElementById('configEditor');
const formContainerEl = document.getElementById('globalSettingsFormContainer');
const hackFunctionsContainerEl = document.getElementById('hackFunctionsFormContainer');
const tabButtonEl = [
    document.getElementById('fullConfigButton'),
    document.getElementById('globalSettingsUIButton'),
    document.getElementById('globalSettingsButton'),
    document.getElementById('hackFunctionsButton')
];
const messageEl = document.getElementById('infoOrErrorMessage');
const editorCursorScroll = new Array(TAB_COUNT).fill(0);
const editorCursorPosition = new Array(TAB_COUNT).fill(null).map(() => ({ row: 0, column: 0 }));
let editor;
let globalSettingsForm;
let hackFunctionsForm;

let initialTotalConfig;
let factoryDefaultConfig;
let currentTabIndex = 0;

const showSyncInfo = () => {
    messageEl.style.color = 'green';
    messageEl.textContent = 'Changes among different tab will be synced in realtime.';
};

// Save current tab's data to memory (initialTotalConfig)
const saveCurrentTab = async () => {
    if (currentTabIndex === 0 || currentTabIndex === 2) {
        // JSON tab - parse editor content
        const jsonStr = editor.getValue();
        let parsed;
        try {
            parsed = JSON.parse(jsonStr || '{}');
        } catch (e) {
            messageEl.style.color = 'red';
            messageEl.textContent = `Can not switch tab due to Invalid JSON: ${e.message}`;
            return false;
        }
        if (currentTabIndex === 0) {
            initialTotalConfig = parsed;
        } else {
            initialTotalConfig = { ...initialTotalConfig, globalSettings: parsed };
        }
        editorCursorScroll[currentTabIndex] = editor.renderer.getScrollTop();
        editorCursorPosition[currentTabIndex] = editor.getSelection().getCursor();
    } else if (currentTabIndex === 1) {
        // Global settings UI form - collect data
        initialTotalConfig.globalSettings = globalSettingsForm.collect();
    } else if (currentTabIndex === 3) {
        // Hack functions UI list - validate & minify
        const payload = hackFunctionsForm.collectPayload();
        const result = await window.electronAPI.minifyFunction(payload);
        if (result.success) {
            initialTotalConfig.reusableHackFunctions = result.content;
        } else {
            messageEl.style.color = 'red';
            messageEl.textContent = `Failed to minify reusableHackFunctions: ${result.error}`;
            if (Number.isInteger(result.failedIndex)) {
                hackFunctionsForm.focusItem(result.failedIndex);
            }
            return false;
        }
    }
    return true;
};

// Populate new tab from memory
const populateTab = async (tabIndex) => {
    // Format hack functions BEFORE switching container visibility so a parse error keeps the current tab intact.
    let hackResult = null;
    if (tabIndex === 3) {
        hackResult = await window.electronAPI.formatFunction(initialTotalConfig.reusableHackFunctions || { functions: [] });
        if (!hackResult.success) {
            messageEl.style.color = 'red';
            messageEl.textContent = `Failed to convert reusableHackFunctions: ${hackResult.error}`;
            return false;
        }
    }

    if (currentTabIndex === 3 && tabIndex !== 3) {
        hackFunctionsForm.destroyEditors();
    }

    const isJsonTab = tabIndex === 0 || tabIndex === 2;
    editorEl.style.display = isJsonTab ? '' : 'none';
    formContainerEl.style.display = tabIndex === 1 ? 'block' : 'none';
    hackFunctionsContainerEl.style.display = tabIndex === 3 ? 'block' : 'none';

    if (tabIndex === 0) {
        editor.setValue(JSON.stringify(initialTotalConfig, null, 2), -1);
        editor.getSession().setMode('ace/mode/json');
    } else if (tabIndex === 1) {
        globalSettingsForm.populate(initialTotalConfig.globalSettings || {});
        return true;
    } else if (tabIndex === 2) {
        editor.setValue(JSON.stringify(initialTotalConfig.globalSettings || {}, null, 2), -1);
        editor.getSession().setMode('ace/mode/json');
    } else if (tabIndex === 3) {
        hackFunctionsForm.populate(hackResult.items, hackResult.samples);
        return true;
    }

    editor.getSession().setUndoManager(new ace.UndoManager());
    editor.moveCursorToPosition(editorCursorPosition[tabIndex]);
    editor.renderer.scrollToY(editorCursorScroll[tabIndex]);
    editor.focus();
    return true;
};

const tabSwitchData = async (newTabIndex) => {
    if (currentTabIndex === newTabIndex) return { success: false };
    messageEl.textContent = '';

    // Save current tab
    const saved = await saveCurrentTab();
    if (!saved) return { success: false };

    // Populate new tab
    const populated = await populateTab(newTabIndex);
    if (!populated) return { success: false };

    currentTabIndex = newTabIndex;
    return { success: true };
};

const tabSwitchDisplay = (newTabIndex) => {
    for (let i = 0; i < TAB_COUNT; i++) {
        tabButtonEl[i].classList[i === newTabIndex ? 'add' : 'remove']('selected');
    }
    showSyncInfo();
};

window.electronAPI.loadConfigForEditing(async ({ currentConfig, defaultConfig, ruleCopied }) => {
    initialTotalConfig = currentConfig;
    factoryDefaultConfig = defaultConfig;
    if (isConfigVersionOutdated(currentConfig, defaultConfig)) {
        messageEl.style.color = 'red';
        messageEl.textContent = CONFIG_OUTDATED_MESSAGE;
    }
    editor = ace.edit(editorEl, {
        wrap: true,
        theme: 'ace/theme/xcode',
        mode: 'ace/mode/json',
        newLineMode: 'unix'
    });
    editor.setValue(JSON.stringify(initialTotalConfig, null, 2), -1);
    editor.getSession().setUndoManager(new ace.UndoManager());
    editor.focus();

    // Initialize UI forms
    globalSettingsForm = new GlobalSettingsForm(formContainerEl, ruleCopied);
    hackFunctionsForm = new HackFunctionsForm(hackFunctionsContainerEl, ace);
});

// Tab click handlers
for (let i = 0; i < TAB_COUNT; i++) {
    tabButtonEl[i].addEventListener('click', async () => {
        const { success } = await tabSwitchData(i);
        if (success) tabSwitchDisplay(i);
    });
}

document.getElementById('btnSaveAndClose').addEventListener('click', async () => {
    if (currentTabIndex !== 0) {
        const { success } = await tabSwitchData(0);
        if (!success) return;
        tabSwitchDisplay(0);
    }
    const newConfigJson = editor.getValue();
    try {
        const result = await window.electronAPI.saveEditedConfig(newConfigJson);
        if (result.success) {
            window.close();
        } else {
            messageEl.style.color = 'red';
            messageEl.textContent = `Error: ${result.error || 'Failed to save configuration.'}`;
        }
    } catch (e) {
        messageEl.style.color = 'red';
        messageEl.textContent = `Invalid JSON: ${e.message}`;
    }
});

document.getElementById('btnReset').addEventListener('click', async () => {
    const response = await window.electronAPI.openResetOptions();
    if (response < 0 || response === 3) return;

    messageEl.textContent = '';
    try {
        // Backup (action 2) needs current tab synced & valid; factory reset (0) / restore (1) replace all edits anyway.
        if (response === 2 && currentTabIndex !== 0) {
            const { success } = await tabSwitchData(0);
            if (!success) return;
            tabSwitchDisplay(0);
        }
        const result = await window.electronAPI.executeResetOption(response, response === 2 ? editor.getValue() : '');
        if (!result) return;
        if (result.success) {
            if (result.defaultConfig) {
                initialTotalConfig = result.defaultConfig;
                if (currentTabIndex !== 0) {
                    hackFunctionsForm.destroyEditors();
                    await populateTab(0);
                    currentTabIndex = 0;
                    for (let i = 0; i < TAB_COUNT; i++) {
                        tabButtonEl[i].classList[i === 0 ? 'add' : 'remove']('selected');
                    }
                } else {
                    editor.setValue(JSON.stringify(result.defaultConfig, null, 2), -1);
                }
            }
            if (
                result.defaultConfig &&
                factoryDefaultConfig &&
                isConfigVersionOutdated(result.defaultConfig, factoryDefaultConfig)
            ) {
                messageEl.style.color = 'red';
                messageEl.textContent = CONFIG_OUTDATED_MESSAGE;
            } else {
                messageEl.style.color = 'green';
                messageEl.textContent = result.message || '';
            }
        } else {
            messageEl.style.color = 'red';
            messageEl.textContent = `Error: ${result.error || 'Failed to reset configuration.'}`;
        }
    } catch (e) {
        messageEl.style.color = 'red';
        messageEl.textContent = `Error during reset: ${e.message}`;
    }
});

document.getElementById('btnAbort').addEventListener('click', () => {
    window.close();
});

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        // Respect inner widgets (e.g. Ace searchbox) that already handled Escape via
        // `preventDefault()` without calling `stopPropagation()`, so we don't also close the window.
        if (event.defaultPrevented) return;
        // Normally Ace's Autocomplete intercepts Escape on its hidden `<textarea>`, but if focus
        // moved outside that textarea (for example, after clicking `#doc-tooltip`, which has
        // `tabIndex = -1`), keydown bubbles straight to `document`. Dismiss the open popup here
        // instead of accidentally closing the entire Edit Configuration window and losing edits.
        if (hackFunctionsForm?.dismissActiveAutocomplete()) {
            event.preventDefault();
            return;
        }
        window.electronAPI.closeWindow(EDITOR_WINDOW_NAME);
    }
});
