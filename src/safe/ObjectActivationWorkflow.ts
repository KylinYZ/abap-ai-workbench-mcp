/**
 * 受控对象激活工作流（ObjectActivationWorkflow）。
 *
 * 任务背景：关闭能力矩阵缺口 `devtools.activate` —— 为受控 profiles
 * （development / development-workbench）提供“不动源码的重新激活”任务链，
 * 替代专家 legacy-full 的原子 activateObjects/activateByName。
 *
 * 安全模型（与 QualityCheckWorkflow 一致）：
 * 1. preview：只读调用 inactiveObjects 收集候选 → server 冻结 immutable plan
 *    （目标对象、SAP 上下文、payloadHash、TTL）。不接受调用方提供的任何
 *    ADT URI / XML / JSON 对象引用。
 * 2. apply：仅接受 server 生成的 planId；单次执行 activate；
 *    拒绝重复 apply、未知 plan、过期 plan 与跨上下文 plan。
 * 3. 结果未知即停止：activate 抛异常或返回 success=false 时，plan 置
 *    UNKNOWN_OUTCOME 并终结——部分对象可能已激活，本地无法判定真实状态，
 *    因此绝不自动重试、绝不自动删除；必须先人工只读复查再决定下一步。
 *
 * 显式名称的预览冻结根对象身份及全部有非激活证据的关联引用。
 * apply 派发前只读复查归属与范围，激活后复查该范围的非激活残留。
 */
import { createHash } from 'crypto';
import type { AbapObjectStructure, ActivationResult, InactiveObject, InactiveObjectRecord, SearchResult } from '../adt/index.js';
import type { AuditEvent } from './AuditLogger.js';
import { SafeAbapError } from './errors.js';
import { ActivationResponseDecodeError, InactiveObjectFeedDecodeError } from '../adt/index.js';
import { summarizeActivation } from './ActivationDiagnostics.js';
import { ObjectActivationPlanStore } from './ObjectActivationPlanStore.js';
import { SafetyPolicy } from './SafetyPolicy.js';
import type {
  InactiveObjectCandidate,
  ObjectActivationTarget,
  ObjectActivationPlan,
  ObjectActivationPlanView,
  ObjectActivationPreviewResult,
  ObjectActivationEmptyResult,
  ObjectActivationResultSummary,
  ObjectActivationSelectionDiagnostics,
  PreviewObjectActivationInput
} from './objectActivationTypes.js';
import { backendDiagnostic } from './PreviewDiagnostics.js';

/** 工作流依赖的 ADT 客户端端口（结构子集，便于测试 mock）。 */
interface ObjectActivationClient {
  /** 只读：列出当前系统全部未激活对象条目 */
  inactiveObjects(): Promise<InactiveObjectRecord[]>;
  /** 只读精确身份发现；旧端口缺失时仅使用清单中已提供的身份。 */
  searchObject?(query: string, objectType?: string, max?: number): Promise<SearchResult[]>;
  /** 只读读取类结构，验证 inactive feed 中缺失的 Include 父子关系。 */
  objectStructure?(objectUrl: string, version: 'inactive'): Promise<AbapObjectStructure>;
  /** 写入：批量激活 ADT 对象（preaudit 语义与 legacy activate 一致） */
  activate(object: InactiveObject | InactiveObject[], preauditRequested?: boolean): Promise<ActivationResult>;
}

/** 审计日志端口（与既有 workflow 的 auditLogger.append 用法一致）。 */
interface ActivationAuditSink {
  append(event: AuditEvent): Promise<void>;
}

/** 单个 plan 允许的最大目标对象数：保证激活批量有界，超过必须显式过滤。 */
const MAX_ACTIVATION_OBJECTS = 50;
const MAX_EXCLUDED_OBJECTS = 100;

export type { ObjectActivationSelectionDiagnostics } from './objectActivationTypes.js';

export class ObjectActivationWorkflow {
  constructor(
    private readonly client: ObjectActivationClient,
    private readonly policy: SafetyPolicy,
    private readonly plans: ObjectActivationPlanStore,
    private readonly audit: ActivationAuditSink,
    private readonly resolveBasisRelease?: () => Promise<number | undefined>
  ) {}

