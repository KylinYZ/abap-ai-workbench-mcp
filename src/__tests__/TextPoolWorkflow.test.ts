import { describe, expect, it, vi } from 'vitest';
import { TextPoolWorkflow } from '../safe/TextPoolWorkflow.js';
import type { TextPoolChangeInput, TextPoolElement, TextPoolPlanView } from '../safe/TextPoolWorkflow.js';
import { SafeAbapError } from '../safe/errors.js';
import { SafetyPolicy } from '../safe/SafetyPolicy.js';

type WorkflowDeps = ConstructorParameters<typeof TextPoolWorkflow>[0];

const PROGRAM_URL = '/sap/bc/adt/programs/programs/ztextpool';
const BEFORE = [{ id: '001', text: 'Old text' }];
const DESIRED = [{ id: '001', text: 'New text', maxLength: 60 }, { id: '002', text: 'Second text' }];
const TTL_MS = 60_000;

function fixture(before: TextPoolElement[] = BEFORE, options: { ttlMs?: number; maxEntries?: number } = {}) {
  let now = 0;
  const read = vi.fn<WorkflowDeps['read']>().mockResolvedValue(before);
  const write = vi.fn<WorkflowDeps['write']>().mockResolvedValue(undefined);
  const lock = vi.fn<WorkflowDeps['locks']['lock']>().mockResolvedValue({ LOCK_HANDLE: 'test-handle' });
  const unLock = vi.fn<WorkflowDeps['locks']['unLock']>().mockResolvedValue(undefined);
  const append = vi.fn<WorkflowDeps['audit']['append']>().mockResolvedValue(undefined);
  const policy = new SafetyPolicy({
    sapUrl: 'https://sap.example.test', sapClient: '100', sapUser: 'TEST_USER',
    systemRole: 'DEV', toolProfile: 'focused', planTtlSeconds: '60'
  });
  const workflow = new TextPoolWorkflow(
    { read, write, locks: { lock, unLock }, policy, audit: { append }, now: () => now }, options.ttlMs, options.maxEntries
  );

  return {
    workflow, read, write, lock, unLock, append,
    advanceToExpiry: () => { now = options.ttlMs ?? TTL_MS; },
    async preview(elements: TextPoolElement[] = DESIRED, category: TextPoolChangeInput['category'] = 'symbols') {
      const result = await workflow.preview({ program: 'ztextpool', category, elements, transport: 'devk900001' });
      return result.plan as TextPoolPlanView;
    }
  };
}

