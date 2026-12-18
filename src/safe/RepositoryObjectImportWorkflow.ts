/**
 * ============================================================================
 * 受控对象导入工作流（RepositoryObjectImportWorkflow）
 * —— 关闭矩阵行 install.deploy-zip / fileio.import-export 的受控导入面
 * ============================================================================
 *
 * 任务语义（对齐 VSP DeployZip/ImportFromFile 的导入方向，但走受控链）：
 *   把 abapGit 离线序列化包（ZIP）内的 CLAS/INTF/PROG 源码对象批量部署到
 *   一个 `$` 本地包：preview 只读预检并冻结 immutable plan → 原生确认 →
 *   applyConfirmed 按静态弱序（接口→类→程序）逐对象"建壳或更新 → 锁 → 写
 *   源 → 语法检查 → 解锁 → 激活 → readback 比对"。
 *
 * 安全模型（与受控创建链/受控 UI5 写链同面）：
 * 1. 仅 DEV 角色 + development/development-workbench profile；目标包强制
 *    `$` 本地包（无传输号、不进 CTS）；对象名必须过 SafetyPolicy 命名空间
 *    白名单（allowedNamespaces）。
 * 2. preview 冻结逐对象基线：存在性（create/update 判定）+ 既有对象逐包含
 *    active 源 hash；apply 前逐对象漂移复核，preview 与 apply 之间状态被
 *    改动（存在性翻转或任一包含内容变化）即 STATE_DRIFT 拒绝执行（写未发
 *    出，安全失败）。
 * 3. 单次执行：plan 恰好消费一次；readback 逐包含比对（CLAS 主源用类规范
 *    化比对，其余规范化行尾比对）。
 * 4. UNKNOWN 语义（与受控创建链一致）：建壳、源码写入、解锁、激活四类
 *    "请求已发出结果不可知"的调用失败 → 整个 plan 终结 OUTCOME_UNKNOWN，
 *    不重试、不自动删除、不补偿；后续对象 NOT_ATTEMPTED。
 * 5. 无自动补偿：已 APPLIED 的对象保留（导入天然可续跑——重新 preview 后
 *    已应用对象转为同内容 update）；确定性失败（语法检查/漂移/读回不符）
 *    使 plan 终结 FAILED 并停在第一个失败对象。
 *
 * 范围边界（v1，如实声明）：
 *   - 仅 CLAS/INTF/PROG；FUGR（函数组需函数模块级操作）与 DEVC（包不由
 *     导入创建，目标包必须预先存在）显式跳过并记原因；W3MI/TRAN 在解析层
 *     已跳过。
 *   - PROG 写 main。CLAS 写 main、locals_def 和 locals_imp，宏和测试类包含仅报告。
 *   - 导入不删除目标对象上未被包覆盖的既有包含（abapGit 导入语义：只写
 *     包内提供的文件）。
 */
import { createHash } from 'node:crypto';
import type {
  AbapObjectStructure,
  ActivationResult,
  AdtLock,
  SearchResult,
  TransportInfo,
  TransportRequest
} from '../adt/index.js';
import type { AdtHTTP } from '../adt/AdtHTTP.js';
import { createImportObjectShell, isSessionExpiredError, type ImportShellInput } from '../adt/index.js';
import { readZipTextEntries, ZipParseError } from '../abapgit/zip-reader.js';
import { parseAbapGitOfflineEntries, type AbapGitSourcePart } from '../abapgit/serialization.js';
import { buildDeploymentPlan } from '../abapgit/deployment-plan.js';
import { sourceCache } from '../lib/sourceCache.js';
import { BoundedPlanStore } from './BoundedPlanStore.js';
import { mapReadOperations } from '../lib/readOperations.js';
import { splitWhereToOptions } from '../config/SapReleaseCapability.js';
import { SafeAbapError, errorMessage } from './errors.js';
import { previewDiagnosticError } from './PreviewDiagnostics.js';
import type { ObjectActivationResultSummary } from './objectActivationTypes.js';
import type { SafetyPolicy } from './SafetyPolicy.js';
import type { AuditEvent } from './AuditLogger.js';
import { assertActivation, controlledResponsible } from './adapters/creationAdapterTools.js';
import { readCreationPackageIdentity } from './adapters/creationPackageIdentity.js';
import type { ControlledCreationAdtClient } from './adapters/controlledCreationTools.js';
import { compareAbapClassSources, compareSources, sourceHash } from './sourceTools.js';
import {
  validateExistingTransportBatch,
  revalidateExistingTransportTask,
  assertTransportEvidenceUnchanged,
  verifyExistingTransportRegistration,
  type ExistingTransportEvidence,
  type TransportQueryResult
} from './ExistingTransportValidation.js';

/** 受控导入执行面支持的仓库对象类型（v1：纯源码对象）。 */
export type ImportObjectType = 'CLAS' | 'INTF' | 'PROG';

/** 导入源包含段（abapGit 文件段口径）。 */
export type ImportSourcePart = AbapGitSourcePart;

/** 允许进入执行面的对象类型白名单。 */
const EXECUTABLE_TYPES: readonly ImportObjectType[] = ['CLAS', 'INTF', 'PROG'];

/** 每类型允许写入的源包含（之外的出现即 preview 拒绝——fail-closed）。 */
const ALLOWED_PARTS: Record<ImportObjectType, readonly ImportSourcePart[]> = {
  CLAS: ['main', 'locals_def', 'locals_imp'],
  INTF: ['main'],
  PROG: ['main']
};

const RESTRICTED_CLASS_PARTS: Readonly<Partial<Record<ImportSourcePart, string>>> = {
  testclasses: 'testclasses include activation is currently broken on the verified systems (class-pool generator).',
  macros: 'macros include write, activation and readback are not verified on the target systems.'
};

/** abapGit 源包含段 → ADT class:includeType（main 走 mainInclude 解析）。 */
const PART_TO_INCLUDE_TYPE: Record<Exclude<ImportSourcePart, 'main'>, 'definitions' | 'implementations' | 'macros' | 'testclasses'> = {
  locals_def: 'definitions',
  locals_imp: 'implementations',
  macros: 'macros',
  testclasses: 'testclasses'
};

/** 仓库对象类型 → quick search 的 ADT 类型键。 */
const SEARCH_TYPE: Record<ImportObjectType, string> = {
  CLAS: 'CLAS/OC',
  INTF: 'INTF/OI',
  PROG: 'PROG/P'
};

/** ZIP 输入上限（abapGit 离线包典型 ≤10MB；zipBase64 另受全局 5MiB 参数上限约束）。 */
const MAX_ZIP_BYTES = 8 * 1024 * 1024;

/** 单个 plan 的对象数上限（防失控批量；超限请用过滤器分批）。 */
const MAX_IMPORT_OBJECTS = 500;

const DEFAULT_TTL_MS = 15 * 60 * 1000;

/** 本地包名约定：$ 前缀 + 大写字母开头（与 buildDeploymentPlan 强制一致）。 */
const LOCAL_PACKAGE_PATTERN = /^\$[A-Z][A-Z0-9_]{0,29}$/;

/** "请求已发出、结果不可知"的错误包装（apply 层捕获后终结 OUTCOME_UNKNOWN）。 */
export class RepositoryImportOutcomeUnknownError extends Error {
  constructor(message: string, readonly stage?: 'transport-registration') {
    super(message);
  }
}