  /**
   * preview：只读收集未激活对象并生成激活 plan。
   * - input 允许 objectNames、可选精确 objectType 与 preauditRequested；
   * - 不调用 activate，绝不产生任何 SAP 副作用；
   * - 无候选时返回 no_inactive_objects 且不创建 plan；
   * - 候选超过上限时要求调用方用 objectNames 显式缩小范围。
   */
  async preview(
    input: PreviewObjectActivationInput
  ): Promise<ObjectActivationPreviewResult | ObjectActivationEmptyResult> {
    assertAllowedKeys(input, ['objectNames', 'objectType', 'preauditRequested'], 'activation preview');
    this.policy.assertToolOperationAllowed('previewObjectActivation');
    const objectNames = parseObjectNames(input?.objectNames);
    const objectType = parseObjectType(input.objectType, objectNames);
    // preauditRequested 缺省为 true：与 legacy activate 的默认安全行为保持一致
    const legacyClassRoots = await this.resolveBasisRelease?.() === 751;

    // 只读收集：inactiveObjects 是纯读 ADT 报表
    const { candidates, diagnostics, targets, legacyClassScopeHashes } = await this.collectInactiveRecords(objectNames, objectType, legacyClassRoots);
    const diagnosticResult = objectNames.length > 0 || diagnostics.parentUri.missingCount > 0 ? { diagnostics } : {};
    if (candidates.length === 0) {
      return {
        status: 'no_inactive_objects',
        message: objectNames.length > 0
          ? 'No eligible exact-name activation candidate was found. Review diagnostics for excluded or unreported targets; no activation plan was created.'
          : 'No eligible inactive objects were found for the current user and policy; no activation plan was created.',
        confirmationRequired: false,
        ...diagnosticResult
      };
    }
    if (candidates.length > MAX_ACTIVATION_OBJECTS) {
      throw new SafeAbapError(
        'VALIDATION_FAILED',
        'PREVIEW',
        `${candidates.length} inactive objects exceed the bounded plan limit of ${MAX_ACTIVATION_OBJECTS}; provide an explicit objectNames filter.`
      );
    }

    // 冻结执行载荷：精确 ADT 引用只能来自本次只读收集
    const payload = {
      objects: candidates.map(candidate => ({
        'adtcore:uri': candidate.objectUri,
        'adtcore:type': candidate.objectType,
        'adtcore:name': candidate.objectName,
        'adtcore:parentUri': candidate.parentUri
      })),
      preauditRequested: resolvePreauditRequested(input, targets, legacyClassRoots),
      ...(legacyClassRoots ? { legacyClassRoots } : {}),
      ...(legacyClassScopeHashes ? { legacyClassScopeHashes } : {}),
      ...(objectNames.length > 0 ? { targets } : {})
    };
    const plan = this.plans.create({
      context: activationContext(this.policy),
      objects: candidates,
      payload
    });
    try {
      this.plans.recordStage(plan.activationPlanId, { stage: 'PREVIEW', success: true });
      await this.audit.append(activationAuditEvent(plan, this.policy, 'OBJECT_ACTIVATION_PREVIEW_CREATED', true));
    } catch (error) {
      // 审计失败视为 preview 失败：plan 置 FAILED，绝不让无审计的激活意图存活
      this.plans.recordResult(plan.activationPlanId, undefined, {
        code: 'AUDIT_FAILED', stage: 'PREVIEW', message: 'Object activation preview audit failed.'
      });
      this.plans.setStatus(plan.activationPlanId, 'FAILED');
      throw error;
    }
    return { status: 'preview', plan: this.status(plan.activationPlanId), confirmationRequired: true, ...diagnosticResult };
  }

  /** 本地查询 plan 状态（带上下文校验，跨上下文访问报 POLICY_DENIED）。 */
  status(activationPlanId: string): ObjectActivationPlanView {
    return this.plans.view(activationPlanId, activationContext(this.policy));
  }

