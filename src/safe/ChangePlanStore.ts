import { randomBytes } from 'crypto';
import { SafeAbapError } from './errors.js';
import type { ChangePlan, ChangePlanStatus, ChangePlanView } from './types.js';

export class ChangePlanStore {
  private readonly plans = new Map<string, ChangePlan>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly createId: () => string = () => randomBytes(16).toString('hex'),
    private readonly maxEntries: number = 100,
    private readonly rollbackFailedRetentionMs: number = 86_400_000
  ) {}

  create(plan: Omit<ChangePlan, 'changePlanId' | 'createdAt' | 'expiresAt' | 'status' | 'stages'>): ChangePlan {
    this.cleanupPayloads();
    this.evictRemovablePlans();
    if (this.plans.size >= this.maxEntries) {
      throw new SafeAbapError(
        'PLAN_CAPACITY_FULL',
        'plan',
        'Change plan capacity is full; active and retained recovery plans cannot be evicted safely.'
      );
    }
    const createdAt = this.now();
    const stored: ChangePlan = {
      ...plan,
      changePlanId: this.createId(),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      status: 'PREVIEWED',
      stages: []
    };
    this.plans.set(stored.changePlanId, stored);
    return stored;
  }

  get(changePlanId: string): ChangePlan {
    this.cleanupPayloads();
    const plan = this.plans.get(changePlanId);
    if (!plan) {
      throw new SafeAbapError('PLAN_NOT_FOUND', 'plan', 'Change plan was not found in this process. A restart, different session, or eviction may have removed it. Check audit and read active/inactive SAP source independently before creating another write plan.');
    }
    return plan;
  }

  beginApply(changePlanId: string): ChangePlan {
    const plan = this.get(changePlanId);
    if (plan.status === 'EXPIRED') {
      throw new SafeAbapError('PLAN_EXPIRED', 'plan', 'Change plan has expired. Create a new preview.');
    }
    if (plan.status !== 'PREVIEWED') {
      throw new SafeAbapError('PLAN_ALREADY_CONSUMED', 'plan', `Change plan is already ${plan.status.toLowerCase()}.`);
    }
    plan.status = 'APPLYING';
    return plan;
  }

  setStatus(changePlanId: string, status: ChangePlanStatus): ChangePlan {
    const plan = this.get(changePlanId);
    plan.status = status;
    if (isTerminal(status)) {
      plan.terminalAt = this.now();
      if (!needsRecoveryRetention(status)) this.purgePayload(plan);
    } else {
      plan.terminalAt = undefined;
    }
    this.cleanupPayloads();
    return plan;
  }

  view(changePlanId: string): ChangePlanView {
    const plan = this.get(changePlanId);
    return {
      changePlanId: plan.changePlanId,
      createdAt: new Date(plan.createdAt).toISOString(),
      expiresAt: new Date(plan.expiresAt).toISOString(),
      status: plan.status,
      systemHost: plan.systemHost,
      client: plan.client,
      object: plan.object,
      transportRequest: plan.transportRequest,
      transportValidation: plan.transportValidation ? { ...plan.transportValidation } : undefined,
      originalHash: plan.originalHash,
      targetHash: plan.targetHash,
      diffSummary: plan.diffSummary,
      sourceInput: plan.sourceInput,
      syntaxMessages: plan.syntaxMessages,
      stages: [...plan.stages],
      primaryError: plan.primaryError,
      executionPhase: plan.executionPhase,
      ...(plan.writeEvidence ? { writeEvidence: { ...plan.writeEvidence } } : {}),
      execution: executionView(plan),
      rollbackAttempted: plan.rollbackAttempted,
      rollbackSucceeded: plan.rollbackSucceeded,
      unlockSucceeded: plan.unlockSucceeded,
      verifiedSourceHash: plan.verifiedSourceHash,
      sourceMatchType: plan.sourceMatchType,
      rollbackVerifiedSourceHash: plan.rollbackVerifiedSourceHash,
      rollbackSourceMatchType: plan.rollbackSourceMatchType
    };
  }

  private cleanupPayloads(): void {
    const timestamp = this.now();
    for (const plan of this.plans.values()) {
      if (plan.status === 'PREVIEWED' && timestamp >= plan.expiresAt) {
        plan.status = 'EXPIRED';
        plan.terminalAt = timestamp;
        this.purgePayload(plan);
      } else if (
        needsRecoveryRetention(plan.status)
        && plan.terminalAt !== undefined
        && timestamp - plan.terminalAt >= this.rollbackFailedRetentionMs
      ) {
        this.purgePayload(plan);
      }
    }
  }

  private evictRemovablePlans(): void {
    while (this.plans.size >= this.maxEntries) {
      const removable = [...this.plans.values()]
        .filter(plan => this.isRemovable(plan))
        .sort((left, right) => (left.terminalAt || left.createdAt) - (right.terminalAt || right.createdAt))[0];
      if (!removable) return;
      this.plans.delete(removable.changePlanId);
    }
  }

  private isRemovable(plan: ChangePlan): boolean {
    if (!isTerminal(plan.status)) return false;
    if (!needsRecoveryRetention(plan.status)) return true;
    return plan.terminalAt !== undefined && this.now() - plan.terminalAt >= this.rollbackFailedRetentionMs;
  }

  private purgePayload(plan: ChangePlan): void {
    plan.originalSource = '';
    plan.targetSource = '';
    plan.diff = '';
  }
}

