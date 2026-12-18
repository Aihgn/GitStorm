import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitDetailCache, getRepoGeneration, repoRootCache, sharedRefsCache } from './cache';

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
    status: string; // A M D R U...
    path: string;
    oldPath?: string; // for renames
    additions?: number;
    deletions?: number;
}

export interface WorkingTreeStatus {
    staged: number;
    unstaged: number;
    untracked: number;
    files: ChangedFile[];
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
    stdin?: string | Buffer;
    maxBuffer?: number;
}

interface RawCommit {
    hash: string;
    tree: string;
    parents: string[];
    authorRaw: string;
    committerRaw: string;
    message: string;
}

interface FastImportSpec {
    tree: string;
    parents: string[];
    authorRaw: string;
    committerRaw: string;
    message: string;
}

type MergeTreeResult =
    | { ok: true; tree: string }
    | { ok: false; tree: string; conflicts: string[] };

const FIELD = '\x1f';
const RECORD = '\x1e';
const ZERO_HASH = '0000000000000000000000000000000000000000';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const REWRITE_REF = 'refs/gitstorm/rewrite';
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

function normalizePathKey(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

/** Parse NUL-separated `git diff --numstat -z` entries into `path -> [add, del]`. */
function parseZNumstat(out: string, target: Map<string, { add: number; del: number }>): void {
    const tokens = out.split('\0');
    let i = 0;
    while (i < tokens.length) {
        const tok = tokens[i];
        if (!tok) { i++; continue; }
        const t1 = tok.indexOf('\t');
        const t2 = t1 >= 0 ? tok.indexOf('\t', t1 + 1) : -1;
        if (t1 < 0 || t2 < 0) { i++; continue; }
        const addStr = tok.slice(0, t1);
        const delStr = tok.slice(t1 + 1, t2);
        let filePath = tok.slice(t2 + 1);
        if (filePath === '') {
            // Rename in -z format: "<add>\t<del>\t\0old\0new\0"
            filePath = tokens[i + 2] ?? '';
            i += 3;
        } else {
            i++;
        }
        if (filePath && addStr !== '-' && delStr !== '-') {
            const add = parseInt(addStr, 10);
            const del = parseInt(delStr, 10);
            if (!Number.isNaN(add) && !Number.isNaN(del)) {
                const prev = target.get(filePath);
                if (prev) {
                    prev.add += add;
                    prev.del += del;
                } else {
                    target.set(filePath, { add, del });
                }
            }
        }
    }
}

function splitNonEmptyLines(out: string): string[] {
    return out.split(/\r?\n/).filter(Boolean);
}

/**
 * Persistent `git merge-tree --write-tree --name-only --no-messages --stdin`
 * session so replaying N commits runs in a single child process.
 */
class MergeTreeSession {
    private child: cp.ChildProcessWithoutNullStreams;
    private buf = '';
    private closed = false;
    private pending: { resolve: (r: MergeTreeResult) => void; reject: (e: Error) => void } | undefined;
    private exitErr: Error | undefined;

    constructor(repoRoot: string) {
        this.child = cp.spawn(
            'git',
            ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '--stdin'],
            { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        this.child.stdout.setEncoding('utf8');
        let stderr = '';
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', d => { stderr += d; });
        this.child.stdout.on('data', chunk => {
            this.buf += chunk;
            this.drain();
        });
        this.child.on('error', err => this.failAll(err));
        this.child.on('close', code => {
            this.closed = true;
            if (this.pending) {
                this.failAll(new Error(stderr.trim() || `git merge-tree exited with code ${code}`));
            }
        });
    }

    private failAll(err: Error): void {
        this.exitErr = err;
        if (this.pending) {
            const p = this.pending;
            this.pending = undefined;
            p.reject(err);
        }
    }

    private drain(): void {
        if (!this.pending) { return; }
        const end = this.buf.indexOf('\0\0');
        if (end < 0) { return; }
        const frame = this.buf.slice(0, end);
        this.buf = this.buf.slice(end + 2);
        const parts = frame.split('\0');
        const ok = parts[0] === '1';
        const tree = parts[1] ?? '';
        const conflicts = ok ? [] : parts.slice(2).filter(Boolean);
        const p = this.pending;
        this.pending = undefined;
        p.resolve({ ok, tree, conflicts });
    }

    merge(base: string, tree1: string, tree2: string): Promise<MergeTreeResult> {
        if (this.exitErr) { return Promise.reject(this.exitErr); }
        if (this.closed) { return Promise.reject(new Error('merge-tree session closed')); }
        return new Promise((resolve, reject) => {
            this.pending = { resolve, reject };
            this.child.stdin.write(`${base} -- ${tree1} ${tree2}\n`);
            this.drain();
        });
    }

    close(): void {
        if (!this.closed) {
            this.closed = true;
            try { this.child.stdin.end(); } catch { /* ignore */ }
        }
    }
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

    private execRaw(args: string[], options?: ExecOptions): Promise<{ code: number; stdout: Buffer; stderr: string }> {
        const fullArgs = ['-c', 'core.quotepath=false', ...args];
        return new Promise((resolve, reject) => {
            const child = cp.execFile(
                'git',
                fullArgs,
                {
                    cwd: this.repoRoot,
                    maxBuffer: options?.maxBuffer ?? 100 * 1024 * 1024,
                    encoding: 'buffer',
                    env: options?.readOnly === false ? undefined : READ_ENV
                },
                (err, stdout, stderr) => {
                    const code = err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
                        ? (err as unknown as { code: number }).code
                        : (err ? 1 : 0);
                    if (err && code === 128) {
                        reject(new Error(stderr.toString('utf8').trim() || err.message));
                        return;
                    }
                    resolve({
                        code,
                        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
                        stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr)
                    });
                }
            );
            if (options?.stdin !== undefined && child.stdin) {
                child.stdin.on('error', () => { /* ignore */ });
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
            dir = path.dirname(fsPath);
        }

        const key = normalizePathKey(dir);
        if (repoRootCache.has(key)) {
            return repoRootCache.get(key) ?? undefined;
        }

        // Fast ancestor-cache lookup: walk parent dirs until hitting a cached root
        // (stopping if a nested `.git` exists along the way so submodules stay isolated).
        let cur = path.resolve(dir);
        while (true) {
            const parent = path.dirname(cur);
            if (parent === cur) { break; }
            if (fs.existsSync(path.join(cur, '.git'))) { break; }
            cur = parent;
            const ancestorKey = normalizePathKey(cur);
            if (repoRootCache.has(ancestorKey)) {
                const cachedRoot = repoRootCache.get(ancestorKey);
                if (cachedRoot) {
                    repoRootCache.set(key, cachedRoot);
                    return cachedRoot;
                }
                break;
            }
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
                    if (root) {
                        repoRootCache.set(normalizePathKey(root), root);
                    }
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

    /** Count commits between `hash` and `scope` (or `--all`) for fast deep reveal. */
    async commitDistance(hash: string, scope?: string, signal?: AbortSignal): Promise<number | undefined> {
        try {
            const args = ['rev-list', '--count'];
            if (scope) {
                args.push(`${hash}..${scope}`);
            } else {
                args.push('--exclude=refs/stash', '--all', `^${hash}`);
            }
            const out = (await this.exec(args, { signal })).trim();
            const n = parseInt(out, 10);
            return Number.isNaN(n) ? undefined : n;
        } catch (e) {
            if (isAbortError(e)) { throw e; }
            return undefined;
        }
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

        const seen = new Map<string, BlameInfo>();
        const result: BlameInfo[] = [];
        const len = out.length;
        let pos = 0;

        while (pos < len) {
            let nl = out.indexOf('\n', pos);
            if (nl < 0) { nl = len; }
            const end = nl > pos && out.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
            const lineLen = end - pos;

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
        if (signal?.aborted) { throw makeAbortError(); }
        const cacheKey = `${this.repoRoot}\0${getRepoGeneration()}`;
        let promise = sharedRefsCache.get(cacheKey) as Promise<Ref[]> | undefined;
        if (!promise) {
            promise = this.fetchRefs().finally(() => {
                if (sharedRefsCache.get(cacheKey) === promise) {
                    sharedRefsCache.delete(cacheKey);
                }
            });
            sharedRefsCache.set(cacheKey, promise);
        }
        if (!signal) { return promise; }
        return new Promise<Ref[]>((resolve, reject) => {
            const onAbort = () => reject(makeAbortError());
            signal.addEventListener('abort', onAbort, { once: true });
            promise!.then(
                res => { signal.removeEventListener('abort', onAbort); resolve(res); },
                err => { signal.removeEventListener('abort', onAbort); reject(err); }
            );
        });
    }

    private async fetchRefs(): Promise<Ref[]> {
        const fmt = [
            '%(refname)', '%(objectname)', '%(upstream:short)', '%(upstream:track)', '%(HEAD)'
        ].join(FIELD);
        const out = await this.exec(
            ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags']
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
                    prefixLen = 13;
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
        result.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
        return result;
    }

    /** Branch name, or undefined when HEAD is detached. */
    async currentBranch(signal?: AbortSignal): Promise<string | undefined> {
        const name = (await this.exec(['branch', '--show-current'], { signal })).trim();
        return name || undefined;
    }

    /** Summary and file list of staged, unstaged, and untracked working tree changes. */
    async workingTreeStatus(signal?: AbortSignal): Promise<WorkingTreeStatus> {
        const [porcelain, unstagedNum, stagedNum] = await Promise.all([
            this.exec(['status', '--porcelain=v1', '-z', '-uall'], { signal }),
            this.exec(['diff', '--numstat', '-z'], { signal }),
            this.exec(['diff', '--cached', '--numstat', '-z'], { signal })
        ]);

        const stats = new Map<string, { add: number; del: number }>();
        parseZNumstat(unstagedNum, stats);
        parseZNumstat(stagedNum, stats);

        let staged = 0;
        let unstaged = 0;
        let untracked = 0;
        const files: ChangedFile[] = [];

        const tokens = porcelain.split('\0');
        let i = 0;
        while (i < tokens.length) {
            const entry = tokens[i];
            if (!entry || entry.length < 4) { i++; continue; }
            const x = entry[0];
            const y = entry[1];
            const filePath = entry.slice(3);
            let oldPath: string | undefined;
            if (x === 'R' || x === 'C') {
                oldPath = tokens[i + 1];
                i += 2;
            } else {
                i++;
            }

            let status = 'M';
            if (x === '?' && y === '?') {
                untracked++;
                status = 'U';
            } else {
                if (x !== ' ' && x !== '?') { staged++; }
                if (y !== ' ' && y !== '?') { unstaged++; }
                status = (x !== ' ' && x !== '?') ? x : y;
            }

            const st = stats.get(filePath);
            files.push({
                status,
                path: filePath,
                oldPath,
                additions: st?.add,
                deletions: st?.del
            });
        }

        return { staged, unstaged, untracked, files };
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

    /** Export unified patch text for one or more commits (ordered oldest to newest if array). */
    async formatPatch(hashes: string[], signal?: AbortSignal): Promise<string> {
        if (hashes.length === 0) { return ''; }
        if (hashes.length === 1) {
            return this.exec(['format-patch', '--stdout', '-1', hashes[0]], { signal });
        }
        const oldestFirst = [...hashes].reverse();
        return this.exec(['show', '--patch', '--first-parent', ...oldestFirst], { signal });
    }

    /** Files changed by a stash entry, as a diff against the commit it was made on. */
    stashFiles(name: string): Promise<ChangedFile[]> {
        return this.changedFiles(name);
    }

    // ---------------------------------------------------------------- writing

    private execWrite(args: string[], options?: ExecOptions): Promise<string> {
        return this.exec(args, { ...options, readOnly: false });
    }

    async checkout(ref: string): Promise<string> {
        try {
            return await this.execWrite(['checkout', ref]);
        } catch (e) {
            const msg = (e as Error).message;
            // If blocked only by local modifications, attempt a safe 3-way merge checkout (`-m`),
            // checking first whether merge would produce conflict markers? Actually `git checkout -m`
            // cleanly merges non-overlapping edits on the same file without stashing!
            if (/local changes to the following files would be overwritten/i.test(msg)) {
                return await this.execWrite(['checkout', '--merge', ref]);
            }
            throw e;
        }
    }

    async checkoutDetached(hash: string): Promise<string> {
        try {
            return await this.execWrite(['checkout', '--detach', hash]);
        } catch (e) {
            const msg = (e as Error).message;
            if (/local changes to the following files would be overwritten/i.test(msg)) {
                return await this.execWrite(['checkout', '--merge', '--detach', hash]);
            }
            throw e;
        }
    }

    restoreFileAt(hash: string, relPath: string): Promise<string> {
        return this.execWrite(['checkout', hash, '--', relPath]);
    }

    discardWorkingTree(): Promise<string> {
        return this.execWrite(['reset', '--hard', 'HEAD']).then(() =>
            this.execWrite(['clean', '-fd'])
        );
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

    // -------------------------------------------- in-memory plumbing helpers

    private async readSingleRawCommit(rev: string): Promise<RawCommit> {
        const list = await this.readCommitChain(['-n', '1', rev]);
        if (list.length === 0) {
            throw new Error(`Commit not found: ${rev}`);
        }
        return list[0];
    }

    private async readCommitChain(logArgs: string[]): Promise<RawCommit[]> {
        const fmt = `%H${FIELD}%T${FIELD}%P${FIELD}%an <%ae> %ad${FIELD}%cn <%ce> %cd${FIELD}%B${RECORD}`;
        const out = await this.exec([
            'log', '--reverse', '--topo-order', '--date=raw', `--format=${fmt}`, ...logArgs
        ]);
        const commits: RawCommit[] = [];
        const len = out.length;
        let pos = 0;

        while (pos < len) {
            const recEnd = out.indexOf(RECORD, pos);
            const end = recEnd < 0 ? len : recEnd;
            let start = pos;
            while (start < end) {
                const c = out.charCodeAt(start);
                if (c === 10 || c === 13) { start++; } else { break; }
            }
            if (start < end) {
                const f1 = out.indexOf(FIELD, start);
                const f2 = f1 >= 0 && f1 < end ? out.indexOf(FIELD, f1 + 1) : -1;
                const f3 = f2 >= 0 && f2 < end ? out.indexOf(FIELD, f2 + 1) : -1;
                const f4 = f3 >= 0 && f3 < end ? out.indexOf(FIELD, f3 + 1) : -1;
                const f5 = f4 >= 0 && f4 < end ? out.indexOf(FIELD, f4 + 1) : -1;
                if (f5 >= 0 && f5 < end) {
                    let msg = out.slice(f5 + 1, end);
                    if (msg.endsWith('\r\n')) { msg = msg.slice(0, -2); }
                    else if (msg.endsWith('\n')) { msg = msg.slice(0, -1); }
                    commits.push({
                        hash: out.slice(start, f1),
                        tree: out.slice(f1 + 1, f2),
                        parents: parseParents(out.slice(f2 + 1, f3)),
                        authorRaw: out.slice(f3 + 1, f4),
                        committerRaw: out.slice(f4 + 1, f5),
                        message: msg
                    });
                }
            }
            if (recEnd < 0) { break; }
            pos = recEnd + 1;
        }
        return commits;
    }

    /**
     * Synthesize any chain of commits in a single `git fast-import` process using
     * existing tree OIDs (`M 040000 <tree> ""`). Parents may be 40-char SHAs or `:mark`.
     */
    private async fastImportCommits(specs: FastImportSpec[]): Promise<string> {
        if (specs.length === 0) {
            throw new Error('fastImportCommits requires at least one commit');
        }
        const chunks: Buffer[] = [];
        for (let i = 0; i < specs.length; i++) {
            const c = specs[i];
            const mark = i + 1;
            const msgBuf = Buffer.from(c.message, 'utf8');
            let header =
                `commit ${REWRITE_REF}\n` +
                `mark :${mark}\n` +
                `author ${c.authorRaw}\n` +
                `committer ${c.committerRaw}\n` +
                `data ${msgBuf.length}\n`;
            chunks.push(Buffer.from(header, 'utf8'), msgBuf, Buffer.from('\n', 'utf8'));

            let tail = '';
            if (c.parents.length > 0) {
                tail += `from ${c.parents[0]}\n`;
                for (let p = 1; p < c.parents.length; p++) {
                    tail += `merge ${c.parents[p]}\n`;
                }
            }
            if (c.tree === EMPTY_TREE) {
                tail += 'deleteall\n';
            } else {
                tail += `deleteall\nM 040000 ${c.tree} ""\n`;
            }
            chunks.push(Buffer.from(tail, 'utf8'));
        }
        chunks.push(Buffer.from(`get-mark :${specs.length}\ndone\n`, 'utf8'));

        const out = await this.execWrite(
            ['fast-import', '--quiet', '--done', '--force'],
            { stdin: Buffer.concat(chunks) }
        );
        const newHead = out.trim();
        if (!isHex40(newHead)) {
            throw new Error(`fast-import returned unexpected hash: ${newHead}`);
        }
        return newHead;
    }

    private async mergeTreeSingle(base: string, branch1: string, branch2: string): Promise<MergeTreeResult> {
        const res = await this.execRaw([
            'merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${base}`, branch1, branch2
        ]);
        const lines = splitNonEmptyLines(res.stdout.toString('utf8'));
        const tree = lines[0] ?? '';
        if (res.code === 0 && isHex40(tree)) {
            return { ok: true, tree };
        }
        return { ok: false, tree, conflicts: lines.slice(1) };
    }

    private async deleteRewriteRef(): Promise<void> {
        await this.execWrite(['update-ref', '-d', REWRITE_REF]).catch(() => undefined);
    }

    /**
     * Atomically move `branch` from `oldHead` to `newHead`.
     * - When `treeUnchanged` is true (squash, reword): only updates the branch ref
     *   in `.git/refs`, leaving Index and Working Tree 100% untouched.
     * - When `treeUnchanged` is false (drop, rebase, cherry-pick, revert, move):
     *   updates only the changed paths via `git read-tree -u -m`, falling back to
     *   an in-memory 3-way index + line-level `merge-file` when an affected file
     *   also has uncommitted local edits — zero stash, zero restore.
     */
    private async updateBranchAndCleanup(
        branch: string,
        oldHead: string,
        newHead: string,
        reflogMsg: string
    ): Promise<void> {
        const cleanMsg = reflogMsg.replace(/[\r\n]/g, ' ');
        await this.execWrite(
            ['update-ref', '-m', cleanMsg, '--stdin'],
            { stdin: `update refs/heads/${branch} ${newHead} ${oldHead}\ndelete ${REWRITE_REF}\n` }
        );
    }

    private async transitionWorktree(
        branch: string,
        oldHead: string,
        newHead: string,
        reflogMsg: string,
        treeUnchanged: boolean
    ): Promise<void> {
        try {
            if (treeUnchanged) {
                await this.updateBranchAndCleanup(branch, oldHead, newHead, reflogMsg);
                return;
            }

            try {
                await this.execWrite(['read-tree', '-u', '-m', oldHead, newHead]);
                await this.updateBranchAndCleanup(branch, oldHead, newHead, reflogMsg);
                return;
            } catch {
                // `read-tree -u -m` rejects if a path changed in `oldHead..newHead` also
                // has staged or unstaged edits. Perform a clean 3-way merge without stash!
            }

            const oldIndexTree = (await this.exec(['write-tree'])).trim();
            const idxMerge = await this.mergeTreeSingle(oldHead, newHead, oldIndexTree);
            if (!idxMerge.ok) {
                throw new Error(
                    `Staged changes conflict directly with this operation in: ${idxMerge.conflicts.join(', ')}. ` +
                    `Nothing was changed.`
                );
            }

            const [changedRaw, unstagedRaw] = await Promise.all([
                this.exec(['diff', '--name-only', '-z', oldHead, newHead]),
                this.exec(['diff', '--name-only', '-z'])
            ]);
            const changedPaths = changedRaw.split('\0').filter(Boolean);
            const unstagedDirty = new Set(unstagedRaw.split('\0').filter(Boolean));
            const overlapping = changedPaths.filter(p => unstagedDirty.has(p));

            // Phase A: compute all line-level 3-way merges in temp files BEFORE modifying index/disk.
            const mergedBuffers = new Map<string, Buffer>();
            if (overlapping.length > 0) {
                const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitstorm-m3-'));
                try {
                    for (let idx = 0; idx < overlapping.length; idx++) {
                        const rel = overlapping[idx];
                        const absWork = path.join(this.repoRoot, rel);
                        if (!fs.existsSync(absWork)) {
                            throw new Error(
                                `Uncommitted deletion of "${rel}" conflicts with this operation. Nothing was changed.`
                            );
                        }
                        const [baseRes, oursRes] = await Promise.all([
                            this.execRaw(['show', `${oldIndexTree}:${rel}`]),
                            this.execRaw(['show', `${idxMerge.tree}:${rel}`])
                        ]);
                        const baseFile = path.join(tmpDir, `base-${idx}`);
                        const newFile = path.join(tmpDir, `new-${idx}`);
                        await Promise.all([
                            fs.promises.writeFile(baseFile, baseRes.code === 0 ? baseRes.stdout : Buffer.alloc(0)),
                            fs.promises.writeFile(newFile, oursRes.code === 0 ? oursRes.stdout : Buffer.alloc(0))
                        ]);

                        const merged = await this.execRaw(['merge-file', '-p', absWork, baseFile, newFile]);
                        if (merged.code !== 0) {
                            throw new Error(
                                `Uncommitted changes in "${rel}" conflict directly with this operation. Nothing was changed.`
                            );
                        }
                        mergedBuffers.set(rel, merged.stdout);
                    }
                } finally {
                    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
                }
            }

            // Phase B: all merges succeeded cleanly — apply index + affected worktree files + ref atomically.
            await this.execWrite(['read-tree', '--reset', idxMerge.tree]);

            if (changedPaths.length > 0) {
                const presentRaw = await this.exec([
                    'ls-tree', '--name-only', '-z', '-r', idxMerge.tree, '--', ...changedPaths
                ]);
                const presentSet = new Set(presentRaw.split('\0').filter(Boolean));
                const toCheckout: string[] = [];

                for (const rel of changedPaths) {
                    const merged = mergedBuffers.get(rel);
                    if (merged !== undefined) {
                        const abs = path.join(this.repoRoot, rel);
                        await fs.promises.mkdir(path.dirname(abs), { recursive: true });
                        await fs.promises.writeFile(abs, merged);
                    } else if (presentSet.has(rel)) {
                        toCheckout.push(rel);
                    } else {
                        await fs.promises.unlink(path.join(this.repoRoot, rel)).catch(() => undefined);
                    }
                }
                if (toCheckout.length > 0) {
                    await this.execWrite(['checkout-index', '-f', '--', ...toCheckout]);
                }
            }

            await this.updateBranchAndCleanup(branch, oldHead, newHead, reflogMsg);
        } catch (err) {
            await this.deleteRewriteRef();
            throw err;
        }
    }

    // ------------------------------------------------------- history rewriting

    async rebase(onto: string): Promise<string> {
        const branch = await this.currentBranch();
        if (!branch) {
            return this.execWrite(['rebase', onto]);
        }
        const [oldHead, ontoHash] = await Promise.all([
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.resolveCommit(onto)
        ]);
        if (!ontoHash) {
            throw new Error(`Invalid rebase target: ${onto}`);
        }
        if (await this.isAncestor(ontoHash, oldHead)) {
            return `Current branch is already up to date with ${onto}.`;
        }
        if (await this.isAncestor(oldHead, ontoHash)) {
            await this.transitionWorktree(branch, oldHead, ontoHash, `rebase: fast-forward onto ${onto}`, false);
            return `Fast-forwarded ${branch} to ${onto}.`;
        }

        const chain = await this.readCommitChain(['--first-parent', `${ontoHash}..${oldHead}`]);
        if (chain.length === 0) { return ''; }
        const ontoTree = (await this.exec(['rev-parse', `${ontoHash}^{tree}`])).trim();

        const session = new MergeTreeSession(this.repoRoot);
        const specs: FastImportSpec[] = [];
        try {
            let curTree = ontoTree;
            for (let i = 0; i < chain.length; i++) {
                const c = chain[i];
                const baseTree = c.parents[0] ? `${c.parents[0]}^{tree}` : EMPTY_TREE;
                const res = await session.merge(baseTree, curTree, c.tree);
                if (!res.ok) {
                    throw new Error(
                        `Rebase conflict on ${c.hash.substring(0, 8)} (${(c.message.split(/\r?\n/, 1)[0] ?? '').slice(0, 50)}) in: ${res.conflicts.join(', ')}. Nothing was changed.`
                    );
                }
                curTree = res.tree;
                specs.push({
                    tree: curTree,
                    parents: [i === 0 ? ontoHash : `:${i}`],
                    authorRaw: c.authorRaw,
                    committerRaw: c.committerRaw,
                    message: c.message
                });
            }
        } finally {
            session.close();
        }

        const newHead = await this.fastImportCommits(specs);
        await this.transitionWorktree(branch, oldHead, newHead, `rebase: onto ${onto}`, false);
        return `Rebased ${chain.length} commit(s) onto ${onto}.`;
    }

    async cherryPick(hash: string): Promise<string> {
        const [branch, parents] = await Promise.all([
            this.currentBranch(),
            this.parentsOf(hash)
        ]);
        if (!branch || parents.length > 1) {
            return this.execWrite(['cherry-pick', hash]);
        }
        const [oldHead, c] = await Promise.all([
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.readSingleRawCommit(hash)
        ]);
        const base = parents[0] || EMPTY_TREE;
        const res = await this.mergeTreeSingle(base, oldHead, c.hash);
        if (!res.ok) {
            throw new Error(
                `Cherry-pick of ${hash.substring(0, 8)} conflicts in: ${res.conflicts.join(', ')}. Nothing was changed.`
            );
        }
        const newHead = await this.fastImportCommits([{
            tree: res.tree,
            parents: [oldHead],
            authorRaw: c.authorRaw,
            committerRaw: c.committerRaw,
            message: c.message
        }]);
        await this.transitionWorktree(branch, oldHead, newHead, `cherry-pick: ${hash.substring(0, 8)}`, false);
        return newHead;
    }

    async revert(hash: string): Promise<string> {
        const [branch, parents] = await Promise.all([
            this.currentBranch(),
            this.parentsOf(hash)
        ]);
        if (!branch || parents.length === 0) {
            return this.execWrite(
                parents.length > 1 ? ['revert', '--no-edit', '-m', '1', hash] : ['revert', '--no-edit', hash]
            );
        }
        const [oldHead, c] = await Promise.all([
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.readSingleRawCommit(hash)
        ]);
        // Reverse 3-way merge: base = commit, ours = HEAD, theirs = commit's first parent.
        const res = await this.mergeTreeSingle(c.hash, oldHead, parents[0]);
        if (!res.ok) {
            throw new Error(
                `Revert of ${hash.substring(0, 8)} conflicts in: ${res.conflicts.join(', ')}. Nothing was changed.`
            );
        }
        const subject = c.message.split(/\r?\n/, 1)[0] ?? hash.substring(0, 8);
        const revertMsg = `Revert "${subject}"\n\nThis reverts commit ${c.hash}.`;
        const newHead = await this.fastImportCommits([{
            tree: res.tree,
            parents: [oldHead],
            authorRaw: c.committerRaw,
            committerRaw: c.committerRaw,
            message: revertMsg
        }]);
        await this.transitionWorktree(branch, oldHead, newHead, `revert: ${hash.substring(0, 8)}`, false);
        return newHead;
    }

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
     * Replace a commit's message in-memory via `fast-import` + `update-ref`.
     * Never touches the index or working tree, so staged/unstaged edits stay intact.
     */
    async rewordCommit(hash: string, message: string): Promise<void> {
        const [branch, oldHead] = await Promise.all([
            this.currentBranch(),
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim())
        ]);
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const [target, desc] = await Promise.all([
            this.readSingleRawCommit(hash),
            oldHead === hash
                ? Promise.resolve([])
                : this.readCommitChain(['--ancestry-path', `${hash}..${oldHead}`])
        ]);

        const chain = [target, ...desc];
        const rewriteMap = new Map<string, string>();
        const specs: FastImportSpec[] = [];

        for (let i = 0; i < chain.length; i++) {
            const c = chain[i];
            rewriteMap.set(c.hash, `:${i + 1}`);
            specs.push({
                tree: c.tree,
                parents: c.parents.map(p => rewriteMap.get(p) ?? p),
                authorRaw: c.authorRaw,
                committerRaw: c.committerRaw,
                message: i === 0 ? message : c.message
            });
        }

        const newHead = await this.fastImportCommits(specs);
        const subject = message.split(/\r?\n/, 1)[0];
        await this.transitionWorktree(branch, oldHead, newHead, `reword: ${subject}`, true);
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
     * Remove commits from the branch atomically using in-memory `merge-tree` +
     * `fast-import`, then transition index/working tree via `read-tree -u -m`
     * (and 3-way `merge-file` if needed) without touching unrelated local edits.
     */
    async dropCommits(hashes: string[]): Promise<void> {
        const oldest = hashes[hashes.length - 1];
        const [branch, oldHead, oldestParents] = await Promise.all([
            this.currentBranch(),
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.parentsOf(oldest)
        ]);
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const oldestParent = oldestParents[0];
        if (!oldestParent) {
            throw new Error(`${oldest.substring(0, 8)} is the first commit of the repository, which cannot be dropped.`);
        }

        const dropSet = new Set(hashes);
        const [oldestParentTree, chain] = await Promise.all([
            this.exec(['rev-parse', `${oldestParent}^{tree}`]).then(s => s.trim()),
            this.readCommitChain(['--first-parent', `${oldestParent}..${oldHead}`])
        ]);

        const survivors = chain.filter(c => !dropSet.has(c.hash));
        let newHead: string;

        if (survivors.length === 0) {
            newHead = oldestParent;
        } else {
            let curTree = oldestParentTree;
            const specs: FastImportSpec[] = [];
            const session = new MergeTreeSession(this.repoRoot);
            let skippedAny = false;

            try {
                for (let i = 0; i < chain.length; i++) {
                    const c = chain[i];
                    if (dropSet.has(c.hash)) {
                        skippedAny = true;
                        continue;
                    }
                    if (!skippedAny) {
                        curTree = c.tree;
                        specs.push({
                            tree: curTree,
                            parents: [specs.length === 0 ? oldestParent : `:${specs.length}`],
                            authorRaw: c.authorRaw,
                            committerRaw: c.committerRaw,
                            message: c.message
                        });
                        continue;
                    }
                    const baseTree = `${c.parents[0]}^{tree}`;
                    const res = await session.merge(baseTree, curTree, c.tree);
                    if (!res.ok) {
                        throw new Error(
                            `${c.hash.substring(0, 8)} cannot be dropped — a later commit builds on it. ` +
                            `Nothing was dropped.\n\nConflicts: ${res.conflicts.join(', ')}`
                        );
                    }
                    curTree = res.tree;
                    specs.push({
                        tree: curTree,
                        parents: [specs.length === 0 ? oldestParent : `:${specs.length}`, ...c.parents.slice(1)],
                        authorRaw: c.authorRaw,
                        committerRaw: c.committerRaw,
                        message: c.message
                    });
                }
            } finally {
                session.close();
            }
            newHead = await this.fastImportCommits(specs);
        }

        await this.transitionWorktree(branch, oldHead, newHead, `drop: ${hashes.length} commit(s)`, false);
    }

    /**
     * Combine `hashes` (newest first, consecutive) into one commit completely in
     * `.git/objects` without touching the working tree or staging index.
     */
    async squashCommits(hashes: string[], message: string): Promise<void> {
        const newest = hashes[0];
        const oldest = hashes[hashes.length - 1];
        const [branch, oldHead, oldestParents, newestCommit, oldestCommit] = await Promise.all([
            this.currentBranch(),
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.parentsOf(oldest),
            this.readSingleRawCommit(newest),
            this.readSingleRawCommit(oldest)
        ]);
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const oldestParent = oldestParents[0];
        if (!oldestParent) {
            throw new Error(`${oldest.substring(0, 8)} is the first commit of the repository, which cannot be squashed.`);
        }

        const desc = oldHead === newest
            ? []
            : await this.readCommitChain(['--ancestry-path', `${newest}..${oldHead}`]);

        const rewriteMap = new Map<string, string>();
        rewriteMap.set(newest, ':1');

        const specs: FastImportSpec[] = [{
            tree: newestCommit.tree,
            parents: [oldestParent],
            authorRaw: oldestCommit.authorRaw,
            committerRaw: newestCommit.committerRaw,
            message
        }];

        for (let i = 0; i < desc.length; i++) {
            const c = desc[i];
            const mark = i + 2;
            rewriteMap.set(c.hash, `:${mark}`);
            specs.push({
                tree: c.tree,
                parents: c.parents.map(p => rewriteMap.get(p) ?? p),
                authorRaw: c.authorRaw,
                committerRaw: c.committerRaw,
                message: c.message
            });
        }

        const newHead = await this.fastImportCommits(specs);
        await this.transitionWorktree(branch, oldHead, newHead, `squash: ${hashes.length} commits`, true);
    }

    /** F2: Undo the tip commit of the current branch, keeping changes in staging. */
    async undoLastCommit(): Promise<string> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const parents = await this.parentsOf('HEAD');
        if (parents.length === 0) {
            throw new Error('Cannot undo the first commit of the repository.');
        }
        return this.execWrite(['reset', '--soft', 'HEAD~1']);
    }

    /**
     * F3: Fold currently staged index changes directly into an older (or tip) commit
     * on the current branch without touching unstaged/untracked working tree files.
     */
    async fixupCommit(hash: string): Promise<void> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const [oldHead, oldHeadTree, indexTree, parents] = await Promise.all([
            this.exec(['rev-parse', 'HEAD']).then(s => s.trim()),
            this.exec(['rev-parse', 'HEAD^{tree}']).then(s => s.trim()),
            this.exec(['write-tree']).then(s => s.trim()),
            this.parentsOf(hash)
        ]);
        if (indexTree === oldHeadTree) {
            throw new Error('No staged changes to fold into this commit. Stage changes first.');
        }
        if (parents.length > 1) {
            throw new Error('Cannot fixup into a merge commit.');
        }

        if (hash === oldHead) {
            const target = await this.readSingleRawCommit(hash);
            const newHead = await this.fastImportCommits([{
                tree: indexTree,
                parents: target.parents,
                authorRaw: target.authorRaw,
                committerRaw: target.committerRaw,
                message: target.message
            }]);
            await this.transitionWorktree(branch, oldHead, newHead, `fixup: ${hash.substring(0, 8)}`, true);
            return;
        }

        const chain = await this.readCommitChain(['--first-parent', `${hash}..${oldHead}`]);
        const target = await this.readSingleRawCommit(hash);
        if (chain.some(c => c.parents.length > 1)) {
            throw new Error('Cannot fixup past a merge commit on the branch.');
        }

        // Apply staged delta (oldHeadTree -> indexTree) onto target.tree
        const session = new MergeTreeSession(this.repoRoot);
        const specs: FastImportSpec[] = [];
        try {
            const firstMerge = await session.merge(oldHeadTree, target.tree, indexTree);
            if (!firstMerge.ok) {
                throw new Error(
                    `Staged changes conflict with ${hash.substring(0, 8)} in: ${firstMerge.conflicts.join(', ')}. Nothing was changed.`
                );
            }
            let curTree = firstMerge.tree;
            specs.push({
                tree: curTree,
                parents: target.parents,
                authorRaw: target.authorRaw,
                committerRaw: target.committerRaw,
                message: target.message
            });

            for (let i = 0; i < chain.length; i++) {
                const c = chain[i];
                const baseTree = `${c.parents[0]}^{tree}`;
                const res = await session.merge(baseTree, curTree, c.tree);
                if (!res.ok) {
                    throw new Error(
                        `Replaying ${c.hash.substring(0, 8)} after fixup conflicts in: ${res.conflicts.join(', ')}. Nothing was changed.`
                    );
                }
                curTree = res.tree;
                specs.push({
                    tree: curTree,
                    parents: [`:${specs.length}`],
                    authorRaw: c.authorRaw,
                    committerRaw: c.committerRaw,
                    message: c.message
                });
            }
        } finally {
            session.close();
        }

        const newHead = await this.fastImportCommits(specs);
        // `newHead^{tree}` equals the staged changes applied through the chain,
        // so reset ONLY the index to `newHead` and update the branch ref —
        // preserving every unstaged & untracked file edit on disk untouched.
        try {
            await this.execWrite(['read-tree', '--reset', newHead]);
            await this.execWrite(['update-ref', '-m', `fixup: ${hash.substring(0, 8)}`, `refs/heads/${branch}`, newHead, oldHead]);
        } finally {
            await this.deleteRewriteRef();
        }
    }

    /**
     * F4: Move a non-merge commit one position up (toward HEAD) or down (toward root)
     * on the current branch without touching working tree or staged files.
     */
    async moveCommit(hash: string, direction: 'up' | 'down'): Promise<void> {
        const branch = await this.currentBranch();
        if (!branch) {
            throw new Error('HEAD is detached. Check out a branch first.');
        }
        const oldHead = (await this.exec(['rev-parse', 'HEAD'])).trim();
        const targetParents = await this.parentsOf(hash);
        if (targetParents.length !== 1) {
            throw new Error('Cannot reorder root or merge commits.');
        }
        let rangeArg = oldHead;
        if (direction === 'up') {
            rangeArg = `${targetParents[0]}..${oldHead}`;
        } else {
            const parentParents = await this.parentsOf(targetParents[0]);
            if (parentParents.length === 1) {
                rangeArg = `${parentParents[0]}..${oldHead}`;
            } else if (parentParents.length > 1) {
                throw new Error('Cannot reorder past a merge commit.');
            }
        }
        const chain = await this.readCommitChain(['--first-parent', rangeArg]);
        const idx = chain.findIndex(c => c.hash === hash);
        if (idx < 0) {
            throw new Error(`${hash.substring(0, 8)} is not on the first-parent history of "${branch}".`);
        }

        const swapOlderIdx = direction === 'down' ? idx - 1 : idx;
        const swapNewerIdx = swapOlderIdx + 1;
        if (swapOlderIdx < 0 || swapNewerIdx >= chain.length) {
            throw new Error(
                direction === 'up'
                    ? 'This commit is already at the top of the branch.'
                    : 'This commit is already at the bottom of the branch.'
            );
        }

        const older = chain[swapOlderIdx];
        const newer = chain[swapNewerIdx];
        if (older.parents.length !== 1 || newer.parents.length !== 1) {
            throw new Error('Cannot reorder root or merge commits.');
        }

        const baseCommit = chain[swapOlderIdx - 1];
        const baseHash = older.parents[0];
        const baseTree = baseCommit ? baseCommit.tree : `${baseHash}^{tree}`;

        const session = new MergeTreeSession(this.repoRoot);
        const specs: FastImportSpec[] = [];
        try {
            // 1. Apply `newer` onto `base` (skipping `older`)
            const m1 = await session.merge(older.tree, baseTree, newer.tree);
            if (!m1.ok) {
                throw new Error(`Reordering conflicts in: ${m1.conflicts.join(', ')}. Nothing was changed.`);
            }
            specs.push({
                tree: m1.tree,
                parents: [baseHash],
                authorRaw: newer.authorRaw,
                committerRaw: newer.committerRaw,
                message: newer.message
            });

            // 2. Apply `older` onto the new `newer'`
            const m2 = await session.merge(baseTree, m1.tree, older.tree);
            if (!m2.ok) {
                throw new Error(`Reordering conflicts in: ${m2.conflicts.join(', ')}. Nothing was changed.`);
            }
            specs.push({
                tree: m2.tree,
                parents: [':1'],
                authorRaw: older.authorRaw,
                committerRaw: older.committerRaw,
                message: older.message
            });

            // 3. Commits above `swapNewerIdx` keep their exact snapshot trees!
            for (let i = swapNewerIdx + 1; i < chain.length; i++) {
                const c = chain[i];
                if (c.parents.length > 1) {
                    throw new Error('Cannot reorder commits underneath a merge commit.');
                }
                specs.push({
                    tree: c.tree,
                    parents: [`:${specs.length}`],
                    authorRaw: c.authorRaw,
                    committerRaw: c.committerRaw,
                    message: c.message
                });
            }
        } finally {
            session.close();
        }

        const newHead = await this.fastImportCommits(specs);
        // Swapping commits produces the identical final snapshot tree at HEAD!
        await this.transitionWorktree(branch, oldHead, newHead, `reorder: move ${hash.substring(0, 8)} ${direction}`, true);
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
