import { AsyncLocalStorage } from 'node:async_hooks';
import { ADTClient, AdtHTTP, HttpClientException, cacheableReadRequest, session_types, type HttpClientOptions } from '../adt/index.js';
import { StatelessConcurrencyLimiter } from '../lib/StatelessConcurrencyLimiter.js';
import { sourceCache, sourceCacheScope } from '../lib/sourceCache.js';

const graph = '/sap/bc/adt/compatibility/graph';
const select = '/sap/bc/adt/datapreview/freestyle';
const ok = (headers = {}) => ({ status: 200, statusText: 'OK', body: '', headers });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('shared stateless HTTP concurrency', () => {
  test('caps nested fan-out across clients and preserves each queued async context', async () => {
    const limiter = new StatelessConcurrencyLimiter(3);
    const context = new AsyncLocalStorage<number>();
    let active = 0;
    let peak = 0;
    const request = jest.fn(async (options: HttpClientOptions) => {
      peak = Math.max(peak, ++active);
      try {
        await tick();
        if (options.url === graph) return ok({ 'x-csrf-token': 'csrf' });
        expect(context.getStore()).toBe(Number(options.qs?.owner));
        return ok();
      } finally { active--; }
    });
    const clones = Array.from({ length: 4 }, () => {
      const http = new AdtHTTP({ request }, 'TEST', 'fixture', '100', 'EN', { statelessLimiter: limiter });
      http.isClone = true;
      return http;
    });
    await Promise.all(clones.map((http, owner) => context.run(owner, () =>
      Promise.all(Array.from({ length: 9 }, (_, index) => http.request(`/read/${index}`, { qs: { owner } }))))));
    expect(peak).toBe(3);
    expect(request).toHaveBeenCalledTimes(40);
  });

  test('halves on 429 and 503 and recovers additively after eight successes', async () => {
    const limiter = new StatelessConcurrencyLimiter(12);
    for (const [status, expected] of [[429, 6], [503, 3], [429, 2], [503, 2]]) {
      await expect(limiter.run(async () => { throw { response: { status } }; })).rejects.toBeDefined();
      expect(limiter.concurrency).toBe(expected);
    }
    for (let index = 0; index < 16; index++) await limiter.run(async () => undefined);
    expect(limiter.concurrency).toBe(4);
    const serial = new StatelessConcurrencyLimiter(1);
    await expect(serial.run(async () => { throw { status: 503 }; })).rejects.toBeDefined();
    expect(serial.concurrency).toBe(1);
  });

  test('coalesces a burst, retains session cookies and keeps live reads independent', async () => {
    let login = 0;
    const token = jest.fn(async () => 'fixture-token');
    const request = jest.fn(async ({ url, headers }: HttpClientOptions) => {
      await tick();
      if (url === graph) return ok({ 'x-csrf-token': `csrf-${++login}`, 'set-cookie': [`SAP_SESSIONID_FIX_100=session-${login}; Path=/`] });
      expect(headers?.Cookie).toBe('SAP_SESSIONID_FIX_100=session-1');
      expect(headers?.['X-CSRF-Token'] ?? headers?.['x-csrf-token']).toBe('csrf-1');
      return ok();
    });
    const http = new AdtHTTP({ request }, 'TEST', token, '100', 'EN', { statelessLimiter: new StatelessConcurrencyLimiter(2) });
    http.isClone = true;
    const path = '/sap/bc/adt/programs/programs/zfixture/source/main';
    const context = new AsyncLocalStorage<number>();
    await cacheableReadRequest.run(true, () => Promise.all(Array.from({ length: 64 }, (_, waiter) =>
      context.run(waiter, async () => {
        await http.request(path);
        expect(context.getStore()).toBe(waiter);
      }))));
    expect(token).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    await Promise.all([http.request(path), http.request(path)]);
    expect(request).toHaveBeenCalledTimes(4);
  });

  test('rotates only the stateless datapreview domain at 15 requests', async () => {
    for (const stateless of [true, false]) {
      let login = 0;
      const cookies: Array<string | undefined> = [];
      const http = new AdtHTTP({ request: async ({ url, headers }) => {
        if (url === graph) return ok({ 'x-csrf-token': `csrf-${++login}`, 'set-cookie': [`SAP_SESSIONID_FIX_100=${login}; Path=/`] });
        cookies.push(headers?.Cookie);
        return ok();
      } }, 'TEST', 'fixture', '100', 'EN');
      http.isClone = stateless;
      if (!stateless) http.stateful = session_types.stateful;
      for (let index = 0; index < 31; index++) await http.request(index % 2 ? select : '/sap/bc/adt/datapreview/ddic', { method: 'POST', body: 'SELECT * FROM T000' });
      expect(login).toBe(stateless ? 3 : 1);
      expect(cookies).toEqual(Array.from({ length: 31 }, (_, index) =>
        `SAP_SESSIONID_FIX_100=${stateless ? Math.floor(index / 15) + 1 : 1}`));
    }
  });

  test('clears the read session on explicit logout and requires explicit resumption', async () => {
    const request = jest.fn(async ({ url }: HttpClientOptions) => url === graph
      ? ok({ 'x-csrf-token': 'csrf', 'set-cookie': ['SAP_SESSIONID_FIX_100=one'] }) : ok());
    const http = new AdtHTTP({ request }, 'TEST', 'fixture', '100', 'EN');
    http.isClone = true;
    await http.request('/read');
    await http.pauseAuthentication();
    expect(http.ascookies()).toBe('');
    await expect(http.request('/read')).rejects.toThrow(/logged out/i);
    expect(request).toHaveBeenCalledTimes(3);
    http.resumeAuthentication();
    await http.request('/read');
    expect(request).toHaveBeenCalledTimes(5);
  });

  test.each([true, false])('repository read POSTs preserve cached sources (clone=%s)', async clone => {
    const primary = new ADTClient('https://dev.example.test', 'TEST', 'fixture', '100', 'EN');
    const client = clone ? primary.statelessClone : primary;
    if (!clone) primary.stateful = session_types.stateful;
    const request = jest.fn(async ({ url }: HttpClientOptions) => url === graph ? ok({ 'x-csrf-token': 'csrf' })
      : { ...ok(), body: url.endsWith('/usageReferences') ? '<usageReferences:usageReferenceResult/>' : '' });
    Object.assign(client.httpClient, { httpclient: { request } });
    const path = '/sap/bc/adt/programs/programs/zfixture/source/main';
    try {
      sourceCache.set(path, 'cached');
      const generation = sourceCache.generation;
      await client.nodeContents('DEVC/K', 'ZFIXTURE');
      await client.usageReferences(path);
      await client.httpClient.request('/sap/bc/adt/oo/validation/objectname', { method: 'POST' });
      expect(request.mock.calls.slice(1).map(([{ method, url }]) => [method, url])).toEqual([
        ['POST', '/sap/bc/adt/repository/nodestructure'],
        ['POST', '/sap/bc/adt/repository/informationsystem/usageReferences'],
        ['POST', '/sap/bc/adt/oo/validation/objectname']
      ]);
      expect(sourceCache.get(path)).toBe('cached');
      expect(sourceCache.generation).toBe(generation);
      if (!clone) {
        await primary.httpClient.request('/sap/bc/adt/programs/programs', { method: 'POST' });
        expect(sourceCache.get(path)).toBeUndefined();
        expect(sourceCache.generation).toBe(generation + 2);
      }
    } finally {
      primary.close();
      sourceCache.clear();
    }
  });

  test('parallel expired reads share a new snapshot and individually retry once', async () => {
    let logins = 0;
    const request = jest.fn(async ({ url, headers }: HttpClientOptions) => {
      if (url === graph) {
        await tick();
        return ok({ 'x-csrf-token': `csrf-${++logins}`, 'set-cookie': [`SAP_SESSIONID_FIX_100=${logins}`] });
      }
      const cookie = headers?.Cookie;
      expect(headers?.['X-CSRF-Token'] ?? headers?.['x-csrf-token']).toBe(cookie === 'SAP_SESSIONID_FIX_100=1' ? 'csrf-1' : 'csrf-2');
      if (cookie === 'SAP_SESSIONID_FIX_100=1' || url === '/read/fails-again') {
        return { ...ok({ 'x-csrf-token': 'Required' }), status: 403, statusText: 'Forbidden' };
      }
      return ok();
    });
    const http = new AdtHTTP({ request }, 'TEST', 'fixture', '100', 'EN');
    await http.login();
    const reads = await Promise.allSettled([http.request('/read/ok'), http.request('/read/fails-again')]);
    expect(reads.map(read => read.status)).toEqual(['fulfilled', 'rejected']);
    expect(logins).toBe(2);
    expect(http.ascookies()).toBe('SAP_SESSIONID_FIX_100=2');
    expect(request.mock.calls.filter(([options]) => options.url !== graph)).toHaveLength(4);
  });

  test.each(['stateful', 'cold', 'mutation', 'logout'] as const)('does not replay authentication failures for %s requests', async mode => {
    let fail!: () => void;
    const pending = new Promise<void>(resolve => { fail = resolve; });
    const request = jest.fn(async ({ url }: HttpClientOptions) => {
      if (url === graph) return ok({ 'x-csrf-token': 'csrf' });
      if (url.endsWith('/logoff')) return ok();
      if (mode === 'logout') await pending;
      return { ...ok(), status: 401, statusText: 'Unauthorized' };
    });
    const http = new AdtHTTP({ request }, 'TEST', 'fixture', '100', 'EN');
    if (mode === 'stateful') http.stateful = session_types.stateful;
    if (mode !== 'cold') await http.login();
    const attempt = http.request('/sap/bc/adt/oo/classes', { method: mode === 'mutation' ? 'POST' : 'GET' });
    const failure = expect(attempt).rejects.toThrow(/401/);
    if (mode === 'logout') {
      await http.logout();
      fail();
    }
    await failure;
    expect(request.mock.calls.filter(([options]) => options.url === graph)).toHaveLength(1);
    expect(request.mock.calls.filter(([options]) => options.url.endsWith('/oo/classes'))).toHaveLength(1);
    if (mode === 'logout') {
      await expect(http.request('/read')).rejects.toThrow(/logged out/i);
      await http.login();
      expect(http.loggedin).toBe(true);
    }
  });

  test.each(['reused', 'first', 'retry-fails', 'local-error', 'explicit-limit'] as const)(
    'datapreview rotates once for a budget failure (%s)', async scenario => {
      let logins = 0;
      let queries = 0;
      const seen: string[] = [];
      const request = async (options: HttpClientOptions) => {
        if (options.url === graph) return ok({ 'x-csrf-token': 'csrf', 'set-cookie': [`SAP_SESSIONID_FIX_100=${++logins}`] });
        seen.push(options.headers?.Cookie ?? '');
        if (scenario === 'explicit-limit' && ++queries === 1) return { ...ok(), status: 400, statusText: 'Query budget exhausted' };
        if (scenario === 'explicit-limit') return ok();
        if (++queries === 1 && scenario !== 'first') return ok();
        if (scenario === 'local-error') throw new Error('fixture client failure');
        if (logins === 1 || scenario === 'retry-fails') {
          const response = { ...ok(), status: 500, statusText: 'Internal Server Error' };
          throw new HttpClientException(response.statusText, undefined, 500, undefined, options, response);
        }
        return ok();
      };
      const http = new AdtHTTP({ request }, 'TEST', 'fixture', '100', 'EN');
      http.isClone = true;
      const query = () => http.request(select, { method: 'POST', body: 'SELECT * FROM T000' });
      if (scenario !== 'first' && scenario !== 'explicit-limit') await query();
      if (scenario === 'reused' || scenario === 'explicit-limit') await expect(query()).resolves.toMatchObject({ status: 200 });
      else await expect(query()).rejects.toThrow(scenario === 'local-error' ? /fixture client failure/ : /500/);
      const rotates = ['reused', 'retry-fails', 'explicit-limit'].includes(scenario);
      expect(logins).toBe(rotates ? 2 : 1);
      expect(seen).toEqual([
        ...(scenario === 'first' || scenario === 'explicit-limit' ? [] : ['SAP_SESSIONID_FIX_100=1']),
        'SAP_SESSIONID_FIX_100=1', ...(rotates ? ['SAP_SESSIONID_FIX_100=2'] : [])
      ]);
    });

  test('invalidates target-scoped source cache around a source write', async () => {
    const http = new AdtHTTP({ request: async ({ url }) => url === graph ? ok({ 'x-csrf-token': 'csrf' }) : ok() }, 'TEST', 'fixture', '100', 'EN');
    const url = '/sap/bc/adt/programs/programs/zfixture/source/main';
    sourceCacheScope.run('target-a', () => sourceCache.set(url, 'old'));
    expect(sourceCacheScope.run('target-b', () => sourceCache.get(url))).toBeUndefined();
    const generation = sourceCache.generation;
    await http.request(url, { method: 'PUT', body: 'new' });
    expect(sourceCacheScope.run('target-a', () => sourceCache.get(url))).toBeUndefined();
    expect(sourceCache.set(url, 'late', generation)).toBe(false);
  });
});
