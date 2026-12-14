import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbapAdtServer } from '../AbapAdtServer.js';
import { ADTClient } from '../adt/index.js';
import { AdtHTTP, session_types } from '../adt/AdtHTTP.js';
import { AxiosHttpClient } from '../adt/AxiosHttpClient.js';
import { OpenRfcTransport } from '../rfc/open-rfc-transport.js';

const sqlQuery = 'SELECT MANDT FROM T000';
const elementPath = '/sap/bc/adt/ddic/dataelements/ZREAD_ASSEMBLY';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('read tool assembly', () => {
  it.each([true, false])('routes query and i18n reads with stateless_reads=%s', async statelessReads => {
    const environment = {
      SAP_URL: 'https://read-assembly.example.test',
      SAP_USER: 'FIXTURE_USER',
      SAP_CLIENT: '100',
      SAP_LANGUAGE: 'EN',
      SAP_MCP_SYSTEM_ROLE: 'DEV',
      SAP_MCP_TOOL_PROFILE: 'development-workbench',
      SAP_MCP_BASIS_RELEASE: '757',
      SAP_MCP_STATELESS_READS: String(statelessReads),
      SAP_MCP_SESSION_RECOVERY: 'false',
      SAP_MCP_ALLOWED_HOSTS: 'read-assembly.example.test',
      SAP_MCP_ALLOWED_CLIENTS: '100'
    };
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);

    const network = vi.spyOn(AxiosHttpClient.prototype, 'request').mockRejectedValue(new Error('Unexpected HTTP transport'));
    const rfc = vi.spyOn(OpenRfcTransport.prototype, 'connect').mockRejectedValue(new Error('Unexpected RFC connection'));
    const query = vi.spyOn(ADTClient.prototype, 'runQuery').mockResolvedValue({ columns: [], values: [{ MANDT: '100' }] });
    const read = vi.spyOn(AdtHTTP.prototype, 'request').mockImplementation(async (url, options) => {
      if (url !== elementPath || options?.method !== 'GET') throw new Error(`Unexpected ADT request: ${url}`);
      return {
        status: 200, statusText: 'OK', headers: {},
        body: '<wbobj><dataElement><shortFieldLabel>Fixture label</shortFieldLabel></dataElement></wbobj>'
      };
    });

    const server = new AbapAdtServer('fixture-password');
    try {
      const catalog = server.getConfiguredToolCatalog();
      for (const name of ['runQuery', 'getDataElementLabels']) {
        expect(catalog.find(tool => tool.name === name)).toMatchObject({ annotations: { readOnlyHint: true } });
      }
      expect(query).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(rfc).not.toHaveBeenCalled();

      const queryResult = await server.executeToolRequest({
        name: 'runQuery', arguments: { sqlQuery, rowNumber: 5, decode: true }
      });
      expect(toolPayload(queryResult)).toMatchObject({ status: 'success', result: { values: [{ MANDT: '100' }] } });
      expect(query).toHaveBeenCalledExactlyOnceWith(sqlQuery, 5, true);
      const queryClient = query.mock.contexts[0] as ADTClient;
      expect(queryClient.stateful).toBe(statelessReads ? session_types.stateless : session_types.stateful);

      const labels = await server.executeToolRequest({
        name: 'getDataElementLabels', arguments: { dataElement: 'zread_assembly', language: 'de' }
      });
      expect(toolPayload(labels)).toMatchObject({
        status: 'success', result: { dataElement: 'ZREAD_ASSEMBLY', language: 'DE', labels: { short: 'Fixture label' } }
      });
      expect(read).toHaveBeenCalledExactlyOnceWith(elementPath, expect.objectContaining({
        method: 'GET', qs: { 'sap-language': 'DE' }
      }));
      expect(read.mock.contexts[0]).toBe(queryClient.httpClient);
      expect(network).not.toHaveBeenCalled();
      expect(rfc).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

function toolPayload(result: Awaited<ReturnType<AbapAdtServer['executeToolRequest']>>): unknown {
  expect(result).not.toMatchObject({ isError: true });
  if (!('content' in result) || !Array.isArray(result.content)) throw new Error('Expected a tool result with content');
  const block = result.content[0];
  if (block?.type !== 'text') throw new Error('Expected a text tool result');
  return JSON.parse(block.text);
}
