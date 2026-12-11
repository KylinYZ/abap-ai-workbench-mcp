import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import configuration from '../dist/config/MultiSystemConfig.js';
import credentials from '../dist/config/CredentialProvider.js';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const runner = fileURLToPath(new URL('./single-system-smoke-runner.mjs', import.meta.url));

export function singleSystemSmokeEnvironment(configFile) {
  if (!configFile || configFile.startsWith('--')) throw new Error('Pass a dedicated DEV SAP MCP TOML file path.');
  const { systems } = configuration.loadMultiSystemConfig(configFile);
  const [target] = systems.values();
  if (systems.size !== 1 || target.role !== 'DEV') throw new Error('Smoke requires exactly one configured DEV target.');
  return { ...target.environment };
}

export async function singleSystemSmokeCredentials(configFile) {
  const environment = singleSystemSmokeEnvironment(configFile);
  environment.SAP_PASSWORD = await credentials.resolveSapPassword(environment, () => {});
  return environment;
}

export function smokeServerLaunch(configFile, overrides = {}) {
  singleSystemSmokeEnvironment(configFile);
  const file = resolve(configFile);
  const args = Object.keys(overrides).length === 0
    ? [entry, '--config', file]
    : [runner, file, JSON.stringify(overrides)];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
    typeof value === 'string' && !/^(?:SAP_|RFC_)/i.test(key)
  ));
  return { args, env };
}
