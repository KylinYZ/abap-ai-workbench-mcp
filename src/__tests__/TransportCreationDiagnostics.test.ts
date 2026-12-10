import { SafetyPolicy } from '../safe/SafetyPolicy';
import { TransportCreationPlanStore } from '../safe/TransportCreationPlanStore';
import { TransportCreationWorkflow } from '../safe/TransportCreationWorkflow';
import { transportDetails } from '../adt/api/transports';

function harness(basisRelease?: number) {
  const policy = new SafetyPolicy({
    sapUrl: 'https://dev.example.test', sapClient: '100', sapUser: 'DEVUSER', systemRole: 'DEV',
    allowedHosts: 'dev.example.test', allowedClients: '100', allowedNamespaces: 'Z',
    auditPath: 'C:\\audit', toolProfile: 'development-workbench'
  });
  const client = {
    transportInfo: jest.fn().mockResolvedValue({}),
    runQuery: jest.fn().mockResolvedValue({ values: [{ DEVCLASS: 'ZPKG', PDEVCLASS: 'ZDEV' }] }),
    createTransport: jest.fn().mockResolvedValue('DEVK900001'),
    transportDetails: jest.fn().mockResolvedValue({
      'tm:number': 'DEVK900001', 'tm:owner': 'DEVUSER', 'tm:desc': 'Test request', 'tm:status': 'D', 'tm:uri': '', links: [], objects: [], tasks: []
    })
  };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const plans = new TransportCreationPlanStore(60_000, () => 1000, () => 'tc-1');
  const workflow = new TransportCreationWorkflow(client, policy, plans, audit, async () => basisRelease);
  return { workflow, client, audit };
}