describe('TextPoolWorkflow', () => {
  it.each([false, true])('consumes the plan before the first await (sameValue=%s)', async sameValue => {
    const test = fixture();
    const { textPoolPlanId } = await test.preview(sameValue ? BEFORE : DESIRED);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    if (sameValue) {
      test.read.mockImplementationOnce(async () => { await barrier; return BEFORE; });
    } else {
      test.lock.mockImplementationOnce(async () => { await barrier; return { lockHandle: 'test-handle' }; });
      test.read.mockResolvedValueOnce(BEFORE).mockResolvedValueOnce(DESIRED);
    }

    const first = test.workflow.applyConfirmed(textPoolPlanId);
    try {
      expect(test.workflow.status(textPoolPlanId).status).toBe('APPLYING');
      await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
      test.advanceToExpiry();
      expect(test.workflow.status(textPoolPlanId).status).toBe('APPLYING');
      await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    } finally {
      release();
      await first;
    }
    expect(test.workflow.status(textPoolPlanId).status).toBe('SUCCEEDED');
    expect(test.lock).toHaveBeenCalledTimes(sameValue ? 0 : 1);
    expect(test.write).toHaveBeenCalledTimes(sameValue ? 0 : 1);
  });

  it('writes maxLength-only changes and accepts reordered readback with the default length made explicit', async () => {
    const before = [{ id: '001', text: 'First', maxLength: 30 }, { id: '002', text: 'Second', maxLength: 132 }];
    const test = fixture(before);
    const desired = [{ id: '001', text: 'First', maxLength: 60 }, { id: '002', text: 'Second' }];
    const { textPoolPlanId } = await test.preview(desired);
    test.read.mockResolvedValueOnce([...before].reverse())
      .mockResolvedValueOnce([{ id: '002', text: 'Second', maxLength: 132 }, desired[0]]);

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).resolves.toMatchObject({
      status: 'success', sameValue: false, plan: { status: 'SUCCEEDED' }
    });
    expect(test.read.mock.calls).toEqual(Array.from({ length: 3 }, () => ['ZTEXTPOOL', 'symbols']));
    expect(test.lock).toHaveBeenCalledWith(PROGRAM_URL, 'MODIFY');
    expect(test.write).toHaveBeenCalledWith('ZTEXTPOOL', 'symbols', desired, 'test-handle', 'DEVK900001');
    expect(test.unLock).toHaveBeenCalledWith(PROGRAM_URL, 'test-handle');
    const [, driftRead, readback] = test.read.mock.invocationCallOrder;
    expect(test.lock.mock.invocationCallOrder[0]).toBeLessThan(driftRead);
    expect(driftRead).toBeLessThan(test.write.mock.invocationCallOrder[0]);
    expect(test.write.mock.invocationCallOrder[0]).toBeLessThan(readback);
    expect(readback).toBeLessThan(test.unLock.mock.invocationCallOrder[0]);
  });

  it.each([false, true])('rejects maxLength drift before any write (sameValue=%s)', async sameValue => {
    const test = fixture();
    const { textPoolPlanId } = await test.preview(sameValue ? BEFORE : DESIRED);
    test.read.mockResolvedValueOnce([{ ...BEFORE[0], maxLength: 60 }]);

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(test.write).not.toHaveBeenCalled();
    expect(test.lock).toHaveBeenCalledTimes(sameValue ? 0 : 1);
    expect(test.unLock).toHaveBeenCalledTimes(sameValue ? 0 : 1);
    test.advanceToExpiry();
    expect(test.workflow.status(textPoolPlanId).status).toBe('FAILED');
    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it('rechecks current values without locking and treats an omitted symbol length as 132', async () => {
    const test = fixture([{ ...BEFORE[0], maxLength: 132 }]);
    const { textPoolPlanId } = await test.preview(BEFORE);
    test.read.mockResolvedValueOnce(BEFORE);

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).resolves.toMatchObject({ status: 'success', sameValue: true });
    expect(test.read).toHaveBeenCalledTimes(2);
    expect(test.lock).not.toHaveBeenCalled();
    expect(test.write).not.toHaveBeenCalled();
    expect(test.unLock).not.toHaveBeenCalled();
    expect(test.append).toHaveBeenLastCalledWith(expect.objectContaining({ eventType: 'TEXT_POOL_SAME_VALUE', success: true }));
  });

  it('ignores maxLength for selections', async () => {
    const test = fixture([{ id: 'P_NAME', text: 'Name', maxLength: 30 }]);
    const { textPoolPlanId } = await test.preview([{ id: 'P_NAME', text: 'Name' }], 'selections');
    await expect(test.workflow.applyConfirmed(textPoolPlanId)).resolves.toMatchObject({ sameValue: true });
    expect(test.lock).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'extra row', after: [...DESIRED, { id: '003', text: 'Unexpected' }] },
    { name: 'missing row', after: [DESIRED[0]] },
    { name: 'duplicate row', after: [DESIRED[0], DESIRED[0]] },
    { name: 'different text', after: [{ ...DESIRED[0], text: 'new text' }, DESIRED[1]] },
    { name: 'different symbol length', after: [{ ...DESIRED[0], maxLength: 61 }, DESIRED[1]] },
    { name: 'old row left after clearing the pool', after: BEFORE, desired: [] }
  ])('fails full readback for $name', async ({ after, desired }) => {
    const test = fixture();
    const { textPoolPlanId } = await test.preview(desired);
    test.read.mockResolvedValueOnce(BEFORE).mockResolvedValueOnce(after);

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
    expect(test.workflow.status(textPoolPlanId).status).toBe('FAILED');
    expect(test.write).toHaveBeenCalledTimes(1);
    expect(test.unLock).toHaveBeenCalledTimes(1);
  });

  it.each(['lock rejection', 'missing handle', 'pre-write read rejection'])('records %s as a failure before write', async step => {
    const test = fixture();
    const { textPoolPlanId } = await test.preview();
    if (step === 'lock rejection') test.lock.mockRejectedValueOnce(new Error('mock lock rejection'));
    if (step === 'missing handle') test.lock.mockResolvedValueOnce({});
    if (step === 'pre-write read rejection') test.read.mockRejectedValueOnce(new Error('mock read rejection'));

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({
      code: step === 'pre-write read rejection' ? 'PLAN_NOT_EXECUTABLE' : 'LOCK_FAILED'
    });
    expect(test.write).not.toHaveBeenCalled();
    expect(test.unLock).toHaveBeenCalledTimes(step === 'pre-write read rejection' ? 1 : 0);
    expect(test.workflow.status(textPoolPlanId).status).toBe('FAILED');
    expect(test.append).toHaveBeenLastCalledWith(expect.objectContaining({ eventType: 'TEXT_POOL_FAILED', success: false }));
  });

  it.each(['write', 'readback'])('retains an unknown outcome after an error during %s and prevents replay', async step => {
    const test = fixture(BEFORE, { maxEntries: 1 });
    const { textPoolPlanId } = await test.preview();
    if (step === 'write') test.write.mockRejectedValueOnce(new Error('mock connection loss'));
    else test.read.mockResolvedValueOnce(BEFORE)
      .mockRejectedValueOnce(new SafeAbapError('VERIFICATION_FAILED', 'remote-read', 'mock read failure'));

    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', stage: step });
    test.advanceToExpiry();
    expect(test.workflow.status(textPoolPlanId).status).toBe('UNKNOWN_OUTCOME');
    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.write).toHaveBeenCalledTimes(1);
    expect(test.unLock).toHaveBeenCalledTimes(1);
    expect(test.append).toHaveBeenLastCalledWith(expect.objectContaining({ eventType: 'TEXT_POOL_UNKNOWN', unknownOutcome: true }));
    await expect(test.preview()).rejects.toMatchObject({ code: 'PLAN_CAPACITY_FULL' });
    expect(test.workflow.status(textPoolPlanId).status).toBe('UNKNOWN_OUTCOME');
  });

  it.each([false, true])('expires an unused preview at its deadline (status checked first=%s)', async statusFirst => {
    const test = fixture();
    const { textPoolPlanId, expiresAt } = await test.preview();
    expect(expiresAt).toBe(new Date(TTL_MS).toISOString());
    test.advanceToExpiry();
    if (statusFirst) expect(test.workflow.status(textPoolPlanId).status).toBe('EXPIRED');
    await expect(test.workflow.applyConfirmed(textPoolPlanId)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(test.workflow.status(textPoolPlanId).status).toBe('EXPIRED');
    expect(test.read).toHaveBeenCalledTimes(1);
    expect(test.lock).not.toHaveBeenCalled();
    expect(test.write).not.toHaveBeenCalled();
  });

  it('uses an explicit TTL and allows the store to evict an expired preview to make room', async () => {
    const ttlMs = TTL_MS / 2;
    const test = fixture(BEFORE, { ttlMs, maxEntries: 1 });
    const first = await test.preview();
    expect(first.expiresAt).toBe(new Date(ttlMs).toISOString());
    await expect(test.preview()).rejects.toMatchObject({ code: 'PLAN_CAPACITY_FULL' });

    test.advanceToExpiry();
    const second = await test.preview();
    expect(test.workflow.status(second.textPoolPlanId).status).toBe('PREVIEWED');
    expect(() => test.workflow.status(first.textPoolPlanId)).toThrow(expect.objectContaining({ code: 'PLAN_NOT_FOUND' }));
  });

  it('isolates the preview baseline and confirmed payload from mutable snapshots', async () => {
    const before = [{ id: '001', text: 'Original' }];
    const test = fixture(before);
    const view = await test.preview();
    before[0].text = 'Concurrent change';
    view.oldElements[0].text = before[0].text;
    test.workflow.status(view.textPoolPlanId).newElements[0].text = 'Unconfirmed change';

    expect(test.workflow.status(view.textPoolPlanId)).toMatchObject({
      oldElements: [{ id: '001', text: 'Original' }], newElements: DESIRED
    });
    await expect(test.workflow.applyConfirmed(view.textPoolPlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(test.write).not.toHaveBeenCalled();
  });
});
