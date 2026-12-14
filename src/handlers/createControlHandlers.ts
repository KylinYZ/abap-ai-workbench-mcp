import { ToolExecutionGate } from '../lib/ToolExecutionGate.js';
import type { AuditLogger } from '../safe/AuditLogger.js';
import type { SafetyPolicy } from '../safe/SafetyPolicy.js';
import { DebugControlWorkflow } from '../safe/DebugControlWorkflow.js';
import { DebugOperationPlanStore } from '../safe/DebugOperationPlanStore.js';
import { DebugSessionAuthorizationStore } from '../safe/DebugSessionAuthorizationStore.js';
import { ObjectActivationPlanStore } from '../safe/ObjectActivationPlanStore.js';
import { ObjectActivationWorkflow } from '../safe/ObjectActivationWorkflow.js';
import { TransportCreationPlanStore } from '../safe/TransportCreationPlanStore.js';
import { TransportCreationWorkflow } from '../safe/TransportCreationWorkflow.js';
import { TransportCleanupPlanStore } from '../safe/TransportCleanupPlanStore.js';
import { TransportCleanupWorkflow } from '../safe/TransportCleanupWorkflow.js';
import { TransportReleasePlanStore } from '../safe/TransportReleasePlanStore.js';
import { TransportReleaseWorkflow } from '../safe/TransportReleaseWorkflow.js';
import type { ControlledConfirmation } from './controlledWritePorts.js';
import { SafeDebugHandlers } from './SafeDebugHandlers.js';
import { SafeActivationHandlers } from './SafeActivationHandlers.js';
import { SafeTransportCreationHandlers } from './SafeTransportCreationHandlers.js';

interface ControlOptions<Client> {
  client: Client;
  policy: SafetyPolicy;
  audit: Pick<AuditLogger, 'append'>;
  maxEntries: number;
  gate: Pick<ToolExecutionGate, 'run'>;
  confirmation: ControlledConfirmation;
}

type BasisResolver = () => Promise<number | undefined>;
type DebugPorts = ConstructorParameters<typeof DebugControlWorkflow>;
type ActivationClient = ConstructorParameters<typeof ObjectActivationWorkflow>[0];
type ReleaseClient = ConstructorParameters<typeof TransportReleaseWorkflow>[0];
type TransportClient = ConstructorParameters<typeof TransportCreationWorkflow>[0]
  & ConstructorParameters<typeof TransportCleanupWorkflow>[0] & ReleaseClient;

export function createSafeDebugHandlers(
  { client, policy, audit, maxEntries, gate, confirmation }: ControlOptions<DebugPorts[0]>,
  listenerClient?: DebugPorts[5]
) {
  const listenerGate = new ToolExecutionGate(1, 0);
  const workflow = new DebugControlWorkflow(client, policy,
    new DebugOperationPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries),
    new DebugSessionAuthorizationStore(policy.debugAuthTtlMs, () => Date.now(), undefined, maxEntries),
    audit, listenerClient);
  return new SafeDebugHandlers(workflow, {
    ...confirmation,
    applyConfirmed: input => {
      const isolated = listenerClient && workflow.status(input.debugOperationPlanId).operation.kind === 'CREATE_LISTENER';
      return (isolated ? listenerGate : gate).run(() => workflow.applyOperation(input));
    },
    authorizeConfirmed: (targetUser, debuggeeId) => gate.run(() => workflow.authorizeConfirmed(targetUser, debuggeeId))
  });
}

export function createSafeActivationHandlers(
  { client, policy, audit, maxEntries, gate, confirmation }: ControlOptions<ActivationClient>,
  knownBasisRelease: BasisResolver
) {
  const plans = new ObjectActivationPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries);
  const workflow = new ObjectActivationWorkflow(client, policy, plans, audit, knownBasisRelease);
  return new SafeActivationHandlers(workflow, {
    ...confirmation,
    applyConfirmed: (id, mode) => gate.run(() => workflow.apply(id, mode))
  });
}

export function createSafeTransportHandlers(
  { client, policy, audit, maxEntries, gate, confirmation }: ControlOptions<TransportClient>,
  knownBasisRelease: BasisResolver,
  reads?: { client: Pick<ReleaseClient, 'transportDetails'>; gate: Pick<ToolExecutionGate, 'run'> }
) {
  const creation = new TransportCreationWorkflow(client, policy,
    new TransportCreationPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries), audit, knownBasisRelease);
  const cleanup = new TransportCleanupWorkflow(client, policy,
    new TransportCleanupPlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries), audit);
  const release = new TransportReleaseWorkflow(client, policy,
    new TransportReleasePlanStore(policy.planTtlMs, () => Date.now(), undefined, maxEntries), audit, undefined,
    reads ? {
      release: number => gate.run(() => client.transportRelease(number)),
      readback: number => reads.gate.run(() => reads.client.transportDetails(number))
    } : undefined);
  return new SafeTransportCreationHandlers(creation, {
    ...confirmation,
    applyConfirmed: (id, mode) => gate.run(() => creation.apply(id, mode))
  }, cleanup, {
    ...confirmation,
    applyConfirmed: (id, mode) => gate.run(() => cleanup.apply(id, mode))
  }, release, {
    ...confirmation,
    applyConfirmed: (id, mode) => reads ? release.apply(id, mode) : gate.run(() => release.apply(id, mode))
  });
}
