import { AsyncLocalStorage } from 'node:async_hooks';

export const sourceCacheScope = new AsyncLocalStorage<string>();

function cacheKey(url: string): string {
  const scope = sourceCacheScope.getStore();
  return scope && url ? `${scope}\0${url}` : url;
}

export interface SourceCacheOptions {
  maxEntries: number;
  maxItemBytes: number;
  maxTotalBytes?: number;
  ttlMs: number;
  now?: () => number;
}

interface SourceCacheEntry {
  source: string;
  writtenAt: number;
  bytes: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export class SourceCache {
  private readonly entries = new Map<string, SourceCacheEntry>();
  private readonly now: () => number;
  private readonly maxTotalBytes: number;
  private totalBytes = 0;

  constructor(private readonly options: SourceCacheOptions) {
    this.now = options.now || (() => Date.now());
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  set(url: string, source: string): boolean {
    const bytes = Buffer.byteLength(source, 'utf8');
    this.delete(url);
    if (!url || this.options.maxEntries === 0 || bytes > Math.min(this.options.maxItemBytes, this.maxTotalBytes)) {
      return false;
    }
    this.entries.set(url, { source, writtenAt: this.now(), bytes });
    this.totalBytes += bytes;
    this.evictLeastRecentlyUsed();
    return true;
  }

  get(url: string): string | undefined {
    const entry = this.entries.get(url);
    if (!entry) return undefined;
    if (this.now() - entry.writtenAt >= this.options.ttlMs) {
      this.delete(url);
      return undefined;
    }
    // Map insertion order is monotonic even when multiple accesses share one millisecond.
    this.entries.delete(url);
    this.entries.set(url, entry);
    return entry.source;
  }

  has(url: string): boolean {
    return this.get(url) !== undefined;
  }

  delete(url: string): void {
    this.totalBytes -= this.entries.get(url)?.bytes ?? 0;
    this.entries.delete(url);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private evictLeastRecentlyUsed(): void {
    while (this.entries.size > this.options.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) return;
      this.delete(oldestKey);
    }
  }
}

let activeCache = new SourceCache({ maxEntries: 256, maxItemBytes: 2_097_152, ttlMs: 900_000 });
let generation = 0;

export const sourceCache = {
  // A fetch that overlaps an invalidation can return the old active source.
  get generation(): number { return generation; },
  configure(options: SourceCacheOptions): void {
    generation += 1;
    activeCache = new SourceCache(options);
  },
  set(url: string, source: string, fetchedAtGeneration = generation): boolean {
    return fetchedAtGeneration === generation && activeCache.set(cacheKey(url), source);
  },
  get(url: string): string | undefined { return activeCache.get(cacheKey(url)); },
  has(url: string): boolean { return activeCache.has(cacheKey(url)); },
  delete(url: string): void {
    generation += 1;
    activeCache.delete(cacheKey(url));
  },
  clear(): void {
    generation += 1;
    activeCache.clear();
  }
};

export async function readCachedSource(url: string, load: () => Promise<string>): Promise<string> {
  const cached = sourceCache.get(url);
  if (cached !== undefined) return cached;
  const generation = sourceCache.generation;
  const source = await load();
  sourceCache.set(url, source, generation);
  return source;
}
