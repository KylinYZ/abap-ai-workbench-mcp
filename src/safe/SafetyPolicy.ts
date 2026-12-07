import { SafeAbapError } from './errors.js';
import type { ToolProfile } from './types.js';
import { assertToolOperationAllowed as assertOperationAllowed } from '../config/ToolOperationPolicy.js';
import { REPOSITORY_OBJECT_KINDS, type RepositoryObjectKind } from './repositoryCreationTypes.js';

/**
 * 受控工作流二次确认模式：
 * - native（默认）：preview plan 后必须经一次原生人工确认才能 apply；
 * - auto：跳过人工确认，apply 一次调用直接执行（由部署配置预授权，仅 DEV 允许）。
 */
export type ConfirmationPolicyMode = 'native' | 'auto';

export interface SafetyPolicyOptions {
  sapUrl?: string;
  sapClient?: string;
  sapUser?: string;
  systemRole?: string;
  allowedHosts?: string;
  allowedClients?: string;
  allowedNamespaces?: string;
  planTtlSeconds?: string;
  auditPath?: string;
  toolProfile?: string;
  allowTextConfirmation?: string;
  confirmationMode?: string;
  allowedDebugUsers?: string;
  debugAuthTtlSeconds?: string;
  realDevValidation?: string;
  realDevValidationObjects?: string;
  realDevValidationPrefix?: string;
  realDevValidationPackage?: string;
  realDevValidationTransport?: string;
}

export class SafetyPolicy {
  readonly systemHost: string;
  readonly client: string;
  readonly sapUser: string;
  readonly systemRole: string;
  readonly allowedHosts: Set<string>;
  readonly allowedClients: Set<string>;
  readonly allowedNamespaces: string[];
  readonly planTtlMs: number;
  readonly auditPath?: string;
  readonly toolProfile: ToolProfile;
  readonly allowTextConfirmation: boolean;
  readonly confirmationMode: ConfirmationPolicyMode;
  readonly confirmationAutoApprove: boolean;
  readonly codeChangeConfirmationMode: ConfirmationPolicyMode;
  readonly codeChangeConfirmationSource: 'configured' | 'dev-default' | 'global-default';
  readonly allowedDebugUsers: Set<string>;
  readonly debugAuthTtlMs: number;
  readonly realDevValidationEnabled: boolean;
  readonly realDevValidationObjects: Set<RepositoryObjectKind>;
  readonly realDevValidationPrefix: string;
  readonly realDevValidationPackage: string;
  readonly realDevValidationTransport: string;

