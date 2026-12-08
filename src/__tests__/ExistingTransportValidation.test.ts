import {
  validateExistingTransport,
  validateExistingTransportBatch,
  verifyExistingTransportRegistration,
  revalidateExistingTransportTask,
  assertTransportEvidenceUnchanged,
  type ExistingTransportClient,
  type ExistingTransportTarget
} from '../safe/ExistingTransportValidation';
import { transportDetails } from '../adt/api/transports';
import { DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML, transportEvidenceFixture } from './fixtures/transportEvidence';

const target: ExistingTransportTarget = {
  objectName: 'ZTEST', objectType: 'PROGRAM', packageName: 'ZPKG',
  checkUri: '/sap/bc/adt/programs/programs/ztest/source/main', exists: true
};

function harness() {
  const fixture = transportEvidenceFixture();
  const client = {
    transportInfo: jest.fn().mockRejectedValue(new Error('No URI-Mapping defined for URI')),
    transportDetails: jest.fn().mockRejectedValue(new Error('No URI-Mapping defined for URI')),
    runQuery: fixture.query
  } satisfies ExistingTransportClient;
  return { ...fixture, client, validate: () => validateExistingTransport(client, target, 'DEVK900001', 'DEVEL') };
}

describe('existing-request compatibility evidence', () => {
  it.each([true, false])('checks E071 only after the independent evidence reads finish (parallel=%s)', async parallel => {
    const test = harness();
    const run = test.query.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    let completed = 0;
    test.query.mockImplementation(async sql => {
      if (/from e071/i.test(sql)) expect(completed).toBe(3);
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        return await run(sql);
      } finally { active--; completed++; }
    });
    await expect(validateExistingTransport(test.client, target, 'DEVK900001', 'DEVEL', undefined, undefined, parallel))
      .resolves.toMatchObject({ task: 'DEVK900002' });
    expect(peak).toBe(parallel ? 3 : 1);
  });
  it('proves a current-user task with sparse initial cells, predicates and projected column metadata', async () => {
    const test = harness();
    await expect(test.validate()).resolves.toEqual({
      channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002'
    });
    expect(test.query.mock.calls[0][0]).toContain("AND strkorr = ''");
    expect(test.query.mock.calls[3][0]).toContain("AND objfunc = '' AND lockflag = 'X'");
    expect(test.query.mock.calls[3][0]).toContain("trkorr IN ('DEVK900002')");
    expect(test.query.mock.calls[3][0]).not.toContain("'DEVK900001'");
  });

  it('also accepts explicitly returned initial cells', async () => {
    const test = harness();
    test.header.STRKORR = '';
    test.registration.OBJFUNC = '';
    await expect(test.validate()).resolves.toMatchObject({ channel: 'CURRENT_USER_TASK' });
  });

  it('reconstructs explicitly null initial cells only with projected metadata', async () => {
    const test = harness();
    test.header.STRKORR = null;
    test.registration.OBJFUNC = null;
    await expect(test.validate()).resolves.toMatchObject({ channel: 'CURRENT_USER_TASK' });
  });

  it.each([
    ['header', 'TRKORR', 'DEVK999999'],
    ['header', 'STRKORR', 'DEVK900099'],
    ['header', 'TRSTATUS', 'R'],
    ['header', 'TRSTATUS', 'M'],
    ['header', 'TRSTATUS', 'L'],
    ['header', 'TRSTATUS', ''],
    ['header', 'TRFUNCTION', 'W'],
    ['task', 'STRKORR', 'DEVK900099'],
    ['task', 'AS4USER', 'ANOTHER'],
    ['task', 'TRSTATUS', 'R'],
    ['task', 'TRSTATUS', 'L'],
    ['task', 'TRFUNCTION', 'Q'],
    ['task', 'TRFUNCTION', 'R'],
    ['task', 'TRKORR', 'bad task'],
    ['directory', 'DEVCLASS', 'OTHER'],
    ['directory', 'OBJ_NAME', 'OTHER'],
    ['directory', 'PGMID', 'LIMU'],
    ['directory', 'OBJECT', 'CLAS'],
    ['registration', 'TRKORR', 'DEVK900001'],
    ['registration', 'TRKORR', 'DEVK900099'],
    ['registration', 'PGMID', 'LIMU'],
    ['registration', 'OBJECT', 'REPS'],
    ['registration', 'OBJ_NAME', 'OTHER'],
    ['registration', 'OBJFUNC', 'D'],
    ['registration', 'LOCKFLAG', ''],
    ['registration', 'LOCKFLAG', undefined]
  ] as const)('rejects conflicting or insufficient %s.%s=%s', async (section, key, value) => {
    const test = harness();
    test[section][key] = value;
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_VALIDATION' });
  });

  it.each([
    ['STRKORR', 'missing'], ['STRKORR', 'null'], ['STRKORR', 'undefined'],
    ['OBJFUNC', 'missing'], ['OBJFUNC', 'null'], ['OBJFUNC', 'undefined']
  ])('requires projected schema for an initial %s returned as %s', async (field, representation) => {
    const test = harness();
    const row = field === 'STRKORR' ? test.header : test.registration;
    if (representation !== 'missing') row[field] = representation === 'null' ? null : undefined;
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      result.columns = result.columns?.filter(column => column.name !== field);
      return result;
    });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each(['PROGRAM', 'CLASS', 'PROG', 'CLAS', 'INTF'])('uses complete R3TR identity for %s', async objectType => {
    const test = harness();
    const type = ['CLASS', 'CLAS'].includes(objectType) ? 'CLAS' : objectType === 'INTF' ? 'INTF' : 'PROG';
    test.directory.OBJECT = type;
    test.registration.OBJECT = type;
    await expect(validateExistingTransport(test.client, { ...target, objectType }, 'DEVK900001', 'DEVEL'))
      .resolves.toMatchObject({ task: 'DEVK900002' });
  });

  it.each([
    { ...target, exists: false },
    { ...target, objectType: 'INCLUDE' },
    { ...target, objectType: 'FUNCTION_MODULE' },
    { ...target, packageName: '$TMP' },
    { ...target, packageName: undefined }
  ])('refuses an unprovable creation, member or package target %#', async candidate => {
    const test = harness();
    await expect(validateExistingTransport(test.client, candidate, 'DEVK900001', 'DEVEL')).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 500, 504])('never falls back for an availability HTTP %s', async status => {
    const test = harness();
    test.client.transportInfo.mockRejectedValue(Object.assign(new Error('No URI-Mapping defined for URI'), { status }));
    // 401/403/504 take precedence over the URI-mapping text. 404/500 need no mapping text.
    if (status === 404 || status === 500) test.client.transportInfo.mockRejectedValue(Object.assign(new Error('HTTP failure'), { status }));
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 500, 504])('never bypasses a details HTTP %s after an unavailable precheck', async status => {
    const test = harness();
    test.client.transportDetails.mockRejectedValue(Object.assign(new Error('details failure'), { status }));
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it('permits HTTP 501 only when the full object evidence is independently proven', async () => {
    const test = harness();
    test.client.transportInfo.mockRejectedValue(Object.assign(new Error('not implemented'), { status: 501 }));
    test.client.transportDetails.mockRejectedValue(Object.assign(new Error('not implemented'), { status: 501 }));
    await expect(test.validate()).resolves.toMatchObject({ task: 'DEVK900002' });
  });

  it.each([
    { DEVCLASS: 'ZPKG', TRANSPORTS: [] },
    { DEVCLASS: '$TMP', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] },
    { DEVCLASS: 'OTHER', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] },
    { DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }], MESSAGES: [{ SEVERITY: 'E' }] }
  ])('honors authoritative availability negatives %#', async info => {
    const test = harness();
    test.client.transportInfo.mockResolvedValue(info);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([
    { 'tm:status': 'R' }, { 'tm:status': '' }, { 'tm:status': 'D', 'tm:number': 'DEVK999999' },
    { 'tm:status': 'D', 'tm:type': 'W' }
  ])('honors authoritative details negatives %#', async details => {
    const test = harness();
    test.client.transportDetails.mockResolvedValue(details);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each(['TRANSPORTS', 'HEADER', 'TASKS'])('preserves the normal available-number source %s', async kind => {
    const test = harness();
    const info = kind === 'TRANSPORTS' ? { TRANSPORTS: [{ TRKORR: 'devk900001' }] }
      : { LOCKS: { [kind]: kind === 'TASKS' ? [{ TRKORR: 'devk900001' }] : { TRKORR: 'devk900001' } } };
    test.client.transportInfo.mockResolvedValue(info);
    test.client.transportDetails.mockResolvedValue({ 'tm:status': 'D', 'tm:number': 'DEVK900001' });
    await expect(test.validate()).resolves.toEqual({ channel: 'ADT', transportRequest: 'DEVK900001' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it('does not expose raw errors or SQL parameters on query failure', async () => {
    const test = harness();
    test.query.mockRejectedValue(new Error('Bearer SECRET C:\\private\\source.abap'));
    const error = await test.validate().catch(value => value);
    expect(error).toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'READ_ONLY_EVIDENCE_QUERY_FAILED' }
    } });
    expect(JSON.stringify(error.toResponse())).not.toMatch(/SECRET|private|source.abap/);
  });

  it('binds prototype query methods to their client', async () => {
    const test = harness();
    class Client {
      marker = 'bound';
      transportInfo = test.client.transportInfo;
      transportDetails = test.client.transportDetails;
      runQuery(sql: string) {
        expect(this.marker).toBe('bound');
        return test.query(sql);
      }
    }
    await expect(validateExistingTransport(new Client(), target, 'DEVK900001', 'DEVEL')).resolves.toMatchObject({ task: 'DEVK900002' });
  });

  it('treats lost post-write proof as unknown and pins the original task', async () => {
    const test = harness();
    const evidence = await test.validate();
    test.task.TRKORR = 'DEVK900003';
    test.registration.TRKORR = 'DEVK900003';
    await expect(verifyExistingTransportRegistration(test.client, target, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    expect(() => assertTransportEvidenceUnchanged(evidence, { channel: 'ADT', transportRequest: 'DEVK900001' }))
      .toThrow('changed since preview');
  });

  it('uses one ADT check for a modern package batch and keeps ZIP status D strict', async () => {
    const test = harness();
    test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.transportDetails.mockResolvedValue({ 'tm:status': 'D' });
    const targets = Array.from({ length: 500 }, () => ({ ...target }));
    await expect(validateExistingTransportBatch(test.client, targets, 'DEVK900001', 'DEVEL', () => undefined))
      .resolves.toHaveLength(500);
    expect(test.client.transportInfo).toHaveBeenCalledTimes(1);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(1);
    expect(test.query).not.toHaveBeenCalled();
    test.client.transportDetails.mockResolvedValue({ 'tm:status': 'M' });
    await expect(validateExistingTransportBatch(test.client, targets, 'DEVK900001', 'DEVEL', () => undefined))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it('shares only an invocation-local SQL snapshot for a compatibility batch', async () => {
    const test = harness();
    const batch = () => validateExistingTransportBatch(test.client, [target, { ...target }], 'DEVK900001', 'DEVEL', () => undefined);
    await expect(batch()).resolves.toHaveLength(2);
    expect(test.query).toHaveBeenCalledTimes(4);
    test.header.TRSTATUS = 'R';
    await expect(batch()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).toHaveBeenCalledTimes(5);
  });
});

describe.each(['single', 'batch'] as const)('ED1 request tree %s validation', mode => {
  function treeHarness(xml = TARGET_WORKBENCH_TREE_XML) {
    const test = harness();
    const http = { request: jest.fn().mockResolvedValue({ body: xml }) } as unknown as Parameters<typeof transportDetails>[0];
    test.client.transportDetails.mockImplementation(number => transportDetails(http, number));
    return {
      ...test,
      validate: () => mode === 'single'
        ? validateExistingTransport(test.client, target, 'DEVK900001', 'DEVEL')
        : validateExistingTransportBatch(test.client, [target, { ...target }], 'DEVK900001', 'DEVEL', () => undefined)
    };
  }

  it.each([DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML])('requires full SQL evidence for either rooted tree shape %#', async xml => {
    const test = treeHarness(xml);
    const result = await test.validate();
    const evidence = { channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002' };
    expect(result).toEqual(mode === 'single' ? evidence : [evidence, evidence]);
    expect(test.query).toHaveBeenCalledTimes(4);
  });

  it.each([DIRECT_WORKBENCH_TREE_XML, TARGET_WORKBENCH_TREE_XML])('uses the ED1 cts/adt/tm namespace variant with full SQL evidence %#', async xml => {
    const test = treeHarness(xml.replace('http://www.sap.com/cts/transportorganizer', 'http://www.sap.com/cts/adt/tm'));
    const evidence = { channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002' };
    await expect(test.validate()).resolves.toEqual(mode === 'single' ? evidence : [evidence, evidence]);
    expect(test.query).toHaveBeenCalledTimes(4);
  });

  it('requires SQL proof even with positive ADT availability and positive tree rows', async () => {
    const test = treeHarness();
    test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.registration.LOCKFLAG = '';
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_VALIDATION' });
    expect(test.query).toHaveBeenCalledTimes(4);
  });

  it('does not require the user tree to contain a positive matching row', async () => {
    const test = treeHarness(TARGET_WORKBENCH_TREE_XML.replace(/DEVK900001/g, 'DEVK900097'));
    await expect(test.validate()).resolves.toBeDefined();
    expect(test.query).toHaveBeenCalledTimes(4);
  });

  it.each([
    '', '<tm:root xmlns:tm="http://www.sap.com/cts/transportorganizer"/>',
    DIRECT_WORKBENCH_TREE_XML.replace(/tm:workbench/g, 'tm:customizing'),
    DIRECT_WORKBENCH_TREE_XML.replace('http://www.sap.com/cts/transportorganizer', 'urn:unknown'),
    DIRECT_WORKBENCH_TREE_XML.replace('</tm:workbench>', ''),
    '<tm:root xmlns:tm="http://www.sap.com/cts/transportorganizer"><tm:request tm:number="DEVK900001"/></tm:root>'
  ])('rejects missing or unrecognized details before SQL %#', async xml => {
    const test = treeHarness(xml);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_DETAILS' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([
    { DEVCLASS: 'ZPKG', TRANSPORTS: [] },
    { DEVCLASS: 'OTHER', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] },
    { DEVCLASS: '$TMP', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] },
    { DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }], MESSAGES: [{ SEVERITY: 'E' }] }
  ])('honors authoritative transportInfo negatives before tree compatibility %#', async info => {
    const test = treeHarness();
    test.client.transportInfo.mockResolvedValue(info);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.transportDetails).not.toHaveBeenCalled();
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([
    ['R', 'K'], ['RELEASED', 'K'], ['M', 'K'], ['A', 'K'], ['D', 'W'], ['D', 'T']
  ])('rejects targeted tree status %s / type %s despite positive SQL', async (status, type) => {
    const xml = TARGET_WORKBENCH_TREE_XML.replace('tm:number="DEVK900001" tm:status="D" tm:type="K"',
      `tm:number="DEVK900001" tm:status="${status}" tm:type="${type}"`);
    const test = treeHarness(xml);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it('rejects a matching released-section row even if its status claims D', async () => {
    const xml = TARGET_WORKBENCH_TREE_XML.replace('tm:number="DEVK900098" tm:status="R"', 'tm:number="DEVK900001" tm:status="D"');
    const test = treeHarness(xml);
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_VALIDATION' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([
    { 'tm:number': 'DEVK999999', 'tm:status': 'D' },
    { 'tm:number': 'DEVK900001', 'tm:status': 'R' },
    { 'tm:number': 'DEVK900001', 'tm:status': 'M' },
    { 'tm:number': 'DEVK900001', 'tm:status': 'D', 'tm:type': 'W' }
  ])('rejects explicit detail conflicts even if tree metadata is attached %#', async conflict => {
    const test = treeHarness();
    const details = await test.client.transportDetails('DEVK900001');
    test.client.transportDetails.mockResolvedValue({ ...details, ...conflict });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).not.toHaveBeenCalled();
  });

  it.each([
    ['header', 'TRSTATUS', 'R'], ['directory', 'DEVCLASS', 'OTHER'],
    ['task', 'AS4USER', 'ANOTHER'], ['registration', 'LOCKFLAG', ''],
    ['header', 'STRKORR', 'DEVK900099'], ['registration', 'OBJFUNC', 'D'],
    ['task', 'STRKORR', null], ['registration', 'LOCKFLAG', null]
  ] as const)('keeps independent per-object proof strict for %s.%s', async (section, key, value) => {
    const test = treeHarness();
    test[section][key] = value;
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_VALIDATION' });
  });

  it.each([null, undefined])('reconstructs null or missing blank-predicate cells with full SQL evidence (%s)', async value => {
    const test = treeHarness();
    test.header.STRKORR = value;
    test.registration.OBJFUNC = value;
    await expect(test.validate()).resolves.toBeDefined();
    expect(test.query).toHaveBeenCalledTimes(4);
    const evidence = { channel: 'CURRENT_USER_TASK' as const, transportRequest: 'DEVK900001', task: 'DEVK900002' };
    await expect(revalidateExistingTransportTask(test.client, target, evidence, 'DEVEL')).resolves.toBeUndefined();
    await expect(verifyExistingTransportRegistration(test.client, target, evidence, 'DEVEL')).resolves.toBeUndefined();
  });

  it('requires SQL capability for recognized trees', async () => {
    const test = treeHarness();
    test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    delete (test.client as Partial<ExistingTransportClient>).runQuery;
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'READ_ONLY_SQL_UNAVAILABLE' }
    } });
  });

  it('re-reads request and object evidence on subsequent validation', async () => {
    const test = treeHarness();
    await test.validate();
    test.header.TRSTATUS = 'R';
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query).toHaveBeenCalledTimes(5);
  });
});

it('revalidates an ED1 task before writing and treats a changed post-write task as unknown', async () => {
  const test = harness();
  const http = { request: jest.fn().mockResolvedValue({ body: TARGET_WORKBENCH_TREE_XML }) } as unknown as Parameters<typeof transportDetails>[0];
  test.client.transportDetails.mockImplementation(number => transportDetails(http, number));
  const evidence = await test.validate();
  await revalidateExistingTransportTask(test.client, target, evidence, 'DEVEL');
  expect(test.query).toHaveBeenCalledTimes(8);
  test.task.TRKORR = 'DEVK900003';
  test.registration.TRKORR = 'DEVK900003';
  await expect(revalidateExistingTransportTask(test.client, target, evidence, 'DEVEL')).rejects.toMatchObject({ code: 'STATE_DRIFT' });
  await expect(verifyExistingTransportRegistration(test.client, target, evidence, 'DEVEL'))
    .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
});
