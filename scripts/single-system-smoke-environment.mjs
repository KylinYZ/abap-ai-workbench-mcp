import { resolve } from 'node:path';

const targetVariables = new Set([
  'SAP_MCP_CONFIG_FILE', 'SAP_MCP_ENV_FILE', 'SAP_MCP_SYSTEM_ROLE',
  'SAP_MCP_CREDENTIAL_COMMAND', 'SAP_MCP_CREDENTIAL_TARGET', 'SAP_MCP_REQUIRE_EXTERNAL_CREDENTIAL',
  'SAP_URL', 'SAP_USER', 'SAP_PASSWORD', 'SAP_CLIENT', 'SAP_LANGUAGE', 'RFC_SYSNR'
]);

export function singleSystemSmokeEnvironment(environmentFile) {
  const inherited = Object.entries(process.env).filter(([key, value]) =>
    typeof value === 'string' && !targetVariables.has(key.toUpperCase())
  );
  return { ...Object.fromEntries(inherited), SAP_MCP_ENV_FILE: resolve(environmentFile) };
}