  constructor(options: SafetyPolicyOptions) {
    this.systemHost = parseHost(options.sapUrl);
    this.client = String(options.sapClient || '').trim();
    this.sapUser = normalizeSapUser(options.sapUser);
    this.systemRole = String(options.systemRole || '').trim().toUpperCase();
    this.allowedHosts = csvSet(options.allowedHosts, value => value.toLowerCase());
    this.allowedClients = csvSet(options.allowedClients);
    this.allowedNamespaces = [...csvSet(options.allowedNamespaces, value => value.toUpperCase())]
      .sort((left, right) => right.length - left.length);
    this.planTtlMs = parseTtl(options.planTtlSeconds);
    this.auditPath = options.auditPath?.trim() || undefined;
    this.toolProfile = parseToolProfile(options.toolProfile);
    this.allowTextConfirmation = parseBooleanFlag(options.allowTextConfirmation);
    // 二次确认模式：auto 表示部署者显式授权 AI 全权执行受控写入（跳过人工确认），
    // 属服务器部署级授权锚点；工具调用方永远无法通过参数自行跳过确认。
    this.confirmationMode = parseConfirmationMode(options.confirmationMode);
    this.confirmationAutoApprove = this.confirmationMode === 'auto';
    if (options.confirmationMode) {
      this.codeChangeConfirmationSource = 'configured';
      this.codeChangeConfirmationMode = this.confirmationMode;
    } else if (this.systemRole === 'DEV') {
      this.codeChangeConfirmationSource = 'dev-default';
      this.codeChangeConfirmationMode = 'auto';
    } else {
      this.codeChangeConfirmationSource = 'global-default';
      this.codeChangeConfirmationMode = this.confirmationMode;
    }
    const configuredDebugUsers = csvSet(options.allowedDebugUsers, normalizeSapUser);
    this.allowedDebugUsers = configuredDebugUsers.size > 0
      ? configuredDebugUsers
      : new Set(this.sapUser ? [this.sapUser] : []);
    this.debugAuthTtlMs = parseDebugAuthTtl(options.debugAuthTtlSeconds);
    this.realDevValidationEnabled = parseBooleanFlag(options.realDevValidation);
    this.realDevValidationObjects = parseRepositoryObjectKinds(options.realDevValidationObjects);
    this.realDevValidationPrefix = normalizeValidationPrefix(options.realDevValidationPrefix);
    this.realDevValidationPackage = String(options.realDevValidationPackage || '').trim().toUpperCase();
    this.realDevValidationTransport = String(options.realDevValidationTransport || '').trim().toUpperCase();
    if (this.realDevValidationEnabled && (this.realDevValidationObjects.size === 0 || !this.realDevValidationPrefix || !this.realDevValidationPackage || !this.realDevValidationTransport)) {
      throw new Error('REAL_DEV validation requires an explicit object allow-list, name prefix, package, and transport.');
    }
    // fail-closed：跳过人工确认的授权只可能在 DEV 系统有效；
    // QAS/PRD/未配置角色下配置 auto 属部署错误，启动即失败而非静默降级。
    if (this.confirmationAutoApprove && this.systemRole !== 'DEV') {
      throw new Error(
        `SAP_MCP_CONFIRMATION_MODE=auto requires SAP_MCP_SYSTEM_ROLE=DEV (configured role: '${this.systemRole || 'unset'}').`
      );
    }
  }

  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): SafetyPolicy {
    return new SafetyPolicy({
      sapUrl: environment.SAP_URL,
      sapClient: environment.SAP_CLIENT,
      sapUser: environment.SAP_USER,
      systemRole: environment.SAP_MCP_SYSTEM_ROLE,
      allowedHosts: environment.SAP_MCP_ALLOWED_HOSTS,
      allowedClients: environment.SAP_MCP_ALLOWED_CLIENTS,
      allowedNamespaces: environment.SAP_MCP_ALLOWED_NAMESPACES,
      planTtlSeconds: environment.SAP_MCP_CHANGE_PLAN_TTL_SECONDS,
      auditPath: environment.SAP_MCP_AUDIT_PATH,
      toolProfile: environment.SAP_MCP_TOOL_PROFILE,
      allowTextConfirmation: environment.SAP_MCP_ALLOW_TEXT_CONFIRMATION,
      confirmationMode: environment.SAP_MCP_CONFIRMATION_MODE,
      allowedDebugUsers: environment.SAP_MCP_ALLOWED_DEBUG_USERS,
      debugAuthTtlSeconds: environment.SAP_MCP_DEBUG_AUTH_TTL_SECONDS,
      realDevValidation: environment.SAP_MCP_REAL_DEV_VALIDATION,
      realDevValidationObjects: environment.SAP_MCP_REAL_DEV_VALIDATION_OBJECTS,
      realDevValidationPrefix: environment.SAP_MCP_REAL_DEV_VALIDATION_PREFIX,
      realDevValidationPackage: environment.SAP_MCP_REAL_DEV_VALIDATION_PACKAGE,
      realDevValidationTransport: environment.SAP_MCP_REAL_DEV_VALIDATION_TRANSPORT
    });
  }

  assertReadAllowed(objectName: string): void {
    const sourceReadAllowed = this.toolProfile === 'development'
      || this.toolProfile === 'development-workbench'
      || this.toolProfile === 'diagnostic-readonly'
      ? new Set(['DEV', 'QAS', 'PRD']).has(this.systemRole)
      : this.systemRole === 'DEV';
    if (!sourceReadAllowed) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'The configured system role is not allowed for source access in this tool profile.');
    }
    if (!this.systemHost || !this.allowedHosts.has(this.systemHost)) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'The SAP host is not in SAP_MCP_ALLOWED_HOSTS.');
    }
    if (!/^\d{3}$/.test(this.client) || !this.allowedClients.has(this.client)) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'The SAP client is not in SAP_MCP_ALLOWED_CLIENTS.');
    }
    if (this.allowedNamespaces.length === 0) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'SAP_MCP_ALLOWED_NAMESPACES must define at least one namespace.');
    }
    const normalizedName = normalizeObjectName(objectName);
    if (!this.allowedNamespaces.some(namespace => normalizedName.startsWith(namespace))) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', `Object ${normalizedName} is outside the allowed namespaces.`);
    }
  }

  assertMutationAllowed(objectName: string): void {
    if (this.toolProfile !== 'safe' && this.toolProfile !== 'development' && this.toolProfile !== 'development-workbench') {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'Source mutations require the safe, development, or development-workbench tool profile.');
    }
    if (this.systemRole !== 'DEV') {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'Source mutations require SAP_MCP_SYSTEM_ROLE=DEV.');
    }
    this.assertReadAllowed(objectName);
    if (!this.auditPath) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'SAP_MCP_AUDIT_PATH is required for source changes.');
    }
  }

  assertDebugControlAllowed(targetUser: string): string {
    if (this.toolProfile !== 'development' && this.toolProfile !== 'development-workbench') {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'Debug control requires the development or development-workbench tool profile.');
    }
    if (this.systemRole !== 'DEV') {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'Debug control requires SAP_MCP_SYSTEM_ROLE=DEV.');
    }
    if (!this.systemHost || !this.allowedHosts.has(this.systemHost)) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'The SAP host is not in SAP_MCP_ALLOWED_HOSTS.');
    }
    if (!/^\d{3}$/.test(this.client) || !this.allowedClients.has(this.client)) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'The SAP client is not in SAP_MCP_ALLOWED_CLIENTS.');
    }
    if (!this.auditPath) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'SAP_MCP_AUDIT_PATH is required for debug control.');
    }

    const normalizedUser = normalizeSapUser(targetUser);
    if (!normalizedUser || !this.allowedDebugUsers.has(normalizedUser)) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', `SAP user ${normalizedUser || '(empty)'} is not in SAP_MCP_ALLOWED_DEBUG_USERS.`);
    }
    return normalizedUser;
  }

  assertQualityCheckAllowed(objectName: string): void {
    if (this.toolProfile !== 'development-workbench' || this.systemRole !== 'DEV') {
      throw new SafeAbapError(
        'POLICY_DENIED',
        'policy',
        'Quality checks require SAP_MCP_SYSTEM_ROLE=DEV with the development-workbench profile.'
      );
    }
    this.assertReadAllowed(objectName);
    if (!this.auditPath) {
      throw new SafeAbapError('POLICY_DENIED', 'policy', 'SAP_MCP_AUDIT_PATH is required for quality checks.');
    }
  }

  assertTransportFormat(transportRequest: string): string {
    const normalized = String(transportRequest || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(normalized)) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'transport', 'An existing ten-character transport request is required.');
    }
    return normalized;
  }

  assertTransportablePackage(packageName?: string): string {
    const normalized = String(packageName || '').trim().toUpperCase();
    if (!normalized || normalized === '$TMP') {
      throw new SafeAbapError(
        'POLICY_DENIED',
        'transport',
        'Source changes require a transportable package; local package $TMP is not allowed.'
      );
    }
    return normalized;
  }

  assertRealDevValidationAllowed(objectKind: string, objectName: string, packageName?: string, transportRequest?: string): void {
    if (!this.realDevValidationEnabled) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', 'REAL_DEV validation mode is disabled.');
    }
    if (this.systemRole !== 'DEV' || !['development', 'development-workbench'].includes(this.toolProfile)) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', 'REAL_DEV validation requires a DEV development profile.');
    }
    const normalizedKind = String(objectKind || '').trim().toUpperCase() as RepositoryObjectKind;
    if (!REPOSITORY_OBJECT_KINDS.includes(normalizedKind) || !this.realDevValidationObjects.has(normalizedKind)) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', `REAL_DEV validation is not enabled for ${normalizedKind || '(empty)'}.`);
    }
    const normalizedName = normalizeObjectName(objectName);
    if (!normalizedName.startsWith(this.realDevValidationPrefix)) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', `REAL_DEV validation requires the configured name prefix ${this.realDevValidationPrefix}.`);
    }
    if (String(packageName || '').trim().toUpperCase() !== this.realDevValidationPackage) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', `REAL_DEV validation requires package ${this.realDevValidationPackage}.`);
    }
    if (String(transportRequest || '').trim().toUpperCase() !== this.realDevValidationTransport) {
      throw new SafeAbapError('POLICY_DENIED', 'validation', `REAL_DEV validation requires transport ${this.realDevValidationTransport}.`);
    }
  }

  assertToolOperationAllowed(toolName: string): void {
    assertOperationAllowed(toolName, this.toolProfile, this.systemRole);
  }
}

