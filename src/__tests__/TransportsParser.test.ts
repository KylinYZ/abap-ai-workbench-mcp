/**
 * transports.ts transportDetails 解析回归：真机 XML（sap-demo 2026-09-30 实证）
 * 把请求的对象条目放在 <tm:all_objects> 包装元素下，且条目属性无 tm:obj_func。
 * 此前解析器只找 tm:request 直接子级的 tm:abap_object，objects 恒为空数组，
 * 导致受控清理链的传输证据核验必然 VERIFICATION_FAILED（详见
 * docs/evidence/full-workflow-smoke-verified.md 的发现 D3）。
 */
import { transportDetails, transportInfo } from '../adt/api/transports';
import { backendDiagnostic } from '../safe/PreviewDiagnostics';
import { DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML } from './fixtures/transportEvidence';

// 真机抓包节选：请求 S4HK900029 + 自动子任务 S4HK900030 + tm:all_objects 包装条目
const REAL_SHAPE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<tm:root xmlns:tm="http://www.sap.com/cts/transportorganizer" xmlns:atom="http://www.w3.org/2005/Atom">
  <tm:request tm:number="S4HK900029" tm:parent="" tm:owner="68157" tm:type="K" tm:status="D"
    tm:uri="/sap/bc/adt/cts/transportrequests/S4HK900029">
    <atom:link href="/sap/bc/adt/cts/transportrequests/S4HK900029" rel="self"/>
    <tm:task tm:number="S4HK900030" tm:parent="S4HK900029" tm:owner="68157" tm:type="Development/Correction"
      tm:status="D" tm:uri="/sap/bc/adt/cts/transportrequests/S4HK900030">
      <atom:link href="/sap/bc/adt/cts/transportrequests/S4HK900030" rel="self"/>
    </tm:task>
    <tm:all_objects>
      <tm:abap_object tm:pgmid="R3TR" tm:type="PROG" tm:name="ZPRGWF0447" tm:wbtype="PROG/P"
        tm:position="000001" tm:lock_status="X" tm:img_activity="">
        <atom:link href="/sap/bc/adt/cts/transportrequests/S4HK900030" rel="removeobject"/>
      </tm:abap_object>
      <tm:abap_object tm:pgmid="R3TR" tm:type="PROG" tm:name="ZPRGWF0864" tm:wbtype="PROG/P"
        tm:position="000002" tm:lock_status="X" tm:img_activity=""/>
    </tm:all_objects>
  </tm:request>
