import { randomUUID } from 'node:crypto';
import type { ADTClient } from '../adt/index.js';
import type { CompatibilityObservation } from '../config/SapCompatibilityObservation.js';
import type { ToolExecutionGate } from '../lib/ToolExecutionGate.js';
import type { AbapObjectCreationWorkflow } from '../safe/AbapObjectCreationWorkflow.js';
import type { AuditLogger } from '../safe/AuditLogger.js';
import type { RepositoryObjectCreationRegistry } from '../safe/RepositoryObjectCreationRegistry.js';
import type { SafetyPolicy } from '../safe/SafetyPolicy.js';
import { RepositoryObjectCreationPlanStore } from '../safe/RepositoryObjectCreationPlanStore.js';
import { RepositoryObjectCreationWorkflow } from '../safe/RepositoryObjectCreationWorkflow.js';
import { RepositoryObjectCleanupPlanStore } from '../safe/RepositoryObjectCleanupPlanStore.js';
import { RepositoryObjectCleanupWorkflow } from '../safe/RepositoryObjectCleanupWorkflow.js';
import { RepositoryCreationConfirmationChallengeStore } from '../safe/RepositoryCreationConfirmationChallengeStore.js';
import { createRepositoryCreationConfirmationProvider } from '../safe/RepositoryCreationConfirmationProvider.js';
import { CloneObjectWorkflow } from '../safe/CloneObjectWorkflow.js';
import { RenameControlledWorkflow } from '../safe/RenameControlledWorkflow.js';
import { PackageCreationAdapter } from '../safe/adapters/PackageCreationAdapter.js';
import { DatabaseTableCreationAdapter } from '../safe/adapters/DatabaseTableCreationAdapter.js';
import { AbapSourceCreationAdapter, FunctionGroupIncludeCreationAdapter } from '../safe/adapters/AbapSourceCreationAdapter.js';
import { FunctionGroupCreationAdapter } from '../safe/adapters/FunctionGroupCreationAdapter.js';
import { SourceObjectCreationAdapter } from '../safe/adapters/SourceObjectCreationAdapter.js';
import { ServiceBindingCreationAdapter } from '../safe/adapters/ServiceBindingCreationAdapter.js';
import { StructureCreationAdapter } from '../safe/adapters/StructureCreationAdapter.js';
import { TypeGroupCreationAdapter } from '../safe/adapters/TypeGroupCreationAdapter.js';
import { TableTypeCreationAdapter } from '../safe/adapters/TableTypeCreationAdapter.js';
import { LockObjectCreationAdapter } from '../safe/adapters/LockObjectCreationAdapter.js';
import { LogicalExternalSchemaCreationAdapter } from '../safe/adapters/LogicalExternalSchemaCreationAdapter.js';
import { NumberRangeObjectCreationAdapter } from '../safe/adapters/NumberRangeObjectCreationAdapter.js';
import { SapObjectTypeCreationAdapter } from '../safe/adapters/SapObjectTypeCreationAdapter.js';
import { SapObjectNodeTypeCreationAdapter } from '../safe/adapters/SapObjectNodeTypeCreationAdapter.js';
import { ChangeDocumentObjectCreationAdapter } from '../safe/adapters/ChangeDocumentObjectCreationAdapter.js';
import { DataElementCreationAdapter, DomainCreationAdapter } from '../safe/adapters/DdicPrimitiveCreationAdapter.js';
import { MessageClassCreationAdapter } from '../safe/adapters/MessageClassCreationAdapter.js';
import { RepositoryObjectCreationHandlers } from './RepositoryObjectCreationHandlers.js';
import { CloneObjectHandlers } from './CloneObjectHandlers.js';
import { RenameControlledHandlers } from './RenameControlledHandlers.js';
import { type ControlledConfirmation, withWriteGate } from './controlledWritePorts.js';

interface RepositoryOptions {
  client: ADTClient;
  policy: SafetyPolicy;
  audit: Pick<AuditLogger, 'append'>;
  gate: Pick<ToolExecutionGate, 'run'>;
  maxEntries: number;
  registry: RepositoryObjectCreationRegistry;
  creationWorkflow: AbapObjectCreationWorkflow;
  confirmation: ControlledConfirmation;
  environment: NodeJS.ProcessEnv;
  observeCompatibility(observation: CompatibilityObservation): void;
  effectiveBasisRelease(): number | undefined;
  resolveBasisRelease(): Promise<number | undefined>;
}

