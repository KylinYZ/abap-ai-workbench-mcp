import { resolve } from 'node:path';

export async function main(entryPath: string): Promise<void> {
  const systemWorker = Boolean(process.send && process.env.SAP_MCP_WORKER_SYSTEM);
  const multiSystemFile = process.env.SAP_MCP_CONFIG_FILE?.trim();
  if (!systemWorker && multiSystemFile) {
    if (process.env.SAP_MCP_ENV_FILE?.trim()) {
      throw new Error('SAP_MCP_CONFIG_FILE and SAP_MCP_ENV_FILE cannot be used together.');
    }
    const { loadMultiSystemConfig } = await import('./config/MultiSystemConfig.js');
    const { MultiSystemServer } = await import('./multi/MultiSystemServer.js');
    const configuration = loadMultiSystemConfig(resolve(multiSystemFile));
    await MultiSystemServer.serve(configuration, entryPath);
    return;
  }

  const { AbapAdtServer } = await import('./AbapAdtServer.js');
  const { resolveSapPassword } = await import('./config/CredentialProvider.js');
  if (systemWorker) {
    const { runSystemWorker } = await import('./multi/runSystemWorker.js');
    await runSystemWorker(async catalogueOnly => new AbapAdtServer(
      catalogueOnly ? 'catalogue-only' : await resolveSapPassword()
    ));
    return;
  }

  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const server = new AbapAdtServer(await resolveSapPassword());
  serveStdio(() => {
    void server.run();
    return server;
  }, {
    onerror: error => console.error('[serveStdio error]', error instanceof Error ? error.message : error)
  });
}

export function runCli(entryPath: string): void {
  main(entryPath).catch((error: unknown) => {
    console.error('Failed to start MCP server:', error);
    process.exit(1);
  });
}
