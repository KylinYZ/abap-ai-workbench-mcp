/**
 * 受控对象重命名三件套测试：工作流（plan 冻结/确认/克隆+清理双委托/
 * PARTIAL_RENAME 防御语义/未知终结）、handler 工具面。
 * HTTP、克隆工作流与清理工作流全部 mock，不连接 SAP。
 */
import { ErrorCode } from '../lib/McpErrorCompat.js';
import { RenameControlledWorkflow } from '../safe/RenameControlledWorkflow';
import { RenameControlledHandlers } from '../handlers/RenameControlledHandlers';
import { SafeAbapError } from '../safe/errors';
import { sourceHash } from '../safe/sourceTools.js';
import type { ElicitRequestFormParams, ElicitResult } from '../lib/McpErrorCompat.js';

const PROGRAM_SOURCE = (name: string) => `REPORT ${name.toLowerCase()}.\nWRITE / 'demo'.`;
const CLONE_PREVIEW = { status: 'preview', plan: { clonePlanId: 'CL-1', sourceHash: sourceHash(PROGRAM_SOURCE('zvold')) } };
const CLEANUP_SUCCESS = {
  status: 'success',
  plan: {
    cleanupPlanId: 'CU-1', status: 'COMPLETED', transportDisposition: 'DELETION_ENTRY_VERIFIED',
    stages: [{ stage: 'ABSENCE_VERIFIED', success: true }, { stage: 'TRANSPORT_DELETION_ENTRY_VERIFIED', success: true }]
  }
};

function makeHttp(body: string) {
  return {
    request: jest.fn(async (url: string) => ({
      status: 200,
      body: body.includes('source/main') ? body : body,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    }))
  };
}

