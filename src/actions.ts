import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChangedFile, Git, Ref, Stash } from './git';
import { toGitUri } from './gitfs';
import { run } from './events';
import { normalizeCommitMessage, timeAgo } from './format';

/** Modal yes/no. Returns true only on an explicit confirmation. */
async function confirm(message: string, detail: string, confirmLabel: string): Promise<boolean> {
    const pick = await vscode.window.showWarningMessage(
        message,
        { modal: true, detail },
        confirmLabel
    );
    return pick === confirmLabel;
}

function askName(prompt: string, value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
        prompt,
        value,
        validateInput: v => {
            const name = v.trim();
            if (!name) { return 'Name is required.'; }
            if (/[\s~^:?*\[\\]/.test(name)) { return 'Cannot contain whitespace or ~ ^ : ? * [ \\'; }
            if (name.startsWith('-') || name.endsWith('.') || name.endsWith('.lock')) {
                return 'Cannot start with "-" or end with "." or ".lock".';
            }
            if (name.includes('..') || name.includes('@{')) { return 'Cannot contain ".." or "@{".'; }
            return undefined;
        }
    });
}

/**
 * Prompt for a commit message: fast 1-line InputBox by default, with an editor
 * button (`$(edit)`) to switch into full multi-line Subject + Body editing.
 */
