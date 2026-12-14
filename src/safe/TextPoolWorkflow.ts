/**
 * 受控程序文本池写入工作流（TextPoolWorkflow）——F1 完整方案：关闭矩阵行
 * report.text-elements 的"程序文本池受控写路径缺失"（文本池原子写最小方案
 * 已入 focused 面并真机验证，见 docs/evidence/f1-textpool-focused-real-dev-verified.md）。
 *
 * 任务语义：指定程序的文本池类别（symbols/selections/headings）整池替换
 * （PUT /source/{category}，text/plain 源形态——真机 415 取证：该端点只认
 * text/plain；@MaxLength 协议见 formatTextElements，D1 真机固化）。
 *
 * 安全模型（与消息类文本受控链同面）：
 * 1. preview：只读读当前类别文本池 → 校验入参（按 category 的 id/长度规则）→
 *    冻结 immutable plan（旧清单/新清单/payloadHash/TTL/上下文）。
 * 2. applyConfirmed：原子消费计划 → 对象锁 → 复核预览基线 → 单次 PUT →
 *    整池读回核验 → 解锁。写入结果无法核实时终结为 UNKNOWN_OUTCOME。
 * 3. 同值短路：无锁重读并核验预览基线后返回 sameValue=true，仍记审计。
 *
 * 整池替换语义：写入即该类别的完整集合——不在新清单中的既有元素会被删除
 * （与 SE32 保存行为一致）；preview 的 oldElements/newElements 使差异对调用方可见。
 */
import { SafeAbapError } from './errors.js';
import { BoundedPlanStore } from './BoundedPlanStore.js';
import type { SafetyPolicy } from './SafetyPolicy.js';
import type { AuditEvent } from './AuditLogger.js';

export type TextPoolCategory = 'symbols' | 'selections' | 'headings'

export interface TextPoolElement {
  /** symbols：3 位字符编号；selections：选择屏参数名（≤8 大写）；headings：LISTHEADER/COLUMNHEADER_1-4。 */
  id: string
  text: string
  /** 仅 symbols 生效：@MaxLength 指令（缺省 132，SE32 新建符号默认上限）。 */
  maxLength?: number
}

export interface TextPoolChangeInput {
  /** 目标程序名（REPORT/FUGR 均可——URL 由类别与程序名推导）。 */
  program: string
  category: TextPoolCategory
  /** 目标文本池清单（整池替换语义）。 */
  elements: TextPoolElement[]
  transport?: string
}

export interface TextPoolPlanView {
  textPoolPlanId: string
  createdAt: string
  expiresAt: string
  status: 'PREVIEWED' | 'APPLYING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN_OUTCOME' | 'EXPIRED'
  systemHost: string
  client: string
  systemRole: string
  toolProfile: string
  program: string
  category: TextPoolCategory
  oldElements: TextPoolElement[]
  newElements: TextPoolElement[]
  payloadHash: string
}

interface TextPoolPlan extends TextPoolPlanView {
  expiresAtMs: number
  transport?: string
  context: { systemHost: string; client: string; sapUser: string; systemRole: string; toolProfile: string }
  inputElements: TextPoolElement[]
}

export interface TextPoolAuditSink {
  append(event: AuditEvent): Promise<void>
}

const VALID_HEADINGS = new Set([
  'LISTHEADER', 'COLUMNHEADER_1', 'COLUMNHEADER_2', 'COLUMNHEADER_3', 'COLUMNHEADER_4'
])
const DEFAULT_SYMBOL_MAX_LENGTH = 132
const DEFAULT_TTL_MS = 15 * 60 * 1000

const SAFE_PROGRAM = /^[A-Z][A-Z0-9_]{0,29}$/

