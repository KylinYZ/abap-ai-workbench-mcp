import type { ToolDefinition } from '../types/tools.js';
import { parseConfirmationMode, parseToolProfile } from '../safe/SafetyPolicy.js';
import { isToolAvailableForBasisRelease } from './SapReleaseCapability.js';
import { assertToolCatalogClassified, isToolAllowedForSystemRole, toolOperationClass } from './ToolOperationPolicy.js';
import { FOCUSED_VISIBLE_TOOL_NAMES, selectProfileTools, usesCompactToolCatalog } from './ToolProfiles.js';
import { advancedReadTool, debugTool } from '../handlers/AdvancedReadTools.js';
import { SafeAbapHandlers } from '../handlers/SafeAbapHandlers.js';
import { FocusedTaskHandlers } from '../handlers/FocusedTaskHandlers.js';
import { SafeDebugHandlers } from '../handlers/SafeDebugHandlers.js';
import { SafeAdvancedHandlers } from '../handlers/SafeAdvancedHandlers.js';
import { RepositoryObjectCreationHandlers } from '../handlers/RepositoryObjectCreationHandlers.js';
import { DescriptionChangeHandlers } from '../handlers/DescriptionChangeHandlers.js';
import { MessageTextHandlers } from '../handlers/MessageTextHandlers.js';
import { TextPoolHandlers } from '../handlers/TextPoolHandlers.js';
import { Ui5WriteHandlers } from '../handlers/Ui5WriteHandlers.js';
import { RepositoryObjectImportHandlers } from '../handlers/RepositoryObjectImportHandlers.js';
import { CloneObjectHandlers } from '../handlers/CloneObjectHandlers.js';
import { RenameControlledHandlers } from '../handlers/RenameControlledHandlers.js';
import { SafeQualityHandlers } from '../handlers/SafeQualityHandlers.js';
import { SafeActivationHandlers } from '../handlers/SafeActivationHandlers.js';
import { SafeTransportCreationHandlers } from '../handlers/SafeTransportCreationHandlers.js';
import { CdsAnalysisHandlers } from '../handlers/CdsAnalysisHandlers.js';
import { Sm21Handlers } from '../handlers/Sm21Handlers.js';
import { SourceGrepHandlers } from '../handlers/SourceGrepHandlers.js';
import { CrossReferenceHandlers } from '../handlers/CrossReferenceHandlers.js';
import { ApplicationLogHandlers } from '../handlers/ApplicationLogHandlers.js';
import { DumpAnalysisHandlers } from '../handlers/DumpAnalysisHandlers.js';
import { ContextAnalysisHandlers } from '../handlers/ContextAnalysisHandlers.js';
import { Ui5Handlers } from '../handlers/Ui5Handlers.js';
import { SpoolJobHandlers } from '../handlers/SpoolJobHandlers.js';
import { AmdpDiscoveryHandlers } from '../handlers/AmdpDiscoveryHandlers.js';
import { MessageClassReadHandlers } from '../handlers/MessageClassReadHandlers.js';
import { RevisionSourceHandlers } from '../handlers/RevisionSourceHandlers.js';
import { I18nReadHandlers } from '../handlers/I18nReadHandlers.js';
import { BoundaryCheckHandlers } from '../handlers/BoundaryCheckHandlers.js';
import { TransactionReadHandlers } from '../handlers/TransactionReadHandlers.js';
import { InstallDiagnosticsHandlers } from '../handlers/InstallDiagnosticsHandlers.js';
import { KnowledgeQueriesHandlers } from '../handlers/KnowledgeQueriesHandlers.js';
import { TransportHistoryHandlers } from '../handlers/TransportHistoryHandlers.js';
import { TransportImportStatusHandlers } from '../handlers/TransportImportStatusHandlers.js';
import { TransportScopeHandlers } from '../handlers/TransportScopeHandlers.js';
import { LoadGraphHandlers } from '../handlers/LoadGraphHandlers.js';
import { WhereUsedConfigHandlers } from '../handlers/WhereUsedConfigHandlers.js';
import { UsageExamplesHandlers } from '../handlers/UsageExamplesHandlers.js';
import { DependencyGraphHandlers } from '../handlers/DependencyGraphHandlers.js';
import { RfcProbeHandlers } from '../handlers/RfcProbeHandlers.js';
import { ReportHandlers } from '../handlers/ReportHandlers.js';
import { AnalyzeLintHandlers } from '../handlers/AnalyzeLintHandlers.js';
import { UnitCoverageHandlers } from '../handlers/UnitCoverageHandlers.js';
import { HealthHandlers } from '../handlers/HealthHandlers.js';
import { ExecuteAbapHandlers } from '../handlers/ExecuteAbapHandlers.js';
import { GitBridgeHandlers } from '../handlers/GitBridgeHandlers.js';
import { HighLevelReadHandlers } from '../handlers/HighLevelReadHandlers.js';
import { AuthHandlers } from '../handlers/AuthHandlers.js';
import { TransportHandlers } from '../handlers/TransportHandlers.js';
import { ObjectHandlers } from '../handlers/ObjectHandlers.js';
import { ClassHandlers } from '../handlers/ClassHandlers.js';
import { CodeAnalysisHandlers } from '../handlers/CodeAnalysisHandlers.js';
import { ObjectLockHandlers } from '../handlers/ObjectLockHandlers.js';
import { ObjectSourceHandlers } from '../handlers/ObjectSourceHandlers.js';
import { ObjectDeletionHandlers } from '../handlers/ObjectDeletionHandlers.js';
import { ObjectManagementHandlers } from '../handlers/ObjectManagementHandlers.js';
import { ObjectRegistrationHandlers } from '../handlers/ObjectRegistrationHandlers.js';
import { NodeHandlers } from '../handlers/NodeHandlers.js';
import { DiscoveryHandlers } from '../handlers/DiscoveryHandlers.js';
import { UnitTestHandlers } from '../handlers/UnitTestHandlers.js';
import { PrettyPrinterHandlers } from '../handlers/PrettyPrinterHandlers.js';
import { GitHandlers } from '../handlers/GitHandlers.js';
import { DdicHandlers } from '../handlers/DdicHandlers.js';
import { ServiceBindingHandlers } from '../handlers/ServiceBindingHandlers.js';
import { QueryHandlers } from '../handlers/QueryHandlers.js';
import { FeedHandlers } from '../handlers/FeedHandlers.js';
import { DebugHandlers } from '../handlers/DebugHandlers.js';
import { RenameHandlers } from '../handlers/RenameHandlers.js';
import { AtcHandlers } from '../handlers/AtcHandlers.js';
import { TraceHandlers } from '../handlers/TraceHandlers.js';
import { RefactorHandlers } from '../handlers/RefactorHandlers.js';
import { RevisionHandlers } from '../handlers/RevisionHandlers.js';
import { RapGeneratorHandlers } from '../handlers/RapGeneratorHandlers.js';

