import http from 'node:http';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const stalledServer = http.createServer(() => {
  // Intentionally leave the response open so the real ADT HTTP client must cancel it.
});

await new Promise((resolve, reject) => {
  stalledServer.once('error', reject);
  stalledServer.listen(0, '127.0.0.1', resolve);
});

const address = stalledServer.address();
if (!address || typeof address === 'string') throw new Error('Failed to allocate a local timeout-test port.');

const fixtureDirectory = await mkdtemp(join(tmpdir(), 'adt-timeout-smoke-'));
const configFile = join(fixtureDirectory, 'sap-mcp.toml');
await writeFile(configFile, `[systems.dev]
url = "http://127.0.0.1:${address.port}"
user = "timeout-test"
password = "timeout-test"
client = "300"
role = "DEV"
language = "EN"
tool_profile = "legacy-full"
adt_timeout_ms = 5000
max_concurrent_tools = 1
max_queued_tools = 0
log_level = "error"
`);

const client = new Client({ name: 'adt-timeout-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['./dist/index.js', '--config', configFile],
  cwd: process.cwd(),
  stderr: 'pipe'
});

try {
  await client.connect(transport);
  const startedAt = Date.now();
  const result = await client.callTool({
    name: 'searchObject',
    arguments: { query: 'ZCODEX*', max: 1 }
  });
  const elapsedMs = Date.now() - startedAt;
  const passed = result.isError === true && elapsedMs >= 4_500 && elapsedMs <= 8_000;
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'} ADT HTTP timeout: isError=${result.isError === true}, elapsedMs=${elapsedMs}, configuredMs=5000\n`);
  if (!passed) process.exitCode = 1;
} finally {
  await transport.close();
  await new Promise(resolve => stalledServer.close(resolve));
  await unlink(configFile);
  await rmdir(fixtureDirectory);
}
