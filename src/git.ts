import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { commitDetailCache, repoRootCache } from './cache';

export interface Commit {
    hash: string;
    parents: string[];
    author: string;
    email: string;
    date: number; // unix seconds
    refs: string[];
    subject: string;
}

export interface FileCommit extends Commit {
    pathAtCommit: string;
}

export interface BlameInfo {
    hash: string;
    author: string;
    date: number;
    summary: string;
    isUncommitted: boolean;
}

export interface ChangedFile {
    status: string; // A M D R...
    path: string;
    oldPath?: string; // for renames
    additions?: number;
    deletions?: number;
}

export type RefType = 'head' | 'remote' | 'tag';

export interface Ref {
    type: RefType;
    /** Short name: "main", "origin/main", "v1.0.0" */
    name: string;
    /** Full ref: "refs/heads/main" */
    fullName: string;
    hash: string;
    /** Local branches only */
    upstream?: string;
    ahead: number;
    behind: number;
    current: boolean;
}

export interface Stash {
    index: number;
    /** "stash@{0}" */
    name: string;
    branch: string;
    subject: string;
    date: number;
}

export interface CommitDetail extends Commit {
    body: string;
    committer: string;
    committerDate: number;
    files: ChangedFile[];
}

export interface ReflogEntry {
    selector: string;
    hash: string;
    shortHash: string;
    subject: string;
    date: number;
}

export type SearchMode = 'grep' | 'author' | 'pickaxe' | 'path';

export interface LogOptions {
    firstParent?: boolean;
    search?: string;
    searchMode?: SearchMode;
    signal?: AbortSignal;
}

export interface ExecOptions {
    signal?: AbortSignal;
    readOnly?: boolean;
    stdin?: string;
    maxBuffer?: number;
}

const FIELD = '\x1f';
const RECORD = '\x1e';
const ZERO_HASH = '0000000000000000000000000000000000000000';
const HEX40 = /^[0-9a-f]{40}$/;

const READ_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const inFlightRepoRoot = new Map<string, Promise<string | undefined>>();
const gitInstances = new Map<string, Git>();

function isHex40(s: string): boolean {
    return s.length === 40 && HEX40.test(s);
}

function makeAbortError(): Error {
    const err = new Error('Operation aborted');
    err.name = 'AbortError';
    return err;
}

export function isAbortError(e: unknown): boolean {
    return e instanceof Error && e.name === 'AbortError';
}

function parseRefs(refs: string): string[] {
    if (!refs) { return []; }
    const out: string[] = [];
    let start = 0;
    while (start < refs.length) {
        let end = refs.indexOf(', ', start);
        if (end < 0) { end = refs.length; }
        let token = refs.slice(start, end);
        if (token.startsWith('HEAD -> ')) { token = token.slice(8); }
        if (token) { out.push(token); }
        start = end + 2;
    }
    return out;
}

function parseParents(parents: string): string[] {
    if (!parents) { return []; }
    const sp = parents.indexOf(' ');
    if (sp < 0) { return [parents]; }
    const out: string[] = [];
    let start = 0;
    while (start < parents.length) {
        let end = parents.indexOf(' ', start);
        if (end < 0) { end = parents.length; }
        if (end > start) { out.push(parents.slice(start, end)); }
        start = end + 1;
    }
    return out;
}

function parseNameStatus(out: string): ChangedFile[] {
    const files: ChangedFile[] = [];
    let start = 0;
    const len = out.length;
    while (start < len) {
        let end = out.indexOf('\n', start);
        if (end < 0) { end = len; }
        let lineEnd = end;
        if (lineEnd > start && out.charCodeAt(lineEnd - 1) === 13) { lineEnd--; }
        if (lineEnd > start) {
            const line = out.slice(start, lineEnd);
            const t1 = line.indexOf('\t');
            if (t1 > 0) {
                const status = line.slice(0, t1);
                if (status.charCodeAt(0) === 82 /* 'R' */ || status.charCodeAt(0) === 67 /* 'C' */) {
                    const t2 = line.indexOf('\t', t1 + 1);
                    if (t2 > t1) {
                        files.push({
                            status: status[0],
                            oldPath: line.slice(t1 + 1, t2),
                            path: line.slice(t2 + 1)
                        });
                    }
                } else {
                    files.push({ status: status[0], path: line.slice(t1 + 1) });
                }
            }
        }
        start = end + 1;
    }
    return files;
}

/**
 * Parse combined `--raw --numstat -M` diff output (one pass, zero regex).
 * Raw lines carry exact status + rename old/new paths; numstat lines carry +add/-del counts.
 */