/**
 * 解析 SAP_MCP_CONFIRMATION_MODE（严格枚举，fail-closed）：
 * 未配置默认 native 保持现状；非法值启动即抛错并点名变量。
 */
export function parseConfirmationMode(value?: string): ConfirmationPolicyMode {
  const normalized = String(value || 'native').trim().toLowerCase();
  if (normalized === 'native' || normalized === 'auto') return normalized;
  throw new Error(`Unsupported SAP_MCP_CONFIRMATION_MODE '${normalized}'. Use native (default, requires manual confirmation) or auto (skip manual confirmation, DEV only).`);
}

export function parseToolProfile(value?: string): ToolProfile {
  const normalized = String(value || 'focused').trim().toLowerCase();
  const aliases: Record<string, ToolProfile> = {
    focused: 'development-workbench',
    developer: 'development-workbench',
    business: 'business-readonly',
    operations: 'operations-readonly',
    expert: 'legacy-full'
  };
  if (aliases[normalized]) return aliases[normalized];
  if (normalized === 'safe'
    || normalized === 'development'
    || normalized === 'diagnostic-readonly'
    || normalized === 'legacy-full'
    || normalized === 'development-workbench'
    || normalized === 'business-readonly'
    || normalized === 'operations-readonly') return normalized;
  throw new Error(
    `Unsupported SAP_MCP_TOOL_PROFILE '${normalized}'. Use focused (developer), business, operations, expert, or a legacy profile: safe, development, diagnostic-readonly, legacy-full, development-workbench, business-readonly, operations-readonly.`
  );
}

