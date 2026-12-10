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
  fixture.header.AS4USER = 'DEVEL';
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

  it('requires strict new-object evidence when the first batch item is an update', async () => {
    const test = harness();
    const createTarget: ExistingTransportTarget = {
      objectName: 'ZNEW', objectType: 'CLAS', packageName: 'ZPKG',
      checkUri: '/sap/bc/adt/packages/zpkg', exists: false, basisRelease: 751
    };
    const scopedTarget = { ...target, checkUri: '/sap/bc/adt/packages/zpkg' };
    test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.transportDetails.mockResolvedValueOnce({ 'tm:status': 'D' });
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM tadir/.test(sql) && /ZNEW/.test(sql)) result.values = [];
      return result;
    });
    await expect(validateExistingTransportBatch(
      test.client, [scopedTarget, createTarget], 'DEVK900001', 'DEVEL', () => undefined
    )).resolves.toEqual([
      { channel: 'ADT', transportRequest: 'DEVK900001' },
      { channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002', reason: 'NEW_OBJECT_CREATE' }
    ]);
    expect(test.query).toHaveBeenCalledTimes(3);
    expect(test.query.mock.calls.filter(([sql]) => /FROM tadir/.test(sql)).length).toBe(1);

    test.client.transportInfo.mockResolvedValueOnce({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.transportDetails.mockRejectedValueOnce(new Error('No URI-Mapping defined for URI'));
    test.registration.LOCKFLAG = '';
    await expect(validateExistingTransportBatch(
      test.client, [scopedTarget, { ...createTarget }], 'DEVK900001', 'DEVEL', () => undefined
    )).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query.mock.calls.filter(([sql]) => /FROM tadir/.test(sql)).length).toBe(2);

    test.client.transportInfo.mockResolvedValueOnce({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.transportDetails.mockResolvedValueOnce({ 'tm:status': 'D' });
    await expect(validateExistingTransportBatch(
      test.client, [scopedTarget, { ...createTarget }], 'DEVK900001', 'DEVEL', () => undefined
    )).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_VALIDATION', details: {
      diagnostic: { category: 'UNCLASSIFIED_FAILURE', compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW' }
    } });
  });

  it.each([undefined, 752, 816])('does not activate import-root identity checks on BASIS %s', async basisRelease => {
    const test = harness();
    test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.transportDetails.mockResolvedValue({ 'tm:status': 'D' });
    const rootTarget: ExistingTransportTarget = {
      ...target, basisRelease, importObjectRoot: true,
      checkUri: '/sap/bc/adt/programs/programs/ztest'
    };
    await expect(validateExistingTransportBatch(
      test.client, [rootTarget], 'DEVK900001', 'DEVEL', () => undefined
    )).resolves.toEqual([{ channel: 'ADT', transportRequest: 'DEVK900001' }]);
    expect(test.client.transportInfo).toHaveBeenCalledWith('/sap/bc/adt/programs/programs/ztest', 'ZPKG', 'I');
    expect(test.query).not.toHaveBeenCalled();
  });

  it('requires exact root identity only for confirmed 751 import roots', async () => {
    const test = harness();
    test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    const rootTarget: ExistingTransportTarget = {
      ...target, basisRelease: 751, importObjectRoot: true
    };
    await expect(validateExistingTransportBatch(
      test.client, [rootTarget], 'DEVK900001', 'DEVEL', () => undefined
    )).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'EXACT_IMPORT_OBJECT_AND_PACKAGE_REQUIRED' }
    } });
    expect(test.client.transportDetails).not.toHaveBeenCalled();
  });
});

