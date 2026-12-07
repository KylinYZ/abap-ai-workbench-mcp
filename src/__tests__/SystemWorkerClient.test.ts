import path from 'path';
import {
  SystemWorkerClient,
  WorkerCallError,
  WorkerTransportError,
} from '../multi/SystemWorkerClient';

const fixturePath = path.join(
  __dirname,
  'fixtures',
  'system-worker-fixture.cjs',
);

async function waitFor(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !condition(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('SystemWorkerClient', () => {
  it('shares one IPC channel for concurrent catalog and call requests', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    const catalog = client.request({ method: 'catalog' });
    const call = client.request({
      method: 'call',
      call: { name: 'healthcheck', arguments: { target: 'ed1' } },
    });

    await expect(catalog).resolves.toEqual({ tools: [] });
    await expect(call).resolves.toBe('fixture result');
    expect(client.isReady).toBe(true);
    expect(client.activeGeneration).toBeDefined();

    const activeGeneration = client.activeGeneration;
    await expect(
      client.request({ method: 'catalog' }, undefined, activeGeneration),
    ).resolves.toEqual({ tools: [] });

    client.close();
    await waitFor(() => client.lastGeneration > 0 && client.isClosed);
  });

  it('maps worker business errors separately from transport failures', async () => {
    const client = new SystemWorkerClient(fixturePath, {});

    await expect(
      client.request({
        method: 'call',
        call: { name: 'failBusiness', arguments: {} },
      }),
    ).rejects.toMatchObject({
      code: -32000,
      message: 'fixture business failure',
    });
    await expect(
      client.request({
        method: 'call',
        call: { name: 'failBusiness', arguments: {} },
      }),
    ).rejects.toBeInstanceOf(WorkerCallError);

    client.close();
    await waitFor(() => client.isClosed);
  });

  it('marks a pending request as dispatched when the child exits', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    const pending = client.request({
      method: 'call',
      call: { name: 'sap', arguments: { mode: 'exit' } },
    });

    await expect(pending).rejects.toBeInstanceOf(WorkerTransportError);
    await expect(pending).rejects.toMatchObject({
      code: 'WORKER_CHILD_EXITED',
      requestDispatched: true,
    });
    await waitFor(() => client.activeGeneration === undefined);
    client.close();
    await waitFor(() => client.isClosed);
  });

  it('fails pending requests with their own dispatched state on close', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    await client.request({ method: 'catalog' });
    const pending = client.request({
      method: 'call',
      call: { name: 'sap', arguments: { mode: 'hang' } },
    });
    await Promise.resolve();
    client.close();

    await expect(pending).rejects.toMatchObject({
      code: 'WORKER_CLIENT_CLOSED',
      requestDispatched: true,
    });
    expect(client.isClosed).toBe(true);
    await waitFor(() => client.activeGeneration === undefined);
  });

  it('cancels a dispatched call and does not accept a late response as success', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    await client.request({ method: 'catalog' });
    const controller = new AbortController();
    const pending = client.request(
      { method: 'call', call: { name: 'sap', arguments: { mode: 'hang' } } },
      controller.signal,
    );
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: 'WORKER_REQUEST_CANCELED',
      requestDispatched: true,
    });
    client.close();
    await waitFor(() => client.isClosed);
  });

  it('rejects a pre-dispatch cancellation without spawning a worker', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new SystemWorkerClient(fixturePath, {});

    await expect(
      client.request(
        { method: 'call', call: { name: 'sap', arguments: {} } },
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: 'WORKER_REQUEST_CANCELED',
      requestDispatched: false,
    });
    expect(client.activeGeneration).toBeUndefined();
    expect(client.isClosed).toBe(false);
  });

  it('rejects an existing-child resume after the child generation ends', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    await client.request({ method: 'catalog' });
    const generation = client.activeGeneration;
    const exiting = client.request({ method: 'call', call: { name: 'sap', arguments: { mode: 'exit' } } });
    await expect(exiting).rejects.toMatchObject({ code: 'WORKER_CHILD_EXITED' });

    await expect(
      client.request(
        { method: 'call', call: { name: 'sap', arguments: {} } },
        undefined,
        generation,
      ),
    ).rejects.toMatchObject({
      code: 'WORKER_CHILD_GENERATION_MISMATCH',
      requestDispatched: false,
    });
    client.close();
    await waitFor(() => client.isClosed);
  });

  it('enforces the bounded pending queue before spawning extra work', async () => {
    const client = new SystemWorkerClient(fixturePath, {});
    const pending = Array.from({ length: 100 }, () =>
      client.request({
        method: 'call',
        call: { name: 'sap', arguments: { mode: 'hang' } },
      }),
    );

    await expect(client.request({ method: 'catalog' })).rejects.toMatchObject({
      code: 'WORKER_PENDING_LIMIT',
      requestDispatched: false,
    });
    client.close();
    await Promise.allSettled(pending);
    await waitFor(() => client.isClosed);
  });

  it('maps fixture startup errors to startup failure with no dispatch', async () => {
    const client = new SystemWorkerClient(fixturePath, {
      TEST_WORKER_MODE: 'startup-error',
    });

    await expect(client.request({ method: 'catalog' })).rejects.toMatchObject({
      code: 'WORKER_STARTUP_FAILED',
      requestDispatched: false,
    });
    await waitFor(() => client.activeGeneration === undefined);
    client.close();
    await waitFor(() => client.isClosed);
  });
});
