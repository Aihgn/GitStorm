import * as vscode from 'vscode';
import { bumpRepoGeneration } from './cache';

/** Fired after anything changes the repository, so every view can reload. */
export const repoChanged = new vscode.EventEmitter<void>();

let debounceTimer: NodeJS.Timeout | undefined;
let lastDirectNotifyAt = 0;

/** Immediate notification after a write operation initiated by GitStorm itself. */
export function notifyRepoChanged(): void {
    if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
    }
    lastDirectNotifyAt = Date.now();
    bumpRepoGeneration();
    repoChanged.fire();
}

/**
 * Debounced notification for filesystem watchers on `.git/**`.
 * Collapses bursts of lockfile/ref writes into one reload, and suppresses
 * duplicate watcher echoes immediately following our own `notifyRepoChanged()`.
 */
export function scheduleRepoChanged(delayMs = 250): void {
    if (Date.now() - lastDirectNotifyAt < 350) { return; }
    if (debounceTimer) { clearTimeout(debounceTimer); }
    debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        bumpRepoGeneration();
        repoChanged.fire();
    }, delayMs);
}

export function disposeEvents(): void {
    if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
    }
    repoChanged.dispose();
}

/**
 * Run a git write operation with a progress notification, surface failures as
 * errors instead of silently swallowing them, and refresh the views on success.
 */
export async function run(title: string, op: () => Promise<unknown>): Promise<boolean> {
    try {
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.SourceControl, title },
            op
        );
        notifyRepoChanged();
        return true;
    } catch (e) {
        const message = (e as Error).message || String(e);
        vscode.window.showErrorMessage(`${title} failed: ${message.split('\n')[0]}`, 'Show details')
            .then(pick => {
                if (pick) {
                    vscode.window.showErrorMessage(message, { modal: true });
                }
            });
        notifyRepoChanged(); // a failed merge/rebase still leaves the repo changed
        return false;
    }
}
