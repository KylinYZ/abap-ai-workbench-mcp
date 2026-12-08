import type { ADTClient } from '../adt/index.js';
import { ObjectSourceHandlers } from '../handlers/ObjectSourceHandlers';
import { ObjectDeletionHandlers } from '../handlers/ObjectDeletionHandlers';
import { sourceCache } from '../lib/sourceCache';

describe('ObjectSourceHandlers', () => {
  const client = {
    getObjectSource: jest.fn(), setObjectSource: jest.fn(), stateful: undefined
  };
  const handler = new ObjectSourceHandlers(client as unknown as ADTClient);

  beforeEach(() => {
    jest.clearAllMocks();
    sourceCache.configure({ maxEntries: 10, maxItemBytes: 1000, ttlMs: 1000 });
  });

  it('serves paged cache hits without calling SAP', async () => {
    sourceCache.set('/source', 'one\ntwo\nthree');
    const response = await handler.handleGetObjectSource({ objectSourceUrl: '/source', startLine: 2, maxLines: 1 });
    expect(client.getObjectSource).not.toHaveBeenCalled();
    expect(JSON.parse(response.content[0].text)).toMatchObject({ source: 'two', sourceOrigin: 'cache', returnedLines: 1 });
  });

  it('reads SAP on paged cache misses and caches the source', async () => {
    client.getObjectSource.mockResolvedValue('one\ntwo');
    const response = await handler.handleGetObjectSource({ objectSourceUrl: '/source', maxLines: 1 });
    expect(client.getObjectSource).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response.content[0].text)).toMatchObject({ source: 'one', sourceOrigin: 'sap' });
    expect(sourceCache.get('/source')).toBe('one\ntwo');
  });

  it('always refreshes full reads from SAP', async () => {
    sourceCache.set('/source', 'stale'); client.getObjectSource.mockResolvedValue('fresh');
    const response = await handler.handleGetObjectSource({ objectSourceUrl: '/source' });
    expect(client.getObjectSource).toHaveBeenCalledTimes(1);
    expect(JSON.parse(response.content[0].text)).toMatchObject({ source: 'fresh', sourceOrigin: 'sap' });
  });

  it('does not cache a source read that finishes after invalidation', async () => {
    let finishRead!: (source: string) => void;
    client.getObjectSource.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    const response = handler.handleGetObjectSource({ objectSourceUrl: '/source', maxLines: 1 });

    sourceCache.delete('/source');
    finishRead('stale');

    expect(JSON.parse((await response).content[0].text)).toMatchObject({ source: 'stale', sourceOrigin: 'sap' });
    expect(sourceCache.get('/source')).toBeUndefined();
  });

  it('returns zero lines when startLine exceeds the source', async () => {
    sourceCache.set('/source', 'one');
    const response = await handler.handleGetObjectSource({ objectSourceUrl: '/source', startLine: 10, maxLines: 2 });
    expect(JSON.parse(response.content[0].text)).toMatchObject({ source: '', returnedLines: 0, hasMore: false });
  });

  it('updates cache after a successful write', async () => {
    client.setObjectSource.mockResolvedValue(undefined);
    await handler.handleSetObjectSource({ objectSourceUrl: '/source', source: 'new', lockHandle: 'lock' });
    expect(sourceCache.get('/source')).toBe('new');
  });

  it.each([true, false])('discards a read started during a write (success=%s)', async success => {
    let completeWrite!: () => void;
    let failWrite!: (error: Error) => void;
    let completeRead!: (value: string) => void;
    sourceCache.set('/source', 'old');
    client.setObjectSource.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      completeWrite = resolve;
      failWrite = reject;
    }));
    client.getObjectSource.mockReturnValueOnce(new Promise<string>(resolve => { completeRead = resolve; }));
    const writing = handler.handleSetObjectSource({ objectSourceUrl: '/source', source: 'new', lockHandle: 'lock' });
    const reading = handler.handleGetObjectSource({ objectSourceUrl: '/source', maxLines: 1 });
    if (success) {
      completeWrite();
      await writing;
    } else {
      failWrite(new Error('unknown write outcome'));
      await expect(writing).rejects.toThrow('unknown write outcome');
    }
    completeRead('stale');
    await reading;
    expect(sourceCache.get('/source')).toBe(success ? 'new' : undefined);
  });

  it.each([true, false])('invalidates both deleted-object cache URLs (success=%s)', async success => {
    const objectUrl = '/object';
    const sourceUrl = `${objectUrl}/source/main`;
    sourceCache.set(objectUrl, 'old');
    sourceCache.set(sourceUrl, 'old source');
    const earlierGeneration = sourceCache.generation;
    const deleteObject = async () => {
      if (!success) throw new Error('unknown delete outcome');
    };
    const deletion = new ObjectDeletionHandlers({ deleteObject } as unknown as ADTClient)
      .handleDeleteObject({ objectUrl, lockHandle: 'lock' });
    if (success) await deletion;
    else await expect(deletion).rejects.toThrow('unknown delete outcome');
    expect(sourceCache.get(objectUrl)).toBeUndefined();
    expect(sourceCache.get(sourceUrl)).toBeUndefined();
    expect(sourceCache.set(sourceUrl, 'stale', earlierGeneration)).toBe(false);
  });
});
