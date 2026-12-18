import { describe, expect, it, vi } from 'vitest';
import { AdtErrorException } from '../adt/AdtException.js';
import { runQuery } from '../adt/api/tablecontents.js';
import type { AdtHTTP } from '../adt/AdtHTTP.js';
import { LEGACY_DATAPREVIEW_SQL_LENGTH } from '../adt/DatapreviewSqlBatching.js';
import {
  createTransportImportStatusClient,
  TRANSPORT_IMPORT_MAX_REQUESTS,
  TRANSPORT_IMPORT_MAX_ROWS
} from '../adt/TransportImportStatusApi.js';
import { TransportImportStatusHandlers } from '../handlers/TransportImportStatusHandlers.js';
import { ErrorCode } from '../lib/McpErrorCompat.js';

const request = 'DEVK900123';
const since = '2026-12-01T00:00:00Z';
const longRequests = Array.from({ length: TRANSPORT_IMPORT_MAX_REQUESTS }, (_, index) =>
  'DEVK' + String(index).padStart(16, '0'));
const exportRow = {
  TRKORR: request, TRCLI: '001', TRSTEP: 'e', RETCODE: '0000', TRTIME: '20261201000000', TARSYSTEM: 'QAS.300'
};

function setup(rows: Record<string, unknown>[] = []) {
  const query = vi.fn(async () => ({ values: rows }));
  const client = createTransportImportStatusClient({ client: '100', runQuery: query }, { systemAlias: 'qas', systemId: 'QAS' });
  return { query, client, handler: new TransportImportStatusHandlers(client) };
}

