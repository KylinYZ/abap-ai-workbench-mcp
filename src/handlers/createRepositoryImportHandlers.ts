import { createImportObjectShell, type ADTClient } from '../adt/index.js';
import {
  RepositoryObjectImportWorkflow,
  type RepositoryImportAdtClient,
  type RepositoryImportAuditSink
} from '../safe/RepositoryObjectImportWorkflow.js';
import type { SafetyPolicy } from '../safe/SafetyPolicy.js';
import { RepositoryObjectImportHandlers, type RepositoryImportConfirmationOptions } from './RepositoryObjectImportHandlers.js';

interface RepositoryImportOptions {
  client: Pick<ADTClient,
    'searchObject' | 'objectStructure' | 'getObjectSource' | 'setObjectSource' | 'lock' | 'unLock' |
    'activate' | 'readControlledPackage' | 'transportInfo' | 'transportDetails' | 'runQuery' | 'httpClient'>;
  readClient: Pick<RepositoryImportAdtClient,
    'searchObject' | 'getObjectSource' | 'readControlledPackage' | 'transportInfo' | 'transportDetails' | 'runQuery'>;
  audit: RepositoryImportAuditSink;
  policy: SafetyPolicy;
  maxEntries: number;
  parallelReads: boolean;
  knownBasisRelease: () => Promise<number | undefined>;
  confirmation: Pick<RepositoryImportConfirmationOptions, 'supportsFormElicitation' | 'elicitInput' | 'autoApprove'>;
}

export function createRepositoryImportHandlers({
  client, readClient, audit, policy, maxEntries, parallelReads, knownBasisRelease, confirmation
}: RepositoryImportOptions): RepositoryObjectImportHandlers {
  // 锁/写/激活是 stateful 专属，必须绑写域主会话（与受控创建链同面）。
  const repositoryImportClient: RepositoryImportAdtClient = {
    searchObject: (query, objType, max) => client.searchObject(query, objType, max),
    objectStructure: (objectUrl, version) => client.objectStructure(objectUrl, version),
    getObjectSource: (objectSourceUrl, options) => client.getObjectSource(objectSourceUrl, options),
    setObjectSource: (objectSourceUrl, source, lockHandle, transport) =>
      client.setObjectSource(objectSourceUrl, source, lockHandle, transport),
    lock: (objectUrl, accessMode) => client.lock(objectUrl, accessMode),
    unLock: (objectUrl, lockHandle) => client.unLock(objectUrl, lockHandle),
    activate: (object, preauditRequested) => client.activate(object, preauditRequested),
    activateBatch: (objects, preauditRequested) => client.activate(objects, preauditRequested),
    readControlledPackage: packageName => client.readControlledPackage(packageName),
    transportInfo: (objectUrl, devClass, operation) => client.transportInfo(objectUrl, devClass, operation),
    transportDetails: transportNumber => client.transportDetails(transportNumber),
    runQuery: (sql, limit, decode) => client.runQuery(sql, limit, decode),
    createImportShell: input => createImportObjectShell(client.httpClient, input)
  };
  const repositoryImportWorkflow = new RepositoryObjectImportWorkflow({
    client: repositoryImportClient,
    readClient,
    parallelReads,
    resolveBasisRelease: knownBasisRelease,
    policy,
    audit
  }, policy.planTtlMs, maxEntries);
  return new RepositoryObjectImportHandlers(repositoryImportWorkflow, {
    ...confirmation,
    planSummary: planId => {
      const plan = repositoryImportWorkflow.status(planId);
      return {
        packageName: plan.packageName,
        objectCount: plan.objects.length,
        createCount: plan.objects.filter(item => item.action === 'create').length,
        updateCount: plan.objects.filter(item => item.action === 'update').length,
        skipCount: plan.skips.length,
        plannedFileCount: plan.files.filter(file => file.status === 'PLANNED').length,
        restrictedFileCount: plan.files.filter(file => file.status === 'RESTRICTED').length,
        systemHost: plan.systemHost,
        client: plan.client
      };
    }
  });
}
