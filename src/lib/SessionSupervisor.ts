import type { ADTClient, SessionEvent } from '../adt/index.js';
import { isSessionExpiredError } from '../adt/index.js';
import { DebugListenerRequestError } from '../adt/index.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { toolOperationClass } from '../config/ToolOperationPolicy.js';
import { SafeAbapError } from '../safe/errors.js';

export type SessionHealthState =
  | 'connected'
  | 'degraded'
  | 'disconnected'
  | 'explicitly-logged-out';

export interface SessionHealthSnapshot {
  mode: 'stateful';
  state: SessionHealthState;
  generation: number;
  sessionAgeSeconds?: number;
  lastKeepaliveAt?: string;
  lastReconnectAt?: string;
  lastErrorType?: string;
  writeRecoveryPending?: boolean;
}

export interface SessionSupervisorOptions {
  enabled?: boolean;
  now?: () => number;
  /** Opt in only for the affected 751 creation client. Release/role scoping belongs to wiring. */
  writeSessionRecovery?: {
    isApplicable?: () => boolean;
    /** Called synchronously inside the caller-owned write gate, before any lock chain starts.
     * Must also reject recovery while outstanding locks or other session users exist.
     */
    canRecover: () => boolean;
  };
}

/** These preflight previews may recover the primary session while holding its write gate. */
export function isWriteSessionRecoveryBoundary(toolName: string): boolean {
  return ['previewAbapObjectCreation', 'previewRepositoryObjectCreation',
    'previewAbapChange', 'previewRepositoryObjectImport', 'previewRepositoryObjectCleanup'].includes(toolName);
}

/**
 * Owns stateful-session recovery at the MCP tool boundary. It deliberately
 * knows the operation class so only read-only work can be replayed.
 */
export class SessionSupervisor {
  private readonly now: () => number;
  private readonly enabled: boolean;
  private reconnectPromise?: Promise<void>;
  private generation = 0;
  private explicitlyLoggedOut = false;
  private state: SessionHealthState = 'disconnected';
  private sessionStartedAt?: number;
  private lastKeepaliveAt?: number;
  private lastReconnectAt?: number;
  private lastErrorType?: string;
  private activeOperations = 0;
  private readonly operationContext = new AsyncLocalStorage<string>();
  private writeRecoveryPromise?: Promise<void>;
  private pendingWriteRecoveryGeneration?: number;
  private readonly writeSessionRecovery?: SessionSupervisorOptions['writeSessionRecovery'];

  /** Focused delegation wrappers whose SAP traffic is owned by inner supervised tools. */
  private static readonly SESSION_DELEGATION_TOOLS = new Set(['sapDebug']);

  constructor(
    private readonly client: ADTClient,
    options: SessionSupervisorOptions = {}
  ) {
    this.now = options.now || (() => Date.now());
    this.enabled = options.enabled !== false;
    this.writeSessionRecovery = options.writeSessionRecovery;
  }

  async execute<T>(toolName: string, operation: () => Promise<T>): Promise<T> {
    const operationClass = toolOperationClass(toolName);
    if (toolName === 'login') {
      const result = await this.runOperation(toolName, operation);
      this.explicitlyLoggedOut = false;
      this.pendingWriteRecoveryGeneration = undefined;
      this.markConnected();
      return result;
    }
    if (toolName === 'logout') {
      this.explicitlyLoggedOut = true;
      this.pendingWriteRecoveryGeneration = undefined;
      try {
        return await this.runOperation(toolName, operation);
      } finally {
        this.state = 'explicitly-logged-out';
        this.sessionStartedAt = undefined;
      }
    }

    const isSessionIsolatedTool = SessionSupervisor.SESSION_DELEGATION_TOOLS.has(toolName);
    if (operationClass && operationClass !== 'local' && !isSessionIsolatedTool) this.assertLoginAllowed();

    // A new SAP operation must not enter a session while recovery is replacing it.
    if (operationClass !== 'local' && !isSessionIsolatedTool && this.writeRecoveryPromise) {
      await this.writeRecoveryPromise;
      this.assertLoginAllowed();
    }

    const observedGeneration = this.generation;
    try {
      const result = await this.runOperation(toolName, operation);
      if (operationClass && operationClass !== 'local' && !isSessionIsolatedTool && this.client.loggedin) this.markConnected();
      return result;
    } catch (error) {
      const isWrappedSafeError = error instanceof SafeAbapError;
      const sessionError = isWrappedSafeError ? error.cause : error;
      if (!this.ownsSessionFailure(toolName, sessionError) || !isSessionExpiredError(sessionError)) throw error;
      if (this.generation === observedGeneration) {
        this.markSessionFailure(sessionError);
        this.recordNonReplayableFailure(sessionError, observedGeneration);
      }

      if (operationClass === 'read-only' && this.enabled && !this.explicitlyLoggedOut
        && (!this.writeSessionRecovery || this.writeSessionRecovery.canRecover())) {
        await this.reconnectIfNeeded(observedGeneration);
        this.assertLoginAllowed();
        const result = await this.runOperation(toolName, operation);
        this.markConnected();
        return result;
      }

      if (operationClass && operationClass !== 'local' && operationClass !== 'read-only') {
        if (isWrappedSafeError) throw error;
        throw new SafeAbapError(
          'REMOTE_RESULT_UNKNOWN',
          'session',
          'The SAP session expired during a non-replayable operation. Inspect the remote state before retrying.'
        );
      }
      throw error;
    }
  }