describe('TPALOG evidence', () => {
  it('reads a fixed projection with an inclusive UTC filter and distinguishes connection from log target', async () => {
    const { client, query } = setup([exportRow, { ...exportRow, TRTIME: '20261130235959' }]);
    const result = await client.getTransportImportStatus({ transportRequests: [' devk900123 ', request, 'DEVK900124'], since });
    expect(query).toHaveBeenCalledExactlyOnceWith(
      "SELECT trkorr, trcli, trstep, retcode, trtime, tarsystem FROM tpalog WHERE trkorr IN ('DEVK900123', 'DEVK900124')"
        + " AND trtime >= '20261201000000' ORDER BY trtime DESCENDING, trkorr, tarsystem, trcli, trstep, retcode",
      TRANSPORT_IMPORT_MAX_ROWS + 1, false
    );
    expect(result.source).toEqual({ table: 'TPALOG', channel: 'ADT_DATA_PREVIEW', queryTarget: { client: '100', systemAlias: 'qas', systemId: 'QAS' } });
    expect(result.since).toBe(since);
    expect(result.requests).toEqual([
      { transportRequest: request, status: 'EXPORT_ONLY', steps: [{
        sourceClient: '001', targetSystem: 'QAS.300', step: 'e', stepKind: 'EXPORT',
        returnCode: '0000', trtime: '20261201000000', timestampUtc: since
      }] },
      { transportRequest: 'DEVK900124', status: 'NO_VISIBLE_RECORDS', steps: [] }
    ]);
  });

  it('leaves other steps unclassified, keeping their case, return code and target', async () => {
    const step = { ...exportRow, TRSTEP: 'I', RETCODE: '0004' };
    const qualifiedStep = Object.fromEntries(Object.entries(step).map(([key, value]) => ['tpalog~' + key.toLowerCase(), value]));
    const { client } = setup([step, qualifiedStep, { ...step, TARSYSTEM: 'PRD.300' }, exportRow,
      { ...exportRow, TRSTEP: 'E' }, { ...exportRow, TRSTEP: 'f' }, { ...exportRow, TRSTEP: 'F' }]);
    const result = await client.getTransportImportStatus({ transportRequests: [request] });
    expect(result.requests[0].status).toBe('PARTIAL_EVIDENCE');
    expect(result.requests[0].steps.map(({ step, stepKind, returnCode, targetSystem }) => [step, stepKind, returnCode, targetSystem])).toEqual([
      ['I', 'UNCLASSIFIED', '0004', 'PRD.300'], ['E', 'EXPORT', '0000', 'QAS.300'],
      ['F', 'UNCLASSIFIED', '0000', 'QAS.300'], ['I', 'UNCLASSIFIED', '0004', 'QAS.300'],
      ['e', 'EXPORT', '0000', 'QAS.300'], ['f', 'EXPORT', '0000', 'QAS.300']
    ]);
  });

  it('uses the extra raw row to detect truncation even when rows are repeated', async () => {
    const { client } = setup(Array.from({ length: TRANSPORT_IMPORT_MAX_ROWS + 1 }, () => exportRow));
    const result = await client.getTransportImportStatus({ transportRequests: [request, 'DEVK900124'] });
    expect(result.truncated).toBe(true);
    expect(result.requests.map(group => [group.status, group.steps.length])).toEqual([
      ['PARTIAL_EVIDENCE', 1], ['PARTIAL_EVIDENCE', 0]
    ]);
    const exactlyAtLimit = setup(Array.from({ length: TRANSPORT_IMPORT_MAX_ROWS }, () => exportRow));
    expect((await exactlyAtLimit.client.getTransportImportStatus({ transportRequests: [request] })).truncated).toBe(false);
  });

  it('keeps malformed log values as incomplete evidence without inventing a timestamp', async () => {
    const { client } = setup([{ ...exportRow, TRTIME: '20260229120304', RETCODE: 'n/a' }, { ...exportRow, TRKORR: '' }]);
    const result = await client.getTransportImportStatus({ transportRequests: [request, 'DEVK900124'], since });
    expect(result.invalidRows).toBe(2);
    expect(result.requests.map(group => group.status)).toEqual(['PARTIAL_EVIDENCE', 'PARTIAL_EVIDENCE']);
    expect(result.requests[0].steps[0]).toMatchObject({ trtime: '20260229120304', timestampUtc: null, returnCode: 'n/a' });
  });

  it('parses the raw Data Preview XML through the existing ADT query adapter', async () => {
    const columns = Object.entries(exportRow).map(([name, value]) =>
      '<data:columns><data:metadata name="' + name + '" type="' + (name === 'TRTIME' ? 'N' : 'C')
      + '"/><data:dataSet><data:data>' + value + '</data:data></data:dataSet></data:columns>').join('');
    const httpRequest = vi.fn(async () => ({ body: '<data:tableData xmlns:data="urn:test">' + columns + '</data:tableData>' }));
    const http = { request: httpRequest } as unknown as AdtHTTP;
    const client = createTransportImportStatusClient({ runQuery: (sql, limit, decode) => runQuery(http, sql, limit, decode) });
    const result = await client.getTransportImportStatus({ transportRequests: [request] });
    expect(result.requests[0]).toMatchObject({ status: 'EXPORT_ONLY', steps: [{ timestampUtc: since, returnCode: '0000' }] });
    expect(httpRequest).toHaveBeenCalledExactlyOnceWith('/sap/bc/adt/datapreview/freestyle', expect.objectContaining({
      method: 'POST', qs: { rowNumber: TRANSPORT_IMPORT_MAX_ROWS + 1 }
    }));
    httpRequest.mockResolvedValueOnce({ body: '<unexpected />' });
    expect((await client.getTransportImportStatus({ transportRequests: [request] })).unavailable).toEqual({ reason: 'INVALID_RESPONSE' });
  });

  it.each([[401, 'AUTHENTICATION_REQUIRED'], [403, 'AUTHORIZATION_DENIED'], [404, 'RESOURCE_UNAVAILABLE']] as const)(
    'reports HTTP %i as unavailable and redacts upstream details', async (httpStatus, reason) => {
      const { query, handler } = setup();
      query.mockRejectedValueOnce(AdtErrorException.create(httpStatus, {}, '', 'private SAP error detail'));
      const response = await handler.handle('getTransportImportStatus', { transportRequests: [request] });
      expect(response).toMatchObject({
        isError: true,
        structuredContent: { status: 'unavailable', result: { unavailable: { httpStatus, reason }, requests: [{ status: 'UNAVAILABLE', steps: [] }] } }
      });
      expect(response.content[0].text).not.toContain('private SAP');
    }
  );

  it('distinguishes an expired ADT session carried by a 403 from missing privileges', async () => {
    const { query, client } = setup();
    query.mockRejectedValueOnce(AdtErrorException.create(403, {}, '', 'SAP session has expired'));
    const result = await client.getTransportImportStatus({ transportRequests: [request] });
    expect(result.unavailable).toEqual({ httpStatus: 403, reason: 'AUTHENTICATION_REQUIRED' });
  });
});