  /**
   * apply：按已确认的 plan 执行一次激活。
   * 只接受 server 生成 plan 的 id；重复 apply、未知 plan、过期 plan、
   * 跨上下文 plan 一律拒绝。激活异常或 success=false 时置 UNKNOWN_OUTCOME 停止。
   */
  async apply(
    activationPlanId: string,
    /** 确认层如实传入的确认方式：native elicitation / 部署级 auto-config；缺省 elicitation 保持旧行为 */
    confirmationMode: 'elicitation' | 'auto-config' = 'elicitation'
  ): Promise<Record<string, unknown>> {
    this.policy.assertToolOperationAllowed('applyObjectActivation');
    const context = activationContext(this.policy);
    const previewed = this.plans.getForContext(activationPlanId, context);
    // 过期 plan 单独报 PLAN_EXPIRED：与“已被消费”区分，提示调用方必须重新 preview
    if (previewed.status === 'EXPIRED') {
      throw new SafeAbapError('PLAN_EXPIRED', 'activation-plan', 'Object activation plan has expired.');
    }
    if (previewed.status !== 'PREVIEWED') {
      throw new SafeAbapError(
        'PLAN_ALREADY_CONSUMED',
        'activation-plan',
        `Object activation plan is already ${previewed.status.toLowerCase()}.`
      );
    }
    const payload = previewed.payload;
    if (!payload) {
      throw new SafeAbapError('PLAN_NOT_EXECUTABLE', 'activation-plan', 'Object activation plan payload is unavailable.');
    }
    const frozenObjects = payload.objects;
    for (const object of previewed.objects) {
      this.policy.assertMutationAllowed(object.objectName);
      if (!object.user || object.user.trim().toUpperCase() !== this.policy.sapUser.trim().toUpperCase()) {
        throw new SafeAbapError('POLICY_DENIED', 'activation-plan', 'Activation requires a verified current-user inactive object.');
      }
    }
    // 进入 RUNNING：同一 plan 从此不可再次 apply；确认方式由确认层如实传入
    const plan = this.plans.beginRun(activationPlanId, context, confirmationMode);
    try {
      await this.audit.append(activationAuditEvent(plan, this.policy, 'OBJECT_ACTIVATION_CONFIRMED', true));
    } catch (error) {
      this.plans.recordResult(activationPlanId, undefined, {
        code: 'AUDIT_FAILED', stage: 'CONFIRM', message: 'Object activation confirmation audit failed.'
      });
      this.plans.setStatus(activationPlanId, 'FAILED');
      throw error;
    }
    if (payload.targets) {
      try {
        const records = await this.readInactiveRecords('DRIFT_CHECK');
        if (payload.legacyClassScopeHashes) {
          verifyLegacyClassScope(records, payload.targets!, payload.legacyClassScopeHashes);
        }
        const resolved = await this.resolveMissingIncludeParents(records, payload.targets, payload.legacyClassRoots);
        const current = this.selectTargetCandidates(resolved, payload.targets, payload.legacyClassRoots);
        const expectedKeys = previewed.objects.map(candidateKey).sort();
        if (current.incomplete || JSON.stringify(current.candidates.map(candidateKey).sort()) !== JSON.stringify(expectedKeys)) {
          throw new SafeAbapError(
            'STATE_DRIFT', 'DRIFT_CHECK',
            'The current inactive target identity, ownership or scope differs from the preview. Create a new preview before activation.'
          );
        }
        this.plans.recordStage(activationPlanId, { stage: 'DRIFT_CHECK', success: true });
      } catch (error) {
        const failure = error instanceof SafeAbapError ? error
          : new SafeAbapError('VALIDATION_FAILED', 'DRIFT_CHECK', 'The current inactive target scope could not be verified. No activation was dispatched.');
        this.plans.recordStage(activationPlanId, { stage: 'DRIFT_CHECK', success: false, message: failure.message });
        this.plans.recordResult(activationPlanId, undefined, { code: failure.code, stage: 'DRIFT_CHECK', message: failure.message });
        this.plans.setStatus(activationPlanId, 'FAILED');
        throw failure;
      }
    }

    let result: ActivationResult;
    try {
      // 单次激活调用：preaudit 语义与 plan 冻结值一致
      result = await this.client.activate(frozenObjects, payload.preauditRequested);
    } catch (error) {
      // 请求异常：远端结果未知（连接中断/超时都可能导致部分激活已生效）
      return this.failAfterDispatch(activationPlanId, plan, new SafeAbapError(
        'UNKNOWN_OUTCOME',
        'EXECUTE',
        'The activation request outcome is unknown. Do not create or run a replacement plan until read-only evidence is reviewed.'
      ), undefined, undefined, error instanceof ActivationResponseDecodeError
        ? { category: 'ACTIVATION_RESPONSE_INVALID', responseCategory: error.category, phase: 'RESPONSE_RECEIVED' }
        : { ...backendDiagnostic(error), phase: 'REQUEST_FAILED' });
    }
    const summary = summarizeActivation(result);
    if (!result?.success) {
      // ADT 明确返回失败：chkl:messages 含 E/A/X 时是确定性失败证据（V-03），
      // 报 ACTIVATION_FAILED；其余（无错误清单的失败）仍按结果未知保守处理。
      // 单对象明确失败有独立终态；批量仍可能部分成功，两者均禁止重放。
      const deterministicFailure = summary.messages.some(message => /^[EAX]$/i.test(message.type));
      const failureCode = deterministicFailure ? 'ACTIVATION_FAILED' : 'UNKNOWN_OUTCOME';
      const failureStatus = deterministicFailure && frozenObjects.length === 1 ? 'ACTIVATION_FAILED' : 'UNKNOWN_OUTCOME';
      return this.failAfterDispatch(activationPlanId, plan, new SafeAbapError(
        failureCode,
        'EXECUTE',
        (deterministicFailure ? 'ADT reported a deterministic activation failure. ' : 'ADT reported activation failure. ')
          + summary.messages.filter(message => /^[EAX]$/i.test(message.type)).map(message => message.shortText).join(' ').slice(0, 1000)
          + ' Review the inactive list before any further activation; individual objects may already have been activated.'
      ), undefined, summary, {
        category: deterministicFailure ? 'BACKEND_VALIDATION_FAILED'
          : payload.preauditRequested && result.inactive.length > 0 && result.messages.length === 0
            ? 'PREAUDIT_INACTIVE_FEED' : 'ACTIVATION_INCOMPLETE',
        phase: 'RESPONSE_RECEIVED'
      }, failureStatus);
    }

    this.plans.recordStage(activationPlanId, { stage: 'EXECUTE', success: true });
    if (payload.targets) {
      try {
        const records = await this.readInactiveRecords('VERIFY');
        if (payload.targets.some(target => targetRecords(records, target).length > 0)) {
          throw new Error('Inactive target records remain.');
        }
      } catch (error) {
        return this.failAfterDispatch(activationPlanId, plan, new SafeAbapError(
          'UNKNOWN_OUTCOME', 'VERIFY',
          'Activation was dispatched, but the target inactive scope could not be proven clear. Review read-only evidence before any further activation.'
        ), error instanceof ActivationFeedValidationError ? error : undefined, summary);
      }
      summary.verification = 'inactive-feed-clear';
      this.plans.recordStage(activationPlanId, { stage: 'VERIFY', success: true, message: 'Target absent from inactive feed; active source readback is separate.' });
    }
    this.plans.recordResult(activationPlanId, summary);
    this.plans.setStatus(activationPlanId, 'SUCCEEDED');
    await this.audit.append(activationAuditEvent(plan, this.policy, 'OBJECT_ACTIVATION_COMPLETED', true, summary));
    return { status: 'success', plan: this.status(activationPlanId) };
  }

  /**
   * 请求派发后的终止路径：记录阶段失败、写错误、清除执行载荷、
   * 尽力补一条审计（审计失败不掩盖主错误），最后抛出带 plan 视图的错误。
   */
  private async failAfterDispatch(
    activationPlanId: string,
    plan: ObjectActivationPlan,
    error: SafeAbapError,
    feedFailure?: ActivationFeedValidationError,
    result?: ObjectActivationResultSummary,
    diagnostic?: Record<string, unknown>,
    status: 'UNKNOWN_OUTCOME' | 'ACTIVATION_FAILED' = 'UNKNOWN_OUTCOME'
  ): Promise<never> {
    const unknownOutcome = status === 'UNKNOWN_OUTCOME';
    this.plans.recordStage(activationPlanId, { stage: error.stage, success: false,
      message: unknownOutcome ? 'Remote outcome unknown.' : 'ADT reported a deterministic single-object activation failure.' });
    this.plans.recordResult(activationPlanId, result, { code: error.code, stage: error.stage, message: error.message });
    this.plans.setStatus(activationPlanId, status);
    try {
      await this.audit.append(activationAuditEvent(plan, this.policy,
        unknownOutcome ? 'OBJECT_ACTIVATION_UNKNOWN' : 'OBJECT_ACTIVATION_FAILED', false, undefined, unknownOutcome));
    } catch {
      // 审计失败不掩盖主错误；plan 的终态仍阻止重放。
    }
    throw new SafeAbapError(error.code, error.stage, error.message, {
      ...feedFailure?.details, ...(diagnostic ? { diagnostic } : {}), plan: this.status(activationPlanId)
    });
  }

