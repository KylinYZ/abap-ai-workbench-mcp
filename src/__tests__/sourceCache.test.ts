import { SourceCache, sourceCache } from '../lib/sourceCache';

describe('SourceCache', () => {
  let now: number;
  const createCache = (overrides: Partial<ConstructorParameters<typeof SourceCache>[0]> = {}) =>
    new SourceCache({ maxEntries: 2, maxItemBytes: 10, ttlMs: 100, now: () => now, ...overrides });

  beforeEach(() => { now = 0; });

  it('stores and retrieves source', () => {
    const cache = createCache(); cache.set('/a', 'source'); expect(cache.get('/a')).toBe('source');
  });

  it('deletes expired entries', () => {
    const cache = createCache(); cache.set('/a', 'source'); now = 100;
    expect(cache.get('/a')).toBeUndefined(); expect(cache.has('/a')).toBe(false);
  });

  it('updates LRU order on get', () => {
    const cache = createCache(); cache.set('/a', 'a'); now++; cache.set('/b', 'b'); now++; cache.get('/a'); now++; cache.set('/c', 'c');
    expect(cache.get('/a')).toBe('a'); expect(cache.get('/b')).toBeUndefined(); expect(cache.get('/c')).toBe('c');
  });

  it('updates LRU order on get even when time does not advance', () => {
    const cache = createCache();
    cache.set('/a', 'a');
    cache.set('/b', 'b');

    cache.get('/a');
    cache.set('/c', 'c');

    expect(cache.get('/a')).toBe('a');
    expect(cache.get('/b')).toBeUndefined();
    expect(cache.get('/c')).toBe('c');
  });

  it('does not cache oversized UTF-8 source', () => {
    const cache = createCache({ maxItemBytes: 3 });
    expect(cache.set('/a', '中文')).toBe(false); expect(cache.get('/a')).toBeUndefined();
  });

  it('can be disabled and cleared', () => {
    const disabled = createCache({ maxEntries: 0 });
    expect(disabled.set('/a', 'a')).toBe(false);
    const cache = createCache(); cache.set('/a', 'a'); cache.clear(); expect(cache.get('/a')).toBeUndefined();
  });

  it('supports explicit deletion', () => {
    const cache = createCache(); cache.set('/a', 'a'); cache.delete('/a'); expect(cache.has('/a')).toBe(false);
  });

  it('defaults to 256 entries', () => {
    for (let index = 0; index <= 256; index++) sourceCache.set(`/object/${index}`, 'source');
    expect(sourceCache.has('/object/0')).toBe(false);
    expect(sourceCache.has('/object/1')).toBe(true);
    sourceCache.clear();
  });

  it('evicts by UTF-8 bytes and accounts for replacements and deletions', () => {
    const cache = createCache({ maxEntries: 10, maxTotalBytes: 7 });
    cache.set('/a', '中');
    cache.set('/b', '文');
    cache.get('/a');
    cache.set('/c', 'ab');
    expect(cache.has('/b')).toBe(false);
    expect(cache.set('/a', 'a')).toBe(true);
    expect(cache.set('/d', '中文')).toBe(true);
    expect(cache.has('/a')).toBe(true);
    expect(cache.has('/c')).toBe(false);
    expect(cache.set('/d', '中文ab')).toBe(false);
    expect(cache.set('/e', '中文')).toBe(true);
  });

  it('rejects fills started before invalidation or reconfiguration', () => {
    const before = sourceCache.generation;
    sourceCache.delete('/a');
    expect(sourceCache.set('/a', 'old', before)).toBe(false);
    expect(sourceCache.set('/a', 'fresh')).toBe(true);
    expect(sourceCache.get('/a')).toBe('fresh');
    const beforeConfigure = sourceCache.generation;
    sourceCache.configure({ maxEntries: 256, maxItemBytes: 100, ttlMs: 100 });
    expect(sourceCache.set('/a', 'old', beforeConfigure)).toBe(false);
    expect(sourceCache.get('/a')).toBeUndefined();
  });
});
