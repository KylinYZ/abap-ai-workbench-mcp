import type { ADTClient } from '../adt/index.js';
import { QueryHandlers } from '../handlers/QueryHandlers.js';
import { ObjectHandlers } from '../handlers/ObjectHandlers.js';
import { HighLevelReadHandlers } from '../handlers/HighLevelReadHandlers.js';
import { TransportHistoryHandlers } from '../handlers/TransportHistoryHandlers.js';
import { encodeTable } from '../lib/tabularResponse.js';
import { applyToolArgumentLimits } from '../lib/requestLimits.js';

const limits = { queryDefaultRows: 15, queryMaxRows: 100, searchDefaultResults: 20, searchMaxResults: 100, maxArgumentBytes: 20_000 };
const rows = [
  { FIELD: 'a\tb\rc\nd\\e\"', COUNT: 42, VALUE: null, DETAILS: { code: '001' } },
  { FIELD: '', COUNT: false, DETAILS: ['中', 0] }
];

function decodeTable(value: any, format: string): unknown[] {
  if (format === 'json') return value;
  if (format === 'tsv') {
    const [header, ...lines] = value.split('\n');
    const columns: string[] = header ? header.split('\t').map((key: string) => JSON.parse(`"${key}"`)) : [];
    return lines.map((line: string) => Object.fromEntries(line.split('\t').flatMap((cell, index) =>
      cell === '' ? [] : [[columns[index], JSON.parse(cell)]])));
  }
  const { columns, rows: cells, missing = [] } = value;
  return cells.map((row: unknown[], rowIndex: number) => Object.fromEntries(row.flatMap((cell, index) =>
    missing.includes(rowIndex * columns.length + index) ? [] : [[columns[index], cell]])));
}

const text = (response: { content: Array<{ text: string }> }) => JSON.parse(response.content[0].text);

test.each(['json', 'compact', 'tsv'])('round-trips the five tools with %s encoding and preserves metadata', async format => {
  const queryResult = { values: rows, columns: [{ name: 'FIELD', type: 'CHAR' }], labels: ['fixture'] };
  const client = { tableContents: jest.fn().mockResolvedValue(queryResult), runQuery: jest.fn().mockResolvedValue(queryResult),
    searchObject: jest.fn().mockResolvedValue(rows) } as unknown as ADTClient;
  const query = new QueryHandlers(client);
  const first = text(await query.handle('tableContents', { ddicEntityName: ' /n/t ', columns: [' field ', 'FIELD', 'count'], format }));
  expect(client.tableContents).toHaveBeenCalledWith('/N/T', undefined, undefined, 'SELECT FIELD, COUNT FROM /N/T');
  const second = text(await query.handle('runQuery', { sqlQuery: 'SELECT * FROM T000', format }));
  for (const { result } of [first, second]) {
    expect(decodeTable(result.values, format)).toEqual(rows);
    expect(result).toMatchObject({ columns: queryResult.columns, labels: ['fixture'] });
  }
  const search = text(await new ObjectHandlers(client).handle('searchObject', { query: 'Z*', format }));
  expect(decodeTable(search.results, format)).toEqual(rows);
  expect(search.message).toBe('Object search completed successfully');
  const describe = jest.fn().mockResolvedValue({ tableName: 'ZTAB', columns: rows });
  const table = new HighLevelReadHandlers(undefined as any, { describe } as any);
  const classic = text(await table.handle('describeClassicTable', { tableName: 'ZTAB', format }) as any).result;
  expect(classic.tableName).toBe('ZTAB');
  expect(decodeTable(classic.columns, format)).toEqual(rows);
  const impact = { directCallers: rows, levels: [{ depth: 1, nodes: rows }], edges: rows, notes: ['fixture'], totalAffected: 2 };
  const history = new TransportHistoryHandlers(undefined as any, { getImpactAnalysis: jest.fn().mockResolvedValue(impact) });
  const analysis = text(await history.handle('getImpactAnalysis', { objectType: 'CLAS', objectName: 'ZCL_X', format }) as any).result;
  expect(decodeTable(analysis.directCallers, format)).toEqual(rows);
  expect(decodeTable(analysis.edges, format)).toEqual(rows);
  expect(analysis.levels[0].depth).toBe(1);
  expect(decodeTable(analysis.levels[0].nodes, format)).toEqual(rows);
  expect(analysis).toMatchObject({ notes: impact.notes, totalAffected: impact.totalAffected });
});

test.each([[], Array(201).fill('A'), [''], ['"A"'], ["A'B"], ['A;B'], ['A B'], ['A--B'], ['A/*B'], [23], 'A'])
('rejects invalid column projection %#', columns => {
  expect(() => applyToolArgumentLimits('tableContents', { ddicEntityName: 'T000', columns }, limits)).toThrow();
});

test('requires an identifier table, rejects conflicting SQL and normalizes columns', () => {
  expect(() => applyToolArgumentLimits('tableContents', { ddicEntityName: 'T000 F', columns: ['A'] }, limits)).toThrow('identifier');
  expect(() => applyToolArgumentLimits('tableContents', { ddicEntityName: 'T000', columns: ['A'], sqlQuery: '' }, limits)).toThrow('mutually exclusive');
  expect(applyToolArgumentLimits('tableContents', { ddicEntityName: ' t000 ', columns: [' a ', 'A', '/ns/b'] }, limits))
    .toEqual({ ddicEntityName: 'T000', columns: ['A', '/NS/B'], rowNumber: 15 });
});

test.each(['tableContents', 'runQuery', 'describeClassicTable', 'searchObject', 'getImpactAnalysis'])('%s rejects invalid format', tool => {
  expect(() => applyToolArgumentLimits(tool, { sqlQuery: 'SELECT * FROM T000', format: 'csv' }, limits)).toThrow();
});

test('reduces the 150×200 fixture while preserving every cell', () => {
  const wide = Array.from({ length: 150 }, (_, row) => Object.fromEntries(
    Array.from({ length: 200 }, (_, column) => [`DDIC_FIELD_${String(column).padStart(3, '0')}`, `${row}:${column}`])));
  const jsonBytes = Buffer.byteLength(JSON.stringify(wide));
  for (const format of ['compact', 'tsv']) {
    const encoded = JSON.stringify(encodeTable(wide, format));
    expect(decodeTable(JSON.parse(encoded), format)).toEqual(wide);
    expect(Buffer.byteLength(encoded)).toBeLessThan(jsonBytes / 2);
  }
});