describe('7.51 existing program main-source locks', () => {
  function legacyHarness() {
    const test = harness();
    const candidate = { ...target, basisRelease: 751 };
    const r3tr: Record<string, unknown>[] = [];
    const limu: Record<string, unknown>[] = [{ ...test.registration, PGMID: 'LIMU', OBJECT: 'REPS' }];
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e071/.test(sql)) result.values = /pgmid = 'LIMU'/.test(sql) ? limu : r3tr;
      return result;
    });
    return { ...test, candidate, r3tr, limu,
      validate: () => validateExistingTransport(test.client, candidate, 'DEVK900001', 'DEVEL') };
  }

  it.each(['PROGRAM', 'PROG'])('accepts the resolved main-source identity for %s and pins LIMU evidence through all checks', async objectType => {
    const test = legacyHarness();
    test.candidate.objectType = objectType;
    const evidence = await test.validate();
    expect(evidence).toEqual({ channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002', registrationKind: 'LIMU_REPS' });
    await revalidateExistingTransportTask(test.client, test.candidate, evidence, 'DEVEL');
    await verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL');
    expect(test.query).toHaveBeenCalledTimes(15);
    for (const [sql] of test.query.mock.calls) {
      expect(sql.length).toBeLessThan(255);
      expect(sql).not.toMatch(/[\r\n]|\bOR\b|\bIN\s*\(/i);
    }
    const registrationSql = test.query.mock.calls.filter(([sql]) => /FROM e071/.test(sql)).map(([sql]) => sql);
    expect(registrationSql[0]).toContain("pgmid = 'R3TR' AND object = 'PROG'");
    expect(registrationSql[1]).toContain("pgmid = 'LIMU' AND object = 'REPS'");
    expect(registrationSql.every(sql => !/WHERE trkorr/.test(sql))).toBe(true);
  });

  it('keeps the queries short with a full current-user task list and a maximum-length program name', async () => {
    const test = legacyHarness();
    const name = `Z${'A'.repeat(39)}`;
    test.candidate.objectName = name;
    test.candidate.checkUri = `/sap/bc/adt/programs/programs/${name.toLowerCase()}/source/main`;
    test.directory.OBJ_NAME = name;
    test.limu[0].OBJ_NAME = name;
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e070 WHERE strkorr/.test(sql)) {
        result.values = Array.from({ length: 100 }, (_, index) => ({ ...test.task, TRKORR: `DEVK${String(900002 + index)}` }));
      }
      return result;
    });
    await expect(test.validate()).resolves.toMatchObject({ task: 'DEVK900002' });
    expect(test.query.mock.calls.every(([sql]) => sql.length < 255 && !/\bIN\s*\(/i.test(sql))).toBe(true);
  });

  it('accepts R3TR and matching dual registrations under the same task', async () => {
    const test = legacyHarness();
    test.r3tr.push({ ...test.registration });
    await expect(test.validate()).resolves.toEqual({ channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002' });
    test.limu.length = 0;
    await expect(test.validate()).resolves.toMatchObject({ task: 'DEVK900002' });
  });

  it.each([undefined, 750, 752, 757])('keeps release %s on the R3TR path', async basisRelease => {
    const test = legacyHarness();
    await expect(validateExistingTransport(test.client, { ...test.candidate, basisRelease }, 'DEVK900001', 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query.mock.calls.some(([sql]) => /pgmid = 'LIMU'/.test(sql))).toBe(false);
  });

  it.each([
    { objectType: 'INCLUDE' }, { objectType: 'CLASS' }, { objectType: 'FUNCTION_MODULE' },
    { exists: false }, { checkUri: '/sap/bc/adt/programs/programs/other/source/main' },
    { checkUri: '/sap/bc/adt/programs/programs/ztest' },
    { checkUri: '/sap/bc/adt/programs/programs/ztest/source/other' }
  ])('requires an existing exact program main source %#', async changes => {
    const test = legacyHarness();
    await expect(validateExistingTransport(test.client, { ...test.candidate, ...changes }, 'DEVK900001', 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.query.mock.calls.some(([sql]) => /pgmid = 'LIMU'/.test(sql))).toBe(false);
  });

  it.each([
    ['PGMID', 'R3TR'], ['OBJECT', 'PROG'], ['OBJ_NAME', 'ZOTHER'], ['OBJFUNC', 'D'],
    ['LOCKFLAG', ''], ['LOCKFLAG', undefined], ['TRKORR', 'DEVK900001'], ['TRKORR', 'DEVK900099']
  ])('rejects incomplete or conflicting LIMU %s=%s', async (field, value) => {
    const test = legacyHarness();
    test.limu[0][field] = value;
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each([null, undefined])('uses the exact blank OBJFUNC predicate for sparse 751 LIMU results (%s)', async value => {
    const test = legacyHarness();
    test.limu[0].OBJFUNC = value;
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/pgmid = 'LIMU'/.test(sql)) result.columns = result.columns?.filter(field => field.name !== 'OBJFUNC');
      return result;
    });
    await expect(test.validate()).resolves.toMatchObject({ channel: 'CURRENT_USER_TASK', registrationKind: 'LIMU_REPS' });
    expect(test.query.mock.calls.find(([sql]) => /pgmid = 'LIMU'/.test(sql))?.[0]).toContain("AND objfunc = '' AND lockflag = 'X'");
  });

  it.each(['r3tr', 'limu'] as const)('rejects an active %s lock under another task, owner, or request', async kind => {
    const test = legacyHarness();
    test[kind].push({ ...test.registration, TRKORR: 'DEVK900099',
      PGMID: kind === 'limu' ? 'LIMU' : 'R3TR', OBJECT: kind === 'limu' ? 'REPS' : 'PROG' });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it('rejects dual registrations split across eligible current-user tasks', async () => {
    const test = legacyHarness();
    test.r3tr.push({ ...test.registration, TRKORR: 'DEVK900003' });
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e070 WHERE strkorr/.test(sql)) result.values!.push({ ...test.task, TRKORR: 'DEVK900003' });
      return result;
    });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each(['empty', 'other-user', 'released'])('fails closed for %s tasks or requests', async change => {
    const test = legacyHarness();
    if (change === 'empty') test.limu.length = 0;
    if (change === 'other-user') test.task.AS4USER = 'OTHER';
    if (change === 'released') test.task.TRSTATUS = 'R';
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each(['r3tr', 'limu'] as const)('pins the unique 751 X task with its locked %s registration and verifies same-task X→S', async kind => {
    const test = legacyHarness();
    if (kind === 'r3tr') {
      test.r3tr.push({ ...test.registration });
      test.limu.length = 0;
    }
    test.task.TRFUNCTION = 'X';
    const evidence = await test.validate();
    expect(evidence).toMatchObject({ task: 'DEVK900002', taskType: 'X' });
    await expect(revalidateExistingTransportTask(test.client, test.candidate, evidence, 'DEVEL')).resolves.toBeUndefined();
    await expect(verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    test.task.TRFUNCTION = 'S';
    await expect(revalidateExistingTransportTask(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'STATE_DRIFT' });
    await expect(verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL')).resolves.toBeUndefined();
    test.task.TRKORR = 'DEVK900003';
    test[kind][0].TRKORR = 'DEVK900003';
    await expect(verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    expect(test.query.mock.calls.every(([sql]) => sql.length < 255 && !/\b(?:UPDATE|INSERT|DELETE|CALL)\b/i.test(sql))).toBe(true);
  });

  it.each(['X', 'S'])('rejects ambiguous current-user tasks alongside X (%s)', async taskType => {
    const test = legacyHarness();
    test.task.TRFUNCTION = 'X';
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e070 WHERE strkorr/.test(sql)) result.values!.push({ ...test.task, TRKORR: 'DEVK900003', TRFUNCTION: taskType });
      return result;
    });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'UNIQUE_MODIFIABLE_CURRENT_USER_WORKBENCH_TASK_REQUIRED' }
    } });
  });

  it.each(['empty', 'unlocked', 'deletion', 'other-task'])('never relaxes locked existing registration for X (%s)', async change => {
    const test = legacyHarness();
    test.task.TRFUNCTION = 'X';
    if (change === 'empty') test.limu.length = 0;
    if (change === 'unlocked') test.limu[0].LOCKFLAG = '';
    if (change === 'deletion') test.limu[0].OBJFUNC = 'D';
    if (change === 'other-task') test.limu[0].TRKORR = 'DEVK900099';
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each([undefined, 750, 752, 757])('does not accept X tasks on release %s', async basisRelease => {
    const test = harness();
    test.task.TRFUNCTION = 'X';
    await expect(validateExistingTransport(test.client, { ...target, basisRelease }, 'DEVK900001', 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it.each([
    { objectType: 'CLASS' }, { exists: false },
    { checkUri: '/sap/bc/adt/programs/programs/ztest' },
    { checkUri: '/sap/bc/adt/programs/programs/other/source/main' }
  ])('keeps X compatibility scoped to the existing exact program main source %#', async changes => {
    const test = legacyHarness();
    test.task.TRFUNCTION = 'X';
    await expect(validateExistingTransport(test.client, { ...test.candidate, ...changes }, 'DEVK900001', 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it('requires the X task to remain unique after classification and keeps release proof at readback', async () => {
    const test = legacyHarness();
    test.task.TRFUNCTION = 'X';
    const evidence = await test.validate();
    test.task.TRFUNCTION = 'S';
    await expect(verifyExistingTransportRegistration(test.client, { ...test.candidate, basisRelease: undefined }, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e070 WHERE strkorr/.test(sql)) result.values!.push({ ...test.task, TRKORR: 'DEVK900003', TRFUNCTION: 'X' });
      return result;
    });
    await expect(verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
  });

  it.each(['missing', 'truncated', 'failure'])('fails closed when a global query is %s', async change => {
    const test = legacyHarness();
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/pgmid = 'R3TR'/.test(sql) && /FROM e071/.test(sql)) {
        if (change === 'failure') throw new Error('query failed');
        result.values = change === 'missing' ? undefined : Array.from({ length: 101 }, () => ({ ...test.registration }));
      }
      return result;
    });
    await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it('rejects registration-kind drift before writing and marks post-write drift unknown', async () => {
    const test = legacyHarness();
    const evidence = await test.validate();
    test.r3tr.push({ ...test.registration });
    test.limu.length = 0;
    await expect(revalidateExistingTransportTask(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'STATE_DRIFT' });
    await expect(verifyExistingTransportRegistration(test.client, test.candidate, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
  });

  it('diagnoses a supplied task only after independently proving its parent request', async () => {
    const test = legacyHarness();
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => /FROM e070 WHERE trkorr = 'DEVK900002'/.test(sql)
      ? { columns: [], values: [{ ...test.task }] } : query(sql));
    await expect(validateExistingTransport(test.client, test.candidate, 'DEVK900002', 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID', message: expect.stringContaining('Supply the parent request number'),
        details: { compatibilityEvidence: { reason: 'TASK_NUMBER_SUPPLIED', transportRequest: 'DEVK900001', task: 'DEVK900002' } } });
  });

  it.each(['unknown-parent', 'other-owner', 'released-parent'])('avoids a parent-request suggestion with %s', async change => {
    const test = legacyHarness();
    if (change === 'other-owner') test.task.AS4USER = 'OTHER';
    if (change === 'released-parent') test.header.TRSTATUS = 'R';
    const query = test.query.getMockImplementation()!;
    test.query.mockImplementation(async sql => {
      if (/FROM e070 WHERE trkorr = 'DEVK900002'/.test(sql)) return { columns: [], values: [{ ...test.task }] };
      if (change === 'unknown-parent' && /FROM e070 WHERE trkorr/.test(sql)) return { values: [] };
      return query(sql);
    });
    const error = await validateExistingTransport(test.client, test.candidate, 'DEVK900002', 'DEVEL').catch(error => error);
    expect(error).toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(error.message).not.toContain('Supply the parent request number');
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

describe('751 single new program import with an X task', () => {
  function importHarness() {
    const test = harness();
    const candidate = { ...target, objectType: 'PROG', basisRelease: 751, exists: false, checkUri: '/sap/bc/adt/packages/zpkg' };
    test.task.TRFUNCTION = 'X';
    test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    const query = test.query.getMockImplementation()!;
    let created = false;
    test.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM tadir/.test(sql) && !created) result.values = [];
      return result;
    });
    return { ...test, candidate, created: () => { created = true; },
      validate: () => validateExistingTransportBatch(test.client, [candidate], 'DEVK900001', 'DEVEL', () => undefined) };
  }

  it('requires package applicability and absence, then proves same-task S and locked R3TR readback', async () => {
    const test = importHarness();
    const [evidence] = await test.validate();
    expect(evidence).toEqual({ channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002',
      reason: 'NEW_OBJECT_CREATE', taskType: 'X' });
    expect(test.query.mock.calls.some(([sql]) => /FROM e071/.test(sql))).toBe(false);
    await expect(revalidateExistingTransportTask(test.client, test.candidate, evidence, 'DEVEL')).resolves.toBeUndefined();
    test.created();
    await expect(verifyExistingTransportRegistration(test.client, { ...test.candidate, exists: true }, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    test.task.TRFUNCTION = 'S';
    await expect(verifyExistingTransportRegistration(test.client, { ...test.candidate, exists: true }, evidence, 'DEVEL')).resolves.toBeUndefined();
    test.task.TRKORR = 'DEVK900003';
    test.registration.TRKORR = 'DEVK900003';
    await expect(verifyExistingTransportRegistration(test.client, { ...test.candidate, exists: true }, evidence, 'DEVEL'))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
  });

  it.each(['unlisted', 'wrong-package', 'missing-package', 'missing-route', 'existing-object', 'other-owner', 'released', 'class', 'two-tasks', 'truncated'])
    ('rejects insufficient creation evidence: %s', async change => {
      const test = importHarness();
      if (change === 'unlisted') test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [] });
      if (change === 'wrong-package') test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'OTHER', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
      if (change === 'missing-package') test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
      if (change === 'missing-route') test.client.transportInfo.mockRejectedValue(new Error('No URI-Mapping defined for URI'));
      if (change === 'existing-object') test.created();
      if (change === 'other-owner') test.header.AS4USER = 'OTHER';
      if (change === 'released') test.header.TRSTATUS = 'R';
      if (change === 'class') test.candidate.objectType = 'CLAS';
      if (['two-tasks', 'truncated'].includes(change)) {
        const query = test.query.getMockImplementation()!;
        test.query.mockImplementation(async sql => {
          const result = await query(sql);
          if (/FROM e070 WHERE strkorr/.test(sql)) result.values = Array.from({ length: change === 'truncated' ? 101 : 2 },
            (_, index) => ({ ...test.task, TRKORR: `DEVK${900002 + index}` }));
          return result;
        });
      }
      await expect(test.validate()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    });

  it('refuses multi-object X imports before any writes can start', async () => {
    const test = importHarness();
    await expect(validateExistingTransportBatch(test.client, [test.candidate, { ...test.candidate, objectName: 'ZOTHER' }],
      'DEVK900001', 'DEVEL', () => undefined)).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'SINGLE_NEW_PROGRAM_X_TASK_REQUIRED' }
    } });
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
