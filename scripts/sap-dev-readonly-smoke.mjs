import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseArgs } from 'node:util';
import { smokeServerLaunch } from './single-system-smoke-environment.mjs';

const { values: inputs, positionals: [configFile] } = parseArgs({
  allowPositionals: true,
  options: {
    program: { type: 'string' },
    'second-object': { type: 'string' },
    'search-query': { type: 'string' },
    'program-source-url': { type: 'string' },
    'second-source-url': { type: 'string' },
    'verify-ttl': { type: 'boolean' }
  }
});
const programName = (inputs.program || 'ZCODEX_MCP_TEST').trim().toUpperCase();
const secondObjectOverride = inputs['second-object']?.trim().toUpperCase();
const secondObjectName = secondObjectOverride || 'ZCODEX_MCP_TEST_I01';
const searchQuery = inputs['search-query'] || 'ZCODEX*';
const allowedTools = new Set(['searchObject', 'tableContents', 'getObjectSource']);

const settings = {
  SAP_MCP_TOOL_PROFILE: 'legacy-full',
  SAP_MCP_ADT_TIMEOUT_MS: '60000',
  SAP_MCP_MAX_CONCURRENT_TOOLS: '1',
  SAP_MCP_MAX_READ_CONCURRENT_TOOLS: null,
  SAP_MCP_MAX_QUEUED_TOOLS: '1',
  SAP_MCP_STATELESS_READS: 'true',
  SAP_MCP_QUERY_DEFAULT_ROWS: '5',
  SAP_MCP_QUERY_MAX_ROWS: '5000',
  SAP_MCP_SEARCH_DEFAULT_RESULTS: '3',
  SAP_MCP_SEARCH_MAX_RESULTS: '5',
  SAP_MCP_MAX_RESPONSE_BYTES: '1048576',
  SAP_MCP_SOURCE_CACHE_MAX_ENTRIES: '1',
  SAP_MCP_SOURCE_CACHE_MAX_ITEM_BYTES: '65536',
  SAP_MCP_SOURCE_CACHE_TTL_SECONDS: '60',
  SAP_MCP_LOG_LEVEL: 'warn'
};

function runtime(overrides) {
  const client = new Client({ name: 'sap-dev-readonly-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    ...smokeServerLaunch(configFile, overrides),
    cwd: process.cwd(),
    stderr: 'pipe'
  });
  return { client, transport };
}

const { client, transport } = runtime(settings);

const results = [];
const verifyTtl = inputs['verify-ttl'] === true;

function record(name, passed, details) {
  results.push({ name, passed, details });
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'} ${name}: ${details}\n`);
}