function parseRawAndNumstat(out: string): ChangedFile[] {
    const files: ChangedFile[] = [];
    const byPath = new Map<string, ChangedFile>();
    const rawOrder: ChangedFile[] = [];
    let numstatIdx = 0;

    let start = 0;
    const len = out.length;
    while (start < len) {
        let end = out.indexOf('\n', start);
        if (end < 0) { end = len; }
        let lineEnd = end;
        if (lineEnd > start && out.charCodeAt(lineEnd - 1) === 13) { lineEnd--; }
        if (lineEnd > start) {
            const line = out.slice(start, lineEnd);
            if (line.charCodeAt(0) === 58 /* ':' */) {
                // :oldmode newmode oldsha newsha status\toldPath[\tnewPath]
                const t1 = line.indexOf('\t');
                if (t1 > 0) {
                    const sp = line.lastIndexOf(' ', t1);
                    const status = sp >= 0 ? line.slice(sp + 1, t1) : 'M';
                    const code = status.charCodeAt(0);
                    let file: ChangedFile;
                    if (code === 82 /* R */ || code === 67 /* C */) {
                        const t2 = line.indexOf('\t', t1 + 1);
                        if (t2 > t1) {
                            file = {
                                status: status[0],
                                oldPath: line.slice(t1 + 1, t2),
                                path: line.slice(t2 + 1)
                            };
                        } else {
                            file = { status: status[0], path: line.slice(t1 + 1) };
                        }
                    } else {
                        file = { status: status[0], path: line.slice(t1 + 1) };
                    }
                    files.push(file);
                    rawOrder.push(file);
                    byPath.set(file.path, file);
                }
            } else {
                // numstat: "<add>\t<del>\t<path>" (or "-\t-\t<path>" for binary)
                const t1 = line.indexOf('\t');
                if (t1 > 0) {
                    const t2 = line.indexOf('\t', t1 + 1);
                    if (t2 > t1) {
                        const addStr = line.slice(0, t1);
                        const delStr = line.slice(t1 + 1, t2);
                        const p = line.slice(t2 + 1);
                        // Numstat emits entries in the exact same order as --raw, which also
                        // handles rename `{a => b}` formatting without parsing braces.
                        const target = rawOrder[numstatIdx] ?? byPath.get(p);
                        numstatIdx++;
                        if (target && addStr !== '-' && delStr !== '-') {
                            const add = parseInt(addStr, 10);
                            const del = parseInt(delStr, 10);
                            if (!Number.isNaN(add) && !Number.isNaN(del)) {
                                target.additions = add;
                                target.deletions = del;
                            }
                        }
                    }
                }
            }
        }
        start = end + 1;
    }
    return files;
}

export class Git {
    constructor(public readonly repoRoot: string) {}

    /** Reuse a single Git wrapper per normalized repo root. */
    static forRoot(repoRoot: string): Git {
        let inst = gitInstances.get(repoRoot);
        if (!inst) {
            inst = new Git(repoRoot);
            gitInstances.set(repoRoot, inst);
        }
        return inst;
    }

    static clearRepoRootCache(): void {
        repoRootCache.clear();
        inFlightRepoRoot.clear();
    }

    exec(args: string[], options?: ExecOptions): Promise<string> {
        const signal = options?.signal;
        if (signal?.aborted) {
            return Promise.reject(makeAbortError());
        }
        const fullArgs = ['-c', 'core.quotepath=false', ...args];
        return new Promise((resolve, reject) => {
            let settled = false;
            const child = cp.execFile(
                'git',
                fullArgs,
                {
                    cwd: this.repoRoot,
                    maxBuffer: options?.maxBuffer ?? 100 * 1024 * 1024,
                    env: options?.readOnly === false ? undefined : READ_ENV
                },
                (err, stdout, stderr) => {
                    if (settled) { return; }
                    settled = true;
                    if (signal && onAbort) { signal.removeEventListener('abort', onAbort); }
                    if (signal?.aborted) {
                        reject(makeAbortError());
                    } else if (err) {
                        reject(new Error(stderr.trim() || err.message));
                    } else {
                        resolve(stdout);
                    }
                }
            );
            const onAbort = signal
                ? () => {
                    if (settled) { return; }
                    settled = true;
                    try { child.kill(); } catch { /* ignore */ }
                    reject(makeAbortError());
                }
                : undefined;
            if (signal && onAbort) {
                signal.addEventListener('abort', onAbort, { once: true });
            }
            if (options?.stdin !== undefined && child.stdin) {
                child.stdin.on('error', () => { /* ignore EPIPE if killed */ });
                child.stdin.end(options.stdin);
            }
        });
    }

    static async repoRootFor(fsPath: string): Promise<string | undefined> {
        let dir = fsPath;
        try {
            const st = await fs.promises.stat(fsPath);
            if (!st.isDirectory()) { dir = path.dirname(fsPath); }
        } catch {
            // Path might be a deleted/virtual file; fall back to its parent directory.
            dir = path.dirname(fsPath);
        }

        const key = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
        if (repoRootCache.has(key)) {
            return repoRootCache.get(key) ?? undefined;
        }
        const inflight = inFlightRepoRoot.get(key);
        if (inflight) { return inflight; }

        const task = new Promise<string | undefined>(resolve => {
            cp.execFile(
                'git',
                ['rev-parse', '--show-toplevel'],
                { cwd: dir, env: READ_ENV },
                (err, stdout) => {
                    const root = err ? undefined : stdout.trim() || undefined;
                    repoRootCache.set(key, root ?? null);
                    inFlightRepoRoot.delete(key);
                    resolve(root);
                }
            );
        });
        inFlightRepoRoot.set(key, task);
        return task;
    }