async function askCommitMessage(
    prompt: string,
    initialSubject: string,
    initialFullMessage: string
): Promise<{ mode: 'subject'; value: string } | { mode: 'full'; value: string } | undefined> {
    const editBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('edit'),
        tooltip: 'Edit full multi-line message (Subject + Body) in editor'
    };

    const choice = await new Promise<'submit' | 'editor' | undefined>(resolve => {
        const box = vscode.window.createInputBox();
        box.prompt = prompt;
        box.value = initialSubject;
        box.buttons = [editBtn];
        let done = false;
        const finish = (res: 'submit' | 'editor' | undefined, val?: string) => {
            if (done) { return; }
            done = true;
            if (val !== undefined) { initialSubject = val; }
            box.dispose();
            resolve(res);
        };
        box.onDidChangeValue(v => {
            box.validationMessage = v.trim() ? undefined : 'The message cannot be empty.';
        });
        box.onDidAccept(() => {
            if (!box.value.trim()) {
                box.validationMessage = 'The message cannot be empty.';
                return;
            }
            finish('submit', box.value);
        });
        box.onDidTriggerButton(b => {
            if (b === editBtn) { finish('editor', box.value); }
        });
        box.onDidHide(() => finish(undefined));
        box.show();
    });

    if (!choice) { return undefined; }
    if (choice === 'submit') {
        return { mode: 'subject', value: initialSubject.trim() };
    }

    // F5: Full multi-line Subject + Body edit in a temporary editor document.
    // Named `gitstorm-message.txt` (not COMMIT_EDITMSG) so VS Code's built-in
    // Git does not inject its own floating "Commit | X" button on the tab.
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitstorm-msg-'));
    const msgFile = path.join(tmpDir, 'gitstorm-message.txt');
    const samePath = (a: string | undefined, b: string): boolean => {
        if (!a) { return false; }
        const pa = path.resolve(a);
        const pb = path.resolve(b);
        return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
    };
    const seed =
        initialFullMessage +
        '\n\n# Click "✓ Apply Commit Message" above line 1 when ready (or close this tab to cancel).\n' +
        '# Line 1 is the subject; lines below form the body (a blank line is added automatically if omitted).\n' +
        '# Lines starting with "#" are ignored.\n';
    await fs.promises.writeFile(msgFile, seed, 'utf8');

    const disposables: vscode.Disposable[] = [];
    try {
        let resolvePick!: (res: 'apply' | 'cancel') => void;
        let settled = false;
        const finish = (res: 'apply' | 'cancel') => {
            if (settled) { return; }
            settled = true;
            resolvePick(res);
        };
        const pickPromise = new Promise<'apply' | 'cancel'>(resolve => { resolvePick = resolve; });

        const applyCmd = `gitstorm._applyMsg_${Date.now()}`;
        const cancelCmd = `gitstorm._cancelMsg_${Date.now()}`;
        const lensEmitter = new vscode.EventEmitter<void>();

        // Register CodeLens BEFORE opening the document so VS Code renders
        // "✓ Apply Commit Message | ✕ Cancel" immediately above line 1.
        disposables.push(
            lensEmitter,
            vscode.commands.registerCommand(applyCmd, () => finish('apply')),
            vscode.commands.registerCommand(cancelCmd, () => finish('cancel')),
            vscode.languages.registerCodeLensProvider(
                { scheme: 'file' },
                {
                    onDidChangeCodeLenses: lensEmitter.event,
                    provideCodeLenses(d) {
                        if (!samePath(d.uri.fsPath, msgFile)) { return []; }
                        const top = new vscode.Range(0, 0, 0, 0);
                        return [
                            new vscode.CodeLens(top, {
                                title: '$(check) Apply Commit Message',
                                command: applyCmd
                            }),
                            new vscode.CodeLens(top, {
                                title: '$(close) Cancel',
                                command: cancelCmd
                            })
                        ];
                    }
                }
            ),
            vscode.workspace.onDidCloseTextDocument(closed => {
                if (samePath(closed.uri.fsPath, msgFile)) { finish('cancel'); }
            })
        );

        const doc = await vscode.workspace.openTextDocument(msgFile);
        await vscode.window.showTextDocument(doc, { preview: false });
        lensEmitter.fire();

        // Fallback notification in case the user disabled editor.codeLens.
        void vscode.window.showInformationMessage(
            'Edit commit message, then click "✓ Apply Commit Message" above line 1 (or here).',
            'Apply',
            'Cancel'
        ).then(btn => {
            if (btn === 'Apply') { finish('apply'); }
            else if (btn === 'Cancel') { finish('cancel'); }
        });

        const pick = await pickPromise;

        const text = pick === 'apply'
            ? (doc.isDirty ? doc.getText() : await fs.promises.readFile(msgFile, 'utf8'))
            : undefined;
        // Close the temporary tab so the user returns to their repo file.
        if (samePath(vscode.window.activeTextEditor?.document.uri.fsPath, msgFile)) {
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
        if (text === undefined) { return undefined; }
        const cleaned = normalizeCommitMessage(text);
        if (!cleaned) {
            vscode.window.showWarningMessage('Commit message cannot be empty.');
            return undefined;
        }
        return { mode: 'full', value: cleaned };
    } finally {
        disposables.forEach(d => d.dispose());
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

// -------------------------------------------------------------------- diffing

/** Multi-file diff of everything a commit changed, in one editor tab. */
export async function openCommitChanges(git: Git, hash: string): Promise<void> {
    const files = await git.changedFiles(hash);
    if (files.length === 0) {
        vscode.window.showInformationMessage(`${hash.substring(0, 8)} changes no files.`);
        return;
    }
    const changes = files.map(f => [
        vscode.Uri.file(path.join(git.repoRoot, f.path)),
        toGitUri(git.repoRoot, `${hash}^`, f.oldPath ?? f.path),
        toGitUri(git.repoRoot, hash, f.path)
    ]);
    await vscode.commands.executeCommand('vscode.changes', `Commit ${hash.substring(0, 8)}`, changes);
}

/** Multi-file diff comparing two arbitrary commits (`olderHash` -> `newerHash`). */
export async function compareCommits(git: Git, olderHash: string, newerHash: string): Promise<void> {
    const files = await git.diffCommits(olderHash, newerHash);
    if (files.length === 0) {
        vscode.window.showInformationMessage(
            `No file differences between ${olderHash.substring(0, 8)} and ${newerHash.substring(0, 8)}.`
        );
        return;
    }
    const changes = files.map(f => [
        vscode.Uri.file(path.join(git.repoRoot, f.path)),
        toGitUri(git.repoRoot, olderHash, f.oldPath ?? f.path),
        toGitUri(git.repoRoot, newerHash, f.path)
    ]);
    await vscode.commands.executeCommand(
        'vscode.changes',
        `${olderHash.substring(0, 8)} ↔ ${newerHash.substring(0, 8)}`,
        changes
    );
}

/** Multi-file diff of a commit against the files on disk right now. */
export async function compareWithWorkingTree(git: Git, hash: string): Promise<void> {
    const out = await git.exec(['diff', '--name-status', '-M', hash]);
    const files = out.trim().split('\n').filter(Boolean).map(line => {
        const parts = line.split('\t');
        return parts[0].startsWith('R') && parts.length === 3
            ? { status: 'R', oldPath: parts[1], path: parts[2] }
            : { status: parts[0][0], path: parts[1] };
    });
    if (files.length === 0) {
        vscode.window.showInformationMessage(`Working tree matches ${hash.substring(0, 8)}.`);
        return;
    }
    const changes = files.map(f => [
        vscode.Uri.file(path.join(git.repoRoot, f.path)),
        toGitUri(git.repoRoot, hash, f.oldPath ?? f.path),
        vscode.Uri.file(path.join(git.repoRoot, f.path))
    ]);
    await vscode.commands.executeCommand(
        'vscode.changes', `${hash.substring(0, 8)} ↔ working tree`, changes
    );
}

/** Open diff for an uncommitted working tree file (HEAD vs disk, or open directly if untracked). */
export async function openWorkingTreeDiff(git: Git, file: ChangedFile): Promise<void> {
    const onDisk = vscode.Uri.file(path.join(git.repoRoot, file.path));
    if (file.status === 'U' || file.status === 'A') {
        if (fs.existsSync(onDisk.fsPath)) {
            await vscode.window.showTextDocument(onDisk, { preview: false });
        }
        return;
    }
    const left = toGitUri(git.repoRoot, 'HEAD', file.oldPath ?? file.path);
    await vscode.commands.executeCommand(
        'vscode.diff', left, onDisk, `${path.basename(file.path)} (HEAD ↔ Working Tree)`
    );
}

/** Two-file diff for one entry of a commit. */
export async function openFileDiff(git: Git, hash: string, file: ChangedFile): Promise<void> {
    const left = toGitUri(git.repoRoot, `${hash}^`, file.oldPath ?? file.path);
    const right = toGitUri(git.repoRoot, hash, file.path);
    await vscode.commands.executeCommand(
        'vscode.diff', left, right, `${path.basename(file.path)} (${hash.substring(0, 8)})`
    );
}

/**
 * Open the file as it is on disk now. A commit's file may have been deleted or
 * renamed since, so fall back to its content at that commit rather than failing.
 */
export async function openWorkingFile(git: Git, hash: string, file: ChangedFile): Promise<void> {
    const onDisk = path.join(git.repoRoot, file.path);
    if (fs.existsSync(onDisk)) {
        await vscode.window.showTextDocument(vscode.Uri.file(onDisk), { preview: false });
        return;
    }
    vscode.window.showInformationMessage(
        `${file.path} no longer exists in the working tree. Showing it as of ${hash.substring(0, 8)}.`
    );
    await openFileAtCommit(git, hash, file);
}

/** Open the file's content at that commit, read-only. */
export async function openFileAtCommit(git: Git, hash: string, file: ChangedFile): Promise<void> {
    const rev = file.status === 'D' ? `${hash}^` : hash;
    const doc = await vscode.workspace.openTextDocument(
        toGitUri(git.repoRoot, rev, file.oldPath ?? file.path)
    );
    await vscode.window.showTextDocument(doc, { preview: false });
}

/** Restore a single file in the working tree to its content at `hash` (or `${hash}^` if deleted). */
export async function restoreFile(git: Git, hash: string, file: ChangedFile): Promise<void> {
    const isDeleted = file.status === 'D';
    const rev = isDeleted ? `${hash}^` : hash;
    const relPath = isDeleted ? (file.oldPath ?? file.path) : file.path;
    const ok = await confirm(
        `Restore "${relPath}" to ${rev.substring(0, 9)}?`,
        'This overwrites the file in your working tree and stages the restored content.',
        'Restore File'
    );
    if (!ok) { return; }
    await run(`Restore ${path.basename(relPath)}`, () => git.restoreFileAt(rev, relPath));
}

export async function discardWorkingTreeChanges(git: Git): Promise<void> {
    const ok = await confirm(
        'Discard ALL uncommitted changes?',
        'This resets tracked files to HEAD and deletes all untracked files. It cannot be undone.',
        'Discard All'
    );
    if (!ok) { return; }
    await run('Discard uncommitted changes', () => git.discardWorkingTree());
}

export async function copyPath(git: Git, file: ChangedFile): Promise<void> {
    await vscode.env.clipboard.writeText(path.join(git.repoRoot, file.path));
    vscode.window.setStatusBarMessage('Copied path', 2000);
}

export async function showFileHistory(git: Git, file: ChangedFile): Promise<void> {
    await vscode.commands.executeCommand(
        'gitstorm.fileHistory',
        vscode.Uri.file(path.join(git.repoRoot, file.path))
    );
}

// ------------------------------------------------------------------- commits

export function checkoutCommit(git: Git, hash: string): Promise<boolean> {
    return run(`Checkout ${hash.substring(0, 8)}`, () => git.checkoutDetached(hash));
}

export async function branchFrom(git: Git, startPoint: string): Promise<void> {
    const name = await askName(`New branch from ${startPoint.substring(0, 8)}`);
    if (!name) { return; }
    const pick = await vscode.window.showQuickPick(
        [
            { label: 'Create and checkout', checkout: true },
            { label: 'Create only', checkout: false }
        ],
        { placeHolder: `Create branch "${name.trim()}"` }
    );
    if (!pick) { return; }
    await run(`Create branch ${name.trim()}`, () =>
        git.createBranch(name.trim(), startPoint, pick.checkout));
}

export async function tagAt(git: Git, hash: string): Promise<void> {
    const name = await askName(`New tag at ${hash.substring(0, 8)}`);
    if (!name) { return; }
    const message = await vscode.window.showInputBox({
        prompt: 'Tag message (leave empty for a lightweight tag)'
    });
    if (message === undefined) { return; }
    await run(`Create tag ${name.trim()}`, () => git.createTag(name.trim(), hash, message || undefined));
}

export function cherryPick(git: Git, hash: string): Promise<boolean> {
    return run(`Cherry-pick ${hash.substring(0, 8)}`, () => git.cherryPick(hash));
}

export function revert(git: Git, hash: string): Promise<boolean> {
    return run(`Revert ${hash.substring(0, 8)}`, () => git.revert(hash));
}

export async function reset(git: Git, hash: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void> {
    if (mode === 'hard') {
        const ok = await confirm(
            `Reset --hard to ${hash.substring(0, 8)}?`,
            'This permanently discards all uncommitted changes in your working tree and index. It cannot be undone.',
            'Reset --hard'
        );
        if (!ok) { return; }
    }
    await run(`Reset --${mode} to ${hash.substring(0, 8)}`, () => git.reset(hash, mode));
}

export async function copyHash(hash: string): Promise<void> {
    await vscode.env.clipboard.writeText(hash);
    vscode.window.setStatusBarMessage(`Copied ${hash.substring(0, 8)}`, 2000);
}

export async function copyHashes(hashes: string[]): Promise<void> {
    await vscode.env.clipboard.writeText(hashes.join('\n'));
    vscode.window.setStatusBarMessage(`Copied ${hashes.length} hashes`, 2000);
}

/** F6: Copy unified diff patch for selected commit(s) to clipboard. */
export async function copyPatch(git: Git, hashes: string[]): Promise<void> {
    if (hashes.length === 0) { return; }
    const patch = await git.formatPatch(hashes);
    await vscode.env.clipboard.writeText(patch);
    vscode.window.setStatusBarMessage(
        hashes.length === 1 ? `Copied patch for ${hashes[0].substring(0, 8)}` : `Copied patch (${hashes.length} commits)`,
        2500
    );
}

/** F6: Save unified diff patch for selected commit(s) to a `.patch` file. */
export async function savePatch(git: Git, hashes: string[]): Promise<void> {
    if (hashes.length === 0) { return; }
    const defaultName = hashes.length === 1
        ? `${hashes[0].substring(0, 8)}.patch`
        : `${hashes[hashes.length - 1].substring(0, 8)}..${hashes[0].substring(0, 8)}.patch`;
    const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(git.repoRoot, defaultName)),
        filters: { 'Patch files': ['patch', 'diff'], 'All files': ['*'] }
    });
    if (!target) { return; }
    const patch = await git.formatPatch(hashes);
    await fs.promises.writeFile(target.fsPath, patch, 'utf8');
    vscode.window.setStatusBarMessage(`Saved patch to ${path.basename(target.fsPath)}`, 2500);
}