</tm:root>`;

describe('transportDetails 解析（tm:all_objects 真机形态回归）', () => {
  it('从 tm:all_objects 包装元素解析出请求级对象条目', async () => {
    const h = { request: jest.fn(async () => ({ body: REAL_SHAPE_XML })) } as unknown as Parameters<typeof transportDetails>[0];
    const details = await transportDetails(h, 'S4HK900029');
    expect(details.objects).toHaveLength(2);
    expect(details.objects[0]['tm:pgmid']).toBe('R3TR');
    expect(details.objects[0]['tm:type']).toBe('PROG');
    expect(details.objects[0]['tm:name']).toBe('ZPRGWF0447');
    expect(details.objects[1]['tm:name']).toBe('ZPRGWF0864');
    expect(details.tasks).toHaveLength(1);
    expect(details.tasks[0]['tm:number']).toBe('S4HK900030');
    expect(details).not.toHaveProperty('detailsResponse');
  });

  it('兼容旧形态：直接子级 tm:abap_object 仍然解析', async () => {
    const legacyXml = `<?xml version="1.0"?>
      <tm:root xmlns:tm="http://www.sap.com/cts/transportorganizer">
        <tm:request tm:number="DEVK900001" tm:status="D">
          <tm:abap_object tm:pgmid="R3TR" tm:type="PROG" tm:name="ZOLD"/>
        </tm:request>
      </tm:root>`;
    const h = { request: jest.fn(async () => ({ body: legacyXml })) } as unknown as Parameters<typeof transportDetails>[0];
    const details = await transportDetails(h, 'DEVK900001');
    expect(details.objects).toHaveLength(1);
    expect(details.objects[0]['tm:name']).toBe('ZOLD');
    expect(details).not.toHaveProperty('detailsResponse');
  });
});

describe('transportDetails user workbench tree classification', () => {
  const modifiableMatch = { number: 'DEVK900001', status: 'D', type: 'K', released: false, owner: 'DEVEL',
    tasks: [{ number: 'DEVK900002', owner: 'DEVEL', status: 'D' }] };
  function parseDetails(body: string) {
    const http = { request: jest.fn().mockResolvedValue({ body }) } as unknown as Parameters<typeof transportDetails>[0];
    return transportDetails(http, 'DEVK900001');
  }

  it.each([DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML])('marks a rooted tree without presenting it as exact request proof %#', async xml => {
    const details = await parseDetails(xml);
    expect(details).toEqual({
      objects: [], links: [], tasks: [],
      detailsResponse: {
        shape: 'USER_WORKBENCH_TREE', requestedNumber: 'DEVK900001',
        matchingRequests: [modifiableMatch]
      }
    });
    expect(details).not.toHaveProperty('tm:number');
    expect(details).not.toHaveProperty('tm:status');
  });

  it('classifies the tree when the requested number is absent without substituting another row', async () => {
    const details = await parseDetails(TARGET_WORKBENCH_TREE_XML.replace(/DEVK900001/g, 'DEVK900097'));
    expect(details.detailsResponse).toMatchObject({ shape: 'USER_WORKBENCH_TREE', matchingRequests: [] });
    expect(details.objects).toEqual([]);
  });

  it('keeps creation readback evidence scoped to its matching request without promoting tree fields', async () => {
    const xml = DIRECT_WORKBENCH_TREE_XML
      .replace('tm:owner="OTHER"/>', 'tm:owner="OTHER" tm:desc="Other request"><tm:task tm:number="DEVK900098" tm:owner="OTHER" tm:status="D"/></tm:request>')
      .replace('tm:owner="DEVEL">', 'tm:owner="DEVEL" tm:desc="New &amp; verified request">');
    const details = await parseDetails(xml);
    expect(details.detailsResponse?.matchingRequests).toEqual([{
      ...modifiableMatch, description: 'New & verified request'
    }]);
    expect(details.tasks).toEqual([]);
    expect(details.objects).toEqual([]);
    for (const field of ['tm:number', 'tm:owner', 'tm:desc', 'tm:status']) {
      expect(details).not.toHaveProperty(field);
    }
  });

  it.each([
    '', '<tm:root xmlns:tm="http://www.sap.com/cts/transportorganizer"/>',
    DIRECT_WORKBENCH_TREE_XML.replace(/tm:workbench/g, 'tm:customizing'),
    DIRECT_WORKBENCH_TREE_XML.replace('http://www.sap.com/cts/transportorganizer', 'urn:unknown'),
    DIRECT_WORKBENCH_TREE_XML.replace(/tm:root/g, 'tm:wrapper'),
    DIRECT_WORKBENCH_TREE_XML.replace('tm:status="D"', 'tm:unknown="D"'),
    DIRECT_WORKBENCH_TREE_XML.replace('</tm:workbench>', ''),
    DIRECT_WORKBENCH_TREE_XML.replace('<tm:workbench>', '<tm:request tm:number="DEVK900001" tm:status="D"/><tm:workbench>')
  ])('does not mark missing, unknown, malformed or mixed exact-request responses %#', async xml => {
    const details = await parseDetails(xml);
    expect(details).not.toHaveProperty('detailsResponse');
  });

  it('retains all conflicting matching rows across targets and released sections', async () => {
    const xml = TARGET_WORKBENCH_TREE_XML.replace('</tm:target>', `</tm:target>
      <tm:target tm:name="OTHER"><tm:released>
        <tm:request tm:number="DEVK900001" tm:status="R" tm:type="K"/>
      </tm:released></tm:target>`);
    const details = await parseDetails(xml);
    expect(details.detailsResponse?.matchingRequests).toEqual([
      modifiableMatch,
      { number: 'DEVK900001', status: 'R', type: 'K', released: true }
    ]);
  });

  it.each([DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML])('accepts the ED1 7.51 cts/adt/tm namespace variant %#', async xml => {
    const details = await parseDetails(xml.replace('http://www.sap.com/cts/transportorganizer', 'http://www.sap.com/cts/adt/tm'));
    expect(details.detailsResponse).toMatchObject({
      shape: 'USER_WORKBENCH_TREE',
      requestedNumber: 'DEVK900001',
      matchingRequests: [{ number: 'DEVK900001', status: 'D', type: 'K', released: false }]
    });
    expect(details).not.toHaveProperty('tm:status');
  });
});

describe('transportInfo CTS messages without VARIABLES', () => {
  const requestUri = '/sap/bc/adt/programs/programs/zoffline/source/main';

  function response(message: string) {
    return { request: jest.fn().mockResolvedValue({ body: `
      <asx:abap xmlns:asx="http://www.sap.com/abapxml"><asx:values><DATA>
        <DEVCLASS>ZPKG</DEVCLASS>
        <REQUESTS><CTS_REQUEST><REQ_HEADER><TRKORR>DEVK900001</TRKORR></REQ_HEADER></CTS_REQUEST></REQUESTS>
        <MESSAGES><CTS_MESSAGE>${message}</CTS_MESSAGE></MESSAGES>
      </DATA></asx:values></asx:abap>` }) } as unknown as Parameters<typeof transportInfo>[0];
  }

  it('allows a warning and still returns the available requests', async () => {
    const client = response('<SEVERITY>W</SEVERITY><TEXT>Warning without variables</TEXT>');
    await expect(transportInfo(client, requestUri, 'ZPKG')).resolves.toMatchObject({
      DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }]
    });
  });

  it('classifies an error with no variables from the original SAP message', async () => {
    const client = response('<SEVERITY>E</SEVERITY><TEXT>No URI-Mapping defined for URI</TEXT>');
    const result = await transportInfo(client, requestUri, 'ZPKG').catch(backendDiagnostic);
    expect(result).toMatchObject({ category: 'URI_MAPPING_MISSING' });
  });

  it('rejects a malformed message even when the backend returned an available request', async () => {
    const client = response('<TEXT>Unknown severity</TEXT>');
    await expect(transportInfo(client, requestUri, 'ZPKG')).rejects.toThrow('CTS preflight returned a message without severity');
  });
});
