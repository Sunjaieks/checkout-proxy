import { toColorString, escapeHtml, extractHackFunctionNameFromSource } from '../../../util/sharedUtil';
import { MCP_DEFAULT_PORT, AI_GUI_DEFAULT_PORT, AI_GUI_DEFAULT_COMMAND, AI_DESKTOP_HELP_HTML } from '../../../constant/constant';
import { createHackFunctionCompleter } from './hack-function-completer.js';

class ConfigForm {
    static MERGE_BEHAVIOR = `                
                <p><b>Merge behavior</b> 🧩</p>
                <ul>
                    <li>
                        If a rule key(domain:port) exists only in global profile(s) → it is copied into the profile. When multiple global profiles define the same key, the first one supplies non-hack fields and their hacks run in list order.
                    </li>
                    <li>
                        If the same key(domain:port) exists in both → 
                          <ul>Only <code>hackRequest</code>/<code>hackResponse</code> are merged in order: global profile(s) first, then the individual profile.</ul>
                          <ul>Other fields(<code>target</code>, <code>customizedProxy</code>, <code>keepHostHeader</code>, <code>bypassCors</code>) in the rule of global profile(s) are <b>IGNORED</b>.</ul>
                    </li>
                </ul>`;
    static HELP_CONTENT = {
        hackFunctions: {
            title: 'Reusable Hack Functions',
            body: `
                <p>🧪 Define reusable JavaScript functions called from fixed rules' <code>hackRequest</code> / <code>hackResponse</code> arrays as <code>functionName(initArgs)</code>.</p>
                <p><b>Syntax</b> ✍️</p>
                <ul>
                    <li>Each item <b>must</b> define <b>one</b> nested arrow function expression whose return value is also an arrow function:
                        <pre class="config-form-help-pre"><code>/** Optional JSDoc description */
const myHack = () => (requestOptions) => {
  return requestOptions;
};</code></pre>
                    </li>
                    <li>Top-level <code>function</code> keyword definitions, single-level arrow functions (e.g. <code>const f = (req) => req</code>), and <code>async</code> arrow functions (outer or inner) are rejected on tab switch or save.</li>
                    <li>Function names cannot start with <code>__</code> and must be unique.</li>
                </ul>
                <p><b>Controls</b> ⚙️</p>
                <ul>
                    <li><code>useBody</code> 📦 Enable <b>only</b> when the function reads or modifies <code>requestOptions.body</code> / <code>originalResponse.body</code>. When enabled, the proxy buffers and decodes text bodies before running the hack chain; leave unchecked for header/cookie/routing hacks so bodies stream untouched.</li>
                    <li><b>Maximize</b> ⤢ Double-click or click the maximize button the function title area to expand or collapse editor.</li>
                    <li><b>Autocomplete</b> ✨ Type anything for field suggestions and type tooltips; press <code>Ctrl+Space</code> to trigger manually.</li>
                </ul>
                <p>💡 A leading JSDoc comment is optional, but it's useful for AI agent (via MCP).</p>
            `
        },
        ai: {
            title: 'AI',
            body: `
                <p>🤖 AI integrations for this app: a built-in <b>MCP server</b> (control the proxy from AI clients) and the <b>AI Desktop</b> launcher (a local AI workspace).</p>
                ${AI_DESKTOP_HELP_HTML}
                <p><b style="font-size: 1.2em">MCP Server</b> 🛰️ A local <b>Model Context Protocol</b> server that lets AI agents drive this app.</p>
                <ul>
                    <li><code>mcpEnabled</code> Turn the MCP server on/off. Changes apply after you save.</li>
                    <li><code>mcpPort</code> 🔌 The loopback port the MCP server listens on (1-65535, default <code>${MCP_DEFAULT_PORT}</code>).</li>
                </ul>
                <p>An AI client can start/stop profiles (optionally with <code>toBeDecided</code> values), switch to Direct Connect, list profiles, inspect the effective profile or full configuration, and (with your approval) manage profiles, shared <code>globalSettings</code>, and reusable hack functions.</p>
                <p><b>Add this to your AI tool's MCP settings</b> 🔌</p>
                <pre class="config-form-help-pre"><code>"mcpServers": {
    "checkout-proxy-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:${MCP_DEFAULT_PORT}/mcp"
    }
 }</code></pre>
                <p>If you changed <code>mcpPort</code>, update <code>${MCP_DEFAULT_PORT}</code> in the URL accordingly.</p>
                <p>🔒 The MCP server always binds to <code>127.0.0.1</code> (loopback) only, so the host is not configurable. Any local process that can reach the port can control the proxy.</p>
            `
        },
        others: {
            title: 'Others',
            body: `
                <p>⚙️ Global switches (apply to every profile).</p>
                <ul>
                    <li>
                        <code>addAgentHeader</code> 🏷️ Add response header <code>checkout-proxy-use-agent</code>.
                        <br/>
                        It indicates which upstream proxy was used for this request: <code>proxyUrl</code> / <code>customizedProxy</code> / <code>none</code>.
                    </li>
                    <li><code>recording</code> 🧾 Log requests/responses in the <b>Console</b> window. Requests without matching any rule are not recorded</li>
                </ul>
            `
        },
        substitute: {
            title: 'Global Substitute Variables',
            body: `
                <p>🧷 Define global placeholders and use them as <code>{{key}}</code>.</p>
                <p><b>Priority</b> (high → low):</p>
                <ul>
                    <li><code>toBeDecided</code></li>
                    <li>Profile <code>substitute</code></li>
                    <li>Global <code>substitute</code></li>
                </ul>

                <p><b>Where placeholders work</b> ✅</p>
                <ul>
                    <li>Profile name</li>
                    <li><code>proxy.proxyUrl</code> &amp; <code>proxy.globalProfile</code></li>
                    <li><code>hostUsingProxy</code> / <code>hostBypassProxy</code></li>
                    <li>Fixed-rule keys (host[:port])</li>
                    <li>Fixed-rule values: <code>target</code>, <code>customizedProxy</code>, hacks, etc.</li>
                </ul>

                <p><b>Notes</b> 📌</p>
                <ul>
                    <li>
                        Value of <code>substitute</code> can refer the key of <code>toBeDecided</code> by placeholder.
                    </li>
                    <li>
                        For <code>bypassCors</code> / <code>keepHostHeader</code>: after replacement, <code>""</code> (empty string) means <b>OFF</b>, any other string means <b>ON</b>.
                    </li>
                </ul>
                <p>💡 Example: <code>globalStgProxyHost</code>=<code>example-proxy.com</code> → <code>http://{{globalStgProxyHost}}:5702</code></p>
            `
        },
        profileSet: {
            title: 'Profile Sets (Global Profiles)',
            body: `
                <p>🌍 A <b>Profile Set</b> is a reusable pack of fixed rules.</p>
                <p>Use it in a profile via <code>proxy.globalProfile</code> (by name).</p>
                <ul>
                    <li>Contains: <code>httpsFixedRule</code> and <code>httpFixedRule</code></li>
                    <li>All rule keys are normalized to <code>host:port</code> when you start a profile</li>
                </ul>
                ${ConfigForm.MERGE_BEHAVIOR}
            `
        },
        fixedRules: {
            title: 'Fixed Rules (HTTP / HTTPS)',
            body: `
                <p>🎯 Fixed rules match a <code>host:port</code> and define what to do.</p>

                <p><b>Key format</b> 🔑</p>
                <ul>
                    <li>
                        Each rule matches a <b>single port</b>. Port is optional while editing: <code>example.com</code> → auto becomes <code>example.com:80</code> (HTTP) or <code>example.com:443</code> (HTTPS) when starting.
                    </li>
                    <li>
                        Wildcard <code>*</code> is allowed only at the beginning and/or end of the <b>domain</b> part, e.g.
                        <code>*.example.com:443</code>, <code>api.*:443</code>, <code>api.*:{{port}}</code>.
                        Wildcards are <b>not</b> allowed in the port (<code>example.com:*</code> is rejected); port must be omitted, <code>1-65535</code>, or a <code>{{placeholder}}</code>.
                    </li>
                </ul>

                <p><b>Matching priority</b> ⭐️</p>
                <ul>
                    <li>Exact rule &gt; wildcard rule. And if multiple wildcard rules match, the chosen one is not guaranteed — prefer exact rules.</li>
                </ul>

                <p><b>Rule fields</b> 🧱</p>
                <ul>
                    <li>
                        <code>target</code> 🔁 Forward to another destination (supports <code>http</code> and <code>https</code>).
                    </li>
                    <li>
                        <code>customizedProxy</code> 🚇 Secondary upstream proxy for this rule.
                        <br/>
                        Supports <code>http://</code>, <code>https://</code>, and SOCKS (<code>socks</code>/<code>socks4</code>/<code>socks4a</code>/<code>socks5</code>/<code>socks5h</code>; auth allowed, e.g. <code>https://user:pass@proxy:port</code>).
                    </li>
                    <li><code>keepHostHeader</code> 🧷 Keep the original <code>Host</code> header (default: off).</li>
                    <li>
                        <code>bypassCors</code> 🧪 Inject permissive CORS headers for bypassing CORS restriction of browser.
                        <br/>
                        For <code>OPTIONS</code> preflight, the proxy will reply locally.
                    </li>
                    <li><code>hackRequest</code> ✍️ Run before sending to upstream/target (one per line).</li>
                    <li><code>hackResponse</code> 🧩 Run after receiving the response (one per line).</li>
                </ul>

                <p>🪄 Tip: an empty rule <code>{}</code> means <b>pass-through</b> (no target change, no upstream proxy). It also prevents using <code>proxyUrl</code> for that host.</p>
            `
        },
        profileBasic: {
            title: 'Basic Profile Info',
            body: `
                <p>🪪 Basic identity + startup choices.</p>
                <ul>
                    <li>
                        <code>name</code> Profile name (supports <code>{{var}}</code>).
                    </li>
                    <li>
                        <code>decorator</code> 🏷️ Optional free-form label shown right after the name on the main window.(e.g. <code>🔥</code>, <code>⭐️</code>).
                    </li>
                    <li>
                        <code>toBeDecided</code> Ask the user to choose values when starting.
                        <br/>
                        Format: <code>varName=val1,val2,val3</code>
                    </li>
                </ul>
                <p>⚠️ Limit: at most <b>2</b> items in <code>toBeDecided</code>.</p>
                <p>💡 Example: <code>proxyPort=9504,9506</code> → use <code>{{proxyPort}}</code> anywhere.</p>
            `
        },
        profileSubstitute: {
            title: 'Profile Substitute Variables',
            body: `
                <p>🧩 Variables only for this profile (override global ones with the same key).</p>
                <ul>
                    <li>Use <code>{{key}}</code> anywhere placeholders are supported.</li>
                    <li>
                        Values inside profile's <code>substitute</code> can refer the key of <code>toBeDecided</code>.
                    </li>
                    <li>
                        Priority: <code>toBeDecided</code> &gt; profile <code>substitute</code> &gt; global <code>substitute</code>
                    </li>
                </ul>
                <p>🪄 Tip: use the dropdown blow to copy global substitute variables.</p>
                <p>🪄 Tip: use "⧉" to copy local substitute variables.</p>
            `
        },
        globalProfiles: {
            title: 'Global Profiles',
            body: `
                <p>🌍 Add <b>Profile Set</b> names here (defined in <b>Global Settings → Profile Sets</b>).</p>
                <ul>
                    <li>Those sets are merged into this profile when you start it.</li>
                </ul>
                ${ConfigForm.MERGE_BEHAVIOR}
            `
        },
        proxySettings: {
            title: 'Proxy Settings',
            body: `
                <p>🚦 Configure the default upstream proxy, and which hosts should use it.</p>

                <ul>
                    <li>
                        <code>proxyUrl</code> 🌐 Upstream proxy URL.
                        <br/>
                        Supports <code>http://</code>, <code>https://</code>, and SOCKS (<code>socks</code>/<code>socks4</code>/<code>socks4a</code>/<code>socks5</code>/<code>socks5h</code>; auth allowed, e.g. <code>https://user:pass@proxy:port</code>).
                    </li>
                    <li><code>hostUsingProxy</code> ✅ Hosts that should use <code>proxyUrl</code> (one per line).</li>
                    <li><code>hostBypassProxy</code> ⛔️ Hosts that should bypass proxy (one per line).</li>
                </ul>

                <p><b>Patterns &amp; behaviour</b> ✨</p>
                <ul>
                    <li>Wildcard <code>*</code> at the beginning or end of the hostname, e.g. <code>*.example.com</code>.</li>
                    <li>Matches <b>hostname only across all ports</b> (HTTP/HTTPS/WS/WSS) — do <b>not</b> include <code>:port</code> (e.g. <code>example.com:8080</code> will never match). Bracketed IPv6 like <code>[::1]</code> is normalized to <code>::1</code>.</li>
                    <li>Local hosts (<code>localhost</code>, <code>127.0.0.1</code>, <code>::1</code>) are <b>not</b> automatically excluded — if matched by <code>hostUsingProxy</code> (e.g. <code>*</code>), they are sent to <code>proxyUrl</code> unless listed in <code>hostBypassProxy</code> (browsers/OS proxy settings may still bypass loopback before reaching this app).</li>
                </ul>

                <p><b>Overall priority</b> ⭐️</p>
                <ul>
                    <li>Fixed rule (exact &gt; wildcard) &gt; <code>hostBypassProxy</code> &gt; <code>hostUsingProxy</code></li>
                    <li>If a fixed rule matches, <code>proxyUrl</code> is not used. Use <code>customizedProxy</code> inside the rule if you still want an upstream proxy.</li>
                </ul>
            `
        }
    };

