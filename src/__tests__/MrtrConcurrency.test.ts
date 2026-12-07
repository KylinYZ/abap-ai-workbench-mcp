import { AsyncLocalStorage } from 'node:async_hooks';
import { ConfirmationRequiredError, createMrtrElicitPort, mrtrCallBinding } from '../lib/MrtrElicitation.js';
import { ToolExecutionGate } from '../lib/ToolExecutionGate.js';

describe('request-scoped approval', () => {
  it('retains each request context when the write gate queues another caller', async () => {
    const context = new AsyncLocalStorage<string>();
    const gate = new ToolExecutionGate(1, 2);
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const first = context.run('first', () => gate.run(async () => {
      await blocker;
      return context.getStore();
    }));
    const second = context.run('second', () => gate.run(async () => context.getStore()));
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
  });

  it('binds approvals to nested business parameters independent of key order', async () => {
    const target = { plan: { id: 'a', object: 'ZPROG' } };
    const changed = { plan: { id: 'b', object: 'ZPROG' } };
    const reordered = { plan: { object: 'ZPROG', id: 'a' } };
    expect(mrtrCallBinding('apply', target)).toBe(mrtrCallBinding('apply', reordered));
    expect(mrtrCallBinding('apply', target)).not.toBe(mrtrCallBinding('apply', changed));
    const form = { message: 'Apply?', requestedSchema: { type: 'object' as const, properties: {} } };
    const port = createMrtrElicitPort('apply', target, undefined, undefined);
    const pending = await port(form, 1000).catch(error => error) as ConfirmationRequiredError;
    expect(pending).toBeInstanceOf(ConfirmationRequiredError);
    const response = { confirm: { action: 'accept', content: {} } };
    await expect(createMrtrElicitPort('apply', reordered, response, pending.requestState)(form, 1000))
      .resolves.toEqual({ action: 'accept', content: {} });
    await expect(createMrtrElicitPort('apply', changed, response, pending.requestState)(form, 1000))
      .rejects.toBeInstanceOf(ConfirmationRequiredError);
  });
});