const legacyHandlers = {
  authHandlers: AuthHandlers,
  transportHandlers: TransportHandlers,
  objectHandlers: ObjectHandlers,
  classHandlers: ClassHandlers,
  codeAnalysisHandlers: CodeAnalysisHandlers,
  objectLockHandlers: ObjectLockHandlers,
  objectSourceHandlers: ObjectSourceHandlers,
  objectDeletionHandlers: ObjectDeletionHandlers,
  objectManagementHandlers: ObjectManagementHandlers,
  objectRegistrationHandlers: ObjectRegistrationHandlers,
  nodeHandlers: NodeHandlers,
  discoveryHandlers: DiscoveryHandlers,
  unitTestHandlers: UnitTestHandlers,
  prettyPrinterHandlers: PrettyPrinterHandlers,
  gitHandlers: GitHandlers,
  ddicHandlers: DdicHandlers,
  serviceBindingHandlers: ServiceBindingHandlers,
  queryHandlers: QueryHandlers,
  feedHandlers: FeedHandlers,
  debugHandlers: DebugHandlers,
  renameHandlers: RenameHandlers,
  atcHandlers: AtcHandlers,
  traceHandlers: TraceHandlers,
  refactorHandlers: RefactorHandlers,
  revisionHandlers: RevisionHandlers,
  rapGeneratorHandlers: RapGeneratorHandlers
};

