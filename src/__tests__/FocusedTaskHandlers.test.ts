import { FocusedTaskHandlers } from '../handlers/FocusedTaskHandlers';

describe('FocusedTaskHandlers', () => {
  it('publishes the task entry points and returns local help without SAP access', async () => {
    const callTool = jest.fn();
    const handlers = new FocusedTaskHandlers(callTool, () => ({ status: 'healthy' }));
    expect(handlers.getTools().map(tool => tool.name)).toEqual(['sap', 'sapDoctor']);
    const result = await handlers.handle('sap', { action: 'help' });
    expect(callTool).not.toHaveBeenCalled();
    expect((result as any).structuredContent.result.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'read' }),
      expect.objectContaining({ action: 'diagnose' }),
      expect.objectContaining({ action: 'check', params: expect.objectContaining({ url: expect.any(String), mainUrl: expect.any(String) }) }),
      expect.objectContaining({ action: 'transport', params: { objSourceUrl: expect.stringContaining('/source/main') } }),
      expect.objectContaining({ action: 'test', params: { clas: 'ZCL_EXAMPLE' } })
    ]));
  });

  it.each([
    ['read', 'inspectAbapObject', { objectType: 'CLASS', objectName: 'ZCL_TEST' }],
    ['read', 'inspectAbapObject', { objectType: 'CLASS', objectName: 'ZCL_TEST', summary: true, classInclude: 'testclasses' }],
    ['transaction', 'getTransaction', { transaction: 'SE38' }],
    ['import_status', 'getTransportImportStatus', { transportRequests: ['DEVK900001'] }],
    ['trace', 'tracesList', { top: 20 }],
    ['search', 'searchObject', { query: 'ZCL_*' }],
    ['table', 'describeClassicTable', { tableName: 'T000' }],
    ['edit', 'previewAbapChange', { objectType: 'PROGRAM', objectName: 'ZTEST', newSource: 'REPORT ztest.' }],
    ['create', 'previewRepositoryObjectCreation', { objectKind: 'PROGRAM', name: 'ZTEST' }],
    ['  TeSt  ', 'unitTestEvaluation', { clas: 'ZCL_TEST' }],
    ['debug', 'debuggerStackTrace', {}],
    ['transport', 'transportInfo', { objSourceUrl: '/sap/bc/adt/oo/classes/zcl_test' }]
  ])('delegates %s to %s', async (action, delegatedTool, params) => {
    const delegatedResult = delegatedTool === 'previewAbapChange'
      ? { structuredContent: { status: 'preview', plan: { changePlanId: 'plan-1' }, diff: 'diff' } }
      : { structuredContent: { status: 'success', result: { ok: true } } };
    const callTool = jest.fn().mockResolvedValue(delegatedResult);
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    const result = await handlers.handle('sap', { action, params });
    expect(callTool).toHaveBeenCalledWith(delegatedTool, params);
    expect((result as any).structuredContent.result.delegatedTool).toBe(delegatedTool);
    expect((result as any).structuredContent.result.action).toBe(action.trim().toLowerCase());
    if (delegatedTool === 'previewAbapChange') {
      expect((result as any).structuredContent.result.result.plan.changePlanId).toBe('plan-1');
    }
  });

  it('preserves TPALOG failures and restricts trace views to reads', async () => {
    const failure = { isError: true, content: [{ type: 'text', text: 'unavailable' }] };
    const call = jest.fn().mockResolvedValue(failure);
    const handlers = new FocusedTaskHandlers(call, () => ({}));
    expect(await handlers.handle('sap', { action: 'import_status', params: { transportRequests: ['DEVK900001'] } })).toEqual(failure);
    await handlers.handle('sap', { action: 'trace', params: { view: 'hitlist', id: 't', top: 5 } });
    expect(call).toHaveBeenLastCalledWith('tracesHitList', { id: 't', top: 5 });
    await expect(handlers.handle('sap', { action: 'trace', params: { view: 'delete' } })).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('maps the legacy create graph into the unified repository creation request', async () => {
    const callTool = jest.fn().mockResolvedValue({ structuredContent: { status: 'preview', plan: { creationPlanId: 'plan-1' } } });
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    const params = {
      objects: [{ objectType: 'PROGRAM', objectName: 'ZTEST', description: 'Test program', packageName: 'Z001', source: 'REPORT ztest.' }],
      transportRequest: 'DEVK900001'
    };

    await handlers.handle('sap', { action: 'create', params });

    expect(callTool).toHaveBeenCalledWith('previewRepositoryObjectCreation', {
      objectKind: 'PROGRAM', name: 'ZTEST', description: 'Test program', packageName: 'Z001',
      source: 'REPORT ztest.', transportRequest: 'DEVK900001'
    });
  });

  it('keeps a new function group and its first module in a single plan', async () => {
    const callTool = jest.fn().mockResolvedValue({ structuredContent: { status: 'preview', plan: { creationPlanId: 'plan-1' } } });
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    const group = { objectType: 'FUNCTION_GROUP', objectName: 'ZTEST_FG', description: 'Test group', packageName: 'Z001' };
    const module = { objectType: 'FUNCTION_MODULE', objectName: 'ZTEST_FM', description: 'Test module', parentFunctionGroup: 'ztest_fg', source: 'FUNCTION ztest_fm.\nENDFUNCTION.' };
    const transportRequest = 'DEVK900001';

    await handlers.handle('sap', { action: 'create', params: { objects: [group, module], transportRequest } });
    expect(callTool).toHaveBeenCalledWith('previewRepositoryObjectCreation', {
      objectKind: 'FUNCTION_GROUP', name: group.objectName, description: group.description, packageName: group.packageName,
      transportRequest, initialFunctionModule: { name: module.objectName, description: module.description, source: module.source }
    });

    callTool.mockClear();
    await expect(handlers.handle('sap', { action: 'create', params: {
      objects: [group, { ...module, parentFunctionGroup: 'ZOTHER' }], transportRequest
    } })).rejects.toMatchObject({ code: 'INVALID_CREATION_GRAPH' });
    expect(callTool).not.toHaveBeenCalled();
  });

  it('shows an unsupported preview blocker without suggesting apply', async () => {
    const unsupported = { status: 'unsupported', blocker: { stage: 'OBJECT_VALIDATION' } };
    const callTool = jest.fn().mockResolvedValue({ structuredContent: unsupported });
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    const preview = await handlers.handle('sap', { action: 'create', params: { objectKind: 'DATABASE_TABLE' } });
    expect(preview).toMatchObject({ structuredContent: { result: { result: unsupported, nextStep: expect.stringContaining('blocker') } } });
  });

  it('accepts the old transport help parameter when the canonical one is absent', async () => {
    const callTool = jest.fn().mockResolvedValue({ structuredContent: { result: {} } });
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    const objectUrl = '/sap/bc/adt/oo/classes/zcl_test';
    await handlers.handle('sap', { action: 'transport', params: { objectUrl, operation: 'M' } });
    expect(callTool).toHaveBeenCalledWith('transportInfo', { objSourceUrl: objectUrl, operation: 'M' });
  });

  it('runs a bounded doctor check and reports the next step', async () => {
    const callTool = jest.fn().mockResolvedValue({ structuredContent: {
      result: {
        sapConnectionVerified: true,
        capabilities: {
          adtDiscovery: { status: 'CONFIRMED' },
          feeds: { status: 'CONFIRMED' },
          objectTypes: { status: 'CONFIRMED' }
        }
      }
    } });
    const handlers = new FocusedTaskHandlers(callTool, () => ({ status: 'healthy', configuredTarget: { host: 'dev', client: '100', toolProfile: 'focused', systemRole: 'DEV' } }));
    const result = await handlers.handle('sapDoctor');
    expect(callTool).toHaveBeenCalledWith('inspectSapSystem', {});
    expect((result as any).structuredContent.result.status).toBe('READY');
  });

  it('automatically routes diagnose by the supplied evidence shape', async () => {
    const callTool = jest.fn().mockResolvedValue({ structuredContent: { result: { ok: true } } });
    const handlers = new FocusedTaskHandlers(callTool, () => ({}));
    await handlers.handle('sap', { action: 'diagnose', params: { objectName: 'ZCL_TEST', objectType: 'CLASS' } });
    expect(callTool).toHaveBeenCalledWith('inspectAbapObject', { objectName: 'ZCL_TEST', objectType: 'CLASS' });
  });

  it('rejects unsupported actions', async () => {
    const handlers = new FocusedTaskHandlers(jest.fn(), () => ({}));
    await expect(handlers.handle('sap', { action: 'delete' })).rejects.toThrow('sap action must be one of');
  });
});
