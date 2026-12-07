import { SafetyPolicy } from '../safe/SafetyPolicy';
import { TransportCreationPlanStore } from '../safe/TransportCreationPlanStore';
import { TransportCreationWorkflow } from '../safe/TransportCreationWorkflow';

function harness() {
  const policy = new SafetyPolicy({
    sapUrl: 'https://dev.example.test', sapClient: '100', sapUser: 'DEVUSER', systemRole: 'DEV',
    allowedHosts: 'dev.example.test', allowedClients: '100', allowedNamespaces: 'Z',
    auditPath: 'C:\\audit', toolProfile: 'development-workbench'
  });
  const client = {
    transportInfo: jest.fn().mockResolvedValue({}),
    createTransport: jest.fn().mockResolvedValue('DEVK900001'),
    transportDetails: jest.fn().mockResolvedValue({ 'tm:number': 'DEVK900001' })
  };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const plans = new TransportCreationPlanStore(60_000, () => 1000, () => 'tc-1');
  const workflow = new TransportCreationWorkflow(client as never, policy, plans, audit);
  return { workflow, client, audit };
}

describe('TransportCreation diagnostics', () => {
  it.each([
    [new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'), 'URI_MAPPING_MISSING'],
    [Object.assign(new Error('access denied'), { status: 403 }), 'AUTHORIZATION_DENIED'],
    [Object.assign(new Error('socket failure'), { code: 'ETIMEDOUT' }), 'TIMEOUT'],
    [Object.assign(new Error('resource missing'), { status: 404 }), 'HTTP_ERROR']
  ])('keeps failed CTS preflights closed and identifies the evidence category (#%#)', async (error, category) => {
    const test = harness();
    test.client.transportInfo.mockRejectedValueOnce(error);
    await expect(test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED', stage: 'CTS_PREFLIGHT', details: { diagnostic: {
        category, endpoint: '/sap/bc/adt/cts/transportchecks', existingRequestValidation: 'REQUIRED'
      } }
    });
    expect(test.client.createTransport).not.toHaveBeenCalled();
    expect(test.client.transportDetails).not.toHaveBeenCalled();
    expect(test.audit.append).not.toHaveBeenCalled();
    expect(() => test.workflow.status('tc-1')).toThrow();
  });

  it('retains unknown-outcome semantics and suppresses raw backend content after a create failure', async () => {
    const test = harness();
    test.client.createTransport.mockRejectedValueOnce(Object.assign(
      new Error('password=SECRET Authorization: Bearer TOKEN C:\\private\\source.abap WRITE RAW_SOURCE.'),
      { code: 'ETIMEDOUT' }
    ));
    await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    const error = await test.workflow.apply('tc-1').catch(value => value);
    expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME', stage: 'EXECUTE', details: {
      diagnostic: { category: 'TIMEOUT', endpoint: '/sap/bc/adt/cts/transportrequests' }
    } });
    expect(test.workflow.status('tc-1').status).toBe('UNKNOWN_OUTCOME');
    expect(test.client.createTransport).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(error.toResponse());
    for (const excluded of ['SECRET', 'TOKEN', 'private', 'RAW_SOURCE']) expect(serialized).not.toContain(excluded);
  });
});