export function normalizeObjectName(value: string): string {
  const normalized = String(value || '').trim().toUpperCase();
  if (!normalized) {
    throw new SafeAbapError('POLICY_DENIED', 'policy', 'Object name is required.');
  }
  return normalized;
}

function parseHost(sapUrl?: string): string {
  if (!sapUrl) {
    return '';
  }
  try {
    return new URL(sapUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function csvSet(value?: string, normalize: (item: string) => string = item => item): Set<string> {
  return new Set(
    String(value || '')
      .split(',')
      .map(item => normalize(item.trim()))
      .filter(Boolean)
  );
}

function parseTtl(value?: string): number {
  const parsed = Number.parseInt(String(value || '900'), 10);
  if (!Number.isFinite(parsed) || parsed < 60 || parsed > 3600) {
    throw new Error('SAP_MCP_CHANGE_PLAN_TTL_SECONDS must be between 60 and 3600.');
  }
  return parsed * 1000;
}

function parseDebugAuthTtl(value?: string): number {
  const parsed = Number.parseInt(String(value || '900'), 10);
  if (!Number.isFinite(parsed) || parsed < 60 || parsed > 3600) {
    throw new Error('SAP_MCP_DEBUG_AUTH_TTL_SECONDS must be between 60 and 3600.');
  }
  return parsed * 1000;
}

function normalizeSapUser(value?: string): string {
  return String(value || '').trim().toUpperCase();
}

function parseBooleanFlag(value?: string): boolean {
  return String(value || '').trim().toLowerCase() === 'true';
}

function parseRepositoryObjectKinds(value?: string): Set<RepositoryObjectKind> {
  const values = String(value || '')
    .split(',')
    .map(item => item.trim().toUpperCase())
    .filter(Boolean);
  const unknown = values.filter(item => !REPOSITORY_OBJECT_KINDS.includes(item as RepositoryObjectKind));
  if (unknown.length > 0) throw new Error(`SAP_MCP_REAL_DEV_VALIDATION_OBJECTS contains unsupported kinds: ${unknown.join(', ')}.`);
  return new Set(values as RepositoryObjectKind[]);
}

function normalizeValidationPrefix(value?: string): string {
  const normalized = String(value || '').trim().toUpperCase();
  if (normalized && !/^(?:\/[A-Z0-9_]+\/)?[A-Z][A-Z0-9_]*$/.test(normalized)) {
    throw new Error('SAP_MCP_REAL_DEV_VALIDATION_PREFIX must be an ABAP repository-name prefix.');
  }
  return normalized;
}
