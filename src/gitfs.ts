import * as vscode from 'vscode';
import { Git } from './git';
import { fileContentCache } from './cache';

/**
 * Read-only virtual documents for file content at a given commit.
 * URI: gitstorm:/<relPath>?<json {repo, hash, path}>
 */
export const SCHEME = 'gitstorm';

/** Full commit hash (and its first parent `^`) are content-addressed and immutable. */
const IMMUTABLE_REV = /^[0-9a-f]{40}\^?$/;

export function toGitUri(repo: string, hash: string, relPath: string): vscode.Uri {
    return vscode.Uri.from({
        scheme: SCHEME,
        path: '/' + relPath,
        query: JSON.stringify({ repo, hash, path: relPath })
    });
}

export class GitContentProvider implements vscode.TextDocumentContentProvider {
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const { repo, hash, path } = JSON.parse(uri.query) as { repo: string; hash: string; path: string };
        const cacheable = IMMUTABLE_REV.test(hash);
        const key = cacheable ? `${repo}\0${hash}\0${path}` : '';
        if (cacheable) {
            const cached = fileContentCache.get(key);
            if (cached !== undefined) { return cached; }
        }
        const content = await Git.forRoot(repo).show(hash, path);
        if (cacheable) {
            fileContentCache.set(key, content);
        }
        return content;
    }
}