/** 规范化并按类别校验文本池清单（对齐 SE32/validateTextElements 规则）。 */
export function normalizeTextPoolElements(raw: unknown, category: TextPoolCategory): TextPoolElement[] {
  if (!Array.isArray(raw) || raw.length > 999) {
    throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'elements must be an array of at most 999 entries.')
  }
  const seen = new Set<string>()
  return (raw as unknown[]).map(entry => {
    const record = (entry ?? {}) as Record<string, unknown>
    const id = String(record.id ?? '').trim().toUpperCase()
    const text = typeof record.text === 'string' ? record.text : ''
    const maxLength = record.maxLength === undefined ? undefined : Number(record.maxLength)
    if (category === 'symbols') {
      if (!/^[A-Z0-9]{3}$/.test(id)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `symbol id "${String(record.id ?? '')}" must be exactly 3 characters (A-Z 0-9).`)
      }
      if (!text || text.length > (maxLength && maxLength > 0 ? maxLength : DEFAULT_SYMBOL_MAX_LENGTH)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `symbol ${id} text must be 1-${maxLength && maxLength > 0 ? maxLength : DEFAULT_SYMBOL_MAX_LENGTH} characters.`)
      }
    } else if (category === 'selections') {
      if (!/^[A-Z_][A-Z0-9_]{0,7}$/.test(id)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `selection id "${String(record.id ?? '')}" must be 1-8 characters (letter first).`)
      }
      if (!text || text.length > 30) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `selection ${id} text must be 1-30 characters.`)
      }
    } else {
      if (!VALID_HEADINGS.has(id)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `heading id "${String(record.id ?? '')}" must be one of ${[...VALID_HEADINGS].join('/')}.`)
      }
      const limit = id === 'LISTHEADER' ? 71 : 255
      if (!text || text.length > limit) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `heading ${id} text must be 1-${limit} characters.`)
      }
    }
    if (seen.has(id)) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `duplicate element id ${id}.`)
    }
    seen.add(id)
    return { id, text, ...(category === 'symbols' && maxLength && maxLength > 0 ? { maxLength } : {}) }
  })
}

function sameTextPool(category: TextPoolCategory, left: TextPoolElement[], right: TextPoolElement[]): boolean {
  if (left.length !== right.length) return false;
  const remaining = new Map(left.map(element => [element.id, element]));
  if (remaining.size !== left.length) return false;
  for (const element of right) {
    const expected = remaining.get(element.id);
    if (!expected || expected.text !== element.text
      || (category === 'symbols' && effectiveMaxLength(expected) !== effectiveMaxLength(element))) {
      return false;
    }
    remaining.delete(element.id);
  }
  return true;
}

function effectiveMaxLength({ maxLength }: TextPoolElement): number {
  return maxLength && maxLength > 0 ? maxLength : DEFAULT_SYMBOL_MAX_LENGTH;
}

