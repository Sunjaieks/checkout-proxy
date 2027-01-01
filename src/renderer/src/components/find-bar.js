// Block-level elements that delimit separate text blocks during range collection so matches
// can cross inline tags (e.g. `<code>`, `<a>`) without bridging unrelated paragraphs or cells.
const BLOCK_BOUNDARY_SELECTOR =
    'p, div, li, h1, h2, h3, h4, h5, h6, pre, td, th, tr, blockquote, section, article, header, footer';

/**
 * In-page find bar shared by Request Console and Help window.
 *
 * Highlights matches non-destructively via the CSS Custom Highlight API (`CSS.highlights` +
 * DOM `Range`) so existing rich HTML tags and event listeners remain intact.
 *
 * Supports two search modes via `matchSelector`:
 * - Scoped selector (e.g. Console `.json-table td`): restricts search to leaf cells and falls
 *   back to whole-cell `.find-cell-highlight` when an unwrapped cell clips text via ellipsis.
 * - `null` (e.g. Help window): searches all text nodes across the entire `searchRoot` subtree.
 *
 * Because of the overflowing-cell fallback, `this.findMatches` can hold a mix of `Range`
 * (normal text hits) and `Element` (clipped `<td>` cells). When `showScrollbarMarks` is true,
 * a Chrome-style `<canvas>` overlays match tickmarks on the right-edge scrollbar track.
 */
export class FindBarComponent {
    constructor({
        searchRoot,
        matchSelector = '.json-table td',
        placeholder = 'Find in page...',
        accentColor = '#e67e22',
        parent = document.body,
        debounceMs = 400,
        showScrollbarMarks = false
    } = {}) {
        this.searchRoot = searchRoot;
        this.matchSelector = matchSelector;
        this.placeholder = placeholder;
        this.parent = parent;
        this.debounceMs = debounceMs;
        this.showScrollbarMarks = showScrollbarMarks;

        this.findMatches = [];
        this.currentMatchIndex = -1;
        this.findTimeout = null;
        this.needsRefresh = false;
        this.lastSearchText = '';
        this.markRatios = [];
        this.marksCanvas = null;
        this.resizeRaf = null;

        this.init(accentColor);
    }