    relative(fsPath: string): string {
        return path.relative(this.repoRoot, fsPath).replace(/\\/g, '/');
    }

    /** Single-pass scanner avoiding intermediate split/map/filter arrays. */
    private parseLog(raw: string): Commit[] {
        const commits: Commit[] = [];
        const len = raw.length;
        let pos = 0;

        while (pos < len) {
            const recEnd = raw.indexOf(RECORD, pos);
            const end = recEnd < 0 ? len : recEnd;

            // Skip leading newlines/CR between records.
            let start = pos;
            while (start < end) {
                const c = raw.charCodeAt(start);
                if (c === 10 || c === 13) { start++; } else { break; }
            }

            if (start < end) {
                const f1 = raw.indexOf(FIELD, start);
                if (f1 >= 0 && f1 < end) {
                    const f2 = raw.indexOf(FIELD, f1 + 1);
                    const f3 = f2 >= 0 && f2 < end ? raw.indexOf(FIELD, f2 + 1) : -1;
                    const f4 = f3 >= 0 && f3 < end ? raw.indexOf(FIELD, f3 + 1) : -1;
                    const f5 = f4 >= 0 && f4 < end ? raw.indexOf(FIELD, f4 + 1) : -1;
                    const f6 = f5 >= 0 && f5 < end ? raw.indexOf(FIELD, f5 + 1) : -1;
                    if (f6 >= 0 && f6 < end) {
                        commits.push({
                            hash: raw.slice(start, f1),
                            parents: parseParents(raw.slice(f1 + 1, f2)),
                            author: raw.slice(f2 + 1, f3),
                            email: raw.slice(f3 + 1, f4),
                            date: parseInt(raw.slice(f4 + 1, f5), 10),
                            refs: parseRefs(raw.slice(f5 + 1, f6)),
                            subject: raw.slice(f6 + 1, end)
                        });
                    }
                }
            }
            if (recEnd < 0) { break; }
            pos = recEnd + 1;
        }
        return commits;
    }

    private static LOG_FIELDS = `%H${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%D${FIELD}%s`;
    private static LOG_FORMAT = `${Git.LOG_FIELDS}${RECORD}`;

    /**
     * One page of the graph. `scope` is a ref name to limit it to; omit for
     * every branch. `skip` walks past commits already loaded — the topological
     * order is deterministic, so paging this way cannot repeat or drop a commit.
     */
    log(maxCount: number, scope?: string, skip = 0, options?: LogOptions): Promise<Commit[]> {
        const args = ['log'];
        if (scope) {
            args.push(scope);
        } else {
            // refs/stash lives under refs/, so a bare --all drags every stash
            // and its index/untracked parents into the graph as ordinary rows.
            // --exclude only applies to the --all that follows it.
            args.push('--exclude=refs/stash', '--all');
        }
        args.push('--topo-order');
        if (options?.firstParent) { args.push('--first-parent'); }
        const search = options?.search?.trim();
        const mode = options?.searchMode ?? 'grep';
        if (search) {
            if (mode === 'grep') {
                args.push(`--grep=${search}`, '--regexp-ignore-case');
            } else if (mode === 'author') {
                args.push(`--author=${search}`, '--regexp-ignore-case');
            } else if (mode === 'pickaxe') {
                args.push('-S', search);
            }
        }
        args.push(`--max-count=${maxCount}`, `--format=${Git.LOG_FORMAT}`);
        if (skip > 0) { args.push(`--skip=${skip}`); }
        if (search && mode === 'path') {
            args.push('--', search);
        }
        return this.exec(args, { signal: options?.signal }).then(out => this.parseLog(out));
    }

