import { AbapObjectCreationWorkflow } from '../safe/AbapObjectCreationWorkflow';
import { CreationPlanStore } from '../safe/CreationPlanStore';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import type { AbapCreationResolver } from '../safe/AbapCreationResolver';
import type { CreationAdtClient, ResolvedCreationObject } from '../safe/creationTypes';
import { SafeAbapError } from '../safe/errors';
import type { TransportValidationSummary } from '../safe/TransportRegistration';
import { FocusedTaskHandlers } from '../handlers/FocusedTaskHandlers';
import { RepositoryObjectCreationHandlers } from '../handlers/RepositoryObjectCreationHandlers';
import { AbapSourceCreationAdapter } from '../safe/adapters/AbapSourceCreationAdapter';
import { RepositoryObjectCreationWorkflow } from '../safe/RepositoryObjectCreationWorkflow';
import { RepositoryObjectCreationRegistry } from '../safe/RepositoryObjectCreationRegistry';
import { RepositoryObjectCreationPlanStore } from '../safe/RepositoryObjectCreationPlanStore';
import { INITIAL_REPOSITORY_CREATION_CAPABILITIES } from '../safe/repositoryCreationCapabilities';
import { AdtErrorException } from '../adt/AdtException';

const object: ResolvedCreationObject = {
  objectType: 'PROGRAM',
  objectName: 'ZNEW',
  description: 'New program',
  adtType: 'PROG/P',
  packageName: 'Z001',
  parentName: 'Z001',
  parentPath: '/sap/bc/adt/packages/z001',
  objectUrl: '/sap/bc/adt/programs/programs/znew',
  sourceUrl: '/sap/bc/adt/programs/programs/znew/source/main',
  source: 'REPORT znew.\nWRITE / test.',
  sourceHash: 'target-hash'
};

function harness(options: {
  basisRelease?: number;
  auditThrows?: string;
  syntaxError?: boolean;
  /** 模拟 setObjectSource 被服务端语法校验拒绝（SAP 消息无行号，触发 A3 补充检查）。 */
  writeThrows?: boolean;
  syntaxWarning?: boolean;
  uncertainCreate?: boolean;
  resolveCreatedFails?: boolean;
  activationThrows?: boolean;
  activeAfterActivationError?: boolean;
  inactiveAfterActivationError?: boolean;
  activationReturnsInactive?: boolean;
  /** transportchecks（软检查）抛出的错误文本，模拟 7.51 的 URI 映射缺失。 */
  transportCheckThrows?: string;
  /** transportchecks 成功时返回的候选请求（缺省含 DEVK900001）。 */
  transportCheckTransports?: Array<{ TRKORR: string }>;
  /** transportDetails（ADT 请求详情）抛出的错误文本，模拟 7.51 资源不可映射。 */
  transportDetailsThrows?: string;
  /** transportDetails 返回的请求状态（缺省 modifiable）。 */
  transportStatus?: string;
  /** 第 N 次 transportDetails 调用起抛错（模拟门禁可用而归属证明通道失效）。 */
  transportDetailsFailsAfter?: number;
  /** transportDetails 返回的登记条目（缺省为 ZNEW 的 R3TR PROG）。 */
  transportObjects?: Array<Record<string, string>>;
  /** E070/E071 SQL 通道行为：缺省无 runQuery（通道不可用）。 */
  sqlRows?: (sql: string) => Record<string, unknown>[];
} = {}) {
  const calls: string[] = [];
  let exists = false;
  let source = '';
  let activationAttempted = false;
  let transportDetailsCalls = 0;
  const resolver = {
    resolve: jest.fn(async () => [{ ...object }]),
    assertTargetsAbsent: jest.fn(async () => {
      if (exists) throw new Error('already exists');
    }),
    resolveCreated: jest.fn(async (_expected: ResolvedCreationObject, version = 'inactive') => {
      if (!exists) throw new Error('not found');
      if (options.resolveCreatedFails) throw new Error('object structure unavailable');
      if (options.activationThrows && activationAttempted) {
        if (version === 'active' && !options.activeAfterActivationError) {
          throw new SafeAbapError('OBJECT_CREATION_FAILED', 'resolve-created', 'active version unavailable');
        }
        if (version === 'inactive' && !options.inactiveAfterActivationError) {
          throw new SafeAbapError('OBJECT_CREATION_FAILED', 'resolve-created', 'inactive version unavailable');
        }
      }
      return { ...object };
    })
  };
  const client = {
    searchObject: jest.fn(),
    objectStructure: jest.fn(),
    mainPrograms: jest.fn(),
    transportInfo: jest.fn(async () => {
      if (options.transportCheckThrows) throw new Error(options.transportCheckThrows);
      return {
        DEVCLASS: 'Z001',
        TRANSPORTS: options.transportCheckTransports ?? [{ TRKORR: 'DEVK900001' }],
        LOCKS: { TASKS: [] }
      };
    }),
    transportDetails: jest.fn(async () => {
      transportDetailsCalls += 1;
      if (options.transportDetailsThrows) throw new Error(options.transportDetailsThrows);
      if (options.transportDetailsFailsAfter !== undefined && transportDetailsCalls > options.transportDetailsFailsAfter) {
        throw new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportrequests/DEVK900001');
      }
      // 归属证明的 ADT 备选通道读取对象清单：默认返回 ZNEW 的 R3TR PROG 登记。
      return {
        'tm:status': options.transportStatus ?? 'modifiable',
        objects: options.transportObjects ?? [{ 'tm:pgmid': 'R3TR', 'tm:type': 'PROG', 'tm:name': 'ZNEW' }],
        tasks: []
      };
    }),
    ...(options.sqlRows ? {
      runQuery: jest.fn(async (sql: string) => ({ values: options.sqlRows!(sql) }))
    } : {}),
    getObjectSource: jest.fn(async () => { calls.push('getSource'); return source; }),
    setObjectSource: jest.fn(async (_url, value) => {
      calls.push('write');
      if (options.writeThrows) throw new Error('"UP" is not allowed here');
      source = value;
    }),
    syntaxCheck: jest.fn(async () => {
      calls.push('syntax');
      if (options.syntaxError) return [{ severity: 'E', line: 1, text: 'bad source' }];
      if (options.syntaxWarning) return [{ severity: 'WARNING', line: 1, text: 'warning only' }];
      return [];
    }),
    lock: jest.fn(async () => { calls.push('lock'); return { LOCK_HANDLE: 'lock-1' }; }),
    unLock: jest.fn(async () => { calls.push('unlock'); return ''; }),
    activate: jest.fn(async () => {
      calls.push('activate');
      activationAttempted = true;
      if (options.activationThrows) throw new Error('connection reset after activation request');
      if (options.activationReturnsInactive) {
        return {
          success: false,
          messages: [],
          inactive: [{
            object: {
              'adtcore:uri': object.objectUrl,
              'adtcore:type': object.adtType,
              'adtcore:name': object.objectName,
              'adtcore:parentUri': object.parentPath,
              user: 'SECRET_USER',
              deleted: false
            },
            transport: {
              'adtcore:uri': '/sap/bc/adt/cts/transportrequests/DEVK900001',
              'adtcore:type': 'TR/REQUEST',
              'adtcore:name': 'DEVK900001',
              'adtcore:parentUri': '',
              user: 'SECRET_USER',
              deleted: false
            }
          }]
        };
      }
      return { success: true, messages: [], inactive: [] };
    }),
    validateNewObject: jest.fn(async () => ({ success: true })),
    createObject: jest.fn(async () => {
      calls.push('create');
      exists = true;
      if (options.uncertainCreate) throw new Error('connection reset after request');
    }),
    deleteObject: jest.fn(async () => { calls.push('delete'); exists = false; })
  } as unknown as jest.Mocked<CreationAdtClient>;
  const policy = new SafetyPolicy({
    sapUrl: 'https://dev.example.com', sapClient: '100', systemRole: 'DEV',
    allowedHosts: 'dev.example.com', allowedClients: '100', allowedNamespaces: 'Z', auditPath: './audit'
  });
  const auditEvents: Record<string, unknown>[] = [];
  const workflow = new AbapObjectCreationWorkflow(
    client,
    resolver as unknown as AbapCreationResolver,
    policy,
    new CreationPlanStore(60_000, () => 1_000, () => 'creation-1'),
    { append: async event => {
      auditEvents.push(event as unknown as Record<string, unknown>);
      if (event.eventType === options.auditThrows) throw new Error('audit failed');
    } },
    () => Promise.resolve(options.basisRelease)
  );
  return { workflow, client, resolver, calls, auditEvents, exists: () => exists };
}