    static helpModal = null;
    static copiedToast = null;
    static ruleCopied = false;
    constructor(container, ruleCopied) {
        this.container = container;
        this.iconColor = '';
        this.profileColor = '';
        if (ruleCopied !== undefined) {
            ConfigForm.ruleCopied = !!ruleCopied;
        }
        if (!ConfigForm.copiedToast) {
            ConfigForm.copiedToast = document.createElement('div');
            ConfigForm.copiedToast.className = 'config-form-copied-toast';
            document.body.appendChild(ConfigForm.copiedToast);
        }
    }

    getHelpModal() {
        if (ConfigForm.helpModal) return ConfigForm.helpModal;
        ConfigForm.helpModal = document.createElement('div');
        ConfigForm.helpModal.className = 'config-form-help-modal';
        ConfigForm.helpModal.innerHTML = `
            <div class="config-form-help-content">
                <div class="config-form-help-header">
                    <span class="config-form-help-title"></span>
                    <button class="config-form-help-close">✕</button>
                </div>
                <div class="config-form-help-body"></div>
            </div>
        `;
        document.body.appendChild(ConfigForm.helpModal);
        ConfigForm.helpModal.querySelector('.config-form-help-close').addEventListener('click', () => {
            ConfigForm.helpModal.classList.remove('visible');
        });
        ConfigForm.helpModal.addEventListener('click', (e) => {
            // Open help external links (e.g. the Node.js download link) in the system browser
            // instead of navigating this window.
            const extLink = e.target.closest('.ai-help-ext-link');
            if (extLink) {
                e.preventDefault();
                window.electronAPI.openExternalLink(extLink.getAttribute('href'));
                return;
            }
            if (e.target === ConfigForm.helpModal) ConfigForm.helpModal.classList.remove('visible');
        });
        document.addEventListener(
            'keydown',
            (e) => {
                if (e.key === 'Escape' && ConfigForm.helpModal.classList.contains('visible')) {
                    e.stopPropagation();
                    ConfigForm.helpModal.classList.remove('visible');
                }
            },
            true
        );
        return ConfigForm.helpModal;
    }

    showHelp(helpKey) {
        const modal = this.getHelpModal();
        if (!modal) return;
        const content = ConfigForm.HELP_CONTENT[helpKey];
        if (!content) return;
        modal.querySelector('.config-form-help-title').textContent = content.title;
        modal.querySelector('.config-form-help-body').innerHTML = content.body;

        // Ensure the initial (hidden) styles are applied before toggling visible,
        // otherwise the first open may skip the transition due to style batching.
        requestAnimationFrame(() => modal.classList.add('visible'));
    }

    showCopiedToast(text) {
        ConfigForm.copiedToast.textContent = text;
        ConfigForm.copiedToast.classList.add('visible');
        setTimeout(() => ConfigForm.copiedToast.classList.remove('visible'), 1800);
    }

    renderSectionHeader(title, helpKey) {
        return `<div class="config-form-section-header">
            <span class="config-form-section-title">${escapeHtml(title)}</span>
            ${helpKey ? `<button class="config-form-help-btn" data-help="${helpKey}" title="Help">?</button>` : ''}
        </div>`;
    }

