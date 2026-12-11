import { McpError, ErrorCode } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';
import { isToolAllowedForSystemRole, toolOperationClass } from '../config/ToolOperationPolicy.js';
import { FOCUSED_VISIBLE_TOOL_NAMES } from '../config/ToolProfiles.js';

const DEBUG_TOOLS = new Set([
  'previewDebugOperation', 'applyDebugOperation', 'getDebugOperationStatus',
  'authorizeDebugSession', 'executeDebugCommand', 'revokeDebugSession',
  'previewDebugVariableChange', 'applyDebugVariableChange',
  'debuggerListeners', 'debuggerStackTrace', 'debuggerVariables', 'debuggerChildVariables',
  'checkAmdpDebugger'
]);

const DEVELOP_COMPATIBLE_FOCUSED_TOOLS = new Set([
  'listRepositoryObjectCreationCapabilities', 'describeRepositoryObjectCreation', 'previewRepositoryObjectCreation',
  'applyRepositoryObjectCreation', 'getRepositoryObjectCreationStatus'
]);

function belongsToFamily(name: string, family: 'read' | 'debug' | 'development'): boolean {
  if (name === 'sap' || name === 'sapAdvanced' || name === 'sapDebug') return false;
  const operation = toolOperationClass(name);
  const readable = operation === 'read-only' || operation === 'local';
  if (family === 'read') return readable && isToolAllowedForSystemRole(name, 'QAS') && !DEBUG_TOOLS.has(name);
  if (family === 'debug') return DEBUG_TOOLS.has(name);
  return (!FOCUSED_VISIBLE_TOOL_NAMES.has(name) || DEVELOP_COMPATIBLE_FOCUSED_TOOLS.has(name)) && !DEBUG_TOOLS.has(name) &&
    (!readable || !isToolAllowedForSystemRole(name, 'QAS'));
}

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
  const tools = catalog.filter(definition => belongsToFamily(definition.name, family));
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
    return { tools: matches.filter((_, index) => available[index]).map(({ name, description, inputSchema }) => ({
      name, description: description.slice(0, 160),
      params: Object.keys(inputSchema.properties).map(key =>
        `${key}${inputSchema.required?.includes(key) ? '*' : '?'}`).join(', ')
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
