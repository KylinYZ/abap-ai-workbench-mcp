import { readFileSync } from 'node:fs';
import { resolve } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { singleSystemSmokeEnvironment } from './single-system-smoke-environment.mjs';
import releaseCapabilities from '../dist/config/SapReleaseCapability.js';

const { isRepositoryCreationKindAvailableForBasisRelease } = releaseCapabilities;

const environmentFile = process.argv[2];
const objectName = String(process.argv[3] || 'ZVPV001').trim().toUpperCase();
const packageName = (process.argv[4] ?? process.env.SAP_SMOKE_PACKAGE ?? 'Z001').trim().toUpperCase();
const transportRequest = (process.argv[5] ?? process.env.SAP_SMOKE_TRANSPORT ?? 'S4HK900009').trim().toUpperCase();
if (!environmentFile) throw new Error('Pass the explicit sap-dev.env path.');
if (!/^Z[A-Z0-9_]{1,29}$/.test(objectName)) throw new Error('Preview identity must be a bounded Z repository name.');
if (packageName.length > 30 || !/^(?:\/[A-Z0-9_]+\/)?[A-Z0-9_]+$/.test(packageName)) {
  throw new Error('Preview package must be a transportable SAP package name of at most 30 characters.');
}
if (!/^[A-Z][A-Z0-9]{2}K[0-9]{6}$/.test(transportRequest)) {
  throw new Error('Pass a valid CTS request number, such as S4HK900009.');
}
const maturityManifest = JSON.parse(readFileSync(resolve(process.cwd(), 'docs/evidence/repository-creation-maturity-evidence.json'), 'utf8'));
const childEnvironment = {
  ...singleSystemSmokeEnvironment(environmentFile),
  SAP_MCP_TOOL_PROFILE: 'development-workbench',
  SAP_MCP_REAL_DEV_VALIDATION: 'false',
  SAP_MCP_LOG_LEVEL: 'warn'
};

const client = new Client({ name: 'repository-verified-domain-preview', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['./dist/index.js'],
  cwd: process.cwd(),
  env: childEnvironment,
  stderr: 'pipe'
});

function parse(result) {
  const text = (result.content || [])
    .filter(item => item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('');
  try { return JSON.parse(text); } catch { return {}; }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  process.stdout.write(`PASS ${message}\n`);
}

async function call(name, args = {}) {
  return client.callTool({ name, arguments: args });
}

async function main() {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = new Set(tools.tools.map(tool => tool.name));
  assert(names.has('previewRepositoryObjectCleanup'), 'cleanup tools remain available when validation is disabled');

  const capabilities = parse(await call('listRepositoryObjectCreationCapabilities')).capabilities || [];
  const health = parse(await call('healthcheck'));
  const basisRelease = health.sapRelease?.basisRelease ?? undefined;
  const expectedWritableKinds = maturityManifest.records.map(record => record.objectKind)
    .filter(kind => isRepositoryCreationKindAvailableForBasisRelease(kind, basisRelease)).sort();
  const writable = capabilities.filter(capability => capability.writable).map(capability => capability.objectKind).sort();
  assert(
    JSON.stringify(writable) === JSON.stringify(expectedWritableKinds),
    `all ${expectedWritableKinds.length} evidence-backed repository kinds are writable`
  );

  const search = await call('searchObject', { query: objectName, objType: 'DOMA/DD', max: 10 });
  const matches = parse(search).results;
  assert(search.isError !== true && Array.isArray(matches) && matches.length === 0, `${objectName} is absent before read-only preview`);

  const preview = parse(await call('previewRepositoryObjectCreation', {
    objectKind: 'DDIC_DOMAIN',
    name: objectName,
    description: 'Verified DDIC domain preview only',
    packageName,
    transportRequest,
    properties: {
      typeInformation: { datatype: 'CHAR', length: 10, decimals: 0 },
      outputInformation: { length: 10, signExists: false, lowercase: false, ampmFormat: false }
    }
  }));
  const code = /^[A-Z][A-Z0-9_]+$/.test(preview.error?.code ?? '') ? preview.error.code : 'unknown';
  if (preview.status !== 'preview' || preview.plan?.status !== 'PREVIEWED') {
    throw new Error(`Verified DDIC_DOMAIN preview with validation disabled failed (${code}).`);
  }
  assert(preview.plan?.target?.objectName === objectName, 'preview freezes the requested identity');
  assert(preview.plan?.toolProfile === 'development-workbench', 'preview remains inside the approved DEV development-workbench profile');
  process.stdout.write('PASS no apply or SAP mutation was invoked\n');
}

try {
  await main();
} finally {
  await client.close();
}
