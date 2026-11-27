import * as vscode from 'vscode';
import * as path from 'path';
import { FileCommit, Git, isAbortError } from './git';
import { toGitUri } from './gitfs';
import { repoChanged } from './events';
import { timeAgo } from './format';

class HistoryItem extends vscode.TreeItem {
    constructor(commit: FileCommit, git: Git, filePath: string) {
        super(commit.subject, vscode.TreeItemCollapsibleState.None);
        this.description = `${commit.author}, ${timeAgo(commit.date)}`;
        this.tooltip = `${commit.hash}\n${commit.author} <${commit.email}>\n${new Date(commit.date * 1000).toLocaleString()}`;
        this.iconPath = new vscode.ThemeIcon('git-commit');
        this.command = {
            command: 'gitstorm.diffRevision',
            title: 'Diff',
            // Pass the exact path captured during `fileLogWithPaths` so opening a
            // diff never needs to re-walk the entire `--follow` history.
            arguments: [git.repoRoot, commit.hash, filePath, commit.pathAtCommit]
        };
    }
}

export class FileHistoryProvider implements vscode.TreeDataProvider<HistoryItem>, vscode.Disposable {
    private _onDidChange = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this._onDidChange.event;
    private disposables: vscode.Disposable[] = [];
    private filePath: string | undefined;
    private visible = false;
    private dirty = false;
    private inflight: AbortController | undefined;

    constructor() {
        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor(e => {
                if (e && e.document.uri.scheme === 'file' && e.document.uri.fsPath !== this.filePath) {
                    this.filePath = e.document.uri.fsPath;
                    this.requestRefresh();
                }
            }),
            repoChanged.event(() => this.requestRefresh())
        );
        this.filePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    }

    setVisible(visible: boolean): void {
        this.visible = visible;
        if (visible && this.dirty) {
            this.dirty = false;
            this._onDidChange.fire();
        }
    }

    private requestRefresh(): void {
        if (!this.visible) {
            this.dirty = true;
            return;
        }
        this.dirty = false;
        this._onDidChange.fire();
    }

    refresh(filePath?: string): void {
        if (filePath) { this.filePath = filePath; }
        this.dirty = false;
        this._onDidChange.fire();
    }

    getTreeItem(item: HistoryItem): vscode.TreeItem {
        return item;
    }

    async getChildren(item?: HistoryItem): Promise<HistoryItem[]> {
        if (item || !this.filePath) { return []; }
        if (this.inflight) { this.inflight.abort(); }
        const ctrl = new AbortController();
        this.inflight = ctrl;

        const targetPath = this.filePath;
        const root = await Git.repoRootFor(targetPath);
        if (!root || ctrl.signal.aborted) { return []; }
        const git = Git.forRoot(root);
        try {
            const commits = await git.fileLogWithPaths(targetPath, 500, ctrl.signal);
            if (ctrl.signal.aborted) { return []; }
            return commits.map(c => new HistoryItem(c, git, targetPath));
        } catch (e) {
            if (isAbortError(e)) { return []; }
            return [];
        } finally {
            if (this.inflight === ctrl) { this.inflight = undefined; }
        }
    }

    dispose(): void {
        if (this.inflight) { this.inflight.abort(); }
        this._onDidChange.dispose();
        this.disposables.forEach(d => d.dispose());
    }
}

/** Diff working file against its content at the given commit (rename-aware). */
export async function diffRevision(
    repoRoot: string,
    hash: string,
    filePath: string,
    knownRelPath?: string
): Promise<void> {
    const git = Git.forRoot(repoRoot);
    const relAtCommit = knownRelPath ?? await git.pathAt(hash, filePath);
    const left = toGitUri(repoRoot, hash, relAtCommit);
    const right = vscode.Uri.file(filePath);
    await vscode.commands.executeCommand(
        'vscode.diff', left, right,
        `${path.basename(filePath)}: ${hash.substring(0, 8)} ↔ working tree`
    );
}