function textPayload(result) {
  return (result.content || [])
    .filter(item => item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('');
}

function parsedPayload(result) {
  const text = textPayload(result);
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

async function callReadOnlyTool(name, args, readClient = client) {
  if (!allowedTools.has(name)) throw new Error(`Tool '${name}' is outside the read-only smoke-test allowlist.`);
  return readClient.callTool({ name, arguments: args });
}

async function testArgumentLimits() {
  const queryResult = await callReadOnlyTool('tableContents', {
    ddicEntityName: 'TSTC',
    rowNumber: 5001,
    decode: true
  });
  const queryText = textPayload(queryResult);
  record('query hard limit', queryResult.isError === true && queryText.includes('rowNumber') && queryText.includes('5000'), 'rowNumber=5001 is rejected before SAP execution');

  const searchResult = await callReadOnlyTool('searchObject', { query: searchQuery, max: 6 });
  const searchText = textPayload(searchResult);
  record('search hard limit', searchResult.isError === true && searchText.includes('max') && searchText.includes('5'), 'max=6 is rejected before SAP execution');

  const defaultSearch = await callReadOnlyTool('searchObject', { query: searchQuery });
  const defaultSearchPayload = parsedPayload(defaultSearch);
  const searchCount = Array.isArray(defaultSearchPayload.results) ? defaultSearchPayload.results.length : -1;
  record('search default limit', defaultSearch.isError !== true && searchCount >= 0 && searchCount <= 3, `returned=${searchCount}, configuredDefault=3`);

  const requestedRows = [1, 2, 5, 10];
  const queryCounts = [];
  for (const rowNumber of requestedRows) {
    const queryResult = await callReadOnlyTool('tableContents', {
      ddicEntityName: 'TSTC',
      rowNumber,
      decode: true
    });
    const queryPayload = parsedPayload(queryResult);
    queryCounts.push(queryResult.isError !== true && Array.isArray(queryPayload.result?.values) ? queryPayload.result.values.length : -1);
  }
  const exactRowCounts = queryCounts.every((count, index) => count === requestedRows[index]);
  record('query row limit', exactRowCounts, `requested=${requestedRows.join(',')}, returned=${queryCounts.join(',')}`);

  const defaultQuery = await callReadOnlyTool('tableContents', {
    ddicEntityName: 'TSTC',
    decode: true
  });
  const defaultQueryPayload = parsedPayload(defaultQuery);
  const defaultQueryCount = Array.isArray(defaultQueryPayload.result?.values) ? defaultQueryPayload.result.values.length : -1;
  record('query default limit', defaultQuery.isError !== true && defaultQueryCount === 5, `returned=${defaultQueryCount}, configuredDefault=5`);
}

async function searchObjects(query, objType) {
  const result = await callReadOnlyTool('searchObject', { query, objType, max: 5 });
  const { results } = parsedPayload(result);
  if (result.isError || !Array.isArray(results)) throw new Error(`Object search failed for '${query}'.`);
  return results;
}

function sourceUrl(object) {
  const uri = String(object['adtcore:uri'] || '').split(/[?#]/, 1)[0].replace(/\/+$/, '');
  if (!/^\/sap\/bc\/adt\/(?:programs\/(?:programs|includes)|oo\/(?:classes|interfaces))\/[^/]+(?:\/source\/main)?$/i.test(uri)) {
    return undefined;
  }
  return /\/source\/main$/i.test(uri) ? uri : `${uri}/source/main`;
}

async function findNamedSource(name, objType) {
  const objects = await searchObjects(name, objType);
  return objects.filter(object => object['adtcore:name']?.toUpperCase() === name).map(sourceUrl).find(Boolean);
}

async function getSourcePage(url, startLine) {
  const result = await callReadOnlyTool('getObjectSource', {
    objectSourceUrl: url,
    startLine,
    maxLines: 2
  });
  if (result.isError) throw new Error(textPayload(result));
  return parsedPayload(result);
}

async function readCacheableSource(url) {
  try {
    const page = await getSourcePage(url, 1);
    if (page.sourceOrigin === 'sap' && (await getSourcePage(url, 1)).sourceOrigin === 'cache') return page;
  } catch {}
}

async function readSecondSource(programUrl) {
  const explicitUrl = inputs['second-source-url']?.trim();
  const namedUrl = explicitUrl || await findNamedSource(secondObjectName);
  const seen = new Set([programUrl.toLowerCase()]);
  if (namedUrl && !seen.has(namedUrl.toLowerCase())) {
    seen.add(namedUrl.toLowerCase());
    if (explicitUrl || secondObjectOverride) return getSourcePage(namedUrl, 1);
    const page = await readCacheableSource(namedUrl);
    if (page) return page;
  }
  if (explicitUrl || secondObjectOverride) {
    throw new Error('The configured second source must resolve to a different object from the program.');
  }

  for (const [query, objType] of [[searchQuery], ['Z*', 'PROG'], ['SAP*', 'PROG']]) {
    for (const object of await searchObjects(query, objType)) {
      const url = sourceUrl(object);
      if (!url || seen.has(url.toLowerCase())) continue;
      seen.add(url.toLowerCase());
      const page = await readCacheableSource(url);
      if (page) return page;
    }
  }
  throw new Error('No distinct cacheable second source was found. Set SAP_SMOKE_SECOND_OBJECT or SAP_SMOKE_SECOND_SOURCE_URL.');
}

async function testSourceCache() {
  const programSourceUrl = inputs['program-source-url']?.trim() || await findNamedSource(programName, 'PROG');
  if (!programSourceUrl) throw new Error(`Program '${programName}' was not found. Set SAP_SMOKE_PROGRAM or SAP_SMOKE_PROGRAM_SOURCE_URL.`);
  const firstProgramPage = await getSourcePage(programSourceUrl, 1);
  const secondProgramPage = await getSourcePage(programSourceUrl, 3);
  record('source cache hit', firstProgramPage.sourceOrigin === 'sap' && secondProgramPage.sourceOrigin === 'cache', `origins=${firstProgramPage.sourceOrigin},${secondProgramPage.sourceOrigin}`);

  const secondSourcePage = await readSecondSource(programSourceUrl);
  const programAfterEviction = await getSourcePage(programSourceUrl, 1);
  record('source cache LRU eviction', secondSourcePage.sourceOrigin === 'sap' && programAfterEviction.sourceOrigin === 'sap', `origins=${secondSourcePage.sourceOrigin},${programAfterEviction.sourceOrigin}`);

  if (verifyTtl) {
    await new Promise(resolve => setTimeout(resolve, 61_000));
    const programAfterTtl = await getSourcePage(programSourceUrl, 1);
    record('source cache TTL expiry', programAfterTtl.sourceOrigin === 'sap', `origin=${programAfterTtl.sourceOrigin} after 61 seconds`);
  }
}

async function testResponseLimit() {
  // DD03L contains dictionary metadata only and is wide enough to exercise the 1 MiB MCP response ceiling.
  const result = await callReadOnlyTool('tableContents', {
    ddicEntityName: 'DD03L',
    rowNumber: 5000,
    decode: true
  });
  const text = textPayload(result);
  const responseLimited = text.includes('configured byte limit');
  const returnedBytes = Buffer.byteLength(text, 'utf8');
  record('response byte limit', responseLimited, responseLimited ? 'oversized SAP metadata response replaced with 413' : `limit not reached; returnedBytes=${returnedBytes}`);
}

async function testQueue(readClient, fifo) {
  const completionOrder = [];
  const query = async (label, ddicEntityName) => {
    const result = await callReadOnlyTool('tableContents', {
      ddicEntityName,
      rowNumber: 100,
      decode: true
    }, readClient);
    completionOrder.push(label);
    return result;
  };
  const startedAt = Date.now();
  const concurrent = await Promise.all([
    query('A', 'TSTCT'),
    query('B', 'TSTC'),
    query('C', 'DD02L')
  ]);
  const elapsedMs = Date.now() - startedAt;
  const texts = concurrent.map(textPayload);
  const queueFullCount = texts.filter(text => text.includes('Tool execution queue is full')).length;
  const fifoObserved = concurrent[0].isError !== true
    && concurrent[1].isError !== true
    && texts[2].includes('Tool execution queue is full')
    && completionOrder.indexOf('A') < completionOrder.indexOf('B');
  const passed = fifo ? fifoObserved && queueFullCount === 1
    : concurrent.every(result => result.isError !== true) && queueFullCount === 0;
  record(fifo ? 'single-process FIFO queue' : 'default parallel reads', passed, `completion=${completionOrder.join('>')}, queueFull=${queueFullCount}, elapsedMs=${elapsedMs}`);
}

async function main() {
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const available = new Set(tools.tools.map(tool => tool.name));
    for (const required of allowedTools) {
      if (!available.has(required)) throw new Error(`Required legacy read tool '${required}' is unavailable.`);
    }

    await testArgumentLimits();
    await testSourceCache();
    await testResponseLimit();
    await testQueue(client, false);
  } finally {
    await transport.close();
  }

  const fifo = runtime({ ...settings, SAP_MCP_MAX_READ_CONCURRENT_TOOLS: '1' });
  try {
    await fifo.client.connect(fifo.transport);
    await testQueue(fifo.client, true);
  } finally {
    await fifo.transport.close();
  }

  const failed = results.filter(result => !result.passed);
  if (failed.length > 0) {
    if (stderr.trim()) process.stderr.write('MCP child stderr contained diagnostic output; inspect locally if needed.\n');
    process.exitCode = 1;
  }
}

main().catch(async error => {
  process.stderr.write(`Smoke test failed: ${error instanceof Error ? error.message : String(error)}\n`);
  try { await transport.close(); } catch {}
  process.exitCode = 1;
});
