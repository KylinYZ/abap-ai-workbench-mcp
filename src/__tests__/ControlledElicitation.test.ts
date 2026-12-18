import { strict as assert } from 'node:assert';
import { vi } from 'vitest';
import { RepositoryObjectImportHandlers } from '../handlers/RepositoryObjectImportHandlers.js';
import { TextPoolHandlers } from '../handlers/TextPoolHandlers.js';
import { Ui5WriteHandlers } from '../handlers/Ui5WriteHandlers.js';
import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { ConfirmationRequiredError, createMrtrElicitPort } from '../lib/MrtrElicitation.js';
import { SafeAbapError } from '../safe/errors.js';
import type { RepositoryObjectImportWorkflow } from '../safe/RepositoryObjectImportWorkflow.js';
import type { TextPoolWorkflow } from '../safe/TextPoolWorkflow.js';
import type { Ui5WriteWorkflow } from '../safe/Ui5WriteWorkflow.js';

const planId = 'plan-1';
const applied = { status: 'success', plan: { status: 'APPLIED' } };
const system = { systemHost: 'dev.example.com', client: '100' };
const accept = { confirm: { action: 'accept', content: { decision: 'apply' } } };

type WorkflowStub = { applyConfirmed: (id: string) => Promise<typeof applied> };
type ConfirmationPort = {
  supportsFormElicitation: () => boolean;
  autoApprove?: () => boolean;
  elicitInput: ReturnType<typeof createMrtrElicitPort>;
};

const cases = [
  {
    toolName: 'applyTextPoolChange',
    args: { textPoolPlanId: planId },
    createHandlers: (workflow: WorkflowStub, port: ConfirmationPort) =>
      new TextPoolHandlers(workflow as unknown as TextPoolWorkflow, {
        ...port,
        planSummary: () => ({ program: 'ZPROG', category: 'symbols', newCount: 1, ...system })
      })
  },
  {
    toolName: 'applyUi5Operation',
    args: { ui5WritePlanId: planId },
    createHandlers: (workflow: WorkflowStub, port: ConfirmationPort) =>
      new Ui5WriteHandlers(workflow as unknown as Ui5WriteWorkflow, {
        ...port,
        planSummary: () => ({ kind: 'delete_file', appName: 'ZAPP', filePath: 'index.html', ...system })
      })
  },
  {
    toolName: 'applyRepositoryObjectImport',
    args: { importPlanId: planId },
    createHandlers: (workflow: WorkflowStub, port: ConfirmationPort) =>
      new RepositoryObjectImportHandlers(workflow as unknown as RepositoryObjectImportWorkflow, {
        ...port,
        planSummary: () => ({ packageName: '$IMPORT', objectCount: 1, createCount: 1, updateCount: 0, skipCount: 0, plannedFileCount: 1, restrictedFileCount: 0, ...system })
      })
  }
];

function harness({ toolName, args, createHandlers }: (typeof cases)[number]) {
  const applyConfirmed = vi.fn<WorkflowStub['applyConfirmed']>().mockResolvedValue(applied);

  function request(options: {
    responses?: Record<string, unknown>;
    requestState?: string;
    auto?: boolean;
    supportsForm?: boolean;
    args?: Record<string, unknown>;
  } = {}) {
    const callArgs = options.args ?? args;
    const elicitInput = vi.fn(createMrtrElicitPort(toolName, callArgs, options.responses, options.requestState));
    const handlers = createHandlers({ applyConfirmed }, {
      supportsFormElicitation: () => options.supportsForm ?? true,
      autoApprove: options.auto ? () => true : undefined,
      elicitInput
    });
    return { call: () => handlers.handle(toolName, callArgs), elicitInput };
  }

  async function startNativeConfirmation() {
    const { call, elicitInput } = request();
    const pending = await call().catch((error: unknown) => error);
    assert(pending instanceof ConfirmationRequiredError, `Expected native confirmation, got ${String(pending)}`);
    expect(elicitInput).toHaveBeenCalledTimes(1);
    await expect(elicitInput.mock.results[0].value).rejects.toBe(pending);
    expect(pending.inputRequests).toHaveProperty('confirm');
    expect(pending.requestState).toBeTruthy();
    expect(applyConfirmed).not.toHaveBeenCalled();
    return pending.requestState;
  }

  return { request, startNativeConfirmation, applyConfirmed };
}

describe.each(cases)('$toolName MRTR confirmation', testCase => {
  it('propagates the first-round request and applies on accepted re-entry', async () => {
    const { startNativeConfirmation, request, applyConfirmed } = harness(testCase);
    const requestState = await startNativeConfirmation();

    await expect(request({ responses: accept, requestState }).call()).resolves.toMatchObject({
      structuredContent: { status: 'success', result: applied }
    });
    expect(applyConfirmed).toHaveBeenCalledExactlyOnceWith(planId);
  });

  it.each([
    { action: 'cancel' },
    { action: 'decline' },
    { action: 'accept', content: { decision: 'cancel' } }
  ])('denies MRTR response %j without applying', async response => {
    const { startNativeConfirmation, request, applyConfirmed } = harness(testCase);
    const requestState = await startNativeConfirmation();

    await expect(request({ responses: { confirm: response }, requestState }).call())
      .rejects.toMatchObject({ code: 'POLICY_DENIED', stage: 'confirmation' });
    expect(applyConfirmed).not.toHaveBeenCalled();
  });

  it('applies in auto mode without calling the elicitation port', async () => {
    const { request, applyConfirmed } = harness(testCase);
    const { call, elicitInput } = request({ auto: true, supportsForm: false });

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'success', result: applied } });
    expect(elicitInput).not.toHaveBeenCalled();
    expect(applyConfirmed).toHaveBeenCalledExactlyOnceWith(planId);
  });

  it('preserves missing-plan and unsupported-confirmation errors', async () => {
    const { request, applyConfirmed } = harness(testCase);
    const missingPlan = request({ args: {} });
    const unsupported = request({ supportsForm: false });

    await expect(missingPlan.call()).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(unsupported.call()).rejects.toMatchObject({ code: 'CONFIRMATION_UNSUPPORTED', stage: 'confirmation' });
    expect(missingPlan.elicitInput).not.toHaveBeenCalled();
    expect(unsupported.elicitInput).not.toHaveBeenCalled();
    expect(applyConfirmed).not.toHaveBeenCalled();
  });

  it.each([
    new McpError(ErrorCode.RequestTimeout, 'Timed out.'),
    new SafeAbapError('STATE_DRIFT', 'DRIFT_CHECK', 'The plan is stale.')
  ])('preserves %s from the workflow after acceptance', async error => {
    const { startNativeConfirmation, request, applyConfirmed } = harness(testCase);
    const requestState = await startNativeConfirmation();
    applyConfirmed.mockRejectedValueOnce(error);

    await expect(request({ responses: accept, requestState }).call()).rejects.toBe(error);
    expect(applyConfirmed).toHaveBeenCalledExactlyOnceWith(planId);
  });

  it('wraps unexpected workflow failures without exposing their details', async () => {
    const { startNativeConfirmation, request, applyConfirmed } = harness(testCase);
    const requestState = await startNativeConfirmation();
    applyConfirmed.mockRejectedValueOnce(new Error('unexpected internal detail'));

    await expect(request({ responses: accept, requestState }).call()).rejects.toMatchObject({
      name: 'McpError',
      code: ErrorCode.InternalError,
      message: `MCP error ${ErrorCode.InternalError}: ${testCase.toolName} failed.`
    });
    expect(applyConfirmed).toHaveBeenCalledExactlyOnceWith(planId);
  });
});