/** 稳定 hash（plan payloadHash）。 */
export async function textPoolHash(payload: unknown): Promise<string> {
  const { createHash } = await import('crypto')
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/** 上下文形态。 */
export interface TextPoolContext {
  systemHost: string
  client: string
  sapUser: string
  systemRole: string
  toolProfile: string
}

/** 受控程序文本池工作流。 */
export class TextPoolWorkflow {
  private readonly plans: BoundedPlanStore<TextPoolPlan>;

  private getForContext(planId: string, context: TextPoolContext): TextPoolPlan {
    const plan = this.plans.get(planId)
    if (!plan) throw new SafeAbapError('PLAN_NOT_FOUND', 'text-pool-plan', 'Text pool plan does not exist.')
    if (plan.context.systemHost !== context.systemHost || plan.context.client !== context.client
      || plan.context.sapUser !== context.sapUser || plan.context.systemRole !== context.systemRole
      || plan.context.toolProfile !== context.toolProfile) {
      throw new SafeAbapError('POLICY_DENIED', 'text-pool-plan', 'Plan belongs to a different SAP context.')
    }
    return plan
  }

  constructor(
    private readonly deps: {
      /** 读当前文本池（GET /source/{category}，text/plain——真机 415 取证）。 */
      read: (program: string, category: TextPoolCategory) => Promise<TextPoolElement[]>
      /** 写文本池（PUT /source/{category}，text/plain，服务端锁句柄）。 */
      write: (program: string, category: TextPoolCategory, elements: TextPoolElement[], lockHandle: string, transport?: string) => Promise<void>
      /** 程序对象锁（server 会话持有；句柄与写调用同会话）。 */
      locks: {
        lock: (programUrl: string, mode: string) => Promise<{ lockHandle?: string; LOCK_HANDLE?: string }>
        unLock: (programUrl: string, lockHandle: string) => Promise<unknown>
      }
      policy: SafetyPolicy
      audit: TextPoolAuditSink
      now?: () => number
    },
    private readonly ttlMs: number = deps.policy.planTtlMs ?? DEFAULT_TTL_MS,
    maxEntries?: number
  ) {
    this.plans = new BoundedPlanStore(maxEntries, deps.now);
  }

  private context(): TextPoolContext {
    return {
      systemHost: this.deps.policy.systemHost,
      client: this.deps.policy.client,
      sapUser: this.deps.policy.sapUser,
      systemRole: this.deps.policy.systemRole,
      toolProfile: this.deps.policy.toolProfile
    };
  }

  private programUrl(program: string): string {
    return `/sap/bc/adt/programs/programs/${program.toLowerCase()}`;
  }

  private auditEvent(plan: TextPoolPlan, eventType: string, success: boolean, extra?: Partial<AuditEvent>): AuditEvent {
    return {
      correlationId: plan.textPoolPlanId,
      eventType,
      systemHost: plan.context.systemHost,
      client: plan.context.client,
      systemRole: plan.context.systemRole,
      resultSummary: `program ${plan.program} (${plan.category}): ${plan.newElements.length} elements`,
      success,
      ...extra
    } as AuditEvent;
  }

  /** preview：只读读当前文本池并冻结 immutable plan。 */
  async preview(input: TextPoolChangeInput): Promise<Record<string, unknown>> {
    const program = String(input?.program ?? '').trim().toUpperCase();
    const category = String(input?.category ?? '').trim().toLowerCase() as TextPoolCategory;
    if (!SAFE_PROGRAM.test(program)) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'program must be 1-30 characters (letter first).');
    }
    if (!['symbols', 'selections', 'headings'].includes(category)) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'category must be symbols, selections, or headings.');
    }
    const elements = normalizeTextPoolElements(input?.elements, category);

    // 只读预检：读当前类别文本池（可空——新程序可能尚无该类别文本池）
    const oldElements = (await this.deps.read(program, category)).map(element => ({ ...element }));

    const now = this.deps.now?.() ?? Date.now();
    const payloadHash = await textPoolHash({ program, category, elements });
    const plan: TextPoolPlan = {
      textPoolPlanId: globalThis.crypto.randomUUID(),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      expiresAtMs: now + this.ttlMs,
      status: 'PREVIEWED',
      ...this.context(),
      program,
      category,
      oldElements,
      newElements: elements,
      payloadHash,
      ...(input.transport ? { transport: String(input.transport).toUpperCase() } : {}),
      context: this.context(),
      inputElements: elements
    };
    this.plans.set(plan.textPoolPlanId, plan);
    await this.deps.audit.append(this.auditEvent(plan, 'TEXT_POOL_PREVIEW_CREATED', true));
    return { status: 'preview', plan: this.publicView(plan), confirmationRequired: true };
  }

  /** apply：按已确认的 plan 单次执行（锁 → 基线复核 → PUT → readback → 解锁）。 */
  async applyConfirmed(textPoolPlanId: string): Promise<Record<string, unknown>> {
    const context = this.context();
    const plan = this.getForContext(textPoolPlanId, context);
    if (plan.status === 'EXPIRED') {
      throw new SafeAbapError('PLAN_EXPIRED', 'text-pool-plan', 'Text pool plan has expired.');
    }
    if (plan.status !== 'PREVIEWED') {
      throw new SafeAbapError('PLAN_ALREADY_CONSUMED', 'text-pool-plan', `Text pool plan is already ${plan.status.toLowerCase()}.`);
    }
    plan.status = 'APPLYING';

    const sameValue = sameTextPool(plan.category, plan.oldElements, plan.newElements);
    let stage: 'lock' | 'drift-check' | 'write' | 'readback' = 'lock';
    let outcomeUnknown = false;
    let failure: SafeAbapError | undefined;
    let lockHandle = '';
    const programUrl = this.programUrl(plan.program);
    try {
      if (!sameValue) {
        const lock = await this.deps.locks.lock(programUrl, 'MODIFY');
        lockHandle = lock?.lockHandle ?? lock?.LOCK_HANDLE ?? '';
        if (!lockHandle) {
          throw new SafeAbapError('LOCK_FAILED', stage, 'Text pool lock did not yield a handle. No write was attempted.');
        }
      }

      stage = 'drift-check';
      const current = await this.deps.read(plan.program, plan.category);
      if (!sameTextPool(plan.category, plan.oldElements, current)) {
        throw new SafeAbapError('STATE_DRIFT', stage, 'The text pool changed after preview. No write was attempted.');
      }

      if (!sameValue) {
        stage = 'write';
        outcomeUnknown = true;
        await this.deps.write(plan.program, plan.category, plan.newElements.map(element => ({ ...element })), lockHandle, plan.transport);
        stage = 'readback';
        const after = await this.deps.read(plan.program, plan.category);
        const matches = sameTextPool(plan.category, plan.newElements, after);
        outcomeUnknown = false;
        if (!matches) {
          throw new SafeAbapError('VERIFICATION_FAILED', stage, 'The complete text pool readback does not match the confirmed elements.');
        }
      }
    } catch (error) {
      const underlying = error instanceof Error ? error.message : String(error);
      if (outcomeUnknown) {
        failure = new SafeAbapError('UNKNOWN_OUTCOME', stage, `The text pool write outcome is unknown (${underlying.slice(0, 200)}). Review the program text pool before retrying.`);
      } else if (error instanceof SafeAbapError && ['STATE_DRIFT', 'LOCK_FAILED', 'VERIFICATION_FAILED'].includes(error.code)) {
        failure = error;
      } else {
        failure = new SafeAbapError(stage === 'lock' ? 'LOCK_FAILED' : 'PLAN_NOT_EXECUTABLE', stage,
          `Could not prepare the text pool change (${underlying.slice(0, 200)}). No write was attempted.`);
      }
    } finally {
      // 对象锁必须显式释放（标准 UNLOCK 带句柄——真机实证可靠）。尽力而为。
      if (lockHandle) {
        try { await this.deps.locks.unLock(programUrl, lockHandle); }
        catch { /* 解锁失败不掩盖主结果 */ }
      }
    }

    if (failure) {
      plan.status = outcomeUnknown ? 'UNKNOWN_OUTCOME' : 'FAILED';
      try {
        await this.deps.audit.append(this.auditEvent(plan, outcomeUnknown ? 'TEXT_POOL_UNKNOWN' : 'TEXT_POOL_FAILED', false, {
          ...(outcomeUnknown ? { unknownOutcome: true } : {}),
          errorSummary: failure.message
        }));
      } catch { /* 审计失败不掩盖主错误 */ }
      throw failure;
    }

    plan.status = 'SUCCEEDED';
    await this.deps.audit.append(this.auditEvent(plan, sameValue ? 'TEXT_POOL_SAME_VALUE' : 'TEXT_POOL_COMPLETED', true));
    return { status: 'success', plan: this.publicView(plan), sameValue };
  }

  /** 本地状态查询。 */
  status(planId: string): TextPoolPlanView {
    const plan = this.plans.get(planId);
    if (!plan) throw new SafeAbapError('PLAN_NOT_FOUND', 'text-pool-plan', 'Text pool plan does not exist.');
    return this.publicView(plan);
  }

  private publicView(plan: TextPoolPlan): TextPoolPlanView {
    const { textPoolPlanId, createdAt, expiresAt, status, systemHost, client, systemRole, toolProfile,
      program, category, oldElements, newElements, payloadHash } = plan;
    return {
      textPoolPlanId, createdAt, expiresAt, status, systemHost, client, systemRole, toolProfile,
      program, category, payloadHash,
      oldElements: oldElements.map(element => ({ ...element })),
      newElements: newElements.map(element => ({ ...element }))
    };
  }
}