    /**
     * File history following renames, capturing the exact path at every commit in
     * one single git process so diffing a revision needs zero extra git calls.
     */
    async fileLogWithPaths(fsPath: string, maxCount = 500, signal?: AbortSignal): Promise<FileCommit[]> {
        const rel = this.relative(fsPath);
        const out = await this.exec(
            ['log', '--follow', `--max-count=${maxCount}`, '--name-only', `--format=${RECORD}${Git.LOG_FIELDS}`, '--', rel],
            { signal }
        );
        const commits: FileCommit[] = [];
        const len = out.length;
        let pos = out.indexOf(RECORD);
        while (pos >= 0 && pos < len) {
            const nextRec = out.indexOf(RECORD, pos + 1);
            const blockEnd = nextRec < 0 ? len : nextRec;
            const headerStart = pos + 1;
            const headerEndRaw = out.indexOf('\n', headerStart);
            const headerEnd = headerEndRaw >= 0 && headerEndRaw < blockEnd ? headerEndRaw : blockEnd;
            const header = out.slice(headerStart, headerEnd).replace(/\r$/, '');

            const f1 = header.indexOf(FIELD);
            const f2 = f1 >= 0 ? header.indexOf(FIELD, f1 + 1) : -1;
            const f3 = f2 >= 0 ? header.indexOf(FIELD, f2 + 1) : -1;
            const f4 = f3 >= 0 ? header.indexOf(FIELD, f3 + 1) : -1;
            const f5 = f4 >= 0 ? header.indexOf(FIELD, f4 + 1) : -1;
            const f6 = f5 >= 0 ? header.indexOf(FIELD, f5 + 1) : -1;

            if (f6 >= 0) {
                let pathAtCommit = rel;
                let linePos = headerEnd + 1;
                while (linePos < blockEnd) {
                    let nl = out.indexOf('\n', linePos);
                    if (nl < 0 || nl > blockEnd) { nl = blockEnd; }
                    const candidate = out.slice(linePos, nl).trim();
                    if (candidate) {
                        pathAtCommit = candidate;
                        break;
                    }
                    linePos = nl + 1;
                }
                commits.push({
                    hash: header.slice(0, f1),
                    parents: parseParents(header.slice(f1 + 1, f2)),
                    author: header.slice(f2 + 1, f3),
                    email: header.slice(f3 + 1, f4),
                    date: parseInt(header.slice(f4 + 1, f5), 10),
                    refs: parseRefs(header.slice(f5 + 1, f6)),
                    subject: header.slice(f6 + 1),
                    pathAtCommit
                });
            }
            pos = nextRec;
        }
        return commits;
    }

    fileLog(fsPath: string, maxCount = 500, signal?: AbortSignal): Promise<FileCommit[]> {
        return this.fileLogWithPaths(fsPath, maxCount, signal);
    }

    /** Content of file at commit. Empty string if file did not exist. */
    async show(hash: string, relPath: string, signal?: AbortSignal): Promise<string> {
        try {
            return await this.exec(['show', `${hash}:${relPath}`], { signal });
        } catch (e) {
            if (isAbortError(e)) { throw e; }
            return '';
        }
    }

    /**
     * Path the file had at `hash`, following renames back from its path today.
     * Walks the whole --follow log because git can only follow renames backwards
     * from a path that exists at the tip, not forwards from an old commit.
     */
    async pathAt(hash: string, fsPath: string): Promise<string> {
        const rel = this.relative(fsPath);
        try {
            const out = await this.exec([
                'log', '--follow', `--format=${RECORD}%H`, '--name-only', '--', rel
            ]);
            const needle = `${RECORD}${hash}`;
            const idx = out.indexOf(needle);
            if (idx < 0) { return rel; }
            const nextRec = out.indexOf(RECORD, idx + needle.length);
            const blockEnd = nextRec < 0 ? out.length : nextRec;
            const nl = out.indexOf('\n', idx + needle.length);
            if (nl < 0 || nl >= blockEnd) { return rel; }
            let p = nl + 1;
            while (p < blockEnd) {
                let end = out.indexOf('\n', p);
                if (end < 0 || end > blockEnd) { end = blockEnd; }
                const candidate = out.slice(p, end).trim();
                if (candidate) { return candidate; }
                p = end + 1;
            }
            return rel;
        } catch {
            return rel;
        }
    }

    async changedFiles(hash: string, signal?: AbortSignal): Promise<ChangedFile[]> {
        // One process for root, normal, merge, AND stash commits:
        // `git show --first-parent -m --root` diffs merges strictly against parent 1
        // and handles root commits without needing a fallback spawn.
        const out = await this.exec(
            ['show', '--first-parent', '-m', '--root', '--format=', '--name-status', '-M', hash],
            { signal }
        );
        return parseNameStatus(out);
    }

    /** Files differing between two arbitrary commits (fromHash -> toHash). */
    async diffCommits(fromHash: string, toHash: string, signal?: AbortSignal): Promise<ChangedFile[]> {
        const out = await this.exec(['diff', '--name-status', '-M', fromHash, toHash], { signal });
        return parseNameStatus(out);
    }

    async blameLine(
        fsPath: string,
        line: number,
        content?: string,
        signal?: AbortSignal
    ): Promise<BlameInfo | undefined> {
        const rel = this.relative(fsPath);
        const args = ['blame', '--porcelain', '-L', `${line},${line}`];
        if (content !== undefined) {
            args.push('--contents', '-');
        }
        args.push('--', rel);
        const out = await this.exec(args, {
            signal,
            stdin: content,
            maxBuffer: 10 * 1024 * 1024
        });
        if (!out) { return undefined; }

        const nl0 = out.indexOf('\n');
        const firstLine = nl0 < 0 ? out : out.slice(0, nl0);
        const sp = firstLine.indexOf(' ');
        const hash = sp > 0 ? firstLine.slice(0, sp) : firstLine;
        if (hash.length !== 40) { return undefined; }

        let author = '';
        let date = 0;
        let summary = '';
        let pos = nl0 < 0 ? out.length : nl0 + 1;
        while (pos < out.length) {
            let nl = out.indexOf('\n', pos);
            if (nl < 0) { nl = out.length; }
            const lineStr = out.slice(pos, nl).replace(/\r$/, '');
            if (lineStr.charCodeAt(0) === 9 /* '\t' */) { break; }
            if (lineStr.startsWith('author ')) { author = lineStr.slice(7); }
            else if (lineStr.startsWith('author-time ')) { date = parseInt(lineStr.slice(12), 10); }
            else if (lineStr.startsWith('summary ')) { summary = lineStr.slice(8); }
            pos = nl + 1;
        }

        const isUncommitted = hash === ZERO_HASH;
        return {
            hash,
            author: isUncommitted ? 'You' : author,
            date,
            summary: isUncommitted ? 'Uncommitted changes' : summary,
            isUncommitted
        };
    }

