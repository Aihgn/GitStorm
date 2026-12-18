import * as vscode from 'vscode';
import * as path from 'path';
import { Commit, Git, isAbortError, SearchMode } from './git';
import { notifyRepoChanged, repoChanged } from './events';
import { timeAgo } from './format';
import * as actions from './actions';

interface Message {
    type:
        | 'ready'
        | 'loadMore'
        | 'loadUntil'
        | 'select'
        | 'action'
        | 'openFile'
        | 'fileAction'
        | 'scope'
        | 'search'
        | 'firstParent';
    hash?: string;
    hashes?: string[];
    action?: string;
    path?: string;
    oldPath?: string;
    status?: string;
    scope?: string;
    query?: string;
    mode?: SearchMode;
    enabled?: boolean;
}

const VALID_SEARCH_MODES = new Set<SearchMode>(['grep', 'author', 'pickaxe', 'path']);

/** Slim commit payload for IPC: omits unused email & pre-baked ago string. */
function toWireCommit(c: Commit) {
    return {
        hash: c.hash,
        parents: c.parents,
        author: c.author,
        date: c.date,
        refs: c.refs,
        subject: c.subject
    };
}

/**
 * Everything the commit graph does, against a plain `vscode.Webview`, so the
 * same code backs the bottom panel view and the full editor tab.
 */
export class GraphController {
    private scope: string | undefined;
    private firstParent = false;
    private searchQuery: string | undefined;
    private searchMode: SearchMode = 'grep';
    /** Commits handed to the webview so far, i.e. the next page's --skip. */
    private loaded = 0;
    private headHash: string | undefined;
    private isReady = false;
    private pendingReveal: string | undefined;

    private reloadCtrl: AbortController | undefined;
    private loadMoreCtrl: AbortController | undefined;
    private detailCtrl: AbortController | undefined;

    constructor(
        private readonly extensionPath: string,
        private readonly webview: vscode.Webview,
        private readonly resolveGit: () => Promise<Git | undefined>
    ) {}

    private mediaUri(file: string): vscode.Uri {
        return this.webview.asWebviewUri(vscode.Uri.file(path.join(this.extensionPath, 'media', file)));
    }