    // Render one half of a paired row. `spec.kind` selects one of three widgets:
    //   'input'  → label above a full-width text input (spec: label, dataPath, value, placeholder)
    //   'number' → label at left, small numeric input at right (spec: label, dataPath, value, placeholder)
    //   'toggle' → label at left, an on/off switch at right (spec: label, dataPath, checked)
    // A missing spec renders an empty half. Halves are equal width, so every left-half label
    // lines up across rows and every right-half label lines up across rows.
    renderPairHalf(spec) {
        if (!spec) return `<div class="config-form-pair-half"></div>`;
        const label = `<span class="config-form-label">${escapeHtml(spec.label)}</span>`;
        if (spec.kind === 'toggle') {
            return `<div class="config-form-pair-half config-form-pair-inline">
                ${label}
                <label class="config-form-switch">
                    <input type="checkbox" data-path="${spec.dataPath}" ${spec.checked ? 'checked' : ''}>
                    <span class="config-form-slider"></span>
                </label>
            </div>`;
        }
        if (spec.kind === 'number') {
            return `<div class="config-form-pair-half config-form-pair-inline">
                ${label}
                <input type="number" inputmode="numeric" min="1" max="65535" step="1"
                       class="config-form-input config-form-input-sm" data-path="${spec.dataPath}"
                       value="${escapeHtml(String(spec.value ?? ''))}" placeholder="${escapeHtml(String(spec.placeholder ?? ''))}">
            </div>`;
        }
        // 'input' (default): label above a full-width text input
        return `<div class="config-form-pair-half">
            ${label}
            <input type="text" class="config-form-input" data-path="${spec.dataPath}"
                   value="${escapeHtml(String(spec.value ?? ''))}" placeholder="${escapeHtml(String(spec.placeholder ?? ''))}">
        </div>`;
    }

    // Compose a row from a left and right half (either may be omitted to leave a blank column).
    renderPairRow(left, right) {
        return `<div class="config-form-pair-row">${this.renderPairHalf(left)}${this.renderPairHalf(right)}</div>`;
    }

    renderTextField(label, value, dataPath, placeholder, candidates) {
        const input = `<input type="text" class="config-form-input" data-path="${dataPath}"
                   value="${escapeHtml(value || '')}" placeholder="${escapeHtml(placeholder || '')}">`;
        const control = candidates
            ? `<div class="config-form-combo">
                ${input}
                <button type="button" class="config-form-combo-toggle" tabindex="-1" title="Show suggestions">▼</button>
                <div class="config-form-combo-list">
                    ${candidates.map((c) => `<div class="config-form-combo-option">${escapeHtml(c)}</div>`).join('')}
                </div>
            </div>`
            : input;
        return `<div class="config-form-field">
            <label class="config-form-label">${escapeHtml(label)}</label>
            ${control}
        </div>`;
    }

    renderTextarea(label, items, dataPath, placeholder) {
        const value = Array.isArray(items) ? items.join('\n') : items || '';
        return `<div class="config-form-field">
            <label class="config-form-label">${escapeHtml(label)}</label>
            <textarea class="config-form-textarea" data-path="${dataPath}"
                      placeholder="${escapeHtml(placeholder || '')}">${escapeHtml(value)}</textarea>
        </div>`;
    }

    renderKvRow(key, value) {
        return `<div class="config-form-kv-row">
            <input type="text" class="config-form-kv-key" value="${escapeHtml(key)}" placeholder="Key">
            <input type="text" class="config-form-kv-value" value="${escapeHtml(String(value ?? ''))}" placeholder="Value">
            <button class="config-form-copy-btn config-form-rule-copy" title="Copy">⧉</button>
            <button class="config-form-delete-btn config-form-kv-delete" title="Remove">✕</button>
        </div>`;
    }

    renderKvEditor(kvPairs, dataPath) {
        const rows = Object.entries(kvPairs || {})
            .map(([k, v]) => this.renderKvRow(k, v))
            .join('');
        return `<div class="config-form-kv-editor" data-path="${dataPath}">
            ${rows}
            <button class="config-form-add-btn config-form-kv-add">+ Add</button>
        </div>`;
    }

    renderTbdRow(key, value) {
        return `<div class="config-form-kv-row config-form-tbd-row">
            <input type="text" class="config-form-kv-key" value="${escapeHtml(key)}" placeholder="Variable name">
            <input type="text" class="config-form-kv-value" value="${escapeHtml(value)}" placeholder="val1,val2,val3">
            <button class="config-form-copy-btn config-form-rule-copy" title="Copy">⧉</button>
            <button class="config-form-delete-btn config-form-tbd-delete" title="Remove">✕</button>
        </div>`;
    }

    renderTbdEditor(toBeDecided) {
        const items = toBeDecided || [];
        const rows = items
            .map((item) => {
                const eqIdx = item.indexOf('=');
                const key = eqIdx >= 0 ? item.substring(0, eqIdx) : item;
                const value = eqIdx >= 0 ? item.substring(eqIdx + 1) : '';
                return this.renderTbdRow(key, value);
            })
            .join('');
        return `<div class="config-form-kv-editor config-form-tbd-editor" data-path="toBeDecided">
            ${rows}
            <button class="config-form-add-btn config-form-tbd-add" ${items.length >= 2 ? 'disabled' : ''}>+ Add (max 2)</button>
        </div>`;
    }

    renderGlobalProfileSelect(profileSetNames) {
        if (!profileSetNames || !profileSetNames.length) return '';
        const options = profileSetNames
            .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
            .join('');
        return `<select class="config-form-profile-select">
            <option value="">-- select to add --</option>
            ${options}
        </select>`;
    }

    renderTagsEditor(items, dataPath, placeholder, selector) {
        const tags = (items || [])
            .map(
                (item) =>
                    `<span class="config-form-tag">${escapeHtml(item)}<button class="config-form-delete-btn config-form-tag-delete">✕</button></span>`
            )
            .join('');
        return `<div class="config-form-tags-editor" data-path="${dataPath}">
            ${selector}
            ${tags}
            <input type="text" class="config-form-tag-input" placeholder="${escapeHtml(placeholder || 'Add...')}">
        </div>`;
    }

    renderRuleCard(host, rule) {
        const r = rule || {};
        return `<div class="config-form-rule-card">
            <div class="config-form-rule-header">
                <span class="config-form-rule-arrow">▶</span>
                <input type="text" class="config-form-rule-host" value="${escapeHtml(host)}" placeholder="host:port">
                <span style="flex:1"></span>
                <button class="config-form-clone-btn config-form-rule-clone" title="Clone">⧉</button>
                <button class="config-form-delete-btn config-form-rule-delete" title="Remove">✕</button>
            </div>
            <div class="config-form-rule-body">
                <div class="config-form-toggles-row">
                    <div class="config-form-toggle-item">
                        <span class="config-form-label">Keep Host Header:</span>
                        <label class="config-form-switch">
                            <input type="checkbox" data-prop="keepHostHeader" ${r.keepHostHeader ? 'checked' : ''}>
                            <span class="config-form-slider"></span>
                        </label>
                    </div>
                    <div class="config-form-toggle-item">
                        <span class="config-form-label">Bypass CORS:</span>
                        <label class="config-form-switch">
                            <input type="checkbox" data-prop="bypassCors" ${r.bypassCors ? 'checked' : ''}>
                            <span class="config-form-slider"></span>
                        </label>
                    </div>
                </div>
                <div class="config-form-field">
                    <label class="config-form-label">Customized Proxy:</label>
                    <input type="text" class="config-form-input" data-prop="customizedProxy"
                           value="${escapeHtml(r.customizedProxy || '')}" placeholder="http://proxy:port">
                </div>
                <div class="config-form-field">
                    <label class="config-form-label">Target:</label>
                    <input type="text" class="config-form-input" data-prop="target"
                           value="${escapeHtml(r.target || '')}" placeholder="http://target:port">
                </div>
                <div class="config-form-hack-row">
                    <div class="config-form-field">
                        <label class="config-form-label">Hack Request (one per line):</label>
                        <textarea class="config-form-mini-textarea" data-prop="hackRequest"
                                  placeholder="functionName(args)">${escapeHtml((r.hackRequest || []).join('\n'))}</textarea>
                    </div>
                    <div class="config-form-field">
                        <label class="config-form-label">Hack Response (one per line):</label>
                        <textarea class="config-form-mini-textarea" data-prop="hackResponse"
                                  placeholder="functionName(args)">${escapeHtml((r.hackResponse || []).join('\n'))}</textarea>
                    </div>
                </div>
            </div>
        </div>`;
    }

    renderRulesEditor(rules, dataPath, ruleCopied) {
        const cards = Object.entries(rules || {})
            .map(([host, rule]) => this.renderRuleCard(host, rule))
            .join('');
        return `<div class="config-form-rules-editor" ${dataPath ? `data-path="${dataPath}"` : ''}>
            ${cards}
            <div class="config-form-add-btn-group">
                <button class="config-form-add-btn config-form-rule-add">+ Add Rule</button>
                <button class="config-form-add-btn config-form-rule-add-from-copy" ${ruleCopied ? '' : 'disabled'} >+ Add from Copy</button>
            </div>
        </div>`;
    }

