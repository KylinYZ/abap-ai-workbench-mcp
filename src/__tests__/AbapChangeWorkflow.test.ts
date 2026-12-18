import { vi } from 'vitest';
import { AdtHTTP, cacheableReadRequest, HttpClientException, REQUEST_CANCELLED_CODE, session_types,
  type HttpClientOptions, type SyntaxCheckResult } from '../adt/index.js';
import type { HttpClientResponse } from '../adt/AdtHTTP.js';
import { getObjectSource } from '../adt/api/objectcontents.js';
import { AbapChangeWorkflow, type AuditSink } from '../safe/AbapChangeWorkflow';
import { ChangePlanStore } from '../safe/ChangePlanStore';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import type { ResolvedAbapObject, SafeAdtClient } from '../safe/types';
import { sourceHash } from '../safe/sourceTools';
import { promises as fs } from 'fs';
import path from 'path';
import { SafeAbapError } from '../safe/errors';
import { SafeAbapHandlers } from '../handlers/SafeAbapHandlers';
import { FocusedTaskHandlers } from '../handlers/FocusedTaskHandlers';
import { sourceCache } from '../lib/sourceCache';
import { transportEvidenceFixture } from './fixtures/transportEvidence';

const object: ResolvedAbapObject = {
  objectType: 'PROGRAM',
  objectName: 'ZTEST',
  adtType: 'PROG/P',
  objectUrl: '/sap/bc/adt/programs/programs/ztest',
  sourceUrl: '/sap/bc/adt/programs/programs/ztest/source/main',
  lockUrl: '/sap/bc/adt/programs/programs/ztest',
  activationName: 'ZTEST',
  activationUrl: '/sap/bc/adt/programs/programs/ztest',
  packageName: 'ZPKG'
};

function policy(): SafetyPolicy {
  return new SafetyPolicy({
    sapUrl: 'https://dev.example.com:44300',
    sapClient: '100',
    sapUser: 'DEVEL',
    systemRole: 'DEV',
    allowedHosts: 'dev.example.com',
    allowedClients: '100',
    allowedNamespaces: 'Z,Y,LZ,LY',
    auditPath: 'C:\\audit',
    toolProfile: 'safe'
  });
}

function harness(options: {
  activationResults?: boolean[];
  successfulActivationTransforms?: Array<(source: string) => string>;
  syntaxMessages?: SyntaxCheckResult[];
  initialSource?: string;
  now?: () => number;
  releaseResolver?: () => Promise<number | undefined>;
} = {}) {
  let source = options.initialSource ?? 'REPORT ztest.';
  const calls: string[] = [];
  const activationResults = [...(options.activationResults || [true])];
  const successfulActivationTransforms = [...(options.successfulActivationTransforms || [])];
  const client: SafeAdtClient = {
    searchObject: jest.fn(),
    objectStructure: jest.fn(),
    mainPrograms: jest.fn(),
    transportInfo: jest.fn(async () => {
      calls.push('transportInfo');
      return { DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] } as never;
    }),
    transportDetails: jest.fn(async () => {
      calls.push('transportDetails');
      return { 'tm:status': 'D' } as never;
    }),
    getObjectSource: jest.fn(async () => {
      calls.push('getSource');
      return source;
    }),
    setObjectSource: jest.fn(async (_url, newSource) => {
      calls.push(newSource === 'REPORT ztest.' ? 'restoreSource' : 'writeSource');
      source = newSource;
    }),
    syntaxCheck: jest.fn(async () => {
      calls.push('syntaxCheck');
      return options.syntaxMessages || [];
    }),
    lock: jest.fn(async () => {
      calls.push('lock');
      return { LOCK_HANDLE: 'secret-lock' } as never;
    }),
    unLock: jest.fn(async () => {
      calls.push('unlock');
      return '';
    }),
    activate: jest.fn(async () => {
      calls.push('activate');
      const success = activationResults.shift() ?? true;
      if (success) source = (successfulActivationTransforms.shift() || (value => value))(source);
      return {
        success,
        messages: success ? [] : [{ shortText: 'Activation failed' }],
        inactive: success ? [] : [{}]
      } as never;
    })
  };
  const resolver = { resolve: jest.fn().mockResolvedValue(object) };
  const auditEvents: unknown[] = [];
  const audit: AuditSink = { append: jest.fn(async event => { auditEvents.push(event); }) };
  const plans = new ChangePlanStore(900_000, options.now ?? (() => 1_000), () => 'plan-1');
  const workflow = new AbapChangeWorkflow(client, resolver as never, policy(), plans, audit, undefined, undefined, options.releaseResolver);
  return { workflow, client, resolver, plans, calls, auditEvents, getSource: () => source, setSource: (value: string) => { source = value; } };
}

