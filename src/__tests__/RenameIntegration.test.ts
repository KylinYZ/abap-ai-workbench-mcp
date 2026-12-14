import { vi } from 'vitest';
import { RenameControlledHandlers } from '../handlers/RenameControlledHandlers.js';
import { CloneObjectWorkflow } from '../safe/CloneObjectWorkflow.js';
import { RenameControlledWorkflow, type RenameObjectPlanView } from '../safe/RenameControlledWorkflow.js';
import { RepositoryObjectCleanupPlanStore } from '../safe/RepositoryObjectCleanupPlanStore.js';
import { RepositoryObjectCleanupWorkflow } from '../safe/RepositoryObjectCleanupWorkflow.js';
import { RepositoryObjectCreationRegistry } from '../safe/RepositoryObjectCreationRegistry.js';
import { SafetyPolicy } from '../safe/SafetyPolicy.js';
import { INITIAL_REPOSITORY_CREATION_CAPABILITIES } from '../safe/repositoryCreationCapabilities.js';

const oldName = 'ZRENAME_OLD';
const newName = 'ZRENAME_NEW';
const packageName = 'Z001';
const transportRequest = 'DEVK900123';
const objectUrl = '/sap/bc/adt/programs/programs/zrename_old';
const sourceUrl = `${objectUrl}/source/main`;
const cleanupPlanId = 'cleanup-1';
const context = {
  systemHost: 'dev.example.test', client: '100', sapUser: 'TEST_USER',
  systemRole: 'DEV', toolProfile: 'development-workbench' as const, allowedNamespaces: ['Z']
};

function fixture({ failCtsReadback = false } = {}) {
  let oldPresent = true;
  let source = "REPORT zrename_old.\nWRITE / 'before'.";
  const http = {
    request: vi.fn(async (url: string) => {
      expect(url).toBe(sourceUrl);
      return { status: oldPresent ? 200 : 404, body: oldPresent ? source : '', headers: {} };
    })
  };
  const client = {
    searchObject: vi.fn(async (name: string, type?: string) => oldPresent && name === oldName && type === 'PROG/P'
      ? [{ 'adtcore:name': oldName, 'adtcore:type': 'PROG/P', 'adtcore:uri': objectUrl, 'adtcore:packageName': packageName }]
      : []),
    objectStructure: vi.fn(async (url: string) => ({
      objectUrl: url, links: [], metaData: {
        'adtcore:name': oldName, 'adtcore:type': 'PROG/P', 'adtcore:version': 'active',
        'adtcore:changedAt': 0, 'adtcore:createdAt': 0, 'adtcore:language': 'EN',
        'adtcore:changedBy': context.sapUser, 'adtcore:responsible': context.sapUser
      }
    })),
    getObjectSource: vi.fn(async () => source),
    readControlledPackage: vi.fn(async (name: string) => ({ name })),
    transportInfo: vi.fn(async () => ({
      PGMID: 'R3TR', OBJECT: 'PROG', OBJECTNAME: oldName, DEVCLASS: packageName,
      OPERATION: 'I', CTEXT: '', KORRFLAG: '', AS4USER: context.sapUser, PDEVCLASS: '', DLVUNIT: '',
      NAMESPACE: '', RESULT: '', RECORDING: '', EXISTING_REQ_ONLY: '', TRANSPORTS: [],
      LOCKS: {
        HEADER: {
          TRKORR: transportRequest, TRFUNCTION: 'K', TRSTATUS: 'D', TARSYSTEM: '',
          AS4USER: context.sapUser, AS4DATE: '', AS4TIME: '', AS4TEXT: '', CLIENT: context.client
        },
        TASKS: [],
        OBJECT_KEY: { PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: oldName }
      }
    })),
    transportDetails: vi.fn(async (_request: string) => {
      if (!oldPresent && failCtsReadback) {
        throw Object.assign(new Error('CTS readback failed'), { status: 500 });
      }
      return {
        'tm:number': transportRequest, 'tm:type': 'K', 'tm:owner': context.sapUser, 'tm:status': 'D',
        'tm:desc': '', 'tm:uri': '', tasks: [], links: [],
        objects: [{
          'tm:pgmid': 'R3TR', 'tm:type': 'PROG', 'tm:name': oldName,
          'tm:dummy_uri': '', 'tm:obj_info': '', ...(oldPresent ? {} : { 'tm:obj_func': 'D' })
        }]
      };
    }),
    lock: vi.fn(async () => ({ LOCK_HANDLE: 'LOCK-1' })),
    unLock: vi.fn(async () => ''),
    deleteObject: vi.fn(async (_url: string, _lockHandle: string, _transport?: string) => { oldPresent = false; })
  };
  const creation = {
    preview: vi.fn(async (_request: Record<string, unknown>) => ({ plan: { creationPlanId: 'creation-1' } })),
    apply: vi.fn(async (_id: string) => ({ status: 'success', plan: { status: 'APPLIED' } })),
    status: vi.fn(() => ({ status: 'APPLIED' }))
  };
  const policy = new SafetyPolicy({
    sapUrl: `https://${context.systemHost}`, sapClient: context.client, sapUser: context.sapUser,
    systemRole: context.systemRole, toolProfile: context.toolProfile, allowedNamespaces: 'Z'
  });
  const audit = { append: vi.fn(async () => undefined) };
  const cleanup = new RepositoryObjectCleanupWorkflow(
    client,
    new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES),
    context,
    new RepositoryObjectCleanupPlanStore(60_000, () => 1000, () => cleanupPlanId)
  );
  const clone = new CloneObjectWorkflow({ http, creation, policy, audit });
  const rename = new RenameControlledWorkflow({ http, clone, cleanup, policy, audit });

  async function preview() {
    const result = await rename.preview({ objectType: 'PROGRAM', oldName, newName, packageName, transport: transportRequest });
    return (result.plan as RenameObjectPlanView).renamePlanId;
  }

  return { rename, cleanup, client, creation, http, preview, changeSource: (value: string) => { source = value; } };
}