    renderProfileSetEntry(name, profileSet, ruleCopied) {
        const ps = profileSet || {};
        return `<div class="config-form-collapsible">
            <div class="config-form-collapsible-header">
                <span class="config-form-collapsible-arrow">▶</span>
                <input type="text" class="config-form-collapsible-name" value="${escapeHtml(name)}" placeholder="Profile set name">
                <span style="flex:1"></span>
                <button class="config-form-delete-btn config-form-collapsible-delete" title="Remove">✕</button>
            </div>
            <div class="config-form-collapsible-body">
                <div class="config-form-subsection">
                    <div class="config-form-subsection-header">HTTPS Fixed Rules:</div>
                    ${this.renderRulesEditor(ps.httpsFixedRule, '', ruleCopied)}
                </div>
                <div class="config-form-subsection">
                    <div class="config-form-subsection-header">HTTP Fixed Rules:</div>
                    ${this.renderRulesEditor(ps.httpFixedRule, '', ruleCopied)}
                </div>
            </div>
        </div>`;
    }

    renderProfileSetEditor(profileSet, ruleCopied) {
        const entries = Object.entries(profileSet || {})
            .map(([name, ps]) => this.renderProfileSetEntry(name, ps, ruleCopied))
            .join('');
        return `<div class="config-form-profile-sets">
            ${entries}
            <button class="config-form-add-btn config-form-profile-set-add">+ Add Profile Set</button>
        </div>`;
    }

    renderGlobalVarDropdown(globalSubstitute) {
        const entries = Object.entries(globalSubstitute || {});
        if (entries.length === 0) {
            return `<div class="config-form-copy-dropdown">
                <span style="font-size:0.82em;color:#888">No global variables available</span>
            </div>`;
        }
        const options = entries
            .map(
                ([key, value]) =>
                    `<option value="${escapeHtml(key)}">${escapeHtml(key)} = ${escapeHtml(String(value).substring(0, 40))}</option>`
            )
            .join('');
        return `<div class="config-form-copy-dropdown">
            <label>Global Substitude Variables (click to copy <code>{{varName}}</code>):</label>
            <select class="config-form-global-var-select">
                <option value="">-- select to copy --</option>
                ${options}
            </select>
        </div>`;
    }

    collectKvEditor(container) {
        if (!container) return {};
        const result = {};
        container.querySelectorAll('.config-form-kv-row').forEach((row) => {
            const key = row.querySelector('.config-form-kv-key').value.trim();
            const value = row.querySelector('.config-form-kv-value').value;
            if (key) result[key] = value;
        });
        return result;
    }

    collectTbdEditor(container) {
        if (!container) return [];
        const result = [];
        container.querySelectorAll('.config-form-tbd-row').forEach((row) => {
            const key = row.querySelector('.config-form-kv-key').value.trim();
            if (!key) return;
            const value = row.querySelector('.config-form-kv-value').value.trim();
            result.push(value ? `${key}=${value}` : key);
        });
        return result;
    }

    updateTbdAddButton(editor) {
        const addBtn = editor.querySelector('.config-form-tbd-add');
        if (addBtn) {
            addBtn.disabled = editor.querySelectorAll('.config-form-tbd-row').length >= 2;
        }
    }

    updateAddFromCopyButton() {
        const addBtn = document.querySelectorAll('.config-form-rule-add-from-copy');
        (addBtn ?? []).forEach((btn) => {
            btn.disabled = !ConfigForm.ruleCopied;
        });
    }

    collectTagsEditor(container) {
        if (!container) return [];
        const tags = [];
        container.querySelectorAll('.config-form-tag').forEach((tag) => {
            const text = tag.childNodes[0]?.textContent?.trim();
            if (text) tags.push(text);
        });
        return tags;
    }

    collectTextareaArray(container) {
        if (!container) return [];
        const text = container.value?.trim();
        if (!text) return [];
        return text
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
    }

    collectRuleCard(card) {
        const host = card.querySelector('.config-form-rule-host').value.trim();
        if (!host) return null;
        const body = card.querySelector('.config-form-rule-body');
        const rule = {};

        const customizedProxy = body.querySelector('[data-prop="customizedProxy"]')?.value?.trim();
        if (customizedProxy) rule.customizedProxy = customizedProxy;

        const target = body.querySelector('[data-prop="target"]')?.value?.trim();
        if (target) rule.target = target;

        const keepHostHeader = body.querySelector('[data-prop="keepHostHeader"]')?.checked;
        if (keepHostHeader) rule.keepHostHeader = true;

        const bypassCors = body.querySelector('[data-prop="bypassCors"]')?.checked;
        if (bypassCors) rule.bypassCors = true;

        const hackRequest = body.querySelector('[data-prop="hackRequest"]')?.value?.trim();
        if (hackRequest)
            rule.hackRequest = hackRequest
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);

