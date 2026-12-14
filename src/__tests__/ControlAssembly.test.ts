import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbapAdtServer } from '../AbapAdtServer.js';
import { ADTClient } from '../adt/index.js';
import { session_types } from '../adt/AdtHTTP.js';
import { AxiosHttpClient } from '../adt/AxiosHttpClient.js';
import type { ToolExecutionGate } from '../lib/ToolExecutionGate.js';
import { OpenRfcTransport } from '../rfc/open-rfc-transport.js';
import { AuditLogger } from '../safe/AuditLogger.js';

const transportNumber = 'DEVK900123';
const owner = 'FIXTURE_USER';
const handlerName = 'safeTransportCreationHandlers';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('controlled transport release assembly', () => {
  it.each([false, true])('routes preview, release and readback with stateless_reads=%s', async statelessReads => {
    for (const [name, value] of Object.entries({
      SAP_URL: 'https://control-assembly.example.test',
      SAP_USER: owner,
      SAP_CLIENT: '100',
      SAP_LANGUAGE: 'EN',
      SAP_MCP_SYSTEM_ROLE: 'DEV',
      SAP_MCP_TOOL_PROFILE: 'development-workbench',
      SAP_MCP_BASIS_RELEASE: '757',
      SAP_MCP_CONFIRMATION_MODE: 'auto',
      SAP_MCP_STATELESS_READS: String(statelessReads),
      SAP_MCP_SESSION_RECOVERY: 'false',
      SAP_MCP_ALLOWED_HOSTS: 'control-assembly.example.test',
      SAP_MCP_ALLOWED_CLIENTS: '100',
      SAP_MCP_MAX_READ_CONCURRENT_TOOLS: '1',
      SAP_MCP_MAX_QUEUED_TOOLS: '0'
    })) vi.stubEnv(name, value);

    const http = vi.spyOn(AxiosHttpClient.prototype, 'request').mockRejectedValue(new Error('Unexpected HTTP request'));
    const rfc = vi.spyOn(OpenRfcTransport.prototype, 'connect').mockRejectedValue(new Error('Unexpected RFC connection'));
    const audit = vi.spyOn(AuditLogger.prototype, 'append').mockResolvedValue(undefined);
    const server = new AbapAdtServer('fixture-password');
    try {
      const writeGate = server['executionGate'];
      const readGate = server['readExecutionGate'];
      const stages: Array<{ name: string; write: string; read: string }> = [];
      const observeGates = async (name: string) => {
        const write = await probeGate(writeGate);
        const read = readGate === writeGate ? write : await probeGate(readGate);
        stages.push({ name, write, read });
      };
      let released = false;
      const details = vi.spyOn(ADTClient.prototype, 'transportDetails').mockImplementation(async number => {
        await observeGates(released ? 'readback' : 'preview');
        return {
          'tm:number': number, 'tm:owner': owner, 'tm:desc': 'Release assembly fixture',
          'tm:status': released ? 'R' : 'D', 'tm:uri': `/sap/bc/adt/cts/transportrequests/${number}`,
          links: [], objects: [], tasks: []
        };
      });
      const release = vi.spyOn(ADTClient.prototype, 'transportRelease').mockImplementation(async () => {
        await observeGates('release');
        released = true;
        return [];
      });

      expect(Object.getOwnPropertyDescriptor(server, handlerName)?.get).toBeTypeOf('function');
      server.getConfiguredToolCatalog();
      expect(Object.getOwnPropertyDescriptor(server, handlerName)?.get).toBeTypeOf('function');
      expect(details).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();

      const preview = toolPayload(await server.executeToolRequest({
        name: 'previewTransportRelease', arguments: { transportNumber }
      }));
      expect(preview).toMatchObject({ status: 'preview', plan: { transportReleasePlanId: expect.any(String) } });
      expect(release).not.toHaveBeenCalled();
      const handler = Object.getOwnPropertyDescriptor(server, handlerName)?.value;
      expect(handler).toBeDefined();
      const { transportReleasePlanId } = (preview as { plan: { transportReleasePlanId: string } }).plan;

      const result = toolPayload(await server.executeToolRequest({
        name: 'applyTransportRelease', arguments: { transportReleasePlanId }
      }));
      expect(result).toMatchObject({ status: 'success', plan: { status: 'SUCCEEDED', result: { readbackStatus: 'R' } } });
      expect(Object.getOwnPropertyDescriptor(server, handlerName)?.value).toBe(handler);
      expect(release).toHaveBeenCalledExactlyOnceWith(transportNumber);
      expect(details.mock.calls).toEqual([[transportNumber], [transportNumber]]);
      const [previewClient, readbackClient] = details.mock.contexts as ADTClient[];
      expect(previewClient).toBe(release.mock.contexts[0]);
      expect(previewClient.stateful).toBe(session_types.stateful);
      expect(readbackClient === previewClient).toBe(!statelessReads);
      expect(readbackClient.stateful).toBe(statelessReads ? session_types.stateless : session_types.stateful);
      expect(stages).toEqual(statelessReads ? [
        { name: 'preview', write: 'busy', read: 'free' },
        { name: 'release', write: 'busy', read: 'free' },
        { name: 'readback', write: 'free', read: 'busy' }
      ] : [
        { name: 'preview', write: 'busy', read: 'busy' },
        { name: 'release', write: 'busy', read: 'busy' },
        { name: 'readback', write: 'busy', read: 'busy' }
      ]);
    } finally {
      await server.close();
      expect(http).not.toHaveBeenCalled();
      expect(rfc).not.toHaveBeenCalled();
    }
  });
});

async function probeGate(gate: ToolExecutionGate): Promise<'free' | 'busy'> {
  const [probe] = await Promise.allSettled([gate.run(async () => undefined)]);
  if (probe.status === 'fulfilled') return 'free';
  expect(probe.reason).toMatchObject({ code: 429 });
  return 'busy';
}

function toolPayload(result: Awaited<ReturnType<AbapAdtServer['executeToolRequest']>>): unknown {
  expect(result).not.toMatchObject({ isError: true });
  if (!('content' in result) || !Array.isArray(result.content)) throw new Error('Expected a tool result with content');
  const block = result.content[0];
  if (block?.type !== 'text') throw new Error('Expected a text tool result');
  return JSON.parse(block.text);
}
