import { activate, inactiveObjects } from '../adt/api/activate';
import type { AdtHTTP } from '../adt/AdtHTTP';
import { syntheticInactiveObjectsXml } from './fixtures/inactiveObjects';
import { fullParse } from '../adt/utilities';

const parseFeed = (body: string) => inactiveObjects({
  request: jest.fn().mockResolvedValue({ body })
} as unknown as AdtHTTP);

describe('inactiveObjects XML parsing (synthetic offline evidence)', () => {
  it('retains object and transport records, deletion, ownership, missing parent and subobjects', async () => {
    const request = jest.fn().mockResolvedValue({ body: syntheticInactiveObjectsXml });
    const records = await inactiveObjects({ request } as unknown as AdtHTTP);

    expect(request).toHaveBeenCalledWith('/sap/bc/adt/activation/inactiveobjects', {
      headers: { Accept: 'application/vnd.sap.adt.inactivectsobjects.v1+xml, application/xml;q=0.8' }
    });
    expect(records).toHaveLength(8);
    expect(records[0]).toMatchObject({
      object: { 'adtcore:name': 'ZPROG_OK', user: 'DEVUSER', deleted: false },
      transport: { 'adtcore:name': 'S4HK900008', user: 'DEVUSER', deleted: false }
    });
    expect(records[1].object).toMatchObject({ 'adtcore:name': 'ZPROG_NO_PARENT' });
    expect(records[1].object).not.toHaveProperty('adtcore:parentUri');
    expect(records[2].object?.deleted).toBe(true);
    expect(records[3].object?.user).toBe('OTHERUSER');
    expect(records[4].object?.user).toBeUndefined();
    expect(records[5].object).toBeUndefined();
    expect(records[5].transport?.['adtcore:name']).toBe('S4HK900009');
    expect(records[7].object).toMatchObject({
      'adtcore:name': 'LZFG_ROOTTOP', 'adtcore:type': 'FUGR/I',
      'adtcore:parentUri': '/sap/bc/adt/functions/groups/zfg_root'
    });
  });

  it.each([
    'http://www.sap.com/adt/activation/inactiveobjects',
    'http://www.sap.com/adt/inactivectsobjects',
    'http://www.sap.com/abapxml/inactiveCtsObjects'
  ])('supports the existing entry/ref schema with alternate prefixes in %s', async namespace => {
    const xml = syntheticInactiveObjectsXml
      .replace(/http:\/\/www\.sap\.com\/adt\/activation\/inactiveobjects/g, namespace)
      .replace(/ioc:/g, 'old:').replace(/xmlns:ioc=/g, 'xmlns:old=')
      .replace(/adtcore:/g, 'core:').replace(/xmlns:adtcore=/g, 'xmlns:core=');
    const records = await parseFeed(xml);
    expect(records).toHaveLength(8);
    expect(records[0].object).toMatchObject({
      'adtcore:name': 'ZPROG_OK', 'adtcore:type': 'PROG/P', user: 'DEVUSER', deleted: false
    });
    expect(records[2].object?.deleted).toBe(true);
    expect(records[4].object?.user).toBeUndefined();
  });

  it('supports a default element namespace and preserves a numeric SAP user including leading zeroes', async () => {
    const records = await parseFeed(`<inactiveObjects xmlns="http://www.sap.com/abapxml/inactiveCtsObjects"
      xmlns:i="http://www.sap.com/abapxml/inactiveCtsObjects" xmlns:c="http://www.sap.com/adt/core">
      <entry><object i:user="068157" i:deleted="0">
        <ref c:uri="/sap/bc/adt/programs/programs/zreport" c:name="ZREPORT" c:type="PROG/P" c:parentUri="/sap/bc/adt/packages/zpkg"/>
      </object></entry></inactiveObjects>`);
    expect(records[0].object).toMatchObject({ user: '068157', deleted: false, 'adtcore:name': 'ZREPORT' });
  });

  it.each(['true', '1', 'unexpected'])('never treats deleted=%s as eligible', async deleted => {
    const records = await parseFeed(syntheticInactiveObjectsXml.replace('ioc:deleted="false"', `ioc:deleted="${deleted}"`));
    expect(records[0].object?.deleted).toBe(true);
  });

  it('returns an empty list only for a recognized empty feed', async () => {
    await expect(parseFeed('<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects"/>')).resolves.toEqual([]);
  });

  it('allows root metadata attributes and explicitly complete pagination metadata', async () => {
    const xml = syntheticInactiveObjectsXml.replace('<ioc:inactiveObjects ', '<ioc:inactiveObjects version="1" complete="true" truncated="false" ');
    await expect(parseFeed(xml)).resolves.toHaveLength(8);
  });

  it.each(['truncated="true"', 'hasMore="1"', 'complete="false"', 'nextPage="2"'])(
    'rejects an explicitly incomplete feed (%s)', async marker => {
      const xml = syntheticInactiveObjectsXml.replace('<ioc:inactiveObjects ', `<ioc:inactiveObjects ${marker} `);
      await expect(parseFeed(xml)).rejects.toThrow(/incomplete or paginated/);
    }
  );

  it('retains sibling entries using different prefixes bound to the same namespace', async () => {
    const xml = syntheticInactiveObjectsXml
      .replace('xmlns:ioc=', 'xmlns:other="http://www.sap.com/adt/activation/inactiveobjects" xmlns:ioc=')
      .replace('<ioc:entry>', '<other:entry>').replace('</ioc:entry>', '</other:entry>');
    const records = await parseFeed(xml);
    expect(records).toHaveLength(8);
    expect(records.filter(record => record.object?.['adtcore:name'] === 'ZPROG_OK')).toHaveLength(1);
    expect(records.filter(record => record.object?.['adtcore:name'] === 'LZFG_ROOTTOP')).toHaveLength(1);
  });

  it('takes ownership only from the object wrapper and never from its ref or transport', async () => {
    const xml = syntheticInactiveObjectsXml
      .replace('<ioc:object ioc:user="DEVUSER"', '<ioc:object')
      .replace('<ioc:ref adtcore:uri=', '<ioc:ref ioc:user="DEVUSER" user="DEVUSER" adtcore:uri=');
    const records = await parseFeed(xml);
    expect(records[0].object?.user).toBeUndefined();
    expect(records[0].transport?.user).toBe('DEVUSER');
  });

  it.each([
    '<html><body>Login required</body></html>',
    '<ioc:inactiveObjects/>',
    '<ioc:inactiveObjects xmlns:ioc="https://foreign.test/schema"/>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects">',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects"><ioc:unexpected/></ioc:inactiveObjects>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects"><ioc:entry><foreign:object xmlns:foreign="https://foreign.test"/></ioc:entry></ioc:inactiveObjects>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects"><ioc:entry><ioc:object><x:ref xmlns:x="https://foreign.test"/></ioc:object></ioc:entry></ioc:inactiveObjects>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects">Unexpected text</ioc:inactiveObjects>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects"><ioc:entry><ioc:object><ioc:ref xmlns:c="https://foreign.test/core" c:uri="/sap/bc/adt/programs/programs/zreport" c:type="PROG/P" c:name="ZREPORT"/></ioc:object></ioc:entry></ioc:inactiveObjects>'
  ])('rejects malformed or foreign feed shape instead of reporting empty success (%#)', async xml => {
    await expect(parseFeed(xml)).rejects.toThrow();
  });

  it('escapes every typed activation field using the shared XML encoder', async () => {
    const request = jest.fn().mockResolvedValue({ body: '' });
    const reference = {
      'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_test?context=a&b',
      'adtcore:type': 'CLAS/OC"><fake',
      'adtcore:name': 'ZCL_"TEST&',
      'adtcore:parentUri': '/sap/bc/adt/packages/zpkg" &'
    };
    await activate({ request } as unknown as AdtHTTP, [reference], true);
    const body = request.mock.calls[0][1].body;
    expect(body).not.toContain('<fake');
    const parsed = fullParse(body, { parseAttributeValue: false });
    const attributes = parsed['adtcore:objectReferences']['adtcore:objectReference'];
    for (const [key, value] of Object.entries(reference)) expect(attributes[`@_${key}`]).toBe(value);
  });
});