    init(accentColor) {
        this.el = document.createElement('div');
        this.el.className = 'find-bar';
        this.el.style.setProperty('--find-accent', accentColor);
        this.el.innerHTML = `
            <input type="text" class="find-input">
            <button class="find-bar-btn find-prev">▲</button>
            <button class="find-bar-btn find-next">▼</button>
            <span class="find-bar-info"></span>
            <button class="find-bar-close">✕</button>
        `;
        this.parent.appendChild(this.el);

        this.input = this.el.querySelector('.find-input');
        // Set via DOM property rather than interpolating into `innerHTML` to avoid HTML escaping.
        this.input.placeholder = this.placeholder;
        this.prevBtn = this.el.querySelector('.find-prev');
        this.nextBtn = this.el.querySelector('.find-next');
        this.info = this.el.querySelector('.find-bar-info');
        this.closeBtn = this.el.querySelector('.find-bar-close');

        // Intentionally do not bail out on `e.isComposing`: Chromium fires the final committed
        // CJK `input` event before `compositionend` while `isComposing` is still true.
        this.input.addEventListener('input', () => {
            clearTimeout(this.findTimeout);
            this.findTimeout = setTimeout(() => this.performFind(this.input.value), this.debounceMs);
        });

        this.input.addEventListener('keydown', (e) => {
            // Ignore Enter while confirming an IME candidate so it does not jump to the next match.
            if (e.isComposing) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) this.findPrevMatch();
                else this.findNextMatch();
            } else if (e.key === 'Escape') {
                // Stop propagation so the window-level Escape listener does not see the bar as
                // already closed and dismiss the entire Console/Help window on the same keypress.
                e.stopPropagation();
                this.close();
            }
        });

        // Return focus to the input after clicking arrows so Enter / Shift+Enter keeps navigating
        // instead of re-activating the focused button.
        this.nextBtn.addEventListener('click', () => {
            this.findNextMatch();
            this.input.focus({ preventScroll: true });
        });
        this.prevBtn.addEventListener('click', () => {
            this.findPrevMatch();
            this.input.focus({ preventScroll: true });
        });
        this.closeBtn.addEventListener('click', () => this.close());

        if (this.showScrollbarMarks) {
            this.marksCanvas = document.createElement('canvas');
            this.marksCanvas.className = 'find-bar-marks';
            this.parent.appendChild(this.marksCanvas);

            // Recompute tickmark positions on resize because text reflow changes match offsets
            // and total document scrollHeight.
            window.addEventListener('resize', () => {
                if (!this.isVisible() || this.findMatches.length === 0) return;
                cancelAnimationFrame(this.resizeRaf);
                this.resizeRaf = requestAnimationFrame(() => {
                    this.markRatios = this.computeMarkRatios();
                    this.renderMarks();
                });
            });
        }
    }

    setSearchRoot(searchRoot) {
        this.searchRoot = searchRoot;
    }

    isVisible() {
        return this.el.classList.contains('visible');
    }

    open() {
        this.el.classList.add('visible');
        this.input.focus({ preventScroll: true });
        this.input.select();
        // Also re-run when `findMatches` was cleared by `close()` while the query text remained.
        if (this.input.value && (this.needsRefresh || this.findMatches.length === 0)) {
            this.performFind(this.input.value);
        }
    }

    close() {
        clearTimeout(this.findTimeout);
        cancelAnimationFrame(this.resizeRaf);
        this.el.classList.remove('visible');
        this.clearHighlights();
        this.findMatches = [];
        this.currentMatchIndex = -1;
        this.lastSearchText = '';
        this.markRatios = [];
        this.renderMarks();
        this.info.textContent = '';
    }

    clearHighlights() {
        CSS.highlights?.delete('find-highlight');
        CSS.highlights?.delete('find-highlight-current');
        this.searchRoot
            ?.querySelectorAll('.find-cell-highlight, .find-cell-highlight-current')
            .forEach((el) => el.classList.remove('find-cell-highlight', 'find-cell-highlight-current'));
    }

    performFind(searchText) {
        clearTimeout(this.findTimeout);
        this.clearHighlights();
        this.findMatches = [];
        this.currentMatchIndex = -1;
        this.needsRefresh = false;
        this.lastSearchText = searchText;
        this.markRatios = [];

        if (!searchText || !this.searchRoot) {
            this.renderMarks();
            this.info.textContent = '';
            return;
        }

        const regex = new RegExp(searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');

        if (this.matchSelector) {
            // Scoped mode (e.g. Console `.json-table td`): skip non-leaf elements and toolbar/header
            // text; highlight overflowing single-line cells as a whole so hits hidden behind `...`
            // remain visible.
            this.searchRoot.querySelectorAll(this.matchSelector).forEach((el) => {
                if (el.children.length > 0 || !el.textContent) return;
                regex.lastIndex = 0;
                if (!regex.test(el.textContent)) return;
                if (this.shouldHighlightCell(el)) {
                    el.classList.add('find-cell-highlight');
                    this.findMatches.push(el);
                } else {
                    this.findMatches.push(...this.collectTextRanges(el, regex));
                }
            });
        } else {
            this.findMatches = this.collectTextRanges(this.searchRoot, regex);
        }

        if (this.showScrollbarMarks) {
            this.markRatios = this.computeMarkRatios();
        }

        if (this.findMatches.length > 0) {
            this.currentMatchIndex = 0;
            this.updateCurrentMatch();
        } else {
            this.renderMarks();
        }

        this.updateFindInfo();
    }

    collectTextRanges(root, regex) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const segments = [];
        let fullText = '';
        let prevBlock = null;
        let node;

        while ((node = walker.nextNode())) {
            const value = node.nodeValue;
            if (!value || node.parentElement?.closest('script, style')) continue;
            const block = node.parentElement?.closest(BLOCK_BOUNDARY_SELECTOR) || root;
            // Insert a NUL sentinel at block boundaries so matches cross inline tags (e.g. `<code>`)
            // without falsely joining text across separate paragraphs, headings, or table cells.
            if (prevBlock && block !== prevBlock) fullText += '\0';
            prevBlock = block;
            const start = fullText.length;
            fullText += value;
            segments.push({ node, start, end: fullText.length });
        }

        regex.lastIndex = 0;
        const ranges = [];
        let segIdx = 0;
        let match;

        // Map each regex match `[start, end)` in `fullText` back to its start/end Text nodes via
        // a monotonic cursor (`segIdx`), allowing a single `Range` to span across inline tags.
        while ((match = regex.exec(fullText)) !== null) {
            const start = match.index;
            const end = start + match[0].length;
            while (segIdx < segments.length && segments[segIdx].end <= start) segIdx++;
            let endIdx = segIdx;
            while (endIdx < segments.length && segments[endIdx].end < end) endIdx++;
            if (!segments[segIdx] || !segments[endIdx]) break;

            const range = document.createRange();
            range.setStart(segments[segIdx].node, start - segments[segIdx].start);
            range.setEnd(segments[endIdx].node, end - segments[endIdx].start);
            ranges.push(range);
        }

        return ranges;
    }

    // Resolve the actual vertical scroll container (e.g. `body` in Help, `.json-table-container`
    // in Console, or `document.scrollingElement`) so scrolling and scrollbar marks share coordinates.
    getScrollContainer(startEl = this.searchRoot) {
        for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
            if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
                return el;
            }
        }
        return document.scrollingElement || document.documentElement;
    }

    scrollToMatch(match) {
        if (match instanceof Element) {
            // Guard `isConnected` because live table updates/clears can detach old cells before refresh.
            if (match.isConnected) match.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
        }
        const startEl = match.startContainer?.parentElement;
        if (!startEl?.isConnected) return;
        const rect = match.getBoundingClientRect();
        if (!rect.width && !rect.height) return;

        // Pan any horizontally scrollable ancestor (wide `<pre>`, `<table>`, or `.json-table-container`)
        // before centering vertically, since `Range` itself has no native `scrollIntoView`.
        for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
            if (el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) {
                const aRect = el.getBoundingClientRect();
                if (rect.left < aRect.left || rect.right > aRect.right) {
                    el.scrollLeft += rect.left - aRect.left - (aRect.width - rect.width) / 2;
                }
            }
        }

        // Center the exact `Range` rect rather than `startEl` so matches inside a tall `<pre>` or
        // multi-line wrapped cell scroll to the matched line instead of the middle of the whole block.
        const scrollEl = this.getScrollContainer(startEl);
        const r = match.getBoundingClientRect();
        const isRoot = scrollEl === document.scrollingElement || scrollEl === document.documentElement;
        if (isRoot) {
            window.scrollTo({
                top: Math.max(0, window.scrollY + r.top - (window.innerHeight - r.height) / 2),
                behavior: 'smooth'
            });
        } else {
            const sRect = scrollEl.getBoundingClientRect();
            const top = scrollEl.scrollTop + (r.top - sRect.top) - (sRect.height - r.height) / 2;
            scrollEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        }
    }

    // Cache normalized `[0, 1]` vertical positions once per search/resize so stepping with
    // Enter / Shift+Enter only repaints the canvas without repeated layout reads.
    computeMarkRatios() {
        const scrollEl = this.getScrollContainer();
        const scrollHeight = scrollEl.scrollHeight;
        if (!scrollHeight || this.findMatches.length === 0) return [];
        const isRoot = scrollEl === document.scrollingElement || scrollEl === document.documentElement;
        const scrollTop = isRoot ? window.scrollY : scrollEl.scrollTop;
        const containerTop = isRoot ? 0 : scrollEl.getBoundingClientRect().top;
        return this.findMatches.map((match) => {
            const rect = match.getBoundingClientRect();
            return Math.min(1, Math.max(0, (scrollTop + rect.top - containerTop + rect.height / 2) / scrollHeight));
        });
    }

    renderMarks() {
        if (!this.marksCanvas) return;
        if (!this.isVisible() || this.markRatios.length === 0) {
            this.marksCanvas.classList.remove('visible');
            return;
        }

        this.marksCanvas.classList.add('visible');
        const width = 12;
        const height = window.innerHeight;
        // Scale backing store by `devicePixelRatio` so 2px ticks render crisply on Retina displays.
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.round(width * dpr);
        const targetH = Math.round(height * dpr);
        if (this.marksCanvas.width !== targetW || this.marksCanvas.height !== targetH) {
            this.marksCanvas.width = targetW;
            this.marksCanvas.height = targetH;
        }

        const ctx = this.marksCanvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        // Inset 4px at top/bottom so ticks near 0% or 100% are not half-clipped; deduplicate
        // integer pixel rows when matches cluster densely, then paint the active tick on top.
        const trackHeight = Math.max(1, height - 8);
        const drawnY = new Set();
        ctx.fillStyle = '#f5b800';
        for (let i = 0; i < this.markRatios.length; i++) {
            if (i === this.currentMatchIndex) continue;
            const y = Math.round(4 + this.markRatios[i] * trackHeight);
            if (drawnY.has(y)) continue;
            drawnY.add(y);
            ctx.fillRect(1, y - 1, 10, 2);
        }

        if (this.currentMatchIndex >= 0 && this.currentMatchIndex < this.markRatios.length) {
            const curY = Math.round(4 + this.markRatios[this.currentMatchIndex] * trackHeight);
            ctx.fillStyle = '#e67e22';
            ctx.fillRect(0, curY - 1.5, 12, 3);
        }
    }

    updateCurrentMatch() {
        this.searchRoot?.querySelectorAll('.find-cell-highlight-current').forEach((el) => {
            el.classList.replace('find-cell-highlight-current', 'find-cell-highlight');
        });

        const current = this.findMatches[this.currentMatchIndex];
        if (!current) {
            CSS.highlights?.delete('find-highlight');
            CSS.highlights?.delete('find-highlight-current');
            this.renderMarks();
            return;
        }

        if (typeof CSS !== 'undefined' && CSS.highlights) {
            // `Highlight` only accepts `Range` objects (not overflowing `<td>` Elements).
            // Clear `find-highlight-current` when focusing a `<td>` so the previous `Range`
            // does not remain orange at the same time.
            const others = this.findMatches.filter((m, i) => i !== this.currentMatchIndex && m instanceof Range);
            if (others.length > 0) CSS.highlights.set('find-highlight', new Highlight(...others));
            else CSS.highlights.delete('find-highlight');

            if (current instanceof Range) CSS.highlights.set('find-highlight-current', new Highlight(current));
            else CSS.highlights.delete('find-highlight-current');
        }

        if (current instanceof Element) {
            current.classList.replace('find-cell-highlight', 'find-cell-highlight-current');
        }

        this.scrollToMatch(current);
        this.renderMarks();
    }

    updateFindInfo() {
        this.info.textContent =
            this.findMatches.length === 0
                ? this.input.value
                    ? 'No matches'
                    : ''
                : `${this.currentMatchIndex + 1} / ${this.findMatches.length}`;
    }

    findNextMatch() {
        // Re-search immediately if the table mutated (`invalidate()`) or Enter was pressed
        // before the input debounce timer fired.
        if (this.needsRefresh || this.lastSearchText !== this.input.value) {
            this.performFind(this.input.value);
            return;
        }
        if (this.findMatches.length === 0) return;
        this.currentMatchIndex = (this.currentMatchIndex + 1) % this.findMatches.length;
        this.updateCurrentMatch();
        this.updateFindInfo();
    }

    findPrevMatch() {
        if (this.needsRefresh || this.lastSearchText !== this.input.value) {
            this.performFind(this.input.value);
            return;
        }
        if (this.findMatches.length === 0) return;
        this.currentMatchIndex = (this.currentMatchIndex - 1 + this.findMatches.length) % this.findMatches.length;
        this.updateCurrentMatch();
        this.updateFindInfo();
    }

    invalidate() {
        this.needsRefresh = true;
    }

    // Only single-line cells overflowing their box (`text-overflow: ellipsis`) need whole-cell
    // tinting; wrapped cells display all text and can highlight exact ranges normally.
    shouldHighlightCell(el) {
        if (!el || el.classList.contains('wrap')) return false;
        return el.scrollWidth > el.clientWidth;
    }
}
