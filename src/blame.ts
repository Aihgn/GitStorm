import * as vscode from 'vscode';
import { BlameInfo, Git, isAbortError } from './git';
import { blameFileCache, BlameCacheEntry, getRepoGeneration } from './cache';
import { repoChanged } from './events';
import { timeAgo } from './format';

/** The part of BlameAnnotations this needs, kept narrow to avoid a cycle. */
export interface AnnotationState {
    isAnnotated(document: vscode.TextDocument): boolean;
    onDidToggle: vscode.Event<vscode.TextDocument>;
}

/** Clean files up to this line count are blamed once and cached for 0ms cursor movement. */
const MAX_WHOLE_FILE_BLAME_LINES = 4000;
/** Dirty buffers up to this line count also cache whole-file blame per `doc.version`. */
const MAX_DIRTY_WHOLE_FILE_BLAME_LINES = 2500;

export class InlineBlame implements vscode.Disposable {
    private decoration = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            margin: '0 0 0 3em',
            fontStyle: 'italic'
        }
    });
    private disposables: vscode.Disposable[] = [];
    private timer: NodeJS.Timeout | undefined;
    private inflight: AbortController | undefined;
    private enabled: boolean;

    constructor(private readonly annotations: AnnotationState) {
        this.enabled = vscode.workspace.getConfiguration('gitstorm').get('inlineBlame', true);
        this.disposables.push(
            vscode.window.onDidChangeTextEditorSelection(e => this.schedule(e.textEditor)),
            vscode.window.onDidChangeActiveTextEditor(e => e && this.schedule(e)),
            vscode.workspace.onDidChangeTextDocument(e => {
                const ed = vscode.window.activeTextEditor;
                if (ed && e.document === ed.document) { this.schedule(ed, true); }
            }),
            vscode.workspace.onDidCloseTextDocument(doc => {
                if (doc.uri.scheme === 'file') { blameFileCache.delete(doc.uri.fsPath); }
            }),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('gitstorm.inlineBlame')) {
                    this.enabled = vscode.workspace.getConfiguration('gitstorm').get('inlineBlame', true);
                    this.applyEnabledState();
                }
            }),
            repoChanged.event(() => {
                const ed = vscode.window.activeTextEditor;
                if (ed) { this.schedule(ed); }
            }),
            // Annotating a file already puts this line's commit on screen, so
            // clear the end-of-line copy rather than saying it twice — and stack
            // two hover cards on the same line.
            annotations.onDidToggle(doc => {
                for (const editor of vscode.window.visibleTextEditors) {
                    if (editor.document === doc) {
                        editor.setDecorations(this.decoration, []);
                        this.schedule(editor);
                    }
                }
            })
        );
        if (vscode.window.activeTextEditor) {
            this.schedule(vscode.window.activeTextEditor);
        }
    }

    private applyEnabledState(): void {
        if (!this.enabled) {
            this.cancelInflight();
            for (const ed of vscode.window.visibleTextEditors) {
                ed.setDecorations(this.decoration, []);
            }
        } else if (vscode.window.activeTextEditor) {
            this.schedule(vscode.window.activeTextEditor);
        }
    }

    toggle(): void {
        this.enabled = !this.enabled;
        this.applyEnabledState();
        vscode.workspace.getConfiguration('gitstorm').update('inlineBlame', this.enabled, true);
    }

    private cancelInflight(): void {
        if (this.inflight) {
            this.inflight.abort();
            this.inflight = undefined;
        }
    }

    private getCachedBlame(doc: vscode.TextDocument): BlameInfo[] | undefined {
        const entry = blameFileCache.get(doc.uri.fsPath) as BlameCacheEntry<BlameInfo> | undefined;
        if (entry && entry.version === doc.version && entry.generation === getRepoGeneration()) {
            return entry.lines;
        }
        return undefined;
    }

    private schedule(editor: vscode.TextEditor, isTyping = false): void {
        if (this.timer) { clearTimeout(this.timer); }
        if (!this.enabled || editor.document.uri.scheme !== 'file') { return; }
        if (this.annotations.isAnnotated(editor.document)) { return; }

        // Instant micro-debounce when whole-file blame is already cached in memory.
        const cached = !isTyping && this.getCachedBlame(editor.document);
        const delay = cached ? 35 : isTyping ? 350 : 220;
        this.timer = setTimeout(() => { void this.update(editor); }, delay);
    }

    private async update(editor: vscode.TextEditor): Promise<void> {
        if (!this.enabled || editor.document.uri.scheme !== 'file') { return; }
        if (this.annotations.isAnnotated(editor.document)) { return; }

        const doc = editor.document;
        const line = editor.selection.active.line;
        if (line < 0 || line >= doc.lineCount) { return; }

        this.cancelInflight();

        // Fast path: O(1) memory hit for clean files already blamed.
        const cachedLines = this.getCachedBlame(doc);
        if (cachedLines) {
            this.render(editor, line, cachedLines[line]);
            return;
        }

        const ctrl = new AbortController();
        this.inflight = ctrl;

        const root = await Git.repoRootFor(doc.uri.fsPath);
        if (!root || ctrl.signal.aborted) { return; }

        try {
            const git = Git.forRoot(root);
            let blame: BlameInfo | undefined;

            const canCacheWhole = doc.isDirty
                ? doc.lineCount <= MAX_DIRTY_WHOLE_FILE_BLAME_LINES
                : doc.lineCount <= MAX_WHOLE_FILE_BLAME_LINES;

            if (canCacheWhole) {
                const version = doc.version;
                const generation = getRepoGeneration();
                const content = doc.isDirty ? doc.getText() : undefined;
                const lines = await git.blameFile(doc.uri.fsPath, content, ctrl.signal);
                if (ctrl.signal.aborted) { return; }
                blameFileCache.set(doc.uri.fsPath, { version, generation, lines });
                blame = lines[line];
            } else {
                const content = doc.isDirty ? doc.getText() : undefined;
                blame = await git.blameLine(doc.uri.fsPath, line + 1, content, ctrl.signal);
                if (ctrl.signal.aborted) { return; }
            }

            if (vscode.window.activeTextEditor !== editor || editor.selection.active.line !== line) { return; }
            this.render(editor, line, blame);
        } catch (e) {
            if (isAbortError(e)) { return; }
            editor.setDecorations(this.decoration, []); // untracked file etc.
        } finally {
            if (this.inflight === ctrl) { this.inflight = undefined; }
        }
    }

    private render(editor: vscode.TextEditor, line: number, blame: BlameInfo | undefined): void {
        if (!blame) {
            editor.setDecorations(this.decoration, []);
            return;
        }
        const text = blame.isUncommitted
            ? 'You • Uncommitted changes'
            : `${blame.author}, ${timeAgo(blame.date)} • ${blame.summary}`;
        const range = editor.document.lineAt(line).range;
        editor.setDecorations(this.decoration, [
            {
                range,
                renderOptions: { after: { contentText: text } },
                hoverMessage: buildInlineHover(blame)
            }
        ]);
    }

    dispose(): void {
        if (this.timer) { clearTimeout(this.timer); }
        this.cancelInflight();
        this.decoration.dispose();
        this.disposables.forEach(d => d.dispose());
    }
}

function buildInlineHover(info: BlameInfo): vscode.MarkdownString | undefined {
    if (info.isUncommitted) { return undefined; }
    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.supportThemeIcons = true;
    const args = encodeURIComponent(JSON.stringify([info.hash]));
    md.appendMarkdown(
        `**${info.summary}**\n\n` +
        `**Author:** ${info.author} · **Date:** ${new Date(info.date * 1000).toLocaleString()}\n\n` +
        `**Commit:** \`${info.hash.substring(0, 8)}\`\n\n` +
        `---\n\n` +
        `[$(git-commit) Show in Graph](command:gitstorm.revealCommit?${args}) &nbsp;·&nbsp; ` +
        `[$(diff) Show Changes](command:gitstorm.showCommitChanges?${args}) &nbsp;·&nbsp; ` +
        `[$(copy) Copy Hash](command:gitstorm.copyCommitHash?${args})`
    );
    return md;
}