    /**
     * Blame for every line, indexed by line number - 1. `content` blames an
     * unsaved buffer so the result lines up with what the editor shows.
     */
    async blameFile(fsPath: string, content?: string, signal?: AbortSignal): Promise<BlameInfo[]> {
        const args = ['blame', '--porcelain'];
        if (content !== undefined) { args.push('--contents', '-'); }
        args.push('--', this.relative(fsPath));

        const out = await this.exec(args, { signal, stdin: content });

        // Porcelain repeats a commit's metadata only the first time it appears.
        // Reuse the same BlameInfo object across every line belonging to that commit
        // to cut memory allocations and let downstream caches deduplicate by reference/hash.
        const seen = new Map<string, BlameInfo>();
        const result: BlameInfo[] = [];
        const len = out.length;
        let pos = 0;

        while (pos < len) {
            let nl = out.indexOf('\n', pos);
            if (nl < 0) { nl = len; }
            const end = nl > pos && out.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
            const lineLen = end - pos;

            // Header format: "<40-hex-hash> <origLine> <finalLine>[ <numLines>]"
            if (lineLen >= 44 && out.charCodeAt(pos + 40) === 32) {
                const hash = out.slice(pos, pos + 40);
                const sp2 = out.indexOf(' ', pos + 41);
                if (sp2 > pos + 41 && sp2 < end) {
                    const sp3 = out.indexOf(' ', sp2 + 1);
                    const finalEnd = sp3 > sp2 && sp3 < end ? sp3 : end;
                    const finalLine = parseInt(out.slice(sp2 + 1, finalEnd), 10);
                    pos = nl + 1;

                    let info = seen.get(hash);
                    const isNew = info === undefined;
                    if (!info) {
                        const isUncommitted = hash === ZERO_HASH;
                        info = {
                            hash,
                            author: isUncommitted ? 'You' : '',
                            date: 0,
                            summary: isUncommitted ? 'Uncommitted changes' : '',
                            isUncommitted
                        };
                        seen.set(hash, info);
                    }

                    while (pos < len && out.charCodeAt(pos) !== 9 /* '\t' */) {
                        let mnl = out.indexOf('\n', pos);
                        if (mnl < 0) { mnl = len; }
                        if (isNew && !info.isUncommitted) {
                            const mend = mnl > pos && out.charCodeAt(mnl - 1) === 13 ? mnl - 1 : mnl;
                            const mline = out.slice(pos, mend);
                            if (mline.startsWith('author ')) { info.author = mline.slice(7); }
                            else if (mline.startsWith('author-time ')) { info.date = parseInt(mline.slice(12), 10); }
                            else if (mline.startsWith('summary ')) { info.summary = mline.slice(8); }
                        }
                        pos = mnl + 1;
                    }
                    // Skip the tab-prefixed source line.
                    if (pos < len && out.charCodeAt(pos) === 9) {
                        const snl = out.indexOf('\n', pos);
                        pos = snl < 0 ? len : snl + 1;
                    }

                    if (!Number.isNaN(finalLine) && finalLine > 0) {
                        result[finalLine - 1] = info;
                    }
                    continue;
                }
            }
            pos = nl + 1;
        }
        return result;
    }

    // ---------------------------------------------------------------- reading

