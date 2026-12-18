import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const configFile = fileURLToPath(new URL('./fixtures/single-system-smoke.toml', import.meta.url));
const childEnvironment = {
  SAP_URL: 'https://ignored.example.test', SAP_USER: 'ignored', SAP_PASSWORD: 'ignored',
  SAP_CLIENT: '999', SAP_MCP_SYSTEM_ROLE: 'PRD', SAP_MCP_TOOL_PROFILE: 'safe',
  SAP_MCP_ENV_FILE: 'ignored.env', SAP_MCP_CONFIG_FILE: configFile
};
const withoutConfig = spawnSync(process.execPath, ['./dist/index.js'], {
  env: { ...process.env, ...childEnvironment }, encoding: 'utf8', timeout: 10_000
});
if (withoutConfig.status !== 1 || !withoutConfig.stderr.includes('--config')) {
  throw new Error('The server must reject an environment-only launch.');
}

const client = new Client({ name: 'focused-entrypoint-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['./dist/index.js', '--config', configFile],
  cwd: process.cwd(),
  env: childEnvironment,
  stderr: 'pipe'
});

try {
  await client.connect(transport);
  const listed = await client.listTools();
  const names = listed.tools.map(tool => tool.name);
  const healthResponse = await client.callTool({ name: 'healthcheck' });
  const health = JSON.parse(healthResponse.content.find(item => item.type === 'text').text);
  const helpResponse = await client.callTool({ name: 'sap', arguments: { action: 'help' } });
  const text = helpResponse.content?.find(item => item.type === 'text')?.text || '';
  const payload = JSON.parse(text);
  const actions = payload?.result?.actions || [];
  const passed = names.length === 18
    && health.configuredTarget?.client === '300'
    && health.configuredTarget?.systemRole === 'DEV'
    && listed.tools.every(tool => tool.inputSchema.properties?.system === undefined)
    && names.includes('sap')
    && names.includes('sapDoctor')
    && names.includes('sapAdvanced')
    && names.includes('sapDebug')
    && names.includes('previewRepositoryObjectCreation')
    && !names.includes('previewAbapObjectCreation')
    && names.includes('applyRepositoryObjectCreation')
    && names.includes('getRepositoryObjectCreationStatus')
    && actions.some(action => action.action === 'create' && action.params.objectKind === 'PROGRAM')
    && actions.some(action => action.action === 'read')
    && ['transaction', 'import_status', 'trace'].every(name => actions.some(action => action.action === name))
    && ['summary', 'ifSourceHash', 'classInclude'].every(field =>
      listed.tools.find(tool => tool.name === 'inspectAbapObject')?.inputSchema.properties?.[field])
    && actions.some(action => action.action === 'diagnose')
    && actions.some(action => action.action === 'develop');
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'} focused MCP entrypoint: tools=${names.length}, sap=${names.includes('sap')}, sapDoctor=${names.includes('sapDoctor')}, helpActions=${actions.length}\n`);
  if (!passed) process.exitCode = 1;
} finally {
  await transport.close();
}
