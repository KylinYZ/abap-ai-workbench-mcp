import { readFileSync } from 'fs';
import { resolve } from 'path';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { singleSystemSmokeEnvironment } from './single-system-smoke-environment.mjs';
import releaseCapabilities from '../dist/config/SapReleaseCapability.js';

const { isRepositoryCreationKindAvailableForBasisRelease } = releaseCapabilities;

const environmentFile = process.argv[2];
if (!environmentFile) {
  throw new Error('Pass the explicit sap-dev.env path; this smoke test never guesses credentials or target configuration.');
}
const expectedClient = (process.argv[3] ?? process.env.SAP_SMOKE_EXPECTED_CLIENT
  ?? dotenv.parse(readFileSync(resolve(environmentFile))).SAP_CLIENT)?.trim();
if (!expectedClient || !/^[0-9]{3}$/.test(expectedClient)) {
  throw new Error('Pass a three-digit expected SAP client as the second argument, SAP_SMOKE_EXPECTED_CLIENT, or SAP_CLIENT in the explicit environment file.');
}

const maturityManifest = JSON.parse(readFileSync(resolve(process.cwd(), 'docs/evidence/repository-creation-maturity-evidence.json'), 'utf8'));
if (!Array.isArray(maturityManifest.records)) {
  throw new Error('Maturity evidence manifest is missing records.');
}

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

async function main() {
  const cleanupTools = [
    'previewRepositoryObjectCleanup',
    'applyRepositoryObjectCleanup',
    'getRepositoryObjectCleanupStatus'
  ];
  const { client, transport, call } = runtime();
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const available = new Set(tools.tools.map(tool => tool.name));
    for (const name of cleanupTools) {
      assert(available.has(name), `${name} is available in the DEV workbench profile`);
    }

    const health = parse(await call('healthcheck'));
    assert(health.configuredTarget?.systemRole === 'DEV', 'runtime target role is DEV');
    assert(health.configuredTarget?.client === expectedClient, `runtime target client is ${expectedClient}`);
    assert(health.session?.state === 'disconnected' && health.session?.generation === 0, 'new process starts with a fresh SAP session');

    const oldPlanId = process.env.SAP_SMOKE_OLD_CREATION_PLAN_ID?.trim();
    if (oldPlanId) {
      const oldCreationPlan = parse(await call('getRepositoryObjectCreationStatus', {
        creationPlanId: oldPlanId
      }));
      assert(oldCreationPlan.error?.code === 'PLAN_NOT_FOUND', 'supplied creation plan is absent from the new process');
    } else {
      process.stdout.write('SKIP plan invalidation: supply SAP_SMOKE_OLD_CREATION_PLAN_ID from the preceding process\n');
    }
    const catalog = parse(await call('listRepositoryObjectCreationCapabilities'));
    const basisRelease = parse(await call('healthcheck')).sapRelease?.basisRelease ?? undefined;
    const expectedKinds = maturityManifest.records.map(record => record.objectKind)
      .filter(kind => isRepositoryCreationKindAvailableForBasisRelease(kind, basisRelease)).sort();
    const verified = (catalog.capabilities || []).filter(capability => capability.maturity === 'REAL_DEV_VERIFIED');
    const verifiedKinds = verified.map(capability => capability.objectKind).sort();
    assert(JSON.stringify(verifiedKinds) === JSON.stringify(expectedKinds),
      `${expectedKinds.length} repository kinds match the maturity evidence and BASIS ${basisRelease ?? 'unresolved'} gate`);
    assert(verified.every(capability => capability.writable === true), 'all available REAL_DEV_VERIFIED kinds are writable');
    assert((catalog.capabilities || []).every(capability => !capability.writable || capability.maturity === 'REAL_DEV_VERIFIED'),
      'all writable kinds have REAL_DEV_VERIFIED maturity');
    assert(verified.some(capability => capability.objectKind === 'CHANGE_DOCUMENT_OBJECT'), 'Change Document Object is writable');
  } finally {
    await client.close();
  }
}

function runtime() {
  const childEnvironment = {
    ...singleSystemSmokeEnvironment(environmentFile),
    SAP_MCP_TOOL_PROFILE: 'development-workbench',
    SAP_MCP_LOG_LEVEL: 'warn'
  };
  const client = new Client({ name: 'repository-productionization-runtime-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['./dist/index.js'],
    cwd: process.cwd(),
    env: childEnvironment,
    stderr: 'pipe'
  });
  return {
    client,
    transport,
    call: (name, args = {}) => client.callTool({ name, arguments: args })
  };
}

await main();