        const hackResponse = body.querySelector('[data-prop="hackResponse"]')?.value?.trim();
        if (hackResponse)
            rule.hackResponse = hackResponse
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);

        return { host, rule };
    }

    collectRulesEditor(container) {
        if (!container) return {};
        const result = {};
        container.querySelectorAll('.config-form-rule-card').forEach((card) => {
            const entry = this.collectRuleCard(card);
            if (entry) result[entry.host] = entry.rule;
        });
        return result;
    }

    collectOthers(form) {
        const result = {};
        form.querySelectorAll('[data-path^="others."]').forEach((el) => {
            const key = el.dataset.path.replace('others.', '');
            result[key] = !!el.checked;
        });
        return result;
    }

    collectAi(form) {
        const mcpEnabledEl = form.querySelector('[data-path="ai.mcpEnabled"]');
        const mcpPortEl = form.querySelector('[data-path="ai.mcpPort"]');
        const guiCommandEl = form.querySelector('[data-path="ai.guiCommand"]');
        const guiPortEl = form.querySelector('[data-path="ai.guiPort"]');
        const mcpPortRaw = (mcpPortEl?.value || '').trim();
        // guiPort is the plain port AI Desktop serves on. Keep empty (unconfigured) when blank.
        const guiPortRaw = (guiPortEl?.value || '').trim();
        return {
            mcpEnabled: !!mcpEnabledEl?.checked,
            // Fall back to `MCP_DEFAULT_PORT` when blank — `parseInt('', 10)` would produce `NaN` and fail save validation.
            mcpPort: mcpPortRaw === '' ? MCP_DEFAULT_PORT : parseInt(mcpPortRaw, 10),
            guiCommand: (guiCommandEl?.value || '').trim(),
            guiPort: guiPortRaw === '' ? '' : parseInt(guiPortRaw, 10)
        };
    }

    collectProfileSetEditor(container) {
        if (!container) return {};
        const result = {};
        container.querySelectorAll(':scope > .config-form-collapsible').forEach((entry) => {
            const name = entry.querySelector('.config-form-collapsible-name').value.trim();
            if (!name) return;
            const subsections = entry.querySelectorAll('.config-form-subsection');
            const profileSet = {};
            if (subsections[0]) {
                const re = subsections[0].querySelector('.config-form-rules-editor');
                if (re) profileSet.httpsFixedRule = this.collectRulesEditor(re);
            }
            if (subsections[1]) {
                const re = subsections[1].querySelector('.config-form-rules-editor');
                if (re) profileSet.httpFixedRule = this.collectRulesEditor(re);
            }
            result[name] = profileSet;
        });
        return result;
    }

    copyAndShowToast(text, message) {
        (text ? navigator.clipboard.writeText(text) : Promise.resolve())
            .then(() => {
                this.showCopiedToast(message);
            })
            .catch(() => {});
    }

    bindEvents() {
        this.container.addEventListener('click', (e) => {
            const target = e.target;

            // Combo box (e.g. Decorator): clicking the input or the ▼ toggle opens its
            // suggestion list; clicking an option applies it. stopPropagation keeps this click
            // from reaching the document-level listener (below) that closes open lists.
            const combo = target.closest('.config-form-combo');
            if (combo) {
                e.stopPropagation();
                const list = combo.querySelector('.config-form-combo-list');
                const option = target.closest('.config-form-combo-option');
                if (option) {
                    const input = combo.querySelector('.config-form-input');
                    input.value = option.textContent;
                    input.focus();
                    list.classList.remove('visible');
                } else if (target.closest('.config-form-combo-toggle')) {
                    list.classList.toggle('visible');
                } else {
                    list.classList.add('visible');
                }
                this.container.querySelectorAll('.config-form-combo-list.visible').forEach((other) => {
                    if (other !== list) other.classList.remove('visible');
                });
                return;
            }

            // Help button
            const helpBtn = target.closest('.config-form-help-btn');
            if (helpBtn) {
                e.stopPropagation();
                this.showHelp(helpBtn.dataset.help);
                return;
            }

            // TBD delete
            if (target.closest('.config-form-tbd-delete')) {
                const editor = target.closest('.config-form-tbd-editor');
                target.closest('.config-form-tbd-row').remove();
                if (editor) this.updateTbdAddButton(editor);
                return;
            }

            // TBD copy
            if (target.closest('.config-form-rule-copy')) {
                const key = target.previousElementSibling?.previousElementSibling?.value;
                if (key) this.copyAndShowToast(`{{${key}}}`, `"{{${key}}}" copied`);
                return;
            }

            // TBD add
            const tbdAdd = target.closest('.config-form-tbd-add');
            if (tbdAdd && !tbdAdd.disabled) {
                const editor = tbdAdd.closest('.config-form-tbd-editor');
                tbdAdd.insertAdjacentHTML('beforebegin', this.renderTbdRow('', ''));
                tbdAdd.previousElementSibling.querySelector('.config-form-kv-key').focus();
                this.updateTbdAddButton(editor);
                return;
            }

            // KV delete
            if (target.closest('.config-form-kv-delete')) {
                target.closest('.config-form-kv-row').remove();
                return;
            }

            // KV add
            const kvAdd = target.closest('.config-form-kv-add');
            if (kvAdd) {
                kvAdd.insertAdjacentHTML('beforebegin', this.renderKvRow('', ''));
                kvAdd.previousElementSibling.querySelector('.config-form-kv-key').focus();
                return;
            }

            // Tag delete
            if (target.closest('.config-form-tag-delete')) {
                target.closest('.config-form-tag').remove();
                return;
            }

            // Rule delete
            if (target.closest('.config-form-rule-delete')) {
                target.closest('.config-form-rule-card').remove();
                return;
            }

            // Rule clone
            if (target.closest('.config-form-rule-clone')) {
                const card = target.closest('.config-form-rule-card');
                const entry = this.collectRuleCard(card);
                window.electronAPI.copyRule(entry);
                ConfigForm.ruleCopied = true;
                this.copyAndShowToast(null, `rule copied, click "Add from Copy" to apply.`);
                this.updateAddFromCopyButton();
                return;
            }

            // Rule header click to toggle expand (except input, delete, clone)
            const ruleHeader = target.closest('.config-form-rule-header');
            if (
                ruleHeader &&
                !target.closest('.config-form-rule-delete') &&
                !target.closest('.config-form-rule-clone') &&
                !target.closest('.config-form-rule-host')
            ) {
                ruleHeader.closest('.config-form-rule-card').classList.toggle('expanded');
                return;
            }

            // Rule add
            const ruleAdd = target.closest('.config-form-rule-add');
            if (ruleAdd) {
                ruleAdd.parentElement.insertAdjacentHTML('beforebegin', this.renderRuleCard('', {}));
                const newCard = ruleAdd.parentElement.previousElementSibling;
                newCard.classList.add('expanded');
                newCard.querySelector('.config-form-rule-host').focus();
                return;
            }

            const ruleAddFromCopy = target.closest('.config-form-rule-add-from-copy');
            if (ruleAddFromCopy) {
                window.electronAPI.pasteRule().then((entry) => {
                    if (!entry?.rule) return;
                    const newHost = (entry.rule.host ?? '') + '_new';
                    const newRule = entry ? entry.rule.rule : {};
                    ruleAddFromCopy.parentElement.insertAdjacentHTML('beforebegin', this.renderRuleCard(newHost, newRule));
                    const newCard = ruleAddFromCopy.parentElement.previousElementSibling;
                    const hostInput = newCard.querySelector('.config-form-rule-host');
                    hostInput.setSelectionRange(hostInput.value.length, hostInput.value.length);
                    hostInput.focus();
                });
                return;
            }

            // Collapsible toggle
            const collapsibleHeader = target.closest('.config-form-collapsible-header');
            if (
                collapsibleHeader &&
                !target.closest('.config-form-collapsible-delete') &&
                !target.closest('.config-form-collapsible-name')
            ) {
                const collapsible = collapsibleHeader.closest('.config-form-collapsible');
                if (collapsible.classList.contains('expanded')) {
                    Array.from(collapsibleHeader.nextElementSibling?.querySelectorAll('.config-form-rule-card') || []).forEach(
                        (card) => card.classList.remove('expanded')
                    );
                }
                collapsible.classList.toggle('expanded');
                return;
            }

            // Collapsible delete
            if (target.closest('.config-form-collapsible-delete')) {
                target.closest('.config-form-collapsible').remove();
                return;
            }

            // Profile set add
            const psAdd = target.closest('.config-form-profile-set-add');
            if (psAdd) {
                psAdd.insertAdjacentHTML('beforebegin', this.renderProfileSetEntry('', {}, ConfigForm.ruleCopied));
                const newEntry = psAdd.previousElementSibling;
                newEntry.classList.add('expanded');
                newEntry.querySelector('.config-form-collapsible-name').focus();
                return;
            }
        });

        // Close any open combo box suggestion list when clicking elsewhere on the page.
        document.addEventListener('click', () => {
            this.container.querySelectorAll('.config-form-combo-list.visible').forEach((list) => {
                list.classList.remove('visible');
            });
        });

        // Tag input: add on Enter
        this.container.addEventListener('keydown', (e) => {
            if (e.target.classList.contains('config-form-tag-input') && e.key === 'Enter') {
                e.preventDefault();
                const input = e.target;
                const value = input.value.trim();
                if (value) {
                    const tag = document.createElement('span');
                    tag.className = 'config-form-tag';
                    tag.innerHTML = `${escapeHtml(value)}<button class="config-form-delete-btn config-form-tag-delete">✕</button>`;
                    input.parentElement.insertBefore(tag, input);
                    input.value = '';
                }
            }
        });

        // Global profile select: add tag
        this.container.addEventListener('change', (e) => {
            if (e.target.classList.contains('config-form-profile-select')) {
                const value = e.target.value;
                if (value) {
                    const tagsEditor = e.target.closest('.config-form-field')?.querySelector('.config-form-tags-editor');
                    if (tagsEditor) {
                        const input = tagsEditor.querySelector('.config-form-tag-input');
                        const tag = document.createElement('span');
                        tag.className = 'config-form-tag';
                        tag.innerHTML = `${escapeHtml(value)}<button class="config-form-delete-btn config-form-tag-delete">✕</button>`;
                        if (input) {
                            tagsEditor.insertBefore(tag, input);
                        } else {
                            tagsEditor.appendChild(tag);
                        }
                    }
                    e.target.value = '';
                }
                return;
            }

            // Global var select: copy to clipboard
            if (e.target.classList.contains('config-form-global-var-select')) {
                const varName = e.target.value;
                if (varName) {
                    this.copyAndShowToast(`{{${varName}}}`, `"{{${varName}}}" copied`);
                    e.target.value = '';
                }
            }
        });
    }
}

export class GlobalSettingsForm extends ConfigForm {
    constructor(container, ruleCopied) {
        super(container, ruleCopied);
        this.bindEvents();
    }

    populate(globalSettings) {
        const gs = globalSettings || {};
        const others = gs.others || {};
        const substitute = gs.substitute || {};
        const profileSet = gs.profileSet || {};
        const ai = gs.ai || {};
        const mcpEnabled = ai.mcpEnabled === true;
        const mcpPort = Number.isInteger(ai.mcpPort) ? ai.mcpPort : MCP_DEFAULT_PORT;
        const guiCommand = typeof ai.guiCommand === 'string' ? ai.guiCommand : '';
        // guiCommand/guiPort are empty by default (AI Desktop not configured). guiPort is the
        // plain port AI Desktop serves on / the window loads.
        const guiPort = Number.isInteger(ai.guiPort) ? String(ai.guiPort) : '';

        this.container.innerHTML = `<div class="config-form">
            <div class="config-form-section">
                ${this.renderSectionHeader('AI', 'ai')}
                <div class="config-form-section-body" style="padding: 10px 14px">
                    ${this.renderPairRow(
                        {
                            kind: 'input',
                            label: 'GUI Command (set to empty to close AI Desktop):',
                            dataPath: 'ai.guiCommand',
                            value: guiCommand,
                            placeholder: AI_GUI_DEFAULT_COMMAND
                        },
                        {
                            kind: 'number',
                            label: 'GUI Port:',
                            dataPath: 'ai.guiPort',
                            value: guiPort,
                            placeholder: AI_GUI_DEFAULT_PORT
                        }
                    )}
                    ${this.renderPairRow(
                        { kind: 'toggle', label: 'MCP Enabled:', dataPath: 'ai.mcpEnabled', checked: mcpEnabled },
                        {
                            kind: 'number',
                            label: 'MCP Port:',
                            dataPath: 'ai.mcpPort',
                            value: mcpPort,
                            placeholder: MCP_DEFAULT_PORT
                        }
                    )}
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Others', 'others')}
                <div class="config-form-section-body">
                    ${this.renderPairRow(
                        {
                            kind: 'toggle',
                            label: 'Add Agent Header:',
                            dataPath: 'others.addAgentHeader',
                            checked: others.addAgentHeader
                        },
                        { kind: 'toggle', label: 'Recording:', dataPath: 'others.recording', checked: others.recording }
                    )}
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Global Substitute Variables', 'substitute')}
                <div class="config-form-section-body">
                    ${this.renderKvEditor(substitute, 'substitute')}
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Profile Sets', 'profileSet')}
                <div class="config-form-section-body">
                    ${this.renderProfileSetEditor(profileSet, ConfigForm.ruleCopied)}
                </div>
            </div>
        </div>`;
    }

