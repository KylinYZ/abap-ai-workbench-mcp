import { SafeAbapError } from './errors.js';

interface TimedPlan {
  status: string;
  expiresAtMs: number;
}

export class BoundedPlanStore<Plan extends TimedPlan> {
  private readonly entries = new Map<string, Plan>();

  constructor(
    private readonly maxEntries = 100,
    private readonly now: () => number = Date.now,
    private readonly releasePayload?: (plan: Plan) => void
  ) {}

  get(id: string): Plan | undefined {
    const plan = this.entries.get(id);
    if (plan) this.expire(plan, this.now());
    return plan;
  }

  set(id: string, plan: Plan): void {
    const timestamp = this.now();
    let removable: string | undefined;
    for (const [key, stored] of this.entries) {
      this.expire(stored, timestamp);
      if (['EXPIRED', 'SUCCEEDED', 'APPLIED', 'FAILED'].includes(stored.status)) removable ??= key;
    }
    if (this.entries.size >= this.maxEntries) {
      if (removable === undefined) {
        throw new SafeAbapError('PLAN_CAPACITY_FULL', 'plan', 'No completed plan can be evicted safely. Check active and unresolved plans.');
      }
      this.entries.delete(removable);
    }
    this.entries.set(id, plan);
  }

  private expire(plan: Plan, timestamp: number): void {
    if (plan.status === 'PREVIEWED' && timestamp >= plan.expiresAtMs) {
      plan.status = 'EXPIRED';
      this.releasePayload?.(plan);
    }
  }
}