type LegacyHandlerKey = keyof typeof legacyHandlers;
type ToolRegistration<Owner extends string = string> = { tool: ToolDefinition; owner: Owner };
let legacyRegistry: ReadonlyMap<string, ToolRegistration<LegacyHandlerKey>> | undefined;

export function legacyHandlerFor(name: string): LegacyHandlerKey | undefined {
  return (legacyRegistry ??= buildLegacyToolRegistry()).get(name)?.owner;
}

function buildLegacyToolRegistry(): Map<string, ToolRegistration<LegacyHandlerKey>> {
  const registry = new Map<string, ToolRegistration<LegacyHandlerKey>>();
  for (const owner of Object.keys(legacyHandlers) as LegacyHandlerKey[]) {
    registerTools(registry, owner, legacyHandlers[owner].prototype.getTools());
  }
  return registry;
}

function registerTools<Owner extends string>(
  registry: Map<string, ToolRegistration<Owner>>, owner: Owner, tools: ToolDefinition[]
): void {
  for (const tool of tools) {
    const existing = registry.get(tool.name);
    if (existing) {
      throw new Error(`Duplicate MCP tool name '${tool.name}' registered by '${existing.owner}' and '${owner}'.`);
    }
    registry.set(tool.name, { tool, owner });
  }
}

function definitions(...handlers: Array<{ prototype: { getTools(): ToolDefinition[] } }>): ToolDefinition[] {
  return handlers.flatMap(handler => handler.prototype.getTools());
}

interface CatalogOptions {
  systemRole?: string;
  toolProfile?: string;
  compact?: boolean;
  basisRelease?: number;
  confirmationMode?: string;
}

export function buildStaticToolCatalog(options: CatalogOptions): ToolDefinition[] {
  const compact = options.compact ?? usesCompactToolCatalog(options.toolProfile);
  const tools = selectVisibleCatalog(buildConfiguredToolCatalog({ ...options, compact }), options.systemRole, compact);
  return filterCatalogForBasisRelease(tools, options.basisRelease);
}

export function filterCatalogForBasisRelease(tools: ToolDefinition[], release?: number): ToolDefinition[] {
  return tools.filter(tool => release === undefined || isToolAvailableForBasisRelease(tool.name, release));
}

export function selectVisibleCatalog(tools: ToolDefinition[], role?: string, compact = false): ToolDefinition[] {
  if (!compact) return tools;
  const systemRole = role?.trim().toUpperCase() ?? '';
  return [
    ...tools.filter(tool => FOCUSED_VISIBLE_TOOL_NAMES.has(tool.name)).map(tool =>
      tool.name === 'previewRepositoryObjectCreation' ? compactRepositoryCreationPreview(tool) : tool),
    ...[advancedReadTool, debugTool].filter(tool => isToolAllowedForSystemRole(tool.name, systemRole)).map(withCanonicalToolMetadata)
  ];
}

function compactRepositoryCreationPreview(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    description: 'Preview one repository object creation plan. Use sap(action=develop) to describe a kind before supplying kind-specific fields.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        objectKind: { type: 'string', description: 'Repository object kind from listRepositoryObjectCreationCapabilities' },
        name: { type: 'string', description: 'Exact repository object name' },
        description: { type: 'string', description: 'Short object description' },
        packageName: { type: 'string', description: 'Transportable package when required by the kind' },
        transportRequest: { type: 'string', description: 'Existing unreleased ten-character transport request' },
        source: { type: 'string', description: 'Complete source for source-based kinds' },
        properties: { type: 'object', additionalProperties: true, description: 'Kind-specific typed properties' },
        fields: { type: 'array', description: 'Fields for Dictionary structures and tables' },
        initialFunctionModule: { type: 'object', additionalProperties: true, description: 'Initial function module for a new function group' }
      },
      required: ['objectKind', 'name', 'description', 'transportRequest']
    }
  };
}