describe('AbapChangeWorkflow', () => {
  beforeEach(() => sourceCache.clear());
  afterEach(() => sourceCache.clear());

  function compatibilityHarness(basisRelease?: number) {
    const releaseResolver = jest.fn(async () => basisRelease);
    const test = harness({ releaseResolver });
    const evidence = transportEvidenceFixture();
    const query = evidence.query.getMockImplementation()!;
    evidence.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e071/.test(sql)) {
        result.values = result.values?.filter(row => sql.includes(`pgmid = '${row.PGMID}'`) && sql.includes(`object = '${row.OBJECT}'`));
      }
      return result;
    });
    test.client.runQuery = evidence.query;
    jest.mocked(test.client.transportInfo).mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    jest.mocked(test.client.transportDetails).mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    return { ...test, evidence, releaseResolver };
  }

  const compatibilityInput = {
    objectType: 'PROGRAM', objectName: 'ZTEST', newSource: 'REPORT ztest.\nWRITE / test.', transportRequest: 'DEVK900001'
  };

  it.each(['S', 'X', 'different-task'])('checks the frozen 751 X task through source write and %s readback', async outcome => {
    const test = compatibilityHarness(751);
    test.evidence.task.TRFUNCTION = 'X';
    test.evidence.registration.PGMID = 'LIMU';
    test.evidence.registration.OBJECT = 'REPS';
    const preview = await test.workflow.preview(compatibilityInput) as any;
    expect(preview.plan.transportValidation).toMatchObject({ task: 'DEVK900002', taskType: 'X', registrationKind: 'LIMU_REPS' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    jest.mocked(test.client.setObjectSource).mockImplementationOnce(async (_url, source) => {
      test.setSource(source);
      test.evidence.task.TRFUNCTION = outcome === 'X' ? 'X' : 'S';
      if (outcome === 'different-task') {
        test.evidence.task.TRKORR = 'DEVK900003';
        test.evidence.registration.TRKORR = 'DEVK900003';
      }
    });
    const applied = test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' });
    if (outcome === 'S') {
      await expect(applied).resolves.toMatchObject({ plan: { status: 'APPLIED', transportValidation: {
        task: 'DEVK900002', registrationReadback: 'CURRENT_USER_TASK_PROVEN'
      } } });
    } else {
      await expect(applied).rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN', details: { plan: { status: 'OUTCOME_UNKNOWN' } } });
      expect(test.workflow.status('plan-1').rollbackAttempted).not.toBe(true);
      await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
        .rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    }
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.getSource()).toBe(compatibilityInput.newSource);
  });

  it('rejects an unregistered 751 existing object even when its request has an X task', async () => {
    const test = compatibilityHarness(751);
    test.evidence.task.TRFUNCTION = 'X';
    const query = test.evidence.query.getMockImplementation()!;
    test.evidence.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e071/.test(sql)) result.values = [];
      return result;
    });
    await expect(test.workflow.preview(compatibilityInput)).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.lock).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('proves a 751 LIMU lock at preview, apply revalidation and post-write readback using the resolved main source', async () => {
    const test = compatibilityHarness(751);
    test.evidence.registration.PGMID = 'LIMU';
    test.evidence.registration.OBJECT = 'REPS';
    const preview = await test.workflow.preview({ ...compatibilityInput }) as any;
    expect(preview.transportValidation).toMatchObject({ task: 'DEVK900002', registrationKind: 'LIMU_REPS' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    const applied = await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }) as any;
    expect(applied.plan).toMatchObject({ status: 'APPLIED', transportValidation: {
      task: 'DEVK900002', registrationKind: 'LIMU_REPS', registrationReadback: 'CURRENT_USER_TASK_PROVEN'
    } });
    expect(test.releaseResolver).toHaveBeenCalledTimes(3);
    expect(test.evidence.query).toHaveBeenCalledTimes(15);
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    for (const [sql] of test.evidence.query.mock.calls) {
      expect(sql.length).toBeLessThan(255);
      expect(sql).not.toMatch(/[\r\n]|\bOR\b|\bIN\s*\(/i);
    }
  });

  it.each(['task', 'kind', 'lock', 'release', 'other-task'])('blocks 751 %s drift before locking or writing', async change => {
    const test = compatibilityHarness(751);
    test.evidence.registration.PGMID = 'LIMU';
    test.evidence.registration.OBJECT = 'REPS';
    await test.workflow.preview(compatibilityInput);
    if (change === 'task') {
      test.evidence.task.TRKORR = 'DEVK900003';
      test.evidence.registration.TRKORR = 'DEVK900003';
    } else if (change === 'kind') {
      test.evidence.registration.PGMID = 'R3TR';
      test.evidence.registration.OBJECT = 'PROG';
    } else if (change === 'lock') test.evidence.registration.LOCKFLAG = '';
    else if (change === 'release') test.releaseResolver.mockResolvedValue(757);
    else {
      const query = test.evidence.query.getMockImplementation()!;
      test.evidence.query.mockImplementation(async sql => {
        const result = await query(sql);
        if (/FROM e071/.test(sql) && /pgmid = 'R3TR'/.test(sql)) {
          result.values = [{ ...test.evidence.registration, PGMID: 'R3TR', OBJECT: 'PROG', TRKORR: 'DEVK900099' }];
        }
        return result;
      });
    }
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: ['task', 'kind'].includes(change) ? 'STATE_DRIFT' : 'TRANSPORT_INVALID' });
    expect(test.client.lock).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it.each(['task', 'kind', 'lock', 'release'])('retains written source as OUTCOME_UNKNOWN after 751 %s readback drift', async change => {
    const test = compatibilityHarness(751);
    test.evidence.registration.PGMID = 'LIMU';
    test.evidence.registration.OBJECT = 'REPS';
    await test.workflow.preview(compatibilityInput);
    jest.mocked(test.client.setObjectSource).mockImplementationOnce(async (_url, source) => {
      test.setSource(source);
      if (change === 'task') {
        test.evidence.task.TRKORR = 'DEVK900003';
        test.evidence.registration.TRKORR = 'DEVK900003';
      } else if (change === 'kind') {
        test.evidence.registration.PGMID = 'R3TR';
        test.evidence.registration.OBJECT = 'PROG';
      } else if (change === 'release') test.releaseResolver.mockResolvedValue(undefined);
      else test.evidence.registration.LOCKFLAG = '';
    });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN', details: { plan: { status: 'OUTCOME_UNKNOWN' } } });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.getSource()).toBe(compatibilityInput.newSource);
    expect(test.workflow.status('plan-1').rollbackAttempted).not.toBe(true);
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it('freezes current-user CTS scope and independently proves task registration after source readback', async () => {
    const test = compatibilityHarness();
    const preview = await test.workflow.preview(compatibilityInput) as any;
    expect(preview.plan.transportValidation).toEqual({
      channel: 'CURRENT_USER_TASK', transportRequest: 'DEVK900001', task: 'DEVK900002'
    });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    const applied = await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }) as any;
    expect(applied.plan.status).toBe('APPLIED');
    expect(applied.plan.transportValidation.registrationReadback).toBe('CURRENT_USER_TASK_PROVEN');
    expect(applied.plan.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'SOURCE_VERIFIED', success: true }),
      expect.objectContaining({ stage: 'TRANSPORT_REGISTRATION_PROVEN', success: true })
    ]));
    expect(test.evidence.query).toHaveBeenCalledTimes(12);
  });

  it.each(['task', 'channel', 'released'])('rechecks frozen CTS scope before any source write for %s drift', async change => {
    const test = compatibilityHarness();
    await test.workflow.preview(compatibilityInput);
    if (change === 'task') {
      test.evidence.task.TRKORR = 'DEVK900003';
      test.evidence.registration.TRKORR = 'DEVK900003';
    } else if (change === 'channel') {
      jest.mocked(test.client.transportInfo).mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'DEVK900001' }] } as never);
      jest.mocked(test.client.transportDetails).mockResolvedValue({ 'tm:status': 'D' } as never);
    } else test.evidence.header.TRSTATUS = 'R';
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: change === 'released' ? 'TRANSPORT_INVALID' : 'STATE_DRIFT' });
    expect(test.client.lock).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('retains written source and blocks rollback/replay when CTS readback becomes indeterminate', async () => {
    const test = compatibilityHarness();
    await test.workflow.preview(compatibilityInput);
    jest.mocked(test.client.setObjectSource).mockImplementationOnce(async (_url, source) => {
      test.setSource(source);
      test.evidence.registration.LOCKFLAG = '';
    });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN', details: { plan: {
        status: 'OUTCOME_UNKNOWN', execution: { outcome: 'REQUIRES_INSPECTION' }
      } } });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.getSource()).toBe(compatibilityInput.newSource);
    expect(test.workflow.status('plan-1').rollbackAttempted).not.toBe(true);
    expect(test.workflow.status('plan-1').stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'SOURCE_VERIFIED', success: true }),
      expect.objectContaining({ stage: 'TRANSPORT_REGISTRATION_UNKNOWN', success: false })
    ]));
    expect(test.workflow.status('plan-1').stages).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'WRITE_OUTCOME_UNKNOWN' })
    ]));
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it('returns complete source for an allow-listed object without auditing', async () => {
    const test = harness();

    const inspected = await test.workflow.inspect('PROGRAM', 'ZTEST');

    expect(inspected).toMatchObject({
      status: 'success',
      object,
      source: 'REPORT ztest.',
      totalLines: 1
    });
    expect(String(inspected.sourceHash)).toHaveLength(64);
    expect(test.calls).toEqual(['getSource']);
    expect(test.auditEvents).toEqual([]);
  });

  it('returns byte-preserving source pages with a stable full-source hash', async () => {
    const source = 'REPORT ztest.\r\nFORM first.\nENDFORM.\rFORM last.\rENDFORM.\n';
    const test = harness({ initialSource: source });

    const first = await test.workflow.inspect('PROGRAM', 'ZTEST', { startLine: 1, maxLines: 3 });
    const second = await test.workflow.inspect('PROGRAM', 'ZTEST', { startLine: 4, maxLines: 3 });

    expect(first).toMatchObject({
      source: 'REPORT ztest.\r\nFORM first.\nENDFORM.\r',
      totalLines: 6,
      startLine: 1,
      returnedLines: 3,
      hasMore: true
    });
    expect(second).toMatchObject({
      source: 'FORM last.\rENDFORM.\n',
      totalLines: 6,
      startLine: 4,
      returnedLines: 3,
      hasMore: false
    });
    expect(`${first.source}${second.source}`).toBe(source);
    expect(second.sourceHash).toBe(first.sourceHash);
    expect(first.sourceHash).toBe(sourceHash(source));
    expect(test.client.getObjectSource).toHaveBeenCalledTimes(1);
  });

  it('refreshes stale cache on unpaged reads and makes the fresh source available to paging', async () => {
    const test = harness();
    sourceCache.set(object.sourceUrl, '* cached');

    await expect(test.workflow.inspect('PROGRAM', 'ZTEST')).resolves.toMatchObject({ source: test.getSource() });
    expect(sourceCache.get(object.sourceUrl)).toBe(test.getSource());
    await expect(test.workflow.inspect('PROGRAM', 'ZTEST', { maxLines: 1 })).resolves.toMatchObject({
      source: test.getSource(), sourceHash: sourceHash(test.getSource())
    });
    expect(test.client.getObjectSource).toHaveBeenCalledTimes(1);
  });

  it('returns a fresh summary with a UTF-8 byte count and no body', async () => {
    const source = '* 中文\r\n* 🐱';
    const test = harness({ initialSource: source });
    sourceCache.set(object.sourceUrl, '* stale');
    jest.mocked(test.client.getObjectSource).mockImplementationOnce(async () => {
      expect(cacheableReadRequest.getStore()).toBe(false);
      return source;
    });
    const result = await cacheableReadRequest.run(true, () => test.workflow.inspect('PROGRAM', 'ZTEST', {
      summary: true, ifSourceHash: sourceHash(source).toUpperCase()
    }));
    expect(result).toEqual({
      status: 'success', object, summary: true, sourceHash: sourceHash(source), unchanged: true, totalLines: 2, sizeBytes: 16
    });
  });

  it('reads a fresh class include page when changed and suppresses its source when unchanged', async () => {
    const oldSource = '* old\r\n* cached';
    const source = '* new\r\n* current';
    const test = harness({ initialSource: source });
    const include = { ...object, objectType: 'CLASS' as const, objectName: 'ZCL_TEST',
      classInclude: 'macros' as const, sourceUrl: '/sap/bc/adt/oo/classes/zcl_test/includes/macros' };
    test.resolver.resolve.mockResolvedValue(include);
    sourceCache.set(include.sourceUrl, oldSource);
    const result = await test.workflow.inspect('CLASS', 'ZCL_TEST', {
      classInclude: 'macros', startLine: 2, maxLines: 1, ifSourceHash: sourceHash(oldSource)
    });
    expect(result).toMatchObject({ object: include, source: '* current', sourceHash: sourceHash(source), unchanged: false,
      totalLines: 2, startLine: 2, returnedLines: 1, hasMore: false });
    expect(sourceCache.get(include.sourceUrl)).toBe(source);
    expect(test.resolver.resolve).toHaveBeenCalledWith('CLASS', 'ZCL_TEST', 'macros');
    const unchanged = await test.workflow.inspect('CLASS', 'ZCL_TEST', {
      classInclude: 'macros', maxLines: 1, ifSourceHash: sourceHash(source)
    });
    expect(unchanged).toEqual({ status: 'success', object: include, sourceHash: sourceHash(source), unchanged: true,
      totalLines: 2, sizeBytes: Buffer.byteLength(source) });
    expect(test.client.getObjectSource).toHaveBeenNthCalledWith(1, include.sourceUrl);
    expect(test.client.getObjectSource).toHaveBeenNthCalledWith(2, include.sourceUrl);
    jest.mocked(test.client.getObjectSource).mockRejectedValueOnce(new Error('SAP source read failed'));
    await expect(test.workflow.inspect('CLASS', 'ZCL_TEST', { classInclude: 'macros', ifSourceHash: sourceHash(source) }))
      .rejects.toThrow('SAP source read failed');
  });

  it.each([
    [{ summary: 'true' }, 'summary must be a boolean'],
    [{ summary: true, startLine: 1 }, 'summary=true cannot be combined'],
    [{ ifSourceHash: 'bad' }, 'ifSourceHash must be'],
    [{ ifSourceHash: 'a'.repeat(64) + '\n' }, 'ifSourceHash must be']
  ] as const)('validates source inspection options before resolving the object (%p)', async (page, message) => {
    const test = harness();
    await expect(test.workflow.inspect('PROGRAM', 'ZTEST', page as never)).rejects.toThrow(message);
    expect(test.resolver.resolve).not.toHaveBeenCalled();
    expect(test.client.getObjectSource).not.toHaveBeenCalled();
  });

  it('prevents an overlapping inspect from recaching old source after apply', async () => {
    const test = harness();
    const originalSource = test.getSource();
    await test.workflow.preview(compatibilityInput);
    let finishRead!: (source: string) => void;
    const read = new Promise<string>(resolve => { finishRead = resolve; });
    let markReading!: () => void;
    const reading = new Promise<void>(resolve => { markReading = resolve; });
    jest.mocked(test.client.getObjectSource).mockImplementationOnce(() => {
      markReading();
      return read;
    });

    const inspect = test.workflow.inspect('PROGRAM', 'ZTEST');
    await reading;
    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' });
    finishRead(originalSource);

    await expect(inspect).resolves.toMatchObject({ source: originalSource });
    expect(sourceCache.get(object.sourceUrl)).toBeUndefined();
    await expect(test.workflow.inspect('PROGRAM', 'ZTEST', { startLine: 1 })).resolves.toMatchObject({
      source: compatibilityInput.newSource
    });
  });

  it.each([
    [{ startLine: 0 }, 'startLine'],
    [{ startLine: 10_000_001 }, 'startLine'],
    [{ maxLines: 0 }, 'maxLines'],
    [{ maxLines: 1_001 }, 'maxLines']
  ] as const)('rejects invalid inspect page %p', async (page, field) => {
    const test = harness();
    await expect(test.workflow.inspect('PROGRAM', 'ZTEST', page)).rejects.toThrow(field);
  });

  it('rejects a page starting beyond the current source', async () => {
    const test = harness({ initialSource: 'REPORT ztest.\nWRITE / test.' });
    await expect(test.workflow.inspect('PROGRAM', 'ZTEST', { startLine: 3, maxLines: 1 }))
      .rejects.toThrow('exceeds the 2-line source');
  });

  it('previews without locking or writing, then applies the exact plan once', async () => {
    const test = harness({ successfulActivationTransforms: [source => {
      expect(sourceCache.get(object.sourceUrl)).toBeUndefined();
      // A read from the stateless domain could repopulate the cache before activation completes.
      sourceCache.set(object.sourceUrl, 'REPORT ztest.');
      return source;
    }] });
    sourceCache.set(object.sourceUrl, '* stale source before preview');
    const preview = await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });
    expect(preview).toMatchObject({
      status: 'preview', confirmationRequired: true, plan: { originalHash: sourceHash('REPORT ztest.') }
    });
    expect(preview).not.toHaveProperty('confirmationInstruction');
    expect(test.calls).not.toContain('lock');
    expect(test.calls).not.toContain('writeSource');

    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    expect(test.getSource()).toBe('REPORT ztest.\nWRITE / test.');
    expect(test.calls).toEqual([
      'transportInfo', 'transportDetails', 'getSource', 'syntaxCheck',
      'transportInfo', 'transportDetails', 'getSource', 'lock', 'getSource', 'writeSource',
      'syntaxCheck', 'unlock', 'activate', 'getSource'
    ]);
    expect(test.workflow.status('plan-1').status).toBe('APPLIED');
    expect(sourceCache.get(object.sourceUrl)).toBeUndefined();
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toThrow('already applied');
  });

  it('previews a local 4044-line file through focused, pages its diff, and auto-applies the frozen source', async () => {
    const test = harness({ now: Date.now });
    const directory = await fs.mkdtemp(path.join(process.cwd(), '.change-file-test-'));
    try {
      const file = path.join(directory, 'source.abap');
      const source = Array.from({ length: 4044 }, (_, index) => `* 中文 ${index}`).join('\n');
      await fs.writeFile(file, source);
      const elicitInput = jest.fn();
      const handlers = new SafeAbapHandlers(test.workflow, {
        allowTextConfirmation: false,
        supportsFormElicitation: () => true,
        autoApprove: () => policy().codeChangeConfirmationMode === 'auto',
        elicitInput
      });
      const focused = new FocusedTaskHandlers((tool, args) => handlers.handle(tool, args), () => ({}));
      const response = await focused.handle('sap', { action: 'edit', params: {
        objectType: 'PROGRAM', objectName: 'ZTEST', newSourcePath: file,
        transportRequest: 'DEVK900001'
      } });
      expect(response.structuredContent).toMatchObject({ result: {
        delegatedTool: 'previewAbapChange',
        nextStep: expect.stringContaining('without a confirmation dialog'),
        result: {
          codeChangeConfirmationMode: 'auto',
          diffPage: { hasMore: true, totalHunks: 1 },
          plan: { changePlanId: 'plan-1', sourceInput: { kind: 'local-file', byteCount: Buffer.byteLength(source), sourceHash: sourceHash(source) } }
        }
      } });
      expect(JSON.stringify(response)).not.toContain('* 中文 4043');
      expect(JSON.stringify(response)).not.toContain(directory.replace(/\\/g, '\\\\'));
      expect(test.client.setObjectSource).not.toHaveBeenCalled();
      await fs.writeFile(file, '* local file subsequently changed');
      const fullDiff = test.plans.get('plan-1').diff;
      const firstPage = await handlers.handle('getAbapChangeStatus', { changePlanId: 'plan-1', diffMaxLines: 1 });
      expect(firstPage).toMatchObject({ diffPage: { diff: fullDiff.slice(0, fullDiff.indexOf('\n') + 1), nextStartLine: 2 } });
      await expect(handlers.handle('applyAbapChange', { changePlanId: 'plan-1' })).resolves.toMatchObject({
        codeChangeConfirmationMode: 'auto', plan: { status: 'APPLIED' }
      });
      expect(elicitInput).not.toHaveBeenCalled();
      expect(test.auditEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ confirmationMode: 'auto-config', confirmationSource: 'dev-default' })
      ]));
      expect(test.getSource()).toBe(source);
      expect(test.workflow.status('plan-1').execution).toMatchObject({ started: true, outcome: 'APPLIED', sourceWriteAttempted: true });
      await expect(handlers.handle('applyAbapChange', { changePlanId: 'plan-1' })).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
      expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
      await expect(test.workflow.diffPage('plan-1')).rejects.toThrow('purged');
    } finally {
      if (path.dirname(directory) !== process.cwd() || !path.basename(directory).startsWith('.change-file-test-')) throw new Error('Unexpected cleanup path');
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('reads and hashes the classInclude resource used by an exact replacement', async () => {
    const test = harness({ initialSource: '* definitions old' });
    const include = { ...object, objectType: 'CLASS' as const, objectName: 'ZCL_TEST', classInclude: 'definitions' as const, sourceUrl: '/sap/bc/adt/oo/classes/zcl_test/includes/definitions' };
    const resolver = { resolve: jest.fn().mockResolvedValue(include) };
    const workflow = new AbapChangeWorkflow(test.client, resolver as never, policy(), test.plans, { append: jest.fn() });
    const inspected = await workflow.inspect('CLASS', 'ZCL_TEST', { classInclude: 'definitions' });
    expect(resolver.resolve).toHaveBeenCalledWith('CLASS', 'ZCL_TEST', 'definitions');
    expect(test.client.getObjectSource).toHaveBeenCalledWith(include.sourceUrl);
    expect(inspected.sourceHash).toBe(sourceHash('* definitions old'));
    await workflow.preview({
      objectType: 'CLASS', objectName: 'ZCL_TEST', classInclude: 'definitions', transportRequest: 'DEVK900001',
      replacement: { baselineHash: inspected.sourceHash as string, oldText: 'old', newText: 'new' }
    });
    expect(test.plans.get('plan-1').targetSource).toBe('* definitions new');
    expect(test.plans.get('plan-1').object.sourceUrl).toBe(include.sourceUrl);
  });

  it('freezes an exact replacement and rejects drift before a write', async () => {
    const test = harness();
    await test.workflow.preview({
      objectType: 'PROGRAM', objectName: 'ZTEST', transportRequest: 'DEVK900001',
      replacement: { baselineHash: sourceHash('REPORT ztest.'), oldText: 'ztest', newText: 'ztest_new' }
    });
    expect(test.plans.get('plan-1').targetSource).toBe('REPORT ztest_new.');
    expect(test.workflow.status('plan-1').execution).toMatchObject({ started: false, sourceWriteAttempted: false, outcome: 'NOT_STARTED' });
    test.setSource('* SAP changed');
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'SOURCE_DRIFT' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('rejects stale, missing and ambiguous fragments before syntax checking or a plan', async () => {
    for (const replacement of [
      { baselineHash: 'a'.repeat(64), oldText: 'REPORT', newText: 'X' },
      { baselineHash: sourceHash('REPORT ztest.'), oldText: 'missing', newText: 'X' }
    ]) {
      const test = harness();
      await expect(test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', transportRequest: 'DEVK900001', replacement })).rejects.toBeInstanceOf(SafeAbapError);
      expect(test.client.syntaxCheck).not.toHaveBeenCalled();
      expect(() => test.plans.get('plan-1')).toThrow('not found');
    }
  });

  it('reports an in-flight write, retains unknown outcomes and blocks concurrent or repeated apply', async () => {
    const test = harness();
    await test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' });
    sourceCache.set(object.sourceUrl, test.getSource());
    let rejectWrite: (reason: Error) => void = () => undefined;
    let enteredWrite: () => void = () => undefined;
    const entered = new Promise<void>(resolve => { enteredWrite = resolve; });
    jest.mocked(test.client.setObjectSource).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
      enteredWrite();
    }));
    const apply = test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' });
    const rejected = expect(apply).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', details: { plan: { status: 'OUTCOME_UNKNOWN' } } });
    await entered;
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'APPLYING', executionPhase: 'WRITE_REQUEST_SENT', execution: { started: true, sourceWriteAttempted: true, outcome: 'IN_PROGRESS' }
    });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' })).rejects.toThrow('already applying');
    rejectWrite(new Error('response lost'));
    await rejected;
    expect(sourceCache.get(object.sourceUrl)).toBeUndefined();
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'OUTCOME_UNKNOWN', execution: { outcome: 'REQUIRES_INSPECTION', sourceWriteAttempted: true }
    });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.client.activate).not.toHaveBeenCalled();
    expect(test.client.unLock).toHaveBeenCalledTimes(1);
    expect(test.plans.get('plan-1').originalSource).toBe('REPORT ztest.');
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' })).rejects.toThrow('already outcome_unknown');
  });

  it.each([
    ['* new', 'TARGET_MATCH'],
    ['REPORT ztest.', 'ORIGINAL_MATCH'],
    ['* third-party change', 'OTHER_SOURCE'],
    [undefined, 'READBACK_FAILED']
  ] as const)('records one same-session working area readback as %p (%s)', async (observed, sourceMatch) => {
    const test = harness();
    const readClient = { ...test.client, getObjectSource: jest.fn(async () => test.getSource()) };
    const workflow = new AbapChangeWorkflow(test.client, test.resolver as never, policy(), test.plans,
      { append: async event => { test.auditEvents.push(event); } }, readClient);
    await workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' });
    jest.mocked(test.client.setObjectSource).mockRejectedValueOnce(new Error('PUT response lost'));
    jest.mocked(test.client.getObjectSource).mockImplementation(async (_url, options) => {
      if (options?.version !== 'workingArea') return test.getSource();
      expect(test.client.unLock).not.toHaveBeenCalled();
      if (observed === undefined) throw new Error('private backend details');
      return observed;
    });
    const evidence = {
      requestDispatched: 'unknown', writeAcknowledged: false, readbackAttempted: true, readbackVersion: 'workingArea',
      sourceMatch, activationVerified: false, transportVerified: false,
      ...(observed !== undefined ? { observedSourceHash: sourceHash(observed) } : {})
    };
    await expect(workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', details: { plan: { status: 'OUTCOME_UNKNOWN', writeEvidence: evidence } } });
    const status = await new SafeAbapHandlers(workflow).handle('getAbapChangeStatus', { changePlanId: 'plan-1' });
    expect(status).toMatchObject({ plan: { status: 'OUTCOME_UNKNOWN', unlockSucceeded: true, writeEvidence: evidence } });
    expect(JSON.stringify(status)).not.toContain('private backend details');
    expect(test.auditEvents).toContainEqual(expect.objectContaining({ eventType: 'WRITE_WORKING_AREA_READBACK',
      unknownOutcome: true, resultSummary: expect.stringContaining(sourceMatch) }));
    expect(readClient.getObjectSource.mock.calls).toHaveLength(2);
    expect(test.client.getObjectSource).toHaveBeenCalledTimes(2);
    expect(test.client.getObjectSource).toHaveBeenNthCalledWith(2, object.sourceUrl, {
      version: 'workingArea', signal: expect.any(AbortSignal), existingStatefulSession: true
    });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.client.syntaxCheck).toHaveBeenCalledTimes(1);
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('aborts a stalled working area read at the deadline and releases the lock', async () => {
    const test = harness();
    await test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' });
    vi.useFakeTimers();
    try {
      let readbackSignal: AbortSignal | undefined;
      jest.mocked(test.client.setObjectSource).mockRejectedValueOnce(new Error('PUT response lost'));
      jest.mocked(test.client.getObjectSource).mockImplementation(async (_url, options) => {
        if (options?.version !== 'workingArea') return test.getSource();
        readbackSignal = options.signal;
        return new Promise<string>(() => undefined);
      });
      const apply = test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' });
      const outcome = expect(apply).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', details: {
        plan: { status: 'OUTCOME_UNKNOWN', unlockSucceeded: true, writeEvidence: { sourceMatch: 'READBACK_TIMEOUT' } }
      } });
      await vi.advanceTimersByTimeAsync(5_000);
      await outcome;
      expect(readbackSignal?.aborted).toBe(true);
      expect(test.client.unLock).toHaveBeenCalledTimes(1);
      expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the unknown outcome and skips the readback when the source PUT was cancelled', async () => {
    const test = harness();
    await test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' });
    jest.mocked(test.client.setObjectSource).mockRejectedValueOnce(new HttpClientException(
      'request cancelled', REQUEST_CANCELLED_CODE, undefined, undefined, { url: object.sourceUrl }
    ));
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', details: { plan: { status: 'OUTCOME_UNKNOWN',
        writeEvidence: { requestDispatched: 'unknown', readbackAttempted: false, sourceMatch: 'READBACK_CANCELLED' }
      } } });
    expect(jest.mocked(test.client.getObjectSource).mock.calls.every(([, options]) => options?.version !== 'workingArea')).toBe(true);
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.client.unLock).toHaveBeenCalledTimes(1);
  });

  it('sends the working area GET and signal only through an existing stateful ADT session', async () => {
    const request = jest.fn(async (_options: HttpClientOptions): Promise<HttpClientResponse> => ({
      status: 200, statusText: 'OK', body: '* source',
      headers: { 'x-csrf-token': 'fixture', 'set-cookie': ['fixture-session=1'] }
    }));
    const http = new AdtHTTP({ request }, 'developer', 'fixture', '100', 'EN');
    const controller = new AbortController();
    const options = { version: 'workingArea' as const, signal: controller.signal, existingStatefulSession: true };
    http.stateful = session_types.stateful;
    try {
      await expect(getObjectSource(http, object.sourceUrl, options)).rejects.toThrow('stateful SAP session is unavailable');
      expect(request).not.toHaveBeenCalled();
      await http.login();
      request.mockClear();

      await expect(getObjectSource(http, object.sourceUrl, options)).resolves.toBe('* source');
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'GET', url: object.sourceUrl, qs: { version: 'workingArea' }, signal: controller.signal,
        headers: expect.objectContaining({ Cookie: 'fixture-session=1', 'X-sap-adt-sessiontype': session_types.stateful })
      }));
      request.mockResolvedValueOnce({ status: 401, statusText: 'Unauthorized', body: '', headers: {} });
      await expect(getObjectSource(http, object.sourceUrl, options)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(2);
      controller.abort();
      await expect(getObjectSource(http, object.sourceUrl, options)).rejects.toMatchObject({ name: 'AbortError' });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      http.close();
    }
  });

  it.each([
    ['transportInfo', 'CTS_PREFLIGHT', '/sap/bc/adt/cts/transportchecks'],
    ['transportDetails', 'CTS_DETAILS', '/sap/bc/adt/cts/transportrequests']
  ] as const)('classifies %s failures and stops before source writes', async (method, stage, endpoint) => {
    const test = harness();
    jest.mocked(test.client[method]).mockRejectedValue(new Error('No URI-Mapping defined for URI secret-backend'));
    await expect(test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage, details: { diagnostic: { stage, endpoint, category: 'URI_MAPPING_MISSING', compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW' } } });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('revalidates CTS during apply and preserves policy denials', async () => {
    const test = harness();
    await test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' });
    jest.mocked(test.client.transportInfo).mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_PREFLIGHT' });
    expect(test.client.lock).not.toHaveBeenCalled();
    const denied = harness();
    jest.mocked(denied.client.transportInfo).mockRejectedValue(new SafeAbapError('POLICY_DENIED', 'policy', 'denied'));
    await expect(denied.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED', stage: 'policy' });
  });

  it.each([undefined, null, {}, { DEVCLASS: 'ZPKG', TRANSPORTS: [] }])('fails closed for missing transport availability %p', async info => {
    const test = harness();
    jest.mocked(test.client.transportInfo).mockResolvedValue(info as never);
    await expect(test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' })).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.transportDetails).not.toHaveBeenCalled();
  });

  it('fails closed when details cannot prove a modifiable request', async () => {
    const test = harness();
    jest.mocked(test.client.transportDetails).mockResolvedValue({} as never);
    await expect(test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* new', transportRequest: 'DEVK900001' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_DETAILS' });
  });

  it('previews a class include change against the include source URL', async () => {
    // source.class-include 受控链：classInclude 提示必须透传给 resolver，
    // 冻结进 plan 的 sourceUrl 是 include 源资源，锁/激活仍指向父类
    const classIncludeObject: ResolvedAbapObject = {
      ...object,
      objectType: 'CLASS',
      objectName: 'ZCL_TEST',
      adtType: 'CLAS/OC',
      objectUrl: '/sap/bc/adt/oo/classes/zcl_test',
      sourceUrl: '/sap/bc/adt/oo/classes/zcl_test/source/definitions',
      lockUrl: '/sap/bc/adt/oo/classes/zcl_test',
      activationUrl: '/sap/bc/adt/oo/classes/zcl_test',
      classInclude: 'definitions'
    };
    const test = harness({ initialSource: '' });
    (test.workflow as any).resolver.resolve.mockResolvedValue(classIncludeObject);

    const preview = await test.workflow.preview({
      objectType: 'CLASS',
      objectName: 'ZCL_TEST',
      newSource: '* MCP SMOKE MARKER',
      transportRequest: 'DEVK900001',
      classInclude: 'definitions'
    });

    expect((test.workflow as any).resolver.resolve).toHaveBeenCalledWith('CLASS', 'ZCL_TEST', 'definitions');
    expect(preview).toMatchObject({ status: 'preview', confirmationRequired: true });
    const plan = test.workflow.status('plan-1');
    expect(plan.object.sourceUrl).toBe('/sap/bc/adt/oo/classes/zcl_test/source/definitions');
    expect(plan.object.classInclude).toBe('definitions');
    expect(plan.object.lockUrl).toBe('/sap/bc/adt/oo/classes/zcl_test');

    // apply 全链路复用：写入/校验/激活都按冻结的 include sourceUrl 执行
    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    expect(test.workflow.status('plan-1').status).toBe('APPLIED');
    expect(test.client.getObjectSource).toHaveBeenLastCalledWith('/sap/bc/adt/oo/classes/zcl_test/source/definitions');
  });

  it.each([751, 816, undefined])('uses the expected CLAS activation mode for source and rollback on BASIS %s', async release => {
    const test = harness({ activationResults: [false, true], releaseResolver: async () => release });
    const classObject: ResolvedAbapObject = {
      ...object, objectType: 'CLASS', objectName: 'ZCL_TEST', adtType: 'CLAS/OC',
      activationName: 'ZCL_TEST', activationUrl: '/sap/bc/adt/oo/classes/zcl_test'
    };
    (test.workflow as any).resolver.resolve.mockResolvedValue(classObject);
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'ACTIVATION_FAILED', details: { plan: { status: 'ROLLED_BACK', rollbackSucceeded: true } } });
    expect(test.client.activate).toHaveBeenCalledTimes(2);
    for (const call of jest.mocked(test.client.activate).mock.calls) {
      expect(call).toEqual(['ZCL_TEST', classObject.activationUrl, undefined, release !== 751]);
    }
    expect(test.getSource()).toBe('REPORT ztest.');
  });

  function classScopeHarness(release: number | undefined, records: unknown, readerError?: Error) {
    const test = harness({ releaseResolver: async () => release });
    const classObject: ResolvedAbapObject = {
      ...object, objectType: 'CLASS', objectName: 'ZCL_TEST', adtType: 'CLAS/OC',
      activationName: 'ZCL_TEST', activationUrl: '/sap/bc/adt/oo/classes/zcl_test'
    };
    (test.workflow as any).resolver.resolve.mockResolvedValue(classObject);
    const inactiveObjects = jest.fn(readerError ? async () => { throw readerError; } : async () => records);
    (test.client as SafeAdtClient & { inactiveObjects?: unknown }).inactiveObjects = inactiveObjects;
    return { test, classObject, inactiveObjects };
  }

  function classScopeRecords() {
    const rootUri = '/sap/bc/adt/oo/classes/zcl_test';
    return [
      { object: { 'adtcore:uri': rootUri, 'adtcore:type': 'CLAS/OC', 'adtcore:name': 'ZCL_TEST',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg', user: 'DEVEL', deleted: false } },
      { object: { 'adtcore:uri': `${rootUri}/source/main#type=CLAS%2FOM;name=HELLO`, 'adtcore:type': 'CLAS/OM/public',
        'adtcore:name': 'ZCL_TEST                      HELLO', 'adtcore:parentUri': rootUri, user: 'DEVEL', deleted: false } },
      { object: { 'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_other', 'adtcore:type': 'CLAS/OC',
        'adtcore:name': 'ZCL_OTHER', 'adtcore:parentUri': '/sap/bc/adt/packages/zpkg', user: 'DEVEL', deleted: false } }
    ];
  }

  it('records residual 751 class inactive evidence without treating successful activation as failed', async () => {
    const { test, inactiveObjects } = classScopeHarness(751, classScopeRecords());
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
    expect(test.workflow.status('plan-1').stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'CLASS_INACTIVE_SCOPE', success: false,
        message: expect.stringContaining('2 inactive reference(s)') })
    ]));
    expect(inactiveObjects).toHaveBeenCalledTimes(1);
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.getSource()).toBe('* changed class source');
  });

  it.each([751, 816, undefined])('checks class inactive scope only on BASIS 751 (%s)', async release => {
    const { test, inactiveObjects } = classScopeHarness(release, []);
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .resolves.toMatchObject({ plan: { status: 'APPLIED' } });
    expect(inactiveObjects).toHaveBeenCalledTimes(release === 751 ? 1 : 0);
    if (release === 751) {
      expect(test.workflow.status('plan-1').stages).toContainEqual(expect.objectContaining({
        stage: 'CLASS_INACTIVE_SCOPE', success: true
      }));
    }
  });

  it('reports unavailable inactive scope diagnostics without changing write outcome', async () => {
    const { test, inactiveObjects } = classScopeHarness(751, [], new Error('feed unavailable'));
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .resolves.toMatchObject({ plan: { status: 'APPLIED' } });
    expect(test.workflow.status('plan-1').stages).toContainEqual(expect.objectContaining({
      stage: 'CLASS_INACTIVE_SCOPE', success: false,
      message: expect.stringContaining('could not be verified')
    }));
    expect(inactiveObjects).toHaveBeenCalledTimes(1);
  });

  it('keeps a rollback failure primary and records residual class diagnostics after compensation', async () => {
    const failed = harness({ activationResults: [false, false], releaseResolver: async () => 751 });
    const classObject = {
      ...object, objectType: 'CLASS' as const, objectName: 'ZCL_TEST', adtType: 'CLAS/OC',
      activationName: 'ZCL_TEST', activationUrl: '/sap/bc/adt/oo/classes/zcl_test'
    };
    (failed.workflow as any).resolver.resolve.mockResolvedValue(classObject);
    const rollbackScope = jest.fn(async () => classScopeRecords().slice(0, 2));
    (failed.client as SafeAdtClient & { inactiveObjects?: unknown }).inactiveObjects = rollbackScope;
    await failed.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(failed.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'ACTIVATION_FAILED', details: { plan: { status: 'ROLLBACK_FAILED' } } });
    const stages = failed.workflow.status('plan-1').stages;
    expect(stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'CLASS_INACTIVE_SCOPE', success: false }),
      expect.objectContaining({ stage: 'ROLLBACK_CLASS_INACTIVE_SCOPE', success: false,
        message: expect.stringContaining('2 inactive reference(s)') }),
      expect.objectContaining({ stage: 'ROLLBACK_FAILED', success: false })
    ]));
    expect(failed.client.activate).toHaveBeenCalledTimes(2);
    expect(rollbackScope).toHaveBeenCalledTimes(2);
  });

  it('ignores same-package and name-prefix siblings in the class inactive scope', async () => {
    const records = classScopeRecords().slice(2);
    records.push({ object: { ...records[0].object,
      'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_test_other', 'adtcore:name': 'ZCL_TEST_OTHER' } });
    const { test } = classScopeHarness(751, records);
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    expect(test.workflow.status('plan-1').stages).toContainEqual(expect.objectContaining({
      stage: 'CLASS_INACTIVE_SCOPE', success: true
    }));
  });

  it('records a residual method after successful rollback without dispatching additional compensation', async () => {
    const test = harness({ activationResults: [false, true], releaseResolver: async () => 751 });
    (test.workflow as any).resolver.resolve.mockResolvedValue({
      ...object, objectType: 'CLASS', objectName: 'ZCL_TEST', adtType: 'CLAS/OC',
      activationName: 'ZCL_TEST', activationUrl: '/sap/bc/adt/oo/classes/zcl_test'
    });
    const inactiveObjects = jest.fn(async () => classScopeRecords().slice(1, 2));
    (test.client as SafeAdtClient & { inactiveObjects?: unknown }).inactiveObjects = inactiveObjects;
    await test.workflow.preview({ objectType: 'CLASS', objectName: 'ZCL_TEST',
      newSource: '* changed class source', transportRequest: 'DEVK900001' });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'ACTIVATION_FAILED', details: { plan: { status: 'ROLLED_BACK', rollbackSucceeded: true } } });
    expect(test.workflow.status('plan-1').stages).toContainEqual(expect.objectContaining({
      stage: 'ROLLBACK_CLASS_INACTIVE_SCOPE', success: false, message: expect.stringContaining('1 inactive reference(s)')
    }));
    expect(inactiveObjects).toHaveBeenCalledTimes(2);
    expect(test.client.activate).toHaveBeenCalledTimes(2);
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(2);
    expect(test.getSource()).toBe('REPORT ztest.');
  });

  it('does not reject a WARNING severity label during syntax validation', async () => {
    const test = harness({ syntaxMessages: [{
      severity: 'WARNING',
      line: 1,
      offset: 0,
      uri: object.sourceUrl,
      text: 'warning only'
    }] });

    await expect(test.workflow.preview({
      objectType: 'PROGRAM', objectName: 'ZTEST', newSource: 'REPORT ztest.\nWRITE / test.', transportRequest: 'DEVK900001'
    })).resolves.toMatchObject({ status: 'preview' });
  });

  it('activates function modules with the Eclipse ADT name-and-URI request', async () => {
    const targetSource = 'FUNCTION z_mcp_test\n  IMPORTING\n    VALUE(iv_input) TYPE string.\n\n  DATA(result) = iv_input.\nENDFUNCTION.';
    const test = harness({
      successfulActivationTransforms: [source => formatFunctionModuleLikeSap(source)]
    });
    const functionModule = {
      ...object,
      objectType: 'FUNCTION_MODULE' as const,
      objectName: 'Z_MCP_TEST',
      adtType: 'FUGR/FF',
      objectUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      sourceUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test/source/main',
      lockUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      activationName: 'Z_MCP_TEST',
      activationUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      activationParentUrl: '/sap/bc/adt/functions/groups/zmcp_tools'
    };
    jest.mocked(test.client.searchObject).mockResolvedValue([]);
    (test.workflow as any).resolver.resolve.mockResolvedValue(functionModule);
    await test.workflow.preview({
      objectType: 'FUNCTION_MODULE', objectName: 'Z_MCP_TEST', newSource: targetSource, transportRequest: 'DEVK900001'
    });
    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    expect(test.client.activate).toHaveBeenCalledWith(
      'Z_MCP_TEST',
      '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      undefined,
      true
    );
    expect(test.client.syntaxCheck).toHaveBeenCalledTimes(1);
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'APPLIED',
      sourceMatchType: 'FUNCTION_MODULE_FORMAT_NORMALIZED'
    });
  });

  it('uses the same Eclipse request when restoring a function module', async () => {
    const originalSource = 'FUNCTION z_mcp_test\n  IMPORTING\n    VALUE(iv_input) TYPE string.\n\n  DATA(result) = iv_input.\nENDFUNCTION.';
    const test = harness({
      activationResults: [false, true],
      initialSource: originalSource,
      successfulActivationTransforms: [source => formatFunctionModuleLikeSap(source)]
    });
    const functionModule = {
      ...object,
      objectType: 'FUNCTION_MODULE' as const,
      objectName: 'Z_MCP_TEST',
      adtType: 'FUGR/FF',
      objectUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      sourceUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test/source/main',
      lockUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      activationName: 'Z_MCP_TEST',
      activationUrl: '/sap/bc/adt/functions/groups/zmcp_tools/fmodules/z_mcp_test',
      activationParentUrl: '/sap/bc/adt/functions/groups/zmcp_tools'
    };
    (test.workflow as any).resolver.resolve.mockResolvedValue(functionModule);
    await test.workflow.preview({
      objectType: 'FUNCTION_MODULE', objectName: 'Z_MCP_TEST',
      newSource: 'FUNCTION z_mcp_test.\nENDFUNCTION.', transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({
      changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({ code: 'ACTIVATION_FAILED', details: { plan: { status: 'ROLLED_BACK' } } });
    expect(test.client.activate).toHaveBeenNthCalledWith(
      1, 'Z_MCP_TEST', functionModule.objectUrl, undefined, true
    );
    expect(test.client.activate).toHaveBeenNthCalledWith(
      2, 'Z_MCP_TEST', functionModule.objectUrl, undefined, true
    );
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      rollbackSourceMatchType: 'FUNCTION_MODULE_FORMAT_NORMALIZED'
    });
  });

  it('applies a function-group include without a main-program context', async () => {
    const originalSource = '* original function-group include';
    const targetSource = '* changed function-group include';
    const test = harness({ initialSource: originalSource });
    const functionGroupInclude: ResolvedAbapObject = {
      ...object,
      objectType: 'INCLUDE',
      objectName: 'LZFG_SAP2EAMTOP',
      adtType: 'FUGR/I',
      objectUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop',
      sourceUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop/source/main',
      lockUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop',
      activationName: 'LZFG_SAP2EAMTOP',
      activationUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop'
    };
    (test.workflow as any).resolver.resolve.mockResolvedValue(functionGroupInclude);

    await test.workflow.preview({
      objectType: 'INCLUDE', objectName: functionGroupInclude.objectName,
      newSource: targetSource, transportRequest: 'DEVK900001'
    });
    await test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' });

    expect(test.client.transportInfo).toHaveBeenCalledWith(functionGroupInclude.sourceUrl, 'ZPKG', 'I');
    expect(test.client.syntaxCheck).toHaveBeenNthCalledWith(
      1, functionGroupInclude.sourceUrl, functionGroupInclude.objectUrl, targetSource, undefined, 'active'
    );
    expect(test.client.syntaxCheck).toHaveBeenNthCalledWith(
      2, functionGroupInclude.sourceUrl, functionGroupInclude.objectUrl, targetSource, undefined, 'active'
    );
    expect(test.client.lock).toHaveBeenCalledWith(functionGroupInclude.objectUrl, 'MODIFY');
    expect(test.client.setObjectSource).toHaveBeenCalledWith(
      functionGroupInclude.sourceUrl, targetSource, 'secret-lock', 'DEVK900001'
    );
    expect(test.client.unLock).toHaveBeenCalledWith(functionGroupInclude.objectUrl, 'secret-lock');
    expect(test.client.activate).toHaveBeenCalledWith(
      functionGroupInclude.objectName, functionGroupInclude.objectUrl, undefined, true
    );
    expect(test.workflow.status('plan-1')).toMatchObject({ status: 'APPLIED', sourceMatchType: 'EXACT' });
  });

  it('restores a function-group include with the same context-free activation request', async () => {
    const originalSource = '* original function-group include';
    const targetSource = '* changed function-group include';
    const test = harness({ initialSource: originalSource, activationResults: [false, true] });
    const functionGroupInclude: ResolvedAbapObject = {
      ...object,
      objectType: 'INCLUDE',
      objectName: 'LZFG_SAP2EAMTOP',
      adtType: 'FUGR/I',
      objectUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop',
      sourceUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop/source/main',
      lockUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop',
      activationName: 'LZFG_SAP2EAMTOP',
      activationUrl: '/sap/bc/adt/functions/groups/zfg_sap2eam/includes/lzfg_sap2eamtop'
    };
    (test.workflow as any).resolver.resolve.mockResolvedValue(functionGroupInclude);

    await test.workflow.preview({
      objectType: 'INCLUDE', objectName: functionGroupInclude.objectName,
      newSource: targetSource, transportRequest: 'DEVK900001'
    });
    await expect(test.workflow.apply({
      changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({ code: 'ACTIVATION_FAILED', details: { plan: { status: 'ROLLED_BACK' } } });

    expect(test.client.setObjectSource).toHaveBeenNthCalledWith(
      1, functionGroupInclude.sourceUrl, targetSource, 'secret-lock', 'DEVK900001'
    );
    expect(test.client.setObjectSource).toHaveBeenNthCalledWith(
      2, functionGroupInclude.sourceUrl, originalSource, 'secret-lock', 'DEVK900001'
    );
    expect(test.client.activate).toHaveBeenNthCalledWith(
      1, functionGroupInclude.objectName, functionGroupInclude.objectUrl, undefined, true
    );
    expect(test.client.activate).toHaveBeenNthCalledWith(
      2, functionGroupInclude.objectName, functionGroupInclude.objectUrl, undefined, true
    );
    expect(test.workflow.status('plan-1')).toMatchObject({ status: 'ROLLED_BACK', rollbackSourceMatchType: 'EXACT' });
  });

  it('accepts SAP line-ending normalization without rolling back', async () => {
    const test = harness({ successfulActivationTransforms: [source => source.replace(/\n+$/, '')] });
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\r\nWRITE / test.\r\n',
      transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({
      changePlanId: 'plan-1',
      confirmedByUser: true,
      confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success' });

    expect(test.calls).not.toContain('restoreSource');
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'APPLIED',
      sourceMatchType: 'LINE_ENDING_NORMALIZED'
    });
    expect(String(test.workflow.status('plan-1').verifiedSourceHash)).toHaveLength(64);
    expect(test.auditEvents).toContainEqual(expect.objectContaining({
      eventType: 'SOURCE_VERIFIED',
      sourceMatchType: 'LINE_ENDING_NORMALIZED',
      verifiedSourceHash: expect.any(String)
    }));
  });

  it('rolls back real content differences and exposes safe hash diagnostics', async () => {
    const targetSource = 'REPORT ztest.\nWRITE / test.';
    const test = harness({ successfulActivationTransforms: [
      source => {
        sourceCache.set(object.sourceUrl, targetSource);
        return `${source}\nWRITE / unexpected.`;
      },
      source => {
        sourceCache.set(object.sourceUrl, targetSource);
        return source;
      }
    ] });
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: targetSource,
      transportRequest: 'DEVK900001'
    });

    let applyError: unknown;
    try {
      await test.workflow.apply({
        changePlanId: 'plan-1',
        confirmedByUser: true,
        confirmationMode: 'elicitation'
      });
    } catch (error) {
      applyError = error;
    }

    expect(applyError).toMatchObject({
      code: 'VERIFY_FAILED',
      details: {
        targetHash: expect.any(String),
        verifiedSourceHash: expect.any(String),
        sourceMatchType: 'DIFFERENT',
        plan: expect.objectContaining({ status: 'ROLLED_BACK' })
      }
    });

    expect(test.getSource()).toBe('REPORT ztest.');
    expect(sourceCache.get(object.sourceUrl)).toBeUndefined();
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      sourceMatchType: 'DIFFERENT',
      verifiedSourceHash: expect.any(String),
      rollbackSourceMatchType: 'EXACT',
      rollbackVerifiedSourceHash: expect.any(String)
    });
  });

  it('blocks source drift before acquiring a lock', async () => {
    const test = harness();
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });
    sourceCache.set(object.sourceUrl, test.getSource());
    test.setSource('REPORT ztest.\nWRITE / other.');

    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'SOURCE_DRIFT' });
    expect(test.calls).not.toContain('lock');
    expect(test.workflow.status('plan-1').status).toBe('FAILED');
  });

  it('blocks a change made during lock acquisition and releases the acquired lock', async () => {
    const test = harness();
    await test.workflow.preview({ objectType: 'PROGRAM', objectName: 'ZTEST', newSource: '* planned', transportRequest: 'DEVK900001' });
    jest.mocked(test.client.lock).mockImplementationOnce(async () => {
      sourceCache.set(object.sourceUrl, test.getSource());
      test.setSource('* changed while lock was being acquired');
      return { LOCK_HANDLE: 'secret-lock' } as never;
    });
    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'auto-config' }))
      .rejects.toMatchObject({ code: 'SOURCE_DRIFT', stage: 'source-drift' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    expect(test.client.unLock).toHaveBeenCalledWith(object.lockUrl, 'secret-lock');
    expect(test.workflow.status('plan-1')).toMatchObject({ status: 'FAILED', unlockSucceeded: true });
  });

  it('rejects released or unavailable transports during preview', async () => {
    const released = harness();
    jest.mocked(released.client.transportDetails).mockResolvedValue({ 'tm:status': 'released' } as never);
    await expect(released.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    })).rejects.toThrow('already released');

    const unavailable = harness();
    jest.mocked(unavailable.client.transportInfo).mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [] } as never);
    await expect(unavailable.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    })).rejects.toThrow('is not available');
  });

  it('restores original source and unlocks when activation fails', async () => {
    const test = harness({ activationResults: [false, true] });
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'ACTIVATION_FAILED' });
    expect(test.getSource()).toBe('REPORT ztest.');
    expect(test.calls).toContain('restoreSource');
    expect(test.calls.filter(call => call === 'activate')).toHaveLength(2);
    expect(test.calls.filter(call => call === 'lock')).toHaveLength(2);
    expect(test.calls.filter(call => call === 'unlock')).toHaveLength(2);
    expect(test.calls.slice(-6)).toEqual([
      'activate', 'lock', 'restoreSource', 'unlock', 'activate', 'getSource'
    ]);
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      rollbackAttempted: true,
      rollbackSucceeded: true,
      unlockSucceeded: true
    });
  });

  it('accepts line-ending normalization when verifying restored source', async () => {
    const test = harness({
      activationResults: [false, true],
      successfulActivationTransforms: [source => `${source}\r\n`]
    });
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({
      changePlanId: 'plan-1',
      confirmedByUser: true,
      confirmationMode: 'elicitation'
    })).rejects.toMatchObject({ code: 'ACTIVATION_FAILED' });

    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      rollbackSucceeded: true,
      rollbackSourceMatchType: 'LINE_ENDING_NORMALIZED',
      rollbackVerifiedSourceHash: expect.any(String)
    });
  });

  it('classifies thrown activation errors and restores through a new lock', async () => {
    const test = harness();
    jest.mocked(test.client.activate).mockRejectedValueOnce(new Error('User is currently editing ZTEST'));
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'ACTIVATION_FAILED', stage: 'activate' });
    expect(test.getSource()).toBe('REPORT ztest.');
    expect(test.calls.filter(call => call === 'lock')).toHaveLength(2);
    expect(test.calls.filter(call => call === 'unlock')).toHaveLength(2);
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      primaryError: {
        code: 'ACTIVATION_FAILED',
        stage: 'activate'
      },
      rollbackAttempted: true,
      rollbackSucceeded: true,
      unlockSucceeded: true
    });
  });

  it('restores with the existing lock when the pre-activation unlock fails', async () => {
    const test = harness();
    jest.mocked(test.client.unLock).mockRejectedValueOnce(new Error('Unlock failed'));
    await test.workflow.preview({
      objectType: 'PROGRAM',
      objectName: 'ZTEST',
      newSource: 'REPORT ztest.\nWRITE / test.',
      transportRequest: 'DEVK900001'
    });

    await expect(test.workflow.apply({ changePlanId: 'plan-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'UNLOCK_FAILED', stage: 'unlock' });
    expect(test.getSource()).toBe('REPORT ztest.');
    expect(test.calls.filter(call => call === 'lock')).toHaveLength(1);
    expect(test.client.unLock).toHaveBeenCalledTimes(2);
    expect(test.workflow.status('plan-1')).toMatchObject({
      status: 'ROLLED_BACK',
      rollbackAttempted: true,
      rollbackSucceeded: true,
      unlockSucceeded: true
    });
  });
});

function formatFunctionModuleLikeSap(source: string): string {
  return source
    .replace(/\r\n?/g, '\n')
    .replace(/(TYPE string\.)\n+/, '$1\n\n\n\n')
    .replace(/\n/g, '\r\n');
}
