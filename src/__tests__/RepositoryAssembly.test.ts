import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbapAdtServer } from '../AbapAdtServer.js';
import { ADTClient, AxiosHttpClient, TypeKinds } from '../adt/index.js';
import { writeZipStoredEntries } from '../abapgit/zip-reader.js';
import type { WorkerCall } from '../multi/SystemWorkerProtocol.js';
import { AuditLogger } from '../safe/AuditLogger.js';

const transportRequest = 'DEVK900001';
const formCapabilities = { elicitation: { form: {} } };
const creation = {
  preview: 'previewRepositoryObjectCreation',
  apply: 'applyRepositoryObjectCreation',
  status: 'getRepositoryObjectCreationStatus',
  idKey: 'creationPlanId',
  args: {
    objectKind: 'PROGRAM', name: 'ZASSEMBLY_CREATE', packageName: 'ZASSEMBLY',
    description: 'Assembly fixture', transportRequest, source: 'REPORT zassembly_create.'
  }
};
const objectImport = {
  preview: 'previewRepositoryObjectImport',
  apply: 'applyRepositoryObjectImport',
  status: 'getRepositoryObjectImportStatus',
  idKey: 'importPlanId',
  args: {
    packageName: '$ASSEMBLY',
    zipBase64: writeZipStoredEntries([
      { path: 'zassembly_import.prog.abap', text: 'REPORT zassembly_import.' }
    ]).toString('base64')
  }
};

type ToolResult = Awaited<ReturnType<AbapAdtServer['executeToolRequest']>>;

function toolPayload(result: ToolResult) {
  const entry = 'content' in result && Array.isArray(result.content) ? result.content[0] : undefined;
  if (entry?.type === 'text' && typeof entry.text === 'string') {
    return JSON.parse(entry.text);
  }
  throw new Error('Expected a tool result with a JSON text payload.');
}

function blockSapHttp() {
  return vi.spyOn(AxiosHttpClient.prototype, 'request').mockImplementation(async () => {
    throw new Error('Unexpected SAP HTTP request in repository assembly test.');
  });
}

