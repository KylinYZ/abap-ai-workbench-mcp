import { McpError, ErrorCode } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';
import { jsonToolResult, readInternalResult } from '../lib/jsonResponse';
import { SafeAbapError } from '../safe/errors.js';

type ToolCall = (toolName: string, argumentsValue: Record<string, unknown>) => Promise<unknown>;
type Healthcheck = () => unknown;

const ACTIONS = ['help', 'system', 'read', 'search', 'table', 'dump', 'diagnose', 'edit', 'create', 'check', 'test', 'debug', 'quality', 'transport', 'transaction', 'import_status', 'trace', 'develop'] as const;
type FocusedAction = typeof ACTIONS[number];

export class FocusedTaskHandlers {
  constructor(
    private readonly callTool: ToolCall,
    private readonly healthcheck: Healthcheck,
    private readonly compact = false,
    private readonly compatibilityReport?: () => unknown
  ) {}

  supports(toolName: string): boolean {
    return toolName === 'sap' || toolName === 'sapDoctor';
  }

  private actions(): readonly FocusedAction[] {
    return this.compact ? ACTIONS : ACTIONS.filter(action => action !== 'develop');
  }

  getTools(): ToolDefinition[] {
    return FocusedTaskHandlers.getTools(this.compact);
  }

  static getTools(compact: boolean): ToolDefinition[] {
    return [
      {
        name: 'sap',
        description: 'ABAP workbench. Use action=help to discover daily tasks and arguments.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', description: 'Use help for the actions available on the selected target.' },
            params: { type: 'object', additionalProperties: true, description: 'Arguments for the selected action. Use the exact fields shown by sap(action=help).' }
          },
          required: ['action']
        },
        annotations: { readOnlyHint: !compact, destructiveHint: compact, idempotentHint: !compact, openWorldHint: true },
        _meta: { operationClass: compact ? 'mutating tenant' : 'read-only tenant', approvalRequired: false }
      },
      {
        name: 'sapDoctor',
        description: 'Check local configuration and SAP ADT capabilities. Never writes SAP.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        _meta: { operationClass: 'read-only tenant', approvalRequired: false }
      }
    ];
  }

  async handle(toolName: string, argumentsValue: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (toolName === 'sapDoctor') return this.runDoctor();
    if (toolName !== 'sap') throw new McpError(ErrorCode.MethodNotFound, `Unknown focused task tool: ${toolName}`);

    const action = normalizeFocusedSapAction(argumentsValue.action) as FocusedAction;
    const actions = this.actions();
    if (!actions.includes(action)) {
      throw new McpError(400, `sap action must be one of: ${actions.join(', ')}.`);
    }
    if (action === 'help') return render({ action, actions: this.help().filter(item => actions.includes(item.action)) });
    const params = isRecord(argumentsValue.params) ? argumentsValue.params : {};
    const delegatedTool = resolveFocusedSapDelegate(action, params);
    if (!delegatedTool) throw new McpError(400, `sap action '${action}' is not available.`);
    const delegated = await this.callTool(delegatedTool, focusedSapArguments(delegatedTool, params));
    if (isRecord(delegated) && delegated.isError === true) return delegated;
    const result = unwrapResult(delegated);
    return render({
      action,
      delegatedTool,
      result,
      nextStep: nextStep(action, result)
    });
  }

  private help(): Array<{ action: FocusedAction; purpose: string; params: Record<string, unknown> }> {
    return [
      { action: 'system', purpose: 'Check SAP ADT capability and target identity', params: {} },
      { action: 'read', purpose: 'Read ABAP source. Use summary=true for metadata or ifSourceHash with a previous full hash to omit unchanged source.', params: { objectType: 'CLASS', objectName: 'ZCL_EXAMPLE' } },
      { action: 'transaction', purpose: 'Identify what a transaction starts', params: { transaction: 'SE38', language: 'EN' } },
      { action: 'import_status', purpose: 'Read TPALOG steps on the selected system. Optional since is UTC. Export steps alone cannot confirm import.', params: { transportRequests: ['DEVK900001'] } },
      { action: 'trace', purpose: 'Read a SAT trace. Choose view list, hitlist, dbAccesses or statements. Supply id for details.', params: { view: 'list', top: 20 } },
      { action: 'search', purpose: 'Search ABAP objects', params: { query: 'ZCL_*' } },
      { action: 'table', purpose: 'Describe a classic Dictionary table', params: { tableName: 'T000' } },
      { action: 'dump', purpose: 'Read bounded ST22 summaries', params: { from: '2026-01-01T00:00:00+08:00', to: '2026-01-01T01:00:00+08:00' } },
      { action: 'diagnose', purpose: 'Start with system checks, or use from/to for dumps', params: {} },
      { action: 'edit', purpose: 'Preview a source change from a user-selected local UTF-8 file, inline source, or an exact replacement', params: { objectType: 'PROGRAM', objectName: 'ZEXAMPLE', newSourcePath: 'D:/SAP/workspace/zexample.prog.abap', transportRequest: 'DEVK900001' } },
      { action: 'create', purpose: 'Preview one repository object with previewRepositoryObjectCreation. Use listRepositoryObjectCreationCapabilities and describeRepositoryObjectCreation for kinds and their inputs.', params: { objectKind: 'PROGRAM', name: 'ZEXAMPLE', description: 'Example program', packageName: 'Z001', source: 'REPORT zexample.', transportRequest: 'DEVK900001' } },
      { action: 'check', purpose: 'Check ABAP syntax using the source and main object URIs of an existing object', params: { url: '/sap/bc/adt/programs/programs/zexample/source/main', mainUrl: '/sap/bc/adt/programs/programs/zexample', code: "REPORT zexample.\nWRITE / 'hello'." } },
      { action: 'test', purpose: 'Run and evaluate ABAP Unit tests for a class on DEV', params: { clas: 'ZCL_EXAMPLE' } },
      { action: 'debug', purpose: 'Read the attached ADT stack; use sapDebug for breakpoint, attach, variables and stepping in focused DEV', params: {} },
      { action: 'quality', purpose: 'Preview an ABAP Unit or ATC check', params: { kind: 'ABAP_UNIT', objects: [{ objectType: 'CLASS', objectName: 'ZCL_EXAMPLE' }] } },
      { action: 'transport', purpose: 'Read transport information for an object', params: { objSourceUrl: '/sap/bc/adt/oo/classes/zcl_example/source/main' } },
      { action: 'develop', purpose: 'Find DEV quality execution, repository creation, activation and transport tasks. Set params.action to search, describe or call; describe an exact tool before calling.', params: { action: 'search' } }
    ];
  }

  private async runDoctor(): Promise<Record<string, unknown>> {
    const local = this.healthcheck();
    const localRecord = isRecord(local) ? local : {};
    const target = isRecord(localRecord.configuredTarget) ? localRecord.configuredTarget : {};
    const localReady = ['host', 'client', 'toolProfile', 'systemRole'].every(key => String(target[key] || '').trim().length > 0);
    const checks: Array<Record<string, unknown>> = [
      { name: 'local-process', status: localRecord.status === 'healthy' ? 'PASS' : 'WARN', detail: local },
      { name: 'local-config', status: localReady ? 'PASS' : 'FAIL', detail: localReady ? 'Required target identity is configured.' : 'Missing host, client, profile, or system role.' }
    ];
    let remote: unknown;
    try {
      remote = await this.callTool('inspectSapSystem', {});
      const result = unwrapResult(remote) as Record<string, unknown>;
      const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
      const statuses = Object.values(capabilities).map(value => isRecord(value) ? String(value.status || '') : '');
      checks.push({ name: 'sap-adt', status: result.sapConnectionVerified === true ? 'PASS' : 'WARN', detail: result });
      for (const [name, value] of Object.entries(capabilities)) {
        const status = isRecord(value) ? String(value.status || '') : '';
        checks.push({ name, status: status === 'CONFIRMED' ? 'PASS' : 'WARN', detail: isRecord(value) ? value.reasonCategory || value.summary : undefined });
      }
      return render({ status: localReady && statuses.length > 0 && statuses.every(status => status === 'CONFIRMED') ? 'READY' : 'CHECK_REQUIRED', checks, compatibility: this.compatibilityReport?.(), nextSteps: doctorNextSteps(checks) });
    } catch (error) {
      checks.push({ name: 'sap-adt', status: 'FAIL', detail: 'SAP capability probe failed.' });
      return render({ status: 'CHECK_REQUIRED', checks, compatibility: this.compatibilityReport?.(), nextSteps: ['Verify SAP_URL, SAP_USER, SAP_CLIENT, and SAP_MCP_SYSTEM_ROLE.', 'Retry sapDoctor after confirming ADT login and authorization.'] });
    }
  }
}