    collect() {
        const form = this.container.querySelector('.config-form');
        if (!form) return {};
        const globalSettings = {};

        // AI (MCP server + AI Desktop launcher)
        globalSettings.ai = this.collectAi(form);

        // Others
        globalSettings.others = this.collectOthers(form);

        // Substitute
        globalSettings.substitute = this.collectKvEditor(form.querySelector('.config-form-kv-editor[data-path="substitute"]'));

        // ProfileSet
        globalSettings.profileSet = this.collectProfileSetEditor(form.querySelector('.config-form-profile-sets'));

        return globalSettings;
    }
}

export class ProfileForm extends ConfigForm {
    static DECORATOR_CANDIDATES = [
        '🔥',
        '⭐️',
        '🚀',
        '✅',
        '⚠️',
        '🐞',
        '🧪',
        '🔒',
        '🌙',
        '☀️',
        '💡',
        '🎯',
        '🚧',
        '🐢',
        '⚡️',
        '🧊',
        '🎨',
        '📌',
        '🔧',
        '🧭'
    ];

    constructor(container, color, ruleCopied) {
        super(container, ruleCopied);
        this.profileColor = toColorString(color);
        this.iconColor = toColorString([color[0], color[1], color[2] + 10]);
        this.bindEvents();
    }

    populate(profile, globalSubstitute, profileSetNames) {
        const p = profile || {};
        const proxy = p.proxy || {};
        this.container.innerHTML = `<div class="config-form" style="--icon-color: ${this.profileColor}">
            <div class="config-form-section">
                ${this.renderSectionHeader('Basic Info', 'profileBasic')}
                <div class="config-form-section-body">
                    <div class="config-form-name-row">
                        ${this.renderTextField('Profile Name:', p.name, 'name', 'Profile name (supports {{var}})')}
                        ${this.renderTextField('Decorator:', p.decorator, 'decorator', 'e.g. 🔥 / ⭐️', ProfileForm.DECORATOR_CANDIDATES)}
                    </div>
                    <div class="config-form-field">
                        <label class="config-form-label">To Be Decided:</label>
                        ${this.renderTbdEditor(p.toBeDecided)}
                    </div>
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Substitute Variables', 'profileSubstitute')}
                <div class="config-form-section-body">
                    ${this.renderGlobalVarDropdown(globalSubstitute)}
                    <label class="config-form-label">Local Substitute Variables:</label>
                    ${this.renderKvEditor(p.substitute, 'substitute')}
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Proxy Settings', 'proxySettings')}
                <div class="config-form-section-body">
                    ${this.renderTextField('Proxy URL:', proxy.proxyUrl, 'proxy.proxyUrl', 'http://proxy:port')}
                    <div class="config-form-host-rules-row">
                        ${this.renderTextarea('Hosts Using Proxy (one per line):', proxy.hostUsingProxy, 'proxy.hostUsingProxy', '*.example.com')}
                        ${this.renderTextarea('Hosts Bypassing Proxy (one per line):', proxy.hostBypassProxy, 'proxy.hostBypassProxy', '*.local')}
                    </div>
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('Global Profiles', 'globalProfiles')}
                <div class="config-form-section-body">
                    <div class="config-form-field">
                    ${this.renderTagsEditor(proxy.globalProfile, 'proxy.globalProfile', 'Profile set name  (Enter to add)', this.renderGlobalProfileSelect(profileSetNames))}
                    </div>
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('HTTPS Fixed Rules', 'fixedRules')}
                <div class="config-form-section-body">
                    ${this.renderRulesEditor(proxy.httpsFixedRule, 'proxy.httpsFixedRule', ConfigForm.ruleCopied)}
                </div>
            </div>
            <div class="config-form-section">
                ${this.renderSectionHeader('HTTP Fixed Rules', 'fixedRules')}
                <div class="config-form-section-body">
                    ${this.renderRulesEditor(proxy.httpFixedRule, 'proxy.httpFixedRule', ConfigForm.ruleCopied)}
                </div>
            </div>
        </div>`;
    }

    collect() {
        const form = this.container.querySelector('.config-form');
        if (!form) return {};
        const profile = {};

        // Name
        profile.name = form.querySelector('[data-path="name"]')?.value || '';

        // Decorator (optional free-form label/icon shown after the name)
        const decorator = form.querySelector('[data-path="decorator"]')?.value || '';
        if (decorator) profile.decorator = decorator;

        // toBeDecided
        const tbd = this.collectTbdEditor(form.querySelector('.config-form-tbd-editor[data-path="toBeDecided"]'));
        if (tbd.length > 0) profile.toBeDecided = tbd;

        // Substitute
        const sub = this.collectKvEditor(form.querySelector('.config-form-kv-editor[data-path="substitute"]'));
        if (Object.keys(sub).length > 0) profile.substitute = sub;

        // Proxy
        profile.proxy = {};
        profile.proxy.proxyUrl = form.querySelector('[data-path="proxy.proxyUrl"]')?.value || '';
        profile.proxy.globalProfile = this.collectTagsEditor(
            form.querySelector('.config-form-tags-editor[data-path="proxy.globalProfile"]')
        );
        profile.proxy.hostUsingProxy = this.collectTextareaArray(
            form.querySelector('.config-form-textarea[data-path="proxy.hostUsingProxy"]')
        );
        profile.proxy.hostBypassProxy = this.collectTextareaArray(
            form.querySelector('.config-form-textarea[data-path="proxy.hostBypassProxy"]')
        );

        // Fixed rules
        const httpsRE = form.querySelector('.config-form-rules-editor[data-path="proxy.httpsFixedRule"]');
        profile.proxy.httpsFixedRule = this.collectRulesEditor(httpsRE);
        const httpRE = form.querySelector('.config-form-rules-editor[data-path="proxy.httpFixedRule"]');
        profile.proxy.httpFixedRule = this.collectRulesEditor(httpRE);

        return profile;
    }
}

export class HackFunctionsForm extends ConfigForm {
    static HEADER_CLICK_DELAY_MS = 200;

    constructor(container, aceInstance) {
        super(container);
        this.ace = aceInstance;
        this.items = [];
        this.samples = { request: '', response: '' };
        this.formEl = null;
        this.listEl = null;
        this.appendRowEl = null;
        this.emptyEl = null;
        this.countBadgeEl = null;
        this.maximizedItem = null;
        this.savedScrollTop = 0;
        this.pendingToggle = null;
        this.lastAutoToggle = null;
        this.hackCompleter = createHackFunctionCompleter();
        this.bindHackEvents();
    }

    /**
     * Close any open Ace autocomplete popup (and its `#doc-tooltip`) across the hack function editors.
     *
     * Because Ace mounts the popup directly on `document.body` with `position: fixed` (shared across
     * editors via `sharedPopups: true`), layout or lifecycle changes outside the Ace instance—such as
     * scrolling `.hack-fn-form`, collapsing/maximizing/moving/deleting a card, opening the help modal,
     * switching tabs, or pressing Escape while focus is on `#doc-tooltip`—would otherwise leave a
     * floating popup stranded on screen.
     *
     * @returns {boolean} `true` if at least one active autocomplete popup was detached, `false` otherwise
     *   (used by the window-level Escape handler to decide whether Escape was consumed).
     */
    dismissActiveAutocomplete() {
        let dismissed = false;
        for (const item of this.items) {
            const completer = item.editor?.completer;
            // `completer.activated` is Ace's internal flag indicating the popup session is currently open.
            if (completer?.activated) {
                completer.detach();
                dismissed = true;
            }
        }
        return dismissed;
    }

    isHeaderToggleArea(target) {
        return Boolean(
            target.closest('.hack-fn-toggle') || (target.closest('.hack-fn-header') && !target.closest('.hack-fn-controls'))
        );
    }

    toggleMaximizeItem(item) {
        this.setMaximizedItem(this.maximizedItem === item ? null : item);
    }

    clearPendingToggle(clearLastAuto = true) {
        if (this.pendingToggle?.timer) {
            clearTimeout(this.pendingToggle.timer);
        }
        this.pendingToggle = null;
        if (clearLastAuto) {
            this.lastAutoToggle = null;
        }
    }