  /** 清单提供非激活与归属证据，仓库搜索仅用于定位根对象身份。 */
  private async collectInactiveRecords(objectNames: string[], objectType?: string, legacyClassRoots = false): Promise<{
    candidates: InactiveObjectCandidate[];
    diagnostics: ObjectActivationSelectionDiagnostics;
    targets: ObjectActivationTarget[];
    legacyClassScopeHashes?: Record<string, string>;
  }> {
    const rawRecords = await this.readInactiveRecords();
    const diagnostics: ObjectActivationSelectionDiagnostics = {
      requestedObjectNames: objectNames, rawRecordCount: rawRecords.length,
      matchingRecordCount: 0, candidateCount: 0, excludedCount: 0,
      parentUri: { missingCount: 0, resolvedCount: 0, unresolvedCount: 0 },
      excludedObjects: [], notFoundObjectNames: [], targetIssues: [], truncated: false
    };
    const targets: ObjectActivationTarget[] = [];
    for (const objectName of objectNames) {
      let identities: ObjectActivationTarget[];
      if (this.client.searchObject) {
        // quickSearch 可能模糊命中，必须再次精确匹配；截断结果不能证明唯一性。
        const matches = await this.client.searchObject(objectName, objectType, 100);
        if (!Array.isArray(matches) || matches.length >= 100) {
          throw new SafeAbapError('OBJECT_RESOLUTION_FAILED', 'PREVIEW', 'Repository identity search is unbounded or truncated. Refine the exact object type.');
        }
        identities = matches.map(match => ({
          objectName: normalizedName(match['adtcore:name']),
          objectType: normalizedName(match['adtcore:type']),
          objectUri: String(match['adtcore:uri'] || '').trim()
        }));
      } else {
        // 兼容旧端口：仅接受本次清单实际提供的精确身份，不构造 URI。
        const named = rawRecords.filter(record => normalizedName(record?.object?.['adtcore:name']) === objectName);
        const namedUris = new Set(named.map(record => uriKey(record.object?.['adtcore:uri'])));
        identities = named.filter(record => !namedUris.has(uriKey(record.object?.['adtcore:parentUri'])))
          .map(record => ({
            objectName: normalizedName(record.object!['adtcore:name']),
            objectType: normalizedName(record.object!['adtcore:type']),
            objectUri: String(record.object!['adtcore:uri'] || '').trim()
          }));
      }
      const exact = identities.filter(identity => identity.objectName === objectName
        && (!objectType || identity.objectType === objectType)
        && identity.objectType && safeObjectUri(identity.objectUri));
      const unique = [...new Map(exact.map(identity => [targetKey(identity), identity])).values()];
      if (unique.length > 1) {
        diagnostics.targetIssues.push({ objectName, code: 'AMBIGUOUS_TARGET', message: 'The exact name identifies multiple repository objects. Specify an exact objectType or inspect the identities in ADT.' });
        continue;
      }
      if (unique.length === 1) targets.push(unique[0]);
    }

    const records = await this.resolveMissingIncludeParents(rawRecords, targets, legacyClassRoots);
    const selected = objectNames.length > 0
      ? this.selectTargetCandidates(records, targets, legacyClassRoots)
      : { candidates: [] as InactiveObjectCandidate[], incomplete: false };
    const related = new Set(targets.flatMap(target => targetRecords(records, target)));
    const legacyClassRecords = this.legacyClassRecords(records, targets, legacyClassRoots);
    for (const [index, record] of records.entries()) {
      const name = normalizedName(record?.object?.['adtcore:name']);
      const transportName = normalizedName(record?.transport?.['adtcore:name']);
      if (objectNames.length > 0 && !objectNames.includes(name) && !objectNames.includes(transportName) && !related.has(record)) continue;
      diagnostics.matchingRecordCount += 1;
      const target = targets.find(target => uriKey(record.object?.['adtcore:uri']) === uriKey(target.objectUri));
      if (legacyClassRecords.has(record)) continue;
      const reasons = this.exclusionReasons(record, target);
      if (record !== rawRecords[index]) {
        diagnostics.parentUri.resolvedCount += 1;
      } else if (reasons.some(reason => reason.code === 'PARENT_URI_MISSING')) {
        diagnostics.parentUri.unresolvedCount += 1;
      }
      if (objectNames.length === 0 && reasons.length === 0) selected.candidates.push(candidateFrom(record.object!));
      if (reasons.length > 0) {
        diagnostics.excludedCount += 1;
        if (diagnostics.excludedObjects.length < MAX_EXCLUDED_OBJECTS) {
          diagnostics.excludedObjects.push({ objectName: name || transportName, recordKind: record.object ? 'object' : 'transport', reasons });
        }
      }
    }
    diagnostics.parentUri.missingCount = diagnostics.parentUri.resolvedCount + diagnostics.parentUri.unresolvedCount;
    for (const target of targets) {
      const scoped = targetRecords(records, target);
      if (scoped.length === 0) {
        diagnostics.targetIssues.push({ objectName: target.objectName, code: 'INACTIVE_EVIDENCE_MISSING', message: 'Repository identity exists, but this feed provides no inactive target evidence.' });
      } else if (!(legacyClassRoots && this.legacyClassCandidate(scoped, target))
        && scoped.some(record => this.exclusionReasons(record, target).length > 0 || !matchesRootIdentity(record, target))) {
        diagnostics.targetIssues.push({ objectName: target.objectName, code: 'INCOMPLETE_OBJECT_TREE', message: 'At least one inactive reference in this object scope is ineligible. The entire target scope was excluded.' });
      }
    }
    diagnostics.notFoundObjectNames = objectNames.filter(name => !targets.some(target => target.objectName === name)
      && !records.some(record => normalizedName(record?.object?.['adtcore:name']) === name || normalizedName(record?.transport?.['adtcore:name']) === name));
    // 显式选择作为一个整体确认，不能静默少激活某个请求对象或 sibling。
    if (objectNames.length > 0 && (selected.incomplete || targets.length !== objectNames.length)) {
      selected.candidates = [];
    }
    diagnostics.candidateCount = selected.candidates.length;
    diagnostics.truncated = diagnostics.excludedCount > diagnostics.excludedObjects.length;
    return {
      candidates: selected.candidates, diagnostics, targets,
      legacyClassScopeHashes: legacyClassScopeHashes(records, targets, legacyClassRoots)
    };
  }

