import { config } from 'dotenv';
import { createHash, randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
// 0.9.0：协议栈迁移到官方 v2 双栈包（2026-07-28 modern + 2025 legacy）；0.9.1：能力收编批次；0.9.2：analysis.lint 与 rfc.helper-bridge 晋级 64/71 + 受控导入三件套；0.10.0：S/4 低版本适配（BASIS 7.50/7.51 版本能力协商 + RFC 读表 72 字符兼容，见 CHANGELOG）；0.10.1：工具响应 JSON 格式化开关 SAP_MCP_JSON_PRETTY + tableContents/runQuery rowNumber 客户端裁剪（datapreview 服务端 +1 口径）。
// 低层 Server 保留自管工具目录模式；stdio 传输生命周期由 serveStdio 拥有。
import { Server, inputRequired } from "@modelcontextprotocol/server";
import { McpError, ErrorCode } from "./lib/McpErrorCompat.js";
import { attachInternalResult, isEmitStructuredContentEnabled, readInternalResult, serializeJsonText } from "./lib/jsonResponse.js";
import { createMrtrElicitPort, ConfirmationRequiredError } from "./lib/MrtrElicitation.js";
import { ADTClient, createImportObjectShell, createReportJobClient, runUnitTest, selectCdsCreationCompatibility,
  selectControlledStructureContentType, session_types, STRUCTURE_COLLECTION_PATH, TABLE_V2_MEDIA_TYPE,
  type AdtDiscoveryResult } from "./adt/index.js";
import type { CompatibilityObservation } from './config/SapCompatibilityObservation.js';
import { SapCompatibilityReportStore } from './config/SapCompatibilityReport.js';
import path from 'path';
import { AuthHandlers, LogoutError } from './handlers/AuthHandlers.js';
import { TransportHandlers } from './handlers/TransportHandlers.js';
import { ObjectHandlers } from './handlers/ObjectHandlers.js';
import { ClassHandlers } from './handlers/ClassHandlers.js';
import { CodeAnalysisHandlers } from './handlers/CodeAnalysisHandlers.js';
import { ObjectLockHandlers } from './handlers/ObjectLockHandlers.js';
import { ObjectSourceHandlers } from './handlers/ObjectSourceHandlers.js';
import { ObjectDeletionHandlers } from './handlers/ObjectDeletionHandlers.js';
import { ObjectManagementHandlers } from './handlers/ObjectManagementHandlers.js';
import { ObjectRegistrationHandlers } from './handlers/ObjectRegistrationHandlers.js';
import { NodeHandlers } from './handlers/NodeHandlers.js';
import { DiscoveryHandlers } from './handlers/DiscoveryHandlers.js';
import { UnitTestHandlers } from './handlers/UnitTestHandlers.js';
import { PrettyPrinterHandlers } from './handlers/PrettyPrinterHandlers.js';
import { GitHandlers } from './handlers/GitHandlers.js';
import { DdicHandlers } from './handlers/DdicHandlers.js';
import { ServiceBindingHandlers } from './handlers/ServiceBindingHandlers.js';
import { QueryHandlers } from './handlers/QueryHandlers.js';
import { FeedHandlers } from './handlers/FeedHandlers.js';
import { DebugHandlers } from './handlers/DebugHandlers.js';
import { RenameHandlers } from './handlers/RenameHandlers.js';
import { AtcHandlers } from './handlers/AtcHandlers.js';
import { TraceHandlers } from './handlers/TraceHandlers.js';
import { RefactorHandlers } from './handlers/RefactorHandlers.js';
import { RevisionHandlers } from './handlers/RevisionHandlers.js';
import { RapGeneratorHandlers } from './handlers/RapGeneratorHandlers.js';
import { Sm21Handlers } from './handlers/Sm21Handlers.js';
import { SAFE_TOOL_NAMES, SafeAbapHandlers } from './handlers/SafeAbapHandlers.js';
import { SAFE_DEBUG_TOOL_NAMES, SafeDebugHandlers } from './handlers/SafeDebugHandlers.js';
import { SAFE_ADVANCED_TOOL_NAMES, SafeAdvancedHandlers } from './handlers/SafeAdvancedHandlers.js';
import { SAFE_QUALITY_TOOL_NAMES, SafeQualityHandlers } from './handlers/SafeQualityHandlers.js';
import { SAFE_ACTIVATION_TOOL_NAMES, SafeActivationHandlers } from './handlers/SafeActivationHandlers.js';
import { SAFE_TRANSPORT_CREATION_TOOL_NAMES, SafeTransportCreationHandlers } from './handlers/SafeTransportCreationHandlers.js';
import {
  REPOSITORY_CREATION_TOOL_NAMES, RepositoryObjectCreationHandlers
} from './handlers/RepositoryObjectCreationHandlers.js';
import { HighLevelReadHandlers } from './handlers/HighLevelReadHandlers.js';
import { CompoundSourceReader } from './read/CompoundSourceReader.js';
import { CdsAnalysisHandlers } from './handlers/CdsAnalysisHandlers.js';
import { AbapChangeWorkflow } from './safe/AbapChangeWorkflow.js';
import { AbapCreationResolver } from './safe/AbapCreationResolver.js';
import { AbapObjectCreationWorkflow } from './safe/AbapObjectCreationWorkflow.js';
import { AbapObjectResolver } from './safe/AbapObjectResolver.js';
import { AuditLogger } from './safe/AuditLogger.js';
import { ChangePlanStore } from './safe/ChangePlanStore.js';
import { CreationPlanStore } from './safe/CreationPlanStore.js';
import { DebugControlWorkflow } from './safe/DebugControlWorkflow.js';
import { DebugOperationPlanStore } from './safe/DebugOperationPlanStore.js';
import { DebugSessionAuthorizationStore } from './safe/DebugSessionAuthorizationStore.js';
import { AdvancedOperationPlanStore } from './safe/AdvancedOperationPlanStore.js';
import { DdicPropertyChangeWorkflow } from './safe/DdicPropertyChangeWorkflow.js';
import { PackageChangeWorkflow } from './safe/PackageChangeWorkflow.js';
import { RapOperationWorkflow } from './safe/RapOperationWorkflow.js';
import { QualityCheckPlanStore } from './safe/QualityCheckPlanStore.js';
import { QualityCheckWorkflow } from './safe/QualityCheckWorkflow.js';
import { ObjectActivationPlanStore } from './safe/ObjectActivationPlanStore.js';
import { ObjectActivationWorkflow } from './safe/ObjectActivationWorkflow.js';
import { TransportCreationPlanStore } from './safe/TransportCreationPlanStore.js';
import { TransportCreationWorkflow } from './safe/TransportCreationWorkflow.js';
import { TransportCleanupPlanStore } from './safe/TransportCleanupPlanStore.js';
import { TransportReleasePlanStore } from './safe/TransportReleasePlanStore.js';
import { TransportCleanupWorkflow } from './safe/TransportCleanupWorkflow.js';
import { TransportReleaseWorkflow } from './safe/TransportReleaseWorkflow.js';
import { RepositoryObjectCreationRegistry } from './safe/RepositoryObjectCreationRegistry.js';
import { RepositoryObjectCreationPlanStore } from './safe/RepositoryObjectCreationPlanStore.js';
import { RepositoryObjectCreationWorkflow } from './safe/RepositoryObjectCreationWorkflow.js';
import { RepositoryObjectCleanupPlanStore } from './safe/RepositoryObjectCleanupPlanStore.js';
import { RepositoryObjectCleanupWorkflow } from './safe/RepositoryObjectCleanupWorkflow.js';
import { RepositoryCreationConfirmationChallengeStore } from './safe/RepositoryCreationConfirmationChallengeStore.js';
import { createRepositoryCreationConfirmationProvider } from './safe/RepositoryCreationConfirmationProvider.js';
import { INITIAL_REPOSITORY_CREATION_CAPABILITIES } from './safe/repositoryCreationCapabilities.js';
import { PackageCreationAdapter } from './safe/adapters/PackageCreationAdapter.js';
import { DatabaseTableCreationAdapter } from './safe/adapters/DatabaseTableCreationAdapter.js';
import { AbapSourceCreationAdapter, FunctionGroupIncludeCreationAdapter } from './safe/adapters/AbapSourceCreationAdapter.js';
import { FunctionGroupCreationAdapter } from './safe/adapters/FunctionGroupCreationAdapter.js';
import { SourceObjectCreationAdapter } from './safe/adapters/SourceObjectCreationAdapter.js';
import { ServiceBindingCreationAdapter } from './safe/adapters/ServiceBindingCreationAdapter.js';
import { StructureCreationAdapter } from './safe/adapters/StructureCreationAdapter.js';
import { TypeGroupCreationAdapter } from './safe/adapters/TypeGroupCreationAdapter.js';
import { TableTypeCreationAdapter } from './safe/adapters/TableTypeCreationAdapter.js';
import { LockObjectCreationAdapter } from './safe/adapters/LockObjectCreationAdapter.js';
import { LogicalExternalSchemaCreationAdapter } from './safe/adapters/LogicalExternalSchemaCreationAdapter.js';
import { NumberRangeObjectCreationAdapter } from './safe/adapters/NumberRangeObjectCreationAdapter.js';
import { SapObjectTypeCreationAdapter } from './safe/adapters/SapObjectTypeCreationAdapter.js';
import { SapObjectNodeTypeCreationAdapter } from './safe/adapters/SapObjectNodeTypeCreationAdapter.js';
import { ChangeDocumentObjectCreationAdapter } from './safe/adapters/ChangeDocumentObjectCreationAdapter.js';
import { DataElementCreationAdapter, DomainCreationAdapter } from './safe/adapters/DdicPrimitiveCreationAdapter.js';
import { MessageClassCreationAdapter } from './safe/adapters/MessageClassCreationAdapter.js';
import { SafeAbapError } from './safe/errors.js';
import { SafetyPolicy } from './safe/SafetyPolicy.js';
import { RuntimeGuardrails, type RuntimeGuardrailValues } from './config/RuntimeGuardrails.js';
import { ToolExecutionGate } from './lib/ToolExecutionGate.js';
import { adtClientOptions, createGateSelector, executeGuardedToolCall } from './lib/serverGuardrails.js';
import type { ToolDefinition } from './types/tools.js';
import { sourceCache, sourceCacheScope } from './lib/sourceCache.js';
import { cacheableReadRequest, checkPackageBoundaries, createSourceFetcher, type SourceKind } from './adt/index.js';
import { Singleflight, stableRequestKey } from './lib/Singleflight.js';
import { StatelessConcurrencyLimiter } from './lib/StatelessConcurrencyLimiter.js';
import { configureLogLevel } from './lib/logger.js';
import { AdtHttpSm21Client } from './sm21/AdtHttpSm21Client.js';
import { sm21ConfigFromEnvironment } from './sm21/config.js';
import { isReadOnlyLegacyTool, usesCompactToolCatalog } from './config/ToolProfiles.js';
import { buildConfiguredToolCatalog, filterCatalogForBasisRelease, selectVisibleCatalog } from './config/StaticToolCatalog.js';
import { handleAdvancedRead } from './handlers/AdvancedReadTools.js';
import { applyToolArgumentLimits } from './lib/requestLimits.js';
import {
  detectBasisReleaseFromSystemInfo,
  BasisReleaseCache,
  isToolAvailableForBasisRelease,
  resolveConfiguredBasisRelease,
  TOOL_MIN_BASIS_RELEASE,
  unavailableCreationKindsForBasisRelease,
  unavailableToolsForBasisRelease
} from './config/SapReleaseCapability.js';
import { REPOSITORY_OBJECT_KINDS } from './safe/repositoryCreationTypes.js';
import { isToolAllowedForSystemRole, toolOperationClass } from './config/ToolOperationPolicy.js';
import { createCdsAnalysisClient } from './adt/CdsDependencyApi.js';
import {
  createSourceGrepClient
} from './adt/SourceGrepApi.js';
import { WhereUsedConfigHandlers } from './handlers/WhereUsedConfigHandlers.js';
import { createWhereUsedConfigClient } from './adt/WhereUsedConfigApi.js';
import { UsageExamplesHandlers } from './handlers/UsageExamplesHandlers.js';
import { TextPoolHandlers } from './handlers/TextPoolHandlers.js';
import { TextPoolWorkflow } from './safe/TextPoolWorkflow.js';
import { UI5_WRITE_TOOL_NAMES, Ui5WriteHandlers } from './handlers/Ui5WriteHandlers.js';
import { IMPORT_TOOL_NAMES, RepositoryObjectImportHandlers } from './handlers/RepositoryObjectImportHandlers.js';
import { HEALTH_TOOL_NAMES, HealthHandlers } from './handlers/HealthHandlers.js';
import { GIT_BRIDGE_TOOL_NAMES, GitBridgeHandlers, createGitBridgeTarget } from './handlers/GitBridgeHandlers.js';
import { REPORT_TOOL_NAMES, ReportHandlers } from './handlers/ReportHandlers.js';
import { createReportVariantsClient } from './adt/ReportVariantsApi.js';
import { HelperRfcBridge } from './adt/HelperRfcApi.js';
import { AnalyzeLintHandlers } from './handlers/AnalyzeLintHandlers.js';
import type { HealthCapability } from './adt/HealthApi.js';
import { Ui5WriteWorkflow } from './safe/Ui5WriteWorkflow.js';
import { RepositoryObjectImportWorkflow, type RepositoryImportAdtClient } from './safe/RepositoryObjectImportWorkflow.js';
import { createUi5WriteClient } from './adt/Ui5FilestoreApi.js';
import { createUsageExamplesClient } from './adt/UsageExamplesApi.js';
import { createClusterReadClient } from './adt/ClusterReadApi.js';
import { createImpactAnalysisClient } from './adt/ImpactAnalysisApi.js';
import {
  createUnitCoverageClient
} from './adt/UnitCoverageApi.js';
import {
  createExecuteAbapClient
} from './adt/ExecuteAbapApi.js';
import {
  createApplicationLogClient
} from './adt/ApplicationLogApi.js';
import {
  bindRunSqlToAdtQuery,
  createCrossReferenceClient
} from './adt/CrossReferenceApi.js';
import { createContextAnalysisClient } from './adt/ContextCompressionApi.js';
import { createUi5FilestoreClient } from './adt/Ui5FilestoreApi.js';
import { createSpoolJobClient, bindSpoolJobQueryRunner } from './adt/SpoolJobApi.js';
import { createAmdpDiscoveryClient } from './adt/AmdpDiscoveryApi.js';
import { AmdpDiscoveryHandlers } from './handlers/AmdpDiscoveryHandlers.js';
import { DescriptionChangeHandlers } from './handlers/DescriptionChangeHandlers.js';
import { DescriptionChangeWorkflow, bindDescriptionPorts } from './safe/DescriptionChangeWorkflow.js';
import { MessageTextWorkflow } from './safe/MessageTextWorkflow.js';
import { MessageTextHandlers } from './handlers/MessageTextHandlers.js';
import { bindMessageClassPorts } from './adt/MessageClassApi.js';
import { CLONE_TOOL_NAMES, CloneObjectHandlers } from './handlers/CloneObjectHandlers.js';
import { CloneObjectWorkflow } from './safe/CloneObjectWorkflow.js';
import { RENAME_TOOL_NAMES, RenameControlledHandlers } from './handlers/RenameControlledHandlers.js';
import { RenameControlledWorkflow } from './safe/RenameControlledWorkflow.js';
import { createMessageClassReadClient } from './adt/MessageClassReadApi.js';
import { createRevisionSourceClient } from './adt/RevisionSourceApi.js';
import { createI18nReadClient } from './adt/I18nReadApi.js';
import { createBoundaryCheckClient } from './adt/BoundaryCheckApi.js';
import { createTransactionReadClient } from './adt/TransactionReadApi.js';
import { createInstallDiagnosticsClient } from './adt/InstallDiagnosticsApi.js';
import { createKnowledgeQueriesClient } from './adt/KnowledgeQueriesApi.js';
import { createTransportHistoryClient } from './adt/TransportHistoryApi.js';
import { TransportScopeHandlers } from './handlers/TransportScopeHandlers.js';
import { RFC_PROBE_TOOL_NAMES, RfcProbeHandlers } from './handlers/RfcProbeHandlers.js';
import { OpenRfcTransport } from './rfc/open-rfc-transport.js';
import { RfcConnectionPool } from './rfc/pool.js';
import { SourceGrepHandlers } from './handlers/SourceGrepHandlers.js';
import { UnitCoverageHandlers } from './handlers/UnitCoverageHandlers.js';
import { ExecuteAbapHandlers } from './handlers/ExecuteAbapHandlers.js';
import { ApplicationLogHandlers } from './handlers/ApplicationLogHandlers.js';
import { CrossReferenceHandlers } from './handlers/CrossReferenceHandlers.js';
import { ContextAnalysisHandlers } from './handlers/ContextAnalysisHandlers.js';
import { Ui5Handlers } from './handlers/Ui5Handlers.js';
import { SpoolJobHandlers } from './handlers/SpoolJobHandlers.js';
import { MessageClassReadHandlers } from './handlers/MessageClassReadHandlers.js';
import { RevisionSourceHandlers } from './handlers/RevisionSourceHandlers.js';
import { I18nReadHandlers } from './handlers/I18nReadHandlers.js';
import { BoundaryCheckHandlers } from './handlers/BoundaryCheckHandlers.js';
import { TransactionReadHandlers } from './handlers/TransactionReadHandlers.js';
import { InstallDiagnosticsHandlers } from './handlers/InstallDiagnosticsHandlers.js';
import { KnowledgeQueriesHandlers } from './handlers/KnowledgeQueriesHandlers.js';
import { TransportHistoryHandlers } from './handlers/TransportHistoryHandlers.js';
import { LoadGraphHandlers } from './handlers/LoadGraphHandlers.js';
import { DependencyGraphHandlers } from './handlers/DependencyGraphHandlers.js';
import { createLoadGraphClient } from './adt/LoadGraphApi.js';
import { DumpAnalysisHandlers } from './handlers/DumpAnalysisHandlers.js';
import { selectEnvironmentFile } from './config/EnvironmentFile.js';
import { RuntimeDumpReader } from './read/RuntimeDumpReader.js';
import { ClassicTableInspector } from './read/ClassicTableInspector.js';
import { SystemInspector } from './read/SystemInspector.js';
import { AbapMemberSourceReader } from './read/AbapMemberSourceReader.js';
import { SessionSupervisor, isWriteSessionRecoveryBoundary } from './lib/SessionSupervisor.js';
import { sessionResilienceConfigFromEnvironment, type SessionResilienceConfig } from './config/SessionResilienceConfig.js';
import { FocusedTaskHandlers } from './handlers/FocusedTaskHandlers.js';
import type { WorkerCall } from './multi/SystemWorkerProtocol.js';

const systemWorker = Boolean(process.send && process.env.SAP_MCP_WORKER_SYSTEM);
const BASIS_PROBE_RETRY_DELAY_MS = 5 * 60 * 1000;
const LEGACY_CREATION_TOOL_NAMES = new Set(['previewAbapObjectCreation', 'applyAbapObjectCreation', 'getAbapObjectCreationStatus']);
const multiSystemFile = process.env.SAP_MCP_CONFIG_FILE?.trim();
if (!systemWorker && !multiSystemFile) {
  const environmentFile = selectEnvironmentFile(
    process.env.SAP_MCP_ENV_FILE,
    process.cwd(),
    path.resolve(__dirname, '../.env')
  );
  const environmentLoad = config({ path: environmentFile.path });
  if (environmentFile.explicit && environmentLoad.error) {
    throw new Error(`Failed to load SAP_MCP_ENV_FILE: ${environmentLoad.error.message}`);
  }
}

const SERVER_VERSION = '0.13.3';

function describeCdsDiscovery(
  discovery: unknown,
  failure: { reasonCategory?: string; httpStatus?: number } | undefined,
  basisRelease: number | undefined
): CompatibilityObservation {
  const protocol = selectCdsCreationCompatibility(basisRelease, '');
  const evidence = { operationId: 'repository.cds.create', ruleVersion: protocol.ruleVersion,
    evidence: 'discovery-declared', route: protocol.route } as const;
  if (failure) {
    const status = failure.reasonCategory === 'AUTHENTICATION' ? 'unauthorized'
      : failure.reasonCategory === 'AUTHORIZATION' ? 'forbidden'
      : failure.httpStatus === 406 ? 'not-acceptable' : 'error';
    return { ...evidence, status, reason: `cds_discovery_${status.replace('-', '_')}` };
  }
  const collection = Array.isArray(discovery)
    ? (discovery as AdtDiscoveryResult[]).flatMap(workspace => workspace.collection ?? [])
      .find(item => item.href === '/sap/bc/adt/ddic/ddl/sources')
    : undefined;
  if (!collection) return { ...evidence, status: 'unknown', reason: 'cds_collection_not_advertised' };
  if (!collection.acceptedContentTypes?.length) {
    return { ...evidence, status: 'unknown', reason: 'cds_content_type_not_advertised' };
  }
  const advertised = collection.acceptedContentTypes.some(type =>
    type.trim().toLowerCase() === protocol.postContentType);
  return advertised
    ? { ...evidence, status: 'ok', reason: 'cds_content_type_advertised' }
    : { ...evidence, status: 'unknown', reason: 'cds_content_type_not_confirmed' };
}

const DDIC_SHELL_COLLECTIONS = [
  { operationId: 'repository.database-table.create', route: 'adt-table-shell', path: '/sap/bc/adt/ddic/tables' },
  { operationId: 'repository.ddic-structure.create', route: 'adt-structure-shell', path: STRUCTURE_COLLECTION_PATH }
] as const;

function describeDdicShellDiscovery(
  discovery: unknown,
  failure?: { reasonCategory?: string; httpStatus?: number }
): CompatibilityObservation[] {
  const collections = Array.isArray(discovery)
    ? (discovery as AdtDiscoveryResult[]).flatMap(workspace => workspace.collection ?? []) : [];
  return DDIC_SHELL_COLLECTIONS.map(({ operationId, route, path }) => {
    const evidence = { operationId, route, ruleVersion: 1, evidence: 'discovery-declared' } as const;
    if (failure) {
      if (failure.reasonCategory === 'AUTHENTICATION')
        return { ...evidence, status: 'unauthorized', reason: 'shell_discovery_unauthorized' };
      if (failure.reasonCategory === 'AUTHORIZATION')
        return { ...evidence, status: 'forbidden', reason: 'shell_discovery_forbidden' };
      if (failure.httpStatus === 406 || failure.httpStatus === 415)
        return { ...evidence, status: 'not-acceptable', reason: 'shell_discovery_not_acceptable' };
      return { ...evidence, status: 'error', reason: failure.reasonCategory === 'TIMEOUT'
        ? 'shell_discovery_timeout' : 'shell_discovery_error' };
    }
    const collection = collections.find(item => item.href === path);
    if (!collection) return { ...evidence, status: 'unknown', reason: 'shell_collection_not_advertised' };
    if (route === 'adt-table-shell') {
      const accepted = collection.acceptedContentTypes ?? [];
      if (!accepted.length) return { ...evidence, status: 'unknown', reason: 'shell_content_type_not_advertised' };
      return accepted.some(type => type.trim().toLowerCase() === TABLE_V2_MEDIA_TYPE)
        ? { ...evidence, status: 'ok', reason: 'shell_content_type_advertised' }
        : { ...evidence, status: 'unknown', reason: 'shell_content_type_not_confirmed' };
    }
    const selected = selectControlledStructureContentType(collection);
    if (!selected) return { ...evidence, status: 'unknown', reason: 'shell_content_type_not_advertised' };
    return { ...evidence, status: 'ok', reason: collection.acceptedContentTypes?.includes(selected)
      ? 'shell_content_type_advertised' : 'shell_template_type_advertised' };
  });
}

function lazy<T>(create: () => T): () => T {
  let value: T | undefined;
  return () => value ??= create();
}

export class AbapAdtServer extends Server {
  private adtClient: ADTClient;
  private sessionSupervisor?: SessionSupervisor;
  private readSessionSupervisor?: SessionSupervisor;
  private readonly readCalls = new Singleflight();
  private readonly cacheIdentity: string;
  private readonly compatibilityFingerprint: string;
  private readonly compatibilityObservations = new SapCompatibilityReportStore();
  private readonly closeResources: Array<() => void | Promise<void>> = [];
  private safetyPolicy: SafetyPolicy;
  private readonly guardrails: RuntimeGuardrailValues;
  private readonly executionGate: ToolExecutionGate;
  private readonly readExecutionGate: ToolExecutionGate;
  private readonly gateSelector: (toolName: string) => ToolExecutionGate | undefined;
  private readonly sessionResilience: SessionResilienceConfig;
  private toolCatalog: ToolDefinition[] = [];
  private readonly compactCatalog = usesCompactToolCatalog(process.env.SAP_MCP_TOOL_PROFILE);
  private readonly visibleToolCatalog: ToolDefinition[];
  private readonly analyticReadHandlers = new Map<string, {
    handle(toolName: string, args: Record<string, unknown>): unknown;
  }>();
  private readonly basisReleaseCache: BasisReleaseCache;
  private basisReleaseProbe?: Promise<number | undefined>;
  private basisReleaseRetryAfter = 0;
  private basisDiskRefreshStarted = false;
  private basisReleaseProbeResult?: { value: number; expiresAt: number; source: 'disk-cache' | 'rfc-probe' };
  declare private safeAbapHandlers: SafeAbapHandlers;
  declare private safeDebugHandlers: SafeDebugHandlers;
  declare private safeAdvancedHandlers: SafeAdvancedHandlers;
  declare private safeQualityHandlers: SafeQualityHandlers;
  declare private safeActivationHandlers: SafeActivationHandlers;
  declare private safeTransportCreationHandlers: SafeTransportCreationHandlers;
  declare private repositoryObjectCreationHandlers: RepositoryObjectCreationHandlers;
  private readonly repositoryCreationRegistry = lazy(() =>
    new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES));
  private highLevelReadHandlers: HighLevelReadHandlers;
  private cdsAnalysisHandlers: CdsAnalysisHandlers;
  private sourceGrepHandlers: SourceGrepHandlers;
  private unitCoverageHandlers: UnitCoverageHandlers;
  private executeAbapHandlers: ExecuteAbapHandlers;
  private applicationLogHandlers: ApplicationLogHandlers;
  private crossReferenceHandlers: CrossReferenceHandlers;
  private contextAnalysisHandlers: ContextAnalysisHandlers;
  private ui5Handlers: Ui5Handlers;
  private spoolJobHandlers: SpoolJobHandlers;
  private amdpDiscoveryHandlers: AmdpDiscoveryHandlers;
  private descriptionChangeHandlers: DescriptionChangeHandlers;
  private messageTextHandlers: MessageTextHandlers;
  declare private cloneObjectHandlers: CloneObjectHandlers;
  declare private renameControlledHandlers: RenameControlledHandlers;
  private messageClassReadHandlers: MessageClassReadHandlers;
  private revisionSourceHandlers: RevisionSourceHandlers;
  private i18nReadHandlers: I18nReadHandlers;
  private boundaryCheckHandlers: BoundaryCheckHandlers;
  private transactionReadHandlers: TransactionReadHandlers;
  private installDiagnosticsHandlers: InstallDiagnosticsHandlers;
  private knowledgeQueriesHandlers: KnowledgeQueriesHandlers;
  private transportHistoryHandlers: TransportHistoryHandlers;
  private transportScopeHandlers: TransportScopeHandlers;
  private loadGraphHandlers: LoadGraphHandlers;
  private whereUsedConfigHandlers: WhereUsedConfigHandlers;
  private usageExamplesHandlers: UsageExamplesHandlers;
  private textPoolHandlers: TextPoolHandlers;
  declare private ui5WriteHandlers: Ui5WriteHandlers;
  declare private repositoryObjectImportHandlers: RepositoryObjectImportHandlers;
  declare private healthHandlers: HealthHandlers;
  declare private gitBridgeHandlers: GitBridgeHandlers;
  declare private reportHandlers: ReportHandlers;
  private analyzeLintHandlers: AnalyzeLintHandlers;
  private dependencyGraphHandlers = new DependencyGraphHandlers();
  declare private rfcProbeHandlers: RfcProbeHandlers;
  private dumpAnalysisHandlers: DumpAnalysisHandlers;
  private focusedTaskHandlers: FocusedTaskHandlers;
  private authHandlers: AuthHandlers;
  private transportHandlers: TransportHandlers;
  private objectHandlers: ObjectHandlers;
  private classHandlers: ClassHandlers;
  private codeAnalysisHandlers: CodeAnalysisHandlers;
  private objectLockHandlers: ObjectLockHandlers;
  private objectSourceHandlers: ObjectSourceHandlers;
  private objectDeletionHandlers: ObjectDeletionHandlers;
  private objectManagementHandlers: ObjectManagementHandlers;
  private objectRegistrationHandlers: ObjectRegistrationHandlers;
    private nodeHandlers: NodeHandlers;
    private discoveryHandlers: DiscoveryHandlers;
    private unitTestHandlers: UnitTestHandlers;
    private prettyPrinterHandlers: PrettyPrinterHandlers;
    private gitHandlers: GitHandlers;
  declare private ddicHandlers: DdicHandlers;
    private serviceBindingHandlers: ServiceBindingHandlers;
    private queryHandlers: QueryHandlers;
    private feedHandlers: FeedHandlers;
    private debugHandlers: DebugHandlers;
    private renameHandlers: RenameHandlers;
    private atcHandlers: AtcHandlers;
    private traceHandlers: TraceHandlers;
    private refactorHandlers: RefactorHandlers;
    private revisionHandlers: RevisionHandlers;
    private rapGeneratorHandlers: RapGeneratorHandlers;
    private sm21Handlers?: Sm21Handlers;
    private readonly callContext = new AsyncLocalStorage<{
      elicit: ReturnType<typeof createMrtrElicitPort>;
      clientCapabilities: WorkerCall['clientCapabilities'];
    }>();

  constructor(passwordOverride?: string) {
    super(
      {
        name: "abap-ai-workbench-mcp",
        version: SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.guardrails = RuntimeGuardrails.fromEnvironment();
    this.sessionResilience = sessionResilienceConfigFromEnvironment();
    configureLogLevel(this.guardrails.logLevel);
    // 分级执行门（读槽/写槽）：
    // - 写槽：SAP 写路径（stateful 会话/锁链/受控 apply）必须串行，默认 1。
    //   受控链确认层内部的 applyConfirmed 等调用点也复用本实例（自持写槽）。
    // - 读槽：read-only 类工具绑定读域会话（statelessClone，永远 stateless），
    //   可安全并发；默认 6，SAP_MCP_MAX_READ_CONCURRENT_TOOLS 可调。
    // 两槽独立排队与 429 背压，互不占对方的槽。
    this.executionGate = new ToolExecutionGate(this.guardrails.maxConcurrentTools, this.guardrails.maxQueuedTools);
    this.readExecutionGate = this.sessionResilience.statelessReads
      ? new ToolExecutionGate(this.guardrails.maxReadConcurrentTools, this.guardrails.maxQueuedTools)
      : this.executionGate;
    const selectGate = createGateSelector(this.readExecutionGate, this.executionGate);
    this.gateSelector = name => isWriteSessionRecoveryBoundary(name) && this.sessionSupervisor?.writeRecoveryPending
      ? this.executionGate : selectGate(name);
    sourceCache.configure({
      maxEntries: this.guardrails.sourceCacheMaxEntries,
      maxItemBytes: this.guardrails.sourceCacheMaxItemBytes,
      maxTotalBytes: this.guardrails.sourceCacheMaxTotalBytes,
      ttlMs: this.guardrails.sourceCacheTtlMs
    });
    const sapPassword = passwordOverride || process.env.SAP_PASSWORD;
    const sapUrl = process.env.SAP_URL;
    const sapUser = process.env.SAP_USER;
    const sapClient = process.env.SAP_CLIENT?.trim();
    const missingVars = ['SAP_URL', 'SAP_USER', 'SAP_CLIENT'].filter(v => !process.env[v]?.trim());
    if (!sapPassword) missingVars.push('SAP_PASSWORD (or external credential provider)');
    if (!sapUrl || !sapUser || !sapClient || !sapPassword || missingVars.length > 0) {
      throw new Error(`Missing required environment variables: ${missingVars.join(', ')}`);
    }
    if (!/^\d{3}$/.test(sapClient)) throw new Error('SAP_CLIENT must be a three-digit SAP client.');
    const sapLanguage = process.env.SAP_LANGUAGE?.trim() || 'ZH';
    this.cacheIdentity = JSON.stringify([sapUrl, sapClient, sapUser, sapLanguage]);
    this.compatibilityFingerprint = createHash('sha256').update(this.cacheIdentity).digest('hex');
    this.basisReleaseCache = new BasisReleaseCache({ url: sapUrl, client: sapClient, user: sapUser });
    if (resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE) === undefined) {
      const cached = this.basisReleaseCache.read();
      if (cached) this.basisReleaseProbeResult = { ...cached, source: 'disk-cache' };
    }

    this.adtClient = new ADTClient(
      sapUrl,
      sapUser,
      sapPassword,
      sapClient,
      sapLanguage,
      {
        ...adtClientOptions(this.guardrails),
        statelessLimiter: this.sessionResilience.statelessReads
          ? new StatelessConcurrencyLimiter(this.guardrails.maxReadConcurrentTools) : undefined,
        restrictToConfiguredTarget: systemWorker,
        sessionEventCallback: event => {
          if (event.type === 'drop-session' || event.type === 'logout') this.objectLockHandlers?.clearOutstandingLocks();
          if (event.type === 'drop-session' || event.type === 'logout' || event.type === 'reconnect') {
            this.compatibilityObservations.clear();
          }
          this.sessionSupervisor?.handleEvent(event);
        }
      }
    );
    this.adtClient.stateful = session_types.stateful
    this.sessionSupervisor = new SessionSupervisor(this.adtClient, {
      enabled: this.sessionResilience.sessionRecovery,
      writeSessionRecovery: {
        isApplicable: () => this.safetyPolicy.systemRole === 'DEV' &&
          (resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE) ?? this.cachedBasisRelease()?.value) === 751,
        canRecover: () => !this.objectLockHandlers?.hasOutstandingLocks
      }
    });
    // Observe only the primary client, before workflows sanitize ADT failures.
    // Stateless clones keep their own request method and recovery domain.
    const primaryHttp = this.adtClient.httpClient;
    const primaryRequest = primaryHttp.request.bind(primaryHttp);
    primaryHttp.request = (url, options) => {
      const request = () => primaryRequest(url, options);
      // The listener endpoint can report expiry independently of the primary ADT session.
      if (/^\/sap\/bc\/adt\/debugger\/listeners(?:[/?#]|$)/i.test(url)) return request();
      return this.sessionSupervisor!.observeRequest(request);
    };
    this.safetyPolicy = SafetyPolicy.fromEnvironment();
    const sm21Config = sm21ConfigFromEnvironment();

    // Initialize handlers
    // 读域客户端：read-only 类工具统一走 stateless 克隆（永远 stateless），
    // 与写域（主实例，按需 stateful + 写槽串行）结构性隔离。读域懒创建——
    // 构造不发起任何 SAP 请求，首次读请求才登录；SAP 侧 stateless 请求
    // 处理完即释放会话，不占常驻会话。SAP_MCP_STATELESS_READS=false 可
    // 显式退回单会话模式，此时读写通过同一个串行门。
    const readClient = this.sessionResilience.statelessReads
      ? this.adtClient.statelessClone
      : this.adtClient;
    this.closeResources.push(() => this.adtClient.close());
    if (readClient !== this.adtClient) {
      this.readSessionSupervisor = new SessionSupervisor(readClient, { enabled: this.sessionResilience.sessionRecovery });
    }
    const objectResolver = new AbapObjectResolver(this.adtClient);
    const readObjectResolver = this.sessionResilience.statelessReads
      ? new AbapObjectResolver(readClient)
      : objectResolver;
    this.authHandlers = new AuthHandlers(this.adtClient);
    this.transportHandlers = new TransportHandlers(this.adtClient, readClient);
    this.objectHandlers = new ObjectHandlers(this.adtClient, readClient);
    // 纯读 handler（全部工具 ∈ read-only 类）：绑定读域客户端
    this.classHandlers = new ClassHandlers(readClient);
    this.nodeHandlers = new NodeHandlers(readClient);
    this.discoveryHandlers = new DiscoveryHandlers(readClient);
    this.feedHandlers = new FeedHandlers(readClient);
    this.queryHandlers = new QueryHandlers(readClient);
    this.revisionHandlers = new RevisionHandlers(readClient);
    this.codeAnalysisHandlers = new CodeAnalysisHandlers(this.adtClient, readClient);
    this.objectLockHandlers = new ObjectLockHandlers(this.adtClient);
    this.objectSourceHandlers = new ObjectSourceHandlers(this.adtClient, readClient);
    this.objectDeletionHandlers = new ObjectDeletionHandlers(this.adtClient);
    this.objectManagementHandlers = new ObjectManagementHandlers(this.adtClient, readClient);
    this.objectRegistrationHandlers = new ObjectRegistrationHandlers(this.adtClient, readClient);
    this.unitTestHandlers = new UnitTestHandlers(this.adtClient, readClient);
    this.prettyPrinterHandlers = new PrettyPrinterHandlers(this.adtClient, readClient);
    this.gitHandlers = new GitHandlers(this.adtClient, readClient);
    this.deferHandler('ddicHandlers', () => new DdicHandlers(this.adtClient, readClient));
    this.serviceBindingHandlers = new ServiceBindingHandlers(this.adtClient, readClient);
    this.debugHandlers = new DebugHandlers(this.adtClient, readClient);
    this.renameHandlers = new RenameHandlers(this.adtClient, readClient);
    this.atcHandlers = new AtcHandlers(this.adtClient, readClient);
    this.traceHandlers = new TraceHandlers(this.adtClient, readClient);
    this.refactorHandlers = new RefactorHandlers(this.adtClient, readClient);
    this.rapGeneratorHandlers = new RapGeneratorHandlers(this.adtClient, readClient);
    // dump 增值分析（groupRuntimeDumps/findSimilarDumps）与 readRuntimeDumps
    // 共享同一个 RuntimeDumpReader（无状态，可安全复用）
    const dumpReader = new RuntimeDumpReader(readClient);
    this.dumpAnalysisHandlers = new DumpAnalysisHandlers(dumpReader);
    this.highLevelReadHandlers = new HighLevelReadHandlers(
      dumpReader,
      new ClassicTableInspector(readClient),
      new SystemInspector(readClient, {
        host: this.safetyPolicy.systemHost,
        client: this.safetyPolicy.client,
        toolProfile: this.safetyPolicy.toolProfile,
        systemRole: this.safetyPolicy.systemRole
      }, this.sessionResilience.statelessReads, ({ result, raw }) => {
        const failure = result.status === 'CONFIRMED' ? undefined : result;
        this.observeCompatibility(describeCdsDiscovery(raw, failure, this.effectiveBasisRelease()));
        for (const observation of describeDdicShellDiscovery(raw, failure)) this.observeCompatibility(observation);
      }),
      new AbapMemberSourceReader(readClient, readObjectResolver),
      new CompoundSourceReader(readClient, readObjectResolver, this.safetyPolicy, this.sessionResilience.statelessReads)
    );
    // CDS 依赖分析三工具（read.cds-analysis）：只读 ADT 能力，与 highLevelRead
    // 相同复用 readClient（statelessReads 开启时走无状态克隆）的 AdtHTTP 会话。
    this.cdsAnalysisHandlers = new CdsAnalysisHandlers(createCdsAnalysisClient(readClient.httpClient));
    // Wave 3 分析四工具（grep/callees/applog 只读 + coverage 执行）：与 highLevelRead
    // 相同复用 readClient 的 AdtHTTP 会话；getCallees 的交叉表查询经 bindRunSqlToAdtQuery
    // 走 runQuery 的 datapreview 通道（decode=true，DIRECT 标志依赖解码）。
    this.sourceGrepHandlers = new SourceGrepHandlers(createSourceGrepClient(readClient.httpClient));
    this.unitCoverageHandlers = new UnitCoverageHandlers(createUnitCoverageClient(this.adtClient.httpClient));
    // 受控 ABAP 执行（devtools.execute-abap 行）：临时程序包装 + ABAP Unit
    // 单次运行。锁/源码写入是 stateful 专属操作（ValidateStateful），必须绑
    // 主会话 adtClient（写域 stateful），与 runClass/unitTestRun 同面。
    this.executeAbapHandlers = new ExecuteAbapHandlers(createExecuteAbapClient(this.adtClient.httpClient));
    // Health 聚合查询（analysis.history 行 health 子操作）：tests 信号真正执行
    // 单测（执行行为），执行类原语绑主会话 adtClient；boundaries 复用已真机
    // 验证的包边界证据链（readClient），TADIR 枚举走同款自由 SQL 通道。
    const healthCapability = (): HealthCapability => ({
      runUnitTest: url => runUnitTest(this.adtClient.httpClient, url),
      runUnitTestBatch: urls => runUnitTest(this.adtClient.httpClient, urls),
      parallelReads: this.sessionResilience.statelessReads,
      sharedPackageScan: true,
      createAtcRun: (variant, mainUrl, maxResults) => this.adtClient.createAtcRun(variant, mainUrl, maxResults),
      atcWorklists: runResultId => this.adtClient.atcWorklists(runResultId),
      checkPackageBoundaries: (input, objects) => checkPackageBoundaries(readClient, input, this.sessionResilience.statelessReads, objects),
      revisions: objectUrl => readClient.revisions(objectUrl),
      listPackageObjects: async (packageName, kinds, limit) => {
        const kindList = kinds.map(k => `'${k}'`).join(', ');
        const rows = (await readClient.runQuery(
          `SELECT obj_name, object FROM tadir WHERE pgmid = 'R3TR' AND devclass = '${packageName}' AND object IN (${kindList}) ORDER BY obj_name`,
          limit
        )).values ?? [];
        return rows.map(row => ({
          name: String(row['OBJ_NAME'] ?? row['obj_name'] ?? '').trim().toUpperCase(),
          type: String(row['OBJECT'] ?? row['object'] ?? '').trim().toUpperCase()
        }));
      },
      objectUrl: (objectType, objectName, parent) => {
        const name = objectName.toLowerCase();
        switch (objectType) {
          case 'CLAS': return `/sap/bc/adt/oo/classes/${name}`;
          case 'INTF': return `/sap/bc/adt/oo/interfaces/${name}`;
          case 'PROG': return `/sap/bc/adt/programs/programs/${name}`;
          case 'FUGR': return `/sap/bc/adt/functions/groups/${name}`;
          case 'FUNC': return parent ? `/sap/bc/adt/functions/groups/${parent.toLowerCase()}/fmodules/${name}` : undefined;
          default: return undefined;
        }
      }
    });
    this.deferHandler('healthHandlers', () => new HealthHandlers(healthCapability()));
    // git 域桥接（git.abapgit）：ZADT_VSP APC WebSocket 的只读导出面
    // （gitTypes/gitExport）。桥走独立 TCP+Basic auth（同 ADT 凭据），不占用
    // ADT 会话；仅 DEV + development-workbench（policy 门控）。
    const bridgeTarget = lazy(() => createGitBridgeTarget(sapUrl, sapClient, sapUser, sapPassword));
    this.deferHandler('gitBridgeHandlers', () => new GitBridgeHandlers(bridgeTarget()));
    const knownBasisRelease = async () => resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE)
      ?? this.cachedBasisRelease()?.value;
    const spoolJobClient = createSpoolJobClient(bindSpoolJobQueryRunner(readClient), knownBasisRelease);
    // 报表执行面（report.run/async/variants 收编，2026-10-07 所有者放开）：
    // variants=纯 ADT SQL（readClient）；runReport=桥 report 域（同 git 桥目标）；
    // submitReportJob=受控执行核包装 JOB_OPEN/SUBMIT/JOB_CLOSE（写域主会话）。
    this.deferHandler('reportHandlers', () => new ReportHandlers(
      createReportVariantsClient(readClient),
      createReportJobClient(
        createExecuteAbapClient(this.adtClient.httpClient),
        async (sql, rowLimit) => (await readClient.runQuery(sql, rowLimit, true)) ?? { values: [] },
        spoolJobClient,
        this.sessionResilience.statelessReads ? this.executionGate.run.bind(this.executionGate) : undefined,
        this.sessionResilience.statelessReads ? this.readExecutionGate.run.bind(this.readExecutionGate) : undefined
      ),
      // helper 桥 rfc 域（rfc.helper-bridge 收编）：与 git 桥同 APC 目标；
      // allowlist 默认=callRfm 只读白名单（fail-closed）
      new HelperRfcBridge(bridgeTarget())
    ));
    // analyzeLint（analysis.lint 收编，2026-10-10）：本地 abaplint 引擎（@abaplint/core），
    // 纯客户端执行——无 SAP 交互，全角色/全环境可见
    this.analyzeLintHandlers = new AnalyzeLintHandlers();
    this.applicationLogHandlers = new ApplicationLogHandlers(createApplicationLogClient(readClient.httpClient, knownBasisRelease));
    this.crossReferenceHandlers = new CrossReferenceHandlers(
      createCrossReferenceClient(bindRunSqlToAdtQuery(readClient), this.sessionResilience.statelessReads)
    );
    // 依赖上下文四工具（codeintel.context）：只读客户端侧分析，SAP 交互仅有
    // searchObject/objectStructure/getObjectSource 组成的 GET 取源链（串行执行），
    // 与 highLevelRead 相同复用 readClient 的 AdtHTTP 会话。
    this.contextAnalysisHandlers = new ContextAnalysisHandlers(createContextAnalysisClient(readClient, this.sessionResilience.statelessReads));
    // UI5/Fiori BSP 只读三工具（ui5.read）：filestore GET（列表/文件树/文件内容），
    // 与 CDS 分析同型绑定 readClient 的 AdtHTTP 会话。
    this.ui5Handlers = new Ui5Handlers(createUi5FilestoreClient(readClient.httpClient));
    // SPOOL/后台作业只读二工具（diagnostics.spool-jobs 只读子集）：自由 SQL 通道
    // 查询 TSP01/TST01/TBTCP/TBTCO（与 getCallees 的 bindRunSqlToAdtQuery 同底座，
    // decode=true，补零标识依赖解码），逐次查询传入各自行数限额。
    this.spoolJobHandlers = new SpoolJobHandlers(spoolJobClient);
    // AMDP 调试可用性探测（debug.amdp-adt 的 discovery 前置）：无状态只读 GET，
    // 复用 readClient 会话（discovery 不受 AMDP 调试的会话保持约束）。
    this.amdpDiscoveryHandlers = new AmdpDiscoveryHandlers(createAmdpDiscoveryClient(readClient.httpClient));
    // 消息类文本只读工具（read.message-class-texts）：messageclass 资源 GET，
    // 与 CDS 分析同型绑定 readClient 的 AdtHTTP 会话。
    this.messageClassReadHandlers = new MessageClassReadHandlers(createMessageClassReadClient(readClient.httpClient));
    // 版本源码只读工具（revisions.source）：quick search → revisions 清单 →
    // 版本源码 GET 三段只读链；版本与源 URI 全部服务端解析，不接受任意 URL。
    this.revisionSourceHandlers = new RevisionSourceHandlers(createRevisionSourceClient(readClient));
    // i18n 按语言只读四工具（i18n.read 语言覆盖部分）：对象内容/数据元素标签/
    // 文本池/双语对比，源 URL 由 objectType+objectName 服务端解析。
    this.i18nReadHandlers = new I18nReadHandlers(createI18nReadClient(readClient));
    // 包边界只读检查工具（analysis.boundaries 只读子集）：TADIR 枚举 + 源码
    // 依赖提取 + TADIR 目标包反查，全部只读 SQL/GET。
    this.boundaryCheckHandlers = new BoundaryCheckHandlers(createBoundaryCheckClient(readClient, this.sessionResilience.statelessReads));
    // 事务码元数据只读工具（read.transaction）：TSTC/TSTCT 自由 SQL（该 DEV 的
    // vit/wb TRAN 端点无映射，VSP 同源受限）。
    this.transactionReadHandlers = new TransactionReadHandlers(createTransactionReadClient(readClient));
    // 安装前置只读发现工具（install.diagnostics）：ZADT_VSP helper TADIR 探测 +
    // 激活状态核验（SEOCLSRC/REPOSRC）+ APC/SICF WebSocket 服务面探测 +
    // abapGit 服务可达性分类 + 本地运行时；不做任何安装动作。git repos 与
    // APC 服务的 GET 由 httpClient 直发（状态码分类需要原始 status 而非异常）。
    this.installDiagnosticsHandlers = new InstallDiagnosticsHandlers(
      createInstallDiagnosticsClient({
        searchObject: (query, objType, max) => readClient.searchObject(query, objType, max),
        runQuery: (sqlQuery, rowNumber, decode) => readClient.runQuery(sqlQuery, rowNumber, decode),
        requestGitRepos: () => readClient.httpClient.request('/sap/bc/adt/abapgit/repos', {
          method: 'GET',
          headers: { Accept: 'application/abapgit.adt.repos.v2+xml' }
        }),
        // F2 深化：APC WebSocket 服务面探测（404=未配置；400/405 等其他状态=服务面存在）
        requestApcService: () => readClient.httpClient.request('/sap/bc/apc/sap/zadt_vsp', {
          method: 'GET',
          headers: { Accept: 'application/json' }
        })
      })
    );
    // 知识查询只读二工具（diagnostics.knowledge-queries 子集）：DOKIL/DOKTL
    // 文档 + IMG 自定义活动/文件夹检索，自由 SQL 只读。
    // cluster_read 收编（2026-10-07）：任意集群表读取（复用 datapreview 通道，
    // 同 readClient——decode=false 保真 hex 由解码器还原）
    this.knowledgeQueriesHandlers = new KnowledgeQueriesHandlers(
      createKnowledgeQueriesClient(readClient),
      createClusterReadClient(readClient)
    );
    // 传输历史只读二工具（analysis.history 子集）：E071/E070 自由 SQL（真机
    // 复测可用——早前"受限"为 datapreview 会话预算耗尽的叠加假象）。
    // impact 收编（2026-10-07）：反向影响面（WBCROSSGT 多跳 BFS，同 readClient）
    this.transportHistoryHandlers = new TransportHistoryHandlers(
      createTransportHistoryClient(readClient),
      createImpactAnalysisClient(readClient)
    );
    this.transportScopeHandlers = new TransportScopeHandlers(async (sql, limit) => {
      const result = await readClient.runQuery(sql, limit, true);
      return result ?? {};
    }, this.sessionResilience.statelessReads);
    // D010INC 加载图只读工具（analysis.history 的 loads 子操作）：编译期加载
    // 关系（INCLUDE 拆分依赖），datapreview SQL 通道同款只读。
    this.loadGraphHandlers = new LoadGraphHandlers(createLoadGraphClient(readClient, this.sessionResilience.statelessReads));
    // where-used-config 只读工具（analysis.history 的 where_used_config 子操作）：
    // TVARVC 配置引用分析 = 交叉表 SQL + grepObjects 源码确认两通道组合。
    this.whereUsedConfigHandlers = new WhereUsedConfigHandlers(createWhereUsedConfigClient({
      parallelReads: this.sessionResilience.statelessReads,
      runSql: async (sql, rowLimit) => {
        const result = await readClient.runQuery(sql, rowLimit, true);
        return { values: result?.values ?? [] };
      },
      grepObjects: input => createSourceGrepClient(readClient.httpClient).grepObjects(input)
    }));
    // usage-examples 只读工具（analysis.history 的 usage_examples 子操作）：
    // 交叉表候选 + 逐候选源码读取（source/main GET）做形态匹配片段提取。
    this.usageExamplesHandlers = new UsageExamplesHandlers(createUsageExamplesClient({
      parallelReads: this.sessionResilience.statelessReads,
      runSql: async (sql, rowLimit) => {
        const result = await readClient.runQuery(sql, rowLimit, true);
        return { values: result?.values ?? [] };
      },
      readSource: (() => {
        const fetchSource = createSourceFetcher(readClient, true);
        return input => fetchSource(input.objectType as SourceKind, input.objectName);
      })()
    }));
    // RFC 探测只读工具（rfc.remote-enabled.discovery 直链）：open-rfc 直连
    // SAP 网关（node:net，无 SDK），连接参数由既有 ADT 环境推导（主机/
    // client/凭据同源，实例号经 RFC_SYSNR 覆盖，缺省 '00'——多数系统
    // 主实例号为 00）。
    const rfcSysnr = process.env.RFC_SYSNR;
    this.deferHandler('rfcProbeHandlers', () => {
      const rfcPool = new RfcConnectionPool({ adapterFactory: params => new OpenRfcTransport(params) });
      const handlers = new RfcProbeHandlers({
        host: new URL(sapUrl).hostname,
        client: sapClient,
        user: sapUser,
        password: sapPassword,
        language: sapLanguage.slice(0, 2),
        sysnr: rfcSysnr
      }, rfcPool);
      this.closeResources.push(() => rfcPool.dispose());
      return handlers;
    });
    // SM21 is read-only; it follows the stateless read rollout switch when enabled.
    this.sm21Handlers = new Sm21Handlers(new AdtHttpSm21Client(readClient.httpClient), sm21Config, readClient);
    const changePlans = lazy(() => new ChangePlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries,
      this.guardrails.rollbackFailedRetentionMs
    ));
    const auditLogger = new AuditLogger(
      this.safetyPolicy.auditPath || path.resolve(process.cwd(), '.sap-mcp-audit-disabled'),
      systemWorker ? process.env.SAP_MCP_WORKER_SYSTEM : undefined
    );
    // 受控描述修改（crud.set-description）：与 DDIC 属性受控链同面的写工作流
    //（plan + 原生确认 + 锁链单次执行 + readback），仅 DEV 受控 profiles。
    const descriptionPorts = bindDescriptionPorts(this.adtClient as never);
    const descriptionWorkflow = new DescriptionChangeWorkflow({
      ...descriptionPorts,
      policy: this.safetyPolicy,
      audit: auditLogger
    } as never);
    this.descriptionChangeHandlers = new DescriptionChangeHandlers(descriptionWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs)
    });
    // 受控消息类文本写入（i18n.write 的 write_message_texts）：与描述链同面的
    // 受控写工作流（plan + 原生确认 + stateful 锁链单次执行 + readback）。
    const messageTextWorkflow = new MessageTextWorkflow({
      http: descriptionPorts.http,
      locks: bindMessageClassPorts(this.adtClient as never).locks,
      policy: this.safetyPolicy,
      audit: auditLogger
    } as never);
    this.messageTextHandlers = new MessageTextHandlers(messageTextWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs)
    });
    // 受控程序文本池写入（F1 完整方案，report.text-elements 受控化收尾）：
    // 与消息文本链同面的受控写工作流（plan + 原生确认 + 程序对象锁单次执行 +
    // readback）。锁句柄由本 server 会话持有（真机实证跨会话句柄被拒）。
    const textPoolWorkflow = new TextPoolWorkflow({
      read: async (program, category) => {
        const result = await this.adtClient.getTextElements(
          `/sap/bc/adt/programs/programs/${program.toLowerCase()}`, category);
        return result.textElements.map(e => ({
          id: e.id, text: e.text,
          ...(e.maxLength && e.maxLength > 0 ? { maxLength: e.maxLength } : {})
        }));
      },
      write: (program, category, elements, lockHandle, transport) =>
        this.adtClient.setTextElements(
          `/sap/bc/adt/programs/programs/${program.toLowerCase()}`, category, elements, lockHandle, transport),
      locks: {
        lock: async (programUrl, mode) => await this.adtClient.lock(programUrl, mode),
        unLock: async (programUrl, handle) => await this.adtClient.unLock(programUrl, handle)
      },
      policy: this.safetyPolicy,
      audit: auditLogger
    });
    this.textPoolHandlers = new TextPoolHandlers(textPoolWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      planSummary: planId => {
        const plan = textPoolWorkflow.status(planId);
        return { program: plan.program, category: plan.category, newCount: plan.newElements.length,
          systemHost: plan.systemHost, client: plan.client };
      }
    });
    // 受控 UI5 filestore 写入（F5：ui5.write 关缺口）：四 kind（create_app/
    // upload_file/delete_file/delete_app）受控链。写域必须绑定 stateful 主会话
    // （this.adtClient.httpClient），与读域 stateless client 分离；filestore 写
    // 不走 workbench 对象锁，事务边界由 preview 冻结 + apply 漂移复核/readback 补齐。
    this.deferHandler('ui5WriteHandlers', () => this.createUi5WriteHandlers(readClient, auditLogger));
    this.deferHandler('repositoryObjectImportHandlers', () => this.createRepositoryImportHandlers(readClient, auditLogger, knownBasisRelease));

    const creationWorkflow = lazy(() => new AbapObjectCreationWorkflow(
      this.adtClient,
      new AbapCreationResolver(this.adtClient, this.safetyPolicy),
      this.safetyPolicy,
      new CreationPlanStore(
        this.safetyPolicy.planTtlMs,
        () => Date.now(),
        undefined,
        this.guardrails.changePlanMaxEntries,
        this.guardrails.rollbackFailedRetentionMs
      ),
      auditLogger,
      knownBasisRelease,
      error => { this.sessionSupervisor?.recordNonReplayableFailure(error); }
    ));
    const repositoryConfirmationEnvironment = { SAP_MCP_CONFIRMATION_PROVIDER: process.env.SAP_MCP_CONFIRMATION_PROVIDER };
    const repositoryHandlers = lazy(() => this.createRepositoryHandlers(creationWorkflow(), auditLogger, repositoryConfirmationEnvironment));
    this.deferHandler('repositoryObjectCreationHandlers', () => repositoryHandlers().creation);
    this.deferHandler('cloneObjectHandlers', () => repositoryHandlers().clone());
    this.deferHandler('renameControlledHandlers', () => repositoryHandlers().rename());
    this.deferHandler('safeAbapHandlers', () => this.createSafeAbapHandlers(
      creationWorkflow(), changePlans(), auditLogger, objectResolver, readClient, readObjectResolver, knownBasisRelease
    ));
    this.deferHandler('safeDebugHandlers', () => this.createSafeDebugHandlers(sapUrl, sapUser, sapPassword, sapClient, sapLanguage, auditLogger));
    this.deferHandler('safeAdvancedHandlers', () => this.createSafeAdvancedHandlers(objectResolver, auditLogger));
    this.deferHandler('safeQualityHandlers', () => this.createSafeQualityHandlers(objectResolver, readClient, readObjectResolver, auditLogger));
    this.deferHandler('safeActivationHandlers', () => this.createSafeActivationHandlers(auditLogger, knownBasisRelease));
    this.deferHandler('safeTransportCreationHandlers', () => this.createSafeTransportHandlers(readClient, auditLogger, knownBasisRelease));

    this.focusedTaskHandlers = new FocusedTaskHandlers(
      // sap 委托链按"被委托工具"的操作分类选槽与域：委托只读工具（如
      // getObjectSource）走读槽+读域，委托写工具（如 edit 链）走写槽+写域。
      // sap 自身外层豁免门（usesSapExecutionGate=false），不双重占槽。
      (toolName, argumentsValue) => this.dispatchDelegatedTool(toolName, argumentsValue),
      () => this.healthcheckResult(),
      this.compactCatalog && this.safetyPolicy.systemRole === 'DEV',
      () => this.compatibilityReport()
    );
    this.registerAnalyticReadHandlers();
    this.toolCatalog = buildConfiguredToolCatalog({
      systemRole: this.safetyPolicy.systemRole,
      toolProfile: this.safetyPolicy.toolProfile,
      compact: this.compactCatalog,
      confirmationMode: this.safetyPolicy.confirmationMode
    });
    this.visibleToolCatalog = selectVisibleCatalog(this.toolCatalog, this.safetyPolicy.systemRole, this.compactCatalog);
    this.setupToolHandlers();
  }

  private deferHandler<Handler>(name: string, create: () => Handler): void {
    const replace = (value: Handler) => Object.defineProperty(this, name, {
      configurable: true, enumerable: true, writable: true, value
    });
    Object.defineProperty(this, name, {
      configurable: true,
      enumerable: true,
      get: () => {
        const value = create();
        replace(value);
        return value;
      },
      set: replace
    });
  }

  private createUi5WriteHandlers(readClient: ADTClient, auditLogger: AuditLogger): Ui5WriteHandlers {
    const ui5WriteWorkflow = new Ui5WriteWorkflow({
      client: createUi5WriteClient(this.adtClient.httpClient),
      readClient: createUi5FilestoreClient(readClient.httpClient),
      policy: this.safetyPolicy,
      audit: auditLogger
    });
    return new Ui5WriteHandlers(ui5WriteWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      planSummary: planId => {
        const plan = ui5WriteWorkflow.status(planId);
        return { kind: plan.kind, appName: plan.appName, filePath: plan.filePath,
          fileCount: plan.oldState.fileCount, systemHost: plan.systemHost, client: plan.client };
      }
    });
  }

  private createRepositoryImportHandlers(
    readClient: ADTClient, auditLogger: AuditLogger, knownBasisRelease: () => Promise<number | undefined>
  ): RepositoryObjectImportHandlers {
    // 受控对象导入链（deploy-zip/fileio.import-export 关缺口）：abapGit ZIP →
    // $ 本地包批量受控导入（preview 冻结逐对象存在性/漂移基线 → 原生确认 →
    // 逐对象建/改+锁链+语法检查+激活+readback）。锁/写/激活是 stateful 专属，
    // 必须绑写域主会话 adtClient（与受控创建链同面）；建壳走无传输号路径
    // （本地包对象不进 CTS，corrNr 不携带）。
    const repositoryImportClient: RepositoryImportAdtClient = {
      searchObject: (query, objType, max) => this.adtClient.searchObject(query, objType, max),
      objectStructure: (objectUrl, version) => this.adtClient.objectStructure(objectUrl, version),
      getObjectSource: (objectSourceUrl, options) => this.adtClient.getObjectSource(objectSourceUrl, options),
      setObjectSource: (objectSourceUrl, source, lockHandle, transport) =>
        this.adtClient.setObjectSource(objectSourceUrl, source, lockHandle, transport),
      lock: (objectUrl, accessMode) => this.adtClient.lock(objectUrl, accessMode),
      unLock: (objectUrl, lockHandle) => this.adtClient.unLock(objectUrl, lockHandle),
      activate: (object, preauditRequested) => this.adtClient.activate(object, preauditRequested),
      activateBatch: (objects, preauditRequested) => this.adtClient.activate(objects, preauditRequested),
      readControlledPackage: packageName => this.adtClient.readControlledPackage(packageName),
      transportInfo: (objectUrl, devClass, operation) => this.adtClient.transportInfo(objectUrl, devClass, operation),
      transportDetails: transportNumber => this.adtClient.transportDetails(transportNumber),
      runQuery: (sql, limit, decode) => this.adtClient.runQuery(sql, limit, decode),
      createImportShell: input => createImportObjectShell(this.adtClient.httpClient, input)
    };
    const repositoryImportWorkflow = new RepositoryObjectImportWorkflow({
      client: repositoryImportClient,
      readClient,
      parallelReads: this.sessionResilience.statelessReads,
      resolveBasisRelease: knownBasisRelease,
      policy: this.safetyPolicy,
      audit: auditLogger
    }, this.safetyPolicy.planTtlMs);
    return new RepositoryObjectImportHandlers(repositoryImportWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      planSummary: planId => {
        const plan = repositoryImportWorkflow.status(planId);
        return {
          packageName: plan.packageName,
          objectCount: plan.objects.length,
          createCount: plan.objects.filter(item => item.action === 'create').length,
          updateCount: plan.objects.filter(item => item.action === 'update').length,
          skipCount: plan.skips.length,
          systemHost: plan.systemHost,
          client: plan.client
        };
      }
    });
  }

  private createRepositoryHandlers(
    creationWorkflow: AbapObjectCreationWorkflow, auditLogger: AuditLogger, environment: NodeJS.ProcessEnv
  ) {
    const repositoryCreationRegistry = this.repositoryCreationRegistry();
    const repositoryCreationContext = {
      systemHost: this.safetyPolicy.systemHost,
      client: this.safetyPolicy.client,
      sapUser: this.safetyPolicy.sapUser,
      systemRole: this.safetyPolicy.systemRole,
      toolProfile: this.safetyPolicy.toolProfile,
      allowedNamespaces: [...this.safetyPolicy.allowedNamespaces],
      realDevValidationEnabled: this.safetyPolicy.realDevValidationEnabled,
      realDevValidationObjects: [...this.safetyPolicy.realDevValidationObjects],
      realDevValidationPrefix: this.safetyPolicy.realDevValidationPrefix,
      realDevValidationPackage: this.safetyPolicy.realDevValidationPackage,
      realDevValidationTransport: this.safetyPolicy.realDevValidationTransport
    };
    const repositoryCreationPlanStore = new RepositoryObjectCreationPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const repositoryCreationWorkflow = new RepositoryObjectCreationWorkflow(
      repositoryCreationRegistry,
      repositoryCreationContext,
      repositoryCreationPlanStore,
      [
        new AbapSourceCreationAdapter('PROGRAM', creationWorkflow),
        new FunctionGroupCreationAdapter(creationWorkflow),
        new AbapSourceCreationAdapter('FUNCTION_MODULE', creationWorkflow),
        new FunctionGroupIncludeCreationAdapter(creationWorkflow),
        new PackageCreationAdapter(this.adtClient, this.safetyPolicy),
        new DatabaseTableCreationAdapter(this.adtClient, this.safetyPolicy),
        new StructureCreationAdapter(this.adtClient, this.safetyPolicy),
        new TypeGroupCreationAdapter(this.adtClient, this.safetyPolicy),
        new TableTypeCreationAdapter(this.adtClient, this.safetyPolicy),
        new LockObjectCreationAdapter(this.adtClient, this.safetyPolicy),
        new LogicalExternalSchemaCreationAdapter(this.adtClient, this.safetyPolicy),
        new NumberRangeObjectCreationAdapter(this.adtClient, this.safetyPolicy),
        new SapObjectTypeCreationAdapter(this.adtClient, this.safetyPolicy),
        new SapObjectNodeTypeCreationAdapter(this.adtClient, this.safetyPolicy),
        new ChangeDocumentObjectCreationAdapter(this.adtClient, this.safetyPolicy),
        new DomainCreationAdapter(this.adtClient, this.safetyPolicy, this.observeCompatibility),
        new DataElementCreationAdapter(this.adtClient, this.safetyPolicy, this.observeCompatibility,
          () => this.effectiveBasisRelease()),
        new MessageClassCreationAdapter(this.adtClient, this.safetyPolicy, this.observeCompatibility),
        new SourceObjectCreationAdapter('ABAP_CLASS', this.adtClient, this.safetyPolicy, {
          observe: this.observeCompatibility
        }),
        new SourceObjectCreationAdapter('ABAP_INTERFACE', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('PROGRAM_INCLUDE', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_DATA_DEFINITION', this.adtClient, this.safetyPolicy, {
          observe: this.observeCompatibility,
          currentBasisRelease: () => this.effectiveBasisRelease()
        }),
        new SourceObjectCreationAdapter('CDS_ACCESS_CONTROL', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_METADATA_EXTENSION', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_ANNOTATION_DEFINITION', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('SERVICE_DEFINITION', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('BEHAVIOR_DEFINITION', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_TYPE', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_ASPECT', this.adtClient, this.safetyPolicy),
        new SourceObjectCreationAdapter('CDS_ENTITY_BUFFER', this.adtClient, this.safetyPolicy),
        new ServiceBindingCreationAdapter(this.adtClient, this.safetyPolicy)
      ],
      // M2-A：低 BASIS 版本收窄 RAP 时代 kind（BDEF/SRVD 等，ED1/1610 真机
      // BDEF=0/SRVD=0 实证）；指纹不可得 = 不收窄，行为零变化。
      () => this.resolveBasisRelease()
    );
    const repositoryConfirmationSessionId = randomUUID();
    const repositoryConfirmationChallenges = new RepositoryCreationConfirmationChallengeStore();
    const repositoryConfirmationProvider = createRepositoryCreationConfirmationProvider({
      environment,
      platform: process.platform,
      // 部署级自动确认开关：auto 模式下工厂返回直接放行的 AutoConfig provider
      confirmationAutoApprove: this.safetyPolicy.confirmationAutoApprove,
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs)
    });
    const repositoryCleanupWorkflow = new RepositoryObjectCleanupWorkflow(
      this.adtClient,
      repositoryCreationRegistry,
      repositoryCreationContext,
      new RepositoryObjectCleanupPlanStore(
        this.safetyPolicy.planTtlMs,
        () => Date.now(),
        undefined,
        this.guardrails.changePlanMaxEntries
      ),
      repositoryCreationPlanStore,
      () => this.resolveBasisRelease()
    );
    const creation = new RepositoryObjectCreationHandlers(
      repositoryCreationRegistry,
      repositoryCreationContext,
      repositoryCreationWorkflow,
      {
        provider: repositoryConfirmationProvider,
        challengeStore: repositoryConfirmationChallenges,
        sessionId: repositoryConfirmationSessionId,
        applyConfirmed: creationPlanId => this.executionGate.run(() => repositoryCreationWorkflow.apply(creationPlanId)),
        audit: event => auditLogger.append({
          correlationId: `repository-confirmation:${event.plan.creationPlanId}`,
          creationPlanId: event.plan.creationPlanId,
          eventType: `REPOSITORY_CREATION_CONFIRMATION_${event.challengeStatus}`,
          systemHost: event.plan.systemHost,
          client: event.plan.client,
          systemRole: event.plan.systemRole,
          objectType: event.plan.target.objectKind,
          objectName: event.plan.target.objectName,
          parentObject: event.plan.target.parentName,
          packageName: event.plan.target.packageName || event.plan.target.parentName,
          transportRequest: event.plan.transportRequest,
          targetHash: event.plan.payloadHash,
          confirmationMode: event.providerMode,
          resultSummary: event.action,
          success: event.challengeStatus !== 'CANCELLED'
        })
      },
      repositoryCleanupWorkflow,
      {
        provider: repositoryConfirmationProvider,
        sessionId: `${repositoryConfirmationSessionId}:cleanup`,
        applyConfirmed: cleanupPlanId => this.executionGate.run(() => repositoryCleanupWorkflow.apply(cleanupPlanId)),
        audit: event => auditLogger.append({
          correlationId: `repository-cleanup-confirmation:${event.plan.cleanupPlanId}`,
          creationPlanId: event.plan.cleanupPlanId,
          eventType: `REPOSITORY_CLEANUP_CONFIRMATION_${event.challengeStatus}`,
          systemHost: event.plan.systemHost,
          client: event.plan.client,
          systemRole: event.plan.systemRole,
          objectType: event.plan.target.objectKind,
          objectName: event.plan.target.objectName,
          packageName: event.plan.target.packageName,
          transportRequest: event.plan.transportRequest,
          targetHash: event.plan.payloadHash,
          confirmationMode: event.providerMode,
          resultSummary: event.action,
          success: event.challengeStatus !== 'CANCELLED'
        })
      },
      // M2-A：list/describe 的 registry 清单按 release 收窄（RAP 时代 kind 隐藏）。
      () => this.resolveBasisRelease()
    );
    // 受控对象克隆（crud.clone-object 一站式工作流）：preview 只做源码快照与
    // 声明改名（只读 GET + 本地字符串操作），apply 委托既有受控创建链
    //（壳创建/锁/写/语法检查/激活/源码 hash 比对/失败补偿，单确认单执行）。
    // 创建链在确认层内部自持 executionGate，本层不重复过 gate。
    const cloneWorkflow = lazy(() => new CloneObjectWorkflow({
      http: this.adtClient.httpClient as never,
      creation: repositoryCreationWorkflow as never,
      policy: this.safetyPolicy,
      audit: auditLogger
    } as never));
    const clone = () => new CloneObjectHandlers(cloneWorkflow(), {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs)
    });
    // 受控对象重命名（refactor.rename 一站式）：preview 只读快照+改名冻结，
    // apply 单确认两步——①复用克隆工作流落地新对象（受控创建链保证）；
    // ②复用受控清理链删除旧对象；删除失败按 PARTIAL_RENAME 终结（双对象
    // 保留待人工处置，不自动重试不回滚）。确认型工具，外层 gate 豁免。
    const rename = () => new RenameControlledHandlers(new RenameControlledWorkflow({
      http: this.adtClient.httpClient as never,
      clone: cloneWorkflow() as never,
      cleanup: repositoryCleanupWorkflow as never,
      policy: this.safetyPolicy,
      audit: auditLogger
    } as never), {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs)
    });
    return { creation, clone, rename };
  }

  private createSafeAbapHandlers(
    creationWorkflow: AbapObjectCreationWorkflow, changePlans: ChangePlanStore, auditLogger: AuditLogger,
    objectResolver: AbapObjectResolver, readClient: ADTClient, readObjectResolver: AbapObjectResolver,
    knownBasisRelease: () => Promise<number | undefined>
  ): SafeAbapHandlers {
    const changeWorkflow = new AbapChangeWorkflow(
      this.adtClient, objectResolver, this.safetyPolicy, changePlans, auditLogger, readClient, readObjectResolver, knownBasisRelease
    );
    return new SafeAbapHandlers(changeWorkflow, {
      allowTextConfirmation: this.safetyPolicy.allowTextConfirmation,
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      autoApprove: () => this.safetyPolicy.codeChangeConfirmationMode === 'auto',
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: input => this.executionGate.run(() => changeWorkflow.apply(input))
    }, creationWorkflow, {
      allowTextConfirmation: this.safetyPolicy.allowTextConfirmation,
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: input => this.executionGate.run(() => creationWorkflow.apply(input))
    });
  }

  private createSafeDebugHandlers(
    sapUrl: string, sapUser: string, sapPassword: string, sapClient: string, sapLanguage: string, auditLogger: AuditLogger
  ): SafeDebugHandlers {
    const listenerClient = this.compactCatalog ? new ADTClient(sapUrl, sapUser, sapPassword, sapClient, sapLanguage, {
      ...adtClientOptions(this.guardrails), keepAlive: false, restrictToConfiguredTarget: systemWorker
    }) : undefined;
    if (listenerClient) this.closeResources.push(() => listenerClient.close());
    const listenerGate = new ToolExecutionGate(1, 0);
    const debugWorkflow = new DebugControlWorkflow(
      this.adtClient,
      this.safetyPolicy,
      new DebugOperationPlanStore(
        this.safetyPolicy.planTtlMs,
        () => Date.now(),
        undefined,
        this.guardrails.changePlanMaxEntries
      ),
      new DebugSessionAuthorizationStore(
        this.safetyPolicy.debugAuthTtlMs,
        () => Date.now(),
        undefined,
        this.guardrails.changePlanMaxEntries
      ),
      auditLogger,
      listenerClient
    );
    return new SafeDebugHandlers(debugWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: input => {
        const gate = listenerClient && debugWorkflow.status(input.debugOperationPlanId).operation.kind === 'CREATE_LISTENER'
          ? listenerGate : this.executionGate;
        return gate.run(() => debugWorkflow.applyOperation(input));
      },
      authorizeConfirmed: (targetUser, debuggeeId) => this.executionGate.run(
        () => debugWorkflow.authorizeConfirmed(targetUser, debuggeeId)
      )
    });
  }

  private createSafeAdvancedHandlers(objectResolver: AbapObjectResolver, auditLogger: AuditLogger): SafeAdvancedHandlers {
    const advancedPlans = new AdvancedOperationPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const ddicWorkflow = new DdicPropertyChangeWorkflow(this.adtClient, this.safetyPolicy, advancedPlans, auditLogger);
    const packageWorkflow = new PackageChangeWorkflow(this.adtClient, objectResolver, this.safetyPolicy, advancedPlans, auditLogger);
    const rapWorkflow = new RapOperationWorkflow(this.adtClient, this.safetyPolicy, advancedPlans, auditLogger);
    return new SafeAdvancedHandlers({
      status: operationPlanId => advancedPlans.view(operationPlanId, {
        systemHost: this.safetyPolicy.systemHost,
        client: this.safetyPolicy.client,
        systemRole: this.safetyPolicy.systemRole,
        toolProfile: this.safetyPolicy.toolProfile
      }),
      previewDdicPropertyChange: args => ddicWorkflow.preview(args),
      previewPackageChange: args => packageWorkflow.preview(args),
      previewRapOperation: args => rapWorkflow.preview(args)
    }, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: (operationPlanId, confirmationMode) => this.executionGate.run(async () => {
        const plan = advancedPlans.get(operationPlanId);
        if (plan.operationKind === 'CHANGE_PACKAGE') return packageWorkflow.apply(operationPlanId, confirmationMode);
        if (plan.operationKind === 'RAP_GENERATE' || plan.operationKind === 'RAP_PUBLISH_SERVICE') return rapWorkflow.apply(operationPlanId, confirmationMode);
        return ddicWorkflow.apply(operationPlanId, confirmationMode);
      })
    });

  }

  private createSafeQualityHandlers(
    objectResolver: AbapObjectResolver, readClient: ADTClient, readObjectResolver: AbapObjectResolver, auditLogger: AuditLogger
  ): SafeQualityHandlers {
    const qualityPlans = new QualityCheckPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const qualityWorkflow = new QualityCheckWorkflow(
      this.adtClient,
      objectResolver,
      this.safetyPolicy,
      qualityPlans,
      auditLogger,
      readClient,
      readObjectResolver,
      true
    );
    return new SafeQualityHandlers(qualityWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      runConfirmed: (qualityPlanId, confirmationMode) => this.executionGate.run(() => qualityWorkflow.run(qualityPlanId, confirmationMode))
    });

  }

  private createSafeActivationHandlers(auditLogger: AuditLogger, knownBasisRelease: () => Promise<number | undefined>): SafeActivationHandlers {
    // 受控对象激活工作流（关闭矩阵缺口 devtools.activate）：
    // preview 只读收集未激活对象并冻结 plan；apply 经原生确认后在执行门内单次激活。
    const activationPlans = new ObjectActivationPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const activationWorkflow = new ObjectActivationWorkflow(
      this.adtClient,
      this.safetyPolicy,
      activationPlans,
      auditLogger,
      knownBasisRelease
    );
    return new SafeActivationHandlers(activationWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: (activationPlanId, confirmationMode) => this.executionGate.run(() => activationWorkflow.apply(activationPlanId, confirmationMode))
    });

  }

  private createSafeTransportHandlers(
    readClient: ADTClient, auditLogger: AuditLogger, knownBasisRelease: () => Promise<number | undefined>
  ): SafeTransportCreationHandlers {
    // 受控传输请求创建工作流（cts.create-request 专属动作，仅创建）：
    // preview 只读 CTS 预检并冻结 plan；apply 经原生确认后在执行门内单次创建
    // 并读回验证；释放/删除/改属主不在本链路面。
    const transportCreationPlans = new TransportCreationPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const transportCreationWorkflow = new TransportCreationWorkflow(
      this.adtClient,
      this.safetyPolicy,
      transportCreationPlans,
      auditLogger,
      knownBasisRelease
    );
    // 受控传输请求清理工作流（空请求边界：未释放+零对象+本人属主才可删）：
    // preview 只读核验三条红线并冻结 plan；apply 经原生确认后在执行门内单次
    // 删除 + 缺席验证；非空/已释放/他人请求仍不可删。
    const transportCleanupPlans = new TransportCleanupPlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const transportCleanupWorkflow = new TransportCleanupWorkflow(
      this.adtClient,
      this.safetyPolicy,
      transportCleanupPlans,
      auditLogger
    );
    // 受控传输请求释放工作流（受控释放边界：状态 D+本人属主，仅标准释放）：
    // preview 只读核验两条红线并冻结 plan；apply 经原生确认后在执行门内单次
    // 释放 + 轮询读回验证 status=R；无锁/ATC 绕行，他人/已释放请求不可释放。
    const transportReleasePlans = new TransportReleasePlanStore(
      this.safetyPolicy.planTtlMs,
      () => Date.now(),
      undefined,
      this.guardrails.changePlanMaxEntries
    );
    const transportReleaseWorkflow = new TransportReleaseWorkflow(
      this.adtClient,
      this.safetyPolicy,
      transportReleasePlans,
      auditLogger,
      undefined,
      this.sessionResilience.statelessReads ? {
        release: number => this.executionGate.run(() => this.adtClient.transportRelease(number)),
        readback: number => this.readExecutionGate.run(() => readClient.transportDetails(number))
      } : undefined
    );
    return new SafeTransportCreationHandlers(transportCreationWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: (planId, confirmationMode) => this.executionGate.run(() => transportCreationWorkflow.apply(planId, confirmationMode))
    }, transportCleanupWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: (planId, confirmationMode) => this.executionGate.run(() => transportCleanupWorkflow.apply(planId, confirmationMode))
    }, transportReleaseWorkflow, {
      supportsFormElicitation: () => Boolean(this.currentClientCapabilities()?.elicitation?.form),
      // 部署级自动确认开关：SAP_MCP_CONFIRMATION_MODE=auto（仅 DEV）时各确认链跳过人工表单
      autoApprove: () => this.safetyPolicy.confirmationAutoApprove,
      elicitInput: (params, timeoutMs) => this.elicitViaActiveRequest(params, timeoutMs),
      applyConfirmed: (planId, confirmationMode) => this.sessionResilience.statelessReads
        ? transportReleaseWorkflow.apply(planId, confirmationMode)
        : this.executionGate.run(() => transportReleaseWorkflow.apply(planId, confirmationMode))
    });

  }

  private serializeResult(toolName: string, result: unknown) {
    try {
      // Handlers already return a well-formed MCP tool result
      // ({ content: [...] }). Re-wrapping it would double-serialize the payload
      // (every quote in the data gets escaped again), needlessly inflating large
      // responses such as object source (issue #4). Pass those through as-is and
      // only wrap raw values (e.g. the healthcheck object).
      if (typeof result === 'object' && result !== null && 'content' in result && Array.isArray(result.content)) {
        const outputSchema = this.visibleToolCatalog.find(tool => tool.name === toolName)?.outputSchema;
        const payload = readInternalResult(result);
        if (outputSchema && !('structuredContent' in result) && payload !== undefined) {
          return { ...result, structuredContent: payload };
        }
        if (!isEmitStructuredContentEnabled() && !outputSchema && 'structuredContent' in result) {
          const { structuredContent, ...wire } = result;
          return attachInternalResult(wire, payload ?? structuredContent);
        }
        return result;
      }
      return {
        content: [{
          type: 'text',
          // 统一走共享序列化出口:bigint 兜底与 SAP_MCP_JSON_PRETTY 缩进开关
          text: serializeJsonText(result)
        }]
      };
    } catch (error) {
      return this.handleError(new McpError(
        ErrorCode.InternalError,
        'Failed to serialize result'
      ));
    }
  }

  private handleError(error: unknown) {
    // MRTR 确认请求必须穿透守卫链（不能降级为 isError 文本），
    // 由 tools/call handler 捕获并转为 input_required 结果
    if (error instanceof ConfirmationRequiredError) throw error;
    if (!(error instanceof Error)) {
      error = new Error(String(error));
    }
    if (error instanceof SafeAbapError) {
      return {
        content: [{
          type: 'text',
          text: serializeJsonText(error.toResponse())
        }],
        isError: true
      };
    }
    if (error instanceof McpError) {
      return {
        content: [{
          type: 'text',
          text: serializeJsonText({
            error: error.message,
            code: error.code,
            ...(error instanceof LogoutError ? { data: error.data } : {})
          })
        }],
        isError: true
      };
    }
    // 未分类异常兜底:栈走 stderr(不进 MCP 响应、不含凭据),否则 500 无法定位
    console.error('[abap-ai-workbench] unhandled tool error:', error instanceof Error ? (error.stack || error.message) : error);
    return {
      content: [{
        type: 'text',
        text: serializeJsonText({
          error: 'Internal server error',
          code: ErrorCode.InternalError
        })
      }],
      isError: true
    };
  }

  /**
   * 确认能力感知：modern（2026-07-28）连接的客户端能力在每请求 envelope 中
   * （实例 getClientCapabilities 不填充）；legacy 连接由 initialize 握手填充。
   * 合并读取保证两个 era 的 supportsFormElicitation 判定一致。
   */
  private currentClientCapabilities(): { elicitation?: { form?: unknown } } | undefined {
    return this.callContext.getStore()?.clientCapabilities ?? this.getClientCapabilities() ?? undefined;
  }

  /**
   * MRTR 确认桥：把构造期注入的 elicitInput port 转发到当前
   * tools/call 调用的 MRTR 引擎（无响应轮抛确认请求、重试轮恢复结果）。
   */
  private elicitViaActiveRequest(
    params: Parameters<ReturnType<typeof createMrtrElicitPort>>[0],
    timeoutMs: number
  ) {
    const elicit = this.callContext.getStore()?.elicit;
    if (!elicit) {
      throw new McpError(ErrorCode.InternalError, 'No active request context for confirmation.');
    }
    return elicit(params, timeoutMs);
  }

  private setupToolHandlers() {
    // v2 低层 API：setRequestHandler 按方法字符串注册（不再传 zod schema）。
    // tools/list 返回静态目录；tools/call 进入统一的守卫执行链。
    this.setRequestHandler('tools/list', async () => {
      // ToolDefinition 是本项目自管的 JSON Schema 子集；wire 合法性由
      // v2 era 校验层在运行时把关（0.8.x 起该目录即按 JSON Schema 输出）。
      // M1 releaseGate 出口裁剪：低 BASIS 版本（如 S/4 1610）隐藏登记了
      // minBasisRelease 的工具（当前=RAP 面）；指纹不可得/高版本 = 目录零变化。
      const tools = this.getConfiguredToolCatalog();
      return { tools } as unknown as import("@modelcontextprotocol/server").ListToolsResult;
    });

    this.setRequestHandler('tools/call', (request, ctx) => this.executeToolRequest({
      name: request.params.name,
      arguments: (request.params.arguments || {}) as Record<string, unknown>,
      inputResponses: ctx.mcpReq.inputResponses,
      requestState: ctx.mcpReq.requestState(),
      clientCapabilities: (ctx.mcpReq.envelope as Record<string, unknown> | undefined)
        ?.['io.modelcontextprotocol/clientCapabilities'] as WorkerCall['clientCapabilities']
    }, ctx.mcpReq.signal));
  }

  getConfiguredToolCatalog(release?: number): ToolDefinition[] {
    const known = resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE)
      ?? (arguments.length > 0 ? release : this.cachedBasisRelease()?.value);
    if (arguments.length === 0 && !this.compactCatalog && process.env.SAP_MCP_WORKER_CATALOGUE !== '1') {
      void this.resolveBasisRelease();
    }
    return filterCatalogForBasisRelease(this.visibleToolCatalog, known);
  }

  private dispatchDelegatedTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    this.safetyPolicy.assertToolOperationAllowed(toolName);
    const limited = applyToolArgumentLimits(toolName, args, this.guardrails);
    const dispatch = () => {
      signal?.throwIfAborted();
      return this.dispatchTool(toolName, limited, signal, this.toolCatalog);
    };
    return this.runSupervisedTool(toolName, dispatch);
  }

  private async runSupervisedTool<T>(name: string, dispatch: () => Promise<T>): Promise<T> {
    const gate = this.gateSelector(name);
    const enter = async () => {
      // Pending evidence may arrive while this preview waits in the read queue.
      // Release the read slot before acquiring the write slot to avoid cross-gate waits.
      if (gate !== this.executionGate && isWriteSessionRecoveryBoundary(name) &&
          this.sessionSupervisor?.writeRecoveryPending) return { reroute: true as const };
      return { reroute: false as const, result: await this.superviseTool(name, dispatch, gate) };
    };
    const outcome = await (gate ? gate.run(enter) : enter());
    if (outcome.reroute) {
      return this.executionGate.run(() => this.superviseTool(name, dispatch, this.executionGate));
    }
    return outcome.result;
  }

  private async isDelegatedToolAvailable(name: string): Promise<boolean> {
    return isToolAllowedForSystemRole(name, this.safetyPolicy.systemRole) &&
      (!Object.hasOwn(TOOL_MIN_BASIS_RELEASE, name) || isToolAvailableForBasisRelease(name, await this.resolveBasisRelease()));
  }

  private superviseTool<T>(name: string, dispatch: () => Promise<T>, heldGate?: ToolExecutionGate): Promise<T> {
    if (name === 'login' || name === 'logout') {
      const operation = async () => {
        const readHttp = this.readSessionSupervisor ? this.adtClient.statelessClone.httpClient : undefined;
        if (name === 'logout' && readHttp) {
          const readLogout = readHttp.pauseAuthentication();
          const [primary, secondary] = await Promise.allSettled([dispatch(), readLogout]);
          sourceCache.clear();
          if (primary.status === 'rejected') throw primary.reason;
          if (secondary.status === 'rejected') throw new LogoutError(secondary.reason);
          return primary.value;
        }
        const result = await dispatch();
        if (name === 'login') readHttp?.resumeAuthentication();
        return result;
      };
      const execute = () => this.sessionSupervisor?.execute(name, operation) ?? operation();
      return this.readSessionSupervisor?.execute(name, execute) ?? execute();
    }
    const readDomain = this.readSessionSupervisor && (heldGate === this.readExecutionGate ||
      name === 'previewAbapChange' || name === 'previewRepositoryObjectImport');
    const supervisor = readDomain ? this.readSessionSupervisor : this.sessionSupervisor;
    const execute = () => supervisor?.execute(name, dispatch) ?? dispatch();
    const operation = isWriteSessionRecoveryBoundary(name) && heldGate === this.executionGate
      ? async () => {
          await this.sessionSupervisor?.recoverWriteSessionIfNeeded(true);
          return execute();
        }
      : execute;
    return sourceCacheScope.run(this.cacheIdentity, () =>
      cacheableReadRequest.run(Boolean(readDomain && toolOperationClass(name) === 'read-only' && !name.startsWith('preview')),
        operation));
  }

  executeToolRequest(call: WorkerCall, signal?: AbortSignal) {
    const { name, arguments: callArguments, inputResponses, requestState, clientCapabilities } = call;
    return this.callContext.run({
      elicit: createMrtrElicitPort(name, callArguments, inputResponses, requestState),
      clientCapabilities
    }, async () => {
      try {
        const shared = Boolean(this.readSessionSupervisor && this.gateSelector(name) === this.readExecutionGate &&
          !name.startsWith('preview'));
        const execute = () => executeGuardedToolCall(
          name,
          callArguments,
          this.guardrails,
          () => undefined,
          dispatchArgs => {
            const dispatch = () => {
              if (!shared) signal?.throwIfAborted();
              return this.dispatchTool(name, dispatchArgs, shared ? undefined : signal);
            };
            return this.runSupervisedTool(name, dispatch);
          },
          result => this.serializeResult(name, result) as import("@modelcontextprotocol/server").CallToolResult,
          error => this.handleError(error) as import("@modelcontextprotocol/server").CallToolResult
        );
        if (!shared) return await execute();
        if (signal?.aborted) return this.handleError(signal.reason ?? new Error('Request cancelled')) as import('@modelcontextprotocol/server').CallToolResult;
        const result = await this.readCalls.run(stableRequestKey([name, callArguments, sourceCache.generation]), execute);
        return signal?.aborted
          ? this.handleError(signal.reason ?? new Error('Request cancelled')) as import('@modelcontextprotocol/server').CallToolResult
          : result;
      } catch (error) {
        // 确认请求穿透守卫链（handleError 原样 rethrow），转 MRTR input_required 结果
        if (error instanceof ConfirmationRequiredError) {
          return inputRequired({ inputRequests: error.inputRequests, requestState: error.requestState });
        }
        throw error;
      }
    });
  }

  private registerAnalyticReadHandlers(): void {
    const analyticHandlers = [
      this.sourceGrepHandlers,
      this.crossReferenceHandlers,
      this.applicationLogHandlers,
      this.dumpAnalysisHandlers,
      this.contextAnalysisHandlers,
      this.ui5Handlers,
      this.spoolJobHandlers,
      this.amdpDiscoveryHandlers,
      this.messageClassReadHandlers,
      this.revisionSourceHandlers,
      this.i18nReadHandlers,
      this.boundaryCheckHandlers,
      this.transactionReadHandlers,
      this.installDiagnosticsHandlers,
      this.knowledgeQueriesHandlers,
      this.transportHistoryHandlers,
      this.transportScopeHandlers,
      this.loadGraphHandlers,
      this.whereUsedConfigHandlers,
      this.usageExamplesHandlers,
      this.dependencyGraphHandlers,
    ];
    for (const handler of analyticHandlers) {
      for (const tool of handler.getTools()) this.analyticReadHandlers.set(tool.name, handler);
    }
  }

  private async dispatchTool(
    toolName: string,
    limitedArguments: Record<string, unknown>,
    signal?: AbortSignal,
    catalog = this.visibleToolCatalog
  ): Promise<unknown> {
        let result: unknown;
        // Operation policy and runtime catalog membership both protect direct calls.
        this.safetyPolicy.assertToolOperationAllowed(toolName);
        if (!catalog.some(tool => tool.name === toolName)) {
          throw new McpError(ErrorCode.MethodNotFound, `Tool '${toolName}' is unavailable in the ${this.safetyPolicy.toolProfile} tool profile.`);
        }
        if (toolName === 'sapAdvanced') {
          return handleAdvancedRead(limitedArguments, this.toolCatalog,
            name => this.isDelegatedToolAvailable(name),
            (name, args) => this.dispatchDelegatedTool(name, args, signal));
        }
        if (toolName === 'sapDebug') {
          return handleAdvancedRead(limitedArguments, this.toolCatalog,
            name => this.isDelegatedToolAvailable(name),
            (name, args) => this.dispatchDelegatedTool(name, args, signal), 'debug');
        }
        if (toolName === 'sap' && limitedArguments.action === 'develop') {
          if (!this.compactCatalog || this.safetyPolicy.systemRole !== 'DEV') {
            throw new McpError(ErrorCode.InvalidRequest, 'This action requires focused on a DEV target.');
          }
          const params = limitedArguments.params;
          if (!params || typeof params !== 'object' || Array.isArray(params)) {
            throw new McpError(ErrorCode.InvalidParams, 'Use params with action search, describe, or call.');
          }
          return handleAdvancedRead(params as Record<string, unknown>, this.toolCatalog,
            name => this.isDelegatedToolAvailable(name),
            (name, args) => this.dispatchDelegatedTool(name, args, signal), 'development');
        }
        // M1 releaseGate dispatch 拒绝：与 tools/list 隐藏双保留——客户端缓存
        // 旧目录直呼被裁剪工具时在入口显式拒绝，并说明版本原因。
        if (Object.prototype.hasOwnProperty.call(TOOL_MIN_BASIS_RELEASE, toolName)) {
          const dispatchBasisRelease = await this.resolveBasisRelease();
          if (dispatchBasisRelease !== undefined && !isToolAvailableForBasisRelease(toolName, dispatchBasisRelease)) {
            throw new McpError(
              ErrorCode.MethodNotFound,
              `Tool '${toolName}' requires SAP_BASIS >= ${TOOL_MIN_BASIS_RELEASE[toolName] ?? 700} but the target system reports BASIS ${dispatchBasisRelease}.`
            );
          }
        }
        if (toolName === 'sapDoctor') void this.resolveBasisRelease();
        if (this.focusedTaskHandlers.supports(toolName)) {
          return this.focusedTaskHandlers.handle(toolName, limitedArguments);
        }
        if ((this.safetyPolicy.toolProfile === 'legacy-full'
          || this.safetyPolicy.toolProfile === 'development'
          || this.safetyPolicy.toolProfile === 'development-workbench'
          || this.safetyPolicy.toolProfile === 'diagnostic-readonly'
          || this.safetyPolicy.toolProfile === 'operations-readonly')
          && this.sm21Handlers?.supports(toolName)) {
          return this.sm21Handlers.handle(toolName, limitedArguments);
        }
        if (this.safetyPolicy.toolProfile !== 'safe' && this.highLevelReadHandlers.supports(toolName)) {
          return this.highLevelReadHandlers.handle(toolName, limitedArguments);
        }
        // CDS 依赖分析三工具：全只读，与 highLevelRead 相同按"非 safe 即可派发"——
        // diagnostic-readonly 也允许（三工具为 read-only 类，符合诊断入口定位）；
        // safe profile 下 catalog 无三工具，前置成员检查已拒绝。
        if (this.safetyPolicy.toolProfile !== 'safe' && this.cdsAnalysisHandlers.supports(toolName)) {
          return this.cdsAnalysisHandlers.handle(toolName, limitedArguments);
        }
        if (SAFE_QUALITY_TOOL_NAMES.has(toolName)) {
          return this.safeQualityHandlers.handle(toolName, limitedArguments);
        }
        // 受控激活链：profile/role 门控已由 assertToolOperationAllowed 前置把关，
        // catalog 成员检查保证非 development/development-workbench profile 不可见。
        if (SAFE_ACTIVATION_TOOL_NAMES.has(toolName)) {
          return this.safeActivationHandlers.handle(toolName, limitedArguments);
        }
        // 受控传输创建与清理链（仅创建 + 仅删空请求）：门控语义同上；释放/
        // 改属主等动作无对应工具，不会进入本分发路径。
        if (SAFE_TRANSPORT_CREATION_TOOL_NAMES.has(toolName)) {
          return this.safeTransportCreationHandlers.handle(toolName, limitedArguments);
        }
        const analyticReadHandler = RFC_PROBE_TOOL_NAMES.has(toolName)
          ? this.rfcProbeHandlers : this.analyticReadHandlers.get(toolName);
        if (analyticReadHandler) return analyticReadHandler.handle(toolName, limitedArguments);
        if (this.unitCoverageHandlers.supports(toolName)) {
          return this.unitCoverageHandlers.handle(toolName, limitedArguments);
        }
        // git 域桥接只读二工具（git.abapgit）：经 ZADT_VSP WebSocket，独立于
        // ADT 会话；DEV + workbench 门控见 policy。
        if (GIT_BRIDGE_TOOL_NAMES.has(toolName)) {
          return this.gitBridgeHandlers.handle(toolName, limitedArguments);
        }
        // 受控 ABAP 执行（devtools.execute-abap）：执行类工具，catalog 成员
        // 已限定 workbench/legacy-full 面，QAS/PRD 由入口策略拒绝，写槽串行。
        if (this.executeAbapHandlers.supports(toolName)) {
          return this.executeAbapHandlers.handle(toolName, limitedArguments);
        }
        // 报表执行面（variants 只读 / runReport+submitReportJob 执行类）：
        // 必须位于 legacy 兜底门（f1LegacyWriteAllowlist）之前，否则 workbench
        // 面的非只读 legacy 拒绝会先命中。
        if (REPORT_TOOL_NAMES.has(toolName)) {
          return this.reportHandlers.handle(toolName, limitedArguments);
        }
        // analyzeLint：纯客户端静态分析（本地 abaplint 引擎），只读，无 SAP 交互
        if (this.analyzeLintHandlers.supports(toolName)) {
          return this.analyzeLintHandlers.handle(toolName, limitedArguments);
        }
        // Health 聚合查询（执行级——tests 信号运行用户测试代码）：catalog 成员
        // 已限定 workbench/legacy-full 面。
        if (HEALTH_TOOL_NAMES.has(toolName)) {
          return this.healthHandlers.handle(toolName, limitedArguments);
        }
        if (REPOSITORY_CREATION_TOOL_NAMES.has(toolName) && this.repositoryObjectCreationHandlers.supports(toolName)) {
          return this.repositoryObjectCreationHandlers.handle(toolName, limitedArguments, signal);
        }
        if (this.safetyPolicy.toolProfile === 'diagnostic-readonly'
          && toolName !== 'inspectAbapObject'
          && !isReadOnlyLegacyTool(toolName)) {
          throw new McpError(ErrorCode.MethodNotFound, `Tool '${toolName}' is unavailable in the diagnostic-readonly tool profile.`);
        }
        if (SAFE_TOOL_NAMES.has(toolName)) {
          if (LEGACY_CREATION_TOOL_NAMES.has(toolName)) this.repositoryCreationRegistry();
          result = await this.safeAbapHandlers.handle(
            toolName,
            limitedArguments
          );
          return result;
        }
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && SAFE_ADVANCED_TOOL_NAMES.has(toolName)) {
          return this.safeAdvancedHandlers.handle(toolName, limitedArguments);
        }
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && this.descriptionChangeHandlers.supports(toolName)) {
          return this.descriptionChangeHandlers.handle(toolName, limitedArguments);
        }
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && this.messageTextHandlers.supports(toolName)) {
          return this.messageTextHandlers.handle(toolName, limitedArguments);
        }
        // 受控程序文本池写入（F1 完整方案）：同型分派（DEV + workbench/development）。
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && this.textPoolHandlers.supports(toolName)) {
          return this.textPoolHandlers.handle(toolName, limitedArguments);
        }
        // 受控 UI5 filestore 写入（F5：ui5.write）：同型分派（DEV + workbench/development）。
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && UI5_WRITE_TOOL_NAMES.has(toolName)) {
          return this.ui5WriteHandlers.handle(toolName, limitedArguments);
        }
        // 受控对象导入链（deploy-zip/fileio.import-export）：同型分派
        // （DEV + workbench/development）。
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && IMPORT_TOOL_NAMES.has(toolName)) {
          return this.repositoryObjectImportHandlers.handle(toolName, limitedArguments);
        }
        // 受控对象克隆链：profile/role 门控已由 assertToolOperationAllowed 前置把关，
        // catalog 成员检查保证非 development/development-workbench profile 不可见。
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && CLONE_TOOL_NAMES.has(toolName) && this.cloneObjectHandlers.supports(toolName)) {
          return this.cloneObjectHandlers.handle(toolName, limitedArguments);
        }
        // 受控对象重命名链：同克隆链的 profile/role 门控与 catalog 成员检查。
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && RENAME_TOOL_NAMES.has(toolName) && this.renameControlledHandlers.supports(toolName)) {
          return this.renameControlledHandlers.handle(toolName, limitedArguments);
        }
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && SAFE_DEBUG_TOOL_NAMES.has(toolName)) {
          return this.safeDebugHandlers.handle(toolName, limitedArguments);
        }
        if (this.safetyPolicy.toolProfile === 'safe') {
          throw new McpError(
            ErrorCode.MethodNotFound,
            `Tool '${toolName}' is unavailable in the safe tool profile.`
          );
        }

        // F1（交接文档 2026-09-30）：程序文本池原子写 setTextElements 及其配套
        // lock/unLock（"caller manages locking" 模式，锁句柄须与写调用同 server
        // 会话）纳入 development-workbench（focused/developer 入口）写路径——
        // 仍 DEV 专属、分类与执行槽不变，其余非只读 legacy 工具照旧拒绝。
        const legacyDevelopmentOperation = toolName === 'setTextElements'
          || toolName === 'lock' || toolName === 'unLock' || toolName === 'unitTestEvaluation';
        if ((this.safetyPolicy.toolProfile === 'development' || this.safetyPolicy.toolProfile === 'development-workbench')
          && !isReadOnlyLegacyTool(toolName)
          && !(legacyDevelopmentOperation && this.safetyPolicy.systemRole === 'DEV')) {
          throw new McpError(ErrorCode.MethodNotFound, `Tool '${toolName}' is unavailable in the ${this.safetyPolicy.toolProfile} tool profile.`);
        }

        switch (toolName) {
            case 'login':
            case 'logout':
            case 'dropSession':
                result = await this.authHandlers.handle(toolName, limitedArguments);
                break;
            case 'transportInfo':
            case 'createTransport':
            case 'hasTransportConfig':
            case 'transportConfigurations':
            case 'getTransportConfiguration':
            case 'setTransportsConfig':
            case 'createTransportsConfig':
            case 'userTransports':
            case 'transportsByConfig':
            case 'transportDelete':
            case 'transportRelease':
            case 'transportSetOwner':
            case 'transportAddUser':
            case 'systemUsers':
            case 'transportReference':
                result = await this.transportHandlers.handle(toolName, limitedArguments);
                break;
            case 'lock':
            case 'unLock':
                result = await this.objectLockHandlers.handle(toolName, limitedArguments);
                break;
            case 'objectStructure':
            case 'objectStructureElements':
            case 'searchObject':
            case 'findObjectPath':
            case 'objectTypes':
            case 'reentranceTicket':
                result = await this.objectHandlers.handle(toolName, limitedArguments);
                break;
            case 'classIncludes':
            case 'classComponents':
                result = await this.classHandlers.handle(toolName, limitedArguments);
                break;
            case 'syntaxCheckCode':
            case 'syntaxCheckCdsUrl':
            case 'codeCompletion':
            case 'findDefinition':
            case 'usageReferences':
            case 'syntaxCheckTypes':
            case 'codeCompletionFull':
            case 'runClass':
            case 'codeCompletionElement':
            case 'usageReferenceSnippets':
            case 'fixProposals':
            case 'fixEdits':
            case 'fragmentMappings':
            case 'abapDocumentation':
            case 'typeHierarchy':
            case 'objectEnhancements':
                result = await this.codeAnalysisHandlers.handle(toolName, limitedArguments);
                break;
            case 'getObjectSource':
            case 'setObjectSource':
                result = await this.objectSourceHandlers.handle(toolName, limitedArguments);
                break;
            case 'deleteObject':
                result = await this.objectDeletionHandlers.handle(toolName, limitedArguments);
                break;
            case 'activateObjects':
            case 'activateByName':
            case 'inactiveObjects':
                result = await this.objectManagementHandlers.handle(toolName, limitedArguments);
                break;
            case 'objectRegistrationInfo':
            case 'validateNewObject':
            case 'createObject':
                result = await this.objectRegistrationHandlers.handle(toolName, limitedArguments);
                break;
            case 'nodeContents':
            case 'mainPrograms':
                result = await this.nodeHandlers.handle(toolName, limitedArguments);
                break;
            case 'featureDetails':
            case 'collectionFeatureDetails':
            case 'findCollectionByUrl':
            case 'loadTypes':
            case 'adtDiscovery':
            case 'adtCoreDiscovery':
            case 'adtCompatibiliyGraph':
                result = await this.discoveryHandlers.handle(toolName, limitedArguments);
                break;
            case 'unitTestRun':
            case 'unitTestEvaluation':
            case 'unitTestOccurrenceMarkers':
            case 'createTestInclude':
                result = await this.unitTestHandlers.handle(toolName, limitedArguments);
                break;
            case 'prettyPrinterSetting':
            case 'setPrettyPrinterSetting':
            case 'prettyPrinter':
                result = await this.prettyPrinterHandlers.handle(toolName, limitedArguments);
                break;
            case 'gitRepos':
            case 'gitExternalRepoInfo':
            case 'gitCreateRepo':
            case 'gitPullRepo':
            case 'gitUnlinkRepo':
            case 'stageRepo':
            case 'pushRepo':
            case 'checkRepo':
            case 'remoteRepoInfo':
            case 'switchRepoBranch':
                result = await this.gitHandlers.handle(toolName, limitedArguments);
                break;
            case 'annotationDefinitions':
            case 'ddicElement':
            case 'ddicRepositoryAccess':
            case 'packageSearchHelp':
            case 'getDomainProperties':
            case 'setDomainProperties':
            case 'getDataElementProperties':
            case 'setDataElementProperties':
            case 'getTextElements':
            case 'setTextElements':
                result = await this.ddicHandlers.handle(toolName, limitedArguments);
                break;
            case 'publishServiceBinding':
            case 'unPublishServiceBinding':
            case 'bindingDetails':
                result = await this.serviceBindingHandlers.handle(toolName, limitedArguments);
                break;
            case 'tableContents':
            case 'runQuery':
                result = await this.queryHandlers.handle(toolName, limitedArguments);
                break;
            case 'feeds':
            case 'dumps':
                result = await this.feedHandlers.handle(toolName, limitedArguments);
                break;
            case 'debuggerListeners':
            case 'debuggerListen':
            case 'debuggerDeleteListener':
            case 'debuggerSetBreakpoints':
            case 'debuggerDeleteBreakpoints':
            case 'debuggerAttach':
            case 'debuggerSaveSettings':
            case 'debuggerStackTrace':
            case 'debuggerVariables':
            case 'debuggerChildVariables':
            case 'debuggerStep':
            case 'debuggerGoToStack':
            case 'debuggerSetVariableValue':
                result = await this.debugHandlers.handle(toolName, limitedArguments);
                break;
            case 'renameEvaluate':
            case 'renamePreview':
            case 'renameExecute':
                result = await this.renameHandlers.handle(toolName, limitedArguments);
                break;
            case 'atcCustomizing':
            case 'atcCheckVariant':
            case 'createAtcRun':
            case 'atcWorklists':
            case 'atcUsers':
            case 'atcExemptProposal':
            case 'atcRequestExemption':
            case 'isProposalMessage':
            case 'atcContactUri':
            case 'atcChangeContact':
            case 'atcDocumentation':
                result = await this.atcHandlers.handle(toolName, limitedArguments);
                break;
            case 'tracesList':
            case 'tracesListRequests':
            case 'tracesHitList':
            case 'tracesDbAccess':
            case 'tracesStatements':
            case 'tracesSetParameters':
            case 'tracesCreateConfiguration':
            case 'tracesDeleteConfiguration':
            case 'tracesDelete':
                result = await this.traceHandlers.handle(toolName, limitedArguments);
                break;
            case 'extractMethodEvaluate':
            case 'extractMethodPreview':
            case 'extractMethodExecute':
            case 'changePackagePreview':
            case 'changePackageExecute':
                result = await this.refactorHandlers.handle(toolName, limitedArguments);
                break;
            case 'rapGenValidateInitial':
            case 'rapGenGetSchema':
            case 'rapGenGetContent':
            case 'rapGenGetUiConfig':
            case 'rapGenValidateContent':
            case 'rapGenPreview':
            case 'rapGenGenerate':
            case 'rapGenIsAvailable':
            case 'rapGenPublishService':
                result = await this.rapGeneratorHandlers.handle(toolName, limitedArguments);
                break;
            case 'revisions':
                result = await this.revisionHandlers.handle(toolName, limitedArguments);
                break;
            case 'healthcheck':
                result = this.healthcheckResult();
                break;
            default:
                throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
        }

        return result;
  }

  private healthcheckResult(): Record<string, unknown> {
    return {
      status: 'healthy',
      scope: 'mcp-process',
      sapConnectionVerified: false,
      configuredTarget: {
        host: this.safetyPolicy.systemHost,
        client: this.safetyPolicy.client,
        toolProfile: this.safetyPolicy.toolProfile,
        systemRole: this.safetyPolicy.systemRole
      },
      session: this.sessionSupervisor?.snapshot(),
      sessionRecovery: this.sessionResilience.sessionRecovery,
      statelessReads: this.sessionResilience.statelessReads,
      // 受控链二次确认模式回显：native=人工确认；auto=部署配置预授权（仅 DEV 可配置）
      confirmationMode: this.safetyPolicy.confirmationMode,
      codeChangeConfirmationMode: this.safetyPolicy.codeChangeConfirmationMode,
      codeChangeConfirmationSource: this.safetyPolicy.codeChangeConfirmationSource,
      sapRelease: this.sapReleaseReport(),
      sapCompatibility: this.compatibilityObservations.summary(),
      timestamp: new Date().toISOString()
    };
  }

  /** 当前生效指纹的来源标注（healthcheck report 用）。 */
  private cachedBasisRelease() {
    const entry = this.basisReleaseProbeResult;
    return entry && entry.expiresAt > Date.now() ? entry : undefined;
  }

  private effectiveBasisRelease(): number | undefined {
    return resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE) ?? this.cachedBasisRelease()?.value;
  }

  private readonly observeCompatibility = (observation: CompatibilityObservation): void => {
    this.compatibilityObservations.record(observation);
  };

  private compatibilityReport() {
    const { basisRelease, source } = this.effectiveBasisReleaseInfo();
    return this.compatibilityObservations.report({
      fingerprint: this.compatibilityFingerprint,
      basisRelease,
      basisReleaseSource: source,
      buildVersion: SERVER_VERSION
    });
  }

  private effectiveBasisReleaseInfo() {
    const configured = resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE);
    const cached = this.cachedBasisRelease();
    return {
      configured,
      cached,
      basisRelease: configured ?? cached?.value,
      source: configured !== undefined ? 'configured-env' : cached?.source ?? 'unresolved'
    };
  }

  private resolveBasisRelease(): Promise<number | undefined> {
    const configured = resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE);
    if (configured !== undefined) return Promise.resolve(configured);
    const cached = this.cachedBasisRelease();
    if (cached) {
      if (cached.source === 'disk-cache' && !this.basisDiskRefreshStarted && Date.now() >= this.basisReleaseRetryAfter) {
        this.basisDiskRefreshStarted = true;
        void this.startBasisReleaseProbe();
      }
      return Promise.resolve(cached.value);
    }
    if (Date.now() < this.basisReleaseRetryAfter) return Promise.resolve(undefined);
    return this.startBasisReleaseProbe();
  }

  private startBasisReleaseProbe(): Promise<number | undefined> {
    this.basisReleaseProbe ??= this.probeBasisRelease().then(value => {
      if (value === undefined) {
        this.basisReleaseRetryAfter = Date.now() + BASIS_PROBE_RETRY_DELAY_MS;
      } else {
        this.basisReleaseRetryAfter = 0;
        this.basisReleaseProbeResult = { ...this.basisReleaseCache.write(value), source: 'rfc-probe' };
      }
      return resolveConfiguredBasisRelease(process.env.SAP_MCP_BASIS_RELEASE) ?? value;
    }).finally(() => {
      this.basisReleaseProbe = undefined;
    });
    return this.basisReleaseProbe;
  }

  private async probeBasisRelease(): Promise<number | undefined> {
    try {
      // 8 秒专用短超时：RFC_SYSTEM_INFO 极轻（ED1 实测毫秒级），8s 只兜防火墙
      // drop 的挂死场景，确保 tools/list 首呼不会被探测拖过客户端协议超时。
      const systemInfo = await this.rfcProbeHandlers.fetchSystemInfo(8_000);
      return detectBasisReleaseFromSystemInfo(systemInfo);
    } catch (error) {
      console.error(
        '[SapRelease] RFC fingerprint probe failed; release gating disabled:',
        error instanceof Error ? error.message : error
      );
    }
    return undefined;
  }

  private sapReleaseReport(): Record<string, unknown> {
    const { configured, cached, basisRelease, source } = this.effectiveBasisReleaseInfo();
    const catalogNames = this.toolCatalog.map(tool => tool.name);
    const unavailableTools = unavailableToolsForBasisRelease(catalogNames, basisRelease);
    return {
      basisRelease: basisRelease ?? null,
      configured: configured ?? null,
      probe: cached?.source === 'rfc-probe' ? cached.value : 'unresolved',
      source,
      timestamp: new Date().toISOString(),
      // 口径声明（0.10.0 ED1 实测口径差反馈）：unavailableTools/unavailableCreationKinds
      // 基于**当前 profile 目录**（this.toolCatalog 已按 profile 选定）计算——不在当前
      // profile 的登记工具（如 rapGenGenerate/rapGenPublishService 属 legacy-full/
      // development 的 raw 面）不会进清单，但其 dispatch 拒绝仍由 TOOL_MIN_BASIS_RELEASE
      // 独立生效，不受目录口径影响。
      scope: 'current-profile-catalog',
      unavailableTools,
      gatedToolCount: unavailableTools.length,
      // M2-A：受控创建 31 类中按版本收窄的 kind（RAP 时代等），清单可 diff
      unavailableCreationKinds: unavailableCreationKindsForBasisRelease(REPOSITORY_OBJECT_KINDS, basisRelease)
    };
  }

  async run() {
    // v2 双栈：传输生命周期由 serveStdio 拥有（main() 中装配），
    // 这里只负责进程级关闭钩子与错误上报。
    console.error('MCP ABAP ADT API server running on stdio (dual-era: 2026-07-28 + 2025 legacy)');
    if (this.safetyPolicy.toolProfile === 'legacy-full') {
      console.error('WARNING: SAP_MCP_TOOL_PROFILE=legacy-full exposes raw mutating and destructive ADT tools.');
    }

    // Handle shutdown
    process.on('SIGINT', async () => {
      await this.close();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await this.close();
      process.exit(0);
    });

    // Handle errors
    this.onerror = (error) => {
      console.error('[MCP Error]', error);
    };
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      await Promise.all(this.closeResources.splice(0).map(async close => close()));
    }
  }
}
