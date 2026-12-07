/**
 * 多系统 MCP 独立端到端离线验收：
 *   1) 单一 MCP 入口 + SAP_MCP_CONFIG_FILE（TOML defaults + systems）；
 *   2) 本地 mock ADT HTTP（假凭据 + 显式 basis_release，不触 RFC）；
 *   3) modern（2026）与 legacy（2025 SDK）双协议会话执行同一验收矩阵。
 *
 * 验收项：
 *   - listSapSystems 本地发现，healthcheck 指定 system；
 *   - 业务工具 system 必填、别名无效即拒绝；
 *   - 两套系统读同一 object URI 返回独立内容；
 *   - 业务结果补充 _meta['sap/target'] = { system, client }；
 *   - QAS 只读角色拒绝写链，低 BASIS 直接调用受版本门控工具被拒绝；
 *   - 坏凭据系统失败后，其他系统继续可用；
 *   - 缺项配置启动失败。
 *
 * 用法：node scripts/mcp-multi-system-smoke.mjs
 *
 * 当前实现尚未接通时，脚本输出 PENDING-INTEGRATION 并以退出码 2 结束；
 * 全部断言通过为 0，任一断言失败为 1。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Client, withInputRequired } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as StdioClientTransportV1 } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const MOCK_PORT = 38_171;
const MOCK_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
const FIXTURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FIXTURE = path.join(FIXTURE_DIR, 'fixtures', 'multi-system', 'sap-mcp-smoke.toml');
let configPath;
const INVALID_CONFIG_PATH = path.join(FIXTURE_DIR, 'fixtures', 'multi-system', 'invalid-missing-url.toml');
const SOURCE_URL = '/sap/bc/adt/oo/classes/zcl_smoke/source/main';
const QAS_PASSWORD_ENV = 'SAP_MCP_SMOKE_QAS_PASSWORD';

const MOCK_ACCOUNTS = {
  200: { user: 'SMOKE_ED1', password: 'ed1-smoke-password' },
  300: { user: 'SMOKE_QAS', password: 'qas-smoke-password' },
  310: { user: 'SMOKE_BAD', password: 'bad-right-password' }
};
const MOCK_SOURCE_BY_CLIENT = {
  200: 'CLASS zcl_smoke DEFINITION.\n  "ED1 SMOKE SOURCE"\nENDCLASS.',
  300: 'CLASS zcl_smoke DEFINITION.\n  "QAS SMOKE SOURCE"\nENDCLASS.',
  310: 'CLASS zcl_smoke DEFINITION.\n  "BAD SMOKE SOURCE"\nENDCLASS.'
};

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    process.stdout.write(`PASS ${name}\n`);
    return true;
  }
  failures.push({ name, detail });
  process.stdout.write(`FAIL ${name}: ${summarize(detail)}\n`);
  return false;
}

function summarize(value) {
  if (value === undefined) return 'no detail';
  if (typeof value === 'string') return value.slice(0, 600);
  try { return JSON.stringify(value).slice(0, 600); } catch { return String(value); }
}

function readBasicAuth(header) {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;
    return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch { return null; }
}

function clientFromQuery(url) {
  const value = new URL(url, MOCK_BASE_URL).searchParams.get('sap-client');
  if (!value) return undefined;
  return Number(value).toString().padStart(3, '0');
}

function createMockAdtServer() {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, MOCK_BASE_URL);
    const pathname = url.pathname;
    const client = clientFromQuery(request.url);
    const auth = readBasicAuth(request.headers.authorization);
    const account = client ? MOCK_ACCOUNTS[Number(client)] : undefined;
    const authValid = Boolean(account && auth && auth.user === account.user && auth.password === account.password);
    requests.push({
      client,
      user: auth?.user,
      method: request.method,
      path: pathname,
      language: url.searchParams.get('sap-language'),
      authValid,
      isWrite: request.method !== 'GET' && request.method !== 'HEAD'
    });

    if (!client || !account) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('smoke mock: unknown sap-client');
      return;
    }
    if (!authValid) {
      response.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'x-csrf-token': 'Required'
      });
      response.end('smoke mock: bad credentials');
      return;
    }
    if (pathname === '/sap/bc/adt/compatibility/graph' && request.method === 'GET') {
      response.writeHead(200, {
        'content-type': 'application/xml',
        'x-csrf-token': `smoke-csrf-${client}`
      });
      response.end('<?xml version="1.0"?><graph:compatibility xmlns:graph="http://www.sap.com/adt/graph"/>');
      return;
    }
    if (pathname === '/sap/public/bc/icf/logoff') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end();
      return;
    }
    if (pathname === SOURCE_URL && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(MOCK_SOURCE_BY_CLIENT[Number(client)]);
      return;
    }
    if (client === '200' && pathname === '/sap/bc/adt/cts/transportchecks' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end('<asx:abap xmlns:asx="http://www.sap.com/abapxml"><asx:values><DATA/></asx:values></asx:abap>');
      return;
    }
    if (client === '200' && pathname === '/sap/bc/adt/cts/transports' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('/sap/bc/adt/cts/transportrequests/ED1K900001');
      return;
    }
    if (client === '200' && pathname === '/sap/bc/adt/cts/transportrequests/ED1K900001' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end('<tm:root xmlns:tm="http://www.sap.com/cts/adt/tm"><tm:request tm:number="ED1K900001" tm:owner="SMOKE_ED1" tm:status="D"/></tm:root>');
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`smoke mock: no handler for ${request.method} ${pathname}`);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve({
      server,
      requests,
      async close() {
        await new Promise(resolveClose => server.close(resolveClose));
      }
    }));
  });
}

function childEnvironment() {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string')),
    SAP_MCP_CONFIG_FILE: configPath
  };
  env[QAS_PASSWORD_ENV] = MOCK_ACCOUNTS[300].password;
  return env;
}

function spawnServer(envOverrides = {}) {
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: process.cwd(),
    env: { ...childEnvironment(), ...envOverrides },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.on('error', () => {});
  return child;
}

function collectStderr(child) {
  let text = '';
  child.stderr.on('data', data => { text += data.toString('utf8'); });
  return () => text;
}

function waitForExit(child, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`process did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function checkInvalidConfigStartup() {
  const child = spawnServer({ SAP_MCP_CONFIG_FILE: INVALID_CONFIG_PATH });
  const stderrText = collectStderr(child);
  let exit;
  try {
    exit = await waitForExit(child);
  } catch (error) {
    check('invalid config startup fails fast', false, error.message);
    return;
  }
  check('invalid config startup fails fast', exit.code !== 0, {
    code: exit.code,
    stderr: stderrText().slice(0, 500)
  });
}

function extractErrorText(result) {
  if (!result) return '';
  const text = result.content?.map(item => item.text || '').join('\n') || '';
  return `${text}\n${result.error?.message || ''}`.trim();
}

async function callTool(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      return { ok: false, result, text: extractErrorText(result) };
    }
    return { ok: true, result, text: extractErrorText(result) };
  } catch (error) {
    return { ok: false, error, text: error?.message || String(error) };
  }
}

function findSystemsResult(callResult) {
  const candidates = [
    callResult.result?.structuredContent,
    callResult.result?.structuredContent?.result,
    callResult.result
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate?.systems)) return candidate.systems;
    if (Array.isArray(candidate)) return candidate;
  }
  return undefined;
}

function systemEntry(systems, name) {
  return systems?.find(entry => entry.system === name || entry.id === name || entry.alias === name);
}

function readStructured(callResult, key) {
  const text = callResult.result?.content?.find(item => item.type === 'text')?.text;
  let decoded;
  try { decoded = JSON.parse(text); } catch { decoded = undefined; }
  const candidates = [
    decoded,
    callResult.result?.structuredContent?.result,
    callResult.result?.structuredContent,
    callResult.result
  ];
  for (const candidate of candidates) {
    if (candidate?.[key] !== undefined) return candidate[key];
  }
  return undefined;
}

async function runSessionSuite(label, transportFactory, clientFactory, approvalMode) {
  process.stdout.write(`\n--- ${label} ---\n`);
  const transport = transportFactory();
  const client = clientFactory();
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const toolNames = new Set(listed.tools.map(tool => tool.name));
    const hasCoreTools = ['listSapSystems', 'healthcheck', 'getObjectSource', 'sap']
      .every(name => toolNames.has(name));
    const integrationReady = check(
      `${label}: multi-system tool surface exposed`,
      hasCoreTools,
      { present: [...toolNames].filter(name => ['listSapSystems', 'healthcheck', 'getObjectSource', 'sap'].includes(name)) }
    );
    if (!integrationReady) return false;

    const systemsCall = await callTool(client, 'listSapSystems', {});
    const systemsOk = check(`${label}: listSapSystems succeeds locally`, systemsCall.ok, systemsCall.text || systemsCall.result);
    const systems = findSystemsResult(systemsCall);
    check(`${label}: listSapSystems returns configured aliases and clients`, systemsOk && Boolean(
      systemEntry(systems, 'ed1') &&
      systemEntry(systems, 'qas') &&
      systemEntry(systems, 'bad')
    ), systems);

    const healthMissing = await callTool(client, 'healthcheck', {});
    check(`${label}: healthcheck requires system`, !healthMissing.ok, healthMissing.text || healthMissing.result);

    const healthEd1 = await callTool(client, 'healthcheck', { system: 'ed1' });
    const healthTarget = readStructured(healthEd1, 'configuredTarget');
    check(`${label}: healthcheck targets selected system`, healthEd1.ok && (
      healthTarget?.client === '200' ||
      healthEd1.result?._meta?.['sap/target']?.system === 'ed1'
    ), { text: healthEd1.text, configuredTarget: healthTarget, meta: healthEd1.result?._meta });

    const healthQas = await callTool(client, 'healthcheck', { system: 'qas' });
    check(`${label}: QAS worker uses its selected profile`,
      healthQas.ok && readStructured(healthQas, 'configuredTarget')?.toolProfile === 'diagnostic-readonly', healthQas.text);

    const missingSystem = await callTool(client, 'getObjectSource', {
      objectSourceUrl: SOURCE_URL
    });
    check(`${label}: business tool requires system`, !missingSystem.ok, missingSystem.text || missingSystem.result);

    const unknownSystem = await callTool(client, 'getObjectSource', {
      system: 'prod',
      objectSourceUrl: SOURCE_URL
    });
    check(`${label}: unknown system alias is rejected`, !unknownSystem.ok, unknownSystem.text || unknownSystem.result);

    const ed1Read = await callTool(client, 'getObjectSource', {
      system: 'ed1',
      objectSourceUrl: SOURCE_URL,
      startLine: 1
    });
    const ed1Structured = readStructured(ed1Read, 'source');
    check(`${label}: ED1 reads its own source`, ed1Read.ok && ed1Structured?.includes('ED1 SMOKE SOURCE'), {
      text: ed1Read.text,
      source: ed1Structured
    });
    const ed1Target = ed1Read.result?._meta?.['sap/target'];
    check(`${label}: ED1 result carries sap/target`, ed1Target?.system === 'ed1' && ed1Target?.client === '200', ed1Target);

    const qasRead = await callTool(client, 'getObjectSource', {
      system: 'qas',
      objectSourceUrl: SOURCE_URL,
      startLine: 1
    });
    const qasStructured = readStructured(qasRead, 'source');
    check(`${label}: QAS reads independent source for same URI`, qasRead.ok && qasStructured?.includes('QAS SMOKE SOURCE'), {
      text: qasRead.text,
      source: qasStructured
    });
    const qasTarget = qasRead.result?._meta?.['sap/target'];
    check(`${label}: QAS result carries sap/target`, qasTarget?.system === 'qas' && qasTarget?.client === '300', qasTarget);

    const wrongClient = await callTool(client, 'getObjectSource', {
      system: 'ed1', objectSourceUrl: `${SOURCE_URL}?sap-client=300`
    });
    check(`${label}: a URI cannot switch SAP clients`, !wrongClient.ok, wrongClient.text);
    const wrongHost = await callTool(client, 'getObjectSource', {
      system: 'ed1', objectSourceUrl: `http://localhost:${MOCK_PORT}${SOURCE_URL}`
    });
    check(`${label}: a URI cannot switch SAP origins`, !wrongHost.ok, wrongHost.text);

    const lowBasisCall = await callTool(client, 'previewRapOperation', {
      system: 'ed1',
      operation: 'GEN'
    });
    check(`${label}: basis-gated tool is refused on low BASIS system`, !lowBasisCall.ok, lowBasisCall.text || lowBasisCall.result);

    const qasWrite = await callTool(client, 'previewAbapChange', {
      system: 'qas',
      objectType: 'CLASS',
      objectName: 'ZCL_SMOKE',
      source: 'CLASS zcl_smoke DEFINITION.\nENDCLASS.'
    });
    check(`${label}: read-only role refuses controlled write preview`, !qasWrite.ok, qasWrite.text || qasWrite.result);

    const badRead = await callTool(client, 'getObjectSource', {
      system: 'bad',
      objectSourceUrl: SOURCE_URL
    });
    check(`${label}: bad credentials fail in isolation`, !badRead.ok, badRead.text || badRead.result);

    const retryEd1 = await callTool(client, 'getObjectSource', {
      system: 'ed1',
      objectSourceUrl: SOURCE_URL
    });
    check(`${label}: healthy system still works after bad-credential failure`, retryEd1.ok, retryEd1.text || retryEd1.result);

    const healthPayload = JSON.parse(healthEd1.text || '{}');
    check(`${label}: DEV approval mode matches deployment policy`,
      healthPayload.codeChangeConfirmationMode === approvalMode && healthPayload.confirmationMode === approvalMode, healthPayload);

    const preview = await callTool(client, 'previewTransportCreation', {
      system: 'ed1', requestText: 'Offline multi-system smoke', devClass: 'ZTEST'
    });
    const planId = readStructured(preview, 'plan')?.transportCreationPlanId;
    check(`${label}: transport preview returns a local plan`, Boolean(planId), preview.text);
    if (planId) {
      const cross = await callTool(client, 'getTransportCreationStatus', { system: 'bad', transportCreationPlanId: planId });
      check(`${label}: another DEV cannot find the plan`, !cross.ok && /PLAN_NOT_FOUND/i.test(cross.text), cross.text);
      const applyArgs = { system: 'ed1', transportCreationPlanId: planId };
      const applied = await callTool(client, 'applyTransportCreation', applyArgs);
      check(`${label}: ${approvalMode} approval applies to original target`,
        applied.ok && readStructured(applied, 'status') === 'success', applied.text);
      const duplicate = await callTool(client, 'applyTransportCreation', applyArgs);
      check(`${label}: consumed plan cannot apply again`, !duplicate.ok, duplicate.text);
    }

    if (approvalMode === 'native') {
      const declinedPreview = await callTool(client, 'previewTransportCreation', {
        system: 'ed1', requestText: 'Decline this approval', devClass: 'ZTEST'
      });
      const declinedPlan = readStructured(declinedPreview, 'plan')?.transportCreationPlanId;
      const declined = declinedPlan && await callTool(client, 'applyTransportCreation', {
        system: 'ed1', transportCreationPlanId: declinedPlan
      });
      check(`${label}: declining native approval prevents creation`,
        Boolean(declined && readStructured(declined, 'status') === 'confirmation_declined'), declined?.text);
    }

    return true;
  } finally {
    await client.close().catch(() => {});
    transport.close?.();
  }
}

async function main() {
  const temp = await mkdtemp(path.join(tmpdir(), 'sap-multi-smoke-'));
  configPath = path.join(temp, 'sap-mcp.toml');
  const fixture = await readFile(CONFIG_FIXTURE, 'utf8');
  const auditPath = path.join(temp, 'audit');
  const configuredFixture = fixture.replace('[systems.ed1]', `[systems.ed1]\naudit_path = ${JSON.stringify(auditPath)}`);
  await writeFile(configPath, configuredFixture);
  let mock;
  try {
    mock = await createMockAdtServer();
  } catch (error) {
    process.stdout.write(`FAIL mock ADT server startup on ${MOCK_BASE_URL}: ${error.message}\n`);
    process.stdout.write('Close the process using port 38171 and retry.\n');
    process.exitCode = 1;
    await rm(temp, { recursive: true, force: true });
    return;
  }

  let legacyRan = false;
  let modernRan = false;
  try {
    await checkInvalidConfigStartup();
    await writeFile(configPath, configuredFixture
      .replace('tool_profile = "development-workbench"', 'tool_profile = "focused"')
      .replace('tool_profile = "diagnostic-readonly"', 'tool_profile = "focused"'));
    const compactTransport = new StdioClientTransportV1({
      command: process.execPath, args: ['dist/index.js'], env: childEnvironment()
    });
    const compactClient = new ClientV1({ name: 'compact-multi-system-smoke', version: '0' });
    try {
      await compactClient.connect(compactTransport);
      const { tools } = await compactClient.listTools();
      const advanced = tools.find(tool => tool.name === 'sapAdvanced');
      const apply = tools.find(tool => tool.name === 'applyAbapChange');
      check('compact multi-system catalogue lists 19 tools without SAP traffic',
        tools.length === 19 && mock.requests.length === 0, tools.map(tool => tool.name));
      check('compact discovery is available to all aliases and apply only to DEV',
        advanced?.inputSchema.properties?.system?.enum?.join(',') === 'ed1,qas,bad' &&
        apply?.inputSchema.properties?.system?.enum?.join(',') === 'ed1,bad');
      const graph = await callTool(compactClient, 'sapAdvanced', {
        system: 'qas', action: 'read', tool: 'analyzeDependencyGraph',
        params: { operation: 'stats', graph: { nodes: [], edges: [] } }
      });
      check('compact advanced read uses the selected QAS worker', graph.ok &&
        graph.result?._meta?.['sap/target']?.system === 'qas' && /caller-supplied-snapshot/.test(graph.text));
    } finally {
      await compactClient.close();
    }
    await writeFile(configPath, configuredFixture);
    modernRan = await runSessionSuite(
      'modern 2026',
      () => new StdioClientTransport({
        command: process.execPath,
        args: ['dist/index.js'],
        env: childEnvironment()
      }),
      () => {
        const client = new Client(
          { name: 'multi-system-smoke-modern', version: '0' }, {
          capabilities: { elicitation: { form: {} } },
          supportedProtocolVersions: ['2026-07-28', '2025-06-18'],
          versionNegotiation: { mode: 'auto' },
          inputRequired: { middleware: withInputRequired() }
        });
        client.setRequestHandler('elicitation/create', async ({ params }) => approveFixture(params));
        return client;
      },
      'auto'
    );
    await writeFile(configPath, configuredFixture.replace('[systems.ed1]', '[systems.ed1]\nconfirmation_mode = "native"'));
    legacyRan = await runSessionSuite(
      'legacy 2025',
      () => new StdioClientTransportV1({
        command: process.execPath,
        args: ['dist/index.js'],
        env: childEnvironment()
      }),
      () => {
        const client = new ClientV1({ name: 'multi-system-smoke-legacy', version: '0' }, { capabilities: { elicitation: {} } });
        client.setRequestHandler(ElicitRequestSchema, async ({ params }) => approveFixture(params));
        return client;
      },
      'native'
    );

    const ed1Requests = mock.requests.filter(request => request.client === '200');
    const qasReadRequests = mock.requests.filter(request => request.client === '300' && request.path === SOURCE_URL);
    const qasWriteRequests = mock.requests.filter(request => request.client === '300' && request.isWrite);
    const badAuthFailures = mock.requests.filter(request => request.client === '310' && !request.authValid);
    check('mock saw authenticated ED1 reads', ed1Requests.some(request => request.authValid && request.path === SOURCE_URL), ed1Requests);
    check('mock saw the default ZH login language', ed1Requests.some(request =>
      request.authValid && request.path === '/sap/bc/adt/compatibility/graph' && request.language === 'ZH'));
    check('mock saw authenticated QAS read', qasReadRequests.some(request => request.authValid), qasReadRequests);
    check('mock saw no QAS write request', qasWriteRequests.length === 0, qasWriteRequests);
    check('mock saw exactly one CTS creation per protocol', mock.requests.filter(request => request.path === '/sap/bc/adt/cts/transports' && request.method === 'POST').length === 2);
    check('mock rejected bad-credential system', badAuthFailures.length > 0, badAuthFailures);
  } finally {
    await mock.close();
    await rm(temp, { recursive: true, force: true });
  }

  if (!modernRan || !legacyRan) {
    process.stdout.write('\nPENDING-INTEGRATION multi-system smoke: SAP_MCP_CONFIG_FILE multi-system runtime is not implemented yet.\n');
    process.stdout.write('Fixtures and assertions are ready; rerun after the main implementation exposes listSapSystems and system routing.\n');
    process.exitCode = 2;
    return;
  }

  process.stdout.write(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} multi-system offline smoke (${failures.length} failure${failures.length === 1 ? '' : 's'})\n`);
  if (failures.length > 0) {
    for (const failure of failures) {
      process.stdout.write(`- ${failure.name}: ${summarize(failure.detail)}\n`);
    }
    process.exitCode = 1;
  }
}

function approveFixture(params) {
  return params.message.includes('Decline this approval')
    ? { action: 'decline' }
    : { action: 'accept', content: { decision: 'create_transport' } };
}

await main();
