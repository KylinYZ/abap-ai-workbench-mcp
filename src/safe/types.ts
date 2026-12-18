import type {
  AbapObjectStructure,
  ActivationResult,
  AdtLock,
  MainInclude,
  ObjectSourceOptions,
  SearchResult,
  SyntaxCheckResult,
  TransportInfo,
  TransportRequest
} from '../adt/index.js';
import type { ExistingTransportEvidence } from './ExistingTransportValidation.js';

export type SupportedObjectType = 'PROGRAM' | 'INCLUDE' | 'CLASS' | 'FUNCTION_MODULE';

export type ToolProfile =
  | 'safe'
  | 'development'
  | 'diagnostic-readonly'
  | 'legacy-full'
  | 'development-workbench'
  | 'business-readonly'
  | 'operations-readonly';

/**
 * 受控链确认来源：
 * - elicitation：MCP 原生表单确认（人工点击）；
 * - text-fallback：文本验证码回退确认；
 * - auto-config：SAP_MCP_CONFIRMATION_MODE=auto 下由部署配置预授权，无人工介入。
 */
export type ConfirmationMode = 'elicitation' | 'text-fallback' | 'auto-config';

export type SourceMatchType =
  | 'EXACT'
  | 'LINE_ENDING_NORMALIZED'
  | 'FUNCTION_MODULE_FORMAT_NORMALIZED'
  | 'ABAP_CLASS_FORMAT_NORMALIZED'
  | 'DDIC_STRUCTURE_FORMAT_NORMALIZED'
  | 'DIFFERENT';

export interface SafeAdtClient {
  searchObject(query: string, objType?: string, max?: number): Promise<SearchResult[]>;
  objectStructure(objectUrl: string, version?: 'active' | 'inactive' | 'workingArea'): Promise<AbapObjectStructure>;
  mainPrograms(includeUrl: string): Promise<MainInclude[]>;
  transportInfo(objectUrl: string, devClass?: string, operation?: string): Promise<TransportInfo>;
  transportDetails(transportNumber: string): Promise<TransportRequest>;
  runQuery?(sqlQuery: string, rowNumber?: number, decode?: boolean): Promise<{
    columns?: Array<{ name: string }>;
    values?: Record<string, unknown>[];
  }>;
  getObjectSource(objectSourceUrl: string, options?: Pick<ObjectSourceOptions, 'version' | 'signal' | 'existingStatefulSession'>): Promise<string>;
  setObjectSource(objectSourceUrl: string, source: string, lockHandle: string, transport?: string): Promise<void>;
  syntaxCheck(
    artifactUrl: string,
    objectUrl: string,
    content: string,
    mainProgram?: string,
    version?: string
  ): Promise<SyntaxCheckResult[]>;
  lock(objectUrl: string, accessMode?: string): Promise<AdtLock>;
  unLock(objectUrl: string, lockHandle: string): Promise<string>;
  activate(
    object: { 'adtcore:uri': string; 'adtcore:type': string; 'adtcore:name': string; 'adtcore:parentUri': string },
    preauditRequested?: boolean
  ): Promise<ActivationResult>;
  activate(objectName: string, objectUrl: string, mainInclude?: string, preauditRequested?: boolean): Promise<ActivationResult>;
}

export interface ResolvedAbapObject {
  objectType: SupportedObjectType;
  objectName: string;
  adtType: string;
  objectUrl: string;
  sourceUrl: string;
  lockUrl: string;
  activationName: string;
  activationUrl: string;
  mainProgram?: string;
  packageName?: string;
  parentObject?: string;
  activationParentUrl?: string;
  /**
   * 类 include 粒度写入目标（definitions/implementations/macros/testclasses）。
   * 仅在 CLASS + classInclude 提示解析成功时存在：sourceUrl 指向该 include 的
   * 可写源资源，lockUrl/activationUrl 仍指向父类（include 无独立锁/激活身份）。
   */
  classInclude?: ClassIncludeKind;
}

/** 受控链可编辑的四种类 include 粒度（与 ADT class:includeType 一致，不含 main）。 */
export type ClassIncludeKind = 'definitions' | 'implementations' | 'macros' | 'testclasses';

