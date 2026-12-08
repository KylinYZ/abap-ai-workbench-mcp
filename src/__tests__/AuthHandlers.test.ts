import type { ADTClient } from '../adt/index.js';
import { fromException } from '../adt/index.js';
import { AuthHandlers } from '../handlers/AuthHandlers';
import { sourceCache } from '../lib/sourceCache';
import { ErrorCode, McpError } from '../lib/McpErrorCompat';

describe('AuthHandlers source cache lifecycle', () => {
  beforeEach(() => {
    sourceCache.configure({ maxEntries: 10, maxItemBytes: 1_000, ttlMs: 1_000 });
  });

  it('returns valid MCP content when ADT login has no response payload', async () => {
    const client = { login: jest.fn().mockResolvedValue(undefined) };
    const handlers = new AuthHandlers(client as unknown as ADTClient);

    const result = await handlers.handle('login', {});

    expect(result.content[0].text).toBe(JSON.stringify({ status: 'Logged in successfully' }));
  });

  it.each(['logout', 'dropSession'] as const)('clears cached source after successful %s', async toolName => {
    const client = {
      logout: jest.fn().mockResolvedValue(undefined),
      dropSession: jest.fn().mockResolvedValue(undefined)
    };
    sourceCache.set('/source', 'REPORT ztest.');
    const handlers = new AuthHandlers(client as unknown as ADTClient);

    await handlers.handle(toolName, {});

    expect(sourceCache.get('/source')).toBeUndefined();
  });

  it('retains cached source when logout fails', async () => {
    const client = {
      logout: jest.fn().mockRejectedValue(new Error('SAP unavailable')),
      dropSession: jest.fn()
    };
    sourceCache.set('/source', 'REPORT ztest.');
    const handlers = new AuthHandlers(client as unknown as ADTClient);

    await expect(handlers.handle('logout', {})).rejects.toThrow('Logout failed');

    expect(sourceCache.get('/source')).toBe('REPORT ztest.');
  });

  it('reports successful local and remote logout separately', async () => {
    const client = { logout: jest.fn().mockResolvedValue(undefined) };
    const handlers = new AuthHandlers(client as unknown as ADTClient);

    const result = await handlers.handle('logout', {});

    expect(JSON.parse(result.content[0].text)).toEqual({
      status: 'Logged out successfully', localLoggedOut: true, remoteLogoff: { status: 'ok' }
    });
  });

  it('reports remote 403 without exposing upstream response content', async () => {
    const secret = 'fixture-password-and-token';
    const upstreamError = fromException({
      status: 403, statusText: `Forbidden ${secret}`, body: `CSRF: ${secret}`,
      headers: { 'x-csrf-token': 'Required', 'set-cookie': secret }
    });
    const client = { logout: jest.fn().mockRejectedValue(upstreamError) };
    const handlers = new AuthHandlers(client as unknown as ADTClient);

    const result = handlers.handle('logout', {});

    await expect(result).rejects.toBeInstanceOf(McpError);
    await expect(result).rejects.toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringMatching(/Logout failed: local logout completed.*HTTP 403 Forbidden/),
      data: { localLoggedOut: true, remoteLogoff: { status: 'failed', httpStatus: 403, detail: 'Forbidden' } }
    });
    const error = await result.catch(caught => caught);
    expect(error.message + JSON.stringify(error.data)).not.toContain(secret);
  });
});
