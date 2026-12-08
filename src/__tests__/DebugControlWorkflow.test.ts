import { DebugControlWorkflow } from '../safe/DebugControlWorkflow';
import { DebugOperationPlanStore } from '../safe/DebugOperationPlanStore';
import { DebugSessionAuthorizationStore } from '../safe/DebugSessionAuthorizationStore';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import { DebugListenerRequestError } from '../adt/api/debugger';
import { AdtErrorException } from '../adt/AdtException';

describe('DebugControlWorkflow', () => {
  function setup(overrides: Record<string, jest.Mock> = {}) {
    let nextId = 1;
    const stack = {
      isRfc: false,
      isSameSystem: true,
      serverName: 'server-1',
      debugCursorStackIndex: 0,
      stack: [{
        programName: 'ZTEST',
        includeName: 'ZTEST',
        line: 10,
        eventType: 'REPORT',
        eventName: 'START-OF-SELECTION',
        stackPosition: 0,
        systemProgram: false,
        uri: {}
      }]
    };
    const variable = {
      ID: 'LV_VALUE',
      NAME: 'LV_VALUE',
      VALUE: 'OLD',
      READ_ONLY: '',
      DECLARED_TYPE_NAME: 'STRING',
      ACTUAL_TYPE_NAME: 'STRING',
      KIND: '',
      INSTANTIATION_KIND: '',
      ACCESS_KIND: '',
      META_TYPE: 'string',
      PARAMETER_KIND: '',
      HEX_VALUE: '',
      TECHNICAL_TYPE: '',
      LENGTH: 3,
      TABLE_BODY: '',
      TABLE_LINES: 0,
      IS_VALUE_INCOMPLETE: '',
      IS_EXCEPTION: '',
      INHERITANCE_LEVEL: 0,
      INHERITANCE_CLASS: ''
    };
    const attach = {
      debugSessionId: 'debug-session-1',
      debuggeeSessionId: 'debuggee-session-1',
      serverName: 'server-1',
      processId: 123,
      isDebuggeeChanged: false
    };
    const client = {
      debuggerListeners: jest.fn().mockResolvedValue(undefined),
      debuggerListen: jest.fn().mockResolvedValue(undefined),
      debuggerDeleteListener: jest.fn().mockResolvedValue(undefined),
      debuggerSetBreakpoints: jest.fn().mockResolvedValue([]),
      debuggerDeleteBreakpoints: jest.fn().mockResolvedValue(undefined),
      debuggerAttach: jest.fn().mockResolvedValue(attach),
      debuggerSaveSettings: jest.fn().mockResolvedValue({}),
      debuggerStackTrace: jest.fn().mockResolvedValue(stack),
      debuggerVariables: jest.fn().mockResolvedValue([variable]),
      debuggerChildVariables: jest.fn().mockResolvedValue({ hierarchies: [], variables: [] }),
      debuggerStep: jest.fn().mockResolvedValue({ ...attach, isDebuggeeChanged: false, settings: {} }),
      debuggerGoToStack: jest.fn().mockResolvedValue(undefined),
      debuggerSetVariableValue: jest.fn().mockResolvedValue('OK'),
      ...overrides
    };
    const policy = new SafetyPolicy({
      sapUrl: 'https://dev.example.com:44300',
      sapClient: '100',
      sapUser: 'DEVUSER',
      systemRole: 'DEV',
      allowedHosts: 'dev.example.com',
      allowedClients: '100',
      allowedNamespaces: 'Z',
      auditPath: 'C:\\audit',
      toolProfile: 'development'
    });
    const audit = { append: jest.fn().mockResolvedValue(undefined) };
    const workflow = new DebugControlWorkflow(
      client as never,
      policy,
      new DebugOperationPlanStore(900_000, () => 1_000, () => `plan-${nextId++}`),
      new DebugSessionAuthorizationStore(900_000, () => 1_000, () => `auth-${nextId++}`),
      audit
    );
    return { workflow, client, audit, stack, variable };
  }

  async function attachAndAuthorize(workflow: DebugControlWorkflow, debuggeeId = 'debuggee-1') {
    const preview = await workflow.previewOperation({
      operation: { kind: 'ATTACH', debuggingMode: 'user', debuggeeId, targetUser: 'DEVUSER' }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true });
    const authorized = await workflow.authorizeConfirmed('DEVUSER', debuggeeId);
    return (authorized.authorization as { authorizationId: string }).authorizationId;
  }

  it('maps a confirmed listener plan to one low-level call', async () => {
    const { workflow, client } = setup();
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER',
        debuggingMode: 'user',
        terminalId: 'terminal-1',
        ideId: 'ide-1',
        targetUser: 'devuser',
        checkConflict: true
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .resolves.toMatchObject({ status: 'success' });
    expect(client.debuggerListen).toHaveBeenCalledTimes(1);
    expect(client.debuggerListen).toHaveBeenCalledWith('user', 'terminal-1', 'ide-1', 'DEVUSER', true, undefined);
  });

  it('executes one authorized command and rereads the stack', async () => {
    const { workflow, client } = setup();
    const authorizationId = await attachAndAuthorize(workflow);
    client.debuggerStackTrace.mockClear();

    await expect(workflow.executeCommand({
      authorizationId,
      targetUser: 'DEVUSER',
      command: { command: 'stepInto' }
    })).resolves.toMatchObject({ status: 'success', authorizationRevoked: false });
    expect(client.debuggerStep).toHaveBeenCalledTimes(1);
    expect(client.debuggerStep).toHaveBeenCalledWith('stepInto');
    expect(client.debuggerStackTrace).toHaveBeenCalledTimes(1);
  });

  it('keeps jump and terminate out of the ordinary command path', async () => {
    const { workflow, client } = setup();
    const authorizationId = await attachAndAuthorize(workflow);
    await expect(workflow.executeCommand({
      authorizationId,
      targetUser: 'DEVUSER',
      command: { command: 'stepJumpToLine', url: '/source#42' } as never
    })).rejects.toThrow('separate preview');
    expect(client.debuggerStep).not.toHaveBeenCalled();
  });

  it('treats SAP debuggeeEnded as a successful completed continue', async () => {
    const ended = AdtErrorException.create(
      500,
      { 'com.sap.adt.communicationFramework.subType': 'debuggeeEnded' },
      '',
      'Debuggee ended'
    );
    const { workflow, client, audit } = setup({ debuggerStep: jest.fn().mockRejectedValue(ended) });
    const authorizationId = await attachAndAuthorize(workflow);

    await expect(workflow.executeCommand({
      authorizationId,
      targetUser: 'DEVUSER',
      command: { command: 'stepContinue' }
    })).resolves.toMatchObject({
      status: 'success',
      paused: false,
      debuggeeEnded: true,
      authorizationRevoked: true
    });
    expect(client.debuggerStackTrace).toHaveBeenCalledTimes(1);
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'DEBUG_COMMAND_EXECUTED',
      resultSummary: 'debuggeeEnded;authorizationRevoked=true'
    }));
  });

  it('executes a separately previewed jump and rereads the stack', async () => {
    const { workflow, client } = setup();
    const authorizationId = await attachAndAuthorize(workflow);
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'JUMP_TO_LINE',
        targetUser: 'DEVUSER',
        authorizationId,
        debuggeeId: 'debuggee-1',
        url: '/source#42'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true });
    expect(client.debuggerStep).toHaveBeenCalledWith('stepJumpToLine', '/source#42');
    expect(client.debuggerStackTrace).toHaveBeenCalled();
  });

  it('rejects variable drift before changing runtime state', async () => {
    const changedVariable = { ...setup().variable, VALUE: 'CHANGED' };
    const variables = jest.fn()
      .mockResolvedValueOnce([setup().variable])
      .mockResolvedValueOnce([changedVariable]);
    const { workflow, client } = setup({ debuggerVariables: variables });
    const authorizationId = await attachAndAuthorize(workflow);
    const preview = await workflow.previewVariableChange({
      authorizationId,
      targetUser: 'DEVUSER',
      variableName: 'LV_VALUE',
      newValue: 'NEW'
    });
    const plan = preview.plan as { debugOperationPlanId: string };

    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .rejects.toThrow('changed after preview');
    expect(client.debuggerSetVariableValue).not.toHaveBeenCalled();
  });

  it('does not retry an uncertain remote operation and only reads recovery state', async () => {
    const listen = jest.fn().mockRejectedValue(new Error('request timeout'));
    const { workflow, client } = setup({ debuggerListen: listen });
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER',
        debuggingMode: 'user',
        terminalId: 'terminal-1',
        ideId: 'ide-1',
        targetUser: 'DEVUSER'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .resolves.toMatchObject({ status: 'remote_result_unknown', retryPerformed: false });
    expect(listen).toHaveBeenCalledTimes(1);
    expect(client.debuggerListeners).toHaveBeenCalledTimes(1);
  });

  it('reports a bounded CREATE_LISTENER SAP failure without retrying or asserting 751 support', async () => {
    const remoteError = Object.assign(new Error('出现异常 password=secret https://internal-host/user'), {
      response: { status: 500, body: '<exception>private backend details</exception>' }
    });
    const listen = jest.fn().mockRejectedValue(new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', remoteError));
    const { workflow, client } = setup({ debuggerListen: listen });
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER',
        debuggingMode: 'terminal',
        terminalId: 'terminal-1',
        ideId: 'ide-1',
        targetUser: 'DEVUSER'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };

    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .rejects.toThrow('CREATE_LISTENER failed during DEBUG_LISTENER_REQUEST (HTTP_ERROR)');
    expect(listen).toHaveBeenCalledTimes(1);
    expect(client.debuggerListeners).not.toHaveBeenCalled();

    const view = workflow.status(plan.debugOperationPlanId);
    expect(view.status).toBe('FAILED');
    expect(view.primaryError?.stage).toBe('DEBUG_LISTENER_REQUEST');
    expect(view.primaryError?.details?.diagnostic).toMatchObject({
      endpoint: '/sap/bc/adt/debugger/listeners',
      method: 'POST',
      debuggingMode: 'terminal',
      category: 'HTTP_ERROR',
      httpStatus: 500
    });
    const serialized = JSON.stringify(view.primaryError);
    for (const sensitive of ['secret', 'internal-host', 'private backend details', '出现异常']) {
      expect(serialized).not.toContain(sensitive);
    }
  });

  it('distinguishes listener input rejection from SAP execution failure', async () => {
    const { workflow, client } = setup();
    await expect(workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER',
        debuggingMode: 'external',
        terminalId: 'terminal-1',
        ideId: 'ide-1',
        targetUser: 'DEVUSER'
      }
    })).rejects.toMatchObject({
      code: 'VERIFY_FAILED',
      stage: 'debug-input',
      details: { diagnostic: { stage: 'debug-input', operation: 'CREATE_LISTENER', category: 'PARAMETER_REJECTED' } }
    });
    expect(client.debuggerListen).not.toHaveBeenCalled();
  });

  it('retains listener request evidence in UNKNOWN plans when recovery also fails', async () => {
    const cause = Object.assign(new Error('timeout password=secret'), { code: 'ETIMEDOUT', response: { status: 504 } });
    const listen = jest.fn().mockRejectedValue(new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', cause));
    const { workflow, client } = setup({
      debuggerListen: listen,
      debuggerListeners: jest.fn().mockRejectedValue(new Error('listener read unavailable'))
    });
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER', debuggingMode: 'user',
        terminalId: 'terminal-1', ideId: 'ide-1', targetUser: 'DEVUSER'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    const result = await workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true });
    expect(result).toMatchObject({
      status: 'remote_result_unknown', retryPerformed: false,
      plan: { status: 'UNKNOWN', primaryError: {
        code: 'REMOTE_RESULT_UNKNOWN', stage: 'DEBUG_LISTENER_REQUEST',
        details: { diagnostic: {
          operation: 'CREATE_LISTENER', endpoint: '/sap/bc/adt/debugger/listeners',
          category: 'TIMEOUT', backendCode: 'ETIMEDOUT', httpStatus: 504
        } }
      } },
      recoveryState: { listenerStateError: 'listener read unavailable' }
    });
    expect(workflow.status(plan.debugOperationPlanId).primaryError).toEqual(
      (result.plan as Record<string, unknown>).primaryError
    );
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(listen).toHaveBeenCalledTimes(1);
    expect(client.debuggerDeleteListener).not.toHaveBeenCalled();
  });

  it('keeps response parsing failures UNKNOWN and reads recovery state without replay', async () => {
    const { workflow, client } = setup({
      debuggerListen: jest.fn().mockRejectedValue(new DebugListenerRequestError(
        'DEBUG_LISTENER_RESPONSE_PARSE', new Error('malformed backend data')
      ))
    });
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER', debuggingMode: 'user',
        terminalId: 'terminal-1', ideId: 'ide-1', targetUser: 'DEVUSER'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .resolves.toMatchObject({
        status: 'remote_result_unknown', retryPerformed: false,
        plan: { status: 'UNKNOWN', primaryError: {
          code: 'REMOTE_RESULT_UNKNOWN', stage: 'DEBUG_LISTENER_RESPONSE_PARSE',
          details: { diagnostic: {
            stage: 'DEBUG_LISTENER_RESPONSE_PARSE', operation: 'CREATE_LISTENER',
            endpoint: '/sap/bc/adt/debugger/listeners'
          } }
        } }
      });
    expect(workflow.status(plan.debugOperationPlanId).status).toBe('UNKNOWN');
    expect(client.debuggerListeners).toHaveBeenCalledTimes(1);
    expect(client.debuggerStackTrace).toHaveBeenCalledTimes(1);
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .rejects.toThrow();
    expect(client.debuggerListen).toHaveBeenCalledTimes(1);
    expect(client.debuggerDeleteListener).not.toHaveBeenCalled();
  });

  it.each([408, 504])('keeps typed HTTP %i listener timeouts UNKNOWN without relying on message text', async (status) => {
    const cause = Object.assign(new Error('出现异常'), { response: { status } });
    const { workflow, client } = setup({
      debuggerListen: jest.fn().mockRejectedValue(new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', cause))
    });
    const preview = await workflow.previewOperation({
      operation: {
        kind: 'CREATE_LISTENER', debuggingMode: 'user',
        terminalId: 'terminal-1', ideId: 'ide-1', targetUser: 'DEVUSER'
      }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .resolves.toMatchObject({
        status: 'remote_result_unknown', retryPerformed: false,
        plan: { status: 'UNKNOWN', primaryError: {
          code: 'REMOTE_RESULT_UNKNOWN', stage: 'DEBUG_LISTENER_REQUEST',
          details: { diagnostic: { category: 'TIMEOUT', httpStatus: status } }
        } }
      });
    await expect(workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true }))
      .rejects.toThrow();
    expect(client.debuggerListen).toHaveBeenCalledTimes(1);
    expect(client.debuggerListeners).toHaveBeenCalledTimes(1);
    expect(client.debuggerDeleteListener).not.toHaveBeenCalled();
  });

  it('invalidates an old authorization after a new Attach succeeds', async () => {
    const { workflow } = setup();
    const authorizationId = await attachAndAuthorize(workflow, 'debuggee-1');
    const preview = await workflow.previewOperation({
      operation: { kind: 'ATTACH', debuggingMode: 'user', debuggeeId: 'debuggee-2', targetUser: 'DEVUSER' }
    });
    const plan = preview.plan as { debugOperationPlanId: string };
    await workflow.applyOperation({ debugOperationPlanId: plan.debugOperationPlanId, confirmedByUser: true });

    await expect(workflow.executeCommand({
      authorizationId,
      targetUser: 'DEVUSER',
      command: { command: 'stepContinue' }
    })).rejects.toThrow();
  });

  it('rejects QAS before any ADT debug control call', async () => {
    const { workflow, client } = setup();
    (workflow as unknown as { policy: SafetyPolicy }).policy = new SafetyPolicy({
      sapUrl: 'https://dev.example.com',
      sapClient: '100',
      sapUser: 'DEVUSER',
      systemRole: 'QAS',
      allowedHosts: 'dev.example.com',
      allowedClients: '100',
      allowedNamespaces: 'Z',
      auditPath: 'C:\\audit',
      toolProfile: 'development'
    });
    await expect(workflow.previewOperation({
      operation: { kind: 'ATTACH', debuggingMode: 'user', debuggeeId: 'debuggee-1', targetUser: 'DEVUSER' }
    })).rejects.toThrow('SYSTEM_ROLE=DEV');
    expect(client.debuggerAttach).not.toHaveBeenCalled();
  });
});