function creationAdapters({ client, policy, creationWorkflow, observeCompatibility, effectiveBasisRelease }: RepositoryOptions) {
  return [
    new AbapSourceCreationAdapter('PROGRAM', creationWorkflow),
    new FunctionGroupCreationAdapter(creationWorkflow),
    new AbapSourceCreationAdapter('FUNCTION_MODULE', creationWorkflow),
    new FunctionGroupIncludeCreationAdapter(creationWorkflow),
    new PackageCreationAdapter(client, policy),
    new DatabaseTableCreationAdapter(client, policy),
    new StructureCreationAdapter(client, policy),
    new TypeGroupCreationAdapter(client, policy),
    new TableTypeCreationAdapter(client, policy),
    new LockObjectCreationAdapter(client, policy),
    new LogicalExternalSchemaCreationAdapter(client, policy),
    new NumberRangeObjectCreationAdapter(client, policy),
    new SapObjectTypeCreationAdapter(client, policy),
    new SapObjectNodeTypeCreationAdapter(client, policy),
    new ChangeDocumentObjectCreationAdapter(client, policy),
    new DomainCreationAdapter(client, policy, observeCompatibility),
    new DataElementCreationAdapter(client, policy, observeCompatibility, effectiveBasisRelease),
    new MessageClassCreationAdapter(client, policy, observeCompatibility),
    new SourceObjectCreationAdapter('ABAP_CLASS', client, policy, { observe: observeCompatibility }),
    new SourceObjectCreationAdapter('ABAP_INTERFACE', client, policy),
    new SourceObjectCreationAdapter('PROGRAM_INCLUDE', client, policy),
    new SourceObjectCreationAdapter('CDS_DATA_DEFINITION', client, policy, {
      observe: observeCompatibility, currentBasisRelease: effectiveBasisRelease
    }),
    new SourceObjectCreationAdapter('CDS_ACCESS_CONTROL', client, policy),
    new SourceObjectCreationAdapter('CDS_METADATA_EXTENSION', client, policy),
    new SourceObjectCreationAdapter('CDS_ANNOTATION_DEFINITION', client, policy),
    new SourceObjectCreationAdapter('SERVICE_DEFINITION', client, policy),
    new SourceObjectCreationAdapter('BEHAVIOR_DEFINITION', client, policy),
    new SourceObjectCreationAdapter('CDS_TYPE', client, policy),
    new SourceObjectCreationAdapter('CDS_ASPECT', client, policy),
    new SourceObjectCreationAdapter('CDS_ENTITY_BUFFER', client, policy),
    new ServiceBindingCreationAdapter(client, policy)
  ];
}

export function createRepositoryHandlers(options: RepositoryOptions) {
  const { client, policy, audit, gate, maxEntries, registry, confirmation, environment, resolveBasisRelease } = options;
  const context = {
    systemHost: policy.systemHost, client: policy.client, sapUser: policy.sapUser,
    systemRole: policy.systemRole, toolProfile: policy.toolProfile, allowedNamespaces: [...policy.allowedNamespaces]
  };
  const plans = new RepositoryObjectCreationPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries);
  const create = new RepositoryObjectCreationWorkflow(registry, context, plans, creationAdapters(options), resolveBasisRelease);
  const cleanup = new RepositoryObjectCleanupWorkflow(client, registry, context,
    new RepositoryObjectCleanupPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries), plans, resolveBasisRelease);
  const sessionId = randomUUID();
  const provider = createRepositoryCreationConfirmationProvider({
    environment, platform: process.platform, confirmationAutoApprove: confirmation.autoApprove(),
    supportsFormElicitation: confirmation.supportsFormElicitation, elicitInput: confirmation.elicitInput
  });
  const creation = new RepositoryObjectCreationHandlers(registry, context, create, {
    provider, sessionId, challengeStore: new RepositoryCreationConfirmationChallengeStore(),
    applyConfirmed: id => gate.run(() => create.apply(id)),
    audit: event => audit.append({
      correlationId: `repository-confirmation:${event.plan.creationPlanId}`,
      creationPlanId: event.plan.creationPlanId,
      eventType: `REPOSITORY_CREATION_CONFIRMATION_${event.challengeStatus}`,
      systemHost: event.plan.systemHost, client: event.plan.client, systemRole: event.plan.systemRole,
      objectType: event.plan.target.objectKind, objectName: event.plan.target.objectName,
      parentObject: event.plan.target.parentName,
      packageName: event.plan.target.packageName || event.plan.target.parentName,
      transportRequest: event.plan.transportRequest, targetHash: event.plan.payloadHash,
      confirmationMode: event.providerMode, resultSummary: event.action, success: event.challengeStatus !== 'CANCELLED'
    })
  }, cleanup, {
    provider, sessionId: `${sessionId}:cleanup`,
    applyConfirmed: id => gate.run(() => cleanup.apply(id)),
    audit: event => audit.append({
      correlationId: `repository-cleanup-confirmation:${event.plan.cleanupPlanId}`,
      creationPlanId: event.plan.cleanupPlanId,
      eventType: `REPOSITORY_CLEANUP_CONFIRMATION_${event.challengeStatus}`,
      systemHost: event.plan.systemHost, client: event.plan.client, systemRole: event.plan.systemRole,
      objectType: event.plan.target.objectKind, objectName: event.plan.target.objectName,
      packageName: event.plan.target.packageName,
      transportRequest: event.plan.transportRequest, targetHash: event.plan.payloadHash,
      confirmationMode: event.providerMode, resultSummary: event.action, success: event.challengeStatus !== 'CANCELLED'
    })
  }, resolveBasisRelease);

  let sharedClone: CloneObjectWorkflow | undefined;
  const cloneWorkflow = () => sharedClone ??= new CloneObjectWorkflow({
    http: client.httpClient, creation: create, policy, audit
  }, policy.planTtlMs, maxEntries);
  return {
    creation,
    clone: () => new CloneObjectHandlers(withWriteGate(gate, cloneWorkflow()), confirmation),
    rename: () => new RenameControlledHandlers(withWriteGate(gate, new RenameControlledWorkflow({
      http: client.httpClient, clone: cloneWorkflow(), cleanup, policy, audit
    }, policy.planTtlMs, maxEntries)), confirmation)
  };
}
