import { AdtErrorException } from '../adt/index.js';
import { DebugListenerRequestError } from '../adt/index.js';
import { SessionSupervisor } from '../lib/SessionSupervisor.js';
import { SafeAbapError } from '../safe/errors.js';
import type { ADTClient } from '../adt/index.js';
import { ToolExecutionGate } from '../lib/ToolExecutionGate.js';

function expired(status = 401): AdtErrorException {
  return AdtErrorException.create(status, {}, '', status === 400 ? 'Session timed out' : 'Unauthorized');
}

function fakeClient(reconnect: jest.Mock, loggedin = true): ADTClient {
  return { reconnect, loggedin } as unknown as ADTClient;
}

describe('SessionSupervisor', () => {
  test('reconnects once and replays a read operation once', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    let attempts = 0;

    await expect(supervisor.execute('searchObject', async () => {
      attempts += 1;
      if (attempts === 1) throw expired();
      return { ok: true };
    })).resolves.toEqual({ ok: true });

    expect(attempts).toBe(2);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(supervisor.snapshot().generation).toBe(1);
  });

  test('coalesces concurrent read recovery into one login', async () => {
    let release!: () => void;
    const reconnect = jest.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    let firstCalls = 0;
    let secondCalls = 0;

    const first = supervisor.execute('searchObject', async () => {
      firstCalls += 1;
      if (firstCalls === 1) throw expired();
      return 'first';
    });
    const second = supervisor.execute('objectStructure', async () => {
      secondCalls += 1;
      if (secondCalls === 1) throw expired();
      return 'second';
    });

    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledTimes(1);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
  });

  test('never replays a mutating operation after session expiry', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    let attempts = 0;

    await expect(supervisor.execute('setObjectSource', async () => {
      attempts += 1;
      throw expired();
    })).rejects.toMatchObject<Partial<SafeAbapError>>({ code: 'REMOTE_RESULT_UNKNOWN' });

    expect(attempts).toBe(1);
    expect(reconnect).not.toHaveBeenCalled();
  });

  test('does not consume a read-only SafeAbapError wrapping a listener-request failure', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    const wrapped = new SafeAbapError('VALIDATION_FAILED', 'CTS_PREFLIGHT', 'preview failed');
    Object.defineProperty(wrapped, 'cause', {
      value: new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', expired(400))
    });
    const operation = jest.fn(async () => { throw wrapped; });
    await expect(supervisor.execute('searchObject', operation)).rejects.toBe(wrapped);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('disconnected');
  });

  test('keeps an isolated sapDebug listener timeout outside stateful recovery', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect), {
      writeSessionRecovery: { canRecover: () => true }
    });
    const listenerError = new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', expired(400));
    const operation = jest.fn(async () => { throw listenerError; });
    await expect(supervisor.execute('sapDebug', operation)).rejects.toBe(listenerError);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('disconnected');
  });

  test('does not queue write recovery for an isolated listener request timeout', () => {
    const supervisor = new SessionSupervisor(fakeClient(jest.fn()), {
      writeSessionRecovery: { canRecover: () => true }
    });
    expect(supervisor.recordNonReplayableFailure(
      new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', expired(400))
    )).toBe(false);
    expect(supervisor.snapshot().writeRecoveryPending).toBe(false);
  });

  test('passes all sapDebug failures to delegated tool supervision', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect), {
      writeSessionRecovery: { canRecover: () => true }
    });
    let attempts = 0;
    const operation = jest.fn(async () => { throw expired(400); });
    await expect(supervisor.execute('sapDebug', operation)).rejects.toThrow('Session timed out');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('disconnected');
  });

  test('explicit logout blocks automatic recovery', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    await supervisor.execute('logout', async () => undefined);

    const operation = jest.fn(async () => { throw expired(); });
    await expect(supervisor.execute('searchObject', operation)).rejects
      .toMatchObject<Partial<SafeAbapError>>({ code: 'SESSION_EXPLICITLY_LOGGED_OUT' });
    expect(operation).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('explicitly-logged-out');
  });

  test('records keepalive degradation without exposing raw errors', () => {
    const supervisor = new SessionSupervisor(fakeClient(jest.fn()));
    supervisor.handleEvent({ type: 'keepalive-failure', status: 400, errorType: 'session-expired' });
    expect(supervisor.snapshot()).toMatchObject({ state: 'degraded', lastErrorType: 'session-expired' });
  });

  test('keeps the non-opt-in diagnostic shape and ignores recovery evidence', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect));
    expect(supervisor.recordNonReplayableFailure(expired(400))).toBe(false);
    await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
    const error = expired(400);
    await expect(supervisor.execute('setObjectSource', async () => { throw error; }))
      .rejects.toMatchObject({ code: 'REMOTE_RESULT_UNKNOWN' });
    expect(supervisor.snapshot()).toEqual({
      mode: 'stateful', state: 'degraded', generation: 0, lastErrorType: 'session-expired'
    });
    expect(reconnect).not.toHaveBeenCalled();
  });

  test.each([false, true])('preserves concurrent read singleflight with write recovery opt-in %s', async optIn => {
    let release!: () => void;
    const reconnect = jest.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const supervisor = new SessionSupervisor(fakeClient(reconnect), optIn
      ? { writeSessionRecovery: { canRecover: () => true } } : {});
    const first = jest.fn().mockRejectedValueOnce(expired()).mockResolvedValue('first');
    const second = jest.fn().mockRejectedValueOnce(expired(400)).mockResolvedValue('second');
    const results = [supervisor.execute('searchObject', first), supervisor.execute('objectStructure', second)];
    for (let turn = 0; turn < 10 && !release; turn++) await Promise.resolve();
    expect(reconnect).toHaveBeenCalledTimes(1);
    release();
    await expect(Promise.all(results)).resolves.toEqual(['first', 'second']);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  describe('opt-in creation write-session recovery', () => {
    function setup(enabled = true) {
      const reconnect = jest.fn().mockResolvedValue(undefined);
      const canRecover = jest.fn(() => true);
      const supervisor = new SessionSupervisor(fakeClient(reconnect), {
        enabled, writeSessionRecovery: { canRecover }
      });
      return { supervisor, reconnect, canRecover };
    }

    test('requires explicit ADT expiry evidence and does not retain raw response text', async () => {
      const { supervisor, reconnect } = setup();
      const ordinary = AdtErrorException.create(400, {}, '', 'Syntax error in source');
      expect(supervisor.recordNonReplayableFailure(ordinary)).toBe(false);
      expect(supervisor.recordNonReplayableFailure(new Error('Session timed out'))).toBe(false);
      expect(supervisor.recordNonReplayableFailure(new SafeAbapError('REMOTE_WRITE_FAILED', 'apply', 'Session timed out'))).toBe(false);
      expect(supervisor.recordNonReplayableFailure({ status: 400, message: 'Bad Request' })).toBe(false);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      expect(supervisor.recordNonReplayableFailure(AdtErrorException.create(400, {}, '',
        'Session timed out sensitive-response-value'))).toBe(true);
      expect(supervisor.snapshot()).toMatchObject({ state: 'degraded', writeRecoveryPending: true });
      expect(JSON.stringify(supervisor.snapshot())).not.toContain('sensitive-response-value');
      expect(reconnect).not.toHaveBeenCalled();
    });

    test('never reconnects or replays at the outer apply boundary', async () => {
      const { supervisor, reconnect } = setup();
      const operation = jest.fn(async () => {
        supervisor.recordNonReplayableFailure(expired(400));
        await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
        throw expired(400);
      });
      await expect(supervisor.execute('applyRepositoryObjectCreation', operation))
        .rejects.toMatchObject({ code: 'REMOTE_RESULT_UNKNOWN' });
      expect(operation).toHaveBeenCalledTimes(1);
      expect(reconnect).not.toHaveBeenCalled();
      expect(supervisor.snapshot().writeRecoveryPending).toBe(true);
    });

    test.each(['previewAbapObjectCreation', 'previewRepositoryObjectCreation'])(
      'recovers once at the next gated %s after apply cleanup', async toolName => {
      const { supervisor, reconnect } = setup();
      const gate = new ToolExecutionGate(1, 10);
      const stages: string[] = [];
      let fail!: () => void;
      const failingRequest = new Promise<void>(resolve => { fail = resolve; });
      const apply = supervisor.execute('applyRepositoryObjectCreation', () => gate.run(async () => {
        await failingRequest;
        try {
          const error = expired(400);
          supervisor.recordNonReplayableFailure(error);
          throw new SafeAbapError('REMOTE_WRITE_FAILED', 'apply', 'Creation failed');
        } finally {
          stages.push('cleanup');
        }
      }));
      const failedApply = expect(apply).rejects.toMatchObject({ code: 'REMOTE_WRITE_FAILED' });
      reconnect.mockImplementation(async () => { stages.push('reconnect'); });
      expect(reconnect).not.toHaveBeenCalled();
      fail();
      await failedApply;
      const preview = gate.run(() => supervisor.execute(toolName, async () => {
        await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(true);
        stages.push('preview');
        return 'prepared';
      }));
      await expect(preview).resolves.toBe('prepared');
      expect(stages).toEqual(['cleanup', 'reconnect', 'preview']);
      expect(reconnect).toHaveBeenCalledTimes(1);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      expect(supervisor.snapshot()).toMatchObject({ generation: 1, writeRecoveryPending: false });
    });

    test('defers while another operation is in flight or lock guard refuses', async () => {
      const { supervisor, reconnect, canRecover } = setup();
      supervisor.recordNonReplayableFailure(expired());
      let finish!: () => void;
      const active = supervisor.execute('lock', () => new Promise<void>(resolve => { finish = resolve; }));
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      await supervisor.execute('previewRepositoryObjectCreation', async () => {
        await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      });
      finish();
      await active;
      canRecover.mockReturnValue(false);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      expect(supervisor.snapshot().writeRecoveryPending).toBe(true);
      expect(reconnect).not.toHaveBeenCalled();
      canRecover.mockReturnValue(true);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(true);
    });

    test('coalesces recovery and holds incoming operations until reconnect settles', async () => {
      const { supervisor, reconnect } = setup();
      supervisor.recordNonReplayableFailure(expired());
      let release!: () => void;
      reconnect.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
      const recovery = supervisor.recoverWriteSessionIfNeeded();
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      const operation = jest.fn().mockResolvedValue('next');
      const incoming = supervisor.execute('createObject', operation);
      expect(operation).not.toHaveBeenCalled();
      release();
      await expect(recovery).resolves.toBe(true);
      await expect(incoming).resolves.toBe('next');
      expect(operation).toHaveBeenCalledTimes(1);
      expect(reconnect).toHaveBeenCalledTimes(1);
    });

    test('consumes failed recovery without triggering preview read replay', async () => {
      const { supervisor, reconnect } = setup();
      supervisor.recordNonReplayableFailure(expired());
      reconnect.mockRejectedValue(expired(400));
      const preview = jest.fn(async () => { await supervisor.recoverWriteSessionIfNeeded(); });
      await expect(supervisor.execute('previewRepositoryObjectCreation', preview))
        .rejects.toMatchObject({ code: 'REMOTE_RESULT_UNKNOWN', stage: 'session' });
      expect(preview).toHaveBeenCalledTimes(1);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(supervisor.snapshot().writeRecoveryPending).toBe(false);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
    });

    test.each(['login', 'logout', 'drop-session', 'reconnect'])('clears evidence on %s', async event => {
      const { supervisor, reconnect } = setup();
      supervisor.recordNonReplayableFailure(expired());
      if (event === 'login') await supervisor.execute('login', async () => undefined);
      else supervisor.handleEvent({ type: event as 'logout' | 'drop-session' | 'reconnect' });
      expect(supervisor.snapshot().writeRecoveryPending).toBe(false);
      if (event === 'logout') {
        await expect(supervisor.recoverWriteSessionIfNeeded()).rejects.toMatchObject({ code: 'SESSION_EXPLICITLY_LOGGED_OUT' });
        expect(supervisor.recordNonReplayableFailure(expired())).toBe(false);
      } else await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      expect(reconnect).not.toHaveBeenCalled();
    });

    test('logout during recovery blocks the waiting operation', async () => {
      const { supervisor, reconnect } = setup();
      supervisor.recordNonReplayableFailure(expired());
      let release!: () => void;
      reconnect.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
      const recovery = supervisor.recoverWriteSessionIfNeeded();
      const rejectedRecovery = expect(recovery).rejects.toMatchObject({ code: 'SESSION_EXPLICITLY_LOGGED_OUT' });
      const operation = jest.fn().mockResolvedValue('next');
      const incoming = supervisor.execute('createObject', operation);
      const rejectedIncoming = expect(incoming).rejects.toMatchObject({ code: 'SESSION_EXPLICITLY_LOGGED_OUT' });
      await supervisor.execute('logout', async () => undefined);
      release();
      await rejectedRecovery;
      await rejectedIncoming;
      expect(operation).not.toHaveBeenCalled();
      expect(supervisor.snapshot().state).toBe('explicitly-logged-out');
    });

    test('honors disabled recovery', async () => {
      const { supervisor, reconnect } = setup(false);
      expect(supervisor.recordNonReplayableFailure(expired())).toBe(false);
      await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(false);
      expect(reconnect).not.toHaveBeenCalled();
    });

    test('recovers inside the delegated focused creation preview', async () => {
      const { supervisor, reconnect } = setup();
      supervisor.recordNonReplayableFailure(expired());
      await supervisor.execute('sap', () => supervisor.execute('previewRepositoryObjectCreation', async () => {
        await expect(supervisor.recoverWriteSessionIfNeeded()).resolves.toBe(true);
      }));
      expect(reconnect).toHaveBeenCalledTimes(1);
    });

    test('retains the original health response and ignores write recovery on other releases', () => {
      const supervisor = new SessionSupervisor(fakeClient(jest.fn()), {
        writeSessionRecovery: { isApplicable: () => false, canRecover: () => true }
      });
      expect(supervisor.recordNonReplayableFailure(expired())).toBe(false);
      expect(supervisor.snapshot()).not.toHaveProperty('writeRecoveryPending');
    });
  });
});
