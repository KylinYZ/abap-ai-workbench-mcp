import type { AdtHTTP } from '../../AdtHTTP';
import { decodeQueryResult, limitQueryRows, parseQueryResponse, runQuery, tableContents } from '../tablecontents';
import { fullParse, xmlArray } from '../../utilities';

function reference(xml: string) {
  const parsed = fullParse(xml, { removeNSPrefix: true, parseTagValue: false, htmlEntities: true });
  const fields = xmlArray<any>(parsed, 'tableData', 'columns').map(column => {
    const { '@_name': name = '', '@_type': type = '', '@_description': description, '@_colType': colType,
      '@_keyAttribute': keyAttribute = false, '@_isKeyFigure': isKeyFigure = false, '@_length': length = 0 } = column.metadata;
    const data = column.dataSet?.data;
    return { meta: { name, type, description, colType, keyAttribute, isKeyFigure, length },
      values: data === undefined ? [] : Array.isArray(data) ? data : [data] };
  });
  return {
    columns: fields.map(field => field.meta),
    values: Array.from({ length: Math.max(0, ...fields.map(field => field.values.length)) }, (_, row) =>
      Object.fromEntries(fields.map(field => [field.meta.name, field.values[row]])))
  };
}

it.each(['', 'dataPreview:'])('matches column and cell semantics with namespace %j', prefix => {
  const tag = (name: string, value?: string, attributes = '') => value === undefined
    ? `<${prefix}${name}${attributes}/>` : `<${prefix}${name}${attributes}>${value}</${prefix}${name}>`;
  const column = (name: string, type: string, data?: string) => tag('columns',
    tag('metadata', undefined, ` ${prefix}colType="CHAR" ${prefix}name="${name}" ${prefix}type="${type}" description="D &amp; E" keyAttribute="true" isKeyFigure="false" length="8"`)
    + tag('dataSet', data));
  const body = tag('tableData', [
    column('INT', 'I', tag('data') + tag('data', '1')),
    column('MISSING', 'C'),
    column('PACKED', 'P', tag('data') + tag('data', '-2.5')),
    column('DATE', 'D', tag('data') + tag('data', '20261026')),
    column('CHAR', 'C', tag('data') + tag('data', '&amp;&lt;&gt;&quot;&apos;&#39;&#x0A;&#X0a;')),
    column('RAW', 'X', tag('data', '00aAbB'))
  ].join(''));
  const expected = reference(body.replaceAll('&#X0a;', '&#x0a;'));
  const result = parseQueryResponse(body);
  expect(result).toStrictEqual(expected);
  const decoded = decodeQueryResult(result);
  expect(Object.is(decoded.values[0].INT, NaN)).toBe(true);
  expect(Object.is(decoded.values[0].PACKED, NaN)).toBe(true);
  expect(decoded.values[0].DATE).toBeInstanceOf(Date);
  expect(Object.is(decoded.values[0].DATE.getTime(), NaN)).toBe(true);
  expect(decoded.values[1].DATE).toEqual(new Date('2026-10-26'));
  expect(decoded.values[0].CHAR).toBe('');
  expect(decoded.values[1]).toHaveProperty('RAW', undefined);
  expect(decoded.values[0]).toHaveProperty('MISSING', undefined);
});

it.each([
  '<data><![CDATA[<value>&amp;]]></data>',
  '<!-- numeric --><data><![CDATA[&#X0a;]]>&#39;&#X0a;</data>',
  '<!-- ignored --><data>text</data>',
  '<data marker="true">text</data>',
  '<data><unexpected>value</unexpected></data>'
])('falls back to the reference for %s', data => {
  const xml = `<tableData><columns><metadata name='TEXT' colType='CHAR' type='C'/><dataSet>${data}</dataSet></columns></tableData>`;
  const expectedXml = xml.replace(']]>&#39;&#X0a;', ']]>&#39;&#x0a;');
  expect(parseQueryResponse(xml)).toStrictEqual(reference(expectedXml));
});

it('preserves a lone self-closing cell and limits decoded and raw rows', async () => {
  const loneCell = '<tableData><columns><metadata name="TEXT" type="C"/><dataSet><data/></dataSet></columns></tableData>';
  expect(parseQueryResponse(loneCell)).toStrictEqual(reference(loneCell));
  const xml = '<tableData><columns><metadata name="RAW" type="X"/><dataSet><data>00Ab</data><data>dead</data></dataSet></columns></tableData>';
  const transport = { request: async () => ({ body: xml }) } as unknown as AdtHTTP;
  await expect(tableContents(transport, 'TEST', 1, false)).resolves.toStrictEqual(limitQueryRows(reference(xml), 1));
  await expect(runQuery(transport, 'SELECT * FROM TEST', 1)).resolves.toStrictEqual(decodeQueryResult(limitQueryRows(reference(xml), 1)));
});