    bindHackEvents() {
        this.container.addEventListener('click', (e) => {
            const target = e.target;

            const helpBtn = target.closest('.config-form-help-btn');
            if (helpBtn) {
                this.clearPendingToggle();
                this.dismissActiveAutocomplete();
                e.stopPropagation();
                this.showHelp(helpBtn.dataset.help);
                return;
            }

            const sampleBtn = target.closest('.hack-fn-sample-btn');
            if (sampleBtn) {
                this.clearPendingToggle();
                this.appendSample(sampleBtn.dataset.sample);
                return;
            }

            const card = target.closest('.hack-fn-card');
            if (!card) return;
            const index = this.items.findIndex((it) => it.cardEl === card);
            if (index < 0) return;

            if (target.closest('.hack-fn-maximize')) {
                this.clearPendingToggle();
                this.toggleMaximizeItem(this.items[index]);
                return;
            }
            if (target.closest('.hack-fn-move-up')) {
                this.clearPendingToggle();
                this.moveItem(index, -1);
                return;
            }
            if (target.closest('.hack-fn-move-down')) {
                this.clearPendingToggle();
                this.moveItem(index, 1);
                return;
            }
            if (target.closest('.hack-fn-delete')) {
                this.clearPendingToggle();
                this.deleteItem(index);
                return;
            }
            if (this.isHeaderToggleArea(target)) {
                const item = this.items[index];
                if (this.maximizedItem === item) return;
                if (e.detail === 0) {
                    this.clearPendingToggle();
                    this.setItemExpanded(item, !item.expanded);
                    return;
                }
                if (e.detail >= 2) {
                    this.clearPendingToggle(false);
                    return;
                }
                this.clearPendingToggle();
                const prevExpanded = item.expanded;
                const prevScrollTop = this.formEl ? this.formEl.scrollTop : 0;
                this.pendingToggle = {
                    item,
                    timer: setTimeout(() => {
                        this.pendingToggle = null;
                        if (this.maximizedItem === item || !this.items.includes(item)) return;
                        this.lastAutoToggle = {
                            item,
                            prevExpanded,
                            prevScrollTop,
                            at: Date.now()
                        };
                        this.setItemExpanded(item, !item.expanded);
                    }, HackFunctionsForm.HEADER_CLICK_DELAY_MS)
                };
            }
        });

        this.container.addEventListener('dblclick', (e) => {
            const target = e.target;
            if (!this.isHeaderToggleArea(target)) return;
            const card = target.closest('.hack-fn-card');
            if (!card) return;
            const item = this.items.find((it) => it.cardEl === card);
            if (!item) return;

            this.clearPendingToggle(false);
            if (this.maximizedItem !== item && this.lastAutoToggle?.item === item && Date.now() - this.lastAutoToggle.at < 600) {
                const { prevExpanded, prevScrollTop } = this.lastAutoToggle;
                this.lastAutoToggle = null;
                this.setItemExpanded(item, prevExpanded);
                if (this.formEl) {
                    this.formEl.scrollTop = prevScrollTop;
                }
            } else {
                this.lastAutoToggle = null;
            }

            this.toggleMaximizeItem(item);
        });

        this.container.addEventListener('change', (e) => {
            const checkbox = e.target.closest('.hack-fn-usebody-checkbox');
            if (!checkbox) return;
            this.clearPendingToggle();
            const card = checkbox.closest('.hack-fn-card');
            const item = this.items.find((it) => it.cardEl === card);
            if (!item) return;
            item.useBody = checkbox.checked;
            checkbox.closest('.hack-fn-usebody')?.classList.toggle('checked', item.useBody);
        });
    }

    populate(items, samples) {
        this.destroyEditors();
        this.samples = samples || { request: '', response: '' };

        const plusSvg = `<svg class="hack-fn-plus-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M10 5V15M5 10H15" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
        </svg>`;

        this.container.innerHTML = `<div class="config-form hack-fn-form">
            <div class="config-form-section hack-fn-section">
                <div class="config-form-section-header">
                    <div class="hack-fn-section-title-group">
                        <span class="config-form-section-title">Reusable Hack Functions</span>
                        <span class="hack-fn-count-badge"></span>
                    </div>
                    <button type="button" class="config-form-help-btn" data-help="hackFunctions" title="Help">?</button>
                </div>
                <div class="config-form-section-body hack-fn-section-body">
                    <div class="hack-fn-list">
                        <div class="hack-fn-empty">No hack functions defined yet. Append one from a template below.</div>
                        <div class="hack-fn-append-row">
                            <button type="button" class="hack-fn-sample-btn" data-sample="request" title="Add a new function by __hackRequestSample">
                                <span class="hack-fn-append-plus" aria-hidden="true">${plusSvg}</span>
                                <span class="hack-fn-sample-text">
                                    <span class="hack-fn-sample-title">Add by Hack Request Sample</span>
                                    <span class="hack-fn-sample-sub">__hackRequestSample</span>
                                </span>
                            </button>
                            <button type="button" class="hack-fn-sample-btn" data-sample="response" title="Add a new function by __hackResponseSample">
                                <span class="hack-fn-append-plus" aria-hidden="true">${plusSvg}</span>
                                <span class="hack-fn-sample-text">
                                    <span class="hack-fn-sample-title">Add by Hack Response Sample</span>
                                    <span class="hack-fn-sample-sub">__hackResponseSample</span>
                                </span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>`;

        this.formEl = this.container.querySelector('.hack-fn-form');
        this.listEl = this.container.querySelector('.hack-fn-list');
        this.appendRowEl = this.container.querySelector('.hack-fn-append-row');
        this.emptyEl = this.container.querySelector('.hack-fn-empty');
        this.countBadgeEl = this.container.querySelector('.hack-fn-count-badge');
        this.formEl?.addEventListener('scroll', () => this.dismissActiveAutocomplete(), { passive: true });

        (items || []).forEach((raw) => {
            const item = {
                name: raw.name || '',
                description: raw.description ?? '',
                body: raw.body ?? '',
                useBody: raw.useBody === true,
                source: raw.source ?? '',
                expanded: false,
                cardEl: null,
                editor: null,
                resizeObserver: null
            };
            const cardEl = this.createItemCard(item);
            this.items.push(item);
            this.listEl.insertBefore(cardEl, this.appendRowEl);
        });

        this.refreshListMeta();
    }

    createItemCard(item) {
        const cardEl = document.createElement('div');
        cardEl.className = 'hack-fn-card';
        cardEl.innerHTML = `
            <div class="hack-fn-header">
                <button type="button" class="hack-fn-toggle" aria-expanded="false">
                    <span class="hack-fn-arrow" aria-hidden="true">▶</span>
                    <span class="hack-fn-index"></span>
                    <span class="hack-fn-name"></span>
                </button>
                <div class="hack-fn-controls">
                    <label class="hack-fn-usebody${item.useBody ? ' checked' : ''}" title="Read and decode request/response body before running this function (options.useBody)">
                        <input type="checkbox" class="hack-fn-usebody-checkbox"${item.useBody ? ' checked' : ''}>
                        <span>useBody</span>
                    </label>
                    <div class="hack-fn-btn-group">
                        <button type="button" class="hack-fn-icon-btn hack-fn-maximize" title="Maximize editor (or double-click header)" aria-label="Maximize editor" aria-pressed="false">
                            <svg class="hack-fn-svg-icon hack-fn-svg-maximize" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="15 3 21 3 21 9"></polyline>
                                <polyline points="9 21 3 21 3 15"></polyline>
                                <line x1="21" y1="3" x2="14" y2="10"></line>
                                <line x1="3" y1="21" x2="10" y2="14"></line>
                            </svg>
                            <svg class="hack-fn-svg-icon hack-fn-svg-restore" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="4 14 10 14 10 20"></polyline>
                                <polyline points="20 10 14 10 14 4"></polyline>
                                <line x1="14" y1="10" x2="21" y2="3"></line>
                                <line x1="3" y1="21" x2="10" y2="14"></line>
                            </svg>
                        </button>
                        <button type="button" class="hack-fn-icon-btn hack-fn-move-up" title="Move up" aria-label="Move up">
                            <span class="hack-fn-icon hack-fn-icon-up"></span>
                        </button>
                        <button type="button" class="hack-fn-icon-btn hack-fn-move-down" title="Move down" aria-label="Move down">
                            <span class="hack-fn-icon hack-fn-icon-down"></span>
                        </button>
                        <button type="button" class="hack-fn-icon-btn hack-fn-delete" title="Delete function" aria-label="Delete function">
                            <span class="hack-fn-icon hack-fn-icon-delete"></span>
                        </button>
                    </div>
                </div>
            </div>
            <div class="hack-fn-body">
                <div class="hack-fn-editor-wrap">
                    <div class="hack-fn-ace-host"></div>
                </div>
            </div>
        `;
        item.cardEl = cardEl;
        this.renderItemName(item);
        return cardEl;
    }