const previewInput = {
  objects: [{
    objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New program', packageName: 'Z001', source: object.source
  }],
  transportRequest: 'DEVK900001'
};

describe('AbapObjectCreationWorkflow', () => {
  afterEach(() => jest.useRealTimers());

  it.each(['', '   ', undefined, null])('rejects a proven projected blank target through focused create (%s)', async target => {
    const test = harness({ basisRelease: 751, sqlRows: () => [{ TRKORR: 'DEVK900001', TRFUNCTION: 'K', TRSTATUS: 'D', TARSYSTEM: target }] });
    const registry = new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES);
    const context = { systemHost: 'dev.example.com', client: '100', sapUser: 'TEST', systemRole: 'DEV', toolProfile: 'development-workbench' as const };
    const workflow = new RepositoryObjectCreationWorkflow(registry, context, new RepositoryObjectCreationPlanStore(60_000),
      [new AbapSourceCreationAdapter('PROGRAM', test.workflow)]);
    const repository = new RepositoryObjectCreationHandlers(registry, context, workflow);
    const focused = new FocusedTaskHandlers((name, args) => repository.handle(name, args), () => ({}), true);
    await expect(focused.handle('sap', { action: 'create', params: previewInput })).rejects.toMatchObject({
      code: 'TRANSPORT_INVALID', message: expect.stringContaining('SE09'),
      details: { reason: 'MISSING_TRANSPORT_TARGET' }
    });
    expect(test.client.createObject).not.toHaveBeenCalled();
  });

  it('revalidates a target cleared after preview before creation', async () => {
    let target = 'QAS';
    const test = harness({ basisRelease: 751, sqlRows: () => [{ TRKORR: 'DEVK900001', TRFUNCTION: 'K', TRSTATUS: 'D', TARSYSTEM: target }] });
    await test.workflow.preview(previewInput);
    target = '';
    await expect(test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.createObject).not.toHaveBeenCalled();
  });

  it.each([undefined, 750, 752, 816])('preserves the existing gate and single proof on release %s', async basisRelease => {
    const test = harness({ basisRelease, transportObjects: [], sqlRows: () => [] });
    await test.workflow.preview(previewInput);
    expect(test.client.runQuery).not.toHaveBeenCalled();
    await expect(test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNPROVEN' });
    expect(test.client.runQuery).toHaveBeenCalledTimes(2);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
  });

  it.each(['S', 'X', 'T', 'W'])('preserves request types without the K/D target requirement (%s)', async requestType => {
    const test = harness({ basisRelease: 751, sqlRows: () => [{ TRKORR: 'DEVK900001', TRFUNCTION: requestType, TRSTATUS: 'D', TARSYSTEM: '' }] });
    await expect(test.workflow.preview(previewInput)).resolves.toMatchObject({ status: 'preview' });
  });

  it('preserves the local-package safeguard', async () => {
    const test = harness({ basisRelease: 751 });
    test.resolver.resolve.mockResolvedValueOnce([{ ...object, packageName: '$TMP' }]);
    await expect(test.workflow.preview(previewInput)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(test.client.transportInfo).not.toHaveBeenCalled();
  });

  it('retries SQL and ADT proof after a structured 500 without replaying creation', async () => {
    jest.useFakeTimers();
    let proofReads = 0;
    const test = harness({ basisRelease: 751, sqlRows: sql => {
      if (sql.includes('trstatus')) return [{ TRKORR: 'DEVK900001', TRFUNCTION: 'K', TRSTATUS: 'D', TARSYSTEM: 'QAS' }];
      if (sql.includes('strkorr')) return [{ TRKORR: 'DEVK900002' }];
      proofReads++;
      if (proofReads === 1) throw new AdtErrorException(500, {}, '', 'UPDATE TASK pending');
      return [{ PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZNEW' }];
    } });
    await test.workflow.preview(previewInput);
    const details = await test.client.transportDetails('DEVK900001');
    test.client.transportDetails.mockResolvedValueOnce(details).mockRejectedValueOnce(new AdtErrorException(500, {}, '', 'UPDATE TASK pending'));
    const applied = test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    const verified = expect(applied).resolves.toMatchObject({ status: 'success' });
    await jest.advanceTimersByTimeAsync(3000);
    await verified;
    expect(proofReads).toBe(2);
    expect(test.client.createObject).toHaveBeenCalledTimes(1);
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
  });

  it('bounds not-yet-visible proof to three reads with 1s and 2s backoff', async () => {
    jest.useFakeTimers();
    const test = harness({ basisRelease: 751, transportObjects: [] });
    await test.workflow.preview(previewInput);
    const applied = test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' });
    const verified = expect(applied).rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNPROVEN' });
    await jest.advanceTimersByTimeAsync(0);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(999);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(2000);
    await verified;
    expect(test.client.transportDetails).toHaveBeenCalledTimes(5);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.client.createObject).toHaveBeenCalledTimes(1);
  });

  it.each([
    new AdtErrorException(403, {}, '', 'Forbidden'),
    new AdtErrorException(500, {}, '', 'No URI-Mapping defined for URI'),
    new AdtErrorException(500, {}, '', 'SQL syntax error'),
    new Error('business message 500 for object ZNEW')
  ])('does not retry a permanent or unstructured proof error (%s)', async failure => {
    jest.useFakeTimers();
    const test = harness({ basisRelease: 751 });
    await test.workflow.preview(previewInput);
    const details = await test.client.transportDetails('DEVK900001');
    test.client.transportDetails.mockResolvedValueOnce(details).mockRejectedValue(failure);
    await expect(test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    expect(jest.getTimerCount()).toBe(0);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(4);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
  });

  it('covers the repository PROGRAM adapter with real nested workflows and delayed visibility', async () => {
    jest.useFakeTimers();
    const test = harness({ basisRelease: 751 });
    const registry = new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES);
    const context = { systemHost: 'dev.example.com', client: '100', sapUser: 'TEST', systemRole: 'DEV', toolProfile: 'development-workbench' as const };
    const repository = new RepositoryObjectCreationWorkflow(registry, context,
      new RepositoryObjectCreationPlanStore(60_000, () => 1000, () => 'repository-1'),
      [new AbapSourceCreationAdapter('PROGRAM', test.workflow)]);
    await repository.preview({ objectKind: 'PROGRAM', name: 'ZNEW', description: 'New', packageName: 'Z001', source: object.source, transportRequest: 'DEVK900001' });
    const details = await test.client.transportDetails('DEVK900001');
    test.client.transportDetails.mockResolvedValueOnce(details).mockResolvedValueOnce({ ...details, objects: [] }).mockResolvedValue(details);
    const applied = repository.apply('repository-1');
    const verified = expect(applied).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
    await jest.advanceTimersByTimeAsync(3000);
    await verified;
    expect(test.client.createObject).toHaveBeenCalledTimes(1);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
  });

  it('unlocks the actual compensation handle and preserves successful deletion when unlock fails', async () => {
    const test = harness({ auditThrows: 'OBJECT_VERIFIED:ZNEW', basisRelease: 751 });
    await test.workflow.preview(previewInput);
    test.client.lock.mockResolvedValueOnce({ LOCK_HANDLE: 'write-lock' } as never).mockResolvedValueOnce({ LOCK_HANDLE: 'delete-lock' } as never);
    test.client.unLock.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('unlock failed after deletion'));
    await expect(test.workflow.apply({ creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation' }))
      .rejects.toMatchObject({ code: 'OBJECT_CREATION_FAILED', details: { plan: { status: 'COMPENSATED', compensationSucceeded: true } } });
    expect(test.client.deleteObject).toHaveBeenCalledWith(object.objectUrl, 'delete-lock', 'DEVK900001');
    expect(test.client.unLock).toHaveBeenLastCalledWith(object.objectUrl, 'delete-lock');
    expect(test.exists()).toBe(false);
    expect(test.workflow.status('creation-1').stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'COMPENSATION_UNLOCK_FAILED:ZNEW', success: false })
    ]));
  });

  it('previews without mutations and applies the immutable program plan', async () => {
    const test = harness();
    const preview = await test.workflow.preview(previewInput);

    expect(preview).toMatchObject({
      status: 'preview', syntaxValidation: 'deferred_until_creation', confirmationRequired: true,
      sources: [{ objectName: 'ZNEW', source: object.source }]
    });
    expect(test.calls).toEqual([]);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
    expect(test.calls).toEqual(['create', 'lock', 'write', 'syntax', 'unlock', 'activate', 'getSource']);
    expect(test.client.activate).toHaveBeenCalledWith(object.objectName, object.objectUrl, undefined, true);
    expect(test.exists()).toBe(true);
    expect(test.workflow.status('creation-1')).toMatchObject({
      status: 'APPLIED', createdObjects: [{ objectName: 'ZNEW', ownershipProven: true, sourceMatchType: 'EXACT' }]
    });
  });

  it('retains a proven shell when authoritative syntax validation fails (A2)', async () => {
    const test = harness({ syntaxError: true });
    await test.workflow.preview(previewInput);

    // A2：语法失败不再补偿删除（删除会留 EUDB 孤儿锁并迫使重建）——保留壳并引导变更链修复
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'SYNTAX_CHECK_FAILED',
      details: {
        retainedShells: [{ objectType: 'PROGRAM', objectName: 'ZNEW' }],
        repairHint: expect.stringContaining('previewAbapChange'),
        plan: { status: 'FAILED' }
      }
    });
    expect(test.calls).toEqual(['create', 'lock', 'write', 'syntax', 'unlock']);
    expect(test.exists()).toBe(true);
  });

  it('surfaces structured syntax messages when the source write is rejected (A3)', async () => {
    // 写源失败时 SAP 消息无行号；workflow 应补一次同源 syntax check，
    // 并把含 line/offset/severity 的 syntaxMessages 附在错误 details 中透出。
    const test = harness({ writeThrows: true, syntaxError: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'SOURCE_WRITE_FAILED',
      details: {
        syntaxMessages: [{ severity: 'E', line: 1, text: 'bad source' }],
        retainedShells: [{ objectType: 'PROGRAM', objectName: 'ZNEW' }]
      }
    });
    // 写源失败后跳过主语法检查，直接进入补充检查；A2 下壳保留（不补偿删除）
    expect(test.client.syntaxCheck).toHaveBeenCalled();
    expect(test.exists()).toBe(true);
  });

  it('never deletes an object found after an uncertain create response', async () => {
    const test = harness({ uncertainCreate: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'OBJECT_CREATION_FAILED',
      details: { plan: { status: 'COMPENSATION_FAILED', createdObjects: [{ ownershipProven: false }] } }
    });
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.exists()).toBe(true);
  });

  it('records an acknowledged creation as uncertain when post-create resolution fails', async () => {
    const test = harness({ resolveCreatedFails: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'OBJECT_CREATION_FAILED',
      details: { plan: { status: 'COMPENSATION_FAILED', createdObjects: [{ ownershipProven: false }] } }
    });
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.exists()).toBe(true);
  });

  it('does not treat a WARNING severity label as a syntax error', async () => {
    const test = harness({ syntaxWarning: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
  });

  it('returns sanitized inactive diagnostics for an explicit activation failure', async () => {
    const test = harness({ activationReturnsInactive: true });
    await test.workflow.preview(previewInput);

    // A2：激活失败保留壳（状态 FAILED 而非 COMPENSATED），脱敏语义不变
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'ACTIVATION_FAILED',
      details: {
        inactiveCount: 1,
        inactiveObjects: [{
          uri: object.objectUrl,
          type: object.adtType,
          name: object.objectName,
          parentUri: object.parentPath
        }],
        retainedShells: [{ objectType: 'PROGRAM', objectName: 'ZNEW' }],
        plan: { status: 'FAILED' }
      }
    });
    const serialized = JSON.stringify(test.workflow.status('creation-1'));
    expect(serialized).not.toContain('SECRET_USER');
    expect(serialized).not.toContain('REPORT znew');
    expect(serialized).not.toContain('lock-1');
    expect(test.auditEvents.some(event => event.activationInactiveCount === 1)).toBe(true);
    expect(test.exists()).toBe(true);
  });

  it('continues without retrying when an activation exception is followed by an active version', async () => {
    const test = harness({ activationThrows: true, activeAfterActivationError: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
  });

  it('retains the shell when an activation exception is followed by a proven inactive version (A2)', async () => {
    const test = harness({ activationThrows: true, inactiveAfterActivationError: true });
    await test.workflow.preview(previewInput);

    // A2：激活失败保留壳（源码已在壳上），引导变更链修复而非删除重建
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'ACTIVATION_FAILED',
      details: {
        activationOutcome: 'INACTIVE_CONFIRMED',
        retainedShells: [{ objectType: 'PROGRAM', objectName: 'ZNEW' }],
        plan: { status: 'FAILED' }
      }
    });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.exists()).toBe(true);
  });

  it('retains the shell when activation outcome cannot be determined (A2: never delete on UNKNOWN)', async () => {
    const test = harness({ activationThrows: true });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'ACTIVATION_FAILED',
      details: {
        activationOutcome: 'UNKNOWN',
        retainedShells: [{ objectType: 'PROGRAM', objectName: 'ZNEW' }],
        plan: { status: 'FAILED' }
      }
    });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.auditEvents.at(-1)).toMatchObject({ activationOutcome: 'UNKNOWN' });
    expect(test.exists()).toBe(true);
  });

  it('creates a function-group include with the full L include name and verifies workingArea source only', async () => {
    const include: ResolvedCreationObject = {
      objectType: 'FUNCTION_GROUP_INCLUDE',
      objectName: 'LZVFG1001',
      description: 'Include 001',
      adtType: 'FUGR/I',
      packageName: 'Z001',
      parentName: 'ZVFG1',
      parentPath: '/sap/bc/adt/functions/groups/zvfg1',
      parentFunctionGroup: 'ZVFG1',
      objectUrl: '/sap/bc/adt/functions/groups/zvfg1/includes/lzvfg1001',
      sourceUrl: '/sap/bc/adt/functions/groups/zvfg1/includes/lzvfg1001/source/main',
      activationParentUrl: '/sap/bc/adt/functions/groups/zvfg1',
      creationName: '001',
      source: 'DATA gv_zvfg1001 TYPE i VALUE 1.',
      sourceHash: 'include-source-hash'
    };
    const existing = new Set<string>();
    const calls: string[] = [];
    const resolvedVersions: string[] = [];
    const createOptions: unknown[] = [];
    const resolver = {
      resolve: jest.fn(async () => [{ ...include }]),
      assertTargetsAbsent: jest.fn(async (targets: ResolvedCreationObject[]) => {
        const found = targets.find(target => existing.has(target.objectName));
        if (found) throw new Error(`${found.objectName} already exists`);
      }),
      resolveCreated: jest.fn(async (expected: ResolvedCreationObject, version = 'inactive') => {
        if (!existing.has(expected.objectName)) throw new Error('not found');
        resolvedVersions.push(`${expected.objectName}:${version}`);
        return { ...expected };
      })
    };
    const client = {
      transportInfo: jest.fn(async () => ({
        DEVCLASS: 'Z001', TRANSPORTS: [{ TRKORR: 'DEVK900001' }], LOCKS: { TASKS: [] }
      })),
      transportDetails: jest.fn(async () => ({
        'tm:status': 'modifiable',
        objects: [{ 'tm:pgmid': 'LIMU', 'tm:type': 'INC', 'tm:name': 'LZVFG1001' }],
        tasks: []
      })),
      validateNewObject: jest.fn(async (options: { objname?: string }) => {
        calls.push(`validate:${options.objname}`);
        return { success: true };
      }),
      createObject: jest.fn(async (options: { name: string }) => {
        createOptions.push(options);
        calls.push(`create:${options.name}`);
        existing.add(options.name);
      }),
      lock: jest.fn(async (url: string) => {
        calls.push(`lock:${url}`);
        return { LOCK_HANDLE: `lock-${url}` };
      }),
      setObjectSource: jest.fn(async () => { calls.push('write:LZVFG1001'); }),
      syntaxCheck: jest.fn(async () => {
        calls.push('syntax:LZVFG1001');
        return [];
      }),
      unLock: jest.fn(async () => { calls.push('unlock:LZVFG1001'); return ''; }),
      getObjectSource: jest.fn(async (url: string, options?: { version?: string }) => {
        calls.push(`getSource:${url}:${options?.version || 'default'}`);
        if (url.toUpperCase().includes('UXX')) throw new Error('UXX must not be read for created include verification');
        return include.source as string;
      }),
      activate: jest.fn(async (...args: unknown[]) => {
        calls.push(`activate:${String(args[0])}`);
        return { success: true, messages: [], inactive: [] };
      }),
      deleteObject: jest.fn()
    } as unknown as jest.Mocked<CreationAdtClient>;
    const policy = new SafetyPolicy({
      sapUrl: 'https://dev.example.com', sapClient: '100', systemRole: 'DEV',
      allowedHosts: 'dev.example.com', allowedClients: '100', allowedNamespaces: 'Z', auditPath: './audit'
    });
    const workflow = new AbapObjectCreationWorkflow(
      client,
      resolver as unknown as AbapCreationResolver,
      policy,
      new CreationPlanStore(60_000, () => 1_000, () => 'include-plan'),
      { append: async () => undefined }
    );

    await workflow.preview({
      objects: [{
        objectType: 'FUNCTION_GROUP_INCLUDE',
        objectName: '001',
        description: 'Include 001',
        parentFunctionGroup: 'ZVFG1',
        source: include.source
      }],
      transportRequest: 'DEVK900001'
    });
    await expect(workflow.apply({
      creationPlanId: 'include-plan', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({
      status: 'success',
      plan: {
        status: 'APPLIED',
        createdObjects: [expect.objectContaining({
          objectName: 'LZVFG1001',
          sourceMatchType: 'EXACT'
        })]
      }
    });

    expect(createOptions).toEqual([expect.objectContaining({
      objtype: 'FUGR/I',
      name: 'LZVFG1001',
      parentName: 'ZVFG1',
      contentType: 'application/vnd.sap.adt.functions.fincludes.v2+xml'
    })]);
    expect(client.activate).toHaveBeenCalledWith('LZVFG1001', include.objectUrl, undefined, true);
    expect(client.getObjectSource).toHaveBeenCalledWith(include.sourceUrl, { version: 'workingArea' });
    expect(resolvedVersions).toEqual(['LZVFG1001:inactive', 'LZVFG1001:workingArea']);
    expect(calls.join('\n').toUpperCase()).not.toContain('UXX');
    expect(existing).toEqual(new Set(['LZVFG1001']));
  });

  it('uses Eclipse function-module activation, verifies the parent, and compensates in reverse order', async () => {
    const functionGroup: ResolvedCreationObject = {
      objectType: 'FUNCTION_GROUP',
      objectName: 'ZNEW_FG',
      description: 'New function group',
      adtType: 'FUGR/F',
      packageName: 'Z001',
      parentName: 'Z001',
      parentPath: '/sap/bc/adt/packages/z001',
      objectUrl: '/sap/bc/adt/functions/groups/znew_fg',
      sourceUrl: '/sap/bc/adt/functions/groups/znew_fg/source/main'
    };
    const functionModule: ResolvedCreationObject = {
      objectType: 'FUNCTION_MODULE',
      objectName: 'ZNEW_FM',
      description: 'New function module',
      adtType: 'FUGR/FF',
      packageName: 'Z001',
      parentName: 'ZNEW_FG',
      parentPath: functionGroup.objectUrl,
      parentFunctionGroup: 'ZNEW_FG',
      objectUrl: `${functionGroup.objectUrl}/fmodules/znew_fm`,
      sourceUrl: `${functionGroup.objectUrl}/fmodules/znew_fm/source/main`,
      activationParentUrl: functionGroup.objectUrl,
      source: 'FUNCTION znew_fm\n  IMPORTING\n    VALUE(iv_input) TYPE string.\n\n  DATA(result) = iv_input.\nENDFUNCTION.',
      sourceHash: 'function-source-hash'
    };
    const objects = [functionGroup, functionModule];
    const existing = new Set<string>();
    const calls: string[] = [];
    const activationArguments: unknown[][] = [];
    const resolvedVersions: string[] = [];
    const resolver = {
      resolve: jest.fn(async () => objects.map(value => ({ ...value }))),
      assertTargetsAbsent: jest.fn(async (targets: ResolvedCreationObject[]) => {
        const found = targets.find(target => existing.has(target.objectName));
        if (found) throw new Error(`${found.objectName} already exists`);
      }),
      resolveCreated: jest.fn(async (expected: ResolvedCreationObject, version = 'inactive') => {
        if (!existing.has(expected.objectName)) throw new Error('not found');
        resolvedVersions.push(`${expected.objectName}:${version}`);
        return { ...expected };
      })
    };
    const client = {
      transportInfo: jest.fn(async () => ({
        DEVCLASS: 'Z001', TRANSPORTS: [{ TRKORR: 'DEVK900001' }], LOCKS: { TASKS: [] }
      })),
      transportDetails: jest.fn(async () => ({
        'tm:status': 'modifiable',
        objects: [
          { 'tm:pgmid': 'R3TR', 'tm:type': 'FUGR', 'tm:name': 'ZNEW_FG' },
          { 'tm:pgmid': 'LIMU', 'tm:type': 'FUNC', 'tm:name': 'ZNEW_FM' }
        ],
        tasks: []
      })),
      validateNewObject: jest.fn(async (options: { objname?: string }) => {
        calls.push(`validate:${options.objname}`);
        if (options.objname === 'ZNEW_FM' && !existing.has('ZNEW_FG')) {
          throw new Error('parent function group is missing');
        }
        return { success: true };
      }),
      createObject: jest.fn(async (options: { name: string }) => {
        calls.push(`create:${options.name}`);
        existing.add(options.name);
      }),
      lock: jest.fn(async (url: string) => {
        calls.push(`lock:${url}`);
        return { LOCK_HANDLE: `lock-${url}` };
      }),
      setObjectSource: jest.fn(async () => { calls.push('write:ZNEW_FM'); }),
      syntaxCheck: jest.fn(async () => {
        calls.push('syntax:ZNEW_FM');
        return [];
      }),
      unLock: jest.fn(async () => { calls.push('unlock:ZNEW_FM'); return ''; }),
      getObjectSource: jest.fn(async () => {
        calls.push('getSource:ZNEW_FM');
        return (functionModule.source as string)
          .replace(/(TYPE string\.)\n+/, '$1\n\n\n\n')
          .replace(/\n/g, '\r\n');
      }),
      activate: jest.fn(async (...args: unknown[]) => {
        activationArguments.push(args);
        calls.push(`activate:${String(args[0])}`);
        return { success: true, messages: [], inactive: [] };
      }),
      deleteObject: jest.fn(async (url: string) => {
        const name = url.includes('/fmodules/') ? 'ZNEW_FM' : 'ZNEW_FG';
        calls.push(`delete:${name}`);
        existing.delete(name);
      })
    } as unknown as jest.Mocked<CreationAdtClient>;
    const policy = new SafetyPolicy({
      sapUrl: 'https://dev.example.com', sapClient: '100', systemRole: 'DEV',
      allowedHosts: 'dev.example.com', allowedClients: '100', allowedNamespaces: 'Z', auditPath: './audit'
    });
    const workflow = new AbapObjectCreationWorkflow(
      client,
      resolver as unknown as AbapCreationResolver,
      policy,
      new CreationPlanStore(60_000, () => 1_000, () => 'creation-graph'),
      {
        append: async event => {
          // Exercise recovery after both the module and its new parent are proven active.
          if (event.eventType === 'OBJECT_VERIFIED:ZNEW_FG') throw new Error('audit unavailable');
        }
      }
    );

    await expect(workflow.preview({
      objects: [
        { objectType: 'FUNCTION_GROUP', objectName: 'ZNEW_FG', description: 'New group', packageName: 'Z001' },
        { objectType: 'FUNCTION_MODULE', objectName: 'ZNEW_FM', description: 'New module', parentFunctionGroup: 'ZNEW_FG', source: functionModule.source }
      ],
      transportRequest: 'DEVK900001'
    })).resolves.toMatchObject({ deferredObjectValidation: ['ZNEW_FM'] });
    expect(calls).toEqual(['validate:ZNEW_FG']);

    await expect(workflow.apply({
      creationPlanId: 'creation-graph', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'OBJECT_CREATION_FAILED',
      details: { plan: { status: 'COMPENSATED', compensationSucceeded: true } }
    });
    expect(calls).toEqual([
      'validate:ZNEW_FG',
      'validate:ZNEW_FG', 'create:ZNEW_FG',
      'validate:ZNEW_FM', 'create:ZNEW_FM',
      `lock:${functionModule.objectUrl}`, 'write:ZNEW_FM', 'syntax:ZNEW_FM', 'unlock:ZNEW_FM',
      'activate:ZNEW_FM', 'getSource:ZNEW_FM',
      `lock:${functionModule.objectUrl}`, 'delete:ZNEW_FM',
      `lock:${functionGroup.objectUrl}`, 'delete:ZNEW_FG'
    ]);
    expect(existing.size).toBe(0);
    expect(activationArguments).toEqual([[
      'ZNEW_FM', functionModule.objectUrl, undefined, true
    ]]);
    expect(resolvedVersions).toEqual([
      'ZNEW_FG:inactive',
      'ZNEW_FM:inactive',
      'ZNEW_FM:active',
      'ZNEW_FG:active'
    ]);

    calls.length = 0;
    activationArguments.length = 0;
    resolvedVersions.length = 0;
    const successWorkflow = new AbapObjectCreationWorkflow(
      client,
      resolver as unknown as AbapCreationResolver,
      policy,
      new CreationPlanStore(60_000, () => 1_000, () => 'creation-success'),
      { append: async () => undefined }
    );
    await successWorkflow.preview({
      objects: [
        { objectType: 'FUNCTION_GROUP', objectName: 'ZNEW_FG', description: 'New group', packageName: 'Z001' },
        { objectType: 'FUNCTION_MODULE', objectName: 'ZNEW_FM', description: 'New module', parentFunctionGroup: 'ZNEW_FG', source: functionModule.source }
      ],
      transportRequest: 'DEVK900001'
    });

    await expect(successWorkflow.apply({
      creationPlanId: 'creation-success', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({
      status: 'success',
      plan: {
        status: 'APPLIED',
        compensationAttempted: undefined,
        createdObjects: expect.arrayContaining([expect.objectContaining({
          objectName: 'ZNEW_FM',
          sourceMatchType: 'FUNCTION_MODULE_FORMAT_NORMALIZED',
          compensationAttempted: undefined
        })])
      }
    });
    expect(existing).toEqual(new Set(['ZNEW_FG', 'ZNEW_FM']));
    expect(activationArguments).toEqual([[
      'ZNEW_FM', functionModule.objectUrl, undefined, true
    ]]);
    expect(resolvedVersions).toEqual([
      'ZNEW_FG:inactive',
      'ZNEW_FM:inactive',
      'ZNEW_FM:active',
      'ZNEW_FG:active'
    ]);
  });

  it('degrades the transport preflight when the check resource cannot map URIs (7.51 behavior)', async () => {
    const test = harness({ transportCheckThrows: 'No URI-Mapping defined for URI /sap/bc/adt/packages/z001' });
    const preview = await test.workflow.preview(previewInput);

    // 软检查失败不再拒绝预览：兼容性标注为未确认，诊断带端点/URI/分类。
    const transportValidation = preview.transportValidation as TransportValidationSummary;
    expect(transportValidation).toMatchObject({
      packageCompatibility: 'CHECK_UNAVAILABLE',
      requestCheck: { channel: 'ADT_TRANSPORT_DETAILS', modifiable: true }
    });
    expect(transportValidation.attempts).toEqual([expect.objectContaining({
      endpoint: '/sap/bc/adt/cts/transportchecks',
      uri: '/sap/bc/adt/packages/z001',
      classification: 'URI_MAPPING_UNAVAILABLE'
    })]);
    expect(transportValidation.notes.join(' ')).toContain('has not been confirmed by SAP');

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
    expect(test.calls).toEqual(['create', 'lock', 'write', 'syntax', 'unlock', 'activate', 'getSource']);
  });

  it('falls back to the E070 SQL gate and SQL proof when the ADT transport-details resource is unavailable', async () => {
    const test = harness({
      transportDetailsThrows: 'No URI-Mapping defined for URI /sap/bc/adt/cts/transportrequests/DEVK900001',
      sqlRows: (sql: string) => {
        if (sql.includes('trstatus')) return [{ TRKORR: 'DEVK900001', TRSTATUS: 'D' }];
        if (sql.includes('strkorr')) return [];
        if (sql.includes('e071')) return [{ TRKORR: 'DEVK900001', PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZNEW' }];
        throw new Error(`unexpected sql: ${sql}`);
      }
    });
    const preview = await test.workflow.preview(previewInput);

    expect(preview.transportValidation as TransportValidationSummary).toMatchObject({
      requestCheck: { channel: 'E070_SQL', modifiable: true, status: 'D' },
      packageCompatibility: 'SAP_CONFIRMED'
    });
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({
      status: 'success',
      plan: { status: 'APPLIED', createdObjects: [{ transportRegistration: 'PROVEN' }] }
    });
  });

  it('keeps both E070 SQL channels alive when runQuery is a prototype method of the client (this-binding regression)', async () => {
    // 真机缺陷回归（2026-09-30 sap-demo 实证）：AdtClient.runQuery 是依赖 this.h 的
    // 原型方法；工作流若以裸引用提取（const runner = client.runQuery）再调用，
    // this 丢失直接抛 TypeError "reading 'h'"——门禁双通道恒判"两路皆败"，
    // 归属证明静默退化到 ADT 回退通道。此测试把 runQuery 挂回 client 自己的
    // 原型（等价生产形态），锁定 bind(this.client) 修复不被回退。
    const test = harness({
      transportDetailsThrows: 'No URI-Mapping defined for URI /sap/bc/adt/cts/transportrequests/DEVK900001',
      sqlRows: (sql: string) => {
        if (sql.includes('trstatus')) return [{ TRKORR: 'DEVK900001', TRSTATUS: 'D' }];
        if (sql.includes('strkorr')) return [];
        if (sql.includes('e071')) return [{ TRKORR: 'DEVK900001', PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZNEW' }];
        throw new Error(`unexpected sql: ${sql}`);
      }
    });
    class DatapreviewCapableClient {
      session?: string;
      runQuery(sql: string) {
        if (!this.session) throw new TypeError("Cannot read properties of undefined (reading 'h')");
        return { values: (test.client as unknown as { __sqlRows: (s: string) => Record<string, unknown>[] }).__sqlRows(sql) };
      }
    }
    // bind(this.client) 后 this 即 client 本体：会话状态作为 client 自有字段存在，
    // 等价生产 AdtClient 上 this.h 的可访问性
    (test.client as unknown as { session?: string }).session = 'bound-session';
    (test.client as unknown as { __sqlRows: (s: string) => Record<string, unknown>[] }).__sqlRows = (sql) => {
      if (sql.includes('trstatus')) return [{ TRKORR: 'DEVK900001', TRSTATUS: 'D' }];
      if (sql.includes('strkorr')) return [];
      return [{ TRKORR: 'DEVK900001', PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZNEW' }];
    };
    Object.setPrototypeOf(test.client, DatapreviewCapableClient.prototype);

    const preview = await test.workflow.preview(previewInput);
    expect(preview.transportValidation as TransportValidationSummary).toMatchObject({
      requestCheck: { channel: 'E070_SQL', modifiable: true, status: 'D' }
    });
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({
      status: 'success',
      plan: { status: 'APPLIED', createdObjects: [{ transportRegistration: 'PROVEN' }] }
    });
  });

  it('rejects the transport gate only after both the ADT resource and the E070 SQL channel fail', async () => {
    const test = harness({
      transportDetailsThrows: 'No URI-Mapping defined for URI /sap/bc/adt/cts/transportrequests/DEVK900001',
      sqlRows: () => { throw new Error('datapreview channel unavailable'); }
    });

    await expect(test.workflow.preview(previewInput)).rejects.toMatchObject({
      code: 'TRANSPORT_INVALID',
      details: {
        transportAttempts: [
          expect.objectContaining({ endpoint: '/sap/bc/adt/cts/transportrequests/DEVK900001', classification: 'URI_MAPPING_UNAVAILABLE' }),
          expect.objectContaining({ endpoint: 'E070 (datapreview SQL)', classification: 'OTHER' })
        ]
      }
    });
    expect(test.calls).toEqual([]);
  });

  it('treats a candidate mismatch as an advisory note instead of a hard gate', async () => {
    const test = harness({ transportCheckTransports: [] });
    const preview = await test.workflow.preview(previewInput);

    const transportValidation = preview.transportValidation as TransportValidationSummary;
    expect(transportValidation).toMatchObject({ packageCompatibility: 'NOT_CONFIRMED_BY_SAP' });
    expect(transportValidation.notes.join(' ')).toContain('remains authoritative');
    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } });
  });

  it('still rejects released requests on both gate channels', async () => {
    const adt = harness({ transportStatus: 'R' });
    await expect(adt.workflow.preview(previewInput)).rejects.toMatchObject({
      code: 'TRANSPORT_INVALID',
      message: 'Transport DEVK900001 is already released.'
    });

    const sql = harness({
      transportDetailsThrows: 'No URI-Mapping defined for URI /sap/bc/adt/cts/transportrequests/DEVK900001',
      sqlRows: () => [{ TRKORR: 'DEVK900001', TRSTATUS: 'R' }]
    });
    await expect(sql.workflow.preview(previewInput)).rejects.toMatchObject({
      code: 'TRANSPORT_INVALID',
      message: 'Transport DEVK900001 is already released (E070 TRSTATUS=R).'
    });
  });

  it('forbids compensation when the created object is not registered in the request', async () => {
    const test = harness({ transportObjects: [] });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({
      code: 'TRANSPORT_REGISTRATION_UNPROVEN',
      details: { transportRequest: 'DEVK900001', objectName: 'ZNEW', foundEntries: [] }
    });
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.exists()).toBe(true);
    expect(test.workflow.status('creation-1')).toMatchObject({
      status: 'COMPENSATION_FAILED',
      createdObjects: [{ objectName: 'ZNEW', ownershipProven: true, transportRegistration: 'UNPROVEN' }]
    });
  });

  it('reports unknown transport registration when both proof channels fail after a successful gate', async () => {
    const test = harness({
      // 门禁两次 ADT 调用可用（preview + apply），归属证明的第三次调用失败；
      // SQL 通道恒失败 → 证明通道全部不可用 → UNKNOWN。
      transportDetailsFailsAfter: 2,
      sqlRows: () => { throw new Error('datapreview channel unavailable'); }
    });
    await test.workflow.preview(previewInput);

    await expect(test.workflow.apply({
      creationPlanId: 'creation-1', confirmedByUser: true, confirmationMode: 'elicitation'
    })).rejects.toMatchObject({ code: 'TRANSPORT_REGISTRATION_UNKNOWN' });
    expect(test.client.deleteObject).not.toHaveBeenCalled();
    expect(test.exists()).toBe(true);
    expect(test.workflow.status('creation-1')).toMatchObject({
      status: 'COMPENSATION_FAILED',
      createdObjects: [{ objectName: 'ZNEW', transportRegistration: 'UNKNOWN' }]
    });
  });
});
