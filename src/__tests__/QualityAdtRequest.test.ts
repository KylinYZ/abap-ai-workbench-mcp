import { createAtcRun, runUnitTest } from '../adt/index.js';

describe('quality-check ADT request shapes', () => {
  it('sends multiple ABAP Unit objects in one bounded request with a per-call timeout', async () => {
    const request = jest.fn().mockResolvedValue({
      body: '<aunit:runResult xmlns:aunit="http://www.sap.com/adt/aunit" />'
    });

    await runUnitTest({ request } as never, ['/object/one', '/object/two'], {
      harmless: true, dangerous: false, critical: false, short: true, medium: false, long: false
    }, 30_000);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('/sap/bc/adt/abapunit/testruns');
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'POST', timeout: 30_000 });
    expect(request.mock.calls[0][1].body).toContain('adtcore:uri="/object/one"');
    expect(request.mock.calls[0][1].body).toContain('adtcore:uri="/object/two"');
  });

  it('sends multiple ATC objects in one bounded request with a per-call timeout', async () => {
    const request = jest.fn().mockResolvedValueOnce({ body: ' 000012ABC\n' }).mockResolvedValue({
      body: [
        '<worklistRun>',
        '<worklistId>RUN-1</worklistId>',
        '<worklistTimestamp>2026-08-17T00:00:00Z</worklistTimestamp>',
        '<infos></infos>',
        '</worklistRun>'
      ].join('')
    });

    await createAtcRun({ request } as never, 'DEFAULT', ['/object/one', '/object/two'], 100, 45_000);

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, '/sap/bc/adt/atc/worklists?checkVariant=DEFAULT',
      { method: 'POST', headers: { Accept: 'text/plain' }, timeout: 45_000 });
    expect(request.mock.calls[1][0]).toBe('/sap/bc/adt/atc/runs?worklistId=000012ABC');
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'POST', timeout: 45_000 });
    expect(request.mock.calls[1][1].body).toContain('adtcore:uri="/object/one"');
    expect(request.mock.calls[1][1].body).toContain('adtcore:uri="/object/two"');
  });

  it('reports an unparseable ATC submission response without treating it as a network failure', async () => {
    const request = jest.fn().mockResolvedValueOnce({ body: 'ABCD' })
      .mockResolvedValueOnce({ body: '<worklistRun><unexpected/></worklistRun>' });

    await expect(createAtcRun({ request } as never, 'DEFAULT', '/object/one', 100, 45_000))
      .rejects.toMatchObject({ diagnostic: { stage: 'ATC_SUBMISSION_RESPONSE', endpoint: '/sap/bc/adt/atc/runs' } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('resolves the system default variant and stops before run submission on an invalid ID', async () => {
    const request = jest.fn()
      .mockResolvedValueOnce({ body: '<customizing><properties><property name="systemCheckVariant" value="/SAP/DEFAULT"/></properties></customizing>' })
      .mockResolvedValueOnce({ body: '<html>unexpected response</html>' });
    await expect(createAtcRun({ request } as never, '', '/object/one')).rejects.toMatchObject({
      diagnostic: { stage: 'ATC_VARIANT', endpoint: '/sap/bc/adt/atc/worklists' }
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/sap/bc/adt/atc/customizing', '/sap/bc/adt/atc/worklists?checkVariant=%2FSAP%2FDEFAULT'
    ]);
  });

  it.each(['true', 'false', ''])('rejects an unusable default variant %s before allocating a worklist', async value => {
    const request = jest.fn().mockResolvedValue({ body:
      `<customizing><properties><property name="systemCheckVariant" value="${value}"/></properties></customizing>` });
    await expect(createAtcRun({ request } as never, ' ', '/object/one')).rejects.toMatchObject({
      diagnostic: { stage: 'ATC_VARIANT', endpoint: '/sap/bc/adt/atc/customizing', method: 'GET' }
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('uses the default variant name to allocate an ID and preserves the run result contract', async () => {
    const request = jest.fn()
      .mockResolvedValueOnce({ body: '<customizing><properties><property name="systemCheckVariant" value="/SAP/DEFAULT"/></properties></customizing>' })
      .mockResolvedValueOnce({ body: ' 000012ABC\n' })
      .mockResolvedValueOnce({ body: '<worklistRun><worklistId>RUN-1</worklistId><worklistTimestamp>2026-08-17T00:00:00Z</worklistTimestamp><infos/></worklistRun>' });
    await expect(createAtcRun({ request } as never, ' ', '/object/one', 100, 45_000))
      .resolves.toEqual({ id: 'RUN-1', timestamp: Date.parse('2026-08-17T00:00:00Z') / 1000, infos: [] });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/sap/bc/adt/atc/customizing', '/sap/bc/adt/atc/worklists?checkVariant=%2FSAP%2FDEFAULT',
      '/sap/bc/adt/atc/runs?worklistId=000012ABC'
    ]);
    expect(request.mock.calls.every(([, options]) => options.timeout === 45_000)).toBe(true);
  });

  it('adds a bounded diagnostic to a malformed default-variant property', async () => {
    const request = jest.fn().mockResolvedValue({ body:
      '<customizing><properties><property name="systemCheckVariant"><private-source/></property></properties></customizing>' });
    const failure = await createAtcRun({ request } as never, '', '/object/one').catch(error => error);
    expect(failure).toMatchObject({ diagnostic: { stage: 'ATC_VARIANT', endpoint: '/sap/bc/adt/atc/customizing', method: 'GET' } });
    expect(failure.message).not.toContain('private-source');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
