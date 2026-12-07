export interface WorkerCall {
  name: string;
  arguments: Record<string, unknown>;
  inputResponses?: Record<string, unknown>;
  requestState?: unknown;
  clientCapabilities?: {
    elicitation?: {
      form?: unknown;
    };
  };
}

export type WorkerRequest =
  | { id: number; method: 'call'; call: WorkerCall }
  | { id: number; method: 'catalog' }
  | { id: number; method: 'cancel'; requestId: number };

export type WorkerResponse =
  | { id: number; result: unknown }
  | { id: number; error: { code: number; message: string; data?: unknown } };

export type WorkerNotification =
  | { type: 'ready' }
  | { type: 'startupError'; message: string; data?: unknown };