/** 受控导入链的窄客户端接口（接线层由 ADTClient 组装；测试用 mock 实现）。 */
export interface RepositoryImportAdtClient {
  searchObject(query: string, objType?: string, max?: number): Promise<SearchResult[]>;
  objectStructure(objectUrl: string, version?: 'active' | 'inactive' | 'workingArea'): Promise<AbapObjectStructure>;
  getObjectSource(objectSourceUrl: string, options?: { version?: 'active' | 'inactive' | 'workingArea' }): Promise<string>;
  setObjectSource(objectSourceUrl: string, source: string, lockHandle: string, transport?: string): Promise<void>;
  lock(objectUrl: string, accessMode?: string): Promise<AdtLock>;
  unLock(objectUrl: string, lockHandle: string): Promise<string>;
  /** 激活（typed objectReference：body 必须带 adtcore:type/parentUri——字符串
   *  简写 body 缺这两个字段时激活器无法定位非活动版本，真机表现为"同名已
   *  存在/骨架激活"等假象，sap-dev+sap-demo 双系统实证）。 */
  activate(
    object: { 'adtcore:uri': string; 'adtcore:type': string; 'adtcore:name': string; 'adtcore:parentUri': string },
    preauditRequested?: boolean
  ): Promise<ActivationResult>;
  activateBatch?(objects: Array<Parameters<RepositoryImportAdtClient['activate']>[0]>, preauditRequested?: boolean): Promise<ActivationResult>;
  /** 目标包元数据（建壳需要的 language/masterSystem/responsible 身份）。 */
  readControlledPackage(packageName: string): Promise<{
    language?: string;
    masterLanguage?: string;
    masterSystem?: string;
    responsible?: string;
  }>;
  /** 传输登记信息（transportable 模式校验传输可用性）。 */
  transportInfo(objectUrl: string, devClass?: string, operation?: string): Promise<TransportInfo>;
  /** 传输请求详情（未释放校验）。 */
  transportDetails(transportNumber: string): Promise<TransportRequest>;
  runQuery?(sqlQuery: string, rowNumber?: number, decode?: boolean): Promise<TransportQueryResult>;
  /** 无传输号建壳（CLAS/INTF 受控 XML、PROG/P 通用创建）。 */
  createImportShell(input: ImportShellInput): Promise<{ location: string }>;
}

export interface RepositoryImportAuditSink {
  append(event: AuditEvent): Promise<void>;
}

/** preview 入参（zipBase64 与 zipPath 二选一；transportable 模式必填 transportRequest）。 */
export interface RepositoryImportInput {
  /** 目标包名：transportable 模式为 transportable 包名；本地包模式为 `$` 包（仅 PROG）。 */
  packageName: string
  /** abapGit 离线包 ZIP 的 base64（小包内联场景；受全局参数字节上限约束）。 */
  zipBase64?: string
  /** abapGit 离线包 ZIP 的本地绝对路径（服务端进程读取；大包场景）。 */
  zipPath?: string
  /** transportable 模式的传输号（给定后目标包必须为 transportable 包；缺省为 `$` 本地包模式）。 */
  transportRequest?: string
  /** 可选对象名过滤（大小写不敏感子串）。 */
  nameFilter?: string
  /** 可选类型过滤（CLAS/INTF/PROG 子集）。 */
  typeFilter?: string[]
  activationMode?: 'per-object' | 'batch'
}

/** 单对象冻结条目（对外视图不含源码全文，只含 hash/字节数）。 */
export interface ImportObjectView {
  objectType: ImportObjectType
  objectName: string
  description: string
  /** create=目标不存在；update=目标已存在（逐包含漂移基线已冻结）。 */
  action: 'create' | 'update'
  objectUrl: string
  transportValidation?: ExistingTransportEvidence
  parts: ReadonlyArray<{ part: ImportSourcePart; sha256: string; bytes: number }>
}

/** 跳过条目（范围外对象 + 原因）。 */
export interface ImportSkipEntry {
  objectType: string
  objectName: string
  reason: string
}

export interface ImportFileView {
  path: string
  /** 归档条目解压后的原始文件字节哈希。 */
  sha256: string
  bytes: number
  status: 'PLANNED' | 'RESTRICTED' | 'SKIPPED' | 'FILTERED' | 'REFERENCE_ONLY'
  objectType?: string
  objectName?: string
  part?: ImportSourcePart
  targetSourceUrl?: string
  reason?: string
}

/** apply 后的逐对象结果。 */
export interface ImportOutcomeEntry {
  objectType: string
  objectName: string
  action: 'create' | 'update'
  result: 'APPLIED' | 'FAILED' | 'UNKNOWN' | 'NOT_ATTEMPTED'
  error?: string
}

/** plan 状态机：PREVIEWED → APPLYING → APPLIED / FAILED / OUTCOME_UNKNOWN；PREVIEWED 超时 → EXPIRED。 */
export type RepositoryImportPlanStatus =
  | 'PREVIEWED' | 'APPLYING' | 'APPLIED' | 'FAILED' | 'OUTCOME_UNKNOWN' | 'EXPIRED'

/** plan 对外视图（无源码全文；apply 终结后附 outcomes）。 */
export interface RepositoryObjectImportPlanView {
  importPlanId: string
  createdAt: string
  expiresAt: string
  status: RepositoryImportPlanStatus
  systemHost: string
  client: string
  systemRole: string
  toolProfile: string
  packageName: string
  /** 包模式：transportable=CLAS/INTF/PROG 全型（需传输号）；local-package=仅 PROG。 */
  mode: 'transportable' | 'local-package'
  activationMode?: 'batch'
  transportRequest?: string
  source: { kind: 'zipBase64' | 'zipPath'; zipPath?: string; zipSha256: string; zipBytes: number }
  filters: { nameFilter?: string; typeFilter?: string[] }
  identity?: { language: string; masterLanguage: string; masterSystem: string; responsible: string }
  objects: ImportObjectView[]
  files: ImportFileView[]
  skips: ImportSkipEntry[]
  counts: Record<string, number>
  notes: string[]
  payloadHash: string
  stages: Array<{ stage: string; success: boolean; timestamp: string; message?: string }>
  outcomes?: ImportOutcomeEntry[]
  resultSummary?: string
  primaryError?: { code: string; stage: string; message: string }
}

/** plan 内部形态（源码全文仅服务端内存，终结时剥离 text 释放内存）。 */
interface ImportObjectInternal extends ImportObjectView {
  parts: Array<{ part: ImportSourcePart; path: string; text?: string; sha256: string; bytes: number }>
  /** update 对象的逐包含 active 源 hash 基线（漂移复核依据；不含在对外视图）。 */
  baselineHashes: Record<string, string>
}

interface ImportPlanInternal extends RepositoryObjectImportPlanView {
  packageUrl: string
  basisRelease?: number
  expiresAtMs: number
  objects: ImportObjectInternal[]
  context: { systemHost: string; client: string; sapUser: string; systemRole: string; toolProfile: string }
}

/** 上下文形态（plan 与当前会话绑定，跨系统/跨 profile 复用一律拒绝）。 */
interface ImportContext {
  systemHost: string
  client: string
  sapUser: string
  systemRole: string
  toolProfile: string
}