describe('RenameControlledWorkflow', () => {
  const policy = {
    systemHost: 'dev.test', client: '300', sapUser: 'DEVUSER', systemRole: 'DEV',
    toolProfile: 'development-workbench', planTtlMs: 15 * 60 * 1000
  };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };

  interface Delegates {
    clonePreview?: jest.Mock; cloneApply?: jest.Mock;
    cleanupPreview?: jest.Mock; cleanupApply?: jest.Mock;
  }

  function makeWorkflow(delegates: Delegates = {}, now?: () => number, ttlMs?: number) {
    const http = makeHttp(PROGRAM_SOURCE('zvold'));
    const clone = {
      preview: delegates.clonePreview ?? jest.fn().mockResolvedValue(CLONE_PREVIEW),
      applyConfirmed: delegates.cloneApply ?? jest.fn().mockResolvedValue({ status: 'success', creation: {} })
    };
    const deleteAndVerify = delegates.cleanupApply ?? jest.fn().mockResolvedValue(CLEANUP_SUCCESS);
    const cleanup = {
      preview: delegates.cleanupPreview ?? jest.fn().mockResolvedValue({ status: 'preview', plan: { cleanupPlanId: 'CU-1' } }),
      apply: jest.fn(async (id: string, verifyLockedSource: () => Promise<void>) => {
        await verifyLockedSource();
        return deleteAndVerify(id);
      }),
      status: jest.fn().mockReturnValue({ status: 'APPLIED' })
    };
    const workflow = new RenameControlledWorkflow({
      http: http as never, clone: clone as never, cleanup: cleanup as never,
      policy: policy as never, audit, now
    }, ttlMs);
    return { workflow, clone, cleanup, http, deleteAndVerify };
  }

  async function previewPlan(workflow: RenameControlledWorkflow) {
    const result = await workflow.preview({
      objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009'
    });
    return (result as { plan: import('../safe/RenameControlledWorkflow').RenameObjectPlanView }).plan;
  }

  it('freezes a preview plan with snapshot identity and zero write-side calls', async () => {
    const { workflow, clone, cleanup } = makeWorkflow();
    const plan = await previewPlan(workflow);
    expect(plan).toMatchObject({
      objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001',
      description: 'Renamed from ZVOLD', declarationChanges: 1
    });
    expect(String(plan.oldObjectUrl)).toBe('/sap/bc/adt/programs/programs/zvold');
    expect(String(plan.payloadHash)).toMatch(/^[a-f0-9]{64}$/);
    expect(clone.preview).not.toHaveBeenCalled();
    expect(cleanup.preview).not.toHaveBeenCalled();
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'RENAME_PREVIEW_CREATED' }));
  });

  it('applies by delegating to the clone workflow first and the cleanup workflow second', async () => {
    const { workflow, clone, cleanup, http, deleteAndVerify } = makeWorkflow();
    const plan = await previewPlan(workflow);
    const applied = await workflow.applyConfirmed(plan.renamePlanId);
    expect(applied.status).toBe('success');
    // 克隆侧收到旧名→新名与冻结描述
    const cloneRequest = clone.preview.mock.calls[0][0] as Record<string, unknown>;
    expect(cloneRequest).toMatchObject({
      objectType: 'PROGRAM', sourceName: 'ZVOLD', targetName: 'ZVNEW',
      packageName: 'Z001', transport: 'S4HK900009', description: 'Renamed from ZVOLD'
    });
    expect(clone.applyConfirmed).toHaveBeenCalledWith('CL-1');
    const cleanupRequest = cleanup.preview.mock.calls[0][0] as Record<string, unknown>;
    expect(cleanupRequest).toEqual({ objectKind: 'PROGRAM', name: 'ZVOLD', transportRequest: 'S4HK900009' });
    expect(cleanup.apply).toHaveBeenCalledWith('CU-1', expect.any(Function));
    expect(http.request).toHaveBeenCalledTimes(2);
    const lockedRead = http.request.mock.invocationCallOrder[1];
    expect(clone.applyConfirmed.mock.invocationCallOrder[0]).toBeLessThan(cleanup.preview.mock.invocationCallOrder[0]);
    expect(cleanup.apply.mock.invocationCallOrder[0]).toBeLessThan(lockedRead);
    expect(lockedRead).toBeLessThan(deleteAndVerify.mock.invocationCallOrder[0]);
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'RENAME_COMPLETED', success: true }));
  });

  it('keeps both objects and reports PARTIAL_RENAME when the cleanup side fails', async () => {
    const { workflow } = makeWorkflow({
      cleanupApply: jest.fn().mockRejectedValue(new Error('delete refused: dependencies exist'))
    });
    const plan = await previewPlan(workflow);
    const applied = await workflow.applyConfirmed(plan.renamePlanId) as Record<string, any>;
    // 防御语义：返回 partial（不抛错），新对象保留旧对象保留，guidance 明确
    expect(applied.status).toBe('partial');
    expect(applied.plan.status).toBe('PARTIAL_RENAME');
    expect(applied.cleanupError).toContain('dependencies exist');
    expect(applied.guidance).toContain('ZVNEW');
    expect(applied.guidance).toContain('manually');
    expect(workflow.status(plan.renamePlanId).status).toBe('PARTIAL_RENAME');
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'RENAME_PARTIAL', success: false }));
  });

  it.each([
    ['partial CTS result', { status: 'partial', plan: { status: 'COMPLETED_WITH_CTS_CHECK_FAILED' }, nextStep: 'Verify CTS.' }],
    ['absence only', { status: 'success', plan: { ...CLEANUP_SUCCESS.plan, status: 'COMPLETED_LOCAL_ABSENCE', transportDisposition: 'NO_TRANSPORT_ENTRY_VERIFIED' } }],
    ['missing absence stage', { status: 'success', plan: { ...CLEANUP_SUCCESS.plan, stages: [] } }],
    ['unsubstantiated success', { status: 'success' }]
  ])('reports PARTIAL_RENAME for %s', async (_label, cleanupResult) => {
    const { workflow, http } = makeWorkflow({ cleanupApply: jest.fn().mockResolvedValue(cleanupResult) });
    const plan = await previewPlan(workflow);
    await expect(workflow.applyConfirmed(plan.renamePlanId)).resolves.toMatchObject({
      status: 'partial', plan: { status: 'PARTIAL_RENAME' }, cleanup: cleanupResult
    });
    expect(http.request).toHaveBeenCalledTimes(2);
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it.each([404, 500])('does not upgrade a cleanup exception based on a subsequent GET %s', async status => {
    const { workflow, http } = makeWorkflow({
      cleanupApply: jest.fn().mockRejectedValue(new SafeAbapError('UNKNOWN_OUTCOME', 'cleanup-delete', 'Deletion outcome is unknown.'))
    });
    const plan = await previewPlan(workflow);
    http.request.mockResolvedValueOnce({ status: 200, body: PROGRAM_SOURCE('zvold'), headers: { 'content-type': 'text/plain' } })
      .mockResolvedValueOnce({ status, body: 'unavailable', headers: { 'content-type': 'text/plain' } });
    await expect(workflow.applyConfirmed(plan.renamePlanId)).resolves.toMatchObject({ status: 'partial' });
    expect(http.request).toHaveBeenCalledTimes(2);
    expect(audit.append).toHaveBeenLastCalledWith(expect.objectContaining({ eventType: 'RENAME_PARTIAL', unknownOutcome: true }));
  });

  it.each([
    ['changed', sourceHash(`${PROGRAM_SOURCE('zvold')}\n* changed`), 'STATE_DRIFT'],
    ['missing', undefined, 'VERIFICATION_FAILED']
  ])('does not create or clean up when the clone preview source hash is %s', async (_label, hash, code) => {
    const { workflow, clone, cleanup } = makeWorkflow({
      clonePreview: jest.fn().mockResolvedValue({ status: 'preview', plan: { clonePlanId: 'CL-1', sourceHash: hash } })
    });
    const plan = await previewPlan(workflow);
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code });
    expect(workflow.status(plan.renamePlanId).status).toBe('FAILED');
    expect(clone.applyConfirmed).not.toHaveBeenCalled();
    expect(cleanup.preview).not.toHaveBeenCalled();
  });

  it.each([
    ['changed source', 200, `${PROGRAM_SOURCE('zvold')}\n* changed`, /source.*changed/i],
    ['unreadable source', 500, '', /HTTP 500/]
  ] as const)('blocks deletion during the locked check for %s', async (_label, status, body, message) => {
    const { workflow, http, cleanup, deleteAndVerify } = makeWorkflow();
    const plan = await previewPlan(workflow);
    http.request.mockResolvedValueOnce({ status, body, headers: { 'content-type': 'text/plain' } });

    await expect(workflow.applyConfirmed(plan.renamePlanId)).resolves.toMatchObject({
      status: 'partial', plan: { status: 'PARTIAL_RENAME' }, cleanupError: expect.stringMatching(message)
    });
    expect(cleanup.apply).toHaveBeenCalledWith('CU-1', expect.any(Function));
    expect(deleteAndVerify).not.toHaveBeenCalled();
  });

  it('expires at the displayed deadline using the preview timestamp', async () => {
    let clock = 100;
    const { workflow, clone } = makeWorkflow({}, () => clock++, 50);
    const plan = await previewPlan(workflow);
    expect(plan.createdAt).toBe(new Date(100).toISOString());
    expect(plan.expiresAt).toBe(new Date(150).toISOString());
    clock = 149;
    expect(workflow.status(plan.renamePlanId).status).toBe('PREVIEWED');
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(workflow.status(plan.renamePlanId).status).toBe('EXPIRED');
    expect(clone.preview).not.toHaveBeenCalled();
  });

  it('terminates with UNKNOWN_OUTCOME when the clone side reports an unknown write', async () => {
    const { workflow } = makeWorkflow({
      cloneApply: jest.fn().mockImplementation(() => {
        throw new SafeAbapError('UNKNOWN_OUTCOME', 'apply', 'The remote write outcome is unknown.');
      })
    });
    const plan = await previewPlan(workflow);
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    // 终态后不可重试；清理侧绝不触碰
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'RENAME_UNKNOWN', unknownOutcome: true }));
  });

  it('marks FAILED and rethrows when the clone side fails deterministically', async () => {
    const { workflow, cleanup } = makeWorkflow({
      cloneApply: jest.fn().mockImplementation(() => {
        throw new SafeAbapError('REMOTE_WRITE_FAILED', 'apply', 'Creation failed.');
      })
    });
    const plan = await previewPlan(workflow);
    await expect(workflow.applyConfirmed(plan.renamePlanId)).rejects.toMatchObject({ code: 'REMOTE_WRITE_FAILED' });
    expect(workflow.status(plan.renamePlanId).status).toBe('FAILED');
    // 创建失败时绝不删除旧对象（旧对象是唯一存活副本）
    expect(cleanup.preview).not.toHaveBeenCalled();
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'RENAME_FAILED', success: false }));
  });

  it('rejects preview inputs: bad type, same names, bad transport, empty source', async () => {
    const { workflow } = makeWorkflow();
    await expect(workflow.preview({ objectType: 'DATABASE_TABLE' as never, oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVOLD', packageName: 'Z001', transport: 'S4HK900009' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'SHORT' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const emptyHttp = makeHttp('');
    const emptyWorkflow = new RenameControlledWorkflow({
      http: emptyHttp as never, clone: makeWorkflow().clone as never, cleanup: makeWorkflow().cleanup as never,
      policy: policy as never, audit
    });
    await expect(emptyWorkflow.preview({ objectType: 'PROGRAM', oldName: 'ZVMISS', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('rejects context-mismatched plan access (replay across profiles)', async () => {
    const mutablePolicy = { ...policy };
    const { workflow } = makeWorkflow();
    (workflow as unknown as { deps: { policy: unknown } }).deps.policy = mutablePolicy;
    const plan = await previewPlan(workflow);
    mutablePolicy.toolProfile = 'development';
    expect(() => workflow.status(plan.renamePlanId)).toThrow(SafeAbapError);
    expect(() => workflow.status(plan.renamePlanId)).toThrow(/different SAP context/);
  });
});

describe('RenameControlledHandlers', () => {
  const policy = {
    systemHost: 'dev.test', client: '300', sapUser: 'DEVUSER', systemRole: 'DEV',
    toolProfile: 'development-workbench', planTtlMs: 15 * 60 * 1000
  };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };

  function makeHandlers(supportsElicitation = true, accept = true) {
    const http = makeHttp(PROGRAM_SOURCE('zvold'));
    const clone = {
      preview: jest.fn().mockResolvedValue(CLONE_PREVIEW),
      applyConfirmed: jest.fn().mockResolvedValue({ status: 'success' })
    };
    const cleanup = {
      preview: jest.fn().mockResolvedValue({ status: 'preview', plan: { cleanupPlanId: 'CU-1' } }),
      apply: jest.fn(async (_id: string, verifyLockedSource: () => Promise<void>) => {
        await verifyLockedSource();
        return CLEANUP_SUCCESS;
      }),
      status: jest.fn().mockReturnValue({ status: 'APPLIED' })
    };
    const workflow = new RenameControlledWorkflow({
      http: http as never, clone: clone as never, cleanup: cleanup as never, policy: policy as never, audit
    });
    const confirmation = {
      supportsFormElicitation: () => supportsElicitation,
      elicitInput: jest.fn(async (_params: ElicitRequestFormParams, _timeout: number): Promise<ElicitResult> =>
        accept ? { action: 'accept', content: { decision: 'apply' } } : { action: 'cancel' })
    };
    return { handlers: new RenameControlledHandlers(workflow, confirmation), confirmation };
  }

  it('exposes exactly three tools with correct annotations (apply is destructive)', () => {
    const { handlers } = makeHandlers();
    const tools = handlers.getTools();
    expect(tools.map(t => t.name)).toEqual(['previewControlledRename', 'applyControlledRename', 'getControlledRenameStatus']);
    expect(tools.find(t => t.name === 'applyControlledRename')?._meta.operationClass).toBe('mutating tenant');
    expect(tools.find(t => t.name === 'applyControlledRename')?.annotations.destructiveHint).toBe(true);
    expect(tools.find(t => t.name === 'previewControlledRename')?._meta.operationClass).toBe('read-only tenant');
    expect(tools.find(t => t.name === 'getControlledRenameStatus')?._meta.operationClass).toBe('local-only');
  });

  it('preview/apply/status roundtrip with confirmation', async () => {
    const { handlers } = makeHandlers();
    const preview = await handlers.handle('previewControlledRename', {
      objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009'
    });
    const planId = (preview as any).structuredContent.result.plan.renamePlanId as string;
    expect(planId).toBeTruthy();
    const applied = await handlers.handle('applyControlledRename', { renamePlanId: planId });
    expect((applied as any).structuredContent.result.status).toBe('success');
    const status = await handlers.handle('getControlledRenameStatus', { renamePlanId: planId });
    expect((status as any).structuredContent.result.status).toBe('SUCCEEDED');
  });

  it('rejects apply without elicitation support or with cancel decision', async () => {
    const unsupported = makeHandlers(false);
    const preview = await unsupported.handlers.handle('previewControlledRename', {
      objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009'
    });
    const planId = (preview as any).structuredContent.result.plan.renamePlanId as string;
    await expect(unsupported.handlers.handle('applyControlledRename', { renamePlanId: planId }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_UNSUPPORTED' });

    const cancelled = makeHandlers(true, false);
    const preview2 = await cancelled.handlers.handle('previewControlledRename', {
      objectType: 'PROGRAM', oldName: 'ZVOLD', newName: 'ZVNEW', packageName: 'Z001', transport: 'S4HK900009'
    });
    const planId2 = (preview2 as any).structuredContent.result.plan.renamePlanId as string;
    await expect(cancelled.handlers.handle('applyControlledRename', { renamePlanId: planId2 }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('requires renamePlanId and rejects unknown tools', async () => {
    const { handlers } = makeHandlers();
    await expect(handlers.handle('applyControlledRename', {})).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(handlers.handle('nopeTool', {})).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
  });
});
