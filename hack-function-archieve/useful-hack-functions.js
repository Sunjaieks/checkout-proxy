/**
 * This function overwrites the Set-Cookie header in the response headers.
 *
 * @returns {function(requestOptions, originalResponse): modifiedResponse}
 * @param newCookies array of cookies. for example: ['cookie1=0000', 'cookie2=0001']
 * Give ['cookie1='] will remove Set-Cookie for cookie 'cookie1'
 * Give ['cookie1=0000'] will overwrite Set-Cookie header for 'cookie1'
 */
const overwriteCookiesInResponseHeaders = (newCookies) => (requestOptions, originalResponse) => {
    if (!requestOptions.method || requestOptions.method.toUpperCase() === 'OPTIONS') return originalResponse;
    const headers = originalResponse.headers;
    const setCookieKey = Object.keys(originalResponse.headers).find((key) => key.toLowerCase() === 'set-cookie') || 'Set-Cookie';
    let cookieArray = headers[setCookieKey]
        ? Array.isArray(headers[setCookieKey])
            ? [...headers[setCookieKey]]
            : [headers[setCookieKey]]
        : [];
    (newCookies || []).forEach((cookie) => {
        if (!cookie) return;
        const [key, value] = cookie.split('=');
        const regex = new RegExp(value && value.includes(';') ? `^\\s*(${key}=)(.*)$` : `^\\s*(${key}=)([^;]*)`);
        for (let i = cookieArray.length - 1; i >= 0; i--) {
            const oldCookie = cookieArray[i];
            if (regex.test(oldCookie)) {
                if (value) {
                    cookieArray[i] = oldCookie.replace(regex, `$1${value}`);
                } else {
                    cookieArray.splice(i, 1);
                }
                break;
            }
        }
    });
    originalResponse.headers[setCookieKey] = cookieArray;
    return originalResponse;
};

/**
 * This function overwrites the Cookie header in request headers.
 * @returns {function(requestOptions): modifiedRequestOptions}
 * @param newCookies array of cookies. for example: ['cookie1=0000', 'cookie2=0001']
 * Give ['cookie1='] will remove cookie1 in Cookie header
 * Give ['cookie1=0000'] will overwrite the value of 'cookie1' in Cookie header,
 * or add 'cookie1=0000' in Cookie header in case 'cookie1' is not exist
 */
const overwriteCookiesInRequestHeaders = (newCookies) => (requestOptions) => {
    if (!requestOptions.method || requestOptions.method.toUpperCase() === 'OPTIONS') return requestOptions;
    const cookieKey = Object.keys(requestOptions.headers).find((key) => key.toLowerCase() === 'cookie') || 'Cookie';
    (newCookies || []).forEach((cookie) => {
        if (!cookie) return;
        const [key, value] = cookie.split('=');
        const regex = new RegExp(`(^|;\\s*)${key}=[^;]*`);
        if (requestOptions.headers[cookieKey]) {
            if (regex.test(requestOptions.headers[cookieKey])) {
                requestOptions.headers[cookieKey] = requestOptions.headers[cookieKey].replace(regex, value ? `$1${cookie}` : '');
            } else if (value) {
                requestOptions.headers[cookieKey] = `${requestOptions.headers[cookieKey]}; ${cookie}`;
            }
        } else if (value) {
            requestOptions.headers[cookieKey] = cookie;
        }
    });
    return requestOptions;
};

/**
 * This function is for specifying proxy, target and path-prefix rewrite for designated path.
 * @returns {function(requestOptions): modifiedRequestOptions}
 * @param pathConfigMap object of path to config map. for example: {'/path1':{target:'https://a.com:443', proxyUrl:'http://proxy1.com:9300', path:'/path1/path2'}, '/path2':{path:'/'}}
 * @param defaultConfig a fallback config (only 'target'/'proxyUrl' apply; its 'path' is ignored since there is no matched prefix to replace). for example: {proxyUrl:'http://proxy3.com:9300'}
 * Give a config with 'target' to change the destination (also updates the Host header) but keep the current proxy; any path in 'target' is ignored
 * Give a config with 'path' to rewrite the matching path prefix (the first matching prefix is replaced)
 * Give a config with 'proxyUrl' to change the proxy but keep the current target; proxyUrl:null clears the proxy for that path
 * Example for hackRequest: overwriteRuleForPath({'/path1':{target:'https://a.com:443','proxyUrl':'http://proxy1.com:9300','path':'/path1/path2'}})
 */
const overwriteRuleForPath = (pathConfigMap, defaultConfig) => (requestOptions) => {
    let tempPath = requestOptions.path || '/';
    if (!tempPath.startsWith('/')) {
        tempPath = '/' + tempPath;
    }
    const entry = Object.entries(pathConfigMap).find(([key]) => tempPath.startsWith(key));
    const config = entry ? entry[1] : defaultConfig;
    if (entry && config && config.path != null) {
        requestOptions.path = tempPath.replace(entry[0], config.path);
    }
    if (config && config.target) {
        const targetUrl = new URL(config.target);
        requestOptions.protocol = targetUrl.protocol.slice(0, -1);
        requestOptions.hostname = targetUrl.hostname;
        requestOptions.port = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
        const isDefaultPort = requestOptions.protocol === 'https' ? requestOptions.port === '443' : requestOptions.port === '80';
        requestOptions.headers.host = requestOptions.hostname + (isDefaultPort ? '' : ':' + requestOptions.port);
    }
    if (config && 'proxyUrl' in config) {
        requestOptions.proxyUrl = config.proxyUrl;
    }
    return requestOptions;
};

/**
 * This function injects a floating evidence toolbar (screenshot / scroll screenshot, response time in UTC, upstream
 * proxy label, "to file" checkbox) into an HTML page.
 * It is used by [Tools] -> [Evidence Mode] for every rule-matched text/html response, and it can also be used manually
 * in hackResponse of any rule; Evidence Mode does not add it again to a rule that already calls it.
 * A hack function may change a body only when its "useBody" option is enabled (options.useBody: true), as this one
 * has. Keep "useBody" enabled if you copy or rename it, or its change to the page is ignored. Because of it the
 * proxy reads the whole page before running the rule's hackResponse functions: used manually, it delays every
 * response of that rule, not only HTML pages (Evidence Mode reads HTML pages only).
 * @returns {function(requestOptions, originalResponse): modifiedResponse}
 * Takes no arguments. Responses whose Content-Type is not text/html are returned unchanged.
 * The toolbar shows the time the hack ran, i.e. when the response reached the proxy (UTC, fixed, it does not tick),
 * and the full upstream proxy (password masked).
 * The toolbar is inserted into response.body (the page text) before the last </body> of a full document; when it is
 * inserted, a per-response nonce is added to the script directive of Content-Security-Policy (only when needed) so
 * that the injected inline script is allowed to run. It needs Safari 16.4 or later (constructed stylesheets).
 * Screenshots use navigator.mediaDevices.getDisplayMedia, so the page must be https (or localhost). In Chrome/Edge
 * choose "This tab" in the share dialog. A shared window or screen works too (Firefox and Safari cannot share a tab):
 * the page is found in it by a magenta and green strip drawn across the top of the page for a moment, then cut out.
 * The screenshot buttons are never disabled up front: where screen capture is unavailable (e.g. Android, iOS before
 * 27, http pages) a click says the capture failed and why, so a desktop browser sending a phone's user agent can still
 * capture. When the browser first has to ask the OS for screen recording permission, the screenshot is given up
 * ("Need recording permission."): allow it, then click again.
 * With "to file" checked the screenshot is downloaded, otherwise it is copied to the clipboard; the choice is kept for
 * the current tab. Both are compressed to 2MB: the file becomes a JPEG when the PNG is too big, while the copy stays a
 * PNG (the only image type the clipboard takes) and is scaled down instead. The clipboard write starts in the click
 * itself so the browser does not ask for clipboard permission. After that a preview of the image is shown for 2
 * seconds and then fades away.
 * The captured image gets a header with the response time (UTC), user agent, proxy and the full URL.
 * The x button right of the time removes the toolbar from the page (it is injected again when the page reloads).
 * Example for hackResponse: injectEvidenceToolbarToBody()
 */
