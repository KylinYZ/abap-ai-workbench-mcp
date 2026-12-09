import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { singleSystemSmokeEnvironment } from './single-system-smoke-environment.mjs';

const environmentFile = process.argv[2];
const objectName = (process.argv[3] ?? process.env.SAP_SMOKE_PROGRAM ?? 'ZCODEX_MCP_TEST').trim().toUpperCase();
const searchQuery = process.env.SAP_SMOKE_SEARCH_QUERY || 'ZCODEX*';
if (!environmentFile) throw new Error('Pass the explicit sap-dev.env path.');
if (!objectName) throw new Error('Pass a non-empty program name or set SAP_SMOKE_PROGRAM.');

const childEnvironment = {
  ...singleSystemSmokeEnvironment(environmentFile),
  SAP_MCP_TOOL_PROFILE: 'focused',
  SAP_MCP_MAX_CONCURRENT_TOOLS: '1',
  SAP_MCP_LOG_LEVEL: 'warn'
};

const client = new Client({ name: 'focused-real-dev-readonly-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['./dist/index.js'],
  cwd: process.cwd(),
  env: childEnvironment,
  stderr: 'pipe'
});

function textPayload(result) {
  return (result.content || [])
    .filter(item => item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('');
}

function parsedPayload(result) {
  try { return JSON.parse(textPayload(result)); } catch { return undefined; }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  process.stdout.write(`PASS ${message}\n`);
}

async function call(name, argumentsValue) {
  const result = await client.callTool({ name, arguments: argumentsValue });
  if (result.isError === true) throw new Error(`${name} returned an MCP error.`);
  const payload = result.structuredContent ?? parsedPayload(result);
  const delegated = payload?.result?.result;
  if (payload?.status !== 'success' || delegated?.isError === true || delegated?.status === 'error' || delegated?.error) {
    throw new Error(`${name} did not return a successful tool response.`);
  }
  return payload;
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = new Set(tools.tools.map(tool => tool.name));
  assert(names.has('sap') && names.has('sapDoctor') && names.has('sapAdvanced'), `compact focused catalog is available (${names.size} tools)`);

  const doctor = await call('sapDoctor', {});
  const doctorResult = doctor.result || {};
  const checkCount = Array.isArray(doctorResult.checks) ? doctorResult.checks.length : 0;
  assert(checkCount >= 5, `sapDoctor returned ${checkCount} bounded checks with status=${doctorResult.status || 'unknown'}`);
  assert(doctorResult.status === 'READY' && doctorResult.checks.every(check => check.status === 'PASS'),
    `sapDoctor is READY with all checks passing (${doctorResult.checks.map(check => `${check.name}=${check.status}`).join(', ')})`);

  const read = await call('sap', { action: 'read', params: { objectType: 'PROGRAM', objectName } });
  assert(read.result?.delegatedTool === 'inspectAbapObject', 'sap(read) delegated to inspectAbapObject');
  assert(typeof read.result?.result?.source === 'string' && read.result.result.source.length > 0,
    `sap(read) returned non-empty source for ${objectName}`);

  const search = await call('sap', { action: 'search', params: { query: searchQuery, max: 5 } });
  const delegatedSearch = search.result?.result;
  const searchResult = Array.isArray(delegatedSearch?.content) ? parsedPayload(delegatedSearch) : delegatedSearch;
  const searchRows = Array.isArray(searchResult?.results) ? searchResult.results.length : Array.isArray(searchResult) ? searchResult.length : -1;
  assert(search.result?.delegatedTool === 'searchObject' && searchRows >= 0 && searchRows <= 5,
    `sap(search) returned ${searchRows} bounded matches`);

  const diagnose = await call('sap', { action: 'diagnose', params: { tableName: 'T000' } });
  assert(diagnose.result?.delegatedTool === 'describeClassicTable', 'sap(diagnose) routed table evidence to describeClassicTable');
  assert(diagnose.result?.result?.tableName === 'T000'
    && Array.isArray(diagnose.result.result.columns) && diagnose.result.result.columns.length > 0,
    'sap(diagnose) returned T000 column metadata');
} finally {
  await transport.close();
}