  /** 仅补齐清单缺失的父边。对象的非激活状态和属主仍以清单为准。 */
  private async resolveMissingIncludeParents(
    records: InactiveObjectRecord[], targets: ObjectActivationTarget[], legacyClassRoots = false
  ): Promise<InactiveObjectRecord[]> {
    if (!this.client.objectStructure || legacyClassRoots || targets.length === 0) return records;
    const byUri = new Map<string, InactiveObjectRecord[]>();
    for (const record of records) {
      const uri = uriKey(record?.object?.['adtcore:uri']);
      if (!uri) continue;
      const matches = byUri.get(uri) || [];
      matches.push(record);
      byUri.set(uri, matches);
    }
    const enriched = new Map<InactiveObjectRecord, InactiveObjectRecord>();
    for (const target of targets) {
      if (target.objectType !== 'CLAS/OC' || !isVerifiedRootReference(target, target)) continue;
      const root = uriKey(target.objectUri);
      const pending = ['definitions', 'implementations', 'macros', 'testclasses'].flatMap(kind => {
        const matches = byUri.get(`${root}/includes/${kind}`);
        if (matches?.length !== 1) return [];
        const [record] = matches;
        const candidate = candidateFrom(record.object!);
        if (candidate.parentUri || candidate.objectType !== `CLAS/OCN/${kind.toUpperCase()}` || candidate.objectName !== target.objectName
          || this.exclusionReasons(record).some(reason => reason.code !== 'PARENT_URI_MISSING')) return [];
        return [{ record, kind, candidate }];
      });
      if (!pending.length) continue;

      let structure: AbapObjectStructure;
      try {
        structure = await this.client.objectStructure(target.objectUri, 'inactive');
      } catch {
        // Lookup failure leaves the parent unresolved; the normal scope check blocks a partial plan.
        continue;
      }
      if (uriKey(structure?.objectUrl) !== root
        || normalizedName(structure.metaData?.['adtcore:name']) !== target.objectName
        || normalizedName(structure.metaData?.['adtcore:type']) !== target.objectType
        || !('includes' in structure) || !Array.isArray(structure.includes)) continue;
      for (const { record, kind, candidate } of pending) {
        const sourcePath = 'includes/' + kind;
        const sourceUris = new Set([sourcePath, './' + sourcePath, uriKey(candidate.objectUri)]);
        const matches = structure.includes.filter(include =>
          include?.['class:includeType'] === kind || sourceUris.has(uriKey(include?.['abapsource:sourceUri'])));
        const [include] = matches;
        if (matches.length !== 1 || include['class:includeType'] !== kind
          || !sourceUris.has(uriKey(include['abapsource:sourceUri']))
          || normalizedName(include['adtcore:name']) !== candidate.objectName
          || normalizedName(include['adtcore:type']) !== candidate.objectType) continue;
        enriched.set(record, { ...record, object: { ...record.object!, 'adtcore:parentUri': target.objectUri } });
      }
    }
    return records.map(record => enriched.get(record) ?? record);
  }

  /** 751 CLAS 兼容候选经过验证后，其整棵 feed 子树不再参与普通排除诊断。 */
  private legacyClassRecords(
    records: InactiveObjectRecord[],
    targets: ObjectActivationTarget[],
    legacyClassRoots: boolean
  ): Set<InactiveObjectRecord> {
    const selected = new Set<InactiveObjectRecord>();
    if (!legacyClassRoots) return selected;
    for (const target of targets) {
      const scoped = targetRecords(records, target);
      if (this.legacyClassCandidate(scoped, target)) {
        for (const record of scoped) selected.add(record);
      }
    }
    return selected;
  }

  private async readInactiveRecords(stage: 'PREVIEW' | 'DRIFT_CHECK' | 'VERIFY' = 'PREVIEW'): Promise<InactiveObjectRecord[]> {
    let records: InactiveObjectRecord[];
    try {
      records = await this.client.inactiveObjects();
    } catch (error) {
      if (error instanceof SafeAbapError) throw error;
      throw new ActivationFeedValidationError(error, stage);
    }
    if (!Array.isArray(records)) {
      throw new ActivationFeedValidationError(new InactiveObjectFeedDecodeError('INVALID_FEED_SCHEMA', 'Unexpected inactive object response shape.'), stage);
    }
    return records;
  }

  /** 不因排除某个 include 而生成不完整的对象激活计划。 */
  private selectTargetCandidates(records: InactiveObjectRecord[], targets: ObjectActivationTarget[], legacyClassRoots = false) {
    const candidates = new Map<string, InactiveObjectCandidate>();
    let incomplete = false;
    for (const target of targets) {
      const scoped = targetRecords(records, target);
      const root = legacyClassRoots ? this.legacyClassCandidate(scoped, target) : undefined;
      if (root) {
        candidates.set(candidateKey(root), root);
        continue;
      }
      if (scoped.length === 0 || scoped.some(record => this.exclusionReasons(record, target).length > 0 || !matchesRootIdentity(record, target))) {
        incomplete = true;
        continue;
      }
      for (const record of scoped) {
        const candidate = candidateFrom(record.object!);
        candidates.set(candidateKey(candidate), candidate);
      }
    }
    return { candidates: [...candidates.values()], incomplete };
  }