function isTerminal(status: ChangePlanStatus): boolean {
  return status === 'APPLIED'
    || status === 'ROLLED_BACK'
    || status === 'ROLLBACK_FAILED'
    || status === 'OUTCOME_UNKNOWN'
    || status === 'EXPIRED'
    || status === 'FAILED';
}

function needsRecoveryRetention(status: ChangePlanStatus): boolean {
  return status === 'ROLLBACK_FAILED' || status === 'OUTCOME_UNKNOWN';
}

function executionView(plan: ChangePlan): NonNullable<ChangePlanView['execution']> {
  const started = plan.status === 'APPLYING' || plan.stages.some(stage => stage.stage === 'APPLY_STARTED');
  const sourceWriteAttempted = plan.executionPhase === 'WRITE_REQUEST_SENT'
    || plan.executionPhase === 'OUTCOME_UNKNOWN'
    || plan.stages.some(stage => stage.stage === 'SOURCE_WRITTEN');
  const lastCompletedStage = [...plan.stages].reverse().find(stage => stage.success)?.stage;
  const outcome = plan.executionPhase === 'OUTCOME_UNKNOWN' || plan.status === 'ROLLBACK_FAILED' || plan.unlockSucceeded === false
    ? 'REQUIRES_INSPECTION'
    : plan.status === 'APPLIED' ? 'APPLIED'
      : plan.status === 'ROLLED_BACK' ? 'RESTORED'
        : plan.status === 'EXPIRED' ? 'EXPIRED'
          : plan.status === 'FAILED' ? 'FAILED_BEFORE_WRITE'
            : started ? 'IN_PROGRESS' : 'NOT_STARTED';
  const instructions: Record<typeof outcome, string> = {
    NOT_STARTED: 'Apply this frozen plan using the configured confirmation policy before it expires.',
    IN_PROGRESS: 'Poll this same plan in the original server session. A client timeout does not establish whether the server operation finished. Do not repeat apply.',
    APPLIED: 'Activated source readback matched this plan. Use an independent read to verify SAP state when reconnecting.',
    RESTORED: 'Original source was restored, activated, and read back. Resolve the reported error before a new preview.',
    FAILED_BEFORE_WRITE: 'No source write was attempted. Inspect the failed stage, resolve it, and create a new preview.',
    REQUIRES_INSPECTION: 'Use read-only inspection of active/inactive source, locks, transport, and audit. Replaying this plan is blocked. Decide recovery after the SAP outcome is established.',
    EXPIRED: 'This preview expired before apply. Create a new preview from the current SAP source.'
  };
  return { started, sourceWriteAttempted, outcome, lastCompletedStage, nextStep: instructions[outcome] };
}