export function normalizeFocusedSapAction(action: unknown): string {
  return String(action || '').trim().toLowerCase();
}

export function resolveFocusedSapDelegate(action: string, params: unknown): string | undefined {
  switch (action) {
    case 'system': return 'inspectSapSystem';
    case 'read': return 'inspectAbapObject';
    case 'search': return 'searchObject';
    case 'table': return 'describeClassicTable';
    case 'dump': return 'readRuntimeDumps';
    case 'edit': return 'previewAbapChange';
    case 'create': return 'previewRepositoryObjectCreation';
    case 'check': return 'syntaxCheckCode';
    case 'test': return 'unitTestEvaluation';
    case 'debug': return 'debuggerStackTrace';
    case 'quality': return 'previewQualityCheck';
    case 'transport': return 'transportInfo';
    case 'transaction': return 'getTransaction';
    case 'import_status': return 'getTransportImportStatus';
    case 'trace':
      switch (isRecord(params) ? params.view : undefined) {
        case undefined:
        case 'list': return 'tracesList';
        case 'hitlist': return 'tracesHitList';
        case 'dbAccesses': return 'tracesDbAccess';
        case 'statements': return 'tracesStatements';
        default: return undefined;
      }
    case 'diagnose':
      if (isRecord(params)) {
        if (typeof params.from === 'string' || typeof params.to === 'string') return 'readRuntimeDumps';
        if (typeof params.tableName === 'string') return 'describeClassicTable';
        if (typeof params.objectName === 'string') return 'inspectAbapObject';
      }
      return 'inspectSapSystem';
    default: return undefined;
  }
}