describe('legacy Data Preview SQL batching', () => {
  it('preserves the projection, time filter, order and every request within the SQL length budget', async () => {
    const runQuery = vi.fn(async (_sql: string, _limit?: number, _decode?: boolean) => ({ values: [] }));
    const client = createTransportImportStatusClient({ runQuery });
    const result = await client.getTransportImportStatus({ transportRequests: longRequests, since });
    expect(runQuery.mock.calls.length).toBeGreaterThan(1);
    const queriedRequests = runQuery.mock.calls.flatMap(([sql, limit, decode]) => {
      expect(sql.length).toBeLessThanOrEqual(LEGACY_DATAPREVIEW_SQL_LENGTH);
      expect(sql).not.toMatch(/[\r\n]/);
      expect(sql).toMatch(/^SELECT trkorr, trcli, trstep, retcode, trtime, tarsystem FROM tpalog WHERE trkorr IN \(.+\) AND trtime >= '20261201000000' ORDER BY trtime DESCENDING, trkorr, tarsystem, trcli, trstep, retcode$/);
      expect(limit).toBe(TRANSPORT_IMPORT_MAX_ROWS + 1);
      expect(decode).toBe(false);
      return Array.from(sql.matchAll(/'(DEVK\d{16})'/g), match => match[1]);
    });
    expect(queriedRequests).toEqual(longRequests);
    expect(result.requests).toEqual(longRequests.map(transportRequest => ({
      transportRequest, status: 'NO_VISIBLE_RECORDS', steps: []
    })));
  });

  it('sorts across batches before applying the shared raw-row cap and deduplicates retained rows', async () => {
    const [first, middle, last] = longRequests;
    const earlierRows = Array.from({ length: TRANSPORT_IMPORT_MAX_ROWS }, (_, index) => ({
      ...exportRow, TRKORR: first, RETCODE: String(index).padStart(4, '0')
    }));
    const laterRow = { ...exportRow, TRKORR: last, TRTIME: '20261201000100' };
    const runQuery = vi.fn(async (sql: string) => ({
      values: sql.includes(first) ? earlierRows : [laterRow, laterRow]
    }));
    const client = createTransportImportStatusClient({ runQuery });
    const result = await client.getTransportImportStatus({ transportRequests: [first, middle, last, first.toLowerCase()], since });
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(result.truncated).toBe(true);
    expect(result.requests.map(group => [group.transportRequest, group.status, group.steps.length])).toEqual([
      [first, 'PARTIAL_EVIDENCE', 498], [middle, 'PARTIAL_EVIDENCE', 0], [last, 'PARTIAL_EVIDENCE', 1]
    ]);
    expect(result.requests[0].steps.at(-1)?.returnCode).toBe('0497');
    expect(result.requests[2].steps[0].timestampUtc).toBe('2026-12-01T00:01:00Z');
    expect(result.notes).toContain('The shared log row limit was exceeded. Older rows or entire requests may be omitted.');
  });

  it('uses request ID to break timestamp ties across batches at the shared cap', async () => {
    const [first, middle, last] = longRequests;
    const earlierRequestRow = { ...exportRow, TRKORR: first };
    const laterRequestRow = { ...exportRow, TRKORR: last };
    const runQuery = vi.fn(async (sql: string) => ({
      values: sql.includes(first) ? [earlierRequestRow] : Array(TRANSPORT_IMPORT_MAX_ROWS).fill(laterRequestRow)
    }));
    const client = createTransportImportStatusClient({ runQuery });
    const result = await client.getTransportImportStatus({ transportRequests: [last, middle, first], since });
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(result.truncated).toBe(true);
    expect(result.requests.map(group => [group.transportRequest, group.steps.length])).toEqual([[last, 1], [middle, 0], [first, 1]]);
  });

  it('reports a later permission failure as unavailable for the combined request', async () => {
    const transportRequests = longRequests.slice(0, 3);
    const [first] = transportRequests;
    const { client, query } = setup();
    query.mockResolvedValueOnce({ values: [{ ...exportRow, TRKORR: first }] })
      .mockRejectedValueOnce(AdtErrorException.create(403, {}, '', 'private SAP detail'));
    const result = await client.getTransportImportStatus({ transportRequests, since });
    expect(query).toHaveBeenCalledTimes(2);
    expect(result.unavailable).toEqual({ reason: 'AUTHORIZATION_DENIED', httpStatus: 403 });
    expect(result.requests).toEqual(transportRequests.map(transportRequest => ({
      transportRequest, status: 'UNAVAILABLE', steps: []
    })));
  });

  it('reports a malformed later batch as unavailable and propagates unexpected failures', async () => {
    const transportRequests = longRequests.slice(0, 3);
    const [first] = transportRequests;
    const malformedQuery = vi.fn(async (sql: string) => sql.includes(first)
      ? { values: [{ ...exportRow, TRKORR: first }] }
      : { values: [], columns: [] });
    const input = { transportRequests, since };
    const result = await createTransportImportStatusClient({ runQuery: malformedQuery }).getTransportImportStatus(input);
    expect(malformedQuery).toHaveBeenCalledTimes(2);
    expect(result.unavailable).toEqual({ reason: 'INVALID_RESPONSE' });
    const { handler, query } = setup();
    query.mockResolvedValueOnce({ values: [{ ...exportRow, TRKORR: first }] })
      .mockRejectedValueOnce(new Error('private SAP detail'));
    await expect(handler.handle('getTransportImportStatus', input)).rejects.toMatchObject({
      code: ErrorCode.InternalError, message: 'MCP error -32603: getTransportImportStatus failed to read TPALOG.'
    });
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('getTransportImportStatus tool', () => {
  it('provides a read-only definition and matching text and structured payloads', async () => {
    const { handler } = setup();
    expect(handler.supports('getTransportImportStatus')).toBe(true);
    expect(handler.getTools()).toMatchObject([{
      name: 'getTransportImportStatus',
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { operationClass: 'read-only tenant', approvalRequired: false },
      inputSchema: { additionalProperties: false, required: ['transportRequests'] }
    }]);
    const response = await handler.handle('getTransportImportStatus', { transportRequests: [request], since: '2024-02-29T08:09:10.000Z' });
    expect(response.structuredContent.result.since).toBe('2024-02-29T08:09:10Z');
    expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
    await expect(handler.handle('anotherTool')).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
  });

  it.each([
    [null], [[]], [request], [["DEV'K900123"]], [["X') OR 1=1 --"]], [['é']], [[12]], [[...Array(TRANSPORT_IMPORT_MAX_REQUESTS + 1).fill(request)]]
  ])('rejects invalid request list %j before any SQL call', async transportRequests => {
    const { handler, query } = setup();
    await expect(handler.handle('getTransportImportStatus', { transportRequests })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['2026-02-29T00:00:00Z', '2026-12-01T24:00:00Z', '2026-12-01T00:00:00+08:00',
    '2026-12-01T00:00:00.123Z', '20261201', null])('rejects unsupported since value %j', async invalidSince => {
    const { handler, query } = setup();
    await expect(handler.handle('getTransportImportStatus', { transportRequests: [request], since: invalidSince }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts no per-call routing or raw SQL and sanitizes unexpected query failures', async () => {
    const { handler, query, client } = setup();
    await expect(handler.handle('getTransportImportStatus', { transportRequests: [request], systemAlias: 'other' }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(client.getTransportImportStatus({ transportRequests: ["X' OR 1=1"] })).rejects.toThrow(/request ID/);
    expect(query).not.toHaveBeenCalled();
    query.mockRejectedValueOnce(new Error('private transport detail'));
    await expect(handler.handle('getTransportImportStatus', { transportRequests: [request] }))
      .rejects.toMatchObject({ code: ErrorCode.InternalError, message: 'MCP error -32603: getTransportImportStatus failed to read TPALOG.' });
  });
});
