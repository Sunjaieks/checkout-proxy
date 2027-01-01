// Console Renderer - Request logging console using JsonTableComponent
import { JsonTableComponent } from './components/json-table.js';
import { FindBarComponent } from './components/find-bar.js';
import { CONSOLE_ROW_SIZE, CONSOLE_WINDOW_NAME, STORE_DEFAULTS } from '../../constant/constant';

const container = document.getElementById('json-table-container');
const closeBtn = document.getElementById('close-btn');
const clearBtn = document.getElementById('clear-btn');

let jsonTable = null;
let findBar = null;

async function init() {
    let logsReady = false;
    const pendingLiveLogs = [];

    const handleLiveLog = (logEntry) => {
        if (!jsonTable || !logEntry) return;
        const entryId = logEntry.__ID__;
        if (!entryId) return;

        if (jsonTable.hasEntry(entryId)) {
            jsonTable.updateDataById(entryId, logEntry);
            return;
        }
        if (!logEntry.timestamp) return;
        jsonTable.appendData(logEntry);
    };

    // Register the live log listener synchronously BEFORE any `await` so real-time entries or
    // status updates arriving while settings/history load are queued in `pendingLiveLogs` instead
    // of being dropped.
    window.electronAPI?.onConsoleRequestLog?.((logEntry) => {
        if (!logsReady) {
            pendingLiveLogs.push(logEntry);
            return;
        }
        handleLiveLog(logEntry);
    });

    // Pull saved settings and buffered history logs via `invoke` instead of relying on a one-shot
    // main-process `did-finish-load` push. Because Electron does not wait for async `init()` before
    // firing `did-finish-load` and does not buffer unsubscribed IPC pushes, an earlier `await
    // getConsoleSettings()` could lose the race against `did-finish-load` — dropping all history
    // logs and leaving Auto-scroll permanently disabled (`pointer-events: none`).
    let initialSettings = {};
    let initialLogs = [];
    const [settingsRes, logsRes] = await Promise.allSettled([
        window.electronAPI?.getConsoleSettings?.(),
        window.electronAPI?.getConsoleAllLogs?.()
    ]);
    if (settingsRes.status === 'fulfilled') {
        initialSettings = settingsRes.value || {};
    } else {
        console.error('Failed to load console settings:', settingsRes.reason);
    }
    if (logsRes.status === 'fulfilled') {
        initialLogs = Array.isArray(logsRes.value) ? logsRes.value : [];
    } else {
        console.error('Failed to load console logs:', logsRes.reason);
    }

    // Default column order and widths
    const defaultColumnOrder = STORE_DEFAULTS.requestConsole.columnOrder;
    const defaultColumnWidths = STORE_DEFAULTS.requestConsole.columnWidths;
    const defaultVisibleColumns = STORE_DEFAULTS.requestConsole.visibleColumns;
    // Default wrap columns: all except headers
    const defaultWrapColumns = STORE_DEFAULTS.requestConsole.wrapColumns;

    // Initialize the JSON table component
    jsonTable = new JsonTableComponent(container, {
        initialSettings: {
            visibleColumns: initialSettings.visibleColumns || defaultVisibleColumns,
            columnWidths: initialSettings.columnWidths || defaultColumnWidths,
            columnOrder: initialSettings.columnOrder || defaultColumnOrder,
            wrapColumns: initialSettings.wrapColumns || defaultWrapColumns,
            wrapAll: initialSettings.wrapAll || false,
            autoScroll: initialSettings.autoScroll !== false,
            lastFilter: initialSettings.lastFilter || '',
            filterHistory: initialSettings.filterHistory || []
        },
        maxRows: CONSOLE_ROW_SIZE,
        fixedFirstColumn: 'timestamp',
        onSettingsChange: (settings) => {
            // Save settings when they change
            try {
                window.electronAPI?.saveConsoleSettings?.(settings);
            } catch (e) {
                console.error('Failed to save console settings:', e);
            }
        },
        onTableChange: () => {
            findBar?.invalidate?.();
        }
    });

    jsonTable.disableAutoScroll();
    // Replay buffered history first, then drain queued live updates; `finally` guarantees
    // `enableAutoScroll()` always restores the toggle even if history rendering throws.
    try {
        if (initialLogs.length) {
            jsonTable.prependData(new Map(initialLogs));
        }
        logsReady = true;
        while (pendingLiveLogs.length > 0) {
            handleLiveLog(pendingLiveLogs.shift());
        }
    } finally {
        logsReady = true;
        jsonTable.enableAutoScroll();
    }

    findBar = new FindBarComponent({
        searchRoot: container,
        matchSelector: '.json-table td',
        placeholder: 'Find in page...',
        accentColor: '#e67e22'
    });
}

// Close button handler
closeBtn.addEventListener('click', () => {
    window.electronAPI?.closeWindow?.(CONSOLE_WINDOW_NAME);
});

// Clear button handler
clearBtn.addEventListener('click', () => {
    if (jsonTable) {
        jsonTable.clearData();
    }
    // Also clear the log buffer in main process
    window.electronAPI?.clearConsoleLogs?.();
});

// Console info modal handlers
const consoleInfoBtn = document.getElementById('console-info-btn');
const consoleInfoModal = document.getElementById('console-info-modal');
const consoleInfoClose = document.getElementById('console-info-close');

consoleInfoBtn.addEventListener('click', () => {
    consoleInfoModal.classList.add('visible');
});

consoleInfoClose.addEventListener('click', () => {
    consoleInfoModal.classList.remove('visible');
});

consoleInfoModal.addEventListener('click', (e) => {
    if (e.target === consoleInfoModal) {
        consoleInfoModal.classList.remove('visible');
    }
});

// Keyboard shortcuts
document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && (event.key === 'r' || event.key === 'R')) {
        event.preventDefault();
        event.stopPropagation();
        return;
    }
    if ((event.metaKey || event.ctrlKey) && (event.key === 'd' || event.key === 'D')) {
        event.preventDefault();
        clearBtn?.click();
        return;
    }
    if (jsonTable?.isEntryModalOpen()) return;
    if (jsonTable.escapeCallback(event)) return;
    if (event.key === 'Escape') {
        // Close info modal first if visible
        if (consoleInfoModal.classList.contains('visible')) {
            consoleInfoModal.classList.remove('visible');
            return;
        }
        if (findBar && findBar.isVisible()) {
            findBar.close();
        } else {
            window.electronAPI?.closeWindow?.(CONSOLE_WINDOW_NAME);
        }
    }
    // Ctrl+F / Cmd+F to open find bar
    if ((event.ctrlKey || event.metaKey) && event.key === 'f') {
        event.preventDefault();
        findBar?.open();
    }
});

// Initialize
init();
