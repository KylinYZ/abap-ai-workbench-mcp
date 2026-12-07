import { randomUUID } from 'node:crypto';
import { CLIENT_CAPABILITIES_META_KEY, isInputRequiredResult, Server } from '@modelcontextprotocol/server';
import type { CallToolResult, ListToolsResult } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { MultiSystemConfig, SapSystemConfig } from '../config/MultiSystemConfig.js';
import { toolOperationClass } from '../config/ToolOperationPolicy.js';
import { usesCompactToolCatalog } from '../config/ToolProfiles.js';
import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { mrtrCallBinding } from '../lib/MrtrElicitation.js';
import type { ToolDefinition } from '../types/tools.js';
import { SystemWorkerClient, WorkerTransportError } from './SystemWorkerClient.js';
import type { WorkerCall } from './SystemWorkerProtocol.js';

const SYSTEM_LIST = 'listSapSystems';
const TARGET_META = 'sap/target';
const CONTINUATION_TTL_MS = 15 * 60 * 1000;
const MAX_CONTINUATIONS = 1024;

const listSystemsTool: ToolDefinition = {
  name: SYSTEM_LIST,
  description: 'List configured SAP system aliases, roles, clients and local worker state. No SAP request is made.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};

interface Continuation {
  system: string;
  binding: string;
  worker: SystemWorkerClient;
  generation: number;
  requestState?: string;
  expires: number;
}

export class MultiSystemServer extends Server {
  private readonly workers = new Map<string, SystemWorkerClient>();
  private readonly catalogueWorkers = new Set<SystemWorkerClient>();
  private readonly continuations = new Map<string, Continuation>();
  private catalog?: Promise<ListToolsResult>;

  constructor(private readonly configuration: MultiSystemConfig, private readonly workerPath: string) {
    super({ name: 'abap-ai-workbench-mcp', version: '0.12.0' }, { capabilities: { tools: {} } });
    this.setRequestHandler('tools/list', () => this.getCatalog());
    this.setRequestHandler('tools/call', (request, ctx) => this.route({
      name: request.params.name,
      arguments: request.params.arguments ?? {},
      inputResponses: ctx.mcpReq.inputResponses,
      requestState: ctx.mcpReq.requestState(),
      clientCapabilities: (ctx.mcpReq.envelope as Record<string, unknown> | undefined)
        ?.[CLIENT_CAPABILITIES_META_KEY] as WorkerCall['clientCapabilities'] ?? this.getClientCapabilities()
    }, ctx.mcpReq.signal));
    this.onclose = () => this.closeWorkers();
  }

  static async serve(configuration: MultiSystemConfig, workerPath: string): Promise<void> {
    let server: MultiSystemServer | undefined;
    const handle = serveStdio(() => server = new MultiSystemServer(configuration, workerPath), {
      onerror: () => console.error('[serveStdio error] SAP MCP stdio transport failure.')
    });
    const stop = async () => {
      server?.closeWorkers();
      await handle.close();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.stdin.once('end', stop);
  }

  private closeWorkers(): void {
    for (const worker of this.workers.values()) worker.close();
    for (const worker of this.catalogueWorkers) worker.close();
    this.workers.clear();
    this.catalogueWorkers.clear();
    this.continuations.clear();
  }

  private getCatalog(): Promise<ListToolsResult> {
    this.catalog ??= this.buildCatalog().catch(error => {
      this.catalog = undefined;
      throw error;
    });
    return this.catalog;
  }

  private async buildCatalog(): Promise<ListToolsResult> {
    const byName = new Map<string, { tool: ToolDefinition; systems: string[] }>();
    const byProfile = new Map<string, ToolDefinition[]>();
    for (const system of this.configuration.systems.values()) {
      // Definitions depend on role, profile and configured BASIS, not host or credentials.
      const compact = usesCompactToolCatalog(system.environment.SAP_MCP_TOOL_PROFILE);
      const key = JSON.stringify([system.role, system.profile, compact, system.environment.SAP_MCP_BASIS_RELEASE]);
      let tools = byProfile.get(key);
      if (!tools) {
        tools = await this.loadSystemCatalog(system);
        byProfile.set(key, tools);
      }
      for (const tool of tools) {
        const found = byName.get(tool.name);
        if (found) {
          found.systems.push(system.id);
          if (tool.annotations?.readOnlyHint === false) found.tool = tool;
        }
        else byName.set(tool.name, { tool, systems: [system.id] });
      }
    }
    const tools = Array.from(byName.values(), ({ tool, systems }) => ({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          system: { type: 'string', enum: systems, description: 'SAP target alias. Use the same alias for preview, apply and status.' }
        },
        required: [...new Set([...(tool.inputSchema.required ?? []), 'system'])]
      }
    }));
    return { tools: [listSystemsTool, ...tools] } as ListToolsResult;
  }

  private async loadSystemCatalog(system: SapSystemConfig): Promise<ToolDefinition[]> {
    const worker = new SystemWorkerClient(this.workerPath, workerEnvironment(system, true));
    this.catalogueWorkers.add(worker);
    try {
      return await worker.request({ method: 'catalog' }) as ToolDefinition[];
    } catch {
      throw new McpError(ErrorCode.InternalError, `Unable to load tools for SAP system '${system.id}'. Check the system configuration.`);
    } finally {
      this.catalogueWorkers.delete(worker);
      worker.close();
    }
  }

  private listSystems(): CallToolResult {
    const systems = Array.from(this.configuration.systems.values(), system => ({
      system: system.id,
      client: system.client,
      role: system.role,
      profile: system.profile,
      state: this.workers.get(system.id)?.isReady ? 'worker-ready' : 'idle'
    }));
    return { content: [{ type: 'text', text: JSON.stringify({ systems }) }], structuredContent: { systems } };
  }

  private async route(call: WorkerCall, signal: AbortSignal) {
    const { system: alias, ...args } = call.arguments;
    if (call.name === SYSTEM_LIST) {
      if (Object.keys(call.arguments).length || call.requestState !== undefined || call.inputResponses !== undefined) {
        throw new McpError(ErrorCode.InvalidParams, 'listSapSystems takes no arguments.');
      }
      return this.listSystems();
    }
    const system = typeof alias === 'string' ? this.configuration.systems.get(alias) : undefined;
    if (!system) throw new McpError(ErrorCode.InvalidParams, 'Select a configured SAP target with the system argument. Use listSapSystems to see the aliases.');

    const binding = mrtrCallBinding(call.name, args);
    const continuation = this.resume(call, system, binding);
    const worker = continuation?.worker ?? this.getWorker(system);
    let result: unknown;
    try {
      result = await worker.request({ method: 'call', call: {
        ...call,
        arguments: args,
        requestState: continuation?.requestState
      } }, signal, continuation?.generation);
    } catch (error) {
      if (!(error instanceof WorkerTransportError)) throw error;
      const development = call.name === 'sap' && args.action === 'develop'
        && args.params && typeof args.params === 'object' && !Array.isArray(args.params)
        ? args.params as Record<string, unknown> : undefined;
      const operation = development?.action === 'call' && typeof development.tool === 'string'
        ? toolOperationClass(development.tool) : toolOperationClass(call.name);
      const unknown = error.requestDispatched && operation !== 'local' && operation !== 'read-only';
      const code = unknown ? 'OUTCOME_UNKNOWN' : error.code;
      const message = unknown
        ? 'The worker stopped before returning the result. Read SAP and audit independently before making another change.'
        : 'The SAP worker could not complete the request.';
      return { ...resultError(code, message), _meta: { [TARGET_META]: targetInfo(system) } };
    }
    if (isInputRequiredResult(result)) {
      const generation = worker.activeGeneration;
      if (generation === undefined) throw new McpError(ErrorCode.ConnectionClosed, 'SAP worker exited during confirmation. Recheck the original plan.');
      const token = this.remember({
        system: system.id, binding, worker, generation,
        requestState: result.requestState, expires: Date.now() + CONTINUATION_TTL_MS
      });
      return { ...result, requestState: token };
    }
    const completed = result as CallToolResult;
    return { ...completed, _meta: { ...completed._meta, [TARGET_META]: targetInfo(system) } };
  }

  private getWorker(system: SapSystemConfig): SystemWorkerClient {
    const existing = this.workers.get(system.id);
    if (existing && !existing.isClosed && existing.activeGeneration !== undefined) return existing;
    existing?.close();
    const worker = new SystemWorkerClient(this.workerPath, workerEnvironment(system, false));
    this.workers.set(system.id, worker);
    return worker;
  }

  private resume(call: WorkerCall, system: SapSystemConfig, binding: string): Continuation | undefined {
    if (call.requestState === undefined && call.inputResponses === undefined) return undefined;
    const token = typeof call.requestState === 'string' ? call.requestState : '';
    const entry = this.continuations.get(token);
    if (!entry || entry.expires <= Date.now() || entry.system !== system.id || entry.binding !== binding ||
        entry.worker.activeGeneration !== entry.generation) {
      throw new McpError(ErrorCode.InvalidParams, 'SAP confirmation state is invalid or expired for this target. Recheck the original plan before retrying.');
    }
    this.continuations.delete(token);
    return entry;
  }

  private remember(entry: Continuation): string {
    for (const [key, pending] of this.continuations) {
      if (pending.expires <= Date.now() || pending.generation !== pending.worker.activeGeneration) {
        this.continuations.delete(key);
      }
    }
    if (this.continuations.size >= MAX_CONTINUATIONS) throw new McpError(429, 'Too many SAP confirmations are pending.');
    const token = randomUUID();
    this.continuations.set(token, entry);
    return token;
  }
}

