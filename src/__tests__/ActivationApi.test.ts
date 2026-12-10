import { activate, inactiveObjects, InactiveObjectFeedDecodeError } from '../adt/api/activate';
import type { AdtHTTP } from '../adt/AdtHTTP';
import { syntheticInactiveObjectsXml } from './fixtures/inactiveObjects';
import { fullParse } from '../adt/utilities';
import { parseOfflineActivation, syntheticMixedActivationXml } from './fixtures/activation';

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

  it.each(['', ' xmlns:ioc="http://www.sap.com/adt/activation/inactiveobjects"'])(
    'accepts empty object and transport placeholders with namespace declarations (%s)', async declaration => {
      const objectEntry = syntheticInactiveObjectsXml.match(/<ioc:entry>[\s\S]*?<\/ioc:entry>/)![0]
        .replace(/<ioc:transport[\s\S]*?<\/ioc:transport>/, `<ioc:transport${declaration}/>`);
      const transportOnly = syntheticInactiveObjectsXml.match(/<ioc:entry>\s*<ioc:transport[\s\S]*?<\/ioc:entry>/)![0];
      const withTransport = syntheticInactiveObjectsXml.replace(/<ioc:entry>[\s\S]*<\/ioc:entry>/,
        objectEntry + transportOnly.replace('<ioc:entry>', `<ioc:entry><ioc:object${declaration}/>`));
      const records = await parseFeed(withTransport);
      expect(records[0].object).toMatchObject({ 'adtcore:name': 'ZPROG_OK', user: 'DEVUSER' });
      expect(records[0].transport).toBeUndefined();
      expect(records[records.length - 1].object).toBeUndefined();
      expect(records[records.length - 1].transport).toMatchObject({ 'adtcore:name': 'S4HK900009' });
    }
  );

  it.each([
    '<ioc:object/><ioc:transport/>',
    '<ioc:object xmlns:ioc="http://www.sap.com/adt/activation/inactiveobjects"/><ioc:transport/>'
  ])('skips an item with two empty placeholders and preserves the other records (%#)', async placeholder => {
    const xml = syntheticInactiveObjectsXml.replace('<ioc:entry>', `<ioc:entry>${placeholder}</ioc:entry><ioc:entry>`);
    await expect(parseFeed(xml)).resolves.toEqual(await parseFeed(syntheticInactiveObjectsXml));
  });

  it.each([
    '<ioc:object/>',
    '<ioc:object/><ioc:transport/>unexpected text',
    '<ioc:object ioc:user="DEVUSER"/><ioc:transport/>',
    '<ioc:object><ioc:ref/></ioc:object><ioc:transport/>',
    '<ioc:object/><ioc:object/><ioc:transport/>'
  ])('rejects entries without a valid side (%#)', async entry => {
    const xml = syntheticInactiveObjectsXml.replace(/<ioc:entry>[\s\S]*?<\/ioc:entry>/, `<ioc:entry>${entry}</ioc:entry>`);
    await expect(parseFeed(xml)).rejects.toMatchObject({ category: 'INVALID_FEED_SCHEMA' });
  });

  it.each([
    '<ioc:transport/><ioc:transport/>',
    '<ioc:transport ioc:user="DEVUSER"/>',
    '<ioc:transport><ioc:ref/></ioc:transport>',
    '<ioc:transport><foreign:ref xmlns:foreign="https://foreign.test"/></ioc:transport>'
  ])('rejects malformed or duplicate placeholders even alongside a valid object (%#)', async placeholder => {
    const xml = syntheticInactiveObjectsXml.replace(/<ioc:transport ioc:user="DEVUSER"[\s\S]*?<\/ioc:transport>/, placeholder);
    await expect(parseFeed(xml)).rejects.toMatchObject({ category: 'INVALID_FEED_SCHEMA' });
  });

  it('rejects duplicate refs and namespace-aliased attributes', async () => {
    const duplicateRef = syntheticInactiveObjectsXml.replace(/(<ioc:ref[^>]*\/>)/, '$1$1');
    await expect(parseFeed(duplicateRef)).rejects.toMatchObject({ category: 'INVALID_FEED_SCHEMA' });
    const duplicateAttribute = syntheticInactiveObjectsXml.replace('ioc:user="DEVUSER"',
      'ioc:user="DEVUSER" xmlns:alias="http://www.sap.com/adt/activation/inactiveobjects" alias:user="DEVUSER"');
    await expect(parseFeed(duplicateAttribute)).rejects.toMatchObject({ category: 'INVALID_FEED_SCHEMA' });
  });

  it('uses bounded typed errors for XML, schema and pagination failures', async () => {
    await expect(parseFeed('<broken>private-source')).rejects.toBeInstanceOf(InactiveObjectFeedDecodeError);
    await expect(parseFeed('<broken>private-source')).rejects.toMatchObject({ category: 'INVALID_XML', message: 'Malformed inactive object feed XML' });
    await expect(parseFeed('<foreign>private-source</foreign>')).rejects.toMatchObject({ category: 'INVALID_FEED_SCHEMA' });
    await expect(parseFeed(syntheticInactiveObjectsXml.replace('<ioc:inactiveObjects ', '<ioc:inactiveObjects truncated="true" ')))
      .rejects.toMatchObject({ category: 'INCOMPLETE_FEED' });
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

  it('parses the observed ED1 7.51 class feed with empty owners, placeholders, and linked tasks', async () => {
    const requestUri = '/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925379';
    const taskUri = '/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925380';
    const rootUri = '/sap/bc/adt/oo/classes/zed1v02d';
    const ref = (uri: string, type: string, parentUri?: string) => `<ioc:ref adtcore:uri="${uri}" adtcore:type="${type}" adtcore:name="ZED1V02D"`
      + (parentUri ? ` adtcore:parentUri="${parentUri}"` : '') + ' adtcore:packageName="Z001" xmlns:adtcore="http://www.sap.com/adt/core"/>';
    const object = (uri: string, type: string, parentUri?: string) =>
      `<ioc:object ioc:user="" ioc:deleted="false">${ref(uri, type, parentUri)}</ioc:object>`;
    const taskTransport = `<ioc:transport ioc:user="DFD6397" ioc:linked="true"><ioc:ref adtcore:uri="${taskUri}" adtcore:type="/RQ" adtcore:name="ED1K925380" adtcore:parentUri="${requestUri}" adtcore:description="MCP DDIC handler ZCL_MCP_DDIC_HANDLER" xmlns:adtcore="http://www.sap.com/adt/core"/></ioc:transport>`;
    const requestTransport = `<ioc:transport ioc:user="DFD6397" ioc:linked="false"><ioc:ref adtcore:uri="${requestUri}" adtcore:type="/RQ" adtcore:name="ED1K925379" adtcore:description="MCP DDIC handler ZCL_MCP_DDIC_HANDLER" xmlns:adtcore="http://www.sap.com/adt/core"/></ioc:transport>`;
    const member = (type: string, uri: string) => `<ioc:entry>${object(uri, type, rootUri)}${taskTransport}</ioc:entry>`;
    const xml = `<?xml version="1.0" encoding="utf-8"?><ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects">`
      + `<ioc:entry><ioc:object/>${requestTransport}</ioc:entry>`
      + `<ioc:entry>${object(rootUri, 'CLAS/OC')}<ioc:transport/></ioc:entry>`
      + member('CLAS/OCN/definitions', `${rootUri}/includes/definitions`)
      + member('CLAS/OCN/implementations', `${rootUri}/includes/implementations`)
      + member('CLAS/OCN/macros', `${rootUri}/includes/macros`)
      + member('CLAS/OCN/testclasses', `${rootUri}/includes/testclasses`)
      + member('CLAS/OSI', `${rootUri}/source/main#type=CLAS%2FOSI;name=ZED1V02D`)
      + member('CLAS/OSO', `${rootUri}/source/main#type=CLAS%2FOSO;name=ZED1V02D`)
      + member('CLAS/OSU', `${rootUri}/source/main#type=CLAS%2FOSU;name=ZED1V02D`)
      + '</ioc:inactiveObjects>';

    const records = await parseFeed(xml);
    expect(records).toHaveLength(9);
    expect(records[0]).toMatchObject({ object: undefined, transport: { user: 'DFD6397' } });
    expect(records[0].transport).not.toHaveProperty('linked');
    expect(records[1]).toMatchObject({ object: { user: '', 'adtcore:type': 'CLAS/OC' }, transport: undefined });
    expect(records[2].transport).toMatchObject({ user: 'DFD6397', linked: true, 'adtcore:type': '/RQ' });
    expect(records.filter(record => record.object?.['adtcore:parentUri'] === rootUri)).toHaveLength(7);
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

  it.each(['missing', 'empty'])('omits only an absent parentUri in typed activation XML (%s)', async representation => {
    const request = jest.fn().mockResolvedValue({ body: '' });
    const reference = {
      'adtcore:uri': '/sap/bc/adt/programs/programs/zreport',
      'adtcore:type': 'PROG/P', 'adtcore:name': 'ZREPORT', 'adtcore:parentUri': ''
    };
    if (representation === 'missing') delete (reference as Partial<typeof reference>)['adtcore:parentUri'];
    await activate({ request } as unknown as AdtHTTP, [reference], false);
    expect(request.mock.calls[0][0]).toBe('/sap/bc/adt/activation');
    expect(request.mock.calls[0][1].qs).toEqual({ method: 'activate', preauditRequested: false });
    const attributes = fullParse(request.mock.calls[0][1].body)['adtcore:objectReferences']['adtcore:objectReference'];
    expect(attributes).not.toHaveProperty('@_adtcore:parentUri');
    expect(attributes['@_adtcore:type']).toBe('PROG/P');
    expect(attributes['@_adtcore:name']).toBe('ZREPORT');
  });

  it('preserves the string overload endpoint, context and query behavior', async () => {
    const request = jest.fn().mockResolvedValue({ body: '' });
    await activate({ request } as unknown as AdtHTTP, 'ZREPORT', '/sap/bc/adt/programs/programs/zreport', 'ZMAIN', false);
    expect(request.mock.calls[0][0]).toBe('/sap/bc/adt/activation');
    expect(request.mock.calls[0][1].qs).toEqual({ method: 'activate', preauditRequested: false });
    const attributes = fullParse(request.mock.calls[0][1].body)['adtcore:objectReferences']['adtcore:objectReference'];
    expect(attributes['@_adtcore:uri']).toBe('/sap/bc/adt/programs/programs/zreport?context=ZMAIN');
    expect(attributes['@_adtcore:name']).toBe('ZREPORT');
  });

  it('parses checklist errors across default and custom namespace prefixes', async () => {
    const xml = (prefix: string) => `<${prefix}:messages xmlns:${prefix}="http://www.sap.com/abapxml/checklist">
      <msg type="E" line="12" href="/sap/bc/adt/object">
        <shortText><txt>Domain &lt;secret&gt; is undefined</txt></shortText>
      </msg>
    </${prefix}:messages>`;
    for (const prefix of ['chkl', 'ckl']) {
      const request = jest.fn().mockResolvedValue({ body: xml(prefix) });
      const result = await activate({ request } as unknown as AdtHTTP, 'ZTEST', '/sap/bc/adt/programs/programs/ztest', undefined, false);
      expect(result.success).toBe(false);
      expect(result.messages).toEqual([expect.objectContaining({
        type: 'E', line: 12, shortText: 'Domain <secret> is undefined'
      })]);
    }
  });

  it('rejects malformed activation XML instead of returning empty success', async () => {
    const request = jest.fn().mockResolvedValue({ body: '<broken>private-source' });
    await expect(activate({ request } as unknown as AdtHTTP, 'ZTEST', '/sap/bc/adt/programs/programs/ztest', undefined, false))
      .rejects.toMatchObject({ name: 'ActivationResponseDecodeError', message: 'Malformed activation response XML' });
  });

  it.each([
    '<html><body>Login</body></html>',
    '<unknown/>',
    '<messages/>',
    '<chkl:messages xmlns:chkl="https://foreign.test"/>',
    '<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist">Unexpected text</chkl:messages>',
    '<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist"><foreign/></chkl:messages>',
    '<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist"><msg><shortText><txt>Missing severity</txt></shortText></msg></chkl:messages>'
  ])('rejects unrelated or invalid activation envelopes (%#)', async body => {
    await expect(parseOfflineActivation(body)).rejects.toMatchObject({
      name: 'ActivationResponseDecodeError', category: 'INVALID_ACTIVATION_RESPONSE'
    });
  });

  it.each([
    '',
    '<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist"/>',
    '<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist"><chkl:properties checkExecuted="true" activationExecuted="true"/></chkl:messages>',
    '<messages xmlns="http://www.sap.com/abapxml/checklist"/>',
    '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/adt/activation/inactiveobjects"/>'
  ])('preserves observed empty-success response shapes (%#)', async body => {
    await expect(parseOfflineActivation(body)).resolves.toMatchObject({ success: true, messages: [], inactive: [] });
  });

  it('keeps inactive feeds and mixed checklist results distinct', async () => {
    const inactive = await parseOfflineActivation(syntheticInactiveObjectsXml);
    expect(inactive.success).toBe(false);
    expect(inactive.inactive).toHaveLength(8);
    for (const body of [syntheticMixedActivationXml,
      syntheticMixedActivationXml.replace(/<(\/?)(msg|shortText|txt)([\s>])/g, '<$1chkl:$2$3'),
      syntheticMixedActivationXml.replace(/chkl:/g, '').replace('xmlns:chkl=', 'xmlns=')]) {
      const result = await parseOfflineActivation(body);
      expect(result.success).toBe(false);
      expect(result.messages.map(message => message.type)).toEqual(['S', 'E', 'W']);
      expect(result.messages[1]).toMatchObject({ line: 12, shortText: '未定义域或数据类型' });
    }
  });
});