  /** The focused sapDebug entry delegates SAP traffic to supervised inner tools.
   * Listener request failures are endpoint-specific and must never classify the
   * stateful session as expired.
   */
  private ownsSessionFailure(toolName: string, error: unknown): boolean {
    if (SessionSupervisor.SESSION_DELEGATION_TOOLS.has(toolName)) return false;
    return !SessionSupervisor.isListenerRequestFailure(error);
  }

  private static isListenerRequestFailure(error: unknown): boolean {
    return error instanceof DebugListenerRequestError && error.stage === 'DEBUG_LISTENER_REQUEST';
  }

  /** Record the original ADT failure before a workflow sanitizes or wraps it.
   * Only the existing ADT authentication/CSRF/explicit timeout classifier is trusted.
   * Ordinary 400s and workflow error messages cannot establish session expiry.
   * This method retains only a generation number and a fixed diagnostic code.
   */
  recordNonReplayableFailure(error: unknown, observedGeneration = this.generation): boolean {
    if (observedGeneration !== this.generation || !this.enabled || !this.writeRecoveryApplies() ||
        this.explicitlyLoggedOut || SessionSupervisor.isListenerRequestFailure(error) || !isSessionExpiredError(error)) return false;
    this.pendingWriteRecoveryGeneration = observedGeneration;
    this.markSessionFailure(error);
    return true;
  }

  get writeRecoveryPending(): boolean {
    return this.enabled && !this.explicitlyLoggedOut && this.writeRecoveryApplies() &&
      this.pendingWriteRecoveryGeneration === this.generation;
  }

  /** Bind this observer only to the primary stateful HTTP client. Capture the
   * generation before dispatch so late failures cannot degrade a replacement session.
   * The original failure still reaches the workflow unchanged and is never replayed.
   */
  async observeRequest<T>(operation: () => Promise<T>): Promise<T> {
    const observedGeneration = this.generation;
    try {
      return await operation();
    } catch (error) {
      this.recordNonReplayableFailure(error, observedGeneration);
      throw error;
    }
  }

  /** Invoke inside the existing write gate at the start of a preflight preview.
   * May run within the preview's execute() or before execute().
   * Never invoke at an outer apply/confirmation boundary or inside an active write workflow.
   * One attempt consumes the evidence, including when reconnect fails. No write is replayed.
   */
  async recoverWriteSessionIfNeeded(writeGateHeld = false): Promise<boolean> {
    this.assertLoginAllowed();
    const observedGeneration = this.pendingWriteRecoveryGeneration;
    const currentTool = this.operationContext.getStore();
    const insidePreflightPreview = this.activeOperations === 1 &&
      currentTool !== undefined && isWriteSessionRecoveryBoundary(currentTool);
    if (!writeGateHeld || !this.writeRecoveryPending || observedGeneration === undefined || this.reconnectPromise || this.writeRecoveryPromise ||
        (this.activeOperations !== 0 && !insidePreflightPreview) || !this.writeSessionRecovery?.canRecover()) return false;
    this.pendingWriteRecoveryGeneration = undefined;
    try {
      this.writeRecoveryPromise = this.reconnectIfNeeded(observedGeneration);
      await this.writeRecoveryPromise;
      this.assertLoginAllowed();
      return this.generation !== observedGeneration;
    } catch (error) {
      this.assertLoginAllowed();
      // Prevent the enclosing read-only preview from classifying this failed
      // recovery as a fresh expiry and replaying the preview/reconnect.
      throw new SafeAbapError('REMOTE_RESULT_UNKNOWN', 'session',
        'The SAP write-session recovery attempt failed. Inspect the session and log in explicitly before another creation attempt.');
    } finally {
      this.writeRecoveryPromise = undefined;
    }
  }