  private legacyClassCandidate(scoped: InactiveObjectRecord[], target: ObjectActivationTarget): InactiveObjectCandidate | undefined {
    if (target.objectType !== 'CLAS/OC') return undefined;
    const roots = scoped.filter(record => uriKey(record.object?.['adtcore:uri']) === uriKey(target.objectUri));
    if (roots.length !== 1 || !matchesRootIdentity(roots[0], target)) return undefined;
    const root = candidateFrom(roots[0].object!);
    const members = scoped.filter(record => record !== roots[0]);
    if (!isVerifiedRootReference(root, target) || !members.length || !members.every(record => isLegacyClassMember(record, target))) return undefined;
    const user = normalizedName(this.policy.sapUser);
    const owners = new Set(members.map(record => normalizedName(record.object?.user)).filter(Boolean));
    if (!user || [...owners].some(owner => owner !== user) || (root.user && normalizedName(root.user) !== user)) return undefined;
    if (!root.user || members.some(record => !normalizedName(record.object?.user) || record.transport)) {
      // Older feeds omit the object user and attach a linked CTS task to the class members.
      const tasks = new Set<string>();
      const requests = new Set<string>();
      for (const record of members) {
        const task = record.transport;
        if (!task?.linked || task.deleted || task['adtcore:type'] !== '/RQ' || normalizedName(task.user) !== user
          || !/^[A-Z0-9]{10}$/.test(task['adtcore:name'])
          || !/^\/sap\/bc\/adt\/vit\/wb\/object_type\/%20%20%20%20rq\/object_name\/[a-z0-9]{10}$/i.test(task['adtcore:uri'])
          || !uriKey(task['adtcore:uri']).endsWith(`/${task['adtcore:name'].toLowerCase()}`)) return undefined;
        const request = task['adtcore:parentUri'];
        if (!request) return undefined;
        const requestIdentity = /^\/sap\/bc\/adt\/vit\/wb\/object_type\/%20%20%20%20rq\/object_name\/([a-z0-9]{10})$/i.exec(uriKey(request));
        if (!requestIdentity || !/^[A-Z0-9]{10}$/.test(normalizedName(requestIdentity[1]))) return undefined;
        requests.add(normalizedName(requestIdentity[1]));
        tasks.add(task['adtcore:name']);
      }
      if (tasks.size !== 1 || requests.size !== 1) return undefined;
    }
    const attributed = { ...roots[0], object: { ...roots[0].object!, user } };
    return this.exclusionReasons(attributed, target).length ? undefined : candidateFrom(attributed.object);
  }

  private exclusionReasons(record: InactiveObjectRecord, target?: ObjectActivationTarget): Array<{ code: string; message: string }> {
    const element = record?.object;
    if (!element) return [{ code: 'TRANSPORT_ONLY', message: 'The record contains no object reference; a transport reference cannot be activated as an object.' }];
    const candidate = candidateFrom(element);
    const reasons: Array<{ code: string; message: string }> = [];
    if (element.deleted) reasons.push({ code: 'DELETED', message: 'The inactive object is marked deleted.' });
    const requiredFields = [
      ['adtcore:type', candidate.objectType], ['adtcore:name', candidate.objectName],
      ['adtcore:uri', candidate.objectUri]
    ];
    const missingFields = requiredFields.filter(([, value]) => !value).map(([field]) => field);
    if (missingFields.length > 0) reasons.push({ code: 'MISSING_TYPED_REFERENCE', message: `Missing typed reference fields: ${missingFields.join(', ')}.` });
    if (!candidate.parentUri && !isVerifiedRootReference(candidate, target)) {
      reasons.push({ code: 'PARENT_URI_MISSING', message: 'The typed reference requires adtcore:parentUri, and SAP metadata did not establish an unambiguous parent.' });
    }
    if ((candidate.objectUri && !safeObjectUri(candidate.objectUri)) || (candidate.parentUri && !safeObjectUri(candidate.parentUri))) {
      reasons.push({ code: 'INVALID_TYPED_REFERENCE', message: 'Activation requires local ADT object paths without version selectors or URL fragments.' });
    }
    if (!candidate.user || !this.policy.sapUser.trim()) {
      reasons.push({ code: 'OWNER_UNKNOWN', message: 'The inactive object cannot be attributed to the configured SAP user.' });
    } else if (normalizedName(candidate.user) !== normalizedName(this.policy.sapUser)) {
      reasons.push({ code: 'OWNER_MISMATCH', message: 'The inactive object belongs to another SAP user.' });
    }
    if (candidate.objectName) {
      try {
        this.policy.assertMutationAllowed(candidate.objectName);
      } catch (error) {
        if (!(error instanceof SafeAbapError) || error.code !== 'POLICY_DENIED') throw error;
        reasons.push({ code: 'POLICY_DENIED', message: error.message });
      }
    }
    return reasons;
  }
}

function resolvePreauditRequested(
  input: PreviewObjectActivationInput,
  targets: ObjectActivationTarget[],
  legacyClassRoots: boolean
): boolean {
  const requiresPlainActivation = legacyClassRoots && targets.some(target => target.objectType === 'CLAS/OC');
  if (requiresPlainActivation && input.preauditRequested === undefined) {
    // ED1 实证：7.51 上 true 只返回清单。缺省自动降级，避免用户再次踩 V-02。
    return false;
  }
  if (requiresPlainActivation && input.preauditRequested === true) {
    // 显式 true 与 751 语义冲突，拒绝而不是静默改写调用方意图。
    throw new SafeAbapError(
      'VALIDATION_FAILED', 'PREVIEW',
      'SAP Basis 7.51 treats preauditRequested=true as an inactive-object listing instead of activation; request preauditRequested=false for this class target.'
    );
  }
  return input.preauditRequested ?? true;
}