function targetInfo(system: SapSystemConfig) {
  return { system: system.id, client: system.client };
}

function resultError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}

function workerEnvironment(system: SapSystemConfig, catalogueOnly: boolean): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  const runtimeVariables = /^(APPDATA|HOME|HOMEDRIVE|HOMEPATH|LANG|LC_.+|LOCALAPPDATA|NODE_EXTRA_CA_CERTS|PATH|PATHEXT|SYSTEMDRIVE|SYSTEMROOT|TEMP|TMP|TZ|USERPROFILE|WINDIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_(FILE|DIR))$/i;
  for (const [key, value] of Object.entries(process.env)) {
    if (runtimeVariables.test(key)) environment[key] = value;
  }
  Object.assign(environment, system.environment, { SAP_MCP_WORKER_SYSTEM: system.id });
  if (catalogueOnly) {
    delete environment.SAP_PASSWORD;
    environment.SAP_MCP_WORKER_CATALOGUE = '1';
  } else if (system.passwordEnv) {
    const password = process.env[system.passwordEnv];
    if (!password?.trim()) {
      throw new McpError(ErrorCode.InvalidParams, `SAP system '${system.id}' requires environment variable ${system.passwordEnv}.`);
    }
    environment.SAP_PASSWORD = password;
  }
  return environment;
}
