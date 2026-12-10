import { AdtErrorException } from '../adt/index.js';
import { DebugListenerRequestError } from '../adt/index.js';
import { SessionSupervisor } from '../lib/SessionSupervisor.js';
import { SafeAbapError } from '../safe/errors.js';
import type { ADTClient } from '../adt/index.js';

function expired(status = 400): AdtErrorException {
  return AdtErrorException.create(status, {}, '', status === 400 ? 'Session timed out' : 'Unauthorized');
}

function fakeClient(reconnect: jest.Mock): ADTClient {
  return { reconnect, loggedin: true } as unknown as ADTClient;
}

describe('SessionSupervisor debug listener isolation', () => {
  test.each([
    ['sapDebug'],
    ['debuggerListen'],
    ['searchObject']
  ])('keeps %s outside stateful recovery for a direct listener request failure', async toolName => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect), {
      writeSessionRecovery: { canRecover: () => true }
    });
    const operation = jest.fn(async () => {
      throw new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', expired());
    });
    await expect(supervisor.execute(toolName, operation))
      .rejects.toBeInstanceOf(DebugListenerRequestError);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('disconnected');
  });

  test('does not unwrap a read-only SafeAbapError cause for listener request failures', async () => {
    const reconnect = jest.fn().mockResolvedValue(undefined);
    const supervisor = new SessionSupervisor(fakeClient(reconnect), {
      writeSessionRecovery: { canRecover: () => true }
    });
    const failure = new SafeAbapError('VALIDATION_FAILED', 'CTS_PREFLIGHT', 'preview failed');
    Object.defineProperty(failure, 'cause', {
      value: new DebugListenerRequestError('DEBUG_LISTENER_REQUEST', expired())
    });
    const operation = jest.fn(async () => { throw failure; });
    await expect(supervisor.execute('searchObject', operation)).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(supervisor.snapshot().state).toBe('disconnected');
  });
});