function isLegacyClassMember(record: InactiveObjectRecord, target: ObjectActivationTarget): boolean {
  const object = record.object;
  if (target.objectType !== 'CLAS/OC' || !object || object.deleted
    || uriKey(object['adtcore:parentUri']) !== uriKey(target.objectUri)) return false;
  const candidate = candidateFrom(object);
  const root = uriKey(target.objectUri);
  const uri = uriKey(candidate.objectUri);
  if (candidate.objectType === 'CLAS/OM/PUBLIC') {
    // ED1 V-02 identifies a method by a 30-character class field plus method name.
    const name = String(object['adtcore:name'] || '');
    const method = name.slice(30);
    return name.slice(0, 30) === target.objectName.padEnd(30, ' ')
      && /^[A-Z_][A-Z0-9_]*$/.test(method)
      && uri === `${root}/source/main#type=clas%2fom;name=${encodeURIComponent(method).toLowerCase()}`;
  }
  const include = /^CLAS\/OCN\/(DEFINITIONS|IMPLEMENTATIONS|MACROS|TESTCLASSES)$/.exec(candidate.objectType);
  if (include) return candidate.objectName === target.objectName && uri === `${root}/includes/${include[1].toLowerCase()}`;
  if (['CLAS/OSI', 'CLAS/OSO', 'CLAS/OSU'].includes(candidate.objectType)) {
    return candidate.objectName === target.objectName
      && uri === `${root}/source/main#type=${encodeURIComponent(candidate.objectType).toLowerCase()};name=${encodeURIComponent(target.objectName).toLowerCase()}`;
  }
  return false;
}

class ActivationFeedValidationError extends SafeAbapError {
  constructor(error: unknown, stage: 'PREVIEW' | 'DRIFT_CHECK' | 'VERIFY') {
    const decoding = error instanceof InactiveObjectFeedDecodeError;
    const source = decoding
      ? { category: error.category, httpStatus: undefined, backendCode: undefined }
      : backendDiagnostic(error);
    super('VALIDATION_FAILED', stage,
      `The inactive-object feed could not be read or decoded (${source.category}). `
      + 'Review the endpoint response in ADT before deciding whether a fresh preview is safe.',
      {
        diagnostic: {
          stage,
          operation: decoding ? 'decodeInactiveObjects' : 'readInactiveObjects',
          endpoint: '/sap/bc/adt/activation/inactiveobjects',
          category: source.category,
          ...(source.httpStatus !== undefined ? { httpStatus: source.httpStatus } : {}),
          ...(source.backendCode !== undefined ? { backendCode: source.backendCode } : {})
        }
      });
  }
}

function normalizedName(value: unknown): string {
  return String(value || '').trim().toUpperCase();
}