    async commitDetail(hash: string, signal?: AbortSignal): Promise<CommitDetail> {
        const cacheKey = isHex40(hash) ? `${this.repoRoot}\0${hash}` : undefined;
        if (cacheKey) {
            const cached = commitDetailCache.get(cacheKey) as CommitDetail | undefined;
            if (cached) { return cached; }
        }

        // Single git process fetches commit metadata, --raw status/renames, AND --numstat +add/-del.
        const fmt = [
            '%H', '%P', '%an', '%ae', '%at', '%D', '%s', '%cn', '%ct', '%b'
        ].join(FIELD);
        const out = await this.exec(
            ['show', '--first-parent', '-m', '--root', '--raw', '--numstat', '-M', `--format=${fmt}${RECORD}`, hash],
            { signal }
        );

        const recIdx = out.indexOf(RECORD);
        const metaPart = recIdx >= 0 ? out.slice(0, recIdx) : out;
        const diffPart = recIdx >= 0 ? out.slice(recIdx + 1) : '';

        const [h, parents, author, email, date, refs, subject, committer, cdate, ...rest] =
            metaPart.split(FIELD);

        const detail: CommitDetail = {
            hash: h.trim(),
            parents: parseParents(parents ?? ''),
            author: author ?? '',
            email: email ?? '',
            date: parseInt(date, 10),
            refs: parseRefs(refs ?? ''),
            subject: subject ?? '',
            committer: committer ?? '',
            committerDate: parseInt(cdate, 10),
            // %b may itself contain the separator if a commit body does; rejoin.
            body: rest.join(FIELD).trim(),
            files: parseRawAndNumstat(diffPart)
        };

        if (cacheKey) {
            commitDetailCache.set(cacheKey, detail);
        }
        return detail;
    }

    /** Resolve a short hash, tag, or ref to a 40-char commit hash, or undefined. */
    async resolveCommit(rev: string, signal?: AbortSignal): Promise<string | undefined> {
        try {
            const out = (await this.exec(['rev-parse', '--verify', `${rev}^{commit}`], { signal })).trim();
            return isHex40(out) ? out : undefined;
        } catch (e) {
            if (isAbortError(e)) { throw e; }
            return undefined;
        }
    }

    async refs(signal?: AbortSignal): Promise<Ref[]> {
        const fmt = [
            '%(refname)', '%(objectname)', '%(upstream:short)', '%(upstream:track)', '%(HEAD)'
        ].join(FIELD);
        const out = await this.exec(
            ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags'],
            { signal }
        );
        const result: Ref[] = [];
        let start = 0;
        const len = out.length;
        while (start < len) {
            let end = out.indexOf('\n', start);
            if (end < 0) { end = len; }
            let lineEnd = end;
            if (lineEnd > start && out.charCodeAt(lineEnd - 1) === 13) { lineEnd--; }
            if (lineEnd > start) {
                const line = out.slice(start, lineEnd);
                const [fullName, hash, upstream, track, head] = line.split(FIELD);
                let type: RefType;
                let prefixLen: number;
                if (fullName.startsWith('refs/heads/')) {
                    type = 'head';
                    prefixLen = 11;
                } else if (fullName.startsWith('refs/tags/')) {
                    type = 'tag';
                    prefixLen = 10;
                } else {
                    type = 'remote';
                    prefixLen = 13; // 'refs/remotes/'.length
                }
                let ahead = 0;
                let behind = 0;
                if (track) {
                    const aIdx = track.indexOf('ahead ');
                    if (aIdx >= 0) { ahead = parseInt(track.slice(aIdx + 6), 10) || 0; }
                    const bIdx = track.indexOf('behind ');
                    if (bIdx >= 0) { behind = parseInt(track.slice(bIdx + 7), 10) || 0; }
                }
                result.push({
                    type,
                    name: fullName.slice(prefixLen),
                    fullName,
                    hash,
                    upstream: upstream || undefined,
                    ahead,
                    behind,
                    current: head === '*'
                });
            }
            start = end + 1;
        }
        // HEAD~ order is arbitrary from for-each-ref; current branch first, then name.
        result.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
        return result;
    }

    /** Branch name, or undefined when HEAD is detached. */
    async currentBranch(signal?: AbortSignal): Promise<string | undefined> {
        const name = (await this.exec(['branch', '--show-current'], { signal })).trim();
        return name || undefined;
    }

    async stashes(signal?: AbortSignal): Promise<Stash[]> {
        const out = await this.exec(
            ['stash', 'list', `--format=%gd${FIELD}%gs${FIELD}%at${RECORD}`],
            { signal }
        );
        return out
            .split(RECORD)
            .map(r => r.trim())
            .filter(Boolean)
            .map((r, index) => {
                const [name, gs, date] = r.split(FIELD);
                // %gs looks like "WIP on main: 1a2b3c subject" or "On main: message"
                const m = /^(?:WIP on|On) ([^:]+): (.*)$/s.exec(gs ?? '');
                return {
                    index,
                    name,
                    branch: m?.[1] ?? '',
                    subject: m?.[2] ?? gs ?? '',
                    date: parseInt(date, 10)
                };
            });
    }

    /** Recent reflog entries for quick recovery after hard resets / drops / rebases. */
    async reflog(maxCount = 50, signal?: AbortSignal): Promise<ReflogEntry[]> {
        const out = await this.exec(
            ['reflog', `-n`, String(maxCount), `--format=%gd${FIELD}%H${FIELD}%h${FIELD}%gs${FIELD}%at${RECORD}`],
            { signal }
        );
        const entries: ReflogEntry[] = [];
        for (const rec of out.split(RECORD)) {
            const trimmed = rec.trim();
            if (!trimmed) { continue; }
            const [selector, hash, shortHash, subject, date] = trimmed.split(FIELD);
            entries.push({
                selector,
                hash,
                shortHash,
                subject: subject ?? '',
                date: parseInt(date, 10) || 0
            });
        }
        return entries;
    }

