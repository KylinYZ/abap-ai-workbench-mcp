import { RepositoryObjectCleanupPlanStore } from '../safe/RepositoryObjectCleanupPlanStore';
import { RepositoryObjectCleanupWorkflow } from '../safe/RepositoryObjectCleanupWorkflow';
import { RepositoryObjectCreationRegistry } from '../safe/RepositoryObjectCreationRegistry';
import { INITIAL_REPOSITORY_CREATION_CAPABILITIES } from '../safe/repositoryCreationCapabilities';
import { SafeAbapError } from '../safe/errors';

const validationContext = {
  systemHost: 'dev.example.test', client: '300', sapUser: 'TEST_USER',
  systemRole: 'DEV', toolProfile: 'development' as const,
  allowedNamespaces: ['Z', 'Y']
};

describe('RepositoryObjectCleanupWorkflow', () => {
  it('rechecks rename source under lock and unlocks without DELETE on drift', async () => {
    const client = cleanupClient([{ name: 'ZVPROG2', type: 'PROG/P', url: '/programs/zvprog2' }]);
    const workflow = cleanupWorkflow(client, 'cleanup-guard');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG2' });
    const check = jest.fn(async () => {
      expect(client.lock).toHaveBeenCalledTimes(1);
      expect(client.unLock).not.toHaveBeenCalled();
      throw new SafeAbapError('STATE_DRIFT', 'rename-source', 'Source changed.');
    });
    await expect(workflow.apply('cleanup-guard', check)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(check).toHaveBeenCalledTimes(1);
    expect(client.deleteObject).not.toHaveBeenCalled();
    expect(client.unLock).toHaveBeenCalledWith('/programs/zvprog2', 'LOCK-1');
    expect(workflow.status('cleanup-guard').status).toBe('FAILED');
  });

  it('freezes server-owned identity and deletes exactly once after revalidation', async () => {
    const client = cleanupClient([{ name: 'ZVPROG2', type: 'PROG/P', url: '/programs/zvprog2' }]);
    const workflow = cleanupWorkflow(client, 'cleanup-1');

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG2' })).resolves.toMatchObject({
      status: 'preview', confirmationRequired: true,
      plan: { cleanupPlanId: 'cleanup-1', cleanupOrder: [{ objectKind: 'PROGRAM', objectName: 'ZVPROG2' }] }
    });
    await expect(workflow.apply('cleanup-1')).resolves.toMatchObject({ status: 'success', plan: { status: 'COMPLETED' } });
    await expect(workflow.apply('cleanup-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    expect(workflow.status('cleanup-1')).toMatchObject({
      status: 'COMPLETED',
      cleanupOrder: [{ objectName: 'ZVPROG2' }],
      stages: expect.arrayContaining([expect.objectContaining({ stage: 'TRANSPORT_DELETION_ENTRY_VERIFIED', success: true })])
    });
  });

  it('freezes and executes dependent SAP node cleanup before its parent type', async () => {
    const client = cleanupClient([
      { name: 'ZVOBJECT8', type: 'RONT/ROT', url: '/ront/zvobject8' },
      { name: 'ZVOBJECT8', type: 'NONT/NOT', url: '/nont/zvobject8' }
    ]);
    const workflow = cleanupWorkflow(client, 'cleanup-2');

    const preview = await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'SAP_OBJECT_TYPE', name: 'ZVOBJECT8' }) as any;
    expect(preview.plan.cleanupOrder.map((item: any) => item.objectKind)).toEqual(['SAP_OBJECT_NODE_TYPE', 'SAP_OBJECT_TYPE']);
    await workflow.apply('cleanup-2');
    expect(client.deleteObject.mock.calls.map((call: unknown[]) => call[0])).toEqual(['/nont/zvobject8', '/ront/zvobject8']);
  });

  it('stops after an uncertain delete, releases its lock best-effort, and never deletes the parent', async () => {
    const client = cleanupClient([
      { name: 'ZVOBJECT9', type: 'RONT/ROT', url: '/ront/zvobject9' },
      { name: 'ZVOBJECT9', type: 'NONT/NOT', url: '/nont/zvobject9' }
    ]);
    client.deleteObject.mockRejectedValueOnce(new Error('connection reset after DELETE'));
    const workflow = cleanupWorkflow(client, 'cleanup-3');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'SAP_OBJECT_TYPE', name: 'ZVOBJECT9' });

    await expect(workflow.apply('cleanup-3')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    expect(client.unLock).toHaveBeenCalledTimes(1);
    expect(workflow.status('cleanup-3')).toMatchObject({ status: 'OUTCOME_UNKNOWN' });
  });

  it('freezes a generated CHDO class but deletes only the parent and verifies cascade absence', async () => {
    const client = cleanupClient([
      { name: 'ZVPCHDO04', type: 'CHDO/CHD', url: '/changedocuments/objects/zvpchdo04' },
      { name: 'ZCL_ZVPCHDO04_CHDO', type: 'CLAS/OC', url: '/oo/classes/zcl_zvpchdo04_chdo' }
    ]);
    client.objectStructure.mockImplementation(async (url: string) => {
      const type = url.includes('/changedocuments/') ? 'CHDO/CHD' : 'CLAS/OC';
      const name = type === 'CHDO/CHD' ? 'ZVPCHDO04' : 'ZCL_ZVPCHDO04_CHDO';
      return {
        objectUrl: url,
        metaData: { 'adtcore:name': name, 'adtcore:type': type, 'adtcore:version': 'active' },
        links: type === 'CHDO/CHD' ? [{
          href: './zvpchdo04/source/main', rel: 'http://www.sap.com/adt/relations/source', type: 'application/json'
        }] : []
      } as never;
    });
    client.getObjectSource.mockResolvedValue(JSON.stringify({
      generalInformation: { generatedObject: 'ZCL_ZVPCHDO04_CHDO' }
    }));
    const originalDelete = client.deleteObject.getMockImplementation()!;
    client.deleteObject.mockImplementation(async (url: string) => {
      await originalDelete(url);
      await originalDelete('/oo/classes/zcl_zvpchdo04_chdo');
    });
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-chdo')
    );

    const preview = await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'CHANGE_DOCUMENT_OBJECT', name: 'ZVPCHDO04' }) as any;
    expect(preview.plan.cleanupOrder).toEqual([
      expect.objectContaining({ objectName: 'ZCL_ZVPCHDO04_CHDO', cleanupMode: 'CASCADE_VERIFY' }),
      expect.objectContaining({ objectName: 'ZVPCHDO04', cleanupMode: 'DIRECT' })
    ]);
    await expect(workflow.apply('cleanup-chdo')).resolves.toMatchObject({ status: 'success' });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    expect(client.deleteObject).toHaveBeenCalledWith('/changedocuments/objects/zvpchdo04', 'LOCK-1', 'S4HK900009');
  });

  it('freezes the validation parent for a function-group include through apply', async () => {
    const client = cleanupClient([{
      name: 'LZVFG2Z01', type: 'FUGR/I', url: '/functions/groups/zvfg2/includes/lzvfg2z01'
    }]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-include')
    );

    const preview = await workflow.preview({ transportRequest: 'S4HK900009',
      objectKind: 'FUNCTION_GROUP_INCLUDE', name: 'LZVFG2Z01', parentName: 'ZVFG2'
    }) as any;
    expect(preview.plan.target).toMatchObject({ objectName: 'LZVFG2Z01', parentName: 'ZVFG2' });
    await expect(workflow.apply('cleanup-include')).resolves.toMatchObject({ status: 'success' });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    expect(client.searchObject).toHaveBeenCalledWith('LZVFG2Z01', undefined, 20);
  });

  it('accepts E plus the configured prefix for DDIC lock object cleanup', async () => {
    const client = cleanupClient([{ name: 'EZVLOCK3', type: 'ENQU/DL', url: '/lockobjects/ezvlock3' }]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-lock')
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'DDIC_LOCK_OBJECT', name: 'EZVLOCK3' })).resolves.toMatchObject({ status: 'preview' });
    await expect(workflow.apply('cleanup-lock')).resolves.toMatchObject({ status: 'success' });
  });

  it('fails closed when the allowed namespace or transport evidence does not match', async () => {
    const client = cleanupClient([{ name: 'ZOTHER', type: 'PROG/P', url: '/programs/zother' }]);
    const enabled = cleanupWorkflow(client, 'cleanup-4');
    await expect(enabled.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'XOTHER' })).rejects.toMatchObject({
      code: 'POLICY_DENIED', stage: 'cleanup-policy'
    });
    expect(client.deleteObject).not.toHaveBeenCalled();
  });

  it('requires a valid parent request number before looking up the object', async () => {
    const client = cleanupClient([]);
    const workflow = cleanupWorkflow(client, 'cleanup-input');
    for (const transportRequest of [undefined, '/cts/fake!']) {
      await expect(workflow.preview({ objectKind: 'PROGRAM', name: 'ZVPROG', transportRequest }))
        .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'cleanup-input' });
    }
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('freezes the supplied request, verifies the exact current-user task and stops before locking if it changes', async () => {
    const client = cleanupClient([{ name: 'ZVPROG', type: 'PROG/P', url: '/programs/zvprog' }]);
    const requestNumber = 'DEVK900123';
    const transportInfo = client.transportInfo.getMockImplementation()!;
    client.transportInfo.mockImplementation(async (url: string) => {
      const info = await transportInfo(url);
      return { ...info, LOCKS: { ...info.LOCKS, HEADER: { TRKORR: requestNumber } } };
    });
    const transportDetails = await client.transportDetails();
    const task = { 'tm:number': 'DEVK900124', 'tm:owner': 'TEST_USER', 'tm:status': 'D', objects: transportDetails.objects };
    client.transportDetails.mockResolvedValue({
      ...transportDetails, 'tm:number': requestNumber, 'tm:owner': 'OTHER', objects: [], tasks: [task]
    });
    const workflow = cleanupWorkflow(client, 'cleanup-task-drift');
    await expect(workflow.preview({ objectKind: 'PROGRAM', name: 'ZVPROG', transportRequest: requestNumber }))
      .resolves.toMatchObject({ plan: { transportRequest: requestNumber } });
    task['tm:status'] = 'R';
    await expect(workflow.apply('cleanup-task-drift')).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(client.transportDetails).toHaveBeenLastCalledWith(requestNumber);
    expect(client.lock).not.toHaveBeenCalled();
    expect(client.deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    { 'tm:status': 'R' }, { 'tm:number': 'DEVK900123' }, { 'tm:parent': 'DEVK900123' },
    { 'tm:type': 'W' }, { 'tm:owner': 'OTHER' }, { objects: [] },
    { objects: [{ 'tm:pgmid': 'R3TR', 'tm:type': 'CLAS', 'tm:name': 'ZVPROG' }] }
  ])('rejects insufficient request evidence %j', async overrides => {
    const client = cleanupClient([{ name: 'ZVPROG', type: 'PROG/P', url: '/programs/zvprog' }]);
    client.transportDetails.mockResolvedValue({ ...await client.transportDetails(), ...overrides });
    const workflow = cleanupWorkflow(client, 'cleanup-request-denied');
    await expect(workflow.preview({ objectKind: 'PROGRAM', name: 'ZVPROG', transportRequest: 'S4HK900009' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'cleanup-transport' });
    expect(client.lock).not.toHaveBeenCalled();
  });

  it.each([true, false])('verifies ED1 workbench-tree evidence using exact CTS rows (registered=%s)', async registered => {
    const client = cleanupClient([{ name: 'ZVPROG', type: 'PROG/P', url: '/programs/zvprog' }]);
    client.transportDetails.mockResolvedValue({
      objects: [], tasks: [], detailsResponse: {
        shape: 'USER_WORKBENCH_TREE', requestedNumber: 'S4HK900009',
        matchingRequests: [{ number: 'S4HK900009', status: 'D', released: false }]
      }
    });
    const header = { TRKORR: 'S4HK900009', TRFUNCTION: 'K', TRSTATUS: 'D', AS4USER: 'OTHER' };
    const task = { ...header, TRKORR: 'S4HK900010', STRKORR: 'S4HK900009', TRFUNCTION: 'S', AS4USER: 'TEST_USER' };
    const entry = { TRKORR: registered ? task.TRKORR : 'S4HK900011', PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZVPROG' };
    const result = (row: Record<string, string>, fields = Object.keys(row)) => ({ columns: fields.map(name => ({ name })), values: [row] });
    client.runQuery = jest.fn(async (sql: string) => {
      if (sql.includes("strkorr = ''")) return result(header);
      if (sql.includes('FROM e070')) return result(task);
      expect(sql).toContain("pgmid = 'R3TR' AND object = 'PROG' AND obj_name = 'ZVPROG'");
      expect(sql.length).toBeLessThanOrEqual(250);
      const readback = client.deleteObject.mock.calls.length ? { ...entry, OBJFUNC: 'D' } : entry;
      return result(readback, [...Object.keys(entry), 'OBJFUNC']);
    });
    const workflow = cleanupWorkflow(client, 'cleanup-ed1-tree');
    const preview = workflow.preview({ objectKind: 'PROGRAM', name: 'ZVPROG', transportRequest: 'S4HK900009' });
    if (registered) {
      await expect(preview).resolves.toMatchObject({ plan: { transportRequest: 'S4HK900009' } });
      await expect(workflow.apply('cleanup-ed1-tree')).resolves.toMatchObject({ plan: { status: 'COMPLETED' } });
      expect(client.deleteObject).toHaveBeenCalledWith('/programs/zvprog', 'LOCK-1', 'S4HK900009');
    } else {
      await expect(preview).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'cleanup-transport' });
      expect(client.lock).not.toHaveBeenCalled();
    }
  });

  it('reports each cleanup configuration blocker separately', async () => {
    const client = cleanupClient([{ name: 'ZVPROG31', type: 'PROG/P', url: '/programs/zvprog31' }]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      {
        ...validationContext,
        systemRole: 'QAS',
        toolProfile: 'business-readonly' as never,
        allowedNamespaces: []
      },
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-config')
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG31' })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      stage: 'cleanup-policy',
      details: { blockers: [
        { reason: 'DEV_ROLE_REQUIRED', configuration: 'SAP_SYSTEM_ROLE' },
        { reason: 'WORKBENCH_PROFILE_REQUIRED', configuration: 'SAP_MCP_TOOL_PROFILE' },
        { reason: 'ALLOWED_NAMESPACES_MISSING', configuration: 'SAP_MCP_ALLOWED_NAMESPACES' }
      ] }
    });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('blocks cleanup status and apply with the same configuration guards as preview', async () => {
    const client = cleanupClient([{ name: 'ZVPROG32', type: 'PROG/P', url: '/programs/zvprog32' }]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      { ...validationContext, systemRole: 'QAS' },
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-guarded')
    );

    expect(() => workflow.status('cleanup-guarded')).toThrow(/DEV system role/);
    await expect(workflow.apply('cleanup-guarded')).rejects.toMatchObject({
      code: 'POLICY_DENIED', stage: 'cleanup-policy'
    });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('reports ED1 route evidence for 751 table cleanup without bypassing preview guards', async () => {
    const client = cleanupClient([{ name: 'ZVTABLE751', type: 'TABL/DT', url: '/ddic/tables/zvtable751' }]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-table-751'),
      undefined,
      async () => 751
    );

    const preview = await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'DATABASE_TABLE', name: 'ZVTABLE751' }) as any;
    expect(preview.review.cleanupCompatibility).toMatchObject({
      basisRelease: 751,
      status: 'TARGET_DELETE_CAPABILITY_UNVERIFIED',
      evidenceScope: 'ED1',
      targetVerified: false
    });
    expect(preview.review.cleanupCompatibility.message).toContain('HTTP 405');
    expect(preview.plan.target).toMatchObject({ objectKind: 'DATABASE_TABLE', objectName: 'ZVTABLE751' });
  });

  it('attaches the 751 table capability warning when table resolution cannot reach a remote route', async () => {
    const client = cleanupClient([]);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-table-unknown'),
      undefined,
      async () => 751
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'DATABASE_TABLE', name: 'ZVABSENT751' })).rejects.toMatchObject({
      code: 'OBJECT_RESOLUTION_FAILED',
      details: { cleanupCompatibility: {
        basisRelease: 751, status: 'TARGET_DELETE_CAPABILITY_UNVERIFIED', targetVerified: false
      } }
    });
    expect(client.deleteObject).not.toHaveBeenCalled();
  });

  it('does not attach a table route restriction for other kinds or unresolved releases', async () => {
    const client = cleanupClient([{ name: 'ZVPROG751', type: 'PROG/P', url: '/programs/zvprog751' }]);
    const programWorkflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-program-751'),
      undefined,
      async () => 751
    );
    const preview = await programWorkflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG751' }) as any;
    expect(preview.review.cleanupCompatibility).toBeUndefined();

    const absentClient = cleanupClient([]);
    const unresolvedWorkflow = new RepositoryObjectCleanupWorkflow(
      absentClient,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-table-unresolved'),
      undefined,
      async () => undefined
    );
    await expect(unresolvedWorkflow.preview({ transportRequest: 'S4HK900009', objectKind: 'DATABASE_TABLE', name: 'ZVABSENT' }))
      .rejects.not.toHaveProperty('details.cleanupCompatibility');
  });

  it('fails when CTS loses the deletion entry after cleanup', async () => {
    // 真机语义修正（2026-09-30 sap-demo）：transportDetails 的 tm:all_objects 会把
    // 请求级与任务级视图合并输出（同身份条目逐字节重复），重复本身不再可判腐坏；
    // 仍须拒绝的形态收敛为：删除后匹配条目数为 0（CTS 丢失登记）。
    const client = cleanupClient([{ name: 'ZVCTS0', type: 'PROG/P', url: '/programs/zvcts0' }]);
    const originalTransportDetails = client.transportDetails.getMockImplementation();
    client.transportDetails.mockImplementation(async () => {
      const details = await originalTransportDetails();
      if (client.deleteObject.mock.calls.length === 0) return details;
      return { ...details, objects: [] };
    });
    const workflow = cleanupWorkflow(client, 'cleanup-cts-lost');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVCTS0' });

    await expect(workflow.apply('cleanup-cts-lost')).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED', stage: 'cleanup-transport'
    });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
  });

  it('ignores matching creation and technical-setting entries when one deletion entry remains', async () => {
    const client = cleanupClient([{ name: 'ZVPROG1', type: 'PROG/P', url: '/programs/zvprog1' }]);
    const originalTransportDetails = client.transportDetails.getMockImplementation();
    client.transportDetails.mockImplementation(async () => {
      const details = await originalTransportDetails();
      return {
        ...details,
        objects: [
          { ...details.objects[0], 'tm:obj_func': '' },
          { 'tm:pgmid': 'LIMU', 'tm:type': 'TABT', 'tm:name': 'ZVTABLE1', 'tm:obj_func': '' },
          details.objects[0]
        ]
      };
    });
    const workflow = cleanupWorkflow(client, 'cleanup-table');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG1' });

    await expect(workflow.apply('cleanup-table')).resolves.toMatchObject({ status: 'success' });
  });

  it('completes local absence when one exact neutral transport entry remains', async () => {
    const client = cleanupClient([{ name: 'ZVNEUTRAL1', type: 'PROG/P', url: '/programs/zvneutral1' }]);
    const originalTransportDetails = client.transportDetails.getMockImplementation()!;
    client.transportDetails.mockImplementation(async () => {
      const details = await originalTransportDetails();
      return { ...details, objects: details.objects.map((entry: any) => ({ ...entry, 'tm:obj_func': '' })) };
    });
    const workflow = cleanupWorkflow(client, 'cleanup-neutral');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVNEUTRAL1' });

    await expect(workflow.apply('cleanup-neutral')).resolves.toMatchObject({
      status: 'success',
      plan: {
        status: 'COMPLETED_LOCAL_ABSENCE',
        transportDisposition: 'NEUTRAL_ENTRIES_VERIFIED',
        stages: expect.arrayContaining([expect.objectContaining({ stage: 'TRANSPORT_NEUTRAL_ENTRY_VERIFIED' })])
      }
    });
  });

  it('tolerates identical duplicate entries from the merged request/task transport view', async () => {
    // 真机实证形态（2026-09-30 sap-demo）：同一 neutral 条目逐字节重复两条
    //（请求级+任务级合并视图），去重后应判 NEUTRAL 而非误报 duplicate。
    const client = cleanupClient([{ name: 'ZVNEUTRAL2', type: 'PROG/P', url: '/programs/zvneutral2' }]);
    const originalTransportDetails = client.transportDetails.getMockImplementation()!;
    client.transportDetails.mockImplementation(async () => {
      const details = await originalTransportDetails();
      const neutral = { ...details.objects[0], 'tm:obj_func': '' };
      return { ...details, objects: [neutral, neutral] };
    });
    const workflow = cleanupWorkflow(client, 'cleanup-neutral-duplicate');
    await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVNEUTRAL2' });

    await expect(workflow.apply('cleanup-neutral-duplicate')).resolves.toMatchObject({
      status: 'success',
      plan: expect.objectContaining({
        status: 'COMPLETED_LOCAL_ABSENCE',
        transportDisposition: 'NEUTRAL_ENTRIES_VERIFIED'
      })
    });
  });

  it('requires the Service Binding SRVB and G4BA keys to share one neutral disposition', async () => {
    const client = cleanupClient([{
      name: 'ZVPSVB03', type: 'SRVB/SVB', url: '/businessservices/bindings/zvpsvb03'
    }]);
    const originalTransportDetails = client.transportDetails.getMockImplementation()!;
    client.transportDetails.mockImplementation(async () => {
      const details = await originalTransportDetails();
      return {
        ...details,
        objects: [
          { ...details.objects[0], 'tm:obj_func': '' },
          { 'tm:pgmid': 'R3TR', 'tm:type': 'G4BA', 'tm:name': 'ZVPSVB03', 'tm:obj_func': '' }
        ]
      };
    });
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-service-binding')
    );

    const preview = await workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'SERVICE_BINDING', name: 'ZVPSVB03' }) as any;
    expect(preview.plan.target.transportCompanionKeys).toEqual([{
      programId: 'R3TR', objectType: 'G4BA', objectName: 'ZVPSVB03'
    }]);
    await expect(workflow.apply('cleanup-service-binding')).resolves.toMatchObject({
      plan: { status: 'COMPLETED_LOCAL_ABSENCE', transportDisposition: 'NEUTRAL_ENTRIES_VERIFIED' }
    });
  });

  it('accepts function-group CTS evidence when SAPL technical names are normalized back to the business name', async () => {
    const client = cleanupClient([{ name: 'ZVFG7', type: 'FUGR/F', url: '/functions/groups/zvfg7' }]);
    client.transportInfo.mockResolvedValue({
      PGMID: 'R3TR',
      OBJECT: 'REPS',
      OBJECTNAME: 'SAPLZVFG7',
      LOCKS: {
        HEADER: { TRKORR: 'S4HK900009' },
        TASKS: [],
        OBJECT_KEY: { PGMID: 'R3TR', OBJECT: 'REPS', OBJ_NAME: 'SAPLZVFG7' }
      },
      TRANSPORTS: []
    } as never);
    client.transportDetails.mockResolvedValue({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D',
      objects: [{
        'tm:pgmid': 'R3TR',
        'tm:type': 'REPS',
        'tm:name': 'ZVFG7',
        'tm:dummy_uri': '',
        'tm:obj_info': '',
        'tm:obj_func': ''
      }],
      tasks: []
    } as never);

    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-fg-sapl')
    );
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'FUNCTION_GROUP', name: 'ZVFG7' })).resolves.toMatchObject({
      plan: { target: expect.objectContaining({ transportObjectName: 'SAPLZVFG7' }) }
    });

    await expect(workflow.apply('cleanup-fg-sapl')).resolves.toMatchObject({
      status: 'success',
      plan: {
        status: 'COMPLETED_LOCAL_ABSENCE',
        transportDisposition: 'NEUTRAL_ENTRIES_VERIFIED'
      }
    });
  });

  it('accepts the standard R3TR/FUGR business key for a function group', async () => {
    const client = cleanupClient([{ name: 'ZVFG8', type: 'FUGR/F', url: '/functions/groups/zvfg8' }]);
    client.transportInfo.mockResolvedValue({
      PGMID: 'LIMU', OBJECT: 'REPS', OBJECTNAME: 'SAPLZVFG8',
      LOCKS: { HEADER: { TRKORR: 'S4HK900009' }, TASKS: [], OBJECT_KEY: { PGMID: 'LIMU', OBJECT: 'REPS', OBJ_NAME: 'SAPLZVFG8' } },
      TRANSPORTS: []
    } as never);
    client.transportDetails.mockResolvedValue({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D',
      objects: [{ 'tm:pgmid': 'R3TR', 'tm:type': 'FUGR', 'tm:name': 'ZVFG8', 'tm:obj_func': '' }],
      tasks: []
    } as never);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-fg-r3tr')
    );
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'FUNCTION_GROUP', name: 'ZVFG8' })).resolves.toBeDefined();
    await expect(workflow.apply('cleanup-fg-r3tr')).resolves.toMatchObject({
      status: 'success', plan: { status: 'COMPLETED_LOCAL_ABSENCE', transportDisposition: 'NEUTRAL_ENTRIES_VERIFIED' }
    });
  });

  it('resolves a function module without the lossy FUGR quick-search filter', async () => {
    const client = cleanupClient([{ name: 'ZVFM11B', type: 'FUGR/FF', url: '/functions/groups/zvfg11/fmodules/zvfm11b' }]);
    client.searchObject.mockImplementation(async (query: string, type?: string) => (
      query === 'ZVFM11B' && type === undefined
        ? [{ 'adtcore:name': 'ZVFM11B', 'adtcore:type': 'FUGR/FF', 'adtcore:uri': '/functions/groups/zvfg11/fmodules/zvfm11b', 'adtcore:packageName': 'Z001' }]
        : []
    ));
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-fm-search')
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'FUNCTION_MODULE', name: 'ZVFM11B', parentName: 'ZVFG11' })).resolves.toBeDefined();
    expect(client.searchObject).toHaveBeenCalledWith('ZVFM11B', undefined, 20);
  });

  it('accepts the generated function-pool lock key for a frozen function-module parent', async () => {
    const client = cleanupClient([{ name: 'ZVFM12', type: 'FUGR/FF', url: '/functions/groups/zvfg12/fmodules/zvfm12' }]);
    client.searchObject.mockImplementation(async (query: string, type?: string) => (
      query === 'ZVFM12' && type === undefined
        ? [{ 'adtcore:name': 'ZVFM12', 'adtcore:type': 'FUGR/FF', 'adtcore:uri': '/functions/groups/zvfg12/fmodules/zvfm12', 'adtcore:packageName': 'Z001' }]
        : []
    ));
    client.transportInfo.mockResolvedValue({
      PGMID: 'LIMU', OBJECT: 'FUNC', OBJECTNAME: 'ZVFM12',
      LOCKS: { HEADER: { TRKORR: 'S4HK900009' }, TASKS: [], OBJECT_KEY: { PGMID: 'LIMU', OBJECT: 'REPS', OBJ_NAME: 'LZVFG12UXX' } },
      TRANSPORTS: []
    } as never);
    client.transportDetails.mockResolvedValue({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D',
      objects: [{ 'tm:pgmid': 'LIMU', 'tm:type': 'FUNC', 'tm:name': 'ZVFM12' }],
      tasks: []
    });
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-fm-lock')
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'FUNCTION_MODULE', name: 'ZVFM12', parentName: 'ZVFG12' })).resolves.toBeDefined();
  });

  it('accepts the generated function-pool CTS key for a function module', async () => {
    const client = cleanupClient([{ name: 'ZVFM13', type: 'FUGR/FF', url: '/functions/groups/zvfg13/fmodules/zvfm13' }]);
    client.searchObject.mockImplementation(async (query: string, type?: string) => (
      query === 'ZVFM13' && type === undefined && client.deleteObject.mock.calls.length === 0
        ? [{ 'adtcore:name': 'ZVFM13', 'adtcore:type': 'FUGR/FF', 'adtcore:uri': '/functions/groups/zvfg13/fmodules/zvfm13', 'adtcore:packageName': 'Z001' }]
        : []
    ));
    client.transportInfo.mockResolvedValue({
      PGMID: 'LIMU', OBJECT: 'FUNC', OBJECTNAME: 'ZVFM13',
      LOCKS: { HEADER: { TRKORR: 'S4HK900009' }, TASKS: [], OBJECT_KEY: { PGMID: 'LIMU', OBJECT: 'REPS', OBJ_NAME: 'LZVFG13UXX' } },
      TRANSPORTS: []
    } as never);
    client.transportDetails.mockResolvedValue({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D',
      objects: [
        { 'tm:pgmid': 'LIMU', 'tm:type': 'FUNC', 'tm:name': 'ZVFM13', 'tm:obj_func': 'D' },
        { 'tm:pgmid': 'LIMU', 'tm:type': 'REPS', 'tm:name': 'LZVFG13UXX', 'tm:obj_func': 'D' }
      ],
      tasks: []
    } as never);
    const workflow = new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => 'cleanup-fm-cts')
    );

    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'FUNCTION_MODULE', name: 'ZVFM13', parentName: 'ZVFG13' })).resolves.toMatchObject({
      plan: { target: { transportIdentityAliases: [{ programId: 'LIMU', objectType: 'REPS', objectName: 'LZVFG13UXX' }] } }
    });
    await expect(workflow.apply('cleanup-fm-cts')).resolves.toMatchObject({
      status: 'success', plan: { status: 'COMPLETED', transportDisposition: 'DELETION_ENTRY_VERIFIED' }
    });
  });
});

