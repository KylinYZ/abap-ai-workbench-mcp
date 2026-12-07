import { McpError, ErrorCode } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';

const READ_TOOLS = new Set([
  'analyzeDependencyGraph', 'getDependencyContext', 'getImpactAnalysis',
  'getLoadGraph', 'buildLoadDependencyGraph', 'getCdsDependencies', 'getCdsImpactAnalysis',
  'getCdsElementInfo', 'getCallees', 'getUsageExamples', 'getTransportScope',
  'readApplicationLog', 'sm21Read', 'listJobs', 'listSpoolRequests',
  'getWhereUsedConfig', 'getRevisionSource', 'compareRevisions', 'rapGenIsAvailable',
  'tableContents', 'runQuery', 'findDefinition', 'usageReferences', 'usageReferenceSnippets',
  'analyzeLint', 'classComponents', 'objectStructure', 'inactiveObjects', 'userTransports',
  'atcCheckVariant', 'listRepositoryObjectCreationCapabilities', 'describeRepositoryObjectCreation'
]);

const DEBUG_TOOLS = new Set([
  'previewDebugOperation', 'applyDebugOperation', 'getDebugOperationStatus',
  'authorizeDebugSession', 'executeDebugCommand', 'revokeDebugSession',
  'previewDebugVariableChange', 'applyDebugVariableChange',
  'debuggerListeners', 'debuggerStackTrace', 'debuggerVariables', 'debuggerChildVariables',
  'checkAmdpDebugger'
]);

const DEVELOPMENT_TOOLS = new Set([
  'previewQualityCheck', 'runQualityCheck', 'getQualityCheckStatus', 'unitTestEvaluation', 'runUnitCoverage',
  'listRepositoryObjectCreationCapabilities', 'describeRepositoryObjectCreation',
  'previewRepositoryObjectCreation', 'applyRepositoryObjectCreation', 'getRepositoryObjectCreationStatus',
  'previewObjectActivation', 'applyObjectActivation', 'getObjectActivationStatus',
  'previewTransportCreation', 'applyTransportCreation', 'getTransportCreationStatus',
  'previewTransportRelease', 'applyTransportRelease', 'getTransportReleaseStatus'
]);

export const advancedReadTool: ToolDefinition = {
  name: 'sapAdvanced',
  description: 'On-demand read-only SAP tools: search by keyword, describe a tool, then read with its params.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['search', 'describe', 'read'] },
      query: { type: 'string', maxLength: 120, description: 'Omit to list reads.' },
      tool: { type: 'string', maxLength: 100, description: 'Exact name from search.' },
      params: { type: 'object', additionalProperties: true }
    },
    required: ['action']
  }
};

export const debugTool: ToolDefinition = {
  name: 'sapDebug',
  description: 'DEV ABAP debugger. Search, describe, then call tools for breakpoints, listen/attach, stack, variables, stepping and cleanup.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['search', 'describe', 'call'] },
      query: { type: 'string', maxLength: 120 },
      tool: { type: 'string', maxLength: 100 },
      params: { type: 'object', additionalProperties: true }
    },
    required: ['action']
  }
};

export async function handleAdvancedRead(
  args: Record<string, unknown>,
  catalog: ToolDefinition[],
  isAvailable: (tool: string) => Promise<boolean>,
  read: (tool: string, params: Record<string, unknown>) => Promise<unknown>,
  family: 'read' | 'debug' | 'development' = 'read'
): Promise<unknown> {
  const { action, query, tool, params } = args;
  const selection = family === 'debug' ? DEBUG_TOOLS : family === 'development' ? DEVELOPMENT_TOOLS : READ_TOOLS;
  const tools = catalog.filter(definition => selection.has(definition.name));
  const callAction = family === 'read' ? 'read' : 'call';
  if (action === 'search') {
    if (query !== undefined && (typeof query !== 'string' || query.length > 120)) {
      throw new McpError(ErrorCode.InvalidParams, 'query must be a string of at most 120 characters.');
    }
    const terms = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = tools.filter(definition => {
      const text = `${definition.name} ${definition.description}`.toLowerCase();
      return terms.every(term => text.includes(term));
    });
    const available = await Promise.all(matches.map(definition => isAvailable(definition.name)));
    return { tools: matches.filter((_, index) => available[index]).map(({ name, description }) => ({
      name, description: description.slice(0, 160)
    })) };
  }
  if (action !== 'describe' && action !== callAction) {
    throw new McpError(ErrorCode.InvalidParams, `Use action search, describe, or ${callAction}.`);
  }
  const definition = tools.find(candidate => candidate.name === tool);
  if (!definition || !(await isAvailable(definition.name))) {
    throw new McpError(ErrorCode.MethodNotFound, `Unknown or unavailable ${family} tool. Use search to discover available tools.`);
  }
  if (action === 'describe') return { tool: definition };
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    throw new McpError(ErrorCode.InvalidParams, 'params must be an object.');
  }
  return read(definition.name, (params ?? {}) as Record<string, unknown>);
}