/** Browse git reflog to inspect or recover commits lost to reset/drop/rebase. */
export async function showReflog(git: Git): Promise<void> {
    const entries = await git.reflog(60);
    if (entries.length === 0) {
        vscode.window.showInformationMessage('Git Storm: reflog is empty.');
        return;
    }
    const picked = await vscode.window.showQuickPick(
        entries.map(e => ({
            label: `$(history) ${e.selector}  ${e.shortHash}`,
            description: timeAgo(e.date),
            detail: e.subject,
            entry: e
        })),
        { placeHolder: 'Select a reflog entry to inspect or recover', matchOnDetail: true }
    );
    if (!picked) { return; }

    const { hash, shortHash, selector } = picked.entry;
    const action = await vscode.window.showQuickPick(
        [
            { label: '$(git-branch) Create Recovery Branch from Here…', id: 'branch' },
            { label: '$(diff) Show Commit Changes', id: 'changes' },
            { label: '$(git-commit) Show in Commit Graph', id: 'reveal' },
            { label: '$(debug-disconnect) Checkout Commit (detached)', id: 'checkout' },
            { label: '$(discard) Reset Branch Here — Mixed', id: 'resetMixed' },
            { label: '$(warning) Reset Branch Here — Hard', id: 'resetHard' },
            { label: '$(copy) Copy Hash', id: 'copy' }
        ],
        { placeHolder: `${selector} (${shortHash})` }
    );
    if (!action) { return; }

    switch (action.id) {
        case 'branch': return branchFrom(git, hash);
        case 'changes': return openCommitChanges(git, hash);
        case 'reveal':
            await vscode.commands.executeCommand('gitstorm.revealCommit', hash);
            return;
        case 'checkout': await checkoutCommit(git, hash); return;
        case 'resetMixed': return reset(git, hash, 'mixed');
        case 'resetHard': return reset(git, hash, 'hard');
        case 'copy': return copyHash(hash);
    }
}