function cleanupWorkflow(client: ReturnType<typeof cleanupClient>, planId: string): RepositoryObjectCleanupWorkflow {
  return new RepositoryObjectCleanupWorkflow(
    client,
    new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
    validationContext,
    new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => planId)
  );
}

function cleanupClient(initial: Array<{ name: string; type: string; url: string }>) {
  const resources = new Map(initial.map(item => [item.type, { ...item, present: true }]));
  const transportObjects = initial.map(item => ({
    'tm:pgmid': 'R3TR', 'tm:type': item.type.split('/')[0], 'tm:name': item.name,
    'tm:dummy_uri': '', 'tm:obj_info': '', 'tm:obj_func': 'D'
  }));
  const client = {
    searchObject: jest.fn(async (query: string, type: string | undefined) => {
      const resource = type
        ? resources.get(type)
        : [...resources.values()].find(item => item.name === query);
      return resource?.present && resource.name === query
        ? [{
          'adtcore:name': resource.name,
          'adtcore:type': resource.type,
          'adtcore:uri': resource.url,
          'adtcore:packageName': 'Z001'
        }]
        : [];
    }),
    objectStructure: jest.fn(async (url: string) => {
      const resource = [...resources.values()].find(item => item.url === url)!;
      return {
        objectUrl: url,
        metaData: {
          'adtcore:name': resource.name,
          'adtcore:type': resource.type,
          'adtcore:version': 'active'
        }
      };
    }),
    getObjectSource: jest.fn(async () => ''),
    readControlledPackage: jest.fn(async (name: string) => ({ name, parentPackageName: 'Z001' })),
    transportInfo: jest.fn(async (url: string) => {
      const resource = [...resources.values()].find(item => item.url === url)!;
      return {
        PGMID: 'R3TR', OBJECT: resource.type.split('/')[0], OBJECTNAME: resource.name,
        LOCKS: {
          HEADER: { TRKORR: 'S4HK900009' }, TASKS: [],
          OBJECT_KEY: { PGMID: 'R3TR', OBJECT: resource.type.split('/')[0], OBJ_NAME: resource.name }
        },
        TRANSPORTS: []
      };
    }),
    transportDetails: jest.fn(async () => ({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D',
      objects: transportObjects,
      tasks: []
    })),
    lock: jest.fn(async () => ({ LOCK_HANDLE: 'LOCK-1' })),
    unLock: jest.fn(async () => ''),
    deleteObject: jest.fn(async (url: string) => {
      const resource = [...resources.values()].find(item => item.url === url)!;
      resource.present = false;
    })
  };
  return client as any;
}