    /** Files changed by a stash entry, as a diff against the commit it was made on. */
    stashFiles(name: string): Promise<ChangedFile[]> {
        return this.changedFiles(name);
    }

    // ---------------------------------------------------------------- writing
    // All local-only. Network operations are delegated to the built-in git
    // extension so its credential handling is reused instead of reimplemented.

    private execWrite(args: string[]): Promise<string> {
        return this.exec(args, { readOnly: false });
    }

    checkout(ref: string): Promise<string> {
        return this.execWrite(['checkout', ref]);
    }

    checkoutDetached(hash: string): Promise<string> {
        return this.execWrite(['checkout', '--detach', hash]);
    }

    restoreFileAt(hash: string, relPath: string): Promise<string> {
        return this.execWrite(['checkout', hash, '--', relPath]);
    }

    createBranch(name: string, startPoint: string, checkout: boolean): Promise<string> {
        return checkout
            ? this.execWrite(['checkout', '-b', name, startPoint])
            : this.execWrite(['branch', name, startPoint]);
    }

    deleteBranch(name: string, force: boolean): Promise<string> {
        return this.execWrite(['branch', force ? '-D' : '-d', name]);
    }

    renameBranch(from: string, to: string): Promise<string> {
        return this.execWrite(['branch', '-m', from, to]);
    }

    createTag(name: string, hash: string, message?: string): Promise<string> {
        return message
            ? this.execWrite(['tag', '-a', name, hash, '-m', message])
            : this.execWrite(['tag', name, hash]);
    }

    deleteTag(name: string): Promise<string> {
        return this.execWrite(['tag', '-d', name]);
    }

    merge(ref: string, noFastForward: boolean): Promise<string> {
        return this.execWrite(noFastForward ? ['merge', '--no-ff', ref] : ['merge', ref]);
    }

    rebase(onto: string): Promise<string> {
        return this.execWrite(['rebase', onto]);
    }

    cherryPick(hash: string): Promise<string> {
        return this.execWrite(['cherry-pick', hash]);
    }

    async revert(hash: string): Promise<string> {
        // -m 1 is required for merge commits and rejected for ordinary ones,
        // so pick based on the actual parent count without diffing files.
        const parents = await this.parentsOf(hash);
        return this.execWrite(
            parents.length > 1 ? ['revert', '--no-edit', '-m', '1', hash] : ['revert', '--no-edit', hash]
        );
    }

    // ------------------------------------------------------- history rewriting

    /** Nothing staged or modified. Untracked files do not block a rebase. */
    async isClean(): Promise<boolean> {
        return (await this.exec(['status', '--porcelain', '--untracked-files=no'])).trim() === '';
    }