function focusedSapArguments(tool: string, params: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case 'inspectSapSystem': return {};
    case 'tracesList':
    case 'tracesHitList':
    case 'tracesDbAccess':
    case 'tracesStatements': {
      const { view, ...traceParams } = params;
      return traceParams;
    }
    case 'previewRepositoryObjectCreation': return repositoryCreationParams(params);
    case 'transportInfo': {
      const { objectUrl, ...transportParams } = params;
      return { ...transportParams, objSourceUrl: transportParams.objSourceUrl ?? objectUrl };
    }
    default: return params;
  }
}

function repositoryCreationParams(params: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(params, 'objects')) return params;
  const invalid = (message: string): never => { throw new SafeAbapError('INVALID_CREATION_GRAPH', 'validate', message); };
  if (Object.keys(params).some(key => key !== 'objects' && key !== 'transportRequest')) {
    invalid('Use either repository creation fields or the legacy objects and transportRequest fields.');
  }
  const { objects, transportRequest } = params;
  if (!Array.isArray(objects) || objects.length < 1 || objects.length > 2 || !objects.every(isRecord)) {
    return invalid('Supply one object or one function group followed by its first function module.');
  }

  const [root, child] = objects;
  const objectKind = String(root.objectType || '').trim().toUpperCase();
  const { objectName: name, description, packageName, parentFunctionGroup, source } = root;
  if (objectKind === 'FUNCTION_GROUP' && child && String(child.objectType || '').trim().toUpperCase() === 'FUNCTION_MODULE') {
    if (parentFunctionGroup || source !== undefined || child.packageName
      || String(child.parentFunctionGroup || '').trim().toUpperCase() !== String(name || '').trim().toUpperCase()) {
      invalid('The function group must have no explicit source or parent, and its first module must name it as parent without supplying a package.');
    }
    return {
      objectKind, name, description, packageName, transportRequest,
      initialFunctionModule: { name: child.objectName, description: child.description, source: child.source }
    };
  }
  if (child || !['PROGRAM', 'FUNCTION_MODULE', 'FUNCTION_GROUP_INCLUDE'].includes(objectKind)) {
    invalid('Unsupported legacy creation graph. Use objectKind and the repository creation fields for other kinds.');
  }
  if (objectKind === 'PROGRAM') {
    if (parentFunctionGroup) invalid('PROGRAM must not provide parentFunctionGroup.');
    return { objectKind, name, description, packageName, source, transportRequest };
  }
  if (packageName) invalid(`${objectKind} must not provide packageName.`);
  return { objectKind, name, description, parentFunctionGroup, source, transportRequest };
}

function render(result: Record<string, unknown>): Record<string, unknown> {
  return jsonToolResult({ status: 'success', result });
}

function unwrapResult(value: unknown): unknown {
  if (isRecord(value)) {
    const payload = readInternalResult(value) ?? value.structuredContent;
    if (isRecord(payload)) {
      if ('result' in payload) return payload.result;
      if ('plan' in payload || payload.status === 'preview' || payload.status === 'unsupported') return payload;
    }
  }
  return value;
}

function nextStep(action: FocusedAction, result: unknown): string {
  if (action === 'edit' && isRecord(result) && result.codeChangeConfirmationMode === 'auto') {
    return 'Review the preview diff. applyAbapChange executes this plan without a confirmation dialog.';
  }
  if (action === 'edit') return 'Review the preview diff, then use the dedicated apply tool with its server-generated plan ID when ready.';
  if (action === 'create') {
    return isRecord(result) && result.status === 'preview'
      ? 'Review the creation plan, then use applyRepositoryObjectCreation with plan.creationPlanId when ready. Use getRepositoryObjectCreationStatus to check the plan.'
      : 'Review the creation preview result and any reported blocker.';
  }
  if (action === 'quality') return 'Review the frozen check scope, then runQualityCheck; in focused use sap(action=develop, params={action:call, tool:runQualityCheck, params:{qualityPlanId}}).';
  if (action === 'debug') return 'Use sapDebug in focused DEV to discover breakpoint, attach, variable and step operations.';
  if (action === 'diagnose' || action === 'system') return 'Use the returned capability or error category to choose the next focused action.';
  return 'Use the delegated result to decide the next task action.';
}

function doctorNextSteps(checks: Array<Record<string, unknown>>): string[] {
  if (checks.every(check => check.status === 'PASS')) return ['SAP ADT is reachable. Start with sap(action=help) or sap(action=read/search).'];
  return ['Review the failed or warning check details.', 'Fix configuration, SAP authorization, or ADT availability, then run sapDoctor again.'];
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