    html(): string {
        const csp = this.webview.cspSource;
        return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp}; script-src ${csp};">
<link rel="stylesheet" href="${this.mediaUri('graph.css')}">
</head>
<body>
<div id="toolbar">
    <button data-action="refresh" title="Reload the graph">Refresh</button>
    <button data-action="jumpHead" title="Jump to HEAD commit">HEAD</button>
    <span class="sepbar"></span>
    <button data-action="fetch" title="Fetch from remotes">Fetch</button>
    <button data-action="pull" title="Pull into the current branch">Pull</button>
    <button data-action="push" title="Push the current branch">Push</button>
    <span class="sepbar"></span>
    <button data-action="newBranch" title="Create a branch at the selected commit">Branch…</button>
    <button data-action="stashPush" title="Stash working tree changes">Stash…</button>
    <button data-action="reflog" title="Open Git Reflog to inspect or recover commits">Reflog…</button>
    <span class="sepbar"></span>
    <input id="filter" type="text" placeholder="Filter loaded… (Enter = full history)">
    <select id="searchMode" title="Full-history search mode (press Enter in filter)">
        <option value="grep">Message</option>
        <option value="author">Author</option>
        <option value="pickaxe">Code (-S)</option>
        <option value="path">Path</option>
    </select>
    <button id="searchBtn" title="Search entire git history (Enter)">Search</button>
    <label class="toggle" title="Follow only the first parent on merge commits (--first-parent)">
        <input id="firstParent" type="checkbox"><span>1st parent</span>
    </label>
    <select id="scope" title="Limit the graph to one ref"><option value="">All branches</option></select>
    <span class="spacer"></span>
    <span id="branch"></span>
    <span class="sepbar"></span>
    <span id="count"></span>
</div>
<div id="main">
    <div id="graph" tabindex="0">
        <div id="viewport"><div id="rows"></div></div>
        <div id="more"></div>
    </div>
    <div id="splitter"></div>
    <div id="detail">
        <div id="dmeta" class="meta"><div class="placeholder">Select a commit.</div></div>
        <div id="dsplitter"></div>
        <div id="dfiles" class="files"></div>
    </div>
</div>
<div id="ctxmenu"></div>
<script src="${this.mediaUri('graph.js')}"></script>
</body>
</html>`;
    }

    dispose(): void {
        this.reloadCtrl?.abort();
        this.loadMoreCtrl?.abort();
        this.detailCtrl?.abort();
    }

    setScope(scope: string | undefined): void {
        this.scope = scope;
        if (this.isReady) { void this.reload(); }
    }

    private get pageSize(): number {
        const size = vscode.workspace.getConfiguration('gitstorm').get('graphPageSize', 500);
        return Math.max(50, size);
    }

    private logOptions(signal: AbortSignal) {
        return {
            firstParent: this.firstParent,
            search: this.searchQuery,
            searchMode: this.searchMode,
            signal
        };
    }

    async reload(): Promise<void> {
        this.reloadCtrl?.abort();
        this.loadMoreCtrl?.abort();
        this.loadMoreCtrl = undefined;

        const ctrl = new AbortController();
        this.reloadCtrl = ctrl;

        const git = await this.resolveGit();
        if (ctrl.signal.aborted) { return; }
        if (!git) {
            this.webview.postMessage({ type: 'error', message: 'No git repository' });
            return;
        }
        this.loaded = 0;
        try {
            const size = this.pageSize;
            const wantWt = !this.searchQuery;
            const [commits, refs, wt] = await Promise.all([
                git.log(size, this.scope, 0, this.logOptions(ctrl.signal)),
                git.refs(ctrl.signal),
                wantWt ? git.workingTreeStatus(ctrl.signal).catch(() => undefined) : Promise.resolve(undefined)
            ]);
            if (ctrl.signal.aborted) { return; }

            const currentRef = refs.find(r => r.current);
            const branch = currentRef?.name;
            this.headHash = currentRef?.hash ?? (await git.resolveCommit('HEAD', ctrl.signal));
            if (ctrl.signal.aborted) { return; }

            const showWt = Boolean(
                wt && wt.files.length > 0 && this.headHash && (!this.scope || this.scope === branch)
            );
            const workingTree = showWt && wt
                ? { staged: wt.staged, unstaged: wt.unstaged, untracked: wt.untracked, filesCount: wt.files.length }
                : null;

            this.loaded = commits.length;
            this.webview.postMessage({
                type: 'refs',
                refs: refs.map(r => r.name),
                branch,
                scope: this.scope ?? '',
                headHash: this.headHash
            });
            this.webview.postMessage({
                type: 'commits',
                commits: commits.map(toWireCommit),
                hasMore: commits.length === size,
                headHash: this.headHash,
                serverSearch: Boolean(this.searchQuery),
                workingTree
            });

            if (this.pendingReveal) {
                const target = this.pendingReveal;
                this.pendingReveal = undefined;
                this.webview.postMessage({ type: 'reveal', hash: target });
            }
        } catch (e) {
            if (isAbortError(e)) { return; }
            const message = (e as Error).message.split('\n')[0];
            this.webview.postMessage({ type: 'error', message });
            vscode.window.showErrorMessage(`Git Storm: ${message}`);
        } finally {
            if (this.reloadCtrl === ctrl) { this.reloadCtrl = undefined; }
        }
    }

    /** Next page, appended in the webview rather than replacing what is there. */
    private async loadMore(): Promise<void> {
        if (this.loadMoreCtrl) { return; }
        const ctrl = new AbortController();
        this.loadMoreCtrl = ctrl;

        const git = await this.resolveGit();
        if (!git || ctrl.signal.aborted) {
            if (this.loadMoreCtrl === ctrl) { this.loadMoreCtrl = undefined; }
            return;
        }
        try {
            const size = this.pageSize;
            const commits = await git.log(size, this.scope, this.loaded, this.logOptions(ctrl.signal));
            if (ctrl.signal.aborted) { return; }
            this.loaded += commits.length;
            this.webview.postMessage({
                type: 'commitsAppend',
                commits: commits.map(toWireCommit),
                hasMore: commits.length === size
            });
        } catch (e) {
            if (isAbortError(e)) { return; }
            const message = (e as Error).message.split('\n')[0];
            this.webview.postMessage({ type: 'commitsAppend', commits: [], hasMore: false });
            vscode.window.showErrorMessage(`Git Storm: ${message}`);
        } finally {
            if (this.loadMoreCtrl === ctrl) { this.loadMoreCtrl = undefined; }
        }
    }

    /** Fast deep reveal: jump straight to `hash` in one batch instead of paging 500 at a time. */
    private async loadUntil(hash: string): Promise<void> {
        if (this.loadMoreCtrl) { return; }
        const ctrl = new AbortController();
        this.loadMoreCtrl = ctrl;

        const git = await this.resolveGit();
        if (!git || ctrl.signal.aborted) {
            if (this.loadMoreCtrl === ctrl) { this.loadMoreCtrl = undefined; }
            return;
        }
        try {
            const dist = await git.commitDistance(hash, this.scope, ctrl.signal);
            if (ctrl.signal.aborted) { return; }
            const batch = dist === undefined
                ? this.pageSize
                : Math.min(5000, Math.max(this.pageSize, dist - this.loaded + 50));
            const commits = await git.log(batch, this.scope, this.loaded, this.logOptions(ctrl.signal));
            if (ctrl.signal.aborted) { return; }
            this.loaded += commits.length;
            this.webview.postMessage({
                type: 'commitsAppend',
                commits: commits.map(toWireCommit),
                hasMore: commits.length === batch
            });
        } catch (e) {
            if (isAbortError(e)) { return; }
            this.webview.postMessage({ type: 'commitsAppend', commits: [], hasMore: false });
        } finally {
            if (this.loadMoreCtrl === ctrl) { this.loadMoreCtrl = undefined; }
        }
    }

    private async sendDetail(hash: string): Promise<void> {
        this.detailCtrl?.abort();
        const ctrl = new AbortController();
        this.detailCtrl = ctrl;

        const git = await this.resolveGit();
        if (!git || ctrl.signal.aborted) { return; }
        try {
            if (hash === 'UNCOMMITTED') {
                const wt = await git.workingTreeStatus(ctrl.signal);
                if (ctrl.signal.aborted) { return; }
                this.webview.postMessage({
                    type: 'detail',
                    detail: {
                        hash: 'UNCOMMITTED',
                        parents: this.headHash ? [this.headHash] : [],
                        author: 'You',
                        email: '',
                        committer: 'You',
                        date: Math.floor(Date.now() / 1000),
                        committerDate: Math.floor(Date.now() / 1000),
                        refs: [],
                        subject: 'Uncommitted Changes',
                        body: `${wt.staged} staged, ${wt.unstaged} modified, ${wt.untracked} untracked`,
                        files: wt.files,
                        ago: 'working tree',
                        dateText: 'Uncommitted working tree changes',
                        isWorkingTree: true
                    }
                });
                return;
            }
            const d = await git.commitDetail(hash, ctrl.signal);
            if (ctrl.signal.aborted) { return; }
            this.webview.postMessage({
                type: 'detail',
                detail: { ...d, ago: timeAgo(d.date), dateText: new Date(d.date * 1000).toLocaleString() }
            });
        } catch (e) {
            if (isAbortError(e)) { return; }
        } finally {
            if (this.detailCtrl === ctrl) { this.detailCtrl = undefined; }
        }
    }

    async handle(msg: Message): Promise<void> {
        if (msg.type === 'ready') {
            this.isReady = true;
            return this.reload();
        }
        if (msg.type === 'loadMore') { return this.loadMore(); }
        if (msg.type === 'loadUntil' && msg.hash) { return this.loadUntil(msg.hash); }
        if (msg.type === 'select' && msg.hash) { return this.sendDetail(msg.hash); }
        if (msg.type === 'scope') {
            this.scope = msg.scope || undefined;
            return this.reload();
        }
        if (msg.type === 'firstParent') {
            this.firstParent = Boolean(msg.enabled);
            return this.reload();
        }
        if (msg.type === 'search') {
            const q = (msg.query ?? '').trim();
            const mode = msg.mode && VALID_SEARCH_MODES.has(msg.mode) ? msg.mode : 'grep';
            if (q && mode === 'grep' && /^[0-9a-f]{7,40}$/i.test(q)) {
                const git = await this.resolveGit();
                const resolved = git ? await git.resolveCommit(q) : undefined;
                if (resolved) {
                    if (this.searchQuery) {
                        this.searchQuery = undefined;
                        this.pendingReveal = resolved;
                        return this.reload();
                    }
                    this.reveal(resolved);
                    return;
                }
            }
            this.searchQuery = q || undefined;
            this.searchMode = mode;
            return this.reload();
        }

        const git = await this.resolveGit();
        if (!git) { return; }
        if ((msg.type === 'openFile' || msg.type === 'fileAction') && msg.hash && msg.path) {
            const file = {
                status: msg.status ?? 'M',
                path: msg.path,
                oldPath: msg.oldPath
            };
            if (msg.hash === 'UNCOMMITTED') {
                switch (msg.type === 'openFile' ? 'openDiff' : msg.action) {
                    case 'openDiff': return actions.openWorkingTreeDiff(git, file);
                    case 'openWorking': return actions.openWorkingFile(git, 'HEAD', file);
                    case 'fileHistory': return actions.showFileHistory(git, file);
                    case 'copyPath': return actions.copyPath(git, file);
                }
                return;
            }
            switch (msg.type === 'openFile' ? 'openDiff' : msg.action) {
                case 'openDiff': return actions.openFileDiff(git, msg.hash, file);
                case 'openWorking': return actions.openWorkingFile(git, msg.hash, file);
                case 'openAtCommit': return actions.openFileAtCommit(git, msg.hash, file);
                case 'restoreFile': return actions.restoreFile(git, msg.hash, file);
                case 'fileHistory': return actions.showFileHistory(git, file);
                case 'copyPath': return actions.copyPath(git, file);
            }
            return;
        }
        if (msg.type === 'action') { return this.onAction(git, msg.action!, msg.hash, msg.hashes ?? []); }
    }

    /** Select a commit from elsewhere in the extension (a blame annotation or HEAD button). */
    reveal(hash: string): void {
        if (!this.isReady) {
            this.pendingReveal = hash;
            return;
        }
        this.webview.postMessage({ type: 'reveal', hash });
    }

    private async onAction(git: Git, action: string, hash?: string, hashes: string[] = []): Promise<void> {
        const delegated: Record<string, string> = {
            fetch: 'git.fetch',
            pull: 'git.pull',
            push: 'git.push'
        };
        if (delegated[action]) {
            try {
                await vscode.commands.executeCommand(delegated[action]);
            } catch (e) {
                vscode.window.showErrorMessage(`Git Storm: ${(e as Error).message}`);
            }
            notifyRepoChanged();
            return;
        }

        if (action === 'refresh') { return this.reload(); }
        if (action === 'jumpHead') {
            const target = this.headHash ?? await git.resolveCommit('HEAD');
            if (target) {
                if (this.searchQuery) {
                    this.searchQuery = undefined;
                    this.pendingReveal = target;
                    await this.reload();
                } else {
                    this.reveal(target);
                }
            }
            return;
        }
        if (action === 'reflog') { return actions.showReflog(git); }
        if (action === 'stashPush') { return actions.stashPush(git); }
        if (action === 'discardAll') { return actions.discardWorkingTreeChanges(git); }
        if (action === 'undoLastCommit') { return actions.undoLastCommit(git); }
        if (action === 'squash') { return actions.squash(git, hashes); }
        if (action === 'drop') { return actions.drop(git, hashes); }
        if (action === 'compareCommits' && hashes.length === 2) {
            return actions.compareCommits(git, hashes[1], hashes[0]);
        }
        if (action === 'copyHashes') { return actions.copyHashes(hashes); }
        if (action === 'copyPatch') { return actions.copyPatch(git, hashes); }
        if (action === 'savePatch') { return actions.savePatch(git, hashes); }

        if (!hash || hash === 'UNCOMMITTED') {
            vscode.window.showInformationMessage('Select a commit first.');
            return;
        }
        switch (action) {
            case 'checkout': await actions.checkoutCommit(git, hash); return;
            case 'newBranch':
            case 'branch': await actions.branchFrom(git, hash); return;
            case 'tag': await actions.tagAt(git, hash); return;
            case 'reword': await actions.reword(git, hash); return;
            case 'fixup': await actions.fixupCommit(git, hash); return;
            case 'moveUp': await actions.moveCommit(git, hash, 'up'); return;
            case 'moveDown': await actions.moveCommit(git, hash, 'down'); return;
            case 'cherryPick': await actions.cherryPick(git, hash); return;
            case 'revert': await actions.revert(git, hash); return;
            case 'resetSoft': await actions.reset(git, hash, 'soft'); return;
            case 'resetMixed': await actions.reset(git, hash, 'mixed'); return;
            case 'resetHard': await actions.reset(git, hash, 'hard'); return;
            case 'showChanges': await actions.openCommitChanges(git, hash); return;
            case 'compare': await actions.compareWithWorkingTree(git, hash); return;
            case 'copyHash': await actions.copyHash(hash); return;
            case 'copyMessage': await actions.copyMessage(git, hash); return;
        }
    }
}

/** The commit graph as a view in the bottom panel — the primary UI. */
export class GraphViewProvider implements vscode.WebviewViewProvider {
    static readonly viewId = 'gitstorm.graphView';
    private controller: GraphController | undefined;
    private view: vscode.WebviewView | undefined;
    private pendingScope: string | undefined;
    private pendingReveal: string | undefined;
    private dirty = false;

    constructor(
        private readonly extensionPath: string,
        private readonly resolveGit: () => Promise<Git | undefined>
    ) {}

    /** False before the view is first created, and whenever the panel is hidden. */
    get visible(): boolean {
        return this.view?.visible ?? false;
    }

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.file(path.join(this.extensionPath, 'media'))]
        };
        const controller = new GraphController(this.extensionPath, view.webview, this.resolveGit);
        this.controller = controller;
        this.dirty = false;

        if (this.pendingScope !== undefined) {
            controller.setScope(this.pendingScope);
            this.pendingScope = undefined;
        }
        if (this.pendingReveal !== undefined) {
            controller.reveal(this.pendingReveal);
            this.pendingReveal = undefined;
        }

        view.webview.html = controller.html();
        const msgSub = view.webview.onDidReceiveMessage(msg => controller.handle(msg));

        const repoSub = repoChanged.event(() => {
            if (view.visible) {
                this.dirty = false;
                void controller.reload();
            } else {
                this.dirty = true;
            }
        });
        const visSub = view.onDidChangeVisibility(() => {
            if (view.visible && this.dirty) {
                this.dirty = false;
                void controller.reload();
            }
        });
        view.onDidDispose(() => {
            msgSub.dispose();
            repoSub.dispose();
            visSub.dispose();
            controller.dispose();
            if (this.view === view) { this.view = undefined; }
            if (this.controller === controller) { this.controller = undefined; }
        });
    }

    /** Scope the graph to a ref, even if the view has not been created yet. */
    setScope(scope: string | undefined): void {
        if (this.controller) {
            this.controller.setScope(scope);
        } else {
            this.pendingScope = scope;
        }
    }

    /** Focus the panel and select `hash`, queuing cleanly if the view has not initialized yet. */
    async reveal(hash: string): Promise<void> {
        if (this.controller) {
            await vscode.commands.executeCommand(`${GraphViewProvider.viewId}.focus`);
            this.controller.reveal(hash);
            return;
        }
        this.pendingReveal = hash;
        await vscode.commands.executeCommand(`${GraphViewProvider.viewId}.focus`);
        const ctrl = this.controller as GraphController | undefined;
        if (ctrl && this.pendingReveal) {
            const target = this.pendingReveal;
            this.pendingReveal = undefined;
            ctrl.reveal(target);
        }
    }
}

/** The same graph as a full editor tab, for browsing large histories. */
export class GraphPanel {
    private static current: GraphPanel | undefined;

    static show(
        extensionPath: string,
        resolveGit: () => Promise<Git | undefined>,
        scope?: string
    ): void {
        if (GraphPanel.current) {
            GraphPanel.current.panel.reveal();
            GraphPanel.current.controller.setScope(scope);
            return;
        }
        GraphPanel.current = new GraphPanel(extensionPath, resolveGit, scope);
    }

    private panel: vscode.WebviewPanel;
    private controller: GraphController;
    private dirty = false;

    private constructor(
        extensionPath: string,
        resolveGit: () => Promise<Git | undefined>,
        scope?: string
    ) {
        this.panel = vscode.window.createWebviewPanel(
            'gitstorm.graph',
            'Commit Graph',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.file(path.join(extensionPath, 'media'))]
            }
        );
        this.panel.iconPath = new vscode.ThemeIcon('git-branch');
        this.controller = new GraphController(extensionPath, this.panel.webview, resolveGit);
        if (scope !== undefined) { this.controller.setScope(scope); }
        this.panel.webview.html = this.controller.html();

        const subs = [
            this.panel.webview.onDidReceiveMessage(msg => this.controller.handle(msg)),
            repoChanged.event(() => {
                if (this.panel.visible) {
                    this.dirty = false;
                    void this.controller.reload();
                } else {
                    this.dirty = true;
                }
            }),
            this.panel.onDidChangeViewState(() => {
                if (this.panel.visible && this.dirty) {
                    this.dirty = false;
                    void this.controller.reload();
                }
            })
        ];
        this.panel.onDidDispose(() => {
            subs.forEach(s => s.dispose());
            this.controller.dispose();
            GraphPanel.current = undefined;
        });
    }
}