    async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
        try {
            await this.exec(['merge-base', '--is-ancestor', ancestor, descendant]);
            return true;
        } catch {
            return false;
        }
    }

    async parentsOf(hash: string): Promise<string[]> {
        const out = await this.exec(['rev-list', '--parents', '-n', '1', hash]);
        return out.trim().split(' ').slice(1);
    }

    /** Fetch parents for many commits in a single git invocation. */
    async parentsOfMany(hashes: string[]): Promise<Map<string, string[]>> {
        const map = new Map<string, string[]>();
        if (hashes.length === 0) { return map; }
        const out = await this.exec(['rev-list', '--no-walk', '--parents', ...hashes]);
        for (const line of out.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) { continue; }
            const parts = trimmed.split(' ');
            map.set(parts[0], parts.slice(1));
        }
        return map;
    }

    /** Fetch subjects for many commits in a single git invocation (no diffing). */
    async commitSubjects(hashes: string[]): Promise<Map<string, string>> {
        const map = new Map<string, string>();
        if (hashes.length === 0) { return map; }
        const out = await this.exec(['show', '-s', `--format=%H${FIELD}%s${RECORD}`, ...hashes]);
        for (const rec of out.split(RECORD)) {
            const trimmed = rec.replace(/^\r?\n/, '');
            if (!trimmed) { continue; }
            const sep = trimmed.indexOf(FIELD);
            if (sep > 0) {
                map.set(trimmed.slice(0, sep), trimmed.slice(sep + 1));
            }
        }
        return map;
    }

    /**
     * Why `hashes` cannot be squashed, or undefined when they can. Expects them
     * newest first: they must form an unbroken first-parent chain, contain no
     * merge commit, and not reach the repository's first commit.
     */
    async squashProblem(hashes: string[]): Promise<string | undefined> {
        if (hashes.length < 2) {
            return 'Select at least two commits to squash.';
        }
        const parentsMap = await this.parentsOfMany(hashes);
        for (let i = 0; i < hashes.length; i++) {
            const p = parentsMap.get(hashes[i]) ?? [];
            const short = hashes[i].substring(0, 8);
            if (p.length > 1) {
                return `${short} is a merge commit, which cannot be squashed.`;
            }
            if (p.length === 0) {
                return `${short} is the first commit of the repository, which cannot be squashed.`;
            }
            if (i + 1 < hashes.length && p[0] !== hashes[i + 1]) {
                return 'Selected commits must be consecutive in history, with no other commit between them.';
            }
        }
        return undefined;
    }

    /**
     * Move `branch` to `rewritten` by replaying everything after `replaced` onto
     * it. The replayed commits keep their trees, so this cannot conflict — but if
     * git stops anyway, unwind rather than leaving a detached or half-rebased HEAD.
     */
    private async replayOnto(rewritten: string, replaced: string, branch: string): Promise<void> {
        try {
            await this.execWrite(['rebase', '--onto', rewritten, replaced, branch]);
        } catch (e) {
            await this.execWrite(['rebase', '--abort']).catch(() => undefined);
            await this.execWrite(['checkout', branch]).catch(() => undefined);
            throw e;
        }
    }

    /** Replace a commit's message, rewriting every commit after it. */
    async rewordCommit(hash: string, message: string): Promise<void> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const head = (await this.exec(['rev-parse', 'HEAD'])).trim();
        if (head === hash) {
            await this.execWrite(['commit', '--amend', '-m', message]);
            return;
        }
        await this.execWrite(['checkout', '--detach', hash]);
        try {
            await this.execWrite(['commit', '--amend', '-m', message]);
        } catch (e) {
            await this.execWrite(['checkout', branch]).catch(() => undefined);
            throw e;
        }
        const rewritten = (await this.exec(['rev-parse', 'HEAD'])).trim();
        await this.replayOnto(rewritten, hash, branch);
    }

    /** Why `hashes` cannot be dropped, or undefined when they can. */
    async dropProblem(hashes: string[]): Promise<string | undefined> {
        if (hashes.length === 0) {
            return 'Select at least one commit to drop.';
        }
        const parentsMap = await this.parentsOfMany(hashes);
        for (let i = 0; i < hashes.length; i++) {
            const p = parentsMap.get(hashes[i]) ?? [];
            const short = hashes[i].substring(0, 8);
            if (p.length > 1) {
                return `${short} is a merge commit. Dropping it would flatten the branch it merged in; revert it instead.`;
            }
            if (p.length === 0) {
                return `${short} is the first commit of the repository, which cannot be dropped.`;
            }
        }
        return undefined;
    }

    /**
     * Remove commits from the branch entirely. Newest first, so every hash still
     * waiting to be dropped keeps its identity while the commits after it are
     * replayed — which is also why the selection need not be consecutive.
     *
     * Unlike a reword or squash this replays commits onto a *different* tree, so
     * it genuinely can conflict. `replayOnto` aborts on failure; the error then
     * says how far the run got rather than leaving a half-dropped branch.
     */
    async dropCommits(hashes: string[]): Promise<void> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        for (let i = 0; i < hashes.length; i++) {
            try {
                await this.replayOnto(`${hashes[i]}^`, hashes[i], branch);
            } catch (e) {
                const progress = i === 0
                    ? 'Nothing was dropped.'
                    : `The ${i} newer commit${i === 1 ? '' : 's'} were dropped; the rest were left alone.`;
                throw new Error(
                    `${hashes[i].substring(0, 8)} cannot be dropped — a later commit builds on it. ` +
                    `${progress}\n\n${(e as Error).message}`
                );
            }
        }
    }

    /**
     * Combine `hashes` (newest first, consecutive) into one commit. Validate with
     * `squashProblem` first; this assumes the selection is already sound.
     */
    async squashCommits(hashes: string[], message: string): Promise<void> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const newest = hashes[0];
        const oldest = hashes[hashes.length - 1];

        await this.execWrite(['checkout', '--detach', newest]);
        let squashed: string;
        try {
            // Soft reset keeps the newest commit's tree in the index, so one
            // commit on top of the oldest one's parent carries all the changes.
            await this.execWrite(['reset', '--soft', `${oldest}^`]);
            await this.execWrite(['commit', '-m', message]);
            squashed = (await this.exec(['rev-parse', 'HEAD'])).trim();
        } catch (e) {
            await this.execWrite(['checkout', '--force', branch]).catch(() => undefined);
            throw e;
        }
        await this.replayOnto(squashed, newest, branch);
    }

    reset(hash: string, mode: 'soft' | 'mixed' | 'hard'): Promise<string> {
        return this.execWrite(['reset', `--${mode}`, hash]);
    }

    stashPush(message: string | undefined, includeUntracked: boolean): Promise<string> {
        const args = ['stash', 'push'];
        if (includeUntracked) { args.push('--include-untracked'); }
        if (message) { args.push('-m', message); }
        return this.execWrite(args);
    }

    stashApply(name: string, pop: boolean): Promise<string> {
        return this.execWrite(['stash', pop ? 'pop' : 'apply', name]);
    }

    stashDrop(name: string): Promise<string> {
        return this.execWrite(['stash', 'drop', name]);
    }
}
