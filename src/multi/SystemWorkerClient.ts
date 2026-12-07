import { fork } from 'child_process';
import type { ChildProcess } from 'child_process';
import {
  type WorkerCall,
  type WorkerNotification,
  type WorkerRequest,
  type WorkerResponse,
} from './SystemWorkerProtocol';

export type WorkerRequestPayload =
  | { method: 'catalog' }
  | { method: 'call'; call: WorkerCall };

export class WorkerTransportError extends Error {
  readonly code: string;
  readonly requestDispatched: boolean;
  readonly data?: unknown;

  constructor(
    code: string,
    message: string,
    requestDispatched: boolean,
    data?: unknown,
  ) {
    super(message);
    this.name = 'WorkerTransportError';
    this.code = code;
    this.requestDispatched = requestDispatched;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export class WorkerCallError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'WorkerCallError';
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

interface PendingRequest {
  request: WorkerRequest;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  requestDispatched: boolean;
  signal?: AbortSignal;
  abortListener?: () => void;
}

const ERROR_CODES = {
  CLIENT_CLOSED: 'WORKER_CLIENT_CLOSED',
  CHILD_EXITED: 'WORKER_CHILD_EXITED',
  CHILD_GENERATION_MISMATCH: 'WORKER_CHILD_GENERATION_MISMATCH',
  STARTUP_FAILED: 'WORKER_STARTUP_FAILED',
  STARTUP_TIMEOUT: 'WORKER_STARTUP_TIMEOUT',
  PENDING_LIMIT: 'WORKER_PENDING_LIMIT',
  CANCELED: 'WORKER_REQUEST_CANCELED',
} as const;

const STARTUP_TIMEOUT_MS = 15_000;
const MAX_PENDING_REQUESTS = 100;

export class SystemWorkerClient {
  private readonly workerPath: string;
  private readonly environment: NodeJS.ProcessEnv;
  private child?: ChildProcess;
  private startup?: Promise<void>;
  private childGenerationCounter = 0;
  private activeChildGeneration?: number;
  private lastChildGeneration = 0;
  private closed = false;
  private ready = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(workerPath: string, environment: NodeJS.ProcessEnv) {
    this.workerPath = workerPath;
    this.environment = { ...environment };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeGeneration(): number | undefined {
    return this.activeChildGeneration;
  }

  get lastGeneration(): number {
    return this.lastChildGeneration;
  }

  get isReady(): boolean {
    return this.ready;
  }

  async request(
    payload: WorkerRequestPayload,
    signal?: AbortSignal,
    expectedGeneration?: number,
  ): Promise<unknown> {
    if (this.closed) {
      throw new WorkerTransportError(
        ERROR_CODES.CLIENT_CLOSED,
        'Worker client is closed',
        false,
        { generation: this.lastChildGeneration },
      );
    }
    if (signal?.aborted) {
      throw new WorkerTransportError(
        ERROR_CODES.CANCELED,
        'Request was canceled before dispatch',
        false,
      );
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new WorkerTransportError(
        ERROR_CODES.PENDING_LIMIT,
        `Pending worker request limit exceeded (${MAX_PENDING_REQUESTS})`,
        false,
      );
    }

    const startupPromise = this.resolveStartup(expectedGeneration);
    const requestChild = this.child;
    const id = this.nextRequestId++;
    const request: WorkerRequest =
      payload.method === 'call'
        ? { id, method: 'call', call: payload.call }
        : { id, method: 'catalog' };

    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = {
        request,
        resolve,
        reject,
        requestDispatched: false,
        signal,
      };
      this.pending.set(id, pending);

      if (signal) {
        pending.abortListener = () => {
          if (this.pending.get(id) !== pending) {
            return;
          }
          if (pending.requestDispatched) {
            this.send({
              id: this.nextRequestId++,
              method: 'cancel',
              requestId: id,
            });
          }
          this.rejectPending(
            id,
            new WorkerTransportError(
              ERROR_CODES.CANCELED,
              'Request was canceled',
              pending.requestDispatched,
            ),
          );
        };
        signal.addEventListener('abort', pending.abortListener, { once: true });
      }

      void startupPromise.then(() => {
        const current = this.pending.get(id);
        if (this.closed || !current || current.request.id !== id) {
          return;
        }
        const child = this.child;
        if (!child || child !== requestChild || !child.connected || !child.channel) {
          throw new WorkerTransportError(
            ERROR_CODES.CHILD_EXITED,
            'Worker IPC channel is unavailable',
            false,
            { generation: this.lastChildGeneration },
          );
        }

        pending.requestDispatched = true;
        child.send(request, (sendError?: Error | null) => {
          if (this.pending.get(id) !== pending || !sendError) {
            return;
          }
          this.rejectPending(
            id,
            new WorkerTransportError(
              ERROR_CODES.CHILD_EXITED,
              'IPC failed while dispatching request to worker',
              true,
              {
                generation: this.activeChildGeneration,
                cause: sendError.message,
              },
            ),
          );
        });
      }).catch((error: unknown) => {
        this.rejectPending(id, this.toTransportError(error, false));
      });
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.detachChild('Worker client closed');
  }

  private resolveStartup(expectedGeneration?: number): Promise<void> {
    if (expectedGeneration === undefined) {
      return this.ensureStartup();
    }
    if (
      this.activeChildGeneration !== expectedGeneration ||
      !this.child ||
      !this.startup
    ) {
      return Promise.reject(
        new WorkerTransportError(
          ERROR_CODES.CHILD_GENERATION_MISMATCH,
          'Worker child generation is not active',
          false,
          {
            expectedGeneration,
            activeGeneration: this.activeChildGeneration,
            lastGeneration: this.lastChildGeneration,
          },
        ),
      );
    }
    return this.startup;
  }

  private ensureStartup(): Promise<void> {
    if (!this.startup) {
      this.childGenerationCounter += 1;
      this.lastChildGeneration = this.childGenerationCounter;
      this.activeChildGeneration = this.childGenerationCounter;
      this.startup = this.startChild();
      void this.startup.catch(() => undefined);
    }
    return this.startup;
  }

  private startChild(): Promise<void> {
    const child = fork(this.workerPath, [], {
      env: this.environment,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    this.child = child;

    child.once('exit', () => {
      if (this.child !== child) return;
      this.ready = false;
      this.startup = undefined;
      this.activeChildGeneration = undefined;
      this.child = undefined;
      this.failPendingRequests(
        ERROR_CODES.CHILD_EXITED,
        'Worker process exited',
        { generation: this.lastChildGeneration },
      );
    });
    child.once('error', (error: Error) => {
      if (this.child !== child) return;
      this.ready = false;
      this.startup = undefined;
      this.activeChildGeneration = undefined;
      this.child = undefined;
      this.failPendingRequests(
        ERROR_CODES.CHILD_EXITED,
        error.message,
        { generation: this.lastChildGeneration },
      );
    });

    return new Promise<void>((resolve, reject) => {
      const startupTimeout = setTimeout(() => {
        const error = new WorkerTransportError(
          ERROR_CODES.STARTUP_TIMEOUT,
          `Worker startup timed out after ${STARTUP_TIMEOUT_MS}ms`,
          false,
        );
        if (this.child === child) this.failStartup(error);
        reject(error);
      }, STARTUP_TIMEOUT_MS);
      startupTimeout.unref();

      const messageListener = (message: unknown) => {
        if (this.child !== child) return;
        if (this.isNotification(message, 'ready')) {
          clearTimeout(startupTimeout);
          this.ready = true;
          resolve();
          return;
        }
        if (this.isNotification(message, 'startupError')) {
          clearTimeout(startupTimeout);
          if (typeof message.message !== 'string') {
            return;
          }
          const error = new WorkerTransportError(
            ERROR_CODES.STARTUP_FAILED,
            message.message,
            false,
            message.data,
          );
          this.failStartup(error);
          reject(error);
          return;
        }
        if (this.isResponse(message)) {
          this.completePending(message);
        }
      };
      child.on('message', messageListener);

      child.once('exit', (code, signalValue) => {
        clearTimeout(startupTimeout);
        reject(
          new WorkerTransportError(
            ERROR_CODES.CHILD_EXITED,
            'Worker exited before becoming ready',
            false,
            {
              code,
              signal: signalValue,
              generation: this.lastChildGeneration,
            },
          ),
        );
      });
    });
  }

  private send(request: WorkerRequest): void {
    const child = this.child;
    if (!child || !child.connected || !child.channel) {
      return;
    }
    child.send(request, () => undefined);
  }

  private detachChild(reason: string): void {
    const child = this.child;
    this.startup = undefined;
    this.activeChildGeneration = undefined;
    this.child = undefined;
    this.ready = false;
    this.failPendingRequests(
      ERROR_CODES.CLIENT_CLOSED,
      reason,
      { generation: this.lastChildGeneration },
    );
    if (!child) {
      return;
    }
    child.removeAllListeners('message');
    child.once('exit', () => child.removeAllListeners());
    child.once('error', () => child.removeAllListeners());
    child.kill();
    if (child.connected) child.disconnect();
  }

  private failStartup(error: WorkerTransportError): void {
    const child = this.child;
    this.startup = undefined;
    this.activeChildGeneration = undefined;
    this.child = undefined;
    this.ready = false;
    this.failPendingRequests(
      error.code,
      error.message,
      { generation: this.lastChildGeneration },
    );
    if (!child || !child.connected) {
      return;
    }
    child.kill();
    if (child.connected) child.disconnect();
  }

  private completePending(response: WorkerResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.removePending(pending);
    this.pending.delete(response.id);
    if ('error' in response) {
      pending.reject(
        new WorkerCallError(
          response.error.code,
          response.error.message,
          response.error.data,
        ),
      );
      return;
    }
    pending.resolve(response.result);
  }

  private rejectPending(id: number, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }
    this.removePending(pending);
    this.pending.delete(id);
    pending.reject(error);
  }

  private failPendingRequests(
    code: string,
    message: string,
    data?: unknown,
  ): void {
    const pendingRequests = [...this.pending.values()];
    this.pending.clear();
    for (const pending of pendingRequests) {
      this.removePending(pending);
      pending.reject(
        new WorkerTransportError(code, message, pending.requestDispatched, data),
      );
    }
  }

  private removePending(pending: PendingRequest): void {
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener('abort', pending.abortListener);
    }
    pending.abortListener = undefined;
  }

  private toTransportError(
    error: unknown,
    requestDispatched: boolean,
  ): WorkerTransportError {
    if (error instanceof WorkerTransportError) {
      return error;
    }
    return new WorkerTransportError(
      ERROR_CODES.CHILD_EXITED,
      error instanceof Error ? error.message : 'Worker transport failed',
      requestDispatched,
    );
  }

  private isNotification(
    message: unknown,
    type: 'ready',
  ): message is Extract<WorkerNotification, { type: 'ready' }>;
  private isNotification(
    message: unknown,
    type: 'startupError',
  ): message is Extract<WorkerNotification, { type: 'startupError' }>;
  private isNotification(message: unknown, type: WorkerNotification['type']) {
    return (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === type
    );
  }

  private isResponse(message: unknown): message is WorkerResponse {
    return (
      typeof message === 'object' &&
      message !== null &&
      'id' in message &&
      typeof message.id === 'number' &&
      ('result' in message || 'error' in message)
    );
  }
}
