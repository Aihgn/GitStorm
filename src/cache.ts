// Pure in-memory bounded caches. No vscode import, so selfcheck can test them directly.

export interface LruOptions<V> {
    maxEntries: number;
    maxBytes?: number;
    sizeOf?: (value: V) => number;
}

/**
 * Bounded O(1) LRU cache backed by JS Map insertion order.
 * Supports optional byte-budget eviction so large blobs cannot bloat memory.
 */
export class LruCache<K, V> {
    private map = new Map<K, { value: V; bytes: number }>();
    private bytes = 0;
    private readonly maxEntries: number;
    private readonly maxBytes: number;
    private readonly sizeOf: (value: V) => number;

    constructor(options: LruOptions<V>) {
        this.maxEntries = Math.max(1, options.maxEntries);
        this.maxBytes = options.maxBytes ?? Infinity;
        this.sizeOf = options.sizeOf ?? (() => 0);
    }

    get size(): number {
        return this.map.size;
    }

    get totalBytes(): number {
        return this.bytes;
    }

    get(key: K): V | undefined {
        const entry = this.map.get(key);
        if (!entry) { return undefined; }
        this.map.delete(key);
        this.map.set(key, entry);
        return entry.value;
    }

    has(key: K): boolean {
        return this.map.has(key);
    }

    set(key: K, value: V): void {
        const itemBytes = this.sizeOf(value);
        if (itemBytes > this.maxBytes) {
            this.delete(key);
            return;
        }
        const existing = this.map.get(key);
        if (existing) {
            this.bytes -= existing.bytes;
            this.map.delete(key);
        }
        this.map.set(key, { value, bytes: itemBytes });
        this.bytes += itemBytes;

        while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
            const oldestKey = this.map.keys().next().value;
            if (oldestKey === undefined) { break; }
            const oldest = this.map.get(oldestKey)!;
            this.bytes -= oldest.bytes;
            this.map.delete(oldestKey);
        }
    }

    delete(key: K): boolean {
        const existing = this.map.get(key);
        if (!existing) { return false; }
        this.bytes -= existing.bytes;
        return this.map.delete(key);
    }

    clear(): void {
        this.map.clear();
        this.bytes = 0;
    }
}

export interface BlameCacheEntry<T> {
    version: number;
    generation: number;
    lines: T[];
}

/** Monotonic counter bumped on every repository mutation so repo-dependent caches invalidate in O(1). */
let repoGen = 0;

export function getRepoGeneration(): number {
    return repoGen;
}

export function bumpRepoGeneration(): number {
    repoGen++;
    blameFileCache.clear();
    sharedRefsCache.clear();
    return repoGen;
}

/** Cached directory -> repoRoot (null means verified not inside a git repository). */
export const repoRootCache = new LruCache<string, string | null>({ maxEntries: 256 });

/** Cached immutable commit details, keyed by `${repoRoot}\0${hash}`. */
export const commitDetailCache = new LruCache<string, unknown>({ maxEntries: 150 });

/** Cached immutable file blobs for GitContentProvider, capped at 8 MB. */
export const fileContentCache = new LruCache<string, string>({
    maxEntries: 200,
    maxBytes: 8 * 1024 * 1024,
    sizeOf: s => s.length * 2
});

/** Shared whole-file blame cache between InlineBlame and BlameAnnotations (clean and dirty buffers). */
export const blameFileCache = new LruCache<string, BlameCacheEntry<unknown>>({ maxEntries: 16 });

/** Coalesced refs() promise cache per `${repoRoot}\0${generation}` so Repo Tree & Graph share one spawn. */
export const sharedRefsCache = new Map<string, Promise<unknown>>();

export function clearAllCaches(): void {
    repoRootCache.clear();
    commitDetailCache.clear();
    fileContentCache.clear();
    blameFileCache.clear();
    sharedRefsCache.clear();
}