/** 稳定 hash（payloadHash / 逐包含基线 hash；Buffer 直接喂哈希避免序列化开销）。 */
function sha256Hex(payload: unknown): string {
  if (Buffer.isBuffer(payload)) return createHash('sha256').update(payload).digest('hex');
  return sourceHash(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

/** 仓库对象类型 → 规范对象 URL（与受控创建链/healthCapability 同模板）。 */
function canonicalObjectUrl(objectType: ImportObjectType, name: string): string {
  const lower = encodeURIComponent(name.toLowerCase());
  switch (objectType) {
    case 'CLAS': return `/sap/bc/adt/oo/classes/${lower}`;
    case 'INTF': return `/sap/bc/adt/oo/interfaces/${lower}`;
    case 'PROG': return `/sap/bc/adt/programs/programs/${lower}`;
  }
}

/** quick search 结果精确匹配（名+型全等）。 */
function exactMatch(results: SearchResult[], name: string, adtType: string): SearchResult | undefined {
  return results.find(item => String(item['adtcore:name'] || '').toUpperCase() === name
    && String(item['adtcore:type'] || '').toUpperCase() === adtType);
}

/** 从搜索结果 URI 推导对象 URL（剥离可能附带的 /source/main 后缀）。 */
function objectUrlFromUri(uri: string): string {
  return uri.split('#')[0].replace(/\/source\/main\/?$/i, '');
}

/**
 * 源包含段 → 固定模板源 URL。
 *
 * 刻意不经过 objectStructure 解析：部分系统（sap-dev 真机实证）对刚建壳的
 * OO 对象 GET structure 直接报 "wrong input data for processing"（inactive/
 * active 版本参数同报），而 ADT 的源 URL 模板跨系统稳定——main 为
 * `{objectUrl}/source/main`，CLAS 类包含为 `{objectUrl}/includes/{includeType}`。
 * URL 全部由本工作流从规范化 objectUrl 推导，不接受服务端回传形态。
 */
function fixedPartSourceUrl(objectType: ImportObjectType, objectUrl: string, part: ImportSourcePart): string {
  const base = objectUrl.replace(/\/+$/, '');
  if (objectType === 'CLAS' && part !== 'main') {
    return `${base}/includes/${PART_TO_INCLUDE_TYPE[part]}`;
  }
  return `${base}/source/main`;
}

/**
 * 带有限重试的源读取：部分系统（sap-dev 真机实证）对新建壳的 source GET
 * **间歇性**报 "wrong input data for processing"（同一 URL 稍后重读即成功），
 * 2 次退避重试吸收该抖动；其他错误原样上抛不重试。
 */
async function readSourceWithRetry(
  client: Pick<RepositoryImportAdtClient, 'getObjectSource'>,
  url: string,
  version: 'active' | 'inactive' | 'workingArea',
  attempts = 3
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await client.getObjectSource(url, { version });
    } catch (error) {
      lastError = error;
      if (!/wrong input data/i.test(errorMessage(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 750 * attempt));
    }
  }
  throw lastError;
}

function releaseImportSources(plan: ImportPlanInternal): void {
  for (const entry of plan.objects) {
    for (const part of entry.parts) part.text = undefined;
  }
}

/**
 * 受控对象导入工作流。
 * deps.client 必须绑定写域 stateful 主会话（锁链是 stateful 专属）；调用方
 * （接线层）负责 DEV 角色 + development/development-workbench 的目录门控。
 */
export class RepositoryObjectImportWorkflow {
  private readonly plans: BoundedPlanStore<ImportPlanInternal>;

  constructor(
    private readonly deps: {
      client: RepositoryImportAdtClient
      readClient?: Pick<RepositoryImportAdtClient, 'searchObject' | 'getObjectSource' | 'readControlledPackage' | 'transportInfo' | 'transportDetails' | 'runQuery'>
      parallelReads?: boolean
      resolveBasisRelease?: () => Promise<number | undefined>
      policy: SafetyPolicy
      audit: RepositoryImportAuditSink
      now?: () => number
    },
    private readonly ttlMs: number = deps.policy.planTtlMs ?? DEFAULT_TTL_MS,
    maxEntries?: number
  ) {
    this.plans = new BoundedPlanStore(maxEntries, deps.now, releaseImportSources);
  }

  private get reads() { return this.deps.readClient ?? this.deps.client; }

  /** Validate the TADIR existence lookup shape before treating its rows as evidence. */
  private validateTadirLookup(
    columns: Array<{ name: string }> | undefined,
    values: Record<string, unknown>[] | undefined,
    maxRows: number
  ): Set<string> {
    const fields = ['OBJECT', 'OBJ_NAME', 'DELFLAG'];
    if (!Array.isArray(columns) || !fields.every(field => columns.some(item => item && typeof item.name === 'string'
      && item.name.toUpperCase().split(/[.~]/).pop() === field))
      || !Array.isArray(values) || values.length > maxRows) {
      throw new Error('Incomplete TADIR lookup');
    }
    const present = new Set<string>();
    for (const row of values) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid TADIR row');
      const cell = (field: string) => {
        const key = Object.keys(row).find(key => key.toUpperCase().split(/[.~]/).pop() === field);
        return key === undefined ? undefined : row[key];
      };
      const type = cell('OBJECT');
      const name = cell('OBJ_NAME');
      const deleted = cell('DELFLAG');
      if (typeof type !== 'string' || !EXECUTABLE_TYPES.includes(type as ImportObjectType)
        || typeof name !== 'string'
        || (deleted !== undefined && deleted !== null && (typeof deleted !== 'string' || deleted.trim() !== ''))) {
        throw new Error('Unexpected TADIR identity');
      }
      const identity = `${type}:${name}`;
      if (present.has(identity)) throw new Error('Duplicate TADIR identity');
      present.add(identity);
    }
    return present;
  }

  private async findExisting(entries: ImportObjectInternal[]): Promise<Array<{ url: string } | undefined>> {
    const locate = async (entry: ImportObjectInternal) => {
      const matches = await this.reads.searchObject(entry.objectName, SEARCH_TYPE[entry.objectType], 10).catch(error => {
        throw previewDiagnosticError(error, 'OBJECT_SEARCH', { operation: 'Import object existence search', objectName: entry.objectName });
      });
      const result = exactMatch(matches, entry.objectName, SEARCH_TYPE[entry.objectType]);
      return result ? { url: objectUrlFromUri(String(result['adtcore:uri'] || '')) || entry.objectUrl } : undefined;
    };
    const search = (batch: ImportObjectInternal[]) => mapReadOperations(batch, locate, this.deps.parallelReads === true);
    if (!this.reads.runQuery) return search(entries);

    const result: Array<{ url: string } | undefined> = [];
    for (let start = 0; start < entries.length; start += 20) {
      const batch = entries.slice(start, start + 20);
      const names = [...new Set(batch.map(entry => `'${entry.objectName.replace(/'/g, "''")}'`))];
      try {
        const sql = splitWhereToOptions(`SELECT object, obj_name, delflag FROM tadir WHERE pgmid = 'R3TR' AND delflag = ' ' AND object IN ('CLAS', 'INTF', 'PROG') AND obj_name IN (${names.join(', ')})`).join('\n');
        const { columns, values } = await this.reads.runQuery(sql, names.length * 3 + 1, true);
        const present = this.validateTadirLookup(columns, values, names.length * 3);
        result.push(...batch.map(entry => present.has(`${entry.objectType}:${entry.objectName}`) ? { url: entry.objectUrl } : undefined));
      } catch (error) {
        if (isSessionExpiredError(error)) throw error;
        result.push(...await search(batch));
      }
    }
    return result;
  }

  private context(): ImportContext {
    return {
      systemHost: this.deps.policy.systemHost,
      client: this.deps.policy.client,
      sapUser: this.deps.policy.sapUser,
      systemRole: this.deps.policy.systemRole,
      toolProfile: this.deps.policy.toolProfile
    };
  }

  /** preview：只读预检（解析 ZIP + 逐对象存在性/漂移基线）并冻结 immutable plan。 */
  async preview(input: RepositoryImportInput): Promise<Record<string, unknown>> {
    // 双保险角色/profile 门（dispatch 层 assertToolOperationAllowed 已先行把关）
    if (this.deps.policy.systemRole !== 'DEV'
      || !['development', 'development-workbench'].includes(this.deps.policy.toolProfile)) {
      throw new SafeAbapError('POLICY_DENIED', 'PREVIEW', 'Repository import requires an approved DEV development profile.');
    }
    if (input.activationMode !== undefined && input.activationMode !== 'per-object' && input.activationMode !== 'batch') {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'activationMode must be per-object or batch.');
    }
    const batchActivation = input.activationMode === 'batch';
    if (batchActivation && !this.deps.client.activateBatch) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'Batch activation is unavailable on this client.');
    }
    // ── 包模式判定（2026-10-09 真机因素矩阵）：transportable=全型（CLAS/PROG，
    // INTF 系统修复前仍跳过）；local-package=仅 PROG（$ 本地包 OO 激活损坏）。
    const packageName = String(input?.packageName ?? '').trim().toUpperCase();
    const transportRequest = String(input?.transportRequest ?? '').trim().toUpperCase();
    const isLocalMode = transportRequest === '';
    if (isLocalMode) {
      if (!LOCAL_PACKAGE_PATTERN.test(packageName)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW',
          `packageName "${packageName}" must be an existing local package ($ prefix) when transportRequest is omitted.`);
      }
    } else {
      if (!/^(?:\/[A-Z0-9_]+\/)?[A-Z][A-Z0-9_]{0,29}$/.test(packageName)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW',
          `packageName "${packageName}" is not a valid ABAP repository name.`);
      }
      if (LOCAL_PACKAGE_PATTERN.test(packageName)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW',
          'transportable mode (transportRequest given) does not accept $ local packages; omit transportRequest for PROG-only local imports.');
      }
      if (!/^[A-Z0-9]{3,10}$/.test(transportRequest)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `transportRequest "${transportRequest}" is not a valid transport number.`);
      }
    }
    const importMode: 'transportable' | 'local-package' = isLocalMode ? 'local-package' : 'transportable';
    // 本地包模式不做命名空间断言——$ 前缀本身已是最强的"本地包"约束；transportable
    // 模式包名为普通仓库名，走对象名同款逐个断言（下方 assertMutationAllowed）。

    // ── ZIP 来源：zipBase64 / zipPath 二选一 ─────────────────────────────
    const hasInline = typeof input.zipBase64 === 'string' && input.zipBase64.trim() !== '';
    const hasPath = typeof input.zipPath === 'string' && input.zipPath.trim() !== '';
    if (hasInline === hasPath) {
      throw new SafeAbapError('VALIDATION_FAILED', 'ZIP_READ', 'Provide exactly one of zipBase64 or zipPath.');
    }
    let zipBytes: Buffer;
    let sourceKind: 'zipBase64' | 'zipPath';
    if (hasInline) {
      sourceKind = 'zipBase64';
      const compact = String(input.zipBase64).replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'ZIP_READ', 'zipBase64 is not valid base64.');
      }
      zipBytes = Buffer.from(compact, 'base64');
    } else {
      sourceKind = 'zipPath';
      const zipPath = String(input.zipPath).trim();
      if (zipPath.length > 1024 || /[\u0000-\u001f\u007f]/.test(zipPath)
        || !(zipPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(zipPath))) {
        throw new SafeAbapError('VALIDATION_FAILED', 'ZIP_READ', 'zipPath must be an absolute local path without control characters.');
      }
      // 服务端进程本地读取（MCP server 与用户同机；VSP ImportFromFile 同语义）
      const { readFileSync } = await import('node:fs');
      try {
        zipBytes = readFileSync(zipPath);
      } catch (error) {
        throw previewDiagnosticError(error, 'ZIP_READ', { operation: 'ZIP file read' });
      }
    }
    if (zipBytes.length === 0 || zipBytes.length > MAX_ZIP_BYTES) {
      throw new SafeAbapError('VALIDATION_FAILED', 'ZIP_READ',
        `ZIP size must be between 1 byte and ${MAX_ZIP_BYTES} bytes (got ${zipBytes.length}).`);
    }

    // ── 解析（离线三件套）+ 过滤 ─────────────────────────────────────────
    let entries;
    try {
      entries = readZipTextEntries(zipBytes, true);
    } catch (error) {
      if (error instanceof ZipParseError) {
        const path = error.entryPath;
        const entryPath = path && path.length <= 200
          && path.split('/').every(part => /^[a-z0-9_.#-]+$/i.test(part) && part !== '..' && part !== '.') ? path : undefined;
        throw new SafeAbapError('VALIDATION_FAILED', 'ZIP_PARSE',
          `ZIP decoding failed${entryPath ? ` for ${entryPath}` : ''}: ${error.reason}.`,
          { diagnostic: { stage: 'ZIP_PARSE', category: 'ZIP_INVALID', reason: error.reason, ...(entryPath ? { entryPath } : {}) } });
      }
      throw previewDiagnosticError(error, 'ZIP_PARSE', { operation: 'ZIP archive decoding' });
    }
    const files = new Map<string, ImportFileView>();
    for (const { path, fingerprint } of entries) {
      if (path.endsWith('/')) continue;
      if (files.has(path)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'ENTRY_IDENTIFICATION', 'ZIP contains duplicate file paths.');
      }
      const referenceOnly = path.endsWith('.xml');
      files.set(path, {
        path, ...fingerprint!, status: referenceOnly ? 'REFERENCE_ONLY' : 'SKIPPED',
        reason: referenceOnly ? 'XML is not written by the import.' : 'No supported source action was identified for this file.'
      });
    }
    let parsed;
    try {
      parsed = parseAbapGitOfflineEntries(entries);
    } catch (error) {
      throw previewDiagnosticError(error, 'ENTRY_IDENTIFICATION', { operation: 'abapGit entry identification' });
    }
    const nameFilter = input.nameFilter === undefined || String(input.nameFilter).trim() === ''
      ? undefined : String(input.nameFilter).trim();
    if (nameFilter !== undefined && (nameFilter.length > 64 || /[\u0000-\u001f\u007f]/.test(nameFilter))) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', 'nameFilter must be at most 64 characters without control characters.');
    }
    const typeFilter = input.typeFilter === undefined ? undefined
      : [...new Set((Array.isArray(input.typeFilter) ? input.typeFilter : []).map(item => String(item).trim().toUpperCase()))];
    if (typeFilter !== undefined && typeFilter.some(item => !EXECUTABLE_TYPES.includes(item as ImportObjectType))) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PREVIEW', `typeFilter accepts only ${EXECUTABLE_TYPES.join(', ')}.`);
    }
    const filteredObjects = parsed.objects.filter(object =>
      (!typeFilter || typeFilter.includes(object.type))
      && (!nameFilter || object.name.toUpperCase().includes(nameFilter.toUpperCase())));
    const selected = new Set(filteredObjects);
    for (const object of parsed.objects) {
      for (const [part, path] of Object.entries(object.sourcePaths)) {
        Object.assign(files.get(path)!, {
          objectType: object.type, objectName: object.name, part,
          ...(!selected.has(object) ? { status: 'FILTERED', reason: 'Object was excluded by the preview filters.' } : {})
        });
      }
    }
    // 部署计划构建（强制 $ 本地包 + 静态弱序：包→接口→类→程序→函数组）
    let deployment;
    try {
      deployment = buildDeploymentPlan({ ...parsed, objects: filteredObjects }, packageName);
    } catch (error) {
      throw previewDiagnosticError(error, 'PLAN_BUILD', { operation: 'Import deployment plan construction' });
    }

    // ── 逐动作分类：执行面 / 显式跳过 / 拒绝 ─────────────────────────────
    const skips: ImportSkipEntry[] = deployment.skips.map(skip => ({
      objectType: skip.objectType,
      objectName: skip.objectName,
      reason: skip.reason
    }));
    const candidates: ImportObjectInternal[] = [];
    const targetKeys = new Set<string>();
    const rejected: string[] = [];
    for (const action of deployment.actions) {
      const skipObject = (reason: string) => {
        skips.push({ objectType: action.objectType, objectName: action.objectName, reason });
        for (const source of action.sources) Object.assign(files.get(source.path)!, { status: 'SKIPPED', reason });
      };
      if (action.objectType === 'DEVC') {
        skipObject('package definitions are not created by import; the target package must already exist');
        continue;
      }
      if (action.objectType === 'FUGR') {
        skipObject('function group deployment requires function-module level operations (out of controlled import v1 scope)');
        continue;
      }
      if (action.objectType === 'INTF') {
        // 接口池生成路径在当前验证系统上独立损坏（ADT 新建/修改激活全灭，
        // 2026-10-09 因素矩阵）；GUI 新建+激活仍可用。系统修复后移除此跳过。
        skipObject('INTF activation via ADT is currently broken on the target systems (interface-pool generator); create/update it via SAP GUI and retry after the system fix');
        continue;
      }
      if (action.objectType === 'CLAS' && isLocalMode) {
        skipObject('local-package OO activation is currently broken (A class already exists); CLAS requires transportable mode (pass transportRequest)');
        continue;
      }
      if (action.sources.length === 0) {
        skips.push({ objectType: action.objectType, objectName: action.objectName, reason: 'no source files in the package (metadata only)' });
        continue;
      }
      const objectType = action.objectType as ImportObjectType;
      const objectKey = `${objectType} ${action.objectName}`;
      if (targetKeys.has(objectKey)) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PLAN_BUILD', `ZIP contains multiple source groups targeting ${objectKey}.`);
      }
      targetKeys.add(objectKey);
      const execSources: Array<typeof action.sources[number]> = [];
      for (const source of action.sources) {
        const reason = objectType === 'CLAS' ? RESTRICTED_CLASS_PARTS[source.part] : undefined;
        if (reason) {
          Object.assign(files.get(source.path)!, { status: 'RESTRICTED', reason });
          skips.push({ objectType, objectName: `${action.objectName}|${source.part}`, reason });
        } else {
          execSources.push(source);
        }
      }
      if (execSources.length === 0) {
        skips.push({ objectType, objectName: action.objectName, reason: 'all source parts for this object are restricted (see file details)' });
        continue;
      }
      const offending = execSources.map(source => source.part)
        .filter(part => !ALLOWED_PARTS[objectType].includes(part));
      if (offending.length > 0) {
        rejected.push(`${objectType} ${action.objectName} (${offending.join(', ')})`);
        continue;
      }
      // 对象名必须过命名空间白名单（防 ZIP 内夹带白名单外对象名）
      this.deps.policy.assertMutationAllowed(action.objectName);
      candidates.push({
        objectType,
        objectName: action.objectName,
        description: action.description.slice(0, 120),
        action: 'create',
        objectUrl: canonicalObjectUrl(objectType, action.objectName),
        parts: execSources.map(source => {
          const file = files.get(source.path)!;
          if (sourceHash(source.text) !== file.sha256) {
            throw new SafeAbapError('VALIDATION_FAILED', 'PLAN_BUILD',
              `${objectKey} part ${source.part} is not losslessly readable as UTF-8.`);
          }
          return { part: source.part, path: source.path, text: source.text, sha256: file.sha256, bytes: file.bytes };
        }),
        baselineHashes: {}
      });
    }
    if (rejected.length > 0) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PLAN_BUILD',
        `Object types carry source parts outside the import scope: ${rejected.join('; ')}.`);
    }
    if (candidates.length === 0) {
      const hint = isLocalMode
        ? ' Local-package mode is PROG-only; pass transportRequest for CLAS imports.'
        : '';
      throw new SafeAbapError('VALIDATION_FAILED', 'PLAN_BUILD', `The package contains no importable objects for this mode.${hint}`,
        { files: [...files.values()], skips });
    }
    if (candidates.length > MAX_IMPORT_OBJECTS) {
      throw new SafeAbapError('VALIDATION_FAILED', 'PLAN_BUILD',
        `The package contains ${candidates.length} importable objects; the limit is ${MAX_IMPORT_OBJECTS}. Use filters to split the import.`);
    }

    // ── 目标包存在性 + 建壳身份（存在 create 候选时必须可得） ────────────
    let packageMatches: SearchResult[];
    try {
      packageMatches = await this.reads.searchObject(packageName, 'DEVC/K', 10);
    } catch (error) {
      throw previewDiagnosticError(error, 'PACKAGE_SEARCH', { operation: 'Import target package search', objectName: packageName });
    }
    if (!exactMatch(packageMatches, packageName, 'DEVC/K')) {
      throw new SafeAbapError('OBJECT_NOT_FOUND', 'PACKAGE_SEARCH', `Package ${packageName} does not exist; import does not create packages.`);
    }
    const packageUrl = String(exactMatch(packageMatches, packageName, 'DEVC/K')?.['adtcore:uri'] || '');
    // ── 逐对象存在性 + 既有对象逐包含 active 源 hash（漂移基线） ─────────
    const existingObjects = await this.findExisting(candidates);
    await mapReadOperations(candidates.map((candidate, index) => ({ candidate, existing: existingObjects[index] })), async ({ candidate, existing }) => {
      if (!existing) return;
      candidate.action = 'update';
      candidate.objectUrl = existing.url;
      for (const part of candidate.parts) {
        const sourceUrl = fixedPartSourceUrl(candidate.objectType, candidate.objectUrl, part.part);
        let current: string;
        try {
          current = await readSourceWithRetry(this.reads, sourceUrl, 'active');
        } catch (error) {
          throw previewDiagnosticError(error, 'SOURCE_BASELINE', {
            operation: 'Existing import object source baseline read', objectName: candidate.objectName, sourcePart: part.part
          });
        }
        candidate.baselineHashes[part.part] = sourceHash(current);
      }
    }, this.deps.parallelReads === true);

    const basisRelease = await this.deps.resolveBasisRelease?.();
    for (const candidate of candidates) {
      for (const part of candidate.parts) {
        const file = files.get(part.path)!;
        file.status = 'PLANNED';
        delete file.reason;
        file.targetSourceUrl = fixedPartSourceUrl(candidate.objectType, candidate.objectUrl, part.part);
      }
    }
    if (!isLocalMode) {
      const validation = await this.validateTransports(candidates, packageName, packageUrl, transportRequest, basisRelease);
      candidates.forEach((candidate, index) => { candidate.transportValidation = validation[index]; });
    }

    // 建壳身份（language/masterSystem/responsible）仅在有 create 候选时必需；
    // 全 update 场景不建壳，身份可缺省。
    let identityFrozen: { language: string; masterLanguage: string; masterSystem: string; responsible: string } | undefined;
    if (candidates.some(candidate => candidate.action === 'create')) {
      let metadata;
      try {
        metadata = await readCreationPackageIdentity(
          this.reads as ControlledCreationAdtClient, packageName, this.deps.policy.sapUser, basisRelease);
      } catch (error) {
        throw previewDiagnosticError(error, 'PACKAGE_METADATA', { operation: 'Import package identity read', objectName: packageName });
      }
      const language = String(metadata.language || metadata.masterLanguage || '').trim();
      const masterLanguage = String(metadata.masterLanguage || metadata.language || '').trim();
      // 本地包不存储 adtcore:masterSystem（无跨系统语义，系统读回时丢弃该
      // 属性——真机实证）；系统对象自身的存储值即字面 "SAP"（与受控创建链
      // sameControlledMasterSystem 的 'SAP' 特判一致），故缺失时回退 "SAP"。
      const masterSystem = String(metadata.masterSystem || '').trim() || 'SAP';
      const responsible = controlledResponsible(metadata.responsible, this.deps.policy.sapUser);
      if (!language || !masterLanguage || !responsible) {
        throw new SafeAbapError('VALIDATION_FAILED', 'PACKAGE_METADATA',
          `Package ${packageName} did not expose the identity metadata (language/responsible) required for shell creation.`);
      }
      identityFrozen = { language, masterLanguage, masterSystem, responsible };
    }

    // ── 冻结 plan ────────────────────────────────────────────────────────
    const now = this.deps.now?.() ?? Date.now();
    const fingerprint = {
      packageName, importMode, transportRequest, sourceKind, zipSha256: sha256Hex(zipBytes), filters: { nameFilter, typeFilter },
      ...(batchActivation ? { activationMode: 'batch' } : {}),
      files: [...files.values()],
      objects: candidates.map(candidate => ({
        objectType: candidate.objectType, objectName: candidate.objectName, action: candidate.action,
        transportValidation: candidate.transportValidation,
        parts: candidate.parts.map(part => ({ part: part.part, sha256: part.sha256 }))
      }))
    };
    const plan: ImportPlanInternal = {
      importPlanId: globalThis.crypto.randomUUID(),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      status: 'PREVIEWED',
      ...this.context(),
      packageName,
      packageUrl,
      basisRelease,
      mode: importMode,
      ...(batchActivation ? { activationMode: 'batch' as const } : {}),
      ...(isLocalMode ? {} : { transportRequest }),
      source: {
        kind: sourceKind,
        zipSha256: sha256Hex(zipBytes),
        zipBytes: zipBytes.length
      },
      filters: { ...(nameFilter !== undefined ? { nameFilter } : {}), ...(typeFilter !== undefined ? { typeFilter } : {}) },
      ...(identityFrozen ? { identity: identityFrozen } : {}),
      objects: candidates,
      files: [...files.values()],
      skips,
      counts: deployment.counts,
      notes: [...deployment.notes],
      payloadHash: sha256Hex(fingerprint),
      stages: [],
      expiresAtMs: now + this.ttlMs,
      context: this.context()
    };
    this.plans.set(plan.importPlanId, plan);
    await this.deps.audit.append(this.auditEvent(plan, 'REPO_IMPORT_PREVIEW_CREATED', true));
    return {
      status: 'preview',
      plan: this.publicView(plan),
      confirmationRequired: true,
      summary: `Import ${plan.objects.length} object(s) into ${packageName}: `
        + `${plan.objects.filter(item => item.action === 'create').length} create, `
        + `${plan.objects.filter(item => item.action === 'update').length} update, ${plan.skips.length} skip(s).`
    };
  }

  /** apply：原生确认后单次执行（逐对象漂移复核 → 建/改 → 锁链 → 激活 → readback）。 */
  async applyConfirmed(importPlanId: string): Promise<Record<string, unknown>> {
    const context = this.context();
    const plan = this.plans.get(importPlanId);
    if (!plan) throw new SafeAbapError('PLAN_NOT_FOUND', 'import-plan', 'Repository import plan does not exist.');
    if (plan.context.systemHost !== context.systemHost || plan.context.client !== context.client
      || plan.context.sapUser !== context.sapUser || plan.context.systemRole !== context.systemRole
      || plan.context.toolProfile !== context.toolProfile) {
      throw new SafeAbapError('POLICY_DENIED', 'import-plan', 'Plan belongs to a different SAP context.');
    }
    if (plan.status === 'EXPIRED') {
      throw new SafeAbapError('PLAN_EXPIRED', 'import-plan', 'Repository import plan has expired.');
    }
    if (plan.status !== 'PREVIEWED') {
      throw new SafeAbapError('PLAN_ALREADY_CONSUMED', 'import-plan', `Repository import plan is already ${plan.status.toLowerCase()}.`);
    }
    plan.status = 'APPLYING';

    const outcomes: ImportOutcomeEntry[] = plan.objects.map(entry => ({
      objectType: entry.objectType, objectName: entry.objectName, action: entry.action, result: 'NOT_ATTEMPTED'
    }));
    const record = (stage: string, success: boolean, message?: string) => {
      plan.stages.push({ stage, success, timestamp: new Date(this.deps.now?.() ?? Date.now()).toISOString(), ...(message ? { message } : {}) });
    };
    record('APPLY_STARTED', true, `${plan.objects.length} object(s) into ${plan.packageName}`);

    // Validate the whole frozen CTS batch before any shell or source write.
    if (plan.transportRequest) {
      try {
        const current = await this.validateTransports(plan.objects, plan.packageName, plan.packageUrl, plan.transportRequest, plan.basisRelease);
        plan.objects.forEach((entry, index) => assertTransportEvidenceUnchanged(entry.transportValidation, current[index]));
        record('CTS_BATCH_REVALIDATED', true);
      } catch (error) {
        const code = error instanceof SafeAbapError ? error.code : 'TRANSPORT_INVALID';
        const view = this.settle(plan, 'FAILED', {
          outcomes, primaryError: { code, stage: 'CTS_VALIDATION', message: errorMessage(error) }
        });
        await this.auditSafe(plan, 'REPO_IMPORT_FAILED', false, { errorSummary: errorMessage(error) });
        throw new SafeAbapError(code, 'CTS_VALIDATION', errorMessage(error),
          { ...(error instanceof SafeAbapError ? error.details : {}), plan: view });
      }
    }

    let existenceWindow: Array<{ url: string } | undefined> = [];
    const existenceWindowSize = this.reads.runQuery ? 20 : 1;
    const prepared: ImportObjectInternal[] = [];
    for (let index = 0; index < plan.objects.length; index += 1) {
      const entry = plan.objects[index];
      try {
        // 漂移复核（写未发出前的安全失败点）：存在性必须与 preview 一致；
        // update 对象逐包含 active 源 hash 必须与基线一致。
        if (index % existenceWindowSize === 0) {
          existenceWindow = await this.findExisting(plan.objects.slice(index, index + existenceWindowSize));
        }
        await this.revalidateBaseline(entry, existenceWindow[index % existenceWindowSize]);
        if (entry.transportValidation?.channel === 'CURRENT_USER_TASK') {
          // Long batches can outlive task changes. Refresh only compatibility evidence here.
          await revalidateExistingTransportTask(this.reads, {
            objectName: entry.objectName, objectType: entry.objectType, packageName: plan.packageName,
            checkUri: plan.basisRelease === 751 ? entry.objectUrl : plan.packageUrl,
            importObjectRoot: plan.basisRelease === 751,
            importExistingUpdate: plan.basisRelease !== 751 && entry.action === 'update',
            exists: entry.action === 'update', basisRelease: plan.basisRelease
          }, entry.transportValidation, this.deps.policy.sapUser, this.deps.parallelReads);
        }
        record(`DRIFT_RECHECKED:${entry.objectType} ${entry.objectName}`, true);
        await this.deployObject(plan, entry);
        if (plan.activationMode === 'batch') prepared.push(entry);
        outcomes[index] = { ...outcomes[index], result: plan.activationMode === 'batch' ? 'UNKNOWN' : 'APPLIED' };
        record(`${plan.activationMode === 'batch' ? 'STAGED' : 'APPLIED'}:${entry.objectType} ${entry.objectName}`, true);
      } catch (error) {
        if (error instanceof RepositoryImportOutcomeUnknownError || prepared.length > 0) {
          outcomes[index] = { ...outcomes[index], result: 'UNKNOWN', error: errorMessage(error) };
          const stage = error instanceof RepositoryImportOutcomeUnknownError ? error.stage : undefined;
          record(`${stage === 'transport-registration' ? 'TRANSPORT_REGISTRATION_UNKNOWN' : 'UNKNOWN'}:${entry.objectType} ${entry.objectName}`, false, errorMessage(error));
          const view = this.settle(plan, 'OUTCOME_UNKNOWN', {
            outcomes,
            primaryError: { code: 'UNKNOWN_OUTCOME', stage: stage ?? 'apply', message: errorMessage(error) }
          });
          await this.auditSafe(plan, 'REPO_IMPORT_UNKNOWN', false, { unknownOutcome: true, errorSummary: errorMessage(error) });
          throw new SafeAbapError('UNKNOWN_OUTCOME', 'APPLY',
            'The import outcome is unknown for the current object; no retry or deletion was attempted. Inspect the target state with read-only tools.',
            { plan: view });
        }
        outcomes[index] = { ...outcomes[index], result: 'FAILED', error: errorMessage(error) };
        record(`FAILED:${entry.objectType} ${entry.objectName}`, false, errorMessage(error));
        const code = error instanceof SafeAbapError ? error.code : 'REMOTE_WRITE_FAILED';
        const view = this.settle(plan, 'FAILED', {
          outcomes,
          primaryError: { code, stage: 'apply', message: `${entry.objectType} ${entry.objectName}: ${errorMessage(error)}` }
        });
        await this.auditSafe(plan, 'REPO_IMPORT_FAILED', false, { errorSummary: `${entry.objectName}: ${errorMessage(error)}` });
        if (error instanceof SafeAbapError) throw new SafeAbapError(error.code, error.stage, error.message, { ...error.details, plan: view });
        throw new SafeAbapError('REMOTE_WRITE_FAILED', 'APPLY', `${entry.objectType} ${entry.objectName}: ${errorMessage(error)}`, { plan: view });
      }
    }

    if (prepared.length) {
      try {
        try {
          assertActivation(await this.deps.client.activateBatch!(prepared.map(entry => this.activationReference(plan, entry)),
            !prepared.some(entry => this.legacyClassActivation(plan, entry))), 'ACTIVATE_OBJECT');
        } finally {
          sourceCache.clear();
        }
        for (const [index, entry] of prepared.entries()) {
          await this.verifyObject(plan, entry);
          outcomes[index] = { ...outcomes[index], result: 'APPLIED' };
          record(`APPLIED:${entry.objectType} ${entry.objectName}`, true);
        }
      } catch (error) {
        const message = errorMessage(error);
        const activation = error instanceof SafeAbapError && error.code === 'ACTIVATION_FAILED'
          ? error.details?.activation as ObjectActivationResultSummary | undefined
          : undefined;
        const code = activation?.messages?.some(item => /^[EAX]$/.test(item.type))
          ? 'ACTIVATION_FAILED' : 'UNKNOWN_OUTCOME';
        record('BATCH_ACTIVATION_OR_READBACK', false, message);
        // A failed batch can still leave individual objects written or activated.
        const view = this.settle(plan, 'OUTCOME_UNKNOWN', {
          outcomes, primaryError: { code, stage: 'batch-activation', message }
        });
        await this.auditSafe(plan, 'REPO_IMPORT_UNKNOWN', false, { unknownOutcome: true, errorSummary: message });
        throw new SafeAbapError(code, 'batch-activation', message, {
          ...(error instanceof SafeAbapError ? error.details : {}), plan: view
        });
      }
    }
    const restrictedFileCount = plan.files.filter(file => file.status === 'RESTRICTED').length;
    const view = this.settle(plan, 'APPLIED', {
      outcomes,
      resultSummary: `Imported ${plan.objects.length} object(s) into ${plan.packageName}.`
        + (restrictedFileCount ? ` ${restrictedFileCount} restricted source file(s) were excluded.` : '')
    });
    await this.auditSafe(plan, 'REPO_IMPORT_COMPLETED', true);
    return { status: 'success', plan: view, applied: plan.objects.length };
  }

  /** 本地状态查询（不触 SAP）。 */
  status(importPlanId: string): RepositoryObjectImportPlanView {
    const plan = this.plans.get(importPlanId);
    if (!plan) throw new SafeAbapError('PLAN_NOT_FOUND', 'import-plan', 'Repository import plan does not exist.');
    return this.publicView(plan);
  }

  private validateTransports(
    entries: ImportObjectInternal[],
    packageName: string,
    packageUrl: string,
    transportRequest: string,
    basisRelease?: number
  ): Promise<ExistingTransportEvidence[]> {
    return validateExistingTransportBatch(this.reads, entries.map(entry => ({
      objectName: entry.objectName, objectType: entry.objectType, packageName,
      checkUri: basisRelease === 751 ? entry.objectUrl : packageUrl,
      importObjectRoot: basisRelease === 751,
      importExistingUpdate: basisRelease !== 751 && entry.action === 'update', exists: entry.action === 'update', basisRelease
    })), transportRequest, this.deps.policy.sapUser,
    value => this.deps.policy.assertTransportablePackage(value), this.deps.parallelReads);
  }

  /** 单对象漂移复核：存在性翻转或任一包含内容变化 → STATE_DRIFT（写未发出）。 */
  private async revalidateBaseline(entry: ImportObjectInternal, existing: { url: string } | undefined): Promise<void> {
    if (entry.action === 'create' && existing) {
      throw new SafeAbapError('STATE_DRIFT', 'APPLY',
        `${entry.objectType} ${entry.objectName} was absent at preview but exists now.`);
    }
    if (entry.action === 'update' && !existing) {
      throw new SafeAbapError('STATE_DRIFT', 'APPLY',
        `${entry.objectType} ${entry.objectName} existed at preview but is gone now.`);
    }
    if (entry.action !== 'update') return;
    const currentUrl = existing!.url;
    for (const part of entry.parts) {
      if (entry.baselineHashes[part.part] === undefined) {
        throw new SafeAbapError('STATE_DRIFT', 'APPLY',
          `${entry.objectType} ${entry.objectName} no longer exposes source for part ${part.part} as baselined at preview.`);
      }
      const sourceUrl = fixedPartSourceUrl(entry.objectType, currentUrl, part.part);
      let current: string;
      try {
        current = await readSourceWithRetry(this.deps.client, sourceUrl, 'active');
      } catch (error) {
        throw new SafeAbapError('STATE_DRIFT', 'APPLY',
          `${entry.objectType} ${entry.objectName} no longer exposes source for part ${part.part} as baselined at preview.`);
      }
      if (sourceHash(current) !== entry.baselineHashes[part.part]) {
        throw new SafeAbapError('STATE_DRIFT', 'APPLY',
          `${entry.objectType} ${entry.objectName} part ${part.part} changed since preview.`);
      }
    }
  }

  /**
   * 单对象部署：create 先建壳（quick search 精确匹配证明存在），update 复用
   * 既有对象；随后 锁 → 逐包含写（固定模板 URL）→ 解锁 → 激活 → readback
   * 逐包含比对。建/写/解锁/激活四类调用失败按 UNKNOWN 包装；其余失败为
   * 确定性失败。
   */
  private async deployObject(plan: ImportPlanInternal, entry: ImportObjectInternal): Promise<void> {
    if (entry.action === 'create') {
      if (!plan.identity) {
        throw new SafeAbapError('VALIDATION_FAILED', 'APPLY', `Shell identity metadata is missing for ${entry.objectName}.`);
      }
      try {
        await this.deps.client.createImportShell({
          objectType: entry.objectType,
          name: entry.objectName,
          description: entry.description,
          packageName: plan.packageName,
          language: plan.identity.language,
          masterLanguage: plan.identity.masterLanguage,
          masterSystem: plan.identity.masterSystem,
          responsible: plan.identity.responsible,
          transport: plan.transportRequest ?? ''
        });
      } catch (error) {
        throw new RepositoryImportOutcomeUnknownError(`shell create outcome is unknown: ${errorMessage(error)}`);
      }
      // 壳存在性证明：quick search 精确匹配（不用 objectStructure——部分系统
      // 对新建壳的 structure GET 直接报 "wrong input data"，sap-dev 真机实证；
      // searchObject 对已存在对象恒可用）
      const shellMatches = await this.deps.client.searchObject(entry.objectName, SEARCH_TYPE[entry.objectType], 10);
      const shell = exactMatch(shellMatches, entry.objectName, SEARCH_TYPE[entry.objectType]);
      if (!shell) {
        throw new RepositoryImportOutcomeUnknownError(
          `shell existence proof outcome is unknown: search did not return ${entry.objectName} after creation`);
      }
      const shellUrl = objectUrlFromUri(String(shell['adtcore:uri'] || '')) || entry.objectUrl;
      if (shellUrl.replace(/\/+$/, '') !== entry.objectUrl.replace(/\/+$/, '')) {
        throw new SafeAbapError('OBJECT_CREATION_FAILED', 'APPLY',
          `Shell URL for ${entry.objectName} does not match the plan (${shellUrl}).`);
      }
    }

    // 源 URL 全部由固定模板从规范化 objectUrl 推导（见 fixedPartSourceUrl 注释）
    const partUrls: Array<{ part: ImportSourcePart; url: string; text: string }> = entry.parts.map(part => ({
      part: part.part,
      url: fixedPartSourceUrl(entry.objectType, entry.objectUrl, part.part),
      text: part.text ?? ''
    }));

    const lock = await this.deps.client.lock(entry.objectUrl, 'MODIFY');
    const lockHandle = String((lock as { LOCK_HANDLE?: string; lockHandle?: string }).LOCK_HANDLE
      ?? (lock as { lockHandle?: string }).lockHandle ?? '');
    if (!lockHandle) throw new SafeAbapError('LOCK_FAILED', 'APPLY', `Lock for ${entry.objectName} returned no handle.`);
    let operationError: unknown;
    try {
      for (const part of partUrls) {
        // 部分系统 POST 建壳后骨架生成异步完成，会覆盖紧随其后的 PUT（真机
        // 实证：PUT 成功返回但激活读到骨架，报"无 PUBLIC SECTION"）。带落地
        // 校验的重写循环吸收该时序竞争；PUT 本身幂等，重写安全。
        let landed = false;
        for (let attempt = 1; attempt <= 3 && !landed; attempt += 1) {
          try {
            // transportable 模式 PUT 带传输号（对象登记进传输；本地包为空串）
            await this.deps.client.setObjectSource(part.url, part.text, lockHandle, plan.transportRequest ?? undefined);
          } catch (error) {
            throw new RepositoryImportOutcomeUnknownError(`source write (${part.part}) outcome is unknown: ${errorMessage(error)}`);
          } finally {
            sourceCache.delete(part.url);
          }
          if (entry.action === 'update') {
            landed = true;
            break;
          }
          try {
            const written = await readSourceWithRetry(this.deps.client, part.url, 'inactive');
            landed = compareSources(part.text, written).matches;
          } catch {
            landed = false;
          }
          if (!landed && attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!landed) {
          throw new RepositoryImportOutcomeUnknownError(
            `source write (${part.part}) did not land after retries — the system kept regenerating the shell source`);
        }
      }
      // 不做激活前 syntaxCheck：abapCheckRun 对"已建壳未激活"的本地对象会把
      // 对象自身注册误报为同名冲突（sap-demo 真机实证，active/inactive 版本
      // 参数同报）；编译正确性由激活步保证（激活即完整编译，E/A 消息经
      // assertActivation 暴露，语义同 executeAbap 的"激活失败不进入下一步"）。
    } catch (error) {
      operationError = error;
    }
    try {
      await this.deps.client.unLock(entry.objectUrl, lockHandle);
    } catch (unlockError) {
      // 保留更早的 unknown 为主要结果；否则未知解锁自身阻断激活与后续判断
      if (operationError instanceof RepositoryImportOutcomeUnknownError) throw operationError;
      throw new RepositoryImportOutcomeUnknownError(`unlock outcome is unknown: ${errorMessage(unlockError)}`);
    }
    if (operationError) throw operationError;
    if (plan.activationMode === 'batch') return;

    try {
      // ED1 的非活动类在 preaudit 模式下可只返回清单。保留 typed reference，
      // 在该版本的 CLAS 导入中单次请求真实激活。
      const activation = await this.deps.client.activate(this.activationReference(plan, entry), !this.legacyClassActivation(plan, entry));
      assertActivation(activation, 'ACTIVATE_OBJECT');
    } catch (error) {
      if (error instanceof SafeAbapError && error.code === 'ACTIVATION_FAILED') throw error;
      throw new RepositoryImportOutcomeUnknownError(`activation outcome is unknown: ${errorMessage(error)}`);
    } finally {
      // Active source could have been cached while the import was writing the inactive version.
      for (const part of partUrls) sourceCache.delete(part.url);
    }

    await this.verifyObject(plan, entry);
  }

  private legacyClassActivation(plan: ImportPlanInternal, entry: ImportObjectInternal): boolean {
    return plan.basisRelease === 751 && entry.objectType === 'CLAS';
  }

  private activationReference(plan: ImportPlanInternal, entry: ImportObjectInternal) {
    return {
      'adtcore:uri': entry.objectUrl,
      'adtcore:type': SEARCH_TYPE[entry.objectType],
      'adtcore:name': entry.objectName,
      'adtcore:parentUri': `/sap/bc/adt/packages/${plan.packageName.toLowerCase()}`
    };
  }

  private async verifyObject(plan: ImportPlanInternal, entry: ImportObjectInternal): Promise<void> {
    for (const part of entry.parts) {
      const url = fixedPartSourceUrl(entry.objectType, entry.objectUrl, part.part);
      let actual: string;
      try {
        actual = await readSourceWithRetry(this.deps.client, url, entry.objectType === 'CLAS' ? 'active' : 'workingArea');
      } catch (error) {
        throw new SafeAbapError('VERIFICATION_FAILED', 'readback',
          `${entry.objectType} ${entry.objectName} does not expose source for part ${part.part} after activation: ${errorMessage(error)}`);
      }
      const comparison = entry.objectType === 'CLAS' && part.part === 'main'
        ? compareAbapClassSources(part.text ?? '', actual)
        : compareSources(part.text ?? '', actual);
      if (!comparison.matches) {
        throw new SafeAbapError('SOURCE_VERIFY_FAILED', 'readback',
          `Activated source for ${entry.objectType} ${entry.objectName} part ${part.part} does not match the confirmed plan (${comparison.matchType}).`);
      }
    }
    if (entry.transportValidation?.channel === 'CURRENT_USER_TASK') {
      plan.stages.push({
        stage: `SOURCE_VERIFIED:${entry.objectType} ${entry.objectName}`, success: true,
        timestamp: new Date(this.deps.now?.() ?? Date.now()).toISOString()
      });
      try {
        await verifyExistingTransportRegistration(this.reads, {
          objectName: entry.objectName, objectType: entry.objectType, packageName: plan.packageName,
          checkUri: plan.basisRelease === 751 ? entry.objectUrl : plan.packageUrl,
          importObjectRoot: plan.basisRelease === 751, exists: true, basisRelease: plan.basisRelease,
          importExistingUpdate: plan.basisRelease !== 751 && entry.action === 'update'
        }, entry.transportValidation, this.deps.policy.sapUser, this.deps.parallelReads);
        entry.transportValidation = { ...entry.transportValidation, registrationReadback: 'CURRENT_USER_TASK_PROVEN' };
      } catch (error) {
        throw new RepositoryImportOutcomeUnknownError(errorMessage(error), 'transport-registration');
      }
    }
  }

  /** 终结 plan：剥离源码全文（保 hash/字节数），返回对外视图。 */
  private settle(
    plan: ImportPlanInternal,
    status: Exclude<RepositoryImportPlanStatus, 'PREVIEWED' | 'APPLYING' | 'EXPIRED'>,
    update: { outcomes?: ImportOutcomeEntry[]; resultSummary?: string; primaryError?: RepositoryObjectImportPlanView['primaryError'] }
  ): RepositoryObjectImportPlanView {
    plan.status = status;
    if (update.outcomes) plan.outcomes = update.outcomes;
    if (update.resultSummary) plan.resultSummary = update.resultSummary;
    if (update.primaryError) plan.primaryError = update.primaryError;
    // 终结后源码全文不再需要：剥离 text 释放内存（保留 hash 供追溯）
    releaseImportSources(plan);
    return this.publicView(plan);
  }

  private async auditSafe(plan: ImportPlanInternal, eventType: string, success: boolean, extra?: Partial<AuditEvent>): Promise<void> {
    try {
      await this.deps.audit.append(this.auditEvent(plan, eventType, success, extra));
    } catch { /* 审计失败不掩盖主错误 */ }
  }

  private auditEvent(plan: ImportPlanInternal, eventType: string, success: boolean, extra?: Partial<AuditEvent>): AuditEvent {
    return {
      correlationId: plan.importPlanId,
      eventType,
      systemHost: plan.context.systemHost,
      client: plan.context.client,
      systemRole: plan.context.systemRole,
      resultSummary: `import into ${plan.packageName}: ${plan.status} (${plan.objects.length} objects)`,
      success,
      ...extra
    } as AuditEvent;
  }

  private publicView(plan: ImportPlanInternal): RepositoryObjectImportPlanView {
    const { importPlanId, createdAt, expiresAt, status, systemHost, client, systemRole, toolProfile,
      packageName, mode, transportRequest, source, filters, identity, skips, counts, notes, payloadHash, stages, outcomes,
      resultSummary, primaryError } = plan;
    return {
      importPlanId, createdAt, expiresAt, status, systemHost, client, systemRole, toolProfile,
      packageName, mode, source, filters, skips, counts, notes, payloadHash, stages,
      files: plan.files.map(file => ({ ...file })),
      ...(plan.activationMode ? { activationMode: plan.activationMode } : {}),
      ...(transportRequest ? { transportRequest } : {}),
      ...(identity ? { identity } : {}),
      objects: plan.objects.map(entry => ({
        objectType: entry.objectType,
        objectName: entry.objectName,
        description: entry.description,
        action: entry.action,
        objectUrl: entry.objectUrl,
        ...(entry.transportValidation ? { transportValidation: { ...entry.transportValidation } } : {}),
        parts: entry.parts.map(part => ({ part: part.part, sha256: part.sha256, bytes: part.bytes }))
      })),
      ...(outcomes ? { outcomes } : {}),
      ...(resultSummary !== undefined ? { resultSummary } : {}),
      ...(primaryError !== undefined ? { primaryError } : {})
    };
  }
}

// 导出建壳工厂绑定（接线层用 httpClient 组装窄客户端时复用）
export { createImportObjectShell };