// ------------------------------------------------------------ rewriting history

/**
 * Shared preconditions for rewriting: a branch is checked out and the commits
 * are on it. Uncommitted staged/unstaged/untracked changes are preserved by the
 * in-memory plumbing engine — no stash or clean working tree required.
 */
async function readyToRewrite(git: Git, hashes: string[]): Promise<string | undefined> {
    const [branch, ancestors] = await Promise.all([
        git.currentBranch(),
        Promise.all(hashes.map(h => git.isAncestor(h, 'HEAD')))
    ]);
    if (!branch) {
        vscode.window.showWarningMessage('HEAD is detached. Check out a branch before rewriting history.');
        return undefined;
    }
    const nonAncestorIdx = ancestors.findIndex(ok => !ok);
    if (nonAncestorIdx >= 0) {
        vscode.window.showWarningMessage(
            `${hashes[nonAncestorIdx].substring(0, 8)} is not on "${branch}". Check out the branch that contains it first.`
        );
        return undefined;
    }
    return branch;
}

export async function reword(git: Git, hash: string): Promise<void> {
    const branch = await readyToRewrite(git, [hash]);
    if (!branch) { return; }

    const detail = await git.commitDetail(hash);
    const fullCurrent = detail.body ? `${detail.subject}\n\n${detail.body}` : detail.subject;
    const answer = await askCommitMessage(
        detail.body ? 'New subject line (or click ✎ to edit full message)' : 'New commit message (or click ✎ for multi-line)',
        detail.subject,
        fullCurrent
    );
    if (!answer) { return; }

    const message = answer.mode === 'full'
        ? answer.value
        : (detail.body ? `${answer.value}\n\n${detail.body}` : answer.value);
    if (message === fullCurrent) { return; }

    const head = (await git.exec(['rev-parse', 'HEAD'])).trim();
    if (head !== hash) {
        const ok = await confirm(
            `Edit the message of ${hash.substring(0, 8)}?`,
            `This rewrites that commit and every commit after it on "${branch}", so their hashes change. Your uncommitted changes stay untouched.`,
            'Edit message'
        );
        if (!ok) { return; }
    }

    await run(`Edit message of ${hash.substring(0, 8)}`, () => git.rewordCommit(hash, message));
}