const injectEvidenceToolbarToBody = () => {
    const toolbarMain = function (cfg) {
        const INIT_KEY = '__checkoutProxyEvidenceToolbar';
        const UA = navigator.userAgent;
        if (window.top !== window || window[INIT_KEY]) return;
        Object.defineProperty(window, INIT_KEY, { value: true, enumerable: false });
        const SVG_NS = 'http://www.w3.org/2000/svg';
        const POS_KEY = 'checkout-proxy-evidence-pos';
        const DOWNLOAD_KEY = 'checkout-proxy-evidence-download';
        const TRACK_ATTR = 'data-checkout-proxy-capture';
        // Firefox and Safari can share a window or a screen but never a single tab.
        const CAN_SHARE_TAB = typeof window.mozInnerScreenX !== 'number' && !/^Apple/.test(navigator.vendor);
        const UNSUPPORTED =
            navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia
                ? ''
                : window.isSecureContext
                  ? 'Capture failed: this browser cannot capture the screen.'
                  : 'Capture failed: screen capture needs an https:// page.';
        const MAX_BYTES = 2 * 1024 * 1024;
        const JPEG_QUALITIES = [1, 0.95, 0.9, 0.85, 0.8, 0.6, 0.4, 0.2];
        const MAX_CANVAS_H = 32000;
        const MAX_CANVAS_AREA = 5e7;
        const MAX_SECTIONS = 60;
        const MAX_HEADER_LINES = 50;
        const FLASH_IN_MS = 180;
        const FLASH_HOLD_MS = 2000;
        const FLASH_OUT_MS = 220;
        // macOS slides the shared window back into place for about 0.5s after a share picker closes, and the page
        // cannot observe it (screenY does not change), so captures of a window or screen wait this long.
        const PICKER_SETTLE_MS = 1000;
        const FRAME_LAG_MS = 100;
        // A shared surface that sends no picture by then (e.g. a minimised window) is given up.
        const PLAY_WAIT_MS = 10000;
        // Height (CSS px) of each colour of the marker strip used to find the page in a shared window or screen.
        const MARK_PX = 12;
        const MAX_BLEND_ROWS = 3;
        const EASE_OUT = 'cubic-bezier(0.23,1,0.32,1)';
        const proxyText = cfg.proxy;
        const responseTimeText = cfg.respondedAt.slice(0, 19).replace('T', ' ') + ' UTC';
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const userError = (message) => Object.assign(new Error(message), { cpUser: true });
        const setAttrs = (node, attrs) => {
            Object.keys(attrs).forEach((k) => node.setAttribute(k, attrs[k]));
            return node;
        };
        const el = (tag, className, ...children) => {
            const node = document.createElement(tag);
            if (className) node.className = className;
            node.append(...children);
            return node;
        };
        const icon = (width, height, shapes) => {
            const svg = setAttrs(document.createElementNS(SVG_NS, 'svg'), {
                viewBox: '0 0 24 24',
                width,
                height,
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': 2,
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                'aria-hidden': 'true',
                focusable: 'false'
            });
            shapes.forEach(([tag, attrs]) => svg.appendChild(setAttrs(document.createElementNS(SVG_NS, tag), attrs)));
            return svg;
        };
        const session = (key, value) => {
            try {
                return value === undefined ? window.sessionStorage.getItem(key) : window.sessionStorage.setItem(key, value);
            } catch (e) {
                return null; // sessionStorage unavailable (sandboxed / disabled)
            }
        };
        const releaseCanvas = (canvas) => {
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
        };
        const makeCanvas = (width, height) => {
            const canvas = el('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx || canvas.width !== width || canvas.height !== height) {
                releaseCanvas(canvas);
                throw userError('The image is too large for a canvas in this browser.');
            }
            return { canvas, ctx };
        };
        const CSS = [
            '*{box-sizing:border-box}',
            '.bar,.flash{-webkit-backdrop-filter:blur(14px) saturate(160%);backdrop-filter:blur(14px) saturate(160%);',
            'border:1px solid rgba(255,255,255,.18);border-radius:12px;color:#f3f4f6;',
            'box-shadow:0 8px 24px rgba(0,0,0,.28),0 1px 2px rgba(0,0,0,.2);',
            'font:12px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
            '.bar{display:flex;align-items:center;gap:6px;padding:6px 10px 6px 6px;background:rgba(28,31,36,0.5);',
            'cursor:default;user-select:none;-webkit-user-select:none;touch-action:none}',
            '.bar.dragging{cursor:grabbing}',
            '.grip{display:flex;align-items:center;justify-content:center;width:12px;height:28px;color:rgba(255,255,255,.5)}',
            'button{appearance:none;margin:0;padding:0;border:0;width:28px;height:28px;',
            'border-radius:50%;display:inline-flex;align-items:center;justify-content:center;flex:none;',
            'color:inherit;font:inherit;cursor:pointer;transition:background-color .15s ease}',
            'button,.mode{background:rgba(255,255,255,.1)}',
            '@media (hover:hover){button:hover,.mode:hover{background:rgba(255,255,255,.22)}',
            '.close:not([disabled]):hover{background:rgba(239,68,68,.6)}}',
            '@media (prefers-reduced-motion:no-preference){',
            'button{transition:background-color .15s ease,transform .1s ease}button:active{transform:scale(.96)}}',
            'button:focus-visible,.mode input:focus-visible{outline:2px solid #8ab4ff;outline-offset:2px}',
            'button[disabled]{opacity:.45;cursor:default;transform:none}',
            '.controls{display:flex;flex-direction:column;align-items:stretch;gap:5px;flex:none}',
            '.shots{display:flex;justify-content:center;gap:6px}',
            '.mode{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:22px;padding:0 5px;',
            'border-radius:11px;cursor:pointer;white-space:nowrap;font-size:11px;transition:background-color .15s ease}',
            '.mode input{margin:0;width:12px;height:12px;flex:none;accent-color:#8ab4ff;color-scheme:dark;cursor:pointer}',
            '.strip{position:fixed;left:0;right:0;top:0;height:' + MARK_PX * 2 + 'px;border-top:' + MARK_PX + 'px solid #f0f;',
            'background:#0f0;visibility:visible;pointer-events:none;forced-color-adjust:none}',
            '.info{display:flex;flex-direction:column;min-width:0;max-width:200px;margin-left:4px}',
            '.head{display:flex;justify-content:space-between;align-items:flex-start;gap:6px}',
            '.clock{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;white-space:nowrap;line-height:16px}',
            '.close{width:16px;height:16px}',
            '.proxy{color:rgba(243,244,246,.75);white-space:normal;word-break:break-all}',
            '.status{font-size:11px;color:#c7d2fe;white-space:normal;overflow-wrap:anywhere}',
            '.status.err{color:#fca5a5}',
            '.status:empty{display:none}',
            '.flash{position:fixed;left:0;top:0;display:flex;flex-direction:column;gap:6px;padding:6px;',
            'background:rgba(28,31,36,0.85);pointer-events:none;animation:cp-in ' + FLASH_IN_MS + 'ms ' + EASE_OUT + ' both}',
            '.flash.out{animation:cp-out ' + FLASH_OUT_MS + 'ms ' + EASE_OUT + ' both}',
            '.flash canvas{display:block;border-radius:7px;background:#fff}',
            '.caption{padding:0 2px 1px;font-weight:600;overflow-wrap:anywhere}',
            '@keyframes cp-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}',
            '@keyframes cp-out{from{opacity:1;transform:none}to{opacity:0;transform:scale(.92)}}',
            '@keyframes cp-fade-in{from{opacity:0}to{opacity:1}}',
            '@keyframes cp-fade-out{from{opacity:1}to{opacity:0}}',
            '@media (prefers-reduced-motion:reduce){.flash{animation-name:cp-fade-in}.flash.out{animation-name:cp-fade-out}}'
        ].join('');

        const start = () => {
            const host = document.createElement('checkout-proxy-evidence');
            const setHost = (name, value) => host.style.setProperty(name, value, 'important');
            host.style.cssText =
                'all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;' +
                'right:16px!important;bottom:16px!important';
            const root = host.attachShadow({ mode: 'closed' });
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(CSS);
            root.adoptedStyleSheets = [sheet];

            const makeButton = (label, svg, className) =>
                setAttrs(el('button', className, svg), { type: 'button', 'aria-label': label, title: label });
            const shotBtn = makeButton(
                'Screenshot (visible area)',
                icon(16, 16, [
                    [
                        'path',
                        {
                            d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z'
                        }
                    ],
                    ['circle', { cx: 12, cy: 13, r: 3 }]
                ])
            );
            const scrollBtn = makeButton(
                'Scroll screenshot (full page)',
                icon(16, 16, [
                    ['rect', { x: 6, y: 2, width: 12, height: 20, rx: 2 }],
                    ['path', { d: 'M12 7v8' }],
                    ['path', { d: 'M9 12l3 3 3-3' }]
                ])
            );
            const closeBtn = makeButton(
                'Remove the toolbar from this page',
                icon(10, 10, [['path', { d: 'M7 7l10 10M17 7L7 17', 'stroke-width': 3 }]]),
                'close'
            );
            const downloadBox = setAttrs(el('input'), { type: 'checkbox' });
            downloadBox.checked = session(DOWNLOAD_KEY) === '1';
            downloadBox.addEventListener('change', () => session(DOWNLOAD_KEY, downloadBox.checked ? '1' : '0'));
            const modeLabel = setAttrs(el('label', 'mode', downloadBox, 'to file'), {
                title: 'Checked: save the screenshot as a file. Unchecked: copy it to the clipboard.'
            });
            const status = setAttrs(el('div', 'status'), { 'aria-live': 'polite' });
            const grip = setAttrs(
                el(
                    'span',
                    'grip',
                    icon(
                        12,
                        20,
                        [6, 12, 18].flatMap((cy) =>
                            [9, 15].map((cx) => ['circle', { cx, cy, r: 1.5, fill: 'currentColor', stroke: 'none' }])
                        )
                    )
                ),
                { title: 'Drag to move' }
            );
            const bar = setAttrs(
                el(
                    'div',
                    'bar',
                    grip,
                    el('div', 'controls', el('div', 'shots', shotBtn, scrollBtn), modeLabel),
                    el(
                        'div',
                        'info',
                        el('div', 'head', el('span', 'clock', responseTimeText), closeBtn),
                        el('span', 'proxy', 'proxy: ' + proxyText),
                        status
                    )
                ),
                { role: 'toolbar', 'aria-label': 'Checkout-Proxy evidence toolbar' }
            );
            root.appendChild(bar);
            document.documentElement.appendChild(host);

            let statusTimer = 0;
            const setStatus = (text, isError) => {
                clearTimeout(statusTimer);
                status.textContent = text || '';
                status.className = isError ? 'status err' : 'status';
                if (text && !isError) {
                    statusTimer = setTimeout(() => {
                        if (!busy) status.textContent = '';
                    }, 8000);
                }
            };
            const setHostVisible = (visible) => setHost('visibility', visible ? 'visible' : 'hidden');

            let positioned = false;
            const applyPos = (left, top) => {
                const rect = host.getBoundingClientRect();
                positioned = true;
                setHost('right', 'auto');
                setHost('bottom', 'auto');
                setHost('left', Math.round(Math.min(Math.max(0, left), Math.max(0, window.innerWidth - rect.width))) + 'px');
                setHost('top', Math.round(Math.min(Math.max(0, top), Math.max(0, window.innerHeight - rect.height))) + 'px');
            };
            try {
                const saved = JSON.parse(session(POS_KEY) || 'null');
                if (saved && isFinite(saved.left) && isFinite(saved.top)) applyPos(saved.left, saved.top);
            } catch (e) {
                positioned = false;
            }
            let drag = null;
            bar.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || e.target.closest('button,label,input')) return;
                const rect = host.getBoundingClientRect();
                bar.setPointerCapture(e.pointerId);
                drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
                bar.classList.add('dragging');
                e.preventDefault();
            });
            bar.addEventListener('pointermove', (e) => {
                if (drag && bar.hasPointerCapture(e.pointerId)) applyPos(e.clientX - drag.dx, e.clientY - drag.dy);
            });
            // Fires however the capture ends: pointerup, pointercancel, or the browser taking the pointer away.
            bar.addEventListener('lostpointercapture', () => {
                if (!drag) return;
                drag = null;
                bar.classList.remove('dragging');
                const rect = host.getBoundingClientRect();
                session(POS_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
            });
            const onResize = () => {
                if (!positioned) return;
                const rect = host.getBoundingClientRect();
                applyPos(rect.left, rect.top);
            };
            window.addEventListener('resize', onResize);
            // A long status message makes the bar taller: keep a moved toolbar inside the window then too.
            const barSize = new ResizeObserver(onResize);
            barSize.observe(bar);

            let reattachLeft = 3;
            const reattachTimer = setInterval(() => {
                if (!host.isConnected && document.documentElement && reattachLeft > 0) {
                    reattachLeft--;
                    document.documentElement.appendChild(host);
                }
                if (reattachLeft <= 0) clearInterval(reattachTimer);
            }, 1000);

            const wrapText = (ctx, text, maxWidth) => {
                const s = String(text);
                const lines = [];
                let from = 0;
                while (from < s.length && lines.length < MAX_HEADER_LINES) {
                    let lo = from + 1;
                    let hi = s.length;
                    while (lo < hi) {
                        const mid = (lo + hi + 1) >> 1;
                        if (ctx.measureText(s.slice(from, mid)).width <= maxWidth) lo = mid;
                        else hi = mid - 1;
                    }
                    let end = lo;
                    let next = lo;
                    const space = end < s.length ? s.lastIndexOf(' ', end) : -1;
                    if (space > from) {
                        end = space;
                        next = space + 1;
                    }
                    lines.push(s.slice(from, end));
                    from = next;
                }
                if (from < s.length) lines.push('\u2026 (+' + (s.length - from) + ' chars)');
                return lines.length ? lines : [''];
            };
            const layoutHeader = (width) => {
                const f = Math.max(1, width / Math.max(1, window.innerWidth));
                const padding = 15 * f;
                const lineHeight = 18 * f;
                const font = 'bold ' + Math.round(14 * f) + 'px Arial, sans-serif';
                const scratch = makeCanvas(1, 1);
                const items = [];
                let y = 22 * f;
                scratch.ctx.font = font;
                [
                    ['Response time: ', responseTimeText],
                    ['UserAgent: ', UA],
                    ['Proxy: ', proxyText],
                    ['URL: ', String(location.href)]
                ].forEach(([label, value], n) => {
                    if (n > 0) y += 4 * f;
                    const labelWidth = scratch.ctx.measureText(label).width;
                    wrapText(scratch.ctx, value, Math.max(50, width - padding * 2 - labelWidth)).forEach((line, i) => {
                        items.push({ text: i ? line : label + line, x: i ? padding + labelWidth : padding, y });
                        y += lineHeight;
                    });
                });
                releaseCanvas(scratch.canvas);
                return { height: Math.ceil(y - lineHeight + 10 * f), items, f, font };
            };
            const drawHeader = (ctx, width, layout) => {
                ctx.fillStyle = '#f8f9fa';
                ctx.fillRect(0, 0, width, layout.height);
                ctx.strokeStyle = '#dee2e6';
                ctx.lineWidth = 2 * layout.f;
                ctx.beginPath();
                ctx.moveTo(0, layout.height);
                ctx.lineTo(width, layout.height);
                ctx.stroke();
                ctx.textBaseline = 'alphabetic';
                ctx.font = layout.font;
                ctx.fillStyle = '#212529';
                layout.items.forEach((item) => ctx.fillText(item.text, item.x, item.y));
            };
            const raf2 = () =>
                new Promise((resolve) => {
                    requestAnimationFrame(() => requestAnimationFrame(resolve));
                    setTimeout(resolve, 300);
                });
            // A static page produces no new frames (Safari and window / screen captures send one only when something
            // changes), so a capture cannot simply wait for the next frame. Instead `at` keeps when the newest frame
            // arrived and `changed()` when the toolbar's last change to the page (scroll, strip, hiding) was painted.
            const watchFrames = (video) => {
                const frames = { at: 0, paintedAt: 0, handle: 0 };
                const onFrame = (now) => {
                    frames.at = now;
                    frames.handle = video.requestVideoFrameCallback(onFrame);
                };
                frames.handle = video.requestVideoFrameCallback(onFrame);
                frames.stop = () => video.cancelVideoFrameCallback(frames.handle);
                frames.changed = async () => {
                    await raf2();
                    frames.paintedAt = performance.now();
                };
                return frames;
            };
            // Waits for a frame newer than the last painted change, and FRAME_LAG_MS after that paint so a frame captured
            // just before it is superseded; returns at once when one already arrived. Gives up after 700ms.
            const freshFrame = async (frames) => {
                const until = performance.now() + 700;
                while (
                    performance.now() < until &&
                    (frames.at <= frames.paintedAt || performance.now() < frames.paintedAt + FRAME_LAG_MS)
                ) {
                    await delay(16);
                }
            };
            const waitForTabSize = async (video, track) => {
                const startAt = Date.now();
                let stable = 0;
                while (track.readyState !== 'ended' && Date.now() - startAt < 1500) {
                    const ratio = window.innerWidth / Math.max(1, window.innerHeight);
                    const vw = video.videoWidth;
                    const vh = video.videoHeight;
                    stable = vw > 0 && vh > 0 && Math.abs(vw / vh - ratio) / ratio < 0.03 ? stable + 1 : 0;
                    if (stable >= 3) return;
                    await delay(50);
                }
            };
            const isMagenta = (d, i) => d[i] >= 180 && d[i + 2] >= 180 && d[i + 1] <= 110;
            const isGreen = (d, i) => d[i + 1] >= 180 && d[i] <= 150 && d[i + 2] <= 150;
            const readFrame = (video, sx, sy, sw, sh, dw, dh) => {
                const c = makeCanvas(dw, dh);
                try {
                    c.ctx.imageSmoothingEnabled = false;
                    c.ctx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
                    return c.ctx.getImageData(0, 0, dw, dh).data;
                } finally {
                    releaseCanvas(c.canvas);
                }
            };
            // Finds the marker strip in the current frame: where magenta turns green (the strip's middle edge),
            // and how far that magenta row reaches left and right. Null when the strip is not in the frame.
            // A capture scaled down from the screen (a window shared at one pixel per point) blurs that edge over a
            // few rows of mixed colour, so up to MAX_BLEND_ROWS such rows may lie between the magenta and the green.
            const findStrip = (video) => {
                const fw = video.videoWidth;
                const fh = video.videoHeight;
                const cw = Math.min(fw, 960);
                const ch = Math.max(1, Math.round((fh * cw) / fw));
                const d = readFrame(video, 0, 0, fw, fh, cw, ch);
                const onStrip = (y, x) => {
                    const i = (y * cw + x) * 4;
                    if (!isMagenta(d, i)) return false;
                    for (let k = 1; k <= MAX_BLEND_ROWS + 1; k++) if (isGreen(d, i + cw * 4 * k)) return true;
                    return false;
                };
                let bestY = -1;
                let bestN = 0;
                for (let y = 0; y + MAX_BLEND_ROWS + 1 < ch; y++) {
                    let n = 0;
                    for (let x = 0; x < cw; x++) if (onStrip(y, x)) n++;
                    if (n > bestN) {
                        bestN = n;
                        bestY = y;
                    }
                }
                if (bestN < 16) return null;
                // Something may cover part of the strip (Firefox puts its "sharing your screen" panel over the top of
                // the screen): the strip is measured through the middle of its longest uncovered piece, and its ends
                // are its outermost magenta-over-green pixels.
                let run = [0, 0];
                for (let x = 0, start = -1; x <= cw; x++) {
                    const hit = x < cw && onStrip(bestY, x);
                    if (hit && start < 0) start = x;
                    if (!hit && start >= 0) {
                        if (x - start > run[1] - run[0]) run = [start, x];
                        start = -1;
                    }
                }
                const x = Math.min(fw - 1, Math.round(((run[0] + run[1]) / 2) * (fw / cw)));
                const col = readFrame(video, x, 0, 1, fh, 1, fh);
                const from = Math.max(1, Math.floor((bestY * fh) / ch) - 2);
                const to = Math.min(fh - 1, Math.ceil(((bestY + MAX_BLEND_ROWS + 2) * fh) / ch) + 2);
                let top = -1;
                let firstGreen = -1;
                for (let y = from; y <= to && firstGreen < 0; y++) {
                    if (!isGreen(col, y * 4)) continue;
                    for (let k = 1; k <= MAX_BLEND_ROWS + 1 && y - k >= 0; k++) {
                        if (isMagenta(col, (y - k) * 4)) {
                            top = y - k;
                            firstGreen = y;
                            break;
                        }
                    }
                }
                if (firstGreen < 0) return null;
                let magenta = 0;
                while (top - magenta >= 0 && isMagenta(col, (top - magenta) * 4)) magenta++;
                let green = 0;
                while (firstGreen + green < fh && isGreen(col, (firstGreen + green) * 4)) green++;
                const gap = firstGreen - top;
                const rows = readFrame(video, 0, top, fw, gap + 1, fw, gap + 1);
                let left = x;
                let right = x;
                for (let i = 0; i < fw; i++) {
                    if (isMagenta(rows, i * 4) && isGreen(rows, (gap * fw + i) * 4)) {
                        left = Math.min(left, i);
                        right = Math.max(right, i);
                    }
                }
                // The edge lies in the middle of the mixed rows, and each band owns half of them. Either band can run
                // on into same-coloured surroundings, so the thinner one is the strip's thickness.
                const blend = gap - 1;
                return {
                    left,
                    right,
                    edge: top + 1 + blend / 2,
                    fw,
                    fh,
                    thickness: Math.min(magenta, green) + blend / 2
                };
            };
            // Unless "This tab" was shared, the frame shows more than the page: it is found by a strip drawn across its
            // top (magenta over green) for a moment. The magenta-to-green edge is used, not the strip's top, because
            // Safari may tint its own toolbar with the colour at the top of the page.
            const locatePage = async (video, frames, check) => {
                const vv = window.visualViewport;
                if (vv && vv.width < document.documentElement.clientWidth - 1) {
                    throw userError('Zoom the page back out to its normal size before taking a screenshot.');
                }
                const strip = el('div', 'strip');
                root.appendChild(strip);
                const cssW = strip.getBoundingClientRect().width;
                // A covered end makes the strip look shorter: its width must give the same scale as its thickness.
                const whole = (s) =>
                    s && Math.abs((s.thickness * cssW) / (MARK_PX * (s.right - s.left + 1)) - 1) < 0.25 ? s : null;
                let found = null;
                try {
                    await frames.changed();
                    const startAt = Date.now();
                    for (let last = null, tries = 0; !found && Date.now() - startAt < 6000; tries++) {
                        if (tries) await delay(100);
                        await freshFrame(frames);
                        check();
                        const next = whole(findStrip(video));
                        if (next && last && ['left', 'right', 'edge'].every((k) => next[k] === last[k])) found = next;
                        last = next;
                    }
                } finally {
                    strip.remove();
                }
                const notShared =
                    'This page is not fully inside what was shared: share this window (or the screen showing it) and keep the page fully visible.';
                if (!found || cssW < 1) throw userError(notShared);
                const scale = (found.right - found.left + 1) / cssW;
                const sx = found.left;
                const sy = Math.round(found.edge - MARK_PX * scale);
                const iw = window.innerWidth;
                const ih = window.innerHeight;
                const sw = Math.min(found.fw - sx, Math.round(iw * scale));
                const sh = Math.min(found.fh - sy, Math.round(ih * scale));
                if (sy < 0 || sw < iw * scale * 0.9 || sh < ih * scale * 0.9) throw userError(notShared);
                await frames.changed();
                const goneAt = Date.now();
                while (Date.now() - goneAt < 1500) {
                    await freshFrame(frames);
                    check();
                    if (!findStrip(video)) break;
                    await delay(50);
                }
                return { sx, sy, sw, sh, fw: found.fw, fh: found.fh, iw, ih };
            };
            const setTracked = (records, node, props) => {
                records.push({
                    node,
                    saved: props.map(([name]) => [name, node.style.getPropertyValue(name), node.style.getPropertyPriority(name)])
                });
                node.setAttribute(TRACK_ATTR, '');
                props.forEach(([name, value, priority]) => node.style.setProperty(name, value, priority || ''));
            };
            const restoreTracked = (records) => {
                records.reverse().forEach(({ node, saved }) => {
                    saved.forEach(([name, value, priority]) => {
                        if (value) node.style.setProperty(name, value, priority);
                        else node.style.removeProperty(name);
                    });
                    node.removeAttribute(TRACK_ATTR);
                });
                records.length = 0;
            };
            const OPEN_OVERFLOW = [
                ['overflow-x', 'visible'],
                ['overflow-y', 'visible'],
                ['max-height', 'none']
            ];
            const docHeight = () =>
                Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
            // Expands an inner scroll container so the whole content becomes reachable with window scrolling.
            // Returns the height (CSS px) to capture.
            const expandForCapture = (records) => {
                const docH = docHeight();
                if (docH > window.innerHeight * 1.2) return docH;
                let best = null;
                for (const node of document.querySelectorAll('*')) {
                    if (node === host || (best && node.scrollHeight <= best.scrollHeight)) continue;
                    const oy = getComputedStyle(node).overflowY;
                    if ((oy !== 'scroll' && oy !== 'auto') || node.scrollHeight <= node.clientHeight + 1) continue;
                    if (node.scrollHeight <= window.innerHeight * 0.8) continue;
                    const rr = node.getBoundingClientRect();
                    if (rr.width < window.innerWidth * 0.3 || rr.height < window.innerHeight * 0.3) continue;
                    if (rr.bottom > 0 && rr.top < window.innerHeight) best = node;
                }
                if (best && best.scrollHeight <= best.clientHeight * 4) {
                    const bestTop = best.getBoundingClientRect().top + window.scrollY;
                    let maxChildBottom = bestTop + best.clientHeight;
                    for (const child of best.children) {
                        maxChildBottom = Math.max(maxChildBottom, child.getBoundingClientRect().bottom + window.scrollY);
                    }
                    const contentHeight = Math.ceil(maxChildBottom + 20);
                    setTracked(
                        records,
                        best,
                        OPEN_OVERFLOW.concat([['height', Math.min(best.scrollHeight, contentHeight - bestTop) + 'px']])
                    );
                    for (
                        let parent = best.parentElement;
                        parent && parent !== document.documentElement;
                        parent = parent.parentElement
                    ) {
                        if (['hidden', 'scroll', 'auto'].includes(getComputedStyle(parent).overflowY)) {
                            setTracked(records, parent, OPEN_OVERFLOW.concat([['height', 'auto']]));
                        }
                    }
                    return contentHeight;
                }
                return docH;
            };
            // After the first section: hide fixed/sticky elements, also those re-created later by SPA renders.
            const hideFixedElements = (state) => {
                const hide = (node) => {
                    if (node.nodeType !== 1 || node === host || node.hasAttribute(TRACK_ATTR)) return;
                    if (['fixed', 'sticky'].includes(getComputedStyle(node).position)) {
                        setTracked(state.records, node, [
                            ['opacity', '0', 'important'],
                            ['pointer-events', 'none', 'important']
                        ]);
                    }
                };
                document.querySelectorAll('*').forEach(hide);
                state.observer = new MutationObserver((mutations) =>
                    mutations.forEach((m) =>
                        m.addedNodes.forEach((node) => {
                            hide(node);
                            if (node.querySelectorAll) node.querySelectorAll('*').forEach(hide);
                        })
                    )
                );
                state.observer.observe(document.documentElement, { childList: true, subtree: true });
            };
            const captureVisible = async (video, frames, check, pageArea) => {
                await freshFrame(frames);
                check();
                const area = pageArea(video);
                const layout = layoutHeader(area.sw);
                const out = makeCanvas(area.sw, layout.height + area.sh);
                try {
                    out.ctx.fillStyle = '#ffffff';
                    out.ctx.fillRect(0, 0, area.sw, layout.height + area.sh);
                    out.ctx.drawImage(video, area.sx, area.sy, area.sw, area.sh, 0, layout.height, area.sw, area.sh);
                    drawHeader(out.ctx, area.sw, layout);
                } catch (e) {
                    releaseCanvas(out.canvas);
                    throw e;
                }
                return { canvas: out.canvas, note: '' };
            };
            const captureFull = async (video, frames, check, pageArea) => {
                const docEl = document.documentElement;
                const state = {
                    records: [],
                    observer: null,
                    x: window.scrollX,
                    y: window.scrollY,
                    sbValue: docEl.style.getPropertyValue('scroll-behavior'),
                    sbPriority: docEl.style.getPropertyPriority('scroll-behavior')
                };
                let out = null;
                try {
                    // Makes every window.scrollTo below instant, whatever the page's own scroll-behavior is.
                    docEl.style.setProperty('scroll-behavior', 'auto', 'important');
                    let pageH = expandForCapture(state.records);
                    const vh = window.innerHeight;
                    let sections = Math.max(1, Math.ceil(pageH / vh));
                    const truncated = sections > MAX_SECTIONS;
                    if (truncated) {
                        sections = MAX_SECTIONS;
                        pageH = sections * vh;
                    }
                    const moved = window.scrollX !== 0 || window.scrollY !== 0 || state.records.length > 0;
                    window.scrollTo(0, 0);
                    if (moved) {
                        await frames.changed();
                        await delay(400);
                    }
                    await freshFrame(frames);
                    check();
                    const area = pageArea(video);
                    const fw = area.sw;
                    const fh = area.sh;
                    const fs = fh / vh;
                    const fullH = Math.max(1, Math.round(pageH * fs));
                    let scale = Math.min(1, MAX_CANVAS_H / fullH, Math.sqrt(MAX_CANVAS_AREA / (fw * fullH)));
                    let width = Math.max(1, Math.round(fw * scale));
                    let layout = layoutHeader(width);
                    for (let k = 0; k < 4; k++) {
                        const next = Math.min(
                            1,
                            (MAX_CANVAS_H - layout.height) / fullH,
                            (MAX_CANVAS_AREA / width - layout.height) / fullH
                        );
                        if (next >= scale) break;
                        scale = next;
                        width = Math.max(1, Math.round(fw * scale));
                        layout = layoutHeader(width);
                    }
                    const imageH = Math.max(
                        1,
                        Math.min(
                            Math.round(fullH * scale),
                            MAX_CANVAS_H - layout.height,
                            Math.floor(MAX_CANVAS_AREA / width) - layout.height
                        )
                    );
                    out = makeCanvas(width, layout.height + imageH);
                    const ctx = out.ctx;
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, width, layout.height + imageH);
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';
                    for (let i = 0; i < sections; i++) {
                        const targetY = i * vh;
                        if (i > 0) {
                            if (i === 1) hideFixedElements(state);
                            window.scrollTo(0, targetY);
                            await frames.changed();
                            await delay(200);
                            await freshFrame(frames);
                            check();
                        }
                        // The browser clamps the last scroll at the page end, so skip the overlapping part.
                        const offset = Math.max(0, targetY - window.scrollY);
                        if (i > 0 && offset >= vh) break;
                        const srcCss = Math.min(vh - offset, pageH - targetY);
                        const sy = offset * fs;
                        const sh = Math.min(fh - sy, srcCss * fs);
                        if (srcCss <= 0 || sh <= 0) break;
                        const dy = layout.height + Math.round(targetY * fs * scale);
                        ctx.drawImage(video, area.sx, area.sy + sy, fw, sh, 0, dy, width, Math.ceil(sh * scale));
                    }
                    drawHeader(ctx, width, layout);
                    const notes = [];
                    if (truncated) notes.push('first ' + MAX_SECTIONS + ' screens only');
                    if (scale < 1) notes.push('scaled to ' + Math.round(scale * 100) + '%');
                    const result = { canvas: out.canvas, note: notes.join(', ') };
                    out = null;
                    return result;
                } finally {
                    if (out) releaseCanvas(out.canvas);
                    if (state.observer) state.observer.disconnect();
                    restoreTracked(state.records);
                    window.scrollTo(state.x, state.y);
                    if (state.sbValue) docEl.style.setProperty('scroll-behavior', state.sbValue, state.sbPriority);
                    else docEl.style.removeProperty('scroll-behavior');
                }
            };
            const grab = async (streamPromise, full) => {
                let stream = null;
                let video = null;
                let frames = null;
                try {
                    stream = await streamPromise;
                    const track = stream.getVideoTracks()[0];
                    const isTab = track.getSettings().displaySurface === 'browser';
                    let located = null;
                    const pageArea = (v) => {
                        const fw = v.videoWidth;
                        const fh = v.videoHeight;
                        if (!located) return { sx: 0, sy: 0, sw: fw, sh: fh };
                        if (fw !== located.fw || fh !== located.fh) {
                            throw userError('The shared screen changed size during the capture: try again.');
                        }
                        return located;
                    };
                    const check = () => {
                        if (track.readyState === 'ended') throw userError('Capture stopped: screen sharing ended.');
                        if (located && (window.innerWidth !== located.iw || window.innerHeight !== located.ih)) {
                            throw userError('The page was resized during the capture: try again.');
                        }
                    };
                    video = el('video');
                    video.muted = true;
                    video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
                    root.appendChild(video);
                    video.srcObject = stream;
                    await Promise.race([video.play(), delay(PLAY_WAIT_MS)]);
                    if (!video.videoWidth) throw userError('No frame was received from the screen capture.');
                    frames = watchFrames(video);
                    setHostVisible(false);
                    await frames.changed();
                    check();
                    if (isTab) await waitForTabSize(video, track);
                    else await delay(PICKER_SETTLE_MS);
                    check();
                    if (!isTab) located = await locatePage(video, frames, check);
                    return await (full ? captureFull : captureVisible)(video, frames, check, pageArea);
                } finally {
                    if (stream) stream.getTracks().forEach((t) => t.stop());
                    if (frames) frames.stop();
                    if (video) {
                        video.srcObject = null;
                        video.remove();
                    }
                    setHostVisible(true);
                }
            };

            const encode = (canvas, type, quality) =>
                new Promise((resolve, reject) =>
                    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Image encoding failed'))), type, quality)
                );
            // PNG when it is small enough, otherwise JPEG at the first quality of JPEG_QUALITIES that is.
            const compressImage = async (canvas) => {
                try {
                    const png = await encode(canvas, 'image/png');
                    if (png.size <= MAX_BYTES) return { blob: png, ext: 'png' };
                } catch (e) {
                    // fall through to lossy
                }
                let blob = null;
                for (const quality of JPEG_QUALITIES) {
                    blob = await encode(canvas, 'image/jpeg', quality);
                    if (blob.size <= MAX_BYTES) break;
                }
                return { blob, ext: 'jpg' };
            };
            // The clipboard takes only PNG, so a copy is kept within MAX_BYTES by lowering its resolution.
            const compressPng = async (canvas) => {
                let blob = await encode(canvas, 'image/png');
                let scale = 1;
                for (let i = 0; i < 8 && blob.size > MAX_BYTES; i++) {
                    scale *= Math.min(0.9, Math.sqrt(MAX_BYTES / blob.size) * 0.95);
                    const small = makeCanvas(
                        Math.max(1, Math.round(canvas.width * scale)),
                        Math.max(1, Math.round(canvas.height * scale))
                    );
                    try {
                        small.ctx.imageSmoothingQuality = 'high';
                        small.ctx.drawImage(canvas, 0, 0, small.canvas.width, small.canvas.height);
                        blob = await encode(small.canvas, 'image/png');
                    } finally {
                        releaseCanvas(small.canvas);
                    }
                }
                return { blob, scale };
            };
            // The clipboard write is started inside the click, while the click still counts as a user
            // gesture; it receives the PNG once the capture is done. Writing only after a long capture
            // makes Chrome ask for clipboard permission.
            const startClipboardWrite = () => {
                const clip = {};
                const png = new Promise((resolve, reject) => Object.assign(clip, { resolve, reject }));
                png.catch(() => undefined);
                try {
                    clip.written = navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
                        () => true,
                        () => false
                    );
                } catch (e) {
                    clip.written = Promise.resolve(false);
                }
                return clip;
            };
            const downloadImage = (blob, name) => {
                const url = URL.createObjectURL(blob);
                const a = el('a');
                a.href = url;
                a.download = name;
                a.style.display = 'none';
                root.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 30000);
            };

            let flash = null;
            const closeFlash = () => {
                if (!flash) return;
                clearTimeout(flash.timer);
                flash.node.remove();
                releaseCanvas(flash.thumb);
                flash = null;
            };
            const drawThumb = (thumb, canvas) => {
                const dpr = Math.min(2, window.devicePixelRatio || 1);
                const cssW = Math.max(1, Math.min(320, window.innerWidth - 40, canvas.width));
                const fullH = (canvas.height * cssW) / canvas.width;
                const cssH = Math.max(1, Math.min(fullH, Math.floor(window.innerHeight * 0.5)));
                thumb.width = Math.max(1, Math.round(cssW * dpr));
                thumb.height = Math.max(1, Math.round(cssH * dpr));
                thumb.style.width = Math.round(cssW) + 'px';
                thumb.style.height = Math.round(cssH) + 'px';
                const tctx = thumb.getContext('2d');
                tctx.imageSmoothingQuality = 'high';
                const sh = Math.max(1, Math.round((canvas.height * cssH) / fullH));
                tctx.drawImage(canvas, 0, 0, canvas.width, sh, 0, 0, thumb.width, thumb.height);
                if (cssH < fullH) {
                    const fadeH = Math.min(thumb.height, Math.round(36 * dpr));
                    const fade = tctx.createLinearGradient(0, thumb.height - fadeH, 0, thumb.height);
                    fade.addColorStop(0, 'rgba(28,31,36,0)');
                    fade.addColorStop(1, 'rgba(28,31,36,0.85)');
                    tctx.fillStyle = fade;
                    tctx.fillRect(0, thumb.height - fadeH, thumb.width, fadeH);
                }
                return Math.round(cssW);
            };
            const placeFlash = (node) => {
                const margin = 8;
                const barRect = bar.getBoundingClientRect();
                const w = node.offsetWidth;
                const h = node.offsetHeight;
                const above = barRect.top - margin - h >= margin;
                const left = Math.min(Math.max(margin, barRect.right - w), Math.max(margin, window.innerWidth - w - margin));
                const top = Math.min(
                    Math.max(margin, above ? barRect.top - margin - h : barRect.bottom + margin),
                    Math.max(margin, window.innerHeight - h - margin)
                );
                const originX = Math.min(w, Math.max(0, barRect.left + barRect.width / 2 - left));
                node.style.left = Math.round(left) + 'px';
                node.style.top = Math.round(top) + 'px';
                node.style.transformOrigin = Math.round(originX) + 'px ' + (above ? '100%' : '0');
            };
            const showFlash = (canvas, text) => {
                closeFlash();
                const thumb = el('canvas');
                const node = setAttrs(el('div', 'flash'), { 'aria-hidden': 'true' });
                const cur = (flash = { node, thumb, timer: 0 });
                node.style.width = drawThumb(thumb, canvas) + 14 + 'px';
                node.append(thumb, el('div', 'caption', text));
                root.appendChild(node);
                placeFlash(node);
                cur.timer = setTimeout(() => {
                    node.classList.add('out');
                    // Removed when the exit animation has finished; the delay is only a failsafe (e.g. hidden tab).
                    Promise.race([
                        Promise.allSettled(node.getAnimations().map((a) => a.finished)),
                        delay(FLASH_OUT_MS + 1000)
                    ]).then(() => flash === cur && closeFlash());
                }, FLASH_IN_MS + FLASH_HOLD_MS);
            };

            let busy = false;
            const setBusy = (value) => {
                busy = value;
                shotBtn.disabled = value;
                scrollBtn.disabled = value;
                closeBtn.disabled = value;
            };
            const runCapture = async (streamPromise, full, download, clip) => {
                let canvas = null;
                try {
                    const capturedAt = new Date();
                    const shot = await grab(streamPromise, full);
                    canvas = shot.canvas;
                    const note = shot.note ? ' (' + shot.note + ')' : '';
                    if (download) {
                        const { blob, ext } = await compressImage(canvas);
                        const name = 'evidence_' + capturedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.' + ext;
                        downloadImage(blob, name);
                        setStatus('Downloaded ' + name + note);
                        showFlash(canvas, 'Downloaded ' + name);
                        return;
                    }
                    let reduced = '';
                    try {
                        const png = await compressPng(canvas);
                        if (png.scale < 1) reduced = ' (reduced to ' + Math.round(png.scale * 100) + '% to stay within 2MB)';
                        clip.resolve(png.blob);
                    } catch (e) {
                        clip.reject(e);
                    }
                    if (await clip.written) {
                        setStatus('Copied to clipboard' + reduced + '.' + note);
                        showFlash(canvas, 'Copied to clipboard');
                    } else {
                        setStatus('Copy failed: the clipboard did not accept the image. Try again, or tick "to file".', true);
                    }
                } catch (e) {
                    const name = e && e.name;
                    // The OS has not allowed this browser to record the screen; the browser has just asked for it
                    // (Firefox rejects with NotFoundError, Chrome with NotAllowedError "Permission denied by system").
                    if (name === 'NotFoundError' || (name === 'NotAllowedError' && /system/i.test(e.message))) {
                        setStatus('Need recording permission.', true);
                    } else if (name === 'NotAllowedError' || name === 'AbortError') {
                        setStatus('Capture cancelled.', true);
                    } else {
                        setStatus(e && e.cpUser ? e.message : 'Capture failed: ' + ((e && e.message) || String(e)), true);
                    }
                } finally {
                    if (clip) clip.reject(new Error('Capture did not finish.'));
                    releaseCanvas(canvas);
                    setBusy(false);
                }
            };
            const onCaptureClick = (full) => {
                if (busy) return;
                closeFlash();
                if (UNSUPPORTED) return setStatus(UNSUPPORTED, true);
                setStatus('');
                setBusy(true);
                const download = downloadBox.checked;
                const clip = download ? null : startClipboardWrite();
                const options = CAN_SHARE_TAB
                    ? {
                          video: { displaySurface: 'browser', frameRate: { max: 30 } },
                          audio: false,
                          preferCurrentTab: true,
                          selfBrowserSurface: 'include',
                          surfaceSwitching: 'exclude',
                          monitorTypeSurfaces: 'exclude'
                      }
                    : { video: { frameRate: { max: 30 } }, audio: false };
                // Must be called synchronously inside the click handler (user activation).
                const streamPromise = navigator.mediaDevices.getDisplayMedia(options);
                runCapture(streamPromise, full, download, clip);
            };
            shotBtn.addEventListener('click', () => onCaptureClick(false));
            scrollBtn.addEventListener('click', () => onCaptureClick(true));
            closeBtn.addEventListener('click', () => {
                if (busy) return;
                clearInterval(reattachTimer);
                clearTimeout(statusTimer);
                closeFlash();
                window.removeEventListener('resize', onResize);
                barSize.disconnect();
                host.remove();
            });
        };
        if (document.body) start();
        else document.addEventListener('DOMContentLoaded', start, { once: true });
    };
    const toolbarSource = toolbarMain.toString();
    const MARKER = 'data-checkout-proxy-evidence';
    const findHeaderKeys = (headers, name) => Object.keys(headers).filter((key) => key.toLowerCase() === name);
    const makeNonce = () =>
        Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    // Only scripts need the nonce: the toolbar's styles are a constructed stylesheet, which CSP does not restrict.
    // A nonce next to a bare 'unsafe-inline' would switch that off for the page's own inline scripts.
    const addNonceToPolicy = (policy, nonce) => {
        const nonceSource = "'nonce-" + nonce + "'";
        const parts = policy.split(';');
        const parsed = parts.map((part) => {
            const m = /^(\s*)([A-Za-z0-9-]+)(?:\s+([\s\S]*?))?\s*$/.exec(part);
            return m && { lead: m[1], name: m[2], sources: (m[3] || '').split(/\s+/).filter(Boolean) };
        });
        let idx = -1;
        for (const name of ['script-src-elem', 'script-src', 'default-src']) {
            if (idx < 0) idx = parsed.findIndex((p) => p && p.name.toLowerCase() === name);
        }
        if (idx < 0) return policy;
        const directive = parsed[idx];
        const lower = directive.sources.map((s) => s.toLowerCase());
        const hasHashOrNonce = lower.some((s) => /^'(nonce|sha256|sha384|sha512)-/.test(s));
        if (lower.includes("'unsafe-inline'") && !hasHashOrNonce && !lower.includes("'strict-dynamic'")) return policy;
        const sources = lower.length === 1 && lower[0] === "'none'" ? [] : directive.sources;
        parts[idx] = directive.lead + directive.name + ' ' + sources.concat(nonceSource).join(' ');
        return parts.join(';');
    };
    const addNonceToHeaderValue = (value, nonce) =>
        String(value)
            .split(',')
            .map((policy) => addNonceToPolicy(policy, nonce))
            .join(',');
    const maskProxy = (proxyUrl) => {
        if (!proxyUrl || proxyUrl === 'none') return 'none';
        return String(proxyUrl).replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#:@]*):[^/?#]*@/i, '$1:***@');
    };
    const insertBeforeLast = (html, regex, snippet) => {
        let last = null;
        let m;
        regex.lastIndex = 0;
        while ((m = regex.exec(html)) !== null) last = m;
        return last ? html.slice(0, last.index) + snippet + html.slice(last.index) : null;
    };
    const headerValue = (headers, name) => {
        const key = findHeaderKeys(headers, name)[0];
        const value = key ? headers[key] : '';
        return String((Array.isArray(value) ? value[0] : value) || '');
    };
    return (requestOptions, originalResponse) => {
        const headers = originalResponse && originalResponse.headers;
        if (!headers) return originalResponse;
        const contentType = headerValue(headers, 'content-type').split(';')[0].trim().toLowerCase();
        if (contentType !== 'text/html') return originalResponse;
        const html = originalResponse.body;
        if (typeof html !== 'string') return originalResponse;
        if (!/<html[\s>]|<body[\s>]|<!doctype\s+html/i.test(html) || html.indexOf(MARKER) >= 0) return originalResponse;
        const nonce = makeNonce();
        [
            ...findHeaderKeys(headers, 'content-security-policy'),
            ...findHeaderKeys(headers, 'content-security-policy-report-only')
        ].forEach((key) => {
            const value = headers[key];
            headers[key] = Array.isArray(value)
                ? value.map((v) => addNonceToHeaderValue(v, nonce))
                : addNonceToHeaderValue(value, nonce);
        });
        const proxy = maskProxy(requestOptions && requestOptions.proxyUrl);
        const cfg = { proxy, respondedAt: new Date().toISOString() };
        const cfgJson = JSON.stringify(cfg).replace(/</g, '\\u003c');
        const snippet = (
            '<script nonce="' +
            nonce +
            '" ' +
            MARKER +
            '>(' +
            toolbarSource +
            ')(' +
            cfgJson +
            ');</' +
            'script>'
        ).replace(/[^\x00-\x7e]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
        originalResponse.body =
            insertBeforeLast(html, /<\/body\s*>/gi, snippet) ||
            insertBeforeLast(html, /<\/html\s*>/gi, snippet) ||
            html + snippet;
        return originalResponse;
    };
};
injectEvidenceToolbarToBody.options = { useBody: true };

// ----- Generated By Tool -----
const stringifiedFunctions = {
    functions: [
        {
            name: 'overwriteCookiesInResponseHeaders',
            description:
                "/**\n * This function overwrites the Set-Cookie header in the response headers.\n *\n * @returns {function(requestOptions, originalResponse): modifiedResponse}\n * @param newCookies array of cookies. for example: ['cookie1=0000', 'cookie2=0001']\n * Give ['cookie1='] will remove Set-Cookie for cookie 'cookie1'\n * Give ['cookie1=0000'] will overwrite Set-Cookie header for 'cookie1'\n */",
            body: "newCookies=>(requestOptions,originalResponse)=>{if(!requestOptions.method||requestOptions.method.toUpperCase()==='OPTIONS')return originalResponse;const headers=originalResponse.headers;const setCookieKey=Object.keys(originalResponse.headers).find(key=>key.toLowerCase()==='set-cookie')||'Set-Cookie';let cookieArray=headers[setCookieKey]?Array.isArray(headers[setCookieKey])?[...headers[setCookieKey]]:[headers[setCookieKey]]:[];(newCookies||[]).forEach(cookie=>{if(!cookie)return;const[key,value]=cookie.split('=');const regex=new RegExp(value&&value.includes(';')?`^\\\\s*(${key}=)(.*)$`:`^\\\\s*(${key}=)([^;]*)`);for(let i=cookieArray.length-1;i>=0;i--){const oldCookie=cookieArray[i];if(regex.test(oldCookie)){if(value){cookieArray[i]=oldCookie.replace(regex,`$1${value}`)}else{cookieArray.splice(i,1)}break}}});originalResponse.headers[setCookieKey]=cookieArray;return originalResponse};",
            options: {
                useBody: false
            }
        },
        {
            name: 'overwriteCookiesInRequestHeaders',
            description:
                "/**\n * This function overwrites the Cookie header in request headers.\n * @returns {function(requestOptions): modifiedRequestOptions}\n * @param newCookies array of cookies. for example: ['cookie1=0000', 'cookie2=0001']\n * Give ['cookie1='] will remove cookie1 in Cookie header\n * Give ['cookie1=0000'] will overwrite the value of 'cookie1' in Cookie header,\n * or add 'cookie1=0000' in Cookie header in case 'cookie1' is not exist\n */",
            body: "newCookies=>requestOptions=>{if(!requestOptions.method||requestOptions.method.toUpperCase()==='OPTIONS')return requestOptions;const cookieKey=Object.keys(requestOptions.headers).find(key=>key.toLowerCase()==='cookie')||'Cookie';(newCookies||[]).forEach(cookie=>{if(!cookie)return;const[key,value]=cookie.split('=');const regex=new RegExp(`(^|;\\\\s*)${key}=[^;]*`);if(requestOptions.headers[cookieKey]){if(regex.test(requestOptions.headers[cookieKey])){requestOptions.headers[cookieKey]=requestOptions.headers[cookieKey].replace(regex,value?`$1${cookie}`:'')}else if(value){requestOptions.headers[cookieKey]=`${requestOptions.headers[cookieKey]}; ${cookie}`}}else if(value){requestOptions.headers[cookieKey]=cookie}});return requestOptions};",
            options: {
                useBody: false
            }
        },
        {
            name: 'overwriteRuleForPath',
            description:
                "/**\n * This function is for specifying proxy, target and path-prefix rewrite for designated path.\n * @returns {function(requestOptions): modifiedRequestOptions}\n * @param pathConfigMap object of path to config map. for example: {'/path1':{target:'https://a.com:443', proxyUrl:'http://proxy1.com:9300', path:'/path1/path2'}, '/path2':{path:'/'}}\n * @param defaultConfig a fallback config (only 'target'/'proxyUrl' apply; its 'path' is ignored since there is no matched prefix to replace). for example: {proxyUrl:'http://proxy3.com:9300'}\n * Give a config with 'target' to change the destination (also updates the Host header) but keep the current proxy; any path in 'target' is ignored\n * Give a config with 'path' to rewrite the matching path prefix (the first matching prefix is replaced)\n * Give a config with 'proxyUrl' to change the proxy but keep the current target; proxyUrl:null clears the proxy for that path\n * Example for hackRequest: overwriteRuleForPath({'/path1':{target:'https://a.com:443','proxyUrl':'http://proxy1.com:9300','path':'/path1/path2'}})\n */",
            body: "(pathConfigMap,defaultConfig)=>requestOptions=>{let tempPath=requestOptions.path||'/';if(!tempPath.startsWith('/')){tempPath='/'+tempPath}const entry=Object.entries(pathConfigMap).find(([key])=>tempPath.startsWith(key));const config=entry?entry[1]:defaultConfig;if(entry&&config&&config.path!=null){requestOptions.path=tempPath.replace(entry[0],config.path)}if(config&&config.target){const targetUrl=new URL(config.target);requestOptions.protocol=targetUrl.protocol.slice(0,-1);requestOptions.hostname=targetUrl.hostname;requestOptions.port=targetUrl.port||(targetUrl.protocol==='https:'?'443':'80');const isDefaultPort=requestOptions.protocol==='https'?requestOptions.port==='443':requestOptions.port==='80';requestOptions.headers.host=requestOptions.hostname+(isDefaultPort?'':':'+requestOptions.port)}if(config&&'proxyUrl'in config){requestOptions.proxyUrl=config.proxyUrl}return requestOptions};",
            options: {
                useBody: false
            }
        },
        {
            name: 'injectEvidenceToolbarToBody',
            description:
                '/**\n * This function injects a floating evidence toolbar (screenshot / scroll screenshot, response time in UTC, upstream\n * proxy label, "to file" checkbox) into an HTML page.\n * It is used by [Tools] -> [Evidence Mode] for every rule-matched text/html response, and it can also be used manually\n * in hackResponse of any rule; Evidence Mode does not add it again to a rule that already calls it.\n * A hack function may change a body only when its "useBody" option is enabled (options.useBody: true), as this one\n * has. Keep "useBody" enabled if you copy or rename it, or its change to the page is ignored. Because of it the\n * proxy reads the whole page before running the rule\'s hackResponse functions: used manually, it delays every\n * response of that rule, not only HTML pages (Evidence Mode reads HTML pages only).\n * @returns {function(requestOptions, originalResponse): modifiedResponse}\n * Takes no arguments. Responses whose Content-Type is not text/html are returned unchanged.\n * The toolbar shows the time the hack ran, i.e. when the response reached the proxy (UTC, fixed, it does not tick),\n * and the full upstream proxy (password masked).\n * The toolbar is inserted into response.body (the page text) before the last </body> of a full document; when it is\n * inserted, a per-response nonce is added to the script directive of Content-Security-Policy (only when needed) so\n * that the injected inline script is allowed to run. It needs Safari 16.4 or later (constructed stylesheets).\n * Screenshots use navigator.mediaDevices.getDisplayMedia, so the page must be https (or localhost). In Chrome/Edge\n * choose "This tab" in the share dialog. A shared window or screen works too (Firefox and Safari cannot share a tab):\n * the page is found in it by a magenta and green strip drawn across the top of the page for a moment, then cut out.\n * The screenshot buttons are never disabled up front: where screen capture is unavailable (e.g. Android, iOS before\n * 27, http pages) a click says the capture failed and why, so a desktop browser sending a phone\'s user agent can still\n * capture. When the browser first has to ask the OS for screen recording permission, the screenshot is given up\n * ("Need recording permission."): allow it, then click again.\n * With "to file" checked the screenshot is downloaded, otherwise it is copied to the clipboard; the choice is kept for\n * the current tab. Both are compressed to 2MB: the file becomes a JPEG when the PNG is too big, while the copy stays a\n * PNG (the only image type the clipboard takes) and is scaled down instead. The clipboard write starts in the click\n * itself so the browser does not ask for clipboard permission. After that a preview of the image is shown for 2\n * seconds and then fades away.\n * The captured image gets a header with the response time (UTC), user agent, proxy and the full URL.\n * The x button right of the time removes the toolbar from the page (it is injected again when the page reloads).\n * Example for hackResponse: injectEvidenceToolbarToBody()\n */',
            body: "()=>{const toolbarMain=function(cfg){const INIT_KEY='__checkoutProxyEvidenceToolbar';const UA=navigator.userAgent;if(window.top!==window||window[INIT_KEY])return;Object.defineProperty(window,INIT_KEY,{value:true,enumerable:false});const SVG_NS='http://www.w3.org/2000/svg';const POS_KEY='checkout-proxy-evidence-pos';const DOWNLOAD_KEY='checkout-proxy-evidence-download';const TRACK_ATTR='data-checkout-proxy-capture';// Firefox and Safari can share a window or a screen but never a single tab.\nconst CAN_SHARE_TAB=typeof window.mozInnerScreenX!=='number'&&!/^Apple/.test(navigator.vendor);const UNSUPPORTED=navigator.mediaDevices&&navigator.mediaDevices.getDisplayMedia?'':window.isSecureContext?'Capture failed: this browser cannot capture the screen.':'Capture failed: screen capture needs an https:// page.';const MAX_BYTES=2*1024*1024;const JPEG_QUALITIES=[1,0.95,0.9,0.85,0.8,0.6,0.4,0.2];const MAX_CANVAS_H=32000;const MAX_CANVAS_AREA=5e7;const MAX_SECTIONS=60;const MAX_HEADER_LINES=50;const FLASH_IN_MS=180;const FLASH_HOLD_MS=2000;const FLASH_OUT_MS=220;// macOS slides the shared window back into place for about 0.5s after a share picker closes, and the page\n// cannot observe it (screenY does not change), so captures of a window or screen wait this long.\nconst PICKER_SETTLE_MS=1000;const FRAME_LAG_MS=100;// A shared surface that sends no picture by then (e.g. a minimised window) is given up.\nconst PLAY_WAIT_MS=10000;// Height (CSS px) of each colour of the marker strip used to find the page in a shared window or screen.\nconst MARK_PX=12;const MAX_BLEND_ROWS=3;const EASE_OUT='cubic-bezier(0.23,1,0.32,1)';const proxyText=cfg.proxy;const responseTimeText=cfg.respondedAt.slice(0,19).replace('T',' ')+' UTC';const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));const userError=message=>Object.assign(new Error(message),{cpUser:true});const setAttrs=(node,attrs)=>{Object.keys(attrs).forEach(k=>node.setAttribute(k,attrs[k]));return node};const el=(tag,className,...children)=>{const node=document.createElement(tag);if(className)node.className=className;node.append(...children);return node};const icon=(width,height,shapes)=>{const svg=setAttrs(document.createElementNS(SVG_NS,'svg'),{viewBox:'0 0 24 24',width,height,fill:'none',stroke:'currentColor','stroke-width':2,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false'});shapes.forEach(([tag,attrs])=>svg.appendChild(setAttrs(document.createElementNS(SVG_NS,tag),attrs)));return svg};const session=(key,value)=>{try{return value===undefined?window.sessionStorage.getItem(key):window.sessionStorage.setItem(key,value)}catch(e){return null;// sessionStorage unavailable (sandboxed / disabled)\n}};const releaseCanvas=canvas=>{if(canvas){canvas.width=0;canvas.height=0}};const makeCanvas=(width,height)=>{const canvas=el('canvas');canvas.width=width;canvas.height=height;const ctx=canvas.getContext('2d');if(!ctx||canvas.width!==width||canvas.height!==height){releaseCanvas(canvas);throw userError('The image is too large for a canvas in this browser.')}return{canvas,ctx}};const CSS=['*{box-sizing:border-box}','.bar,.flash{-webkit-backdrop-filter:blur(14px) saturate(160%);backdrop-filter:blur(14px) saturate(160%);','border:1px solid rgba(255,255,255,.18);border-radius:12px;color:#f3f4f6;','box-shadow:0 8px 24px rgba(0,0,0,.28),0 1px 2px rgba(0,0,0,.2);','font:12px/1.35 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif}','.bar{display:flex;align-items:center;gap:6px;padding:6px 10px 6px 6px;background:rgba(28,31,36,0.5);','cursor:default;user-select:none;-webkit-user-select:none;touch-action:none}','.bar.dragging{cursor:grabbing}','.grip{display:flex;align-items:center;justify-content:center;width:12px;height:28px;color:rgba(255,255,255,.5)}','button{appearance:none;margin:0;padding:0;border:0;width:28px;height:28px;','border-radius:50%;display:inline-flex;align-items:center;justify-content:center;flex:none;','color:inherit;font:inherit;cursor:pointer;transition:background-color .15s ease}','button,.mode{background:rgba(255,255,255,.1)}','@media (hover:hover){button:hover,.mode:hover{background:rgba(255,255,255,.22)}','.close:not([disabled]):hover{background:rgba(239,68,68,.6)}}','@media (prefers-reduced-motion:no-preference){','button{transition:background-color .15s ease,transform .1s ease}button:active{transform:scale(.96)}}','button:focus-visible,.mode input:focus-visible{outline:2px solid #8ab4ff;outline-offset:2px}','button[disabled]{opacity:.45;cursor:default;transform:none}','.controls{display:flex;flex-direction:column;align-items:stretch;gap:5px;flex:none}','.shots{display:flex;justify-content:center;gap:6px}','.mode{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:22px;padding:0 5px;','border-radius:11px;cursor:pointer;white-space:nowrap;font-size:11px;transition:background-color .15s ease}','.mode input{margin:0;width:12px;height:12px;flex:none;accent-color:#8ab4ff;color-scheme:dark;cursor:pointer}','.strip{position:fixed;left:0;right:0;top:0;height:'+MARK_PX*2+'px;border-top:'+MARK_PX+'px solid #f0f;','background:#0f0;visibility:visible;pointer-events:none;forced-color-adjust:none}','.info{display:flex;flex-direction:column;min-width:0;max-width:200px;margin-left:4px}','.head{display:flex;justify-content:space-between;align-items:flex-start;gap:6px}','.clock{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;white-space:nowrap;line-height:16px}','.close{width:16px;height:16px}','.proxy{color:rgba(243,244,246,.75);white-space:normal;word-break:break-all}','.status{font-size:11px;color:#c7d2fe;white-space:normal;overflow-wrap:anywhere}','.status.err{color:#fca5a5}','.status:empty{display:none}','.flash{position:fixed;left:0;top:0;display:flex;flex-direction:column;gap:6px;padding:6px;','background:rgba(28,31,36,0.85);pointer-events:none;animation:cp-in '+FLASH_IN_MS+'ms '+EASE_OUT+' both}','.flash.out{animation:cp-out '+FLASH_OUT_MS+'ms '+EASE_OUT+' both}','.flash canvas{display:block;border-radius:7px;background:#fff}','.caption{padding:0 2px 1px;font-weight:600;overflow-wrap:anywhere}','@keyframes cp-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}','@keyframes cp-out{from{opacity:1;transform:none}to{opacity:0;transform:scale(.92)}}','@keyframes cp-fade-in{from{opacity:0}to{opacity:1}}','@keyframes cp-fade-out{from{opacity:1}to{opacity:0}}','@media (prefers-reduced-motion:reduce){.flash{animation-name:cp-fade-in}.flash.out{animation-name:cp-fade-out}}'].join('');const start=()=>{const host=document.createElement('checkout-proxy-evidence');const setHost=(name,value)=>host.style.setProperty(name,value,'important');host.style.cssText='all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;'+'right:16px!important;bottom:16px!important';const root=host.attachShadow({mode:'closed'});const sheet=new CSSStyleSheet;sheet.replaceSync(CSS);root.adoptedStyleSheets=[sheet];const makeButton=(label,svg,className)=>setAttrs(el('button',className,svg),{type:'button','aria-label':label,title:label});const shotBtn=makeButton('Screenshot (visible area)',icon(16,16,[['path',{d:'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z'}],['circle',{cx:12,cy:13,r:3}]]));const scrollBtn=makeButton('Scroll screenshot (full page)',icon(16,16,[['rect',{x:6,y:2,width:12,height:20,rx:2}],['path',{d:'M12 7v8'}],['path',{d:'M9 12l3 3 3-3'}]]));const closeBtn=makeButton('Remove the toolbar from this page',icon(10,10,[['path',{d:'M7 7l10 10M17 7L7 17','stroke-width':3}]]),'close');const downloadBox=setAttrs(el('input'),{type:'checkbox'});downloadBox.checked=session(DOWNLOAD_KEY)==='1';downloadBox.addEventListener('change',()=>session(DOWNLOAD_KEY,downloadBox.checked?'1':'0'));const modeLabel=setAttrs(el('label','mode',downloadBox,'to file'),{title:'Checked: save the screenshot as a file. Unchecked: copy it to the clipboard.'});const status=setAttrs(el('div','status'),{'aria-live':'polite'});const grip=setAttrs(el('span','grip',icon(12,20,[6,12,18].flatMap(cy=>[9,15].map(cx=>['circle',{cx,cy,r:1.5,fill:'currentColor',stroke:'none'}])))),{title:'Drag to move'});const bar=setAttrs(el('div','bar',grip,el('div','controls',el('div','shots',shotBtn,scrollBtn),modeLabel),el('div','info',el('div','head',el('span','clock',responseTimeText),closeBtn),el('span','proxy','proxy: '+proxyText),status)),{role:'toolbar','aria-label':'Checkout-Proxy evidence toolbar'});root.appendChild(bar);document.documentElement.appendChild(host);let statusTimer=0;const setStatus=(text,isError)=>{clearTimeout(statusTimer);status.textContent=text||'';status.className=isError?'status err':'status';if(text&&!isError){statusTimer=setTimeout(()=>{if(!busy)status.textContent=''},8000)}};const setHostVisible=visible=>setHost('visibility',visible?'visible':'hidden');let positioned=false;const applyPos=(left,top)=>{const rect=host.getBoundingClientRect();positioned=true;setHost('right','auto');setHost('bottom','auto');setHost('left',Math.round(Math.min(Math.max(0,left),Math.max(0,window.innerWidth-rect.width)))+'px');setHost('top',Math.round(Math.min(Math.max(0,top),Math.max(0,window.innerHeight-rect.height)))+'px')};try{const saved=JSON.parse(session(POS_KEY)||'null');if(saved&&isFinite(saved.left)&&isFinite(saved.top))applyPos(saved.left,saved.top)}catch(e){positioned=false}let drag=null;bar.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('button,label,input'))return;const rect=host.getBoundingClientRect();bar.setPointerCapture(e.pointerId);drag={dx:e.clientX-rect.left,dy:e.clientY-rect.top};bar.classList.add('dragging');e.preventDefault()});bar.addEventListener('pointermove',e=>{if(drag&&bar.hasPointerCapture(e.pointerId))applyPos(e.clientX-drag.dx,e.clientY-drag.dy)});// Fires however the capture ends: pointerup, pointercancel, or the browser taking the pointer away.\nbar.addEventListener('lostpointercapture',()=>{if(!drag)return;drag=null;bar.classList.remove('dragging');const rect=host.getBoundingClientRect();session(POS_KEY,JSON.stringify({left:rect.left,top:rect.top}))});const onResize=()=>{if(!positioned)return;const rect=host.getBoundingClientRect();applyPos(rect.left,rect.top)};window.addEventListener('resize',onResize);// A long status message makes the bar taller: keep a moved toolbar inside the window then too.\nconst barSize=new ResizeObserver(onResize);barSize.observe(bar);let reattachLeft=3;const reattachTimer=setInterval(()=>{if(!host.isConnected&&document.documentElement&&reattachLeft>0){reattachLeft--;document.documentElement.appendChild(host)}if(reattachLeft<=0)clearInterval(reattachTimer)},1000);const wrapText=(ctx,text,maxWidth)=>{const s=String(text);const lines=[];let from=0;while(from<s.length&&lines.length<MAX_HEADER_LINES){let lo=from+1;let hi=s.length;while(lo<hi){const mid=lo+hi+1>>1;if(ctx.measureText(s.slice(from,mid)).width<=maxWidth)lo=mid;else hi=mid-1}let end=lo;let next=lo;const space=end<s.length?s.lastIndexOf(' ',end):-1;if(space>from){end=space;next=space+1}lines.push(s.slice(from,end));from=next}if(from<s.length)lines.push('… (+'+(s.length-from)+' chars)');return lines.length?lines:['']};const layoutHeader=width=>{const f=Math.max(1,width/Math.max(1,window.innerWidth));const padding=15*f;const lineHeight=18*f;const font='bold '+Math.round(14*f)+'px Arial, sans-serif';const scratch=makeCanvas(1,1);const items=[];let y=22*f;scratch.ctx.font=font;[['Response time: ',responseTimeText],['UserAgent: ',UA],['Proxy: ',proxyText],['URL: ',String(location.href)]].forEach(([label,value],n)=>{if(n>0)y+=4*f;const labelWidth=scratch.ctx.measureText(label).width;wrapText(scratch.ctx,value,Math.max(50,width-padding*2-labelWidth)).forEach((line,i)=>{items.push({text:i?line:label+line,x:i?padding+labelWidth:padding,y});y+=lineHeight})});releaseCanvas(scratch.canvas);return{height:Math.ceil(y-lineHeight+10*f),items,f,font}};const drawHeader=(ctx,width,layout)=>{ctx.fillStyle='#f8f9fa';ctx.fillRect(0,0,width,layout.height);ctx.strokeStyle='#dee2e6';ctx.lineWidth=2*layout.f;ctx.beginPath();ctx.moveTo(0,layout.height);ctx.lineTo(width,layout.height);ctx.stroke();ctx.textBaseline='alphabetic';ctx.font=layout.font;ctx.fillStyle='#212529';layout.items.forEach(item=>ctx.fillText(item.text,item.x,item.y))};const raf2=()=>new Promise(resolve=>{requestAnimationFrame(()=>requestAnimationFrame(resolve));setTimeout(resolve,300)});// A static page produces no new frames (Safari and window / screen captures send one only when something\n// changes), so a capture cannot simply wait for the next frame. Instead `at` keeps when the newest frame\n// arrived and `changed()` when the toolbar's last change to the page (scroll, strip, hiding) was painted.\nconst watchFrames=video=>{const frames={at:0,paintedAt:0,handle:0};const onFrame=now=>{frames.at=now;frames.handle=video.requestVideoFrameCallback(onFrame)};frames.handle=video.requestVideoFrameCallback(onFrame);frames.stop=()=>video.cancelVideoFrameCallback(frames.handle);frames.changed=async()=>{await raf2();frames.paintedAt=performance.now()};return frames};// Waits for a frame newer than the last painted change, and FRAME_LAG_MS after that paint so a frame captured\n// just before it is superseded; returns at once when one already arrived. Gives up after 700ms.\nconst freshFrame=async frames=>{const until=performance.now()+700;while(performance.now()<until&&(frames.at<=frames.paintedAt||performance.now()<frames.paintedAt+FRAME_LAG_MS)){await delay(16)}};const waitForTabSize=async(video,track)=>{const startAt=Date.now();let stable=0;while(track.readyState!=='ended'&&Date.now()-startAt<1500){const ratio=window.innerWidth/Math.max(1,window.innerHeight);const vw=video.videoWidth;const vh=video.videoHeight;stable=vw>0&&vh>0&&Math.abs(vw/vh-ratio)/ratio<0.03?stable+1:0;if(stable>=3)return;await delay(50)}};const isMagenta=(d,i)=>d[i]>=180&&d[i+2]>=180&&d[i+1]<=110;const isGreen=(d,i)=>d[i+1]>=180&&d[i]<=150&&d[i+2]<=150;const readFrame=(video,sx,sy,sw,sh,dw,dh)=>{const c=makeCanvas(dw,dh);try{c.ctx.imageSmoothingEnabled=false;c.ctx.drawImage(video,sx,sy,sw,sh,0,0,dw,dh);return c.ctx.getImageData(0,0,dw,dh).data}finally{releaseCanvas(c.canvas)}};// Finds the marker strip in the current frame: where magenta turns green (the strip's middle edge),\n// and how far that magenta row reaches left and right. Null when the strip is not in the frame.\n// A capture scaled down from the screen (a window shared at one pixel per point) blurs that edge over a\n// few rows of mixed colour, so up to MAX_BLEND_ROWS such rows may lie between the magenta and the green.\nconst findStrip=video=>{const fw=video.videoWidth;const fh=video.videoHeight;const cw=Math.min(fw,960);const ch=Math.max(1,Math.round(fh*cw/fw));const d=readFrame(video,0,0,fw,fh,cw,ch);const onStrip=(y,x)=>{const i=(y*cw+x)*4;if(!isMagenta(d,i))return false;for(let k=1;k<=MAX_BLEND_ROWS+1;k++)if(isGreen(d,i+cw*4*k))return true;return false};let bestY=-1;let bestN=0;for(let y=0;y+MAX_BLEND_ROWS+1<ch;y++){let n=0;for(let x=0;x<cw;x++)if(onStrip(y,x))n++;if(n>bestN){bestN=n;bestY=y}}if(bestN<16)return null;// Something may cover part of the strip (Firefox puts its \"sharing your screen\" panel over the top of\n// the screen): the strip is measured through the middle of its longest uncovered piece, and its ends\n// are its outermost magenta-over-green pixels.\nlet run=[0,0];for(let x=0,start=-1;x<=cw;x++){const hit=x<cw&&onStrip(bestY,x);if(hit&&start<0)start=x;if(!hit&&start>=0){if(x-start>run[1]-run[0])run=[start,x];start=-1}}const x=Math.min(fw-1,Math.round((run[0]+run[1])/2*(fw/cw)));const col=readFrame(video,x,0,1,fh,1,fh);const from=Math.max(1,Math.floor(bestY*fh/ch)-2);const to=Math.min(fh-1,Math.ceil((bestY+MAX_BLEND_ROWS+2)*fh/ch)+2);let top=-1;let firstGreen=-1;for(let y=from;y<=to&&firstGreen<0;y++){if(!isGreen(col,y*4))continue;for(let k=1;k<=MAX_BLEND_ROWS+1&&y-k>=0;k++){if(isMagenta(col,(y-k)*4)){top=y-k;firstGreen=y;break}}}if(firstGreen<0)return null;let magenta=0;while(top-magenta>=0&&isMagenta(col,(top-magenta)*4))magenta++;let green=0;while(firstGreen+green<fh&&isGreen(col,(firstGreen+green)*4))green++;const gap=firstGreen-top;const rows=readFrame(video,0,top,fw,gap+1,fw,gap+1);let left=x;let right=x;for(let i=0;i<fw;i++){if(isMagenta(rows,i*4)&&isGreen(rows,(gap*fw+i)*4)){left=Math.min(left,i);right=Math.max(right,i)}}// The edge lies in the middle of the mixed rows, and each band owns half of them. Either band can run\n// on into same-coloured surroundings, so the thinner one is the strip's thickness.\nconst blend=gap-1;return{left,right,edge:top+1+blend/2,fw,fh,thickness:Math.min(magenta,green)+blend/2}};// Unless \"This tab\" was shared, the frame shows more than the page: it is found by a strip drawn across its\n// top (magenta over green) for a moment. The magenta-to-green edge is used, not the strip's top, because\n// Safari may tint its own toolbar with the colour at the top of the page.\nconst locatePage=async(video,frames,check)=>{const vv=window.visualViewport;if(vv&&vv.width<document.documentElement.clientWidth-1){throw userError('Zoom the page back out to its normal size before taking a screenshot.')}const strip=el('div','strip');root.appendChild(strip);const cssW=strip.getBoundingClientRect().width;// A covered end makes the strip look shorter: its width must give the same scale as its thickness.\nconst whole=s=>s&&Math.abs(s.thickness*cssW/(MARK_PX*(s.right-s.left+1))-1)<0.25?s:null;let found=null;try{await frames.changed();const startAt=Date.now();for(let last=null,tries=0;!found&&Date.now()-startAt<6000;tries++){if(tries)await delay(100);await freshFrame(frames);check();const next=whole(findStrip(video));if(next&&last&&['left','right','edge'].every(k=>next[k]===last[k]))found=next;last=next}}finally{strip.remove()}const notShared='This page is not fully inside what was shared: share this window (or the screen showing it) and keep the page fully visible.';if(!found||cssW<1)throw userError(notShared);const scale=(found.right-found.left+1)/cssW;const sx=found.left;const sy=Math.round(found.edge-MARK_PX*scale);const iw=window.innerWidth;const ih=window.innerHeight;const sw=Math.min(found.fw-sx,Math.round(iw*scale));const sh=Math.min(found.fh-sy,Math.round(ih*scale));if(sy<0||sw<iw*scale*0.9||sh<ih*scale*0.9)throw userError(notShared);await frames.changed();const goneAt=Date.now();while(Date.now()-goneAt<1500){await freshFrame(frames);check();if(!findStrip(video))break;await delay(50)}return{sx,sy,sw,sh,fw:found.fw,fh:found.fh,iw,ih}};const setTracked=(records,node,props)=>{records.push({node,saved:props.map(([name])=>[name,node.style.getPropertyValue(name),node.style.getPropertyPriority(name)])});node.setAttribute(TRACK_ATTR,'');props.forEach(([name,value,priority])=>node.style.setProperty(name,value,priority||''))};const restoreTracked=records=>{records.reverse().forEach(({node,saved})=>{saved.forEach(([name,value,priority])=>{if(value)node.style.setProperty(name,value,priority);else node.style.removeProperty(name)});node.removeAttribute(TRACK_ATTR)});records.length=0};const OPEN_OVERFLOW=[['overflow-x','visible'],['overflow-y','visible'],['max-height','none']];const docHeight=()=>Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);// Expands an inner scroll container so the whole content becomes reachable with window scrolling.\n// Returns the height (CSS px) to capture.\nconst expandForCapture=records=>{const docH=docHeight();if(docH>window.innerHeight*1.2)return docH;let best=null;for(const node of document.querySelectorAll('*')){if(node===host||best&&node.scrollHeight<=best.scrollHeight)continue;const oy=getComputedStyle(node).overflowY;if(oy!=='scroll'&&oy!=='auto'||node.scrollHeight<=node.clientHeight+1)continue;if(node.scrollHeight<=window.innerHeight*0.8)continue;const rr=node.getBoundingClientRect();if(rr.width<window.innerWidth*0.3||rr.height<window.innerHeight*0.3)continue;if(rr.bottom>0&&rr.top<window.innerHeight)best=node}if(best&&best.scrollHeight<=best.clientHeight*4){const bestTop=best.getBoundingClientRect().top+window.scrollY;let maxChildBottom=bestTop+best.clientHeight;for(const child of best.children){maxChildBottom=Math.max(maxChildBottom,child.getBoundingClientRect().bottom+window.scrollY)}const contentHeight=Math.ceil(maxChildBottom+20);setTracked(records,best,OPEN_OVERFLOW.concat([['height',Math.min(best.scrollHeight,contentHeight-bestTop)+'px']]));for(let parent=best.parentElement;parent&&parent!==document.documentElement;parent=parent.parentElement){if(['hidden','scroll','auto'].includes(getComputedStyle(parent).overflowY)){setTracked(records,parent,OPEN_OVERFLOW.concat([['height','auto']]))}}return contentHeight}return docH};// After the first section: hide fixed/sticky elements, also those re-created later by SPA renders.\nconst hideFixedElements=state=>{const hide=node=>{if(node.nodeType!==1||node===host||node.hasAttribute(TRACK_ATTR))return;if(['fixed','sticky'].includes(getComputedStyle(node).position)){setTracked(state.records,node,[['opacity','0','important'],['pointer-events','none','important']])}};document.querySelectorAll('*').forEach(hide);state.observer=new MutationObserver(mutations=>mutations.forEach(m=>m.addedNodes.forEach(node=>{hide(node);if(node.querySelectorAll)node.querySelectorAll('*').forEach(hide)})));state.observer.observe(document.documentElement,{childList:true,subtree:true})};const captureVisible=async(video,frames,check,pageArea)=>{await freshFrame(frames);check();const area=pageArea(video);const layout=layoutHeader(area.sw);const out=makeCanvas(area.sw,layout.height+area.sh);try{out.ctx.fillStyle='#ffffff';out.ctx.fillRect(0,0,area.sw,layout.height+area.sh);out.ctx.drawImage(video,area.sx,area.sy,area.sw,area.sh,0,layout.height,area.sw,area.sh);drawHeader(out.ctx,area.sw,layout)}catch(e){releaseCanvas(out.canvas);throw e}return{canvas:out.canvas,note:''}};const captureFull=async(video,frames,check,pageArea)=>{const docEl=document.documentElement;const state={records:[],observer:null,x:window.scrollX,y:window.scrollY,sbValue:docEl.style.getPropertyValue('scroll-behavior'),sbPriority:docEl.style.getPropertyPriority('scroll-behavior')};let out=null;try{// Makes every window.scrollTo below instant, whatever the page's own scroll-behavior is.\ndocEl.style.setProperty('scroll-behavior','auto','important');let pageH=expandForCapture(state.records);const vh=window.innerHeight;let sections=Math.max(1,Math.ceil(pageH/vh));const truncated=sections>MAX_SECTIONS;if(truncated){sections=MAX_SECTIONS;pageH=sections*vh}const moved=window.scrollX!==0||window.scrollY!==0||state.records.length>0;window.scrollTo(0,0);if(moved){await frames.changed();await delay(400)}await freshFrame(frames);check();const area=pageArea(video);const fw=area.sw;const fh=area.sh;const fs=fh/vh;const fullH=Math.max(1,Math.round(pageH*fs));let scale=Math.min(1,MAX_CANVAS_H/fullH,Math.sqrt(MAX_CANVAS_AREA/(fw*fullH)));let width=Math.max(1,Math.round(fw*scale));let layout=layoutHeader(width);for(let k=0;k<4;k++){const next=Math.min(1,(MAX_CANVAS_H-layout.height)/fullH,(MAX_CANVAS_AREA/width-layout.height)/fullH);if(next>=scale)break;scale=next;width=Math.max(1,Math.round(fw*scale));layout=layoutHeader(width)}const imageH=Math.max(1,Math.min(Math.round(fullH*scale),MAX_CANVAS_H-layout.height,Math.floor(MAX_CANVAS_AREA/width)-layout.height));out=makeCanvas(width,layout.height+imageH);const ctx=out.ctx;ctx.fillStyle='#ffffff';ctx.fillRect(0,0,width,layout.height+imageH);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';for(let i=0;i<sections;i++){const targetY=i*vh;if(i>0){if(i===1)hideFixedElements(state);window.scrollTo(0,targetY);await frames.changed();await delay(200);await freshFrame(frames);check()}// The browser clamps the last scroll at the page end, so skip the overlapping part.\nconst offset=Math.max(0,targetY-window.scrollY);if(i>0&&offset>=vh)break;const srcCss=Math.min(vh-offset,pageH-targetY);const sy=offset*fs;const sh=Math.min(fh-sy,srcCss*fs);if(srcCss<=0||sh<=0)break;const dy=layout.height+Math.round(targetY*fs*scale);ctx.drawImage(video,area.sx,area.sy+sy,fw,sh,0,dy,width,Math.ceil(sh*scale))}drawHeader(ctx,width,layout);const notes=[];if(truncated)notes.push('first '+MAX_SECTIONS+' screens only');if(scale<1)notes.push('scaled to '+Math.round(scale*100)+'%');const result={canvas:out.canvas,note:notes.join(', ')};out=null;return result}finally{if(out)releaseCanvas(out.canvas);if(state.observer)state.observer.disconnect();restoreTracked(state.records);window.scrollTo(state.x,state.y);if(state.sbValue)docEl.style.setProperty('scroll-behavior',state.sbValue,state.sbPriority);else docEl.style.removeProperty('scroll-behavior')}};const grab=async(streamPromise,full)=>{let stream=null;let video=null;let frames=null;try{stream=await streamPromise;const track=stream.getVideoTracks()[0];const isTab=track.getSettings().displaySurface==='browser';let located=null;const pageArea=v=>{const fw=v.videoWidth;const fh=v.videoHeight;if(!located)return{sx:0,sy:0,sw:fw,sh:fh};if(fw!==located.fw||fh!==located.fh){throw userError('The shared screen changed size during the capture: try again.')}return located};const check=()=>{if(track.readyState==='ended')throw userError('Capture stopped: screen sharing ended.');if(located&&(window.innerWidth!==located.iw||window.innerHeight!==located.ih)){throw userError('The page was resized during the capture: try again.')}};video=el('video');video.muted=true;video.style.cssText='position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';root.appendChild(video);video.srcObject=stream;await Promise.race([video.play(),delay(PLAY_WAIT_MS)]);if(!video.videoWidth)throw userError('No frame was received from the screen capture.');frames=watchFrames(video);setHostVisible(false);await frames.changed();check();if(isTab)await waitForTabSize(video,track);else await delay(PICKER_SETTLE_MS);check();if(!isTab)located=await locatePage(video,frames,check);return await(full?captureFull:captureVisible)(video,frames,check,pageArea)}finally{if(stream)stream.getTracks().forEach(t=>t.stop());if(frames)frames.stop();if(video){video.srcObject=null;video.remove()}setHostVisible(true)}};const encode=(canvas,type,quality)=>new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('Image encoding failed')),type,quality));// PNG when it is small enough, otherwise JPEG at the first quality of JPEG_QUALITIES that is.\nconst compressImage=async canvas=>{try{const png=await encode(canvas,'image/png');if(png.size<=MAX_BYTES)return{blob:png,ext:'png'}}catch(e){// fall through to lossy\n}let blob=null;for(const quality of JPEG_QUALITIES){blob=await encode(canvas,'image/jpeg',quality);if(blob.size<=MAX_BYTES)break}return{blob,ext:'jpg'}};// The clipboard takes only PNG, so a copy is kept within MAX_BYTES by lowering its resolution.\nconst compressPng=async canvas=>{let blob=await encode(canvas,'image/png');let scale=1;for(let i=0;i<8&&blob.size>MAX_BYTES;i++){scale*=Math.min(0.9,Math.sqrt(MAX_BYTES/blob.size)*0.95);const small=makeCanvas(Math.max(1,Math.round(canvas.width*scale)),Math.max(1,Math.round(canvas.height*scale)));try{small.ctx.imageSmoothingQuality='high';small.ctx.drawImage(canvas,0,0,small.canvas.width,small.canvas.height);blob=await encode(small.canvas,'image/png')}finally{releaseCanvas(small.canvas)}}return{blob,scale}};// The clipboard write is started inside the click, while the click still counts as a user\n// gesture; it receives the PNG once the capture is done. Writing only after a long capture\n// makes Chrome ask for clipboard permission.\nconst startClipboardWrite=()=>{const clip={};const png=new Promise((resolve,reject)=>Object.assign(clip,{resolve,reject}));png.catch(()=>undefined);try{clip.written=navigator.clipboard.write([new ClipboardItem({'image/png':png})]).then(()=>true,()=>false)}catch(e){clip.written=Promise.resolve(false)}return clip};const downloadImage=(blob,name)=>{const url=URL.createObjectURL(blob);const a=el('a');a.href=url;a.download=name;a.style.display='none';root.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)};let flash=null;const closeFlash=()=>{if(!flash)return;clearTimeout(flash.timer);flash.node.remove();releaseCanvas(flash.thumb);flash=null};const drawThumb=(thumb,canvas)=>{const dpr=Math.min(2,window.devicePixelRatio||1);const cssW=Math.max(1,Math.min(320,window.innerWidth-40,canvas.width));const fullH=canvas.height*cssW/canvas.width;const cssH=Math.max(1,Math.min(fullH,Math.floor(window.innerHeight*0.5)));thumb.width=Math.max(1,Math.round(cssW*dpr));thumb.height=Math.max(1,Math.round(cssH*dpr));thumb.style.width=Math.round(cssW)+'px';thumb.style.height=Math.round(cssH)+'px';const tctx=thumb.getContext('2d');tctx.imageSmoothingQuality='high';const sh=Math.max(1,Math.round(canvas.height*cssH/fullH));tctx.drawImage(canvas,0,0,canvas.width,sh,0,0,thumb.width,thumb.height);if(cssH<fullH){const fadeH=Math.min(thumb.height,Math.round(36*dpr));const fade=tctx.createLinearGradient(0,thumb.height-fadeH,0,thumb.height);fade.addColorStop(0,'rgba(28,31,36,0)');fade.addColorStop(1,'rgba(28,31,36,0.85)');tctx.fillStyle=fade;tctx.fillRect(0,thumb.height-fadeH,thumb.width,fadeH)}return Math.round(cssW)};const placeFlash=node=>{const margin=8;const barRect=bar.getBoundingClientRect();const w=node.offsetWidth;const h=node.offsetHeight;const above=barRect.top-margin-h>=margin;const left=Math.min(Math.max(margin,barRect.right-w),Math.max(margin,window.innerWidth-w-margin));const top=Math.min(Math.max(margin,above?barRect.top-margin-h:barRect.bottom+margin),Math.max(margin,window.innerHeight-h-margin));const originX=Math.min(w,Math.max(0,barRect.left+barRect.width/2-left));node.style.left=Math.round(left)+'px';node.style.top=Math.round(top)+'px';node.style.transformOrigin=Math.round(originX)+'px '+(above?'100%':'0')};const showFlash=(canvas,text)=>{closeFlash();const thumb=el('canvas');const node=setAttrs(el('div','flash'),{'aria-hidden':'true'});const cur=flash={node,thumb,timer:0};node.style.width=drawThumb(thumb,canvas)+14+'px';node.append(thumb,el('div','caption',text));root.appendChild(node);placeFlash(node);cur.timer=setTimeout(()=>{node.classList.add('out');// Removed when the exit animation has finished; the delay is only a failsafe (e.g. hidden tab).\nPromise.race([Promise.allSettled(node.getAnimations().map(a=>a.finished)),delay(FLASH_OUT_MS+1000)]).then(()=>flash===cur&&closeFlash())},FLASH_IN_MS+FLASH_HOLD_MS)};let busy=false;const setBusy=value=>{busy=value;shotBtn.disabled=value;scrollBtn.disabled=value;closeBtn.disabled=value};const runCapture=async(streamPromise,full,download,clip)=>{let canvas=null;try{const capturedAt=new Date;const shot=await grab(streamPromise,full);canvas=shot.canvas;const note=shot.note?' ('+shot.note+')':'';if(download){const{blob,ext}=await compressImage(canvas);const name='evidence_'+capturedAt.toISOString().replace(/[:.]/g,'-').slice(0,19)+'.'+ext;downloadImage(blob,name);setStatus('Downloaded '+name+note);showFlash(canvas,'Downloaded '+name);return}let reduced='';try{const png=await compressPng(canvas);if(png.scale<1)reduced=' (reduced to '+Math.round(png.scale*100)+'% to stay within 2MB)';clip.resolve(png.blob)}catch(e){clip.reject(e)}if(await clip.written){setStatus('Copied to clipboard'+reduced+'.'+note);showFlash(canvas,'Copied to clipboard')}else{setStatus('Copy failed: the clipboard did not accept the image. Try again, or tick \"to file\".',true)}}catch(e){const name=e&&e.name;// The OS has not allowed this browser to record the screen; the browser has just asked for it\n// (Firefox rejects with NotFoundError, Chrome with NotAllowedError \"Permission denied by system\").\nif(name==='NotFoundError'||name==='NotAllowedError'&&/system/i.test(e.message)){setStatus('Need recording permission.',true)}else if(name==='NotAllowedError'||name==='AbortError'){setStatus('Capture cancelled.',true)}else{setStatus(e&&e.cpUser?e.message:'Capture failed: '+(e&&e.message||String(e)),true)}}finally{if(clip)clip.reject(new Error('Capture did not finish.'));releaseCanvas(canvas);setBusy(false)}};const onCaptureClick=full=>{if(busy)return;closeFlash();if(UNSUPPORTED)return setStatus(UNSUPPORTED,true);setStatus('');setBusy(true);const download=downloadBox.checked;const clip=download?null:startClipboardWrite();const options=CAN_SHARE_TAB?{video:{displaySurface:'browser',frameRate:{max:30}},audio:false,preferCurrentTab:true,selfBrowserSurface:'include',surfaceSwitching:'exclude',monitorTypeSurfaces:'exclude'}:{video:{frameRate:{max:30}},audio:false};// Must be called synchronously inside the click handler (user activation).\nconst streamPromise=navigator.mediaDevices.getDisplayMedia(options);runCapture(streamPromise,full,download,clip)};shotBtn.addEventListener('click',()=>onCaptureClick(false));scrollBtn.addEventListener('click',()=>onCaptureClick(true));closeBtn.addEventListener('click',()=>{if(busy)return;clearInterval(reattachTimer);clearTimeout(statusTimer);closeFlash();window.removeEventListener('resize',onResize);barSize.disconnect();host.remove()})};if(document.body)start();else document.addEventListener('DOMContentLoaded',start,{once:true})};const toolbarSource=toolbarMain.toString();const MARKER='data-checkout-proxy-evidence';const findHeaderKeys=(headers,name)=>Object.keys(headers).filter(key=>key.toLowerCase()===name);const makeNonce=()=>Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');// Only scripts need the nonce: the toolbar's styles are a constructed stylesheet, which CSP does not restrict.\n// A nonce next to a bare 'unsafe-inline' would switch that off for the page's own inline scripts.\nconst addNonceToPolicy=(policy,nonce)=>{const nonceSource='\\'nonce-'+nonce+'\\'';const parts=policy.split(';');const parsed=parts.map(part=>{const m=/^(\\s*)([A-Za-z0-9-]+)(?:\\s+([\\s\\S]*?))?\\s*$/.exec(part);return m&&{lead:m[1],name:m[2],sources:(m[3]||'').split(/\\s+/).filter(Boolean)}});let idx=-1;for(const name of['script-src-elem','script-src','default-src']){if(idx<0)idx=parsed.findIndex(p=>p&&p.name.toLowerCase()===name)}if(idx<0)return policy;const directive=parsed[idx];const lower=directive.sources.map(s=>s.toLowerCase());const hasHashOrNonce=lower.some(s=>/^'(nonce|sha256|sha384|sha512)-/.test(s));if(lower.includes('\\'unsafe-inline\\'')&&!hasHashOrNonce&&!lower.includes('\\'strict-dynamic\\''))return policy;const sources=lower.length===1&&lower[0]==='\\'none\\''?[]:directive.sources;parts[idx]=directive.lead+directive.name+' '+sources.concat(nonceSource).join(' ');return parts.join(';')};const addNonceToHeaderValue=(value,nonce)=>String(value).split(',').map(policy=>addNonceToPolicy(policy,nonce)).join(',');const maskProxy=proxyUrl=>{if(!proxyUrl||proxyUrl==='none')return'none';return String(proxyUrl).replace(/^([a-z][a-z0-9+.-]*:\\/\\/[^/?#:@]*):[^/?#]*@/i,'$1:***@')};const insertBeforeLast=(html,regex,snippet)=>{let last=null;let m;regex.lastIndex=0;while((m=regex.exec(html))!==null)last=m;return last?html.slice(0,last.index)+snippet+html.slice(last.index):null};const headerValue=(headers,name)=>{const key=findHeaderKeys(headers,name)[0];const value=key?headers[key]:'';return String((Array.isArray(value)?value[0]:value)||'')};return(requestOptions,originalResponse)=>{const headers=originalResponse&&originalResponse.headers;if(!headers)return originalResponse;const contentType=headerValue(headers,'content-type').split(';')[0].trim().toLowerCase();if(contentType!=='text/html')return originalResponse;const html=originalResponse.body;if(typeof html!=='string')return originalResponse;if(!/<html[\\s>]|<body[\\s>]|<!doctype\\s+html/i.test(html)||html.indexOf(MARKER)>=0)return originalResponse;const nonce=makeNonce();[...findHeaderKeys(headers,'content-security-policy'),...findHeaderKeys(headers,'content-security-policy-report-only')].forEach(key=>{const value=headers[key];headers[key]=Array.isArray(value)?value.map(v=>addNonceToHeaderValue(v,nonce)):addNonceToHeaderValue(value,nonce)});const proxy=maskProxy(requestOptions&&requestOptions.proxyUrl);const cfg={proxy,respondedAt:(new Date).toISOString()};const cfgJson=JSON.stringify(cfg).replace(/</g,'\\\\u003c');const snippet=('<script nonce=\"'+nonce+'\" '+MARKER+'>('+toolbarSource+')('+cfgJson+');</'+'script>').replace(/[^\\x00-\\x7e]/g,c=>'\\\\u'+('000'+c.charCodeAt(0).toString(16)).slice(-4));originalResponse.body=insertBeforeLast(html,/<\\/body\\s*>/gi,snippet)||insertBeforeLast(html,/<\\/html\\s*>/gi,snippet)||html+snippet;return originalResponse}};",
            options: {
                useBody: true
            }
        }
    ]
};