    renderItemName(item) {
        const nameEl = item.cardEl?.querySelector('.hack-fn-name');
        if (!nameEl) return;
        const hasName = Boolean(item.name);
        const isSampleOrInvalid = !hasName || item.name.startsWith('__');
        nameEl.textContent = hasName ? item.name : '(unnamed)';
        nameEl.classList.toggle('is-warning', isSampleOrInvalid);
        nameEl.title = isSampleOrInvalid
            ? 'Define a valid function name (const myHack = ...) not starting with "__" before saving.'
            : item.name;
    }

    syncItemNameFromEditor(item) {
        if (!item?.editor) return;
        item.name = extractHackFunctionNameFromSource(item.editor.getValue());
        this.renderItemName(item);
    }

    ensureItemEditor(item) {
        if (item.editor) return item.editor;
        const wrapEl = item.cardEl.querySelector('.hack-fn-editor-wrap');
        const hostEl = item.cardEl.querySelector('.hack-fn-ace-host');
        const editor = this.ace.edit(hostEl, {
            wrap: true,
            theme: 'ace/theme/xcode',
            mode: 'ace/mode/javascript',
            newLineMode: 'unix',
            enableBasicAutocompletion: [this.hackCompleter],
            enableLiveAutocompletion: [this.hackCompleter],
            liveAutocompletionThreshold: 2,
            liveAutocompletionDelay: 80,
            enableSnippets: false
        });
        editor.setValue(item.source || '', -1);
        editor.getSession().setUndoManager(new this.ace.UndoManager());
        editor.on('blur', () => {
            this.syncItemNameFromEditor(item);
        });
        if (typeof ResizeObserver === 'function') {
            item.resizeObserver = new ResizeObserver(() => editor.resize());
            item.resizeObserver.observe(wrapEl);
        }
        item.editor = editor;
        return editor;
    }

    setItemExpanded(item, expanded) {
        const nextExpanded = !!expanded;
        if (!nextExpanded && item.editor?.completer?.activated) {
            item.editor.completer.detach();
        }
        item.expanded = nextExpanded;
        item.cardEl.classList.toggle('expanded', item.expanded);
        item.cardEl.querySelector('.hack-fn-toggle')?.setAttribute('aria-expanded', String(item.expanded));
        if (item.expanded) {
            const editor = this.ensureItemEditor(item);
            editor.resize(true);
            requestAnimationFrame(() => editor.resize(true));
        }
    }

    setMaximizedItem(nextItem) {
        const prev = this.maximizedItem;
        if (prev === nextItem) return;
        this.dismissActiveAutocomplete();

        if (prev) {
            this.syncItemNameFromEditor(prev);
            prev.cardEl?.classList.remove('is-maximized');
            const prevBtn = prev.cardEl?.querySelector('.hack-fn-maximize');
            if (prevBtn) {
                prevBtn.title = 'Maximize editor (or double-click header)';
                prevBtn.setAttribute('aria-label', 'Maximize editor');
                prevBtn.setAttribute('aria-pressed', 'false');
            }
            const prevToggle = prev.cardEl?.querySelector('.hack-fn-toggle');
            if (prevToggle) {
                prevToggle.setAttribute('aria-expanded', String(prev.expanded));
            }
        }

        if (nextItem) {
            if (!prev && this.formEl) {
                this.savedScrollTop = this.formEl.scrollTop;
            }
            this.maximizedItem = nextItem;
            this.formEl?.classList.add('has-maximized');
            nextItem.cardEl?.classList.add('is-maximized');
            const btn = nextItem.cardEl?.querySelector('.hack-fn-maximize');
            if (btn) {
                btn.title = 'Restore editor size (or double-click header)';
                btn.setAttribute('aria-label', 'Restore editor size');
                btn.setAttribute('aria-pressed', 'true');
            }
            this.refreshListMeta();
            const editor = this.ensureItemEditor(nextItem);
            editor.resize(true);
            requestAnimationFrame(() => {
                editor.resize(true);
                editor.focus();
            });
        } else {
            this.maximizedItem = null;
            this.formEl?.classList.remove('has-maximized');
            this.refreshListMeta();
            if (this.formEl) {
                this.formEl.scrollTop = this.savedScrollTop;
            }
            if (prev?.expanded && prev.editor) {
                prev.editor.resize(true);
                requestAnimationFrame(() => prev.editor?.resize(true));
            }
        }
    }

    appendSample(sampleType) {
        this.dismissActiveAutocomplete();
        if (this.maximizedItem) {
            this.setMaximizedItem(null);
        }
        const isRequest = sampleType === 'request';
        const sampleName = isRequest ? '__hackRequestSample' : '__hackResponseSample';
        const source = isRequest ? this.samples.request : this.samples.response;
        const item = {
            name: sampleName,
            description: '',
            body: '',
            useBody: false,
            source,
            expanded: false,
            cardEl: null,
            editor: null,
            resizeObserver: null
        };
        const cardEl = this.createItemCard(item);
        this.items.push(item);
        this.listEl.insertBefore(cardEl, this.appendRowEl);
        this.setItemExpanded(item, true);
        this.refreshListMeta();

        cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        const editor = item.editor;
        if (editor) {
            const lines = editor.getValue().split('\n');
            const declRow = lines.findIndex((line) => line.includes(`const ${sampleName}`));
            if (declRow >= 0) {
                const startCol = lines[declRow].indexOf(sampleName);
                editor.selection.setRange({
                    start: { row: declRow, column: startCol },
                    end: { row: declRow, column: startCol + sampleName.length }
                });
                editor.scrollToLine(declRow, true, false, () => {});
            }
            editor.focus();
        }
    }

    moveItem(index, delta) {
        if (this.maximizedItem) return;
        this.dismissActiveAutocomplete();
        const targetIndex = index + delta;
        if (targetIndex < 0 || targetIndex >= this.items.length) return;

        const moved = this.items[index];
        const sibling = this.items[targetIndex];
        this.items[index] = sibling;
        this.items[targetIndex] = moved;

        if (delta < 0) {
            this.listEl.insertBefore(moved.cardEl, sibling.cardEl);
        } else {
            this.listEl.insertBefore(sibling.cardEl, moved.cardEl);
        }

        moved.editor?.resize();
        sibling.editor?.resize();
        this.refreshListMeta();
    }

    deleteItem(index) {
        const target = this.items[index];
        if (!target) return;
        this.dismissActiveAutocomplete();
        if (this.maximizedItem === target) {
            this.setMaximizedItem(null);
        }
        const [removed] = this.items.splice(index, 1);
        removed.resizeObserver?.disconnect();
        removed.editor?.destroy();
        removed.cardEl?.remove();
        this.refreshListMeta();
    }

    refreshListMeta() {
        const count = this.items.length;
        if (this.countBadgeEl) {
            this.countBadgeEl.textContent = `${count} ${count === 1 ? 'function' : 'functions'}`;
        }
        if (this.emptyEl) {
            this.emptyEl.hidden = count > 0;
        }
        const isMaximized = Boolean(this.maximizedItem);
        this.items.forEach((item, index) => {
            const indexEl = item.cardEl.querySelector('.hack-fn-index');
            if (indexEl) indexEl.textContent = String(index + 1);
            const upBtn = item.cardEl.querySelector('.hack-fn-move-up');
            const downBtn = item.cardEl.querySelector('.hack-fn-move-down');
            if (upBtn) upBtn.disabled = isMaximized || index === 0;
            if (downBtn) downBtn.disabled = isMaximized || index === count - 1;
        });
    }

    collectPayload() {
        return this.items.map((item) => {
            if (item.editor) {
                this.syncItemNameFromEditor(item);
                return {
                    source: item.editor.getValue(),
                    useBody: item.useBody === true,
                    displayName: item.name
                };
            }
            return {
                name: item.name,
                description: item.description,
                body: item.body,
                useBody: item.useBody === true,
                displayName: item.name
            };
        });
    }

    focusItem(index) {
        const item = this.items[index];
        if (!item) return;
        if (this.maximizedItem && this.maximizedItem !== item) {
            this.setMaximizedItem(null);
        }
        if (this.maximizedItem !== item) {
            this.setItemExpanded(item, true);
            item.cardEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        item.editor?.focus();
    }

    destroyEditors() {
        this.clearPendingToggle();
        this.dismissActiveAutocomplete();
        this.maximizedItem = null;
        this.savedScrollTop = 0;
        this.items.forEach((item) => {
            item.resizeObserver?.disconnect();
            item.editor?.destroy();
        });
        this.items = [];
    }
}