/** Remove commits from the branch. `hashes` come from the graph newest first. */
export async function drop(git: Git, hashes: string[]): Promise<void> {
    const problem = await git.dropProblem(hashes);
    if (problem) {
        vscode.window.showWarningMessage(problem);
        return;
    }
    const branch = await readyToRewrite(git, hashes);
    if (!branch) { return; }

    const subjects = await git.commitSubjects(hashes);
    const list = hashes.map(h => `• ${subjects.get(h) ?? h.substring(0, 8)}`).join('\n');
    const ok = await confirm(
        hashes.length === 1
            ? `Drop commit ${hashes[0].substring(0, 8)}?`
            : `Drop ${hashes.length} commits?`,
        `${list}\n\n` +
        `Their changes are removed from "${branch}" completely. Unrelated uncommitted changes stay untouched.`,
        hashes.length === 1 ? 'Drop commit' : `Drop ${hashes.length} commits`
    );
    if (!ok) { return; }

    await run(
        hashes.length === 1 ? `Drop ${hashes[0].substring(0, 8)}` : `Drop ${hashes.length} commits`,
        () => git.dropCommits(hashes)
    );
}

/** `hashes` come from the graph newest first. */
export async function squash(git: Git, hashes: string[]): Promise<void> {
    const problem = await git.squashProblem(hashes);
    if (problem) {
        vscode.window.showWarningMessage(problem);
        return;
    }
    const branch = await readyToRewrite(git, hashes);
    if (!branch) { return; }

    const subjects = await git.commitSubjects(hashes);
    const oldestHash = hashes[hashes.length - 1];
    const oldestSubject = subjects.get(oldestHash) ?? '';
    const allSubjects = [...hashes].reverse().map(h => subjects.get(h) ?? '').filter(Boolean);
    const fullTemplate = `${oldestSubject}\n\n${allSubjects.map(s => `* ${s}`).join('\n')}`;

    const answer = await askCommitMessage(
        `Message for the ${hashes.length} squashed commits (or click ✎ for multi-line)`,
        oldestSubject,
        fullTemplate
    );
    if (!answer) { return; }

    const list = hashes.map(h => `• ${subjects.get(h) ?? h.substring(0, 8)}`).join('\n');
    const ok = await confirm(
        `Squash ${hashes.length} commits into one?`,
        `${list}\n\nThis rewrites them and every commit after them on "${branch}". Your uncommitted changes stay untouched.`,
        `Squash ${hashes.length} commits`
    );
    if (!ok) { return; }

    await run(`Squash ${hashes.length} commits`, () => git.squashCommits(hashes, answer.value));
}