describe('RepositoryObjectCleanupWorkflow recovery binding (recover-failed-create)', () => {
  // 失败创建计划查询的 mock：按 planId 返回不同状态的计划（字面量联合，不拓宽）
  const creationPlans = {
    view: jest.fn((id: string) => {
      const plans = {
        'aaaaaaaa-1111-4111-8111-0000000000f1': { transportRequest: 'S4HK900009', status: 'FAILED' as const, target: { objectKind: 'PROGRAM' as const, objectName: 'ZVPROG9' }, primaryError: { code: 'REMOTE_WRITE_FAILED' } },
        'bbbbbbbb-2222-4222-8222-0000000000f2': { transportRequest: 'S4HK900009', status: 'OUTCOME_UNKNOWN' as const, target: { objectKind: 'PROGRAM' as const, objectName: 'ZVPROG9' }, primaryError: { code: 'UNKNOWN_OUTCOME' } },
        'cccccccc-3333-4333-8333-0000000000f3': { transportRequest: 'S4HK900009', status: 'COMPENSATION_FAILED' as const, target: { objectKind: 'PROGRAM' as const, objectName: 'ZVPROG9' } },
        'dddddddd-4444-4444-8444-0000000000f4': { transportRequest: 'S4HK900009', status: 'APPLIED' as const, target: { objectKind: 'PROGRAM' as const, objectName: 'ZVPROG9' } },
        'eeeeeeee-5555-4555-8555-0000000000f5': { transportRequest: 'S4HK900009', status: 'FAILED' as const, target: { objectKind: 'PROGRAM' as const, objectName: 'ZVOTHER' } }
      };
      const plan = plans[id as keyof typeof plans];
      if (!plan) {
        throw Object.assign(new Error('Repository creation plan was not found.'), { code: 'PLAN_NOT_FOUND', stage: 'creation-plan' });
      }
      return plan;
    })
  };

  function recoveryWorkflow(client: ReturnType<typeof cleanupClient>, planId: string) {
    return new RepositoryObjectCleanupWorkflow(
      client,
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
      validationContext,
      new RepositoryObjectCleanupPlanStore(60_000, () => 1_000, () => planId),
      creationPlans
    );
  }

  beforeEach(() => { creationPlans.view.mockClear(); });

  it('binds a FAILED creation plan, freezes inactive-only leftovers, and records recovery provenance', async () => {
    // 半成品从未激活：active 结构读取失败，容错回退 inactive 并冻结 recoveryVersion
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    const originalStructure = client.objectStructure.getMockImplementation()!;
    client.objectStructure.mockImplementation(async (url: string, version?: string) => {
      if (version === 'active') throw new Error('Object ZVPROG9 has no active version');
      return originalStructure(url, version);
    });
    const workflow = recoveryWorkflow(client, 'recovery-1');

    const preview = await workflow.preview({ transportRequest: 'S4HK900009',
      objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1'
    }) as any;
    expect(preview.plan.recoveryOf).toMatchObject({
      creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1', creationPlanStatus: 'FAILED', primaryErrorCode: 'REMOTE_WRITE_FAILED'
    });
    expect(preview.review.recoveryOf).toMatchObject({ creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1' });
    expect(preview.plan.target).toMatchObject({ objectName: 'ZVPROG9', recoveryVersion: 'inactive' });

    // apply：按冻结的 inactive 版本重解析（不再触发 active 回退），删除 + 缺席 + 传输证据
    await expect(workflow.apply('recovery-1')).resolves.toMatchObject({ status: 'success', plan: { status: 'COMPLETED' } });
    expect(client.objectStructure.mock.calls.some(([, version]: any) => version === 'inactive')).toBe(true);
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    expect(workflow.status('recovery-1')).toMatchObject({
      status: 'COMPLETED',
      recoveryOf: { creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1', creationPlanStatus: 'FAILED' }
    });
  });

  it('binds OUTCOME_UNKNOWN and COMPENSATION_FAILED plans without an inactive fallback when active exists', async () => {
    for (const planId of ['bbbbbbbb-2222-4222-8222-0000000000f2', 'cccccccc-3333-4333-8333-0000000000f3']) {
      const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
      const workflow = recoveryWorkflow(client, `recovery-${planId.slice(0, 8)}`);
      const preview = await workflow.preview({ transportRequest: 'S4HK900009',
        objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: planId
      }) as any;
      expect(preview.plan.recoveryOf.creationPlanStatus).toBe(planId.startsWith('bbbbbbbb') ? 'OUTCOME_UNKNOWN' : 'COMPENSATION_FAILED');
      // 对象 active 可解析：不回退、不冻结 recoveryVersion
      expect(preview.plan.target.recoveryVersion).toBeUndefined();
    }
  });

  it('rejects binding to plans that are not failed creations', async () => {
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    const workflow = recoveryWorkflow(client, 'recovery-applied');
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'dddddddd-4444-4444-8444-0000000000f4' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED', stage: 'cleanup-recovery' });
    expect(client.deleteObject).not.toHaveBeenCalled();
  });

  it('rejects binding when the cleanup target does not match the plan target', async () => {
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    const workflow = recoveryWorkflow(client, 'recovery-other');
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'eeeeeeee-5555-4555-8555-0000000000f5' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'cleanup-recovery' });
    // 清理目标与计划目标不一致时连解析都不该发生
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('rejects a recovery request different from the request frozen in the failed creation plan', async () => {
    const client = cleanupClient([]);
    const workflow = recoveryWorkflow(client, 'recovery-other-request');
    await expect(workflow.preview({
      objectKind: 'PROGRAM', name: 'ZVPROG9', transportRequest: 'S4HK900010',
      creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1'
    })).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'cleanup-recovery' });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('rejects malformed plan ids and unknown plans', async () => {
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    const workflow = recoveryWorkflow(client, 'recovery-bad');
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'not a plan id!' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'cleanup-input' });
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'ffffffff-6666-4666-8666-0000000000f6' }))
      .rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('accepts zero transport entries as recovery evidence only for plan-bound recovery', async () => {
    // 半成品（从未激活的创建）删除后传输内容不变：恢复绑定计划以 absence + 零登记收敛；
    // 常规清理（无绑定）仍拒绝零登记证据。
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    // 删除后传输里完全没有该对象的任何条目
    client.transportDetails.mockImplementation(async () => ({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D', objects: client.deleteObject.mock.calls.length ? [] : [{ 'tm:pgmid': 'R3TR', 'tm:type': 'PROG', 'tm:name': 'ZVPROG9' }], tasks: []
    }));
    const bound = recoveryWorkflow(client, 'recovery-noentry');
    const preview = await bound.preview({ transportRequest: 'S4HK900009',
      objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1'
    }) as any;
    await expect(bound.apply(preview.plan.cleanupPlanId)).resolves.toMatchObject({
      status: 'success',
      plan: { status: 'COMPLETED_LOCAL_ABSENCE', transportDisposition: 'NO_TRANSPORT_ENTRY_VERIFIED' }
    });

    const plainClient = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    plainClient.transportDetails.mockImplementation(async () => ({
      'tm:number': 'S4HK900009', 'tm:type': 'K', 'tm:owner': 'TEST_USER', 'tm:status': 'D', objects: plainClient.deleteObject.mock.calls.length ? [] : [{ 'tm:pgmid': 'R3TR', 'tm:type': 'PROG', 'tm:name': 'ZVPROG9' }], tasks: []
    }));
    const plain = cleanupWorkflow(plainClient, 'plain-noentry');
    await plain.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9' });
    await expect(plain.apply('plain-noentry')).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED', stage: 'cleanup-transport'
    });
  });

  it.each([true, false])('retries the CTS read once after deletion (recovers: %s)', async recovers => {
    const client = cleanupClient([{ name: 'ZVPROG10', type: 'PROG/P', url: '/programs/zvprog10' }]);
    const workflow = cleanupWorkflow(client, 'cleanup-cts-check');
    await workflow.preview({
      transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG10'
    });
    const original = client.transportDetails.getMockImplementation();
    let postDeleteReads = 0;
    client.transportDetails.mockImplementation(async () => {
      if (client.deleteObject.mock.calls.length && (++postDeleteReads === 1 || !recovers)) {
        throw Object.assign(new Error('Request failed with status code 500'), { status: 500 });
      }
      return original();
    });

    const result = await workflow.apply('cleanup-cts-check');
    expect(postDeleteReads).toBe(2);
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
    const plan = workflow.status('cleanup-cts-check');
    expect(plan.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'ABSENCE_VERIFIED', success: true })
    ]));
    if (recovers) {
      expect(result).toMatchObject({ status: 'success', plan: { status: 'COMPLETED' } });
    } else {
      expect(result).toMatchObject({ status: 'partial', plan: { status: 'COMPLETED_WITH_CTS_CHECK_FAILED' } });
      expect(plan.primaryError?.message).toContain('HTTP 500');
      expect(result.nextStep).toContain('S4HK900009');
      await expect(workflow.apply('cleanup-cts-check')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
      expect(client.deleteObject).toHaveBeenCalledTimes(1);
    }
  });

  it('stays unavailable when no creation plan store is wired', async () => {
    const client = cleanupClient([{ name: 'ZVPROG9', type: 'PROG/P', url: '/programs/zvprog9' }]);
    const workflow = cleanupWorkflow(client, 'recovery-unwired');
    await expect(workflow.preview({ transportRequest: 'S4HK900009', objectKind: 'PROGRAM', name: 'ZVPROG9', creationPlanId: 'aaaaaaaa-1111-4111-8111-0000000000f1' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED', stage: 'cleanup-recovery' });
  });
});
