import { ErrorCode, McpError, type ElicitResult } from '../lib/McpErrorCompat.js';
import { ConfirmationRequiredError, createMrtrElicitPort } from '../lib/MrtrElicitation.js';
import { DebugConfirmation } from '../safe/DebugConfirmation';
import { DebugOperationPlanStore } from '../safe/DebugOperationPlanStore';

describe('DebugConfirmation', () => {
  const plan = {
    debugOperationPlanId: 'plan-1',
    createdAt: '2026-08-14T00:00:00.000Z',
    expiresAt: '2099-08-14T00:15:00.000Z',
    status: 'PREVIEWED',
    systemHost: 'dev.example.com',
    client: '100',
    targetUser: 'DEVUSER',
    operation: { kind: 'ATTACH', debuggeeId: 'debuggee-1' },
    operationHash: 'hash',
    summary: 'Attach debuggee-1',
    risk: 'Controls a live debuggee'
  };

  it('applies only after native acceptance', async () => {
    const workflow = { status: jest.fn().mockReturnValue(plan) };
    const applyConfirmed = jest.fn().mockResolvedValue({ status: 'success' });
    const confirmation = new DebugConfirmation(workflow as never, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'apply' } }),
      applyConfirmed
    });
    await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).resolves.toEqual({ status: 'success' });
    expect(applyConfirmed).toHaveBeenCalledWith({ debugOperationPlanId: 'plan-1', confirmedByUser: true });
  });

  it.each([
    { action: 'cancel' },
    { action: 'cancel', content: { decision: 'apply' } },
    { action: 'decline', content: { decision: 'apply' } },
    { action: 'accept', content: { decision: 'cancel' } },
    { action: 'accept', content: {} },
    { action: 'accept' },
    { action: 'accept', content: { decision: 'APPLY' } },
    { action: 'accept', content: { decision: true } }
  ])('does not consume a plan when confirmation is declined', async result => {
    const workflow = { status: jest.fn().mockReturnValue(plan) };
    const applyConfirmed = jest.fn();
    const confirmation = new DebugConfirmation(workflow as never, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockResolvedValue(result),
      applyConfirmed
    });
    await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).resolves.toMatchObject({ status: 'confirmation_declined' });
    expect(applyConfirmed).not.toHaveBeenCalled();
  });

  it('treats native confirmation timeout as a decline', async () => {
    const workflow = { status: jest.fn().mockReturnValue(plan) };
    const applyConfirmed = jest.fn();
    const confirmation = new DebugConfirmation(workflow as never, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockRejectedValue(new McpError(ErrorCode.RequestTimeout, 'timeout')),
      applyConfirmed
    });
    await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).resolves.toMatchObject({ status: 'confirmation_declined' });
    expect(applyConfirmed).not.toHaveBeenCalled();
  });

  describe('confirmation waiting deadlines', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it.each(['OPERATION', 'VARIABLE', 'AUTHORIZATION'] as const)(
      'ignores late acceptance and rejection after a bounded %s confirmation',
      async kind => {
        const planView = {
          ...plan, expiresAt: new Date(Date.now() + 200).toISOString(),
          operation: { kind: kind === 'VARIABLE' ? 'SET_VARIABLE' : 'ATTACH' }
        };
        const workflow = {
          status: jest.fn().mockReturnValue(planView),
          currentAttach: jest.fn().mockReturnValue({ processId: 'process-1' })
        };
        const applyConfirmed = jest.fn();
        const authorizeConfirmed = jest.fn();
        let accept!: (result: ElicitResult) => void;
        let reject!: (error: Error) => void;
        const elicitInput = jest.fn().mockImplementation(() => new Promise<ElicitResult>((resolve, fail) => {
          accept = resolve;
          reject = fail;
        }));
        const confirmation = new DebugConfirmation(workflow as never, {
          supportsFormElicitation: () => true, elicitInput, applyConfirmed, authorizeConfirmed
        });
        const waiting = kind === 'AUTHORIZATION'
          ? confirmation.confirmAndAuthorize('DEVUSER', 'debuggee-1')
          : confirmation.confirmAndApply('plan-1', kind);
        const timeoutMs = kind === 'AUTHORIZATION' ? 15 * 60 * 1000 : 200;
        expect(elicitInput.mock.calls[0][1]).toBe(timeoutMs);
        await jest.advanceTimersByTimeAsync(timeoutMs);
        await expect(waiting).resolves.toMatchObject({ status: 'confirmation_declined' });
        expect(jest.getTimerCount()).toBe(0);
        accept({ action: 'accept', content: { decision: 'apply' } });
        await Promise.resolve();
        expect(applyConfirmed).not.toHaveBeenCalled();
        expect(authorizeConfirmed).not.toHaveBeenCalled();
        expect(planView.status).toBe('PREVIEWED');

        // A separate timed-out port can reject later without an unhandled rejection.
        const second = confirmation.confirmAndAuthorize('DEVUSER', 'debuggee-1');
        await jest.advanceTimersByTimeAsync(15 * 60 * 1000);
        await expect(second).resolves.toMatchObject({ status: 'confirmation_declined' });
        reject(new Error('late transport failure'));
        await Promise.resolve();
        expect(authorizeConfirmed).not.toHaveBeenCalled();
      }
    );

    it('clears the deadline after acceptance and preserves dispatched APPLYING work', async () => {
      const context = { systemHost: plan.systemHost, client: plan.client, targetUser: plan.targetUser };
      const store = new DebugOperationPlanStore(200, () => Date.now(), () => 'plan-1');
      store.create({
        ...context, operation: { kind: 'ATTACH', debuggingMode: 'user', targetUser: 'DEVUSER', debuggeeId: 'debuggee-1' },
        summary: plan.summary, risk: plan.risk
      });
      let complete!: (value: Record<string, unknown>) => void;
      const applyConfirmed = jest.fn().mockImplementation(() => {
        store.beginApply('plan-1', context);
        return new Promise<Record<string, unknown>>(resolve => { complete = resolve; });
      });
      const confirmation = new DebugConfirmation({ status: (id: string) => store.view(id) } as never, {
        supportsFormElicitation: () => true,
        elicitInput: jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'apply' } }),
        applyConfirmed
      });
      const running = confirmation.confirmAndApply('plan-1', 'OPERATION');
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(store.view('plan-1').status).toBe('APPLYING');
      await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).rejects.toMatchObject({
        code: 'PLAN_ALREADY_CONSUMED'
      });
      expect(applyConfirmed).toHaveBeenCalledTimes(1);
      store.setStatus('plan-1', 'APPLIED');
      complete({ status: 'success' });
      await expect(running).resolves.toEqual({ status: 'success' });
    });

    it('passes MRTR input requests through immediately and rejects a reply after plan expiry', async () => {
      const context = { systemHost: plan.systemHost, client: plan.client, targetUser: plan.targetUser };
      const store = new DebugOperationPlanStore(200, () => Date.now(), () => 'plan-1');
      store.create({
        ...context, operation: { kind: 'ATTACH', debuggingMode: 'user', targetUser: 'DEVUSER', debuggeeId: 'debuggee-1' },
        summary: plan.summary, risk: plan.risk
      });
      const args = { debugOperationPlanId: 'plan-1' };
      const applyConfirmed = jest.fn();
      const workflow = { status: (id: string) => store.view(id) };
      const confirmation = new DebugConfirmation(workflow as never, {
        supportsFormElicitation: () => true,
        elicitInput: createMrtrElicitPort('applyDebugOperation', args, undefined, undefined),
        applyConfirmed
      });
      const pending = await confirmation.confirmAndApply('plan-1', 'OPERATION').catch(error => error);
      expect(pending).toBeInstanceOf(ConfirmationRequiredError);
      expect(store.view('plan-1').status).toBe('PREVIEWED');
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(200);
      const resumed = new DebugConfirmation(workflow as never, {
        supportsFormElicitation: () => true,
        elicitInput: createMrtrElicitPort('applyDebugOperation', args, {
          confirm: { action: 'accept', content: { decision: 'apply' } }
        }, pending.requestState),
        applyConfirmed
      });
      await expect(resumed.confirmAndApply('plan-1', 'OPERATION')).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
      expect(applyConfirmed).not.toHaveBeenCalled();
    });

    it.each(['apply', 'cancel', 'invalid'])('validates an MRTR reentry decision of %s against the live plan', async decision => {
      const context = { systemHost: plan.systemHost, client: plan.client, targetUser: plan.targetUser };
      const store = new DebugOperationPlanStore(200, () => Date.now(), () => 'plan-1');
      store.create({
        ...context, operation: { kind: 'ATTACH', debuggingMode: 'user', targetUser: 'DEVUSER', debuggeeId: 'debuggee-1' },
        summary: plan.summary, risk: plan.risk
      });
      const args = { debugOperationPlanId: 'plan-1' };
      const workflow = { status: (id: string) => store.view(id) };
      const applyConfirmed = jest.fn().mockImplementation(async () => {
        store.beginApply('plan-1', context);
        store.setStatus('plan-1', 'APPLIED');
        return { status: 'success' };
      });
      const initial = new DebugConfirmation(workflow as never, {
        supportsFormElicitation: () => true,
        elicitInput: createMrtrElicitPort('applyDebugOperation', args, undefined, undefined),
        applyConfirmed
      });
      const pending = await initial.confirmAndApply('plan-1', 'OPERATION').catch(error => error);
      expect(pending).toBeInstanceOf(ConfirmationRequiredError);
      const resumed = new DebugConfirmation(workflow as never, {
        supportsFormElicitation: () => true,
        elicitInput: createMrtrElicitPort('applyDebugOperation', args, {
          confirm: { action: 'accept', content: { decision } }
        }, pending.requestState),
        applyConfirmed
      });
      await expect(resumed.confirmAndApply('plan-1', 'OPERATION')).resolves.toMatchObject({
        status: decision === 'apply' ? 'success' : 'confirmation_declined'
      });
      expect(applyConfirmed).toHaveBeenCalledTimes(decision === 'apply' ? 1 : 0);
      expect(jest.getTimerCount()).toBe(0);
      if (decision === 'apply') {
        await expect(resumed.confirmAndApply('plan-1', 'OPERATION')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
      }
    });
  });

  it('uses a client-compatible enum decision schema and keeps the apply value', async () => {
    const elicitInput = jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'apply' } });
    const confirmation = new DebugConfirmation({ status: jest.fn().mockReturnValue(plan) } as never, {
      supportsFormElicitation: () => true,
      elicitInput,
      applyConfirmed: jest.fn().mockResolvedValue({ status: 'success' })
    });
    await confirmation.confirmAndApply('plan-1', 'OPERATION');
    const schema = elicitInput.mock.calls[0][0].requestedSchema;
    expect(schema.properties.decision).toMatchObject({
      enum: ['apply', 'cancel'], description: expect.stringContaining('执行调试操作')
    });
    expect(schema.required).toEqual(['decision']);
    expect(schema.properties.decision.oneOf).toBeUndefined();
  });

  it.each([
    { action: 'accept', content: { decision: 'apply' } },
    { action: 'accept', content: { decision: 'cancel' } },
    { action: 'cancel', content: { decision: 'apply' } },
    { action: 'decline', content: { decision: 'apply' } },
    { action: 'accept', content: {} },
    { action: 'accept', content: { decision: 'APPLY' } }
  ])('validates authorization decisions using the same enum schema: %p', async result => {
    const elicitInput = jest.fn().mockResolvedValue(result);
    const authorizeConfirmed = jest.fn().mockResolvedValue({ status: 'authorized' });
    const confirmation = new DebugConfirmation({
      currentAttach: jest.fn().mockReturnValue({ processId: 'process-1' })
    } as never, { supportsFormElicitation: () => true, elicitInput, authorizeConfirmed });
    const authorized = result.action === 'accept' && result.content.decision === 'apply';
    await expect(confirmation.confirmAndAuthorize('DEVUSER', 'debuggee-1')).resolves.toMatchObject({
      status: authorized ? 'authorized' : 'confirmation_declined'
    });
    expect(authorizeConfirmed).toHaveBeenCalledTimes(authorized ? 1 : 0);
    expect(elicitInput.mock.calls[0][0].requestedSchema.properties.decision).toEqual({
      type: 'string', title: '请选择操作',
      description: expect.stringContaining('授权 15 分钟调试控制'), enum: ['apply', 'cancel']
    });
  });

  it('fails closed without form elicitation and offers no text fallback', async () => {
    const confirmation = new DebugConfirmation({ status: jest.fn().mockReturnValue(plan) } as never, {
      supportsFormElicitation: () => false,
      elicitInput: jest.fn()
    });
    await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).rejects.toThrow('text confirmation fallback is not supported');
  });

  it('keeps variable plans on the dedicated apply tool', async () => {
    const confirmation = new DebugConfirmation({
      status: jest.fn().mockReturnValue({ ...plan, operation: { kind: 'SET_VARIABLE' } })
    } as never, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn()
    });
    await expect(confirmation.confirmAndApply('plan-1', 'OPERATION')).rejects.toThrow('applyDebugVariableChange');
  });
});