/** F2: Undo the last commit on the current branch, keeping its changes in staging. */
export async function undoLastCommit(git: Git): Promise<void> {
    const branch = await git.currentBranch();
    if (!branch) {
        vscode.window.showWarningMessage('HEAD is detached. Check out a branch first.');
        return;
    }
    const detail = await git.commitDetail('HEAD');
    const ok = await confirm(
        `Undo last commit on "${branch}"?`,
        `"${detail.subject}" (${detail.hash.substring(0, 8)}) will be undone (` +
        `changes remain staged in your working tree).`,
        'Undo Commit'
    );
    if (!ok) { return; }
    await run('Undo last commit', () => git.undoLastCommit());
}

/** F3: Fold staged changes directly into an existing commit. */
export async function fixupCommit(git: Git, hash: string): Promise<void> {
    const branch = await readyToRewrite(git, [hash]);
    if (!branch) { return; }
    const subjects = await git.commitSubjects([hash]);
    const subj = subjects.get(hash) ?? hash.substring(0, 8);
    const ok = await confirm(
        `Fold staged changes into ${hash.substring(0, 8)}?`,
        `Target: "${subj}"\n\nStaged changes will be committed into this commit and later commits on "${branch}" will be replayed. Unstaged changes stay untouched.`,
        'Fold Staged Changes'
    );
    if (!ok) { return; }
    await run(`Fixup ${hash.substring(0, 8)}`, () => git.fixupCommit(hash));
}

/** F4: Move a commit 1 slot up or down in branch history. */
export async function moveCommit(git: Git, hash: string, direction: 'up' | 'down'): Promise<void> {
    const branch = await readyToRewrite(git, [hash]);
    if (!branch) { return; }
    await run(`Move ${hash.substring(0, 8)} ${direction}`, () => git.moveCommit(hash, direction));
}

export async function copyMessage(git: Git, hash: string): Promise<void> {
    const detail = await git.commitDetail(hash);
    const text = detail.body ? `${detail.subject}\n\n${detail.body}` : detail.subject;
    await vscode.env.clipboard.writeText(text);
    vscode.window.setStatusBarMessage('Copied commit message', 2000);
}