export function buildConfiguredToolCatalog(options: CatalogOptions): ToolDefinition[] {
  const role = options.systemRole?.trim().toUpperCase() ?? '';
  const profile = parseToolProfile(options.toolProfile);
  const compact = options.compact ?? usesCompactToolCatalog(options.toolProfile);
  const autoApprove = parseConfirmationMode(options.confirmationMode, role) === 'auto';
  if (autoApprove && role !== 'DEV') throw new Error('Auto confirmation requires a DEV target.');

  const safe = SafeAbapHandlers.getTools(autoApprove);
  const debug = definitions(SafeDebugHandlers);
  const advanced = definitions(SafeAdvancedHandlers, RepositoryObjectCreationHandlers, DescriptionChangeHandlers,
    MessageTextHandlers, TextPoolHandlers, Ui5WriteHandlers, RepositoryObjectImportHandlers, CloneObjectHandlers, RenameControlledHandlers);
  const quality = definitions(SafeQualityHandlers);
  const activation = definitions(SafeActivationHandlers);
  const transport = definitions(SafeTransportCreationHandlers);
  const cds = definitions(CdsAnalysisHandlers);
  const report = definitions(ReportHandlers);
  const coverage = [...definitions(UnitCoverageHandlers, HealthHandlers, ExecuteAbapHandlers, GitBridgeHandlers),
    ...report.filter(tool => tool.name !== 'getReportVariants')];
  const runtime = [
    ...definitions(HighLevelReadHandlers, Sm21Handlers, SourceGrepHandlers, CrossReferenceHandlers, ApplicationLogHandlers,
      DumpAnalysisHandlers, ContextAnalysisHandlers, Ui5Handlers, SpoolJobHandlers, AmdpDiscoveryHandlers, MessageClassReadHandlers,
      RevisionSourceHandlers, I18nReadHandlers, BoundaryCheckHandlers, TransactionReadHandlers, InstallDiagnosticsHandlers,
      KnowledgeQueriesHandlers, TransportHistoryHandlers, TransportImportStatusHandlers, TransportScopeHandlers, LoadGraphHandlers, WhereUsedConfigHandlers,
      UsageExamplesHandlers, DependencyGraphHandlers, RfcProbeHandlers),
    ...report.filter(tool => tool.name === 'getReportVariants'), ...definitions(AnalyzeLintHandlers)
  ];
  const focused = FocusedTaskHandlers.getTools(compact);
  const legacyRegistrations = buildLegacyToolRegistry();
  const healthcheck: ToolDefinition = {
    name: 'healthcheck', description: 'Check local MCP process health and configured target identity without contacting SAP',
    inputSchema: { type: 'object', properties: {} }
  };
  const legacy: ToolDefinition[] = [
    ...Array.from(legacyRegistrations.values(), registration => registration.tool),
    healthcheck
  ];
  const registry = new Map<string, ToolRegistration>(legacyRegistrations);
  const groups = {
    safe, debug, advanced, quality, activation, transport, cds, coverage, runtime, focused,
    local: [healthcheck], compact: [advancedReadTool, debugTool]
  };
  for (const [owner, tools] of Object.entries(groups)) registerTools(registry, owner, tools);
  assertToolCatalogClassified([...registry.keys()]);
  const catalog = selectProfileTools(profile, safe, legacy, runtime, debug, role, advanced, quality, focused, activation, transport, cds, coverage)
    .map(withCanonicalToolMetadata);
  legacyRegistry = legacyRegistrations;
  return catalog;
}

function withCanonicalToolMetadata(tool: ToolDefinition): ToolDefinition {
  const operationClass = toolOperationClass(tool.name);
  if (!operationClass) throw new Error(`MCP tool '${tool.name}' has no operation policy classification.`);
  const local = operationClass === 'local';
  const readOnly = local || operationClass === 'read-only';
  return {
    ...tool,
    annotations: {
      readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: !local,
      ...tool.annotations
    },
    _meta: {
      operationClass: local ? 'local-only' : readOnly ? 'read-only tenant' : 'mutating tenant',
      approvalRequired: false,
      ...tool._meta
    }
  };
}