export const CLASS_INCLUDE_KINDS: readonly ClassIncludeKind[] = ['definitions', 'implementations', 'macros', 'testclasses'];

export interface DiffSummary {
  addedLines: number;
  removedLines: number;
  unchangedPrefixLines: number;
  unchangedSuffixLines: number;
}

export interface SourceChangeOrigin {
  kind: 'inline-text' | 'local-file' | 'replacement';
  byteCount: number;
  sourceHash: string;
}

export interface ChangeStageResult {
  stage: string;
  success: boolean;
  timestamp: string;
  message?: string;
}

export interface SourceWriteEvidence {
  requestDispatched: 'unknown';
  writeAcknowledged: false;
  readbackAttempted: boolean;
  readbackVersion: 'workingArea';
  sourceMatch: 'TARGET_MATCH' | 'ORIGINAL_MATCH' | 'OTHER_SOURCE' | 'READBACK_TIMEOUT' | 'READBACK_FAILED' | 'READBACK_CANCELLED';
  observedSourceHash?: string;
  activationVerified: false;
  transportVerified: false;
}

export type ChangePlanStatus =
  | 'PREVIEWED'
  | 'APPLYING'
  | 'APPLIED'
  | 'FAILED'
  | 'ROLLED_BACK'
  | 'ROLLBACK_FAILED'
  | 'OUTCOME_UNKNOWN'
  | 'EXPIRED';

export interface ChangePlan {
  changePlanId: string;
  createdAt: number;
  expiresAt: number;
  status: ChangePlanStatus;
  terminalAt?: number;
  systemHost: string;
  client: string;
  object: ResolvedAbapObject;
  transportRequest: string;
  transportValidation?: ExistingTransportEvidence;
  originalSource: string;
  targetSource: string;
  originalHash: string;
  targetHash: string;
  diff: string;
  diffSummary: DiffSummary;
  sourceInput?: SourceChangeOrigin;
  syntaxMessages: SyntaxCheckResult[];
  stages: ChangeStageResult[];
  primaryError?: {
    code: string;
    stage: string;
    message: string;
  };
  executionPhase?: 'NOT_STARTED' | 'WRITE_REQUEST_SENT' | 'OUTCOME_UNKNOWN';
  writeEvidence?: SourceWriteEvidence;
  rollbackAttempted?: boolean;
  rollbackSucceeded?: boolean;
  unlockSucceeded?: boolean;
  confirmationMode?: ConfirmationMode;
  verifiedSourceHash?: string;
  sourceMatchType?: SourceMatchType;
  rollbackVerifiedSourceHash?: string;
  rollbackSourceMatchType?: SourceMatchType;
}

export interface ChangePlanView {
  changePlanId: string;
  createdAt: string;
  expiresAt: string;
  status: ChangePlanStatus;
  systemHost: string;
  client: string;
  object: ResolvedAbapObject;
  transportRequest: string;
  transportValidation?: ExistingTransportEvidence;
  originalHash: string;
  targetHash: string;
  diffSummary: DiffSummary;
  sourceInput?: SourceChangeOrigin;
  syntaxMessages: SyntaxCheckResult[];
  stages: ChangeStageResult[];
  primaryError?: ChangePlan['primaryError'];
  executionPhase?: ChangePlan['executionPhase'];
  writeEvidence?: SourceWriteEvidence;
  execution?: {
    started: boolean;
    sourceWriteAttempted: boolean;
    outcome: 'NOT_STARTED' | 'IN_PROGRESS' | 'APPLIED' | 'RESTORED' | 'FAILED_BEFORE_WRITE' | 'REQUIRES_INSPECTION' | 'EXPIRED';
    lastCompletedStage?: string;
    nextStep: string;
  };
  rollbackAttempted?: boolean;
  rollbackSucceeded?: boolean;
  unlockSucceeded?: boolean;
  verifiedSourceHash?: string;
  sourceMatchType?: SourceMatchType;
  rollbackVerifiedSourceHash?: string;
  rollbackSourceMatchType?: SourceMatchType;
}
