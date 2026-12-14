import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = new URL('../dist/AbapAdtServer.js', import.meta.url);
const script = fileURLToPath(import.meta.url);
const target = 'http://benchmark.invalid';
const basis = '757';
const profile = 'development-workbench';
const readSlots = 6;
const readCount = 12;
const readDelayMs = 5;
const writeHoldMs = 10;

if (process.argv[2] === '--child') {
  assert(process.permission && global.gc && process.env.SAP_URL === target, 'Launch samples through the benchmark parent.');
  console.log(JSON.stringify(await sample()));
} else {
  const count = Number(process.argv[2] ?? 20);
  if (process.argv.length > 3 || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('Usage: node scripts/benchmark-server.mjs [sample-count]');
  }
  const fingerprint = () => createHash('sha256').update(readFileSync(entry)).digest('hex');
  const sha256 = fingerprint();
  const samples = Array.from({ length: count }, runChild);
  assert.equal(fingerprint(), sha256, 'Server entry changed during the benchmark.');
  assert(samples.every(result => result.toolCount === samples[0].toolCount), 'Tool count changed during the benchmark.');
  console.log(`Node ${process.version} ${process.platform}/${process.arch} | profile=${profile} BASIS=${basis} | dist/AbapAdtServer.js sha256=${sha256}`);
  console.log(`Samples=${count}, tools=${samples[0].toolCount} | reads=${readCount}, slots=${readSlots}, mock delay=${readDelayMs} ms | write hold=${writeHoldMs} ms`);
  console.table(Object.keys(samples[0]).filter(metric => metric !== 'toolCount').map(metric => ({
    metric, n: count, ...summarize(samples.map(result => result[metric]))
  })));
}

function runChild() {
  const readPaths = [script, 'package.json', 'dist', 'node_modules', 'docs/evidence/repository-creation-maturity-evidence.json'];
  const flags = ['--expose-gc', '--permission', ...readPaths.map(path => `--allow-fs-read=${resolve(root, path)}`)];
  const child = spawnSync(process.execPath, [...flags, script, '--child'], {
    cwd: root, encoding: 'utf8', timeout: 20_000, windowsHide: true,
    env: {
      SAP_URL: target, SAP_USER: 'BENCHMARK', SAP_PASSWORD: 'benchmark-only', SAP_CLIENT: '000',
      SAP_MCP_SYSTEM_ROLE: 'DEV', SAP_MCP_TOOL_PROFILE: profile, SAP_MCP_BASIS_RELEASE: basis,
      SAP_MCP_STATELESS_READS: 'true', SAP_MCP_MAX_READ_CONCURRENT_TOOLS: String(readSlots),
      SAP_MCP_MAX_CONCURRENT_TOOLS: '1', SAP_MCP_SESSION_RECOVERY: 'false', SAP_MCP_LOG_LEVEL: 'error'
    }
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr || `Sample exited with ${child.signal}`);
  return JSON.parse(child.stdout);
}

function isolateTransport() {
  let unexpected = 0;
  let active = 0;
  const stats = { peak: 0, completed: 0, assertOffline: () => assert.equal(unexpected, 0, 'Unexpected transport call') };
  const deny = () => {
    unexpected++;
    throw new Error('Network disabled in server benchmark');
  };
  net.Socket.prototype.connect = tls.connect = deny;
  dgram.Socket.prototype.connect = dgram.Socket.prototype.send = globalThis.fetch = deny;

  class OfflineAdtHTTP {
    constructor(baseURL, username, password, client, language) {
      assert.equal(baseURL, target);
      Object.assign(this, { baseURL, username, password, client, language, loggedin: false });
    }

    login = deny;
    reconnect = deny;
    logout = deny;
    close() {}

    async request(path, options = {}) {
      if (!this.isClone || path !== '/sap/bc/adt/repository/informationsystem/search'
        || (options.method ?? 'GET') !== 'GET' || !/^ZBENCH\d+$/.test(options.qs?.query ?? '')) return deny();
      stats.peak = Math.max(stats.peak, ++active);
      await delay(readDelayMs);
      active--;
      stats.completed++;
      return { status: 200, headers: {}, body: '<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core"/>' };
    }
  }

  const require = createRequire(import.meta.url);
  const filename = require.resolve('../dist/adt/AdtHTTP.js');
  assert(!require.cache[filename], 'Install the offline ADT transport before server import.');
  require.cache[filename] = { loaded: true, exports: {
    AdtHTTP: OfflineAdtHTTP,
    session_types: { stateful: 'stateful', stateless: 'stateless', keep: '' },
    cacheableReadRequest: new AsyncLocalStorage(),
    isHttpClientException: () => false
  } };
  return stats;
}

async function sample() {
  const transport = isolateTransport();
  const start = performance.now();
  const { AbapAdtServer } = await import(entry.href);
  const imported = performance.now();
  const server = new AbapAdtServer();
  const constructed = performance.now();
  try {
    const catalogStarted = performance.now();
    const tools = server.getConfiguredToolCatalog();
    const firstCatalogMs = performance.now() - catalogStarted;
    assert(tools.some(tool => tool.name === 'searchObject'), 'searchObject is unavailable in the benchmark profile');

    const healthStarted = performance.now();
    const health = await server.executeToolRequest({ name: 'healthcheck', arguments: {} });
    const firstHealthcheckMs = performance.now() - healthStarted;
    assert(!health.isError && health.content?.length, 'healthcheck failed');

    const readsStarted = performance.now();
    const results = await Promise.all(Array.from({ length: readCount }, (_, index) =>
      server.executeToolRequest({ name: 'searchObject', arguments: { query: `ZBENCH${index}` } })));
    const concurrentReadBatchMs = performance.now() - readsStarted;
    assert(results.every(result => !result.isError), 'Simulated read batch failed');
    assert.equal(transport.completed, readCount, 'A simulated read missed the transport');
    assert.equal(transport.peak, readSlots, 'Read gate did not reach the configured concurrency');

    const holding = server.executionGate.run(() => delay(writeHoldMs));
    const queued = performance.now();
    const [writeQueueWaitMs] = await Promise.all([
      server.executionGate.run(async () => performance.now() - queued), holding
    ]);
    global.gc();
    return {
      importMs: imported - start, constructMs: constructed - imported, loadAndConstructMs: constructed - start,
      firstCatalogMs, firstHealthcheckMs, concurrentReadBatchMs, writeQueueWaitMs,
      heapAfterGcMiB: process.memoryUsage().heapUsed / 1024 ** 2, toolCount: tools.length
    };
  } finally {
    await server.close();
    transport.assertOffline();
  }
}

function summarize(values) {
  const sorted = values.toSorted((left, right) => left - right);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  return { median: median.toFixed(3), p95: sorted[Math.ceil(0.95 * sorted.length) - 1].toFixed(3) };
}
