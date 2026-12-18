import { vi } from 'vitest';
import { TraceHandlers } from '../handlers/TraceHandlers.js';
import { ADTClient, AdtErrorException } from '../adt/index.js';
import type { AdtHTTP } from '../adt/AdtHTTP';
import { tracesHitList, tracesStatements } from '../adt/api/traces';
import { parseTraceDbAccess, parseTraceHitList, parseTraceResults, parseTraceStatements } from '../adt/api/tracetypes';

const parent = '<atom:link xmlns:atom="urn:atom" rel="parent" href="/trace" />';
const times = '<grossTime time="12" percentage="100" /><traceEventNetTime time="2" percentage="16" /><proceduralNetTime time="4" percentage="33" />';

function clientMethods() {
    const read = {
        tracesList: vi.fn(), tracesListRequests: vi.fn(), tracesHitList: vi.fn(),
        tracesDbAccess: vi.fn(), tracesStatements: vi.fn()
    };
    const handler = new TraceHandlers({} as ADTClient, read as unknown as ADTClient);
    return { read, handler };
}

function hit(index: number, net: number, gross: number, calls: number) {
    return { index, description: 'Call ' + index, proceduralNetTime: { time: net }, grossTime: { time: gross }, hitCount: calls };
}

test('sorts by publication time before capping both lists', async () => {
    const { read, handler } = clientMethods();
    const older = { id: 'older', published: new Date('2026-01-01T00:00:00Z'), updated: new Date('2026-12-12T00:00:00Z') };
    const newer = { id: 'newer', published: new Date('2026-10-09T00:00:00Z'), updated: new Date('2026-10-09T00:00:00Z') };
    read.tracesList.mockResolvedValue({ runs: [older, newer] });
    read.tracesListRequests.mockResolvedValue({ requests: [older, newer] });
    const result = await handler.handle('tracesList', { top: 1, user: 'DEV' });
    expect(JSON.parse(result.content[0].text).traces).toMatchObject({ runs: [{ id: 'newer' }], rowMetadata: { availableRows: 2, returnedRows: 1, limited: true } });
    expect(read.tracesList).toHaveBeenCalledWith('DEV');
    const requests = await handler.handle('tracesListRequests', { top: 1 });
    expect(JSON.parse(requests.content[0].text).requests.requests).toMatchObject([{ id: 'newer' }]);
});

test.each([['netTime', 2], ['grossTime', 1], ['hitCount', 3]])('ranks hit list by %s before top cut', async (sortBy, index) => {
    const { read, handler } = clientMethods();
    read.tracesHitList.mockResolvedValue({ parentLink: '/trace', entries: [hit(1, 1, 9, 3), hit(2, 7, 7, 5), hit(3, 2, 3, 8)] });
    const result = await handler.handle('tracesHitList', { id: 'trace', withSystemEvents: true, sortBy, top: 1, format: 'compact' });
    expect(read.tracesHitList).toHaveBeenCalledWith('trace', true);
    expect(JSON.parse(result.content[0].text).hitList).toMatchObject({ sortBy, availableRows: 3, returnedRows: 1, limited: true });
    expect(JSON.parse(result.content[0].text).hitList.rows[0][0]).toBe(index);
});

test('ranks SQL by time and execution count and bounds returned table metadata', async () => {
    const { read, handler } = clientMethods();
    read.tracesDbAccess.mockResolvedValue({ parentLink: '/trace', tables: [{ name: 'ZLOW' }, { name: 'ZHIGH' }], dbaccesses: [
        { index: 1, tableName: 'ZLOW', accessTime: { database: 2, total: 12 }, totalCount: 10 },
        { index: 2, tableName: 'ZHIGH', accessTime: { database: 7, total: 7 }, totalCount: 1 }
    ] });
    const db = async (args: object) => JSON.parse((await handler.handle('tracesDbAccess', { id: 'trace', top: 1, ...args })).content[0].text).dbAccess;
    expect(await db({})).toMatchObject({ dbaccesses: [{ index: 2 }], tables: [{ name: 'ZHIGH' }] });
    expect(await db({ sortBy: 'totalCount' })).toMatchObject({ dbaccesses: [{ index: 1 }], tables: [{ name: 'ZLOW' }] });
    expect(await db({ sortBy: 'totalTime' })).toMatchObject({ dbaccesses: [{ index: 1 }] });
});

test('bounds a subtree by relative depth then row count and preserves SAP order', async () => {
    const { read, handler } = clientMethods();
    read.tracesStatements.mockResolvedValue({ withDetails: false, count: 8, statements: [
        { id: 7, callLevel: 3 }, { id: 5, callLevel: 4 }, { id: 6, callLevel: 5 }, { id: 1, callLevel: 4 }
    ] });
    const result = await handler.handle('tracesStatements', { id: 'trace', maxDepth: 1, top: 2, options: '{"id":7,"withDetails":false}' });
    expect(read.tracesStatements).toHaveBeenCalledWith('trace', { id: 7, withDetails: false });
    expect(JSON.parse(result.content[0].text).statements).toMatchObject({
        count: 8, statements: [{ id: 7 }, { id: 5 }], viewHint: expect.stringContaining('options.withDetails'),
        rowMetadata: { availableRows: 4, returnedRows: 2, limited: true }
    });
});