// ---------------------------------------------------------------------- refs

export function checkoutRef(git: Git, ref: Ref): Promise<boolean> {
    const target = ref.type === 'remote' ? ref.name.replace(/^[^/]+\//, '') : ref.name;
    return run(`Checkout ${target}`, () => git.checkout(target));
}

export async function deleteRef(git: Git, ref: Ref): Promise<void> {
    if (ref.type === 'tag') {
        const ok = await confirm(`Delete tag "${ref.name}"?`, 'The tag is removed locally only.', 'Delete');
        if (ok) { await run(`Delete tag ${ref.name}`, () => git.deleteTag(ref.name)); }
        return;
    }
    if (ref.current) {
        vscode.window.showWarningMessage('Cannot delete the branch you are on. Check out another branch first.');
        return;
    }
    const ok = await run(`Delete branch ${ref.name}`, () => git.deleteBranch(ref.name, false));
    if (ok) { return; }
    const force = await confirm(
        `"${ref.name}" is not fully merged. Delete anyway?`,
        'Commits only reachable from this branch will become unreferenced and may be garbage-collected.',
        'Force delete'
    );
    if (force) { await run(`Force-delete branch ${ref.name}`, () => git.deleteBranch(ref.name, true)); }
}

export async function renameRef(git: Git, ref: Ref): Promise<void> {
    const name = await askName(`Rename "${ref.name}" to`, ref.name);
    if (!name || name.trim() === ref.name) { return; }
    await run(`Rename ${ref.name}`, () => git.renameBranch(ref.name, name.trim()));
}

export async function mergeRef(git: Git, ref: Ref): Promise<void> {
    const current = await git.currentBranch();
    const pick = await vscode.window.showQuickPick(
        [
            { label: 'Merge', detail: 'Fast-forward when possible', noFF: false },
            { label: 'Merge (no fast-forward)', detail: 'Always create a merge commit', noFF: true }
        ],
        { placeHolder: `Merge "${ref.name}" into "${current ?? 'HEAD'}"` }
    );
    if (!pick) { return; }
    await run(`Merge ${ref.name}`, () => git.merge(ref.name, pick.noFF));
}

export async function rebaseOnto(git: Git, ref: Ref): Promise<void> {
    const current = await git.currentBranch();
    const ok = await confirm(
        `Rebase "${current ?? 'HEAD'}" onto "${ref.name}"?`,
        'This rewrites the commits on your current branch. Unrelated uncommitted changes stay untouched.',
        'Rebase'
    );
    if (ok) { await run(`Rebase onto ${ref.name}`, () => git.rebase(ref.name)); }
}

// -------------------------------------------------------------------- stashes

export async function stashPush(git: Git): Promise<void> {
    const message = await vscode.window.showInputBox({ prompt: 'Stash message (optional)' });
    if (message === undefined) { return; }
    const pick = await vscode.window.showQuickPick(
        [
            { label: 'Stash tracked changes', untracked: false },
            { label: 'Stash tracked and untracked changes', untracked: true }
        ],
        { placeHolder: 'What to stash' }
    );
    if (!pick) { return; }
    await run('Stash changes', () => git.stashPush(message || undefined, pick.untracked));
}

export async function stashApply(git: Git, stash: Stash, pop: boolean): Promise<void> {
    await run(`${pop ? 'Pop' : 'Apply'} ${stash.name}`, () => git.stashApply(stash.name, pop));
}

export async function stashDrop(git: Git, stash: Stash): Promise<void> {
    const ok = await confirm(
        `Drop ${stash.name}?`,
        `"${stash.subject}" will be deleted. Dropped stashes are not easily recoverable.`,
        'Drop'
    );
    if (ok) { await run(`Drop ${stash.name}`, () => git.stashDrop(stash.name)); }
}

export async function stashShow(git: Git, name: string): Promise<void> {
    const files = await git.stashFiles(name);
    if (files.length === 0) {
        vscode.window.showInformationMessage(`${name} has no file changes.`);
        return;
    }
    const changes = files.map(f => [
        vscode.Uri.file(path.join(git.repoRoot, f.path)),
        toGitUri(git.repoRoot, `${name}^`, f.oldPath ?? f.path),
        toGitUri(git.repoRoot, name, f.path)
    ]);
    await vscode.commands.executeCommand('vscode.changes', `Stash ${name}`, changes);
}