describe('TransportCreation diagnostics', () => {
  const treeXml = `<tm:root xmlns:tm="http://www.sap.com/cts/adt/tm"><tm:workbench><tm:modifiable>
    <tm:request tm:number="DEVK900009" tm:status="D"/>
    <tm:request tm:number="DEVK900001" tm:owner="DEVUSER" tm:desc="Test request" tm:status="D">
      <tm:task tm:number="DEVK900002" tm:owner="DEVUSER" tm:status="D"/>
    </tm:request></tm:modifiable></tm:workbench></tm:root>`;

  it('verifies the exact newly created request with its own task in a 751 workbench tree', async () => {
    const { workflow, client } = harness(751);
    const request = jest.fn().mockResolvedValue({ body: treeXml });
    client.transportDetails.mockImplementation(number => transportDetails({ request } as never, number));
    await workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    await expect(workflow.apply('tc-1')).resolves.toMatchObject({ plan: {
      status: 'SUCCEEDED', result: { transportNumber: 'DEVK900001', owner: 'DEVUSER', status: 'D', taskCount: 1 }
    } });
    expect(client.createTransport).toHaveBeenCalledTimes(1);
    expect(client.transportDetails).toHaveBeenCalledTimes(1);
    expect(client.transportDetails).toHaveBeenCalledWith('DEVK900001');
    await expect(workflow.apply('tc-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(client.createTransport).toHaveBeenCalledTimes(1);
  });

  it.each([
    treeXml.replace('DEVK900001', 'DEVK900003'),
    treeXml.replace('tm:owner="DEVUSER" tm:desc', 'tm:owner="OTHER" tm:desc'),
    treeXml.replace(/<tm:task[^>]+\/>/, ''),
    treeXml.replace('DEVK900009', 'DEVK900001'),
    treeXml.replace('Test request', 'Other request'),
    treeXml.replace(' tm:owner="DEVUSER" tm:desc', ' tm:desc'),
    treeXml.replace(' tm:desc="Test request"', ''),
    treeXml.replace('tm:desc="Test request" tm:status="D"', 'tm:desc="Test request" tm:status="R"'),
    treeXml.replace('tm:desc="Test request"', 'tm:type="W" tm:desc="Test request"'),
    treeXml.replace(/tm:modifiable/g, 'tm:released'),
    treeXml.replace('tm:number="DEVK900002" tm:owner="DEVUSER"', 'tm:number="DEVK900002" tm:owner="OTHER"'),
    treeXml.replace('tm:number="DEVK900002" tm:owner="DEVUSER" tm:status="D"', 'tm:number="DEVK900002" tm:owner="DEVUSER" tm:status="R"'),
    treeXml.replace('tm:number="DEVK900002" tm:owner="DEVUSER"', 'tm:number="DEVK900002"'),
    treeXml.replace('tm:number="DEVK900002" tm:owner="DEVUSER" tm:status="D"', 'tm:number="DEVK900002" tm:owner="DEVUSER"'),
    treeXml.replace('tm:number="DEVK900002"', 'tm:number="DEVK900001"'),
    treeXml.replace('tm:number="DEVK900002"', 'tm:number="INVALID"'),
    treeXml.replace(/(<tm:task[^>]+\/>)/, '$1$1')
  ])('keeps an uncertain match in the workbench tree terminal without retrying creation %#', async body => {
    const { workflow, client } = harness(751);
    const request = jest.fn().mockResolvedValue({ body });
    client.transportDetails.mockImplementation(number => transportDetails({ request } as never, number));
    await workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    await expect(workflow.apply('tc-1')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', stage: 'READBACK' });
    expect(workflow.status('tc-1').status).toBe('UNKNOWN_OUTCOME');
    expect(client.createTransport).toHaveBeenCalledTimes(1);
    expect(client.transportDetails).toHaveBeenCalledTimes(1);
    await expect(workflow.apply('tc-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(client.createTransport).toHaveBeenCalledTimes(1);
    expect(client.transportDetails).toHaveBeenCalledTimes(1);
  });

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
      diagnostic: { category: 'TIMEOUT', endpoint: '/sap/bc/adt/cts/transports' }
    } });
    expect(test.workflow.status('tc-1').status).toBe('UNKNOWN_OUTCOME');
    expect(test.client.createTransport).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(error.toResponse());
    for (const excluded of ['SECRET', 'TOKEN', 'private', 'RAW_SOURCE']) expect(serialized).not.toContain(excluded);
  });

  it('succeeds high-release creation with one complete read-back', async () => {
    const test = harness();
    await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    await expect(test.workflow.apply('tc-1')).resolves.toMatchObject({ plan: {
      status: 'SUCCEEDED', result: {
        transportNumber: 'DEVK900001', owner: 'DEVUSER', description: 'Test request', status: 'D'
      }
    } });
    expect(test.client.createTransport).toHaveBeenCalledTimes(1);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(1);
  });
  it.each([
    Object.assign(new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'), { status: 400 })
  ])('uses verified package and layer only for an unavailable 751 preflight %#', async error => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(error);
    const result = await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG', transportLayer: 'ZDEV' });
    expect(result.compatibilityPreflight).toEqual({ channel: 'TDEVC', transportLayer: 'ZDEV', sapRouteCheck: 'DEFERRED_TO_CREATE' });
    expect(test.client.runQuery).toHaveBeenCalledWith("SELECT devclass, pdevclass FROM tdevc WHERE devclass = 'ZPKG'", 2, false);
    expect(test.client.createTransport).not.toHaveBeenCalled();
    await expect(test.workflow.apply('tc-1')).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
    expect(test.client.createTransport).toHaveBeenCalledTimes(1);
    expect(test.client.transportDetails).toHaveBeenCalledWith('DEVK900001');
  });

  it('rechecks the frozen TDEVC layer before apply and refuses drift', async () => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'));
    const result = await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG', transportLayer: 'ZDEV' });
    expect(result.compatibilityPreflight).toEqual({ channel: 'TDEVC', transportLayer: 'ZDEV', sapRouteCheck: 'DEFERRED_TO_CREATE' });
    test.client.runQuery.mockResolvedValueOnce({ values: [{ DEVCLASS: 'ZPKG', PDEVCLASS: 'ZOTHER' }] });
    await expect(test.workflow.apply('tc-1')).rejects.toMatchObject({
      code: 'STATE_DRIFT', stage: 'CTS_PREFLIGHT'
    });
    expect(test.client.createTransport).not.toHaveBeenCalled();
    expect(test.workflow.status('tc-1').status).toBe('FAILED');
  });

  it('freezes the observed layer without caller input and rechecks it before apply', async () => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'));
    const result = await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    expect(result.compatibilityPreflight).toEqual({ channel: 'TDEVC', transportLayer: 'ZDEV', sapRouteCheck: 'DEFERRED_TO_CREATE' });
    expect(test.client.runQuery).toHaveBeenCalledTimes(1);
    test.client.runQuery.mockClear();
    await expect(test.workflow.apply('tc-1')).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
    expect(test.client.runQuery).toHaveBeenCalledTimes(1);
    expect(test.client.createTransport).toHaveBeenCalledWith(
      '/sap/bc/adt/packages/zpkg', 'Test request', 'ZPKG', undefined
    );
  });

  it('rejects apply when the observed layer drifts from the fallback baseline', async () => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'));
    await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' });
    test.client.runQuery.mockResolvedValueOnce({ values: [{ DEVCLASS: 'ZPKG', PDEVCLASS: 'ZOTHER' }] });
    await expect(test.workflow.apply('tc-1')).rejects.toMatchObject({
      code: 'STATE_DRIFT', stage: 'CTS_PREFLIGHT'
    });
    expect(test.client.createTransport).not.toHaveBeenCalled();
    expect(test.workflow.status('tc-1').status).toBe('FAILED');
    await expect(test.workflow.apply('tc-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.createTransport).not.toHaveBeenCalled();
  });

  it('keeps a normal ADT explicit layer out of TDEVC compatibility checks', async () => {
    const test = harness(751);
    await test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG', transportLayer: 'ZDEV' });
    expect(test.client.runQuery).not.toHaveBeenCalled();
    await expect(test.workflow.apply('tc-1')).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
    expect(test.client.runQuery).not.toHaveBeenCalled();
    expect(test.client.createTransport).toHaveBeenCalledWith(
      '/sap/bc/adt/packages/zpkg', 'Test request', 'ZPKG', 'ZDEV'
    );
  });

  it.each([
    Object.assign(new Error('Not found'), { status: 404 }),
    Object.assign(new Error('Not found'), { status: 400 })
  ])('hard-rejects ordinary 404 or HTTP errors without URI mapping evidence %#', async error => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(error);
    await expect(test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' }))
      .rejects.toMatchObject({ stage: 'CTS_PREFLIGHT', details: { diagnostic: {
        category: 'HTTP_ERROR', httpStatus: error.status, compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW'
      } } });
    expect(test.client.runQuery).not.toHaveBeenCalled();
    expect(test.client.createTransport).not.toHaveBeenCalled();
    expect(() => test.workflow.status('tc-1')).toThrow();
  });

  it.each([[751, 401], [751, 403], [751, 400], [816, 404]])('does not fall back for BASIS %s and HTTP %s', async (basisRelease, status) => {
    const test = harness(basisRelease);
    test.client.transportInfo.mockRejectedValueOnce(Object.assign(new Error('CTS request rejected'), { status }));
    await expect(test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG' }))
      .rejects.toMatchObject({ stage: 'CTS_PREFLIGHT' });
    expect(test.client.runQuery).not.toHaveBeenCalled();
    expect(test.client.createTransport).not.toHaveBeenCalled();
  });

  it.each([
    [],
    [{ DEVCLASS: 'ZOTHER', PDEVCLASS: 'ZDEV' }],
    [{ DEVCLASS: 'ZPKG', PDEVCLASS: '' }],
    [{ DEVCLASS: 'ZPKG', PDEVCLASS: 'ZOTHER' }],
    [{ DEVCLASS: 'ZPKG', PDEVCLASS: 'ZDEV' }, { DEVCLASS: 'ZPKG', PDEVCLASS: 'ZDEV' }]
  ].map(rows => [rows]))('requires one exact package with the requested transport layer %#', async rows => {
    const test = harness(751);
    test.client.transportInfo.mockRejectedValueOnce(new Error('No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'));
    test.client.runQuery.mockResolvedValueOnce({ values: rows });
    await expect(test.workflow.preview({ requestText: 'Test request', devClass: 'ZPKG', transportLayer: 'ZDEV' }))
      .rejects.toMatchObject({ details: { diagnostic: { category: 'PACKAGE_TRANSPORT_LAYER_UNPROVEN' } } });
    expect(test.client.createTransport).not.toHaveBeenCalled();
    expect(() => test.workflow.status('tc-1')).toThrow();
  });
});