test('keeps legacy full hit list order and limits compact output to 20 by default', async () => {
    const { read, handler } = clientMethods();
    const entries = Array.from({ length: 21 }, (_, i) => hit(i, i, i, i));
    read.tracesHitList.mockResolvedValue({ parentLink: '/trace', entries });
    const full = await handler.handle('tracesHitList', { id: 'trace' });
    expect(JSON.parse(full.content[0].text).hitList).toEqual({ parentLink: '/trace', entries });
    const compact = await handler.handle('tracesHitList', { id: 'trace', format: 'compact' });
    expect(JSON.parse(compact.content[0].text).hitList).toMatchObject({ availableRows: 21, returnedRows: 20, limited: true });
});

test.each([{ top: 0 }, { maxDepth: 101 }, { format: 'text' }, { options: '[]' }, { options: '{"other":1}' }])('rejects invalid call tree options before reading SAP: %j', async args => {
    const { read, handler } = clientMethods();
    await expect(handler.handle('tracesStatements', { id: 'trace', ...args })).rejects.toMatchObject({ code: -32602 });
    expect(read.tracesStatements).not.toHaveBeenCalled();
});

test('parses 7.58 trace feed entries without author URIs and explains SAP recording state', () => {
    const xml = '<feed><author><name>SAP AG</name></author><contributor><name>DEV</name></contributor><title>SAT</title>' +
        '<updated>2026-10-09T11:13:14Z</updated><entry xml:lang="EN"><author><name>DEVUSER</name></author>' +
        '<content type="application/atom+xml" src="/trace"/><id>/trace</id><published>2026-10-09T11:13:14Z</published>' +
        '<title>ZSAT</title><updated>2026-10-09T12:00:00Z</updated><extendedData><host>server</host><size>100</size>' +
        '<runtime>1000</runtime><runtimeABAP>500</runtimeABAP><runtimeSystem>300</runtimeSystem><runtimeDatabase>200</runtimeDatabase>' +
        '<expiration>2026-10-10T11:13:14Z</expiration><system>DEV</system><client>001</client><isAggregated>true</isAggregated>' +
        '<aggregationKind>byCallPosition</aggregationKind><objectName>ZSAT</objectName><state value="S" text="Size violation"/>' +
        '</extendedData></entry></feed>';
    expect(parseTraceResults(xml).runs[0]).toMatchObject({ id: '/trace', published: new Date('2026-10-09T11:13:14Z'), diagnostics: [
        { code: 'TRACE_SIZE_LIMIT' }, { code: 'TRACE_AGGREGATED' }
    ] });
    expect(parseTraceResults(xml.replace('value="S"', 'value="T"')).runs[0].diagnostics?.[0].code).toBe('TRACE_TIME_LIMIT');
});

test('parses a 7.58 database reply without a tables element', () => {
    const result = parseTraceDbAccess('<dbAccesses totalDbTime="0">' + parent + '<dbAccess index="1" tableName="TSP03" ' +
        'statement="select single" type="NativeSQL" totalCount="1" bufferedCount="0">' +
        '<accessTime total="16" applicationServer="0" database="16" ratioOfTraceTotal="0.0"/></dbAccess></dbAccesses>');
    expect(result).toMatchObject({ tables: [], dbaccesses: [{ tableName: 'TSP03', type: 'NativeSQL', accessTime: { database: 16 } }] });
});

test('parses alternate statement labels and exponent counts while diagnosing invalid XML', () => {
    const xml = '<statements withDetails="true" withSysEvents="false" count="1.25E2">' + parent +
        '<statement index="1" id="1" text="Call M." variable="ZCL_SAT" hitCount="1" hasDetailSubnodes="false"' +
        ' hasProcedureLikeSubnodes="false" callerId="1" callLevel="0" subnodeCount="0" directSubnodeCount="0"' +
        ' directSubnodeCountProcedureLike="0" hitlistAnchor="1"><callingProgram context="ZCALLER" byteCodeOffset="0"/>' +
        '<calledProgram context="ZCL_SAT"/>' + times + '</statement></statements>';
    expect(parseTraceStatements(xml)).toMatchObject({ count: 125, statements: [{ description: 'Call M. ZCL_SAT', calledProgram: 'ZCL_SAT' }] });
    expect(() => parseTraceStatements(xml.replace('</statements>', ''))).toThrow(/invalid XML/);
    expect(() => parseTraceStatements(xml.replace('1.25E2', 'unknown'))).toThrow(/invalid statement count/);
    expect(() => parseTraceHitList('<html/>')).toThrow(/Unrecognized SAP trace hit list/);
});

test('explains SAP evaluation refusal and leaves unrelated authorization errors intact', async () => {
    const request = vi.fn();
    const http = { request } as unknown as AdtHTTP;
    request.mockRejectedValueOnce(AdtErrorException.create(416, {}, '', 'SY 530'));
    request.mockRejectedValueOnce(AdtErrorException.create(400, {}, 'invalidRequestForAggregatedTraces', 'Request refused'));
    const forbidden = AdtErrorException.create(403, {}, '', 'Forbidden');
    request.mockRejectedValueOnce(forbidden);
    await expect(tracesHitList(http, 'trace')).rejects.toThrow(/HTTP 416.*size limit/);
    await expect(tracesStatements(http, '/sap/bc/adt/runtime/traces/abaptraces/trace', { id: 3 })).rejects.toThrow(/aggregated trace.*tracesHitList/);
    await expect(tracesHitList(http, 'trace')).rejects.toBe(forbidden);
    expect(request).toHaveBeenNthCalledWith(2, '/sap/bc/adt/runtime/traces/abaptraces/trace/statements', expect.objectContaining({ qs: { id: 3 } }));
});