describe('repository assembly through executeToolRequest', () => {
  let server: AbapAdtServer;
  let sapHttp: ReturnType<typeof blockSapHttp>;

  beforeEach(() => {
    for (const [name, value] of Object.entries({
      SAP_URL: 'https://assembly.example.test',
      SAP_USER: 'ASSEMBLY_USER',
      SAP_CLIENT: '100',
      SAP_MCP_SYSTEM_ROLE: 'DEV',
      SAP_MCP_TOOL_PROFILE: 'development-workbench',
      SAP_MCP_ALLOWED_HOSTS: 'assembly.example.test',
      SAP_MCP_ALLOWED_CLIENTS: '100',
      SAP_MCP_ALLOWED_NAMESPACES: 'Z',
      SAP_MCP_AUDIT_PATH: '.repository-assembly-test-audit',
      SAP_MCP_BASIS_RELEASE: '757',
      SAP_MCP_CONFIRMATION_MODE: 'native',
      SAP_MCP_CONFIRMATION_PROVIDER: 'mcp-form',
      SAP_MCP_STATELESS_READS: 'true',
      SAP_MCP_SESSION_RECOVERY: 'false'
    })) vi.stubEnv(name, value);

    sapHttp = blockSapHttp();
    vi.spyOn(AuditLogger.prototype, 'append').mockResolvedValue(undefined);
    vi.spyOn(ADTClient.prototype, 'searchObject').mockImplementation(async (query, type) => {
      if ((query === 'ZASSEMBLY' && type === undefined) || (query === '$ASSEMBLY' && type === 'DEVC/K')) {
        return [{
          'adtcore:name': query,
          'adtcore:type': 'DEVC/K',
          'adtcore:uri': `/sap/bc/adt/packages/${encodeURIComponent(query.toLowerCase())}`
        }];
      }
      if (query === 'ZASSEMBLY_CREATE' && type === undefined) return [];
      throw new Error(`Unexpected object search: ${query} (${type})`);
    });
    vi.spyOn(ADTClient.prototype, 'runQuery').mockImplementation(async sql => {
      expect(sql).toMatch(/FROM tadir\b/i);
      expect(sql).toContain("'ZASSEMBLY_IMPORT'");
      return {
        columns: ['OBJECT', 'OBJ_NAME', 'DELFLAG'].map(name => ({
          name, type: TypeKinds.CHAR, description: '', keyAttribute: false, colType: '', isKeyFigure: false, length: 30
        })),
        values: []
      };
    });
    vi.spyOn(ADTClient.prototype, 'transportInfo').mockResolvedValue({
      DEVCLASS: 'ZASSEMBLY', TRANSPORTS: [{ TRKORR: transportRequest }]
    } as Awaited<ReturnType<ADTClient['transportInfo']>>);
    vi.spyOn(ADTClient.prototype, 'transportDetails').mockResolvedValue({
      'tm:number': transportRequest,
      'tm:owner': 'ASSEMBLY_USER',
      'tm:desc': 'Assembly fixture',
      'tm:status': 'D',
      'tm:uri': `/sap/bc/adt/cts/transportrequests/${transportRequest}`,
      links: [], objects: [], tasks: []
    });
    vi.spyOn(ADTClient.prototype, 'validateNewObject').mockResolvedValue({ success: true });
    vi.spyOn(ADTClient.prototype, 'readControlledPackage').mockResolvedValue({
      name: '$ASSEMBLY', language: 'EN', masterLanguage: 'EN', responsible: 'ASSEMBLY_USER'
    });
    server = new AbapAdtServer('assembly-test-password');
  });

  afterEach(async () => {
    try {
      await server?.close();
      expect(sapHttp).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  function call(name: string, args: WorkerCall['arguments'] = {}, request: Partial<WorkerCall> = {}) {
    return server.executeToolRequest({ ...request, name, arguments: args });
  }

  async function preview(chain: typeof creation | typeof objectImport): Promise<string> {
    const payload = toolPayload(await call(chain.preview, chain.args));
    const result = chain === objectImport ? payload.result : payload;
    expect(result, JSON.stringify(payload)).toMatchObject({
      status: 'preview', plan: { status: 'PREVIEWED', [chain.idKey]: expect.any(String) }
    });
    return result.plan[chain.idKey];
  }

  function initialized(handler: string): boolean {
    return Object.hasOwn(Object.getOwnPropertyDescriptor(server, handler) ?? {}, 'value');
  }

  it.each([
    { first: creation, firstHandler: 'repositoryObjectCreationHandlers', otherHandler: 'repositoryObjectImportHandlers' },
    { first: objectImport, firstHandler: 'repositoryObjectImportHandlers', otherHandler: 'repositoryObjectCreationHandlers' }
  ])('initializes only the requested handler for $first.preview', async ({ first, firstHandler, otherHandler }) => {
    expect(server.getConfiguredToolCatalog().map(tool => tool.name)).toEqual(
      expect.arrayContaining([creation.preview, objectImport.preview])
    );
    expect(toolPayload(await call('healthcheck'))).toMatchObject({ status: 'healthy' });
    expect(initialized(firstHandler)).toBe(false);
    expect(initialized(otherHandler)).toBe(false);

    const id = await preview(first);
    expect(initialized(firstHandler)).toBe(true);
    expect(initialized(otherHandler)).toBe(false);
    const status = toolPayload(await call(first.status, { [first.idKey]: id }));
    expect(status.plan ?? status.result).toMatchObject({ [first.idKey]: id, status: 'PREVIEWED' });
  });

  it('uses current request capabilities for both chains, keeps plans separate, and cancels before any SAP write', async () => {
    const creationId = await preview(creation);
    const importId = await preview(objectImport);

    for (const [chain, wrongId] of [[creation, importId], [objectImport, creationId]] as const) {
      expect(toolPayload(await call(chain.status, { [chain.idKey]: wrongId }))).toMatchObject({
        error: { code: 'PLAN_NOT_FOUND' }
      });
    }

    for (const [chain, id, summary] of [
      [creation, creationId, /ZASSEMBLY_CREATE/],
      [objectImport, importId, /Import 1 object\(s\) into package \$ASSEMBLY/]
    ] as const) {
      const args = { [chain.idKey]: id };
      const required = await call(chain.apply, args, { clientCapabilities: formCapabilities });
      expect(required).toMatchObject({
        resultType: 'input_required',
        requestState: expect.any(String),
        inputRequests: { confirm: { params: { message: expect.stringMatching(summary) } } }
      });
      const retry = {
        requestState: 'requestState' in required ? required.requestState : undefined,
        inputResponses: { confirm: { action: 'accept', content: { decision: 'cancel' } } }
      };
      expect(toolPayload(await call(chain.apply, args, { ...retry, clientCapabilities: {} }))).toMatchObject({
        error: { code: 'CONFIRMATION_UNSUPPORTED' }
      });
      const cancelled = toolPayload(await call(chain.apply, args, { ...retry, clientCapabilities: formCapabilities }));
      expect(cancelled).toMatchObject(chain === creation
        ? { status: 'confirmation_declined', creationPlanId: id }
        : { error: { code: 'POLICY_DENIED', stage: 'confirmation' } });

      const status = toolPayload(await call(chain.status, args));
      expect(status.plan ?? status.result).toMatchObject({ [chain.idKey]: id, status: 'PREVIEWED' });
    }
  });
});
