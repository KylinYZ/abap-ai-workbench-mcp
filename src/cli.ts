import { isAbsolute } from 'node:path';

export async function main(entryPath: string): Promise<void> {
  const systemWorker = Boolean(process.send && process.env.SAP_MCP_WORKER_SYSTEM);
  if (!systemWorker) {
    const [option, file, ...extra] = process.argv.slice(2);
    if (option !== '--config' || !file || !isAbsolute(file) || extra.length) {
      throw new Error('Start the server with --config <absolute TOML file path>.');
    }
    const { loadMultiSystemConfig } = await import('./config/MultiSystemConfig.js');
    const configuration = loadMultiSystemConfig(file);
    if (configuration.systems.size > 1) {
      setRuntimeEnvironment({});
      const { MultiSystemServer } = await import('./multi/MultiSystemServer.js');
      await MultiSystemServer.serve(configuration, entryPath);
      return;
    }
    const [system] = configuration.systems.values();
    await serveSingleSystem(system.environment);
    return;
  }

  const { AbapAdtServer } = await import('./AbapAdtServer.js');
  const { resolveSapPassword } = await import('./config/CredentialProvider.js');
  const { runSystemWorker } = await import('./multi/runSystemWorker.js');
  await runSystemWorker(async catalogueOnly => new AbapAdtServer(
    catalogueOnly ? 'catalogue-only' : await resolveSapPassword()
  ));
}

function setRuntimeEnvironment(environment: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (/^(?:SAP_|RFC_)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, environment);
}

export async function serveSingleSystem(environment: NodeJS.ProcessEnv): Promise<void> {
  setRuntimeEnvironment(environment);
  const { AbapAdtServer } = await import('./AbapAdtServer.js');
  const { resolveSapPassword } = await import('./config/CredentialProvider.js');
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
