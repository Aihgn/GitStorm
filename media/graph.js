// @ts-check
// Runs in the webview. Also require()-able from node for the pure-function
// self-checks, hence the guards around every browser-only global.

const ROW_H = 26;
const LANE_W = 14;
const OVERSCAN = 15;
const COLORS = ['#e05252', '#52a7e0', '#6cc24a', '#e0a852', '#a06ce0', '#52e0c4', '#e052a7', '#8a9199'];

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const ESC_RE = /[&<>"']/g;

const TIME_UNITS = [
    [60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']
];

function timeAgo(unixSeconds) {
    if (!unixSeconds) { return ''; }
    const s = Math.floor(Date.now() / 1000) - unixSeconds;
    if (s < 60) { return 'just now'; }
    let value = Math.floor(s / 60);
    let name = 'minute';
    for (let i = 0; i < TIME_UNITS.length; i++) {
        const div = /** @type {number} */ (TIME_UNITS[i][0]);
        name = /** @type {string} */ (TIME_UNITS[i][1]);
        if (value < div) { break; }
        value = Math.floor(value / div);
    }
    return `${value} ${name}${value === 1 ? '' : 's'} ago`;
}

/**
 * Assign each commit a lane and work out which lines to draw through its row.
 * `lanes[i]` holds the hash that lane i is currently waiting to draw.
 *
 * `lanes` is carried in and mutated so a later page of commits continues the
 * lanes the previous page left open: laying out a page at a time then gives the
 * same rows as laying out the whole history at once.
 */
function layout(commits, lanes = []) {
    const n = commits.length;
    const rows = new Array(n);

    for (let idx = 0; idx < n; idx++) {
        const c = commits[idx];
        const hash = c.hash;
        const laneLen = lanes.length;

        let lane = -1;
        let firstNull = -1;
        const mergesIn = [];

        for (let i = 0; i < laneLen; i++) {
            const h = lanes[i];
            if (h === hash) {
                if (lane < 0) {
                    lane = i;
                } else {
                    // Extra lanes waiting on this same commit collapse into `lane`.
                    mergesIn.push(i);
                    lanes[i] = null;
                }
            } else if (h === null && firstNull < 0) {
                firstNull = i;
            }
        }

        const hasTop = lane >= 0;
        if (!hasTop) {
            lane = firstNull >= 0 ? firstNull : laneLen;
            lanes[lane] = hash;
        }

        const passThrough = [];
        const curLen = lanes.length;
        for (let i = 0; i < curLen; i++) {
            if (lanes[i] !== null && i !== lane) { passThrough.push(i); }
        }

        const parents = c.parents;
        const pLen = parents.length;
        const parentLanes = [];

        if (pLen === 0) {
            lanes[lane] = null;
        } else {
            lanes[lane] = parents[0];
            for (let pi = 1; pi < pLen; pi++) {
                const p = parents[pi];
                let j = -1;
                let free = -1;
                const lLen = lanes.length;
                for (let k = 0; k < lLen; k++) {
                    if (lanes[k] === p) { j = k; break; }
                    if (lanes[k] === null && free < 0) { free = k; }
                }
                if (j < 0) {
                    j = free >= 0 ? free : lLen;
                    lanes[j] = p;
                }
                if (j !== lane) { parentLanes.push(j); }
            }
        }

        rows[idx] = {
            commit: c,
            lane,
            hasTop,
            hasBottom: pLen > 0,
            mergesIn,
            parentLanes,
            passThrough,
            width: lanes.length
        };
    }
    return rows;
}

/** Visible slice `[start, end)` for virtual scrolling with overscan. */
function visibleRange(scrollTop, clientHeight, totalCount, rowH = ROW_H, overscan = OVERSCAN) {
    if (totalCount <= 0) { return { start: 0, end: 0 }; }
    const viewH = clientHeight > 0 ? clientHeight : 600;
    const first = Math.floor(Math.max(0, scrollTop) / rowH);
    const count = Math.ceil(viewH / rowH) + 1;
    const start = Math.max(0, first - overscan);
    const end = Math.min(totalCount, first + count + overscan);
    return { start, end };
}

const cx = i => i * LANE_W + LANE_W / 2;
const color = i => COLORS[i % COLORS.length];

function rowSvg(row, maxLanes) {
    const w = maxLanes * LANE_W;
    const mid = ROW_H / 2;
    const x = cx(row.lane);
    let s = `<svg width="${w}" height="${ROW_H}" class="lanes">`;
    const pt = row.passThrough;
    for (let k = 0; k < pt.length; k++) {
        const i = pt[k];
        const px = cx(i);
        s += `<line x1="${px}" y1="0" x2="${px}" y2="${ROW_H}" stroke="${color(i)}" stroke-width="2"/>`;
    }
    if (row.hasTop) {
        s += `<line x1="${x}" y1="0" x2="${x}" y2="${mid}" stroke="${color(row.lane)}" stroke-width="2"/>`;
    }
    if (row.hasBottom) {
        s += `<line x1="${x}" y1="${mid}" x2="${x}" y2="${ROW_H}" stroke="${color(row.lane)}" stroke-width="2"/>`;
    }
    const mi = row.mergesIn;
    for (let k = 0; k < mi.length; k++) {
        const i = mi[k];
        const px = cx(i);
        s += `<path d="M ${px} 0 C ${px} ${mid}, ${x} 0, ${x} ${mid}" fill="none" stroke="${color(i)}" stroke-width="2"/>`;
    }
    const pl = row.parentLanes;
    for (let k = 0; k < pl.length; k++) {
        const i = pl[k];
        const px = cx(i);
        s += `<path d="M ${x} ${mid} C ${x} ${ROW_H}, ${px} ${mid}, ${px} ${ROW_H}" fill="none" stroke="${color(i)}" stroke-width="2"/>`;
    }
    s += `<circle cx="${x}" cy="${mid}" r="4" fill="${color(row.lane)}"/>`;
    return s + '</svg>';
}

function esc(s) {
    const str = String(s);
    return ESC_RE.test(str) ? str.replace(ESC_RE, c => ESC_MAP[c]) : str;
}

function refChips(refs) {
    if (!refs || refs.length === 0) { return ''; }
    let out = '';
    for (let i = 0; i < refs.length; i++) {
        const r = refs[i];
        const isTag = r.startsWith('tag: ');
        const cls = isTag ? 'tag' : r === 'HEAD' ? 'head' : 'branch';
        out += `<span class="ref ${cls}">${esc(isTag ? r.slice(5) : r)}</span>`;
    }
    return out;
}

/** Context-menu entries for a commit row. `sep` draws a divider above. */
function commitMenu(commit) {
    const isMerge = commit.parents.length > 1;
    return [
        { action: 'showChanges', label: 'Show Commit Changes' },
        { action: 'compare', label: 'Compare with Working Tree' },
        { action: 'checkout', label: 'Checkout Commit (detached)', sep: true },
        { action: 'branch', label: 'New Branch from Here…' },
        { action: 'tag', label: 'New Tag…' },
        { action: 'reword', label: 'Edit Commit Message…', sep: true },
        { action: 'cherryPick', label: 'Cherry-Pick' },
        { action: 'revert', label: isMerge ? 'Revert Merge (keep first parent)' : 'Revert' },
        { action: 'drop', label: 'Drop Commit…', danger: true },
        { action: 'resetSoft', label: 'Reset Branch Here — Soft', sep: true },
        { action: 'resetMixed', label: 'Reset Branch Here — Mixed' },
        { action: 'resetHard', label: 'Reset Branch Here — Hard', danger: true },
        { action: 'copyHash', label: 'Copy Hash', sep: true },
        { action: 'copyMessage', label: 'Copy Message' }
    ];
}

/** Context-menu entries when more than one commit is selected. */
function multiMenu(count) {
    const items = [
        { action: 'squash', label: `Squash ${count} Commits into One…` },
        { action: 'drop', label: `Drop ${count} Commits…`, danger: true }
    ];
    if (count === 2) {
        items.push({ action: 'compareCommits', label: 'Compare Selected Commits', sep: true });
    }
    items.push({ action: 'copyHashes', label: 'Copy Hashes', sep: true });
    return items;
}

/** Context-menu entries for one changed file in the detail pane. */
function fileMenu(status) {
    return [
        { action: 'openDiff', label: 'Open Diff' },
        { action: 'openWorking', label: 'Open File in Editor' },
        {
            action: 'openAtCommit',
            // A deleted file has no content at this commit, only at its parent.
            label: status === 'D' ? 'Open File Before Deletion' : 'Open File at This Commit'
        },
        {
            action: 'restoreFile',
            label: status === 'D' ? 'Restore File Before Deletion…' : 'Restore File to This Revision…',
            sep: true
        },
        { action: 'fileHistory', label: 'Show File History', sep: true },
        { action: 'copyPath', label: 'Copy Path' }
    ];
}

/**
 * Height for the first of two stacked panes while dragging the divider between
 * them. `start` is the top of the pair, `extent` their combined height.
 */
function paneSize(pos, start, extent, min = 56, minOther = 56) {
    return Math.max(min, Math.min(pos - start, extent - minOther));
}

/**
 * Next selection after a click. `index` is the clicked row, `anchor` the row a
 * shift-range extends from. Ctrl/Cmd toggles one row, shift takes a range, a
 * plain click replaces the selection. Returns indices in row order.
 */
function nextSelection(indices, anchor, index, modifiers) {
    if (modifiers.shift && anchor !== null) {
        const [from, to] = anchor <= index ? [anchor, index] : [index, anchor];
        const range = [];
        for (let i = from; i <= to; i++) { range.push(i); }
        return { indices: range, anchor };
    }
    if (modifiers.toggle) {
        const next = indices.includes(index)
            ? indices.filter(i => i !== index)
            : [...indices, index].sort((a, b) => a - b);
        // Deselecting everything would leave nothing to act on; keep the click.
        return next.length ? { indices: next, anchor: index } : { indices: [index], anchor: index };
    }
    return { indices: [index], anchor: index };
}

const STATUS_LABEL = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange' };

/**
 * Size for the detail pane while dragging the splitter. `vertical` means the
 * panes are stacked, so the pane is sized by height instead of width. Both the
 * pane and the log keep a minimum, and the pane's minimum wins in a container
 * too small to honour both.
 */
function splitSize(vertical, pos, extent) {
    const [min, minOther] = vertical ? [70, 140] : [180, 260];
    return {
        prop: vertical ? 'height' : 'width',
        clear: vertical ? 'width' : 'height',
        px: Math.max(min, Math.min(extent - pos, extent - minOther))
    };
}

if (typeof module !== 'undefined') {
    module.exports = {
        layout, esc, refChips, commitMenu, multiMenu, fileMenu,
        nextSelection, splitSize, paneSize, visibleRange, timeAgo
    };
}

if (typeof acquireVsCodeApi !== 'undefined') {
    const vscode = acquireVsCodeApi();
    const $ = id => document.getElementById(id);
    const graphEl = $('graph');
    const viewportEl = $('viewport') || (() => {
        const vp = document.createElement('div');
        vp.id = 'viewport';
        const r = document.createElement('div');
        r.id = 'rows';
        vp.appendChild(r);
        graphEl.insertBefore(vp, $('more'));
        return vp;
    })();
    const rowsEl = $('rows');
    const filterEl = $('filter');
    const searchModeEl = $('searchMode');
    const searchBtnEl = $('searchBtn');
    const firstParentEl = $('firstParent');
    const scopeEl = $('scope');
    const countEl = $('count');
    const branchEl = $('branch');
    const mainEl = $('main');
    const detailEl = $('detail');
    const metaEl = $('dmeta');
    const filesEl = $('dfiles');
    const menuEl = $('ctxmenu');
    const moreEl = $('more');
    const splitterEl = $('splitter');
    const dSplitterEl = $('dsplitter');

    let commits = [];
    let rows = [];
    let searchText = [];
    let hashToIndex = new Map();
    /** Filtered commit indices, or null when no local filter is active. */
    let filtered = null;
    /** Lane state carried between pages so appended rows line up. */
    let laneState = [];
    let maxLanes = 1;
    let hasMore = false;
    let loading = false;
    let serverSearchActive = false;
    let headHash = null;
    /** Indices into `commits`, in row order. */
    let selection = [];
    let selectionSet = new Set();
    let anchor = null;
    let detail = null;
    /** Hash the extension asked us to select, still waiting on its page. */
    let pendingReveal = null;

    // Virtual scroll window cache
    let renderedStart = -1;
    let renderedEnd = -1;
    let renderedLanes = -1;
    let scrollRaf = 0;
    let filterTimer = 0;

    // Active menu callback (single delegated click listener)
    let menuCallback = null;

    const post = (type, payload) => vscode.postMessage({ type, ...payload });
    const selectedHashes = () => selection.map(i => commits[i]?.hash).filter(Boolean);
    const visibleLength = () => (filtered ? filtered.length : commits.length);
    const commitIndexAt = visPos => (filtered ? filtered[visPos] : visPos);

    function setSelection(indices, nextAnchor) {
        selection = indices;
        selectionSet = new Set(indices);
        anchor = nextAnchor;
    }

    /** Binary search `commitIdx` in sorted `filtered` array, or direct identity. */
    function visualPosOf(commitIdx) {
        if (!filtered) { return commitIdx; }
        let lo = 0;
        let hi = filtered.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const v = filtered[mid];
            if (v === commitIdx) { return mid; }
            if (v < commitIdx) { lo = mid + 1; } else { hi = mid - 1; }
        }
        return -1;
    }

    // ------------------------------------------------------------- virtual DOM

    function resetGraph() {
        commits = [];
        rows = [];
        searchText = [];
        hashToIndex.clear();
        filtered = null;
        laneState = [];
        maxLanes = 1;
        hasMore = false;
        loading = false;
        renderedStart = -1;
        renderedEnd = -1;
        renderedLanes = -1;
        viewportEl.style.height = '0px';
        rowsEl.innerHTML = '';
        rowsEl.style.transform = 'translateY(0px)';
        graphEl.scrollTop = 0;
    }

    function renderRowHtml(index) {
        const row = rows[index];
        const c = row.commit;
        const selected = selectionSet.has(index) ? ' selected' : '';
        const isHead = headHash && c.hash === headHash ? ' head-row' : '';
        const ago = c.ago !== undefined ? c.ago : timeAgo(c.date);
        return (
            `<div class="row${selected}${isHead}" data-index="${index}" data-hash="${c.hash}">` +
            rowSvg(row, maxLanes) +
            `<span class="subject">${refChips(c.refs)}${esc(c.subject)}</span>` +
            `<span class="author">${esc(c.author)}</span>` +
            `<span class="ago">${esc(ago)}</span>` +
            `<span class="hash" title="Click to copy">${c.hash.substring(0, 8)}</span>` +
            '</div>'
        );
    }

    function renderVirtual(force = false) {
        const total = visibleLength();
        viewportEl.style.height = `${total * ROW_H}px`;

        if (total === 0) {
            if (renderedEnd !== 0) {
                rowsEl.innerHTML = '';
                rowsEl.style.transform = 'translateY(0px)';
                renderedStart = 0;
                renderedEnd = 0;
                renderedLanes = maxLanes;
            }
            return;
        }

        const { start, end } = visibleRange(graphEl.scrollTop, graphEl.clientHeight, total);
        if (!force && start === renderedStart && end === renderedEnd && maxLanes === renderedLanes) {
            return;
        }

        renderedStart = start;
        renderedEnd = end;
        renderedLanes = maxLanes;

        const parts = new Array(end - start);
        for (let v = start; v < end; v++) {
            parts[v - start] = renderRowHtml(commitIndexAt(v));
        }
        rowsEl.style.transform = `translateY(${start * ROW_H}px)`;
        rowsEl.innerHTML = parts.join('');
    }

    function markSelected() {
        const children = rowsEl.children;
        for (let i = 0; i < children.length; i++) {
            const el = /** @type {HTMLElement} */ (children[i]);
            const idx = Number(el.dataset.index);
            el.classList.toggle('selected', selectionSet.has(idx));
        }
    }

    function ensureVisible(commitIdx, center = false) {
        const vPos = visualPosOf(commitIdx);
        if (vPos < 0) { return; }
        const rowTop = vPos * ROW_H;
        const rowBottom = rowTop + ROW_H;
        const viewTop = graphEl.scrollTop;
        const viewH = graphEl.clientHeight || 600;
        const viewBottom = viewTop + viewH;

        if (center) {
            graphEl.scrollTop = Math.max(0, rowTop - Math.floor(viewH / 2) + Math.floor(ROW_H / 2));
            renderVirtual(true);
        } else if (rowTop < viewTop) {
            graphEl.scrollTop = rowTop;
            renderVirtual(true);
        } else if (rowBottom > viewBottom) {
            graphEl.scrollTop = Math.max(0, rowBottom - viewH);
            renderVirtual(true);
        }
    }

    /**
     * Ingest one page into memory and update the virtual viewport.
     * DOM work is strictly O(visible rows), never O(total commits).
     */
    function appendCommits(page) {
        const start = commits.length;
        const newRows = layout(page, laneState);
        const prevMaxLanes = maxLanes;

        for (let i = 0; i < page.length; i++) {
            const c = page[i];
            const idx = start + i;
            commits.push(c);
            rows.push(newRows[i]);
            hashToIndex.set(c.hash, idx);
            searchText.push(`${c.subject} ${c.author} ${c.hash}`.toLowerCase());
            if (newRows[i].width > maxLanes) {
                maxLanes = Math.min(newRows[i].width, 20);
            }
        }
        if (maxLanes !== prevMaxLanes || start === 0) {
            graphEl.style.setProperty('--lane-width', `${maxLanes * LANE_W}px`);
        }

        const q = localQuery();
        if (q) {
            if (!filtered) { filtered = []; }
            for (let i = start; i < commits.length; i++) {
                if (searchText[i].includes(q)) { filtered.push(i); }
            }
        }

        updateCount();
        renderVirtual(true);
    }

    // ---------------------------------------------------------------- paging

    function requestMore() {
        if (loading || !hasMore) { return; }
        loading = true;
        updateFooter();
        post('loadMore', {});
    }

    function updateFooter() {
        moreEl.classList.toggle('clickable', hasMore && !loading);
        moreEl.textContent = loading
            ? 'Loading more commits…'
            : hasMore
                ? `${commits.length} commits loaded — scroll or click to load more`
                : commits.length
                    ? `end of history — ${commits.length} commits`
                    : serverSearchActive
                        ? 'no commits matched your search'
                        : '';
    }

    /**
     * Select a commit asked for from outside (a blame annotation or HEAD button).
     * It may sit past the loaded pages, so keep paging until it turns up.
     */
    function tryReveal() {
        if (pendingReveal === null) { return; }
        const i = hashToIndex.get(pendingReveal);
        if (i === undefined) {
            if (hasMore) {
                countEl.textContent = `looking for ${pendingReveal.substring(0, 8)}…`;
                requestMore();
            } else {
                countEl.textContent = `${pendingReveal.substring(0, 8)} is not in this view`;
                pendingReveal = null;
            }
            return;
        }
        pendingReveal = null;
        if (!serverSearchActive && filterEl.value) {
            filterEl.value = '';
            applyLocalFilter();
        }
        selectAt(i, {});
        ensureVisible(i, true);
    }

    moreEl.addEventListener('click', requestMore);
    graphEl.addEventListener('scroll', () => {
        if (!scrollRaf) {
            scrollRaf = requestAnimationFrame(() => {
                scrollRaf = 0;
                renderVirtual(false);
                if (graphEl.scrollTop + graphEl.clientHeight >= graphEl.scrollHeight - 400) {
                    requestMore();
                }
            });
        }
    }, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => renderVirtual(false)).observe(graphEl);
    }

    // ---------------------------------------------------- delegated graph input

    function rowIndexFromEvent(e) {
        const rowEl = /** @type {HTMLElement | null} */ (e.target.closest('.row'));
        if (!rowEl) { return -1; }
        return Number(rowEl.dataset.index);
    }

    graphEl.addEventListener('click', e => {
        const index = rowIndexFromEvent(e);
        if (index < 0) { return; }
        graphEl.focus({ preventScroll: true });
        selectAt(index, { toggle: e.ctrlKey || e.metaKey, shift: e.shiftKey });
        if (e.target.classList.contains('hash') && commits[index]) {
            post('action', { action: 'copyHash', hash: commits[index].hash });
        }
    });

    graphEl.addEventListener('dblclick', e => {
        const index = rowIndexFromEvent(e);
        if (index >= 0 && commits[index]) {
            post('action', { action: 'showChanges', hash: commits[index].hash });
        }
    });

    graphEl.addEventListener('contextmenu', e => {
        const index = rowIndexFromEvent(e);
        if (index < 0) { return; }
        e.preventDefault();
        if (!selectionSet.has(index)) { selectAt(index, {}); }
        openMenu(e.clientX, e.clientY);
    });

    // ------------------------------------------------------ keyboard navigation

    window.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            if (menuEl.style.display === 'block') {
                closeMenu();
                return;
            }
            if (filterEl.value || serverSearchActive) {
                filterEl.value = '';
                if (serverSearchActive) {
                    triggerServerSearch('');
                } else {
                    applyLocalFilter();
                }
                graphEl.focus({ preventScroll: true });
            }
            return;
        }

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
            e.preventDefault();
            filterEl.focus();
            filterEl.select();
            return;
        }

        // Do not hijack arrow/text keys while typing in inputs or selects.
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') { return; }

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
            const textSel = window.getSelection()?.toString();
            if (!textSel && selection.length > 0) {
                e.preventDefault();
                const hashes = selectedHashes();
                if (hashes.length === 1) {
                    post('action', { action: 'copyHash', hash: hashes[0] });
                } else if (hashes.length > 1) {
                    post('action', { action: 'copyHashes', hashes });
                }
            }
            return;
        }

        const total = visibleLength();
        if (total === 0) { return; }

        const currentVis = selection.length
            ? visualPosOf(e.shiftKey ? selection[selection.length - 1] : selection[0])
            : -1;
        const pageStep = Math.max(1, Math.floor((graphEl.clientHeight || 400) / ROW_H) - 1);

        let nextVis = -1;
        if (e.key === 'ArrowDown') {
            nextVis = currentVis < 0 ? 0 : Math.min(total - 1, currentVis + 1);
        } else if (e.key === 'ArrowUp') {
            nextVis = currentVis < 0 ? 0 : Math.max(0, currentVis - 1);
        } else if (e.key === 'PageDown') {
            nextVis = currentVis < 0 ? 0 : Math.min(total - 1, currentVis + pageStep);
        } else if (e.key === 'PageUp') {
            nextVis = currentVis < 0 ? 0 : Math.max(0, currentVis - pageStep);
        } else if (e.key === 'Home') {
            nextVis = 0;
        } else if (e.key === 'End') {
            nextVis = total - 1;
        } else if (e.key === 'Enter' && selection.length > 0) {
            e.preventDefault();
            const hashes = selectedHashes();
            if (hashes.length === 1) {
                post('action', { action: 'showChanges', hash: hashes[0] });
            } else if (hashes.length === 2) {
                post('action', { action: 'compareCommits', hashes });
            }
            return;
        } else {
            return;
        }

        e.preventDefault();
        const targetCommitIdx = commitIndexAt(nextVis);
        selectAt(targetCommitIdx, { shift: e.shiftKey });
        ensureVisible(targetCommitIdx, false);
        if (nextVis >= total - 15 && hasMore) { requestMore(); }
    });

    // --------------------------------------------------------------- selection

    function selectAt(index, modifiers) {
        const next = nextSelection(selection, anchor, index, modifiers);
        setSelection(next.indices, next.anchor);
        markSelected();
        detail = null;
        if (selection.length === 1 && commits[selection[0]]) {
            metaEl.innerHTML = '<div class="placeholder">Loading…</div>';
            filesEl.innerHTML = '';
            post('select', { hash: commits[selection[0]].hash });
        } else if (selection.length > 1) {
            renderMultiDetail();
        }
    }

    /** Keep only selections that survived a reload, and never end up with none. */
    function reconcileSelection(previousHashes) {
        const surviving = [];
        for (let i = 0; i < previousHashes.length; i++) {
            const idx = hashToIndex.get(previousHashes[i]);
            if (idx !== undefined) { surviving.push(idx); }
        }
        setSelection(surviving, surviving.length ? surviving[0] : null);
        if (!selection.length && commits.length) {
            selectAt(0, {});
        } else if (selection.length === 1) {
            markSelected();
            post('select', { hash: commits[selection[0]].hash });
        } else if (selection.length > 1) {
            markSelected();
            renderMultiDetail();
        } else {
            detail = null;
            renderDetail();
        }
    }

    // ----------------------------------------------------------- detail panel

    function renderDetail() {
        if (!detail) {
            metaEl.innerHTML = '<div class="placeholder">Select a commit.</div>';
            filesEl.innerHTML = '';
            return;
        }
        const d = detail;
        const parents = d.parents
            .map(p => `<a class="link parent" data-hash="${p}">${p.substring(0, 8)}</a>`)
            .join(' ') || '<span class="dim">none (root commit)</span>';

        metaEl.innerHTML = `
            <div class="dsubject">${refChips(d.refs)}${esc(d.subject)}</div>
            ${d.body ? `<pre class="dbody">${esc(d.body)}</pre>` : ''}
            <dl>
                <dt>Commit</dt><dd><a class="link" id="dhash">${esc(d.hash)}</a></dd>
                <dt>Author</dt><dd>${esc(d.author)} &lt;${esc(d.email)}&gt; · ${esc(d.ago)}</dd>
                ${d.committer !== d.author ? `<dt>Committer</dt><dd>${esc(d.committer)}</dd>` : ''}
                <dt>Date</dt><dd>${esc(d.dateText)}</dd>
                <dt>Parents</dt><dd>${parents}</dd>
            </dl>`;

        let totalAdd = 0;
        let totalDel = 0;
        let hasStats = false;
        for (let i = 0; i < d.files.length; i++) {
            const f = d.files[i];
            if (typeof f.additions === 'number' && typeof f.deletions === 'number') {
                totalAdd += f.additions;
                totalDel += f.deletions;
                hasStats = true;
            }
        }
        const summaryStat = hasStats
            ? ` <span class="stat"><span class="stat-add">+${totalAdd}</span> <span class="stat-del">-${totalDel}</span></span>`
            : '';

        filesEl.innerHTML =
            `<div class="fhead">${d.files.length} changed file${d.files.length === 1 ? '' : 's'}${summaryStat}</div>` +
            (d.files.length
                ? d.files.map(f => {
                    const statHtml = typeof f.additions === 'number' && typeof f.deletions === 'number'
                        ? `<span class="stat">${f.additions ? `<span class="stat-add">+${f.additions}</span>` : ''}${f.additions && f.deletions ? ' ' : ''}${f.deletions ? `<span class="stat-del">-${f.deletions}</span>` : ''}</span>`
                        : '';
                    return `
                    <div class="file" data-path="${esc(f.path)}" data-old="${esc(f.oldPath || '')}" data-status="${esc(f.status)}">
                        <span class="st st-${f.status}" title="${STATUS_LABEL[f.status] || f.status}">${f.status}</span>
                        <span class="fpath">${esc(f.oldPath ? `${f.oldPath} → ${f.path}` : f.path)}</span>
                        ${statHtml}
                    </div>`;
                }).join('')
                : '<div class="placeholder">No file changes.</div>');
    }

    // Delegated listeners for detail pane (attached once, never per-file).
    const fileArgsFromEl = el => ({
        hash: detail.hash,
        path: el.dataset.path,
        oldPath: el.dataset.old || undefined,
        status: el.dataset.status
    });
    const selectFileEl = el => {
        const prev = filesEl.querySelector('.file.selected');
        if (prev && prev !== el) { prev.classList.remove('selected'); }
        el.classList.add('selected');
    };
    filesEl.addEventListener('click', e => {
        if (!detail) { return; }
        const el = /** @type {HTMLElement | null} */ (e.target.closest('.file[data-path]'));
        if (!el) { return; }
        selectFileEl(el);
        post('openFile', fileArgsFromEl(el));
    });
    filesEl.addEventListener('contextmenu', e => {
        if (!detail) { return; }
        const el = /** @type {HTMLElement | null} */ (e.target.closest('.file[data-path]'));
        if (!el) { return; }
        e.preventDefault();
        selectFileEl(el);
        openFileContextMenu(e.clientX, e.clientY, fileArgsFromEl(el));
    });
    metaEl.addEventListener('click', e => {
        if (!detail) { return; }
        const target = /** @type {HTMLElement} */ (e.target);
        if (target.id === 'dhash') {
            post('action', { action: 'copyHash', hash: detail.hash });
            return;
        }
        const parentEl = /** @type {HTMLElement | null} */ (target.closest('.parent[data-hash]'));
        if (parentEl && parentEl.dataset.hash) {
            const idx = hashToIndex.get(parentEl.dataset.hash);
            if (idx !== undefined) {
                selectAt(idx, {});
                ensureVisible(idx, true);
            } else {
                pendingReveal = parentEl.dataset.hash;
                tryReveal();
            }
        }
    });

    /** Summary shown instead of commit details while several rows are selected. */
    function renderMultiDetail() {
        const picked = selection.map(i => commits[i]).filter(Boolean);
        const hint = picked.length === 2
            ? 'Right-click to compare these 2 commits, squash them into one, or drop them.'
            : 'Right-click to squash them into one or drop them. Squashing needs them consecutive in history, with no merge commit among them.';
        metaEl.innerHTML = `
            <div class="dsubject">${picked.length} commits selected</div>
            <p class="dim">${hint}</p>`;
        filesEl.innerHTML =
            '<div class="fhead">newest first</div>' +
            picked.map(c => `
                <div class="file">
                    <span class="st shash">${c.hash.substring(0, 7)}</span>
                    <span class="fpath ltr">${esc(c.subject)}</span>
                </div>`).join('');
    }

    // ------------------------------------------------------------ context menu

    /** Render `items` at (x, y) and post `send(action)` when one is picked. */
    function showMenu(x, y, items, send) {
        menuCallback = send;
        menuEl.innerHTML = items.map(m =>
            `<div class="mi${m.sep ? ' sep' : ''}${m.danger ? ' danger' : ''}" data-action="${m.action}">${esc(m.label)}</div>`
        ).join('');
        menuEl.style.display = 'block';
        // Keep the menu inside the viewport when opened near an edge.
        const r = menuEl.getBoundingClientRect();
        menuEl.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
        menuEl.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
    }

    menuEl.addEventListener('click', e => {
        const el = /** @type {HTMLElement | null} */ (e.target.closest('.mi[data-action]'));
        if (!el || !menuCallback) { return; }
        const cb = menuCallback;
        const act = el.dataset.action;
        closeMenu();
        cb(act);
    });

    function openMenu(x, y) {
        const hashes = selectedHashes();
        if (hashes.length === 0) { return; }
        const items = hashes.length > 1 ? multiMenu(hashes.length) : commitMenu(commits[selection[0]]);
        showMenu(x, y, items, action => post('action', { action, hash: hashes[0], hashes }));
    }

    function openFileContextMenu(x, y, file) {
        showMenu(x, y, fileMenu(file.status), action => post('fileAction', { action, ...file }));
    }

    const closeMenu = () => {
        menuEl.style.display = 'none';
        menuCallback = null;
    };
    window.addEventListener('click', closeMenu);
    window.addEventListener('blur', closeMenu);
    window.addEventListener('scroll', closeMenu, true);

    // --------------------------------------------------------- filter & search

    const localQuery = () => (serverSearchActive ? '' : filterEl.value.toLowerCase().trim());

    function updateCount() {
        const scope = hasMore ? ' loaded' : '';
        if (serverSearchActive) {
            countEl.textContent = `search: ${commits.length}${scope} commits`;
        } else if (filtered) {
            countEl.textContent = `${filtered.length} / ${commits.length}${scope}`;
        } else {
            countEl.textContent = `${commits.length}${scope} commits`;
        }
        updateFooter();
    }

    function applyLocalFilter() {
        const q = localQuery();
        if (!q) {
            filtered = null;
        } else {
            const next = [];
            for (let i = 0; i < searchText.length; i++) {
                if (searchText[i].includes(q)) { next.push(i); }
            }
            filtered = next;
        }
        graphEl.scrollTop = 0;
        updateCount();
        renderVirtual(true);
    }

    function triggerServerSearch(q) {
        const query = q.trim();
        serverSearchActive = Boolean(query);
        if (searchBtnEl) { searchBtnEl.classList.toggle('active', serverSearchActive); }
        post('search', { query, mode: searchModeEl ? searchModeEl.value : 'grep' });
    }

    filterEl.addEventListener('input', () => {
        if (serverSearchActive && !filterEl.value.trim()) {
            triggerServerSearch('');
            return;
        }
        if (serverSearchActive) { return; }
        if (filterTimer) { clearTimeout(filterTimer); }
        const delay = commits.length > 2000 ? 60 : 0;
        if (delay === 0) {
            applyLocalFilter();
        } else {
            filterTimer = setTimeout(() => {
                filterTimer = 0;
                applyLocalFilter();
            }, delay);
        }
    });

    filterEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            triggerServerSearch(filterEl.value);
        }
    });

    if (searchBtnEl) {
        searchBtnEl.addEventListener('click', () => triggerServerSearch(filterEl.value));
    }
    if (searchModeEl) {
        searchModeEl.addEventListener('change', () => {
            if (serverSearchActive && filterEl.value.trim()) {
                triggerServerSearch(filterEl.value);
            }
        });
    }
    if (firstParentEl) {
        firstParentEl.addEventListener('change', () => {
            post('firstParent', { enabled: firstParentEl.checked });
        });
    }

    scopeEl.addEventListener('change', () => post('scope', { scope: scopeEl.value }));

    document.querySelectorAll('#toolbar button[data-action]').forEach(b =>
        b.addEventListener('click', () => {
            const hashes = selectedHashes();
            post('action', { action: b.dataset.action, hash: hashes[0], hashes });
        }));

    // --------------------------------------------------------------- splitter

    let dragging = null;
    let dragVertical = false;
    let dragBox = null;
    let dragRaf = 0;
    let dragEvent = null;

    function applyDrag() {
        dragRaf = 0;
        if (!dragging || !dragEvent) { return; }
        const e = dragEvent;
        if (dragging === 'outer') {
            const { prop, clear, px } = splitSize(
                dragVertical,
                dragVertical ? e.clientY : e.clientX,
                dragVertical ? window.innerHeight : window.innerWidth
            );
            detailEl.style[clear] = '';
            detailEl.style[prop] = `${px}px`;
        } else if (dragging === 'inner' && dragBox) {
            metaEl.style.height = `${paneSize(e.clientY, dragBox.top, dragBox.height)}px`;
            metaEl.style.flex = '0 0 auto';
        }
    }

    function onDragMove(e) {
        dragEvent = e;
        if (!dragRaf) { dragRaf = requestAnimationFrame(applyDrag); }
    }

    function onDragEnd() {
        dragging = null;
        dragBox = null;
        dragEvent = null;
        if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
        window.removeEventListener('mousemove', onDragMove);
        window.removeEventListener('mouseup', onDragEnd);
    }

    function startDrag(kind, e) {
        e.preventDefault();
        dragging = kind;
        if (kind === 'outer') {
            dragVertical = getComputedStyle(mainEl).flexDirection === 'column';
        } else {
            dragBox = detailEl.getBoundingClientRect();
        }
        window.addEventListener('mousemove', onDragMove);
        window.addEventListener('mouseup', onDragEnd);
    }

    splitterEl.addEventListener('mousedown', e => startDrag('outer', e));
    dSplitterEl.addEventListener('mousedown', e => startDrag('inner', e));

    // ------------------------------------------------------------- extension

    window.addEventListener('message', e => {
        const msg = e.data;
        if (msg.type === 'commits') {
            const previous = selectedHashes();
            serverSearchActive = Boolean(msg.serverSearch);
            if (searchBtnEl) { searchBtnEl.classList.toggle('active', serverSearchActive); }
            if (msg.headHash !== undefined) { headHash = msg.headHash; }
            resetGraph();
            hasMore = !!msg.hasMore;
            appendCommits(msg.commits);
            // A rewrite (squash, reword, rebase) replaces hashes, so the previous
            // selection may no longer exist.
            reconcileSelection(previous);
            if (pendingReveal) { tryReveal(); }
        } else if (msg.type === 'commitsAppend') {
            loading = false;
            hasMore = !!msg.hasMore;
            appendCommits(msg.commits);
            tryReveal();
        } else if (msg.type === 'detail') {
            const selCommit = selection.length === 1 ? commits[selection[0]] : undefined;
            if (selCommit && msg.detail.hash === selCommit.hash) {
                detail = msg.detail;
                renderDetail();
            }
        } else if (msg.type === 'reveal') {
            pendingReveal = msg.hash;
            tryReveal();
        } else if (msg.type === 'refs') {
            const current = scopeEl.value;
            if (msg.headHash !== undefined) { headHash = msg.headHash; }
            scopeEl.innerHTML =
                '<option value="">All branches</option>' +
                msg.refs.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
            scopeEl.value = msg.scope || current || '';
            branchEl.textContent = msg.branch ? `on ${msg.branch}` : 'detached HEAD';
        } else if (msg.type === 'error') {
            countEl.textContent = msg.message;
        }
    });

    post('ready', {});
}