function uriKey(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function safeObjectUri(value: string): boolean {
  return /^\/sap\/bc\/adt\/[a-z0-9_%$./-]+$/i.test(value)
    && !value.split('/').some(part => /^(?:\.|%2e){1,2}$/i.test(part));
}

function candidateFrom(element: NonNullable<InactiveObjectRecord['object']>): InactiveObjectCandidate {
  return {
    objectName: normalizedName(element['adtcore:name']), objectType: normalizedName(element['adtcore:type']),
    objectUri: String(element['adtcore:uri'] || '').trim(), parentUri: String(element['adtcore:parentUri'] || '').trim(),
    user: String(element.user || '').trim()
  };
}

function targetKey(target: ObjectActivationTarget): string {
  return JSON.stringify([target.objectName, target.objectType, uriKey(target.objectUri)]);
}

function candidateKey(candidate: InactiveObjectCandidate): string {
  return JSON.stringify([targetKey(candidate), uriKey(candidate.parentUri), normalizedName(candidate.user)]);
}

/**
 * 751 CLAS 只发送类根，但兼容选择验证了整棵 feed 子树；owner/task/引用形状
 * 变化都属于漂移。按目标身份冻结完整子树指纹，apply 前重新比对。
 */
/** 只冻结已通过 751 CLAS 兼容验证的目标子树；未验证目标没有兼容计划。 */
function legacyClassScopeHashes(
  records: InactiveObjectRecord[],
  targets: ObjectActivationTarget[],
  legacyClassRoots: boolean
): Record<string, string> | undefined {
  if (!legacyClassRoots || targets.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const target of targets) {
    const scoped = targetRecords(records, target);
    if (!scoped.length) continue;
    result[targetKey(target)] = createHash('sha256').update(JSON.stringify(
      scoped.map(legacyScopeRecordKey).sort()
    )).digest('hex');
  }
  return result;
}

function legacyScopeRecordKey(record: InactiveObjectRecord): string {
  const object = record.object;
  return JSON.stringify([
    object ? normalizedName(object['adtcore:type']) : '', object ? normalizedName(object['adtcore:name']) : '',
    object ? uriKey(object['adtcore:uri']) : '', object ? uriKey(object['adtcore:parentUri']) : '',
    object ? normalizedName(object.user) : '', object ? object.deleted : false,
    record.transport ? normalizedName(record.transport['adtcore:type']) : '',
    record.transport ? normalizedName(record.transport['adtcore:name']) : '',
    record.transport ? uriKey(record.transport['adtcore:uri']) : '',
    record.transport ? uriKey(record.transport['adtcore:parentUri']) : '',
    record.transport ? normalizedName(record.transport.user) : '',
    record.transport ? record.transport.deleted : false,
    record.transport?.linked === true
  ]);
}

/** apply 前重建完整子树指纹；缺失、新增、归属或任务链变化一律视为漂移。 */
function verifyLegacyClassScope(
  records: InactiveObjectRecord[],
  targets: ObjectActivationTarget[],
  expected: Record<string, string>
): void {
  const current = legacyClassScopeHashes(records, targets, true) || {};
  for (const [targetKey, expectedHash] of Object.entries(expected)) {
    if (current[targetKey] !== expectedHash) {
      throw new SafeAbapError(
        'STATE_DRIFT', 'DRIFT_CHECK',
        'The current inactive class compatibility scope differs from the preview. Create a new preview before activation.'
      );
    }
  }
}

function isVerifiedRootReference(candidate: ObjectActivationTarget, target?: ObjectActivationTarget): boolean {
  const rootPaths: Record<string, string> = {
    'PROG/P': '/sap/bc/adt/programs/programs/',
    'CLAS/OC': '/sap/bc/adt/oo/classes/',
    'INTF/OI': '/sap/bc/adt/oo/interfaces/',
    'DTEL/DE': '/sap/bc/adt/ddic/dataelements/',
    'DDLS/DF': '/sap/bc/adt/ddic/ddl/sources/'
  };
  const path = rootPaths[candidate.objectType];
  return Boolean(target && path && targetKey(candidate) === targetKey(target)
    && uriKey(candidate.objectUri) === uriKey(path + encodeURIComponent(candidate.objectName)));
}

/** 根 URI 必须精确匹配；子对象只能沿 feed 明示的父子边关联，不能沿包 URI 扩展。 */
function targetRecords(records: InactiveObjectRecord[], target: ObjectActivationTarget): InactiveObjectRecord[] {
  const root = uriKey(target.objectUri);
  const selected = new Set(records.filter(record => record?.object && uriKey(record.object['adtcore:uri']) === root));
  const expand = ['CLAS/OC', 'FUGR/F', 'INTF/OI', 'PROG/P'].includes(target.objectType);
  if (expand) {
    const children = new Map<string, InactiveObjectRecord[]>();
    for (const record of records) {
      if (!record?.object) continue;
      const parent = uriKey(record.object['adtcore:parentUri']);
      const uri = uriKey(record.object['adtcore:uri']);
      if (!parent && uri.startsWith(`${root}/`)) {
        selected.add(record);
      }
      const siblings = children.get(parent) || [];
      siblings.push(record);
      children.set(parent, siblings);
    }
    const queue = [root];
    const visited = new Set(queue);
    for (let index = 0; index < queue.length; index += 1) {
      for (const record of children.get(queue[index]) || []) {
        selected.add(record);
        const uri = uriKey(record.object?.['adtcore:uri']);
        if (uri && !visited.has(uri)) {
          visited.add(uri);
          queue.push(uri);
        }
      }
    }
  }
  return records.filter(record => selected.has(record));
}

function matchesRootIdentity(record: InactiveObjectRecord, target: ObjectActivationTarget): boolean {
  if (uriKey(record.object?.['adtcore:uri']) !== uriKey(target.objectUri)) return true;
  return normalizedName(record.object?.['adtcore:type']) === target.objectType
    && normalizedName(record.object?.['adtcore:name']) === target.objectName;
}

function parseObjectType(value: unknown, names: string[]): string | undefined {
  if (value === undefined) return undefined;
  const type = normalizedName(value);
  if (typeof value !== 'string' || names.length === 0 || !/^[A-Z0-9_]+\/[A-Z0-9_]+$/.test(type) || type.length > 40) {
    throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'objectType requires explicit objectNames and an exact ADT type such as CLAS/OC.');
  }
  return type;
}

/** 解析并校验可选的 objectNames 过滤器：1..50 个、有界长度、合法字符。 */
function parseObjectNames(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ACTIVATION_OBJECTS) {
    throw new SafeAbapError(
      'VALIDATION_FAILED',
      'PREVIEW',
      `objectNames must contain between one and ${MAX_ACTIVATION_OBJECTS} exact object names.`
    );
  }
  const result = value.map(item => {
    const name = String(item || '').trim().toUpperCase();
    if (!name || name.length > 128 || !/^[A-Z0-9_/$.-]+$/.test(name)) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'objectNames entries must be bounded SAP object names.');
    }
    return name;
  });
  // 重复名称没有意义，直接拒绝以保持输入整洁
  if (new Set(result).size !== result.length) {
    throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'objectNames entries must be unique.');
  }
  return result;
}

/** 从 SafetyPolicy 提取当前 SAP 上下文（与 QualityCheck 相同的字段集合）。 */
function activationContext(policy: SafetyPolicy) {
  return {
    systemHost: policy.systemHost,
    client: policy.client,
    sapUser: policy.sapUser,
    systemRole: policy.systemRole,
    toolProfile: policy.toolProfile
  };
}

/** 构造激活专用审计事件；敏感载荷只出现 hash，不出现 URI 或对象内容。 */
function activationAuditEvent(
  plan: ObjectActivationPlan,
  policy: SafetyPolicy,
  eventType: string,
  success: boolean,
  result?: ObjectActivationResultSummary,
  unknownOutcome = false
): AuditEvent {
  return {
    correlationId: plan.activationPlanId,
    activationPlanId: plan.activationPlanId,
    eventType,
    systemHost: policy.systemHost,
    client: policy.client,
    systemRole: policy.systemRole,
    activationObjectCount: plan.objects.length,
    activationPayloadHash: plan.payloadHash,
    resultSummary: result
      ? `activated ${plan.objects.length} object(s), ${result.messageCount} message(s), ${result.remainingInactiveCount} still inactive`
      : undefined,
    unknownOutcome,
    success
  };
}

/** 拒绝输入对象上的未知字段，防止调用方夹带任意 ADT 引用。 */
function assertAllowedKeys(value: unknown, keys: string[], label: string): void {
  const record = asRecord(value);
  const unexpected = Object.keys(record).filter(key => !keys.includes(key));
  if (unexpected.length > 0) {
    throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `${label} does not accept fields: ${unexpected.join(', ')}.`);
  }
}

function asRecord(value: unknown): Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'Object activation input must be an object.');
  }
  return value as Record<string, any>;
}
