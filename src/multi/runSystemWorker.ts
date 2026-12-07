import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';
import type { WorkerCall, WorkerNotification, WorkerRequest, WorkerResponse } from './SystemWorkerProtocol.js';

interface WorkerRuntime {
  getConfiguredToolCatalog(): ToolDefinition[];
  executeToolRequest(call: WorkerCall, signal: AbortSignal): Promise<unknown>;
}

export async function runSystemWorker(createRuntime: (catalogueOnly: boolean) => Promise<WorkerRuntime>): Promise<void> {
  const send = (message: WorkerNotification | WorkerResponse) => {
    if (process.connected) process.send?.(message, () => undefined);
  };
  process.once('disconnect', () => process.exit(0));
  const catalogueOnly = process.env.SAP_MCP_WORKER_CATALOGUE === '1';
  let runtime: WorkerRuntime;
  try {
    runtime = await createRuntime(catalogueOnly);
  } catch {
    send({ type: 'startupError', message: 'SAP system initialization failed. Check the target configuration and credential provider.' });
    process.disconnect?.();
    return;
  }
  const active = new Map<number, AbortController>();
  process.on('message', async (request: WorkerRequest) => {
    if (request.method === 'cancel') {
      active.get(request.requestId)?.abort();
      return;
    }
    const controller = new AbortController();
    active.set(request.id, controller);
    try {
      if (request.method === 'catalog') {
        send({ id: request.id, result: runtime.getConfiguredToolCatalog() });
      } else if (catalogueOnly) {
        send({ id: request.id, error: { code: ErrorCode.MethodNotFound, message: 'Only tool discovery is available.' } });
      } else {
        const result = await runtime.executeToolRequest(request.call, controller.signal);
        send({ id: request.id, result });
      }
    } catch (error) {
      send({ id: request.id, error: error instanceof McpError
        ? { code: error.code, message: error.message, data: error.data }
        : { code: ErrorCode.InternalError, message: 'SAP tool execution failed.' } });
    } finally {
      active.delete(request.id);
    }
  });
  send({ type: 'ready' });
}