describe('controlled rename integration', () => {
  it('passes the parent request through real clone and cleanup workflows', async () => {
    const { rename, cleanup, client, creation, preview } = fixture();
    const renamePlanId = await preview();
    expect(creation.preview).not.toHaveBeenCalled();
    expect(client.searchObject).not.toHaveBeenCalled();

    const result = await rename.applyConfirmed(renamePlanId);
    expect(creation.preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      objectKind: 'PROGRAM', name: newName, packageName, transportRequest,
      source: `REPORT ${newName}.\nWRITE / 'before'.`
    }));
    expect(creation.apply).toHaveBeenCalledExactlyOnceWith('creation-1');
    expect(client.transportDetails).toHaveBeenCalledWith(transportRequest);
    expect(client.deleteObject).toHaveBeenCalledExactlyOnceWith(objectUrl, 'LOCK-1', transportRequest);
    expect(creation.apply.mock.invocationCallOrder[0]).toBeLessThan(client.deleteObject.mock.invocationCallOrder[0]);
    expect(cleanup.status(cleanupPlanId)).toMatchObject({ status: 'COMPLETED', transportRequest });
    expect(result).toMatchObject({ status: 'success', plan: { status: 'SUCCEEDED' } });
  });

  it('rejects source drift before creating or deleting an object', async () => {
    const { rename, client, creation, preview, changeSource } = fixture();
    const renamePlanId = await preview();
    changeSource("REPORT zrename_old.\nWRITE / 'after!'.");

    await expect(rename.applyConfirmed(renamePlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(creation.preview).not.toHaveBeenCalled();
    expect(creation.apply).not.toHaveBeenCalled();
    expect(client.deleteObject).not.toHaveBeenCalled();
    expect(rename.status(renamePlanId).status).toBe('FAILED');
  });

  it('rechecks the source under the cleanup lock after creating the new object', async () => {
    const { rename, cleanup, client, creation, http, preview, changeSource } = fixture();
    const renamePlanId = await preview();
    creation.apply.mockImplementationOnce(async () => {
      changeSource("REPORT zrename_old.\nWRITE / 'after!'.");
      return { status: 'success', plan: { status: 'APPLIED' } };
    });

    await expect(rename.applyConfirmed(renamePlanId)).resolves.toMatchObject({
      status: 'partial', plan: { status: 'PARTIAL_RENAME' },
      cleanupError: expect.stringContaining('Deletion was blocked')
    });
    expect(creation.apply).toHaveBeenCalledExactlyOnceWith('creation-1');
    expect(client.lock).toHaveBeenCalledExactlyOnceWith(objectUrl, 'MODIFY');
    expect(client.lock.mock.invocationCallOrder[0]).toBeLessThan(http.request.mock.invocationCallOrder.at(-1)!);
    expect(client.unLock).toHaveBeenCalledExactlyOnceWith(objectUrl, 'LOCK-1');
    expect(client.deleteObject).not.toHaveBeenCalled();
    expect(cleanup.status(cleanupPlanId)).toMatchObject({
      status: 'FAILED', primaryError: { code: 'STATE_DRIFT', stage: 'rename-cleanup-source' }
    });
  });

  it('preserves the CTS warning when deletion is verified but transport readback fails', async () => {
    const { rename, cleanup, client, preview } = fixture({ failCtsReadback: true });
    const renamePlanId = await preview();

    const handlers = new RenameControlledHandlers(rename, {
      supportsFormElicitation: () => true,
      elicitInput: async () => ({ action: 'accept', content: { decision: 'apply' } })
    });
    const response = await handlers.handle('applyControlledRename', { renamePlanId });
    expect(response.structuredContent.status).toBe('partial');
    expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
    const result = response.structuredContent.result;
    expect(client.deleteObject).toHaveBeenCalledExactlyOnceWith(objectUrl, 'LOCK-1', transportRequest);
    expect(cleanup.status(cleanupPlanId)).toMatchObject({
      status: 'COMPLETED_WITH_CTS_CHECK_FAILED', transportRequest,
      stages: expect.arrayContaining([expect.objectContaining({ stage: 'ABSENCE_VERIFIED', success: true })])
    });
    expect(result).toMatchObject({
      status: 'partial', plan: { status: 'PARTIAL_RENAME' },
      cleanup: { status: 'partial', plan: { status: 'COMPLETED_WITH_CTS_CHECK_FAILED', transportRequest } }
    });
    await expect(rename.applyConfirmed(renamePlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(client.deleteObject).toHaveBeenCalledTimes(1);
  });
});
