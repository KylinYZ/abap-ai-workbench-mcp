import cli from '../dist/cli.js';
import { singleSystemSmokeEnvironment } from './single-system-smoke-environment.mjs';

const [, , configFile, settings] = process.argv;
const environment = singleSystemSmokeEnvironment(configFile);

// These script-specific settings preserve the smoke scenarios. The target and
// credentials are loaded only from the original TOML file.
const testSettings = new Set([
  'RFC_SYSNR', 'SAP_MCP_TOOL_PROFILE', 'SAP_MCP_LOG_LEVEL', 'SAP_MCP_CONFIRMATION_MODE',
  'SAP_MCP_AUDIT_PATH', 'SAP_MCP_ADT_TIMEOUT_MS',
  'SAP_MCP_MAX_CONCURRENT_TOOLS', 'SAP_MCP_MAX_READ_CONCURRENT_TOOLS', 'SAP_MCP_MAX_QUEUED_TOOLS',
  'SAP_MCP_SESSION_RECOVERY', 'SAP_MCP_STATELESS_READS', 'SAP_MCP_QUERY_DEFAULT_ROWS',
  'SAP_MCP_QUERY_MAX_ROWS', 'SAP_MCP_SEARCH_DEFAULT_RESULTS', 'SAP_MCP_SEARCH_MAX_RESULTS',
  'SAP_MCP_MAX_RESPONSE_BYTES', 'SAP_MCP_SOURCE_CACHE_MAX_ENTRIES',
  'SAP_MCP_SOURCE_CACHE_MAX_ITEM_BYTES', 'SAP_MCP_SOURCE_CACHE_TTL_SECONDS'
]);
for (const [name, value] of Object.entries(JSON.parse(settings))) {
  if (!testSettings.has(name) || (value !== null && typeof value !== 'string')) {
    throw new Error(`Unsupported smoke setting ${name}.`);
  }
  if (value === null) delete environment[name];
  else environment[name] = value;
}
await cli.serveSingleSystem(environment);