  private runOperation<T>(toolName: string, operation: () => Promise<T>): Promise<T> {
    if (!this.writeSessionRecovery || toolOperationClass(toolName) === 'local' ||
        ['sap', 'sapAdvanced', 'sapDebug'].includes(toolName)) return operation();
    return this.operationContext.run(toolName, async () => {
      this.activeOperations += 1;
      try {
        return await operation();
      } finally {
        this.activeOperations -= 1;
      }
    });
  }

  private writeRecoveryApplies(): boolean {
    return !!this.writeSessionRecovery && (this.writeSessionRecovery.isApplicable?.() ?? true);
  }

  private assertLoginAllowed(): void {
    if (!this.explicitlyLoggedOut) return;
    throw new SafeAbapError('SESSION_EXPLICITLY_LOGGED_OUT', 'session',
      'The SAP session was explicitly logged out; automatic login is disabled.');
  }

  handleEvent(event: SessionEvent): void {
    const timestamp = this.now();
    if (event.type === 'keepalive-success') {
      this.lastKeepaliveAt = timestamp;
      if (!this.explicitlyLoggedOut && this.pendingWriteRecoveryGeneration === undefined) this.state = 'connected';
      return;
    }
    if (event.type === 'keepalive-failure') {
      this.lastKeepaliveAt = timestamp;
      this.lastErrorType = event.errorType || 'request-failed';
      if (!this.explicitlyLoggedOut) this.state = 'degraded';
      return;
    }
    if (event.type === 'reconnect') {
      this.pendingWriteRecoveryGeneration = undefined;
      this.sessionStartedAt = undefined;
      this.markConnected();
      this.lastReconnectAt = timestamp;
      return;
    }
    if (event.type === 'logout') {
      if (this.writeRecoveryApplies()) this.explicitlyLoggedOut = true;
      this.pendingWriteRecoveryGeneration = undefined;
      this.state = 'explicitly-logged-out';
      this.sessionStartedAt = undefined;
      return;
    }
    if (event.type === 'drop-session') {
      this.pendingWriteRecoveryGeneration = undefined;
      if (!this.explicitlyLoggedOut) this.state = 'disconnected';
    }
  }

  snapshot(): SessionHealthSnapshot {
    const timestamp = this.now();
    return {
      mode: 'stateful',
      state: this.state,
      generation: this.generation,
      ...(this.sessionStartedAt !== undefined
        ? { sessionAgeSeconds: Math.max(0, Math.floor((timestamp - this.sessionStartedAt) / 1000)) } : {}),
      ...(this.lastKeepaliveAt ? { lastKeepaliveAt: new Date(this.lastKeepaliveAt).toISOString() } : {}),
      ...(this.lastReconnectAt ? { lastReconnectAt: new Date(this.lastReconnectAt).toISOString() } : {}),
      ...(this.writeRecoveryApplies() ? { writeRecoveryPending: this.pendingWriteRecoveryGeneration !== undefined } : {}),
      ...(this.lastErrorType ? { lastErrorType: this.lastErrorType } : {})
    };
  }

  private async reconnectIfNeeded(observedGeneration: number): Promise<void> {
    if (this.generation !== observedGeneration) return;
    if (!this.reconnectPromise) {
      this.reconnectPromise = this.client.reconnect()
        .then(() => {
          this.generation += 1;
          this.pendingWriteRecoveryGeneration = undefined;
          this.sessionStartedAt = undefined;
          this.markConnected();
          this.lastReconnectAt = this.now();
        })
        .catch(error => {
          this.state = 'disconnected';
          this.markSessionFailure(error);
          throw error;
        })
        .finally(() => {
          this.reconnectPromise = undefined;
        });
    }
    await this.reconnectPromise;
  }

  private markConnected(): void {
    if (this.explicitlyLoggedOut || this.pendingWriteRecoveryGeneration !== undefined) return;
    this.state = 'connected';
    this.sessionStartedAt ??= this.now();
    this.lastErrorType = undefined;
  }

  private markSessionFailure(error: unknown): void {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? String((error as { status: number }).status)
      : undefined;
    this.lastErrorType = status ? `session-expired-${status}` : 'session-expired';
    if (!this.explicitlyLoggedOut) this.state = 'degraded';
  }
}
