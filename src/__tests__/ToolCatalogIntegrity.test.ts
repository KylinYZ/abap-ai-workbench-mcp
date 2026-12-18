import { AbapAdtServer } from '../index';
import { buildStaticToolCatalog } from '../config/StaticToolCatalog';
import { AdtErrorException, type ADTClient } from '../adt/index.js';
import { createGitBridgeTarget } from '../handlers/GitBridgeHandlers';
import { sourceCache } from '../lib/sourceCache';
import { RfcConnectionPool } from '../rfc/pool';
import { jsonToolResult, readInternalResult } from '../lib/jsonResponse';
import type { HttpClientOptions } from '../adt/index.js';
import {
  CONTROLLED_ADVANCED_MUTATION_TOOL_NAMES,
  RAW_ADVANCED_MUTATION_TOOL_NAMES,
  isToolAllowedForSystemRole,
  toolOperationClass
} from '../config/ToolOperationPolicy';

const originalEnvironment = { ...process.env };

function configureServer(role: string, profile: string, overrides: NodeJS.ProcessEnv = {}): AbapAdtServer {
  Object.assign(process.env, {
    SAP_URL: 'https://dev.example.test',
    SAP_USER: 'TEST_USER',
    SAP_PASSWORD: 'not-used',
    SAP_CLIENT: '100',
    SAP_LANGUAGE: 'EN',
    SAP_MCP_SYSTEM_ROLE: role,
    SAP_MCP_TOOL_PROFILE: profile,
    SAP_MCP_ALLOWED_HOSTS: 'dev.example.test',
    SAP_MCP_ALLOWED_CLIENTS: '100',
    SAP_MCP_ALLOWED_NAMESPACES: 'Z,Y',
    ...overrides
  });
  const server = new AbapAdtServer();
  jest.spyOn(server as any, 'probeBasisRelease').mockResolvedValue(undefined);
  return server;
}

describe('tool catalog integrity and raw advanced role policy', () => {
  beforeEach(() => sourceCache.clear());
  afterEach(() => sourceCache.clear());

  it.each([
    [403, 'AccessDenied', 'AUTHORIZATION_DENIED'],
    [404, 'ExceptionObjectNotFound', 'OBJECT_NOT_FOUND'],
    [404, 'ExceptionUriNotMapped', 'RESOURCE_UNAVAILABLE'],
    [404, '', 'NOT_FOUND_UNRESOLVED'],
    [406, '', 'MEDIA_TYPE_UNSUPPORTED'],
    [423, 'ExceptionResourceInvalidLockHandle', 'LOCK_INVALID']
  ] as const)('reports a sanitized SAP failure for %i %s', (status, type, reason) => {
    const server = configureServer('DEV', 'focused');
    const failure = AdtErrorException.create(status, {}, type, 'sensitive-response');
    const response = server['handleError'](failure);
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0].text)).toMatchObject({ httpStatus: status, reason, nextAction: expect.any(String) });
    expect(JSON.stringify(response)).not.toContain('sensitive-response');
  });

  afterAll(() => {
    process.env = originalEnvironment;
  });

  it.each([
    ['safe', 7],
    ['development', 210],
    ['diagnostic-readonly', 151],
    ['legacy-full', 222],
    ['development-workbench', 187],
    ['business-readonly', 19],
    ['operations-readonly', 54]
  ])('locks the DEV %s catalog at %i unique tools', (profile, expected) => {
    const server = configureServer('DEV', profile);
    const catalog = (server as any).toolCatalog as Array<{ name: string }>;
    expect(catalog).toHaveLength(expected);
    expect(new Set(catalog.map(tool => tool.name))).toHaveProperty('size', expected);
    expect(JSON.stringify(catalog)).not.toMatch(/"optional":true/);
  });

  it('keeps a compact default and explicit full workbench tools for existing scripts', () => {
    const focused = configureServer('DEV', 'focused');
    const workbench = configureServer('DEV', 'development-workbench');
    const compact = focused.getConfiguredToolCatalog();
    expect(compact).toHaveLength(18);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(15_000);
    expect(compact.every(tool => tool.annotations && tool._meta)).toBe(true);
    expect(compact.map(tool => tool.name)).toEqual(expect.arrayContaining(['sapAdvanced', 'sapDebug']));
    expect(compact.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'previewRepositoryObjectCreation', 'applyRepositoryObjectCreation', 'getRepositoryObjectCreationStatus'
    ]));
    for (const name of ['previewAbapObjectCreation', 'applyAbapObjectCreation', 'getAbapObjectCreationStatus']) {
      expect(compact.map(tool => tool.name)).not.toContain(name);
    }
    expect(workbench.getConfiguredToolCatalog(757)).toHaveLength(187);
    expect(workbench.getConfiguredToolCatalog(757).map(tool => tool.name)).toContain('previewRepositoryObjectCreation');
  });

  it('keeps unrelated tool domains lazy through listing and local dispatch', async () => {
    const server = configureServer('DEV', 'development-workbench');
    const domains = ['repositoryObjectCreationHandlers', 'safeAbapHandlers', 'safeDebugHandlers',
      'safeQualityHandlers', 'gitBridgeHandlers', 'reportHandlers', 'ui5WriteHandlers',
      'repositoryObjectImportHandlers', 'ddicHandlers', 'rfcProbeHandlers'];
    try {
      expect(server.getConfiguredToolCatalog(757)).toHaveLength(187);
      await expect(server['dispatchTool']('healthcheck', {})).resolves.toMatchObject({ status: 'healthy' });
      for (const property of domains) {
        expect(Object.getOwnPropertyDescriptor(server, property)?.get).toBeTypeOf('function');
      }
      const rfc = server['rfcProbeHandlers'];
      expect(server['rfcProbeHandlers']).toBe(rfc);
      expect(Object.getOwnPropertyDescriptor(server, 'rfcProbeHandlers')?.value).toBe(rfc);
    } finally {
      await server.close();
    }
  });

  it('reports Discovery evidence through sapDoctor and keeps healthcheck local', async () => {
    const previousEnvironment = { ...process.env };
    const server = configureServer('DEV', 'focused', {
      SAP_MCP_BASIS_RELEASE: '751', SAP_MCP_STATELESS_READS: 'true'
    });
    const adt = server['adtClient'];
    const discovery = jest.spyOn(adt.statelessClone, 'adtDiscovery').mockResolvedValue([{
      title: 'Dictionary',
      collection: [{ href: '/sap/bc/adt/ddic/ddl/sources', templateLinks: [],
        acceptedContentTypes: ['application/vnd.sap.adt.ddlsource+xml'] }]
    }]);
    jest.spyOn(adt.statelessClone, 'feeds').mockResolvedValue([]);
    jest.spyOn(adt.statelessClone, 'objectTypes').mockResolvedValue([]);
    const writeDiscovery = jest.spyOn(adt, 'adtDiscovery').mockRejectedValue(new Error('Unexpected stateful read'));
    try {
      expect(await server['dispatchTool']('healthcheck', {})).toMatchObject({
        sapCompatibility: { lastObservedAt: null, writeWorkflowLiveVerified: false }
      });
      expect(discovery).not.toHaveBeenCalled();
      const result = await server.executeToolRequest({ name: 'sapDoctor', arguments: {} });
      expect(readInternalResult(result)).toMatchObject({ result: { compatibility: {
        target: { basisRelease: 751, basisReleaseSource: 'configured-env' },
        operations: expect.arrayContaining([expect.objectContaining({
          operationId: 'repository.cds.create', observations: expect.arrayContaining([
            expect.objectContaining({ route: 'adt-cds-751', evidence: 'discovery-declared', status: 'ok' }),
            expect.objectContaining({ evidence: 'read-observed', status: 'skipped' })
          ])
        })]), writeWorkflowLiveVerified: false
      } } });
      expect(await server['dispatchTool']('healthcheck', {})).toMatchObject({
        sapCompatibility: { lastObservedAt: expect.any(String) }
      });
      expect(discovery).toHaveBeenCalledTimes(1);
      expect(writeDiscovery).not.toHaveBeenCalled();
    } finally {
      await server.close();
      process.env = previousEnvironment;
    }
  });

  it('records the 751 data element creation preview in sapDoctor without promoting it to live evidence', async () => {
    const previousEnvironment = { ...process.env };
    const server = configureServer('DEV', 'development-workbench', {
      SAP_MCP_BASIS_RELEASE: '751', SAP_MCP_STATELESS_READS: 'true', SAP_MCP_AUDIT_PATH: 'test-audit'
    });
    const client = server['adtClient'];
    const transport = 'DEVK900001';
    jest.spyOn(client, 'searchObject').mockImplementation(async (_, type) => type === 'DEVC/K'
      ? [{ 'adtcore:name': 'ZPKG', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/zpkg' }]
      : []);
    jest.spyOn(client, 'readControlledPackage').mockResolvedValue({ name: 'ZPKG', language: 'EN',
      masterLanguage: 'EN', masterSystem: 'DEV', responsible: 'TEST_USER' });
    jest.spyOn(client, 'validateNewObject').mockResolvedValue({ success: true } as never);
    jest.spyOn(client, 'transportInfo').mockResolvedValue({ TRANSPORTS: [{ TRKORR: transport }] } as never);
    jest.spyOn(client, 'transportDetails').mockResolvedValue({ 'tm:status': 'D' } as never);
    jest.spyOn(client.statelessClone, 'adtDiscovery').mockResolvedValue([]);
    jest.spyOn(client.statelessClone, 'feeds').mockResolvedValue([]);
    jest.spyOn(client.statelessClone, 'objectTypes').mockResolvedValue([]);
    const create = jest.spyOn(client, 'createObject').mockRejectedValue(new Error('Unexpected create in preview'));
    try {
      const result = await server.executeToolRequest({ name: 'previewRepositoryObjectCreation', arguments: {
        objectKind: 'DATA_ELEMENT', name: 'ZTEST_ELEMENT', description: 'Preview fixture', packageName: 'ZPKG',
        transportRequest: transport, properties: {
          typeName: '', dataType: 'CHAR', dataTypeLength: 10, dataTypeDecimals: 0,
          fieldLabels: { shortFieldLabel: 'Short', mediumFieldLabel: 'Medium', longFieldLabel: 'Long', headingFieldLabel: 'Heading' }
        }
      } });
      const text = Array.isArray(result.content) ? result.content[0]?.text : undefined;
      if (typeof text !== 'string') throw new Error('Expected a text result from the preview tool');
      expect(result.isError, text).not.toBe(true);
      expect(JSON.parse(text)).toMatchObject({ status: 'preview', review: { compatibility: {
        route: 'adt-data-element-751', putContentType: 'application/vnd.sap.adt.dataelements.v1+xml',
        activationMode: 'typed-object-reference'
      } } });
      expect(create).not.toHaveBeenCalled();

      const doctor = await server.executeToolRequest({ name: 'sapDoctor', arguments: {} });
      expect(readInternalResult(doctor)).toMatchObject({ result: { compatibility: {
        operations: expect.arrayContaining([expect.objectContaining({
          operationId: 'repository.data-element.create', observations: expect.arrayContaining([
            expect.objectContaining({ route: 'adt-data-element-751', evidence: 'configured-rule', status: 'ok' }),
            expect.objectContaining({ evidence: 'read-observed', status: 'skipped' })
          ])
        })]), writeWorkflowLiveVerified: false
      } } });
    } finally {
      await server.close();
      process.env = previousEnvironment;
    }
  });

  it.each(['751', '816'])('reports DDIC shell Discovery evidence independently of BASIS %s', async basis => {
    const previousEnvironment = { ...process.env };
    const server = configureServer('DEV', 'focused', { SAP_MCP_BASIS_RELEASE: basis, SAP_MCP_STATELESS_READS: 'true' });
    const readClient = server['adtClient'].statelessClone;
    const tables = '/sap/bc/adt/ddic/tables';
    const structures = '/sap/bc/adt/ddic/structures';
    const discovery = jest.spyOn(readClient, 'adtDiscovery')
      .mockResolvedValueOnce([{ title: 'DDIC', collection: [
        { href: `${tables}/validation`, acceptedContentTypes: ['application/vnd.sap.adt.tables.v2+xml'], templateLinks: [] },
        { href: structures, acceptedContentTypes: ['text/html'], templateLinks: [{
          rel: 'create', template: structures, type: 'application/vnd.sap.adt.structures.v2+xml'
        }] }
      ] }])
      .mockResolvedValueOnce([{ title: 'DDIC', collection: [
        { href: tables, acceptedContentTypes: ['application/vnd.sap.adt.tables.v1+xml'], templateLinks: [] },
        { href: structures, acceptedContentTypes: ['application/vnd.sap.adt.structures.v2+xml'], templateLinks: [] }
      ] }])
      .mockResolvedValueOnce([{ title: 'DDIC', collection: [
        { href: tables, acceptedContentTypes: ['application/vnd.sap.adt.tables.v2+xml'], templateLinks: [] },
        { href: structures, acceptedContentTypes: ['text/html'], templateLinks: [] }
      ] }]);
    jest.spyOn(readClient, 'feeds').mockResolvedValue([]);
    jest.spyOn(readClient, 'objectTypes').mockResolvedValue([]);
    async function expectShellEvidence(tableStatus: string, tableReason: string, structureStatus: string, structureReason: string) {
      const response = await server.executeToolRequest({ name: 'sapDoctor', arguments: {} });
      expect(readInternalResult(response)).toMatchObject({ result: { compatibility: {
        target: { basisRelease: Number(basis) }, writeWorkflowLiveVerified: false,
        operations: expect.arrayContaining([
          { operationId: 'repository.database-table.create', observations: [expect.objectContaining({
            evidence: 'discovery-declared', route: 'adt-table-shell', status: tableStatus, reason: tableReason
          })] },
          { operationId: 'repository.ddic-structure.create', observations: [expect.objectContaining({
            evidence: 'discovery-declared', route: 'adt-structure-shell', status: structureStatus, reason: structureReason
          })] }
        ])
      } } });
    }
    try {
      await expectShellEvidence('unknown', 'shell_collection_not_advertised', 'ok', 'shell_template_type_advertised');
      await expectShellEvidence('unknown', 'shell_content_type_not_confirmed', 'ok', 'shell_content_type_advertised');
      await expectShellEvidence('ok', 'shell_content_type_advertised', 'unknown', 'shell_content_type_not_advertised');
      for (const [httpStatus, status, reason] of [
        [401, 'unauthorized', 'shell_discovery_unauthorized'],
        [403, 'forbidden', 'shell_discovery_forbidden'],
        [404, 'error', 'shell_discovery_error'],
        [406, 'not-acceptable', 'shell_discovery_not_acceptable'],
        [415, 'not-acceptable', 'shell_discovery_not_acceptable'],
        [504, 'error', 'shell_discovery_timeout']
      ] as const) {
        discovery.mockRejectedValueOnce(AdtErrorException.create(httpStatus, {}, '', 'Backend failure'));
        await expectShellEvidence(status, reason, status, reason);
      }
      expect(discovery).toHaveBeenCalledTimes(9);
    } finally {
      await server.close();
      process.env = previousEnvironment;
    }
  });

  it('recovers the next 751 creation preview after a stateful request reports expiry', async () => {
    const previousEnvironment = { ...process.env };
    const server = configureServer('DEV', 'development', {
      SAP_MCP_BASIS_RELEASE: '751', SAP_MCP_SESSION_RECOVERY: 'true'
    });
    const client = server['adtClient'];
    const http = client.httpClient;
    const backend = http as unknown as { httpclient: { request: (options: HttpClientOptions) => Promise<unknown> } };
    const request = jest.spyOn(backend.httpclient, 'request').mockImplementation(async options => {
      if (options.url.endsWith('/discovery')) {
        return { status: 200, headers: { 'x-csrf-token': 'fixture' }, statusText: 'OK', body: '' };
      }
      return { status: 400, headers: { 'content-type': 'text/html' }, statusText: 'Bad Request',
        body: '<html><body>Session timed out - please log in again</body></html>' };
    });
    const reconnect = jest.spyOn(client, 'reconnect');
    try {
      await expect(http.request('/sap/bc/adt/debugger/listeners', { method: 'POST' })).rejects.toThrow();
      expect(server['sessionSupervisor']?.snapshot()).toMatchObject({ generation: 0, writeRecoveryPending: false });
      await expect(http.request('/sap/bc/adt/programs/programs/zfixture/source/main', { method: 'PUT' })).rejects.toThrow();
      expect(server['sessionSupervisor']?.snapshot()).toMatchObject({ generation: 0, writeRecoveryPending: true });
      expect(reconnect).not.toHaveBeenCalled();

      const dispatch = jest.spyOn(server as any, 'dispatchTool').mockImplementation(async () => {
        expect(server['sessionSupervisor']?.snapshot()).toMatchObject({ generation: 1, writeRecoveryPending: false });
        return { status: 'preview' };
      });
      const result = await server.executeToolRequest({ name: 'previewRepositoryObjectCreation', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.filter(([options]) => options.method === 'PUT')).toHaveLength(1);
    } finally {
      await server.close();
      process.env = previousEnvironment;
    }
  });

  it.each([751, 753, 757, 816])('reaches the full BASIS %i workbench through focused', async basis => {
    const server = configureServer('DEV', 'focused') as any;
    jest.spyOn(server, 'resolveBasisRelease').mockResolvedValue(basis);
    const read = await server.dispatchTool('sapAdvanced', { action: 'search' });
    const debug = await server.dispatchTool('sapDebug', { action: 'search' });
    const develop = await server.dispatchTool('sap', { action: 'develop', params: { action: 'search' } });
    const workbench = buildStaticToolCatalog({ systemRole: 'DEV', toolProfile: 'development-workbench', basisRelease: basis });
    const delegatedNames = [...read.tools, ...debug.tools, ...develop.tools].map(tool => tool.name);
    expect(new Set(delegatedNames).size).toBe(delegatedNames.length);
    expect(read.tools.every((tool: { name: string }) => isToolAllowedForSystemRole(tool.name, 'QAS'))).toBe(true);
    const reachable = new Set([...server.getConfiguredToolCatalog(basis).map((tool: { name: string }) => tool.name), ...delegatedNames]);
    expect(workbench.filter(tool => !reachable.has(tool.name))).toEqual([]);
    expect(read.tools).toContainEqual(expect.objectContaining({ name: 'readObjects', params: 'objects*' }));
    expect(develop.tools).toEqual(expect.arrayContaining([
      'executeAbap', 'previewCloneObject', 'gitTypes', 'lock', 'previewTransportCreation', 'previewRepositoryObjectImport',
      'listRepositoryObjectCreationCapabilities', 'describeRepositoryObjectCreation'
    ]
      .map(name => expect.objectContaining({ name }))));
    if (basis === 751) {
      for (const action of ['describe', 'read']) {
        await expect(server.dispatchTool('sapAdvanced', { action, tool: 'rapGenIsAvailable' })).rejects.toThrow('unavailable');
      }
    }
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('hides and rejects every DEV-only route for %p', async role => {
    const server = configureServer(role, 'focused') as any;
    const workbench = buildStaticToolCatalog({ systemRole: 'DEV', toolProfile: 'development-workbench' });
    const forbidden = workbench.filter(tool => !isToolAllowedForSystemRole(tool.name, role)).map(tool => tool.name);
    const reads = await server.dispatchTool('sapAdvanced', { action: 'search' });
    const exposed = [...reads.tools, ...server.getConfiguredToolCatalog()];
    expect(exposed.filter(tool => forbidden.includes(tool.name))).toEqual([]);
    for (const tool of forbidden) {
      await expect(server.dispatchTool(tool, {})).rejects.toThrow();
      for (const action of ['describe', 'read']) {
        await expect(server.dispatchTool('sapAdvanced', { action, tool })).rejects.toThrow('unavailable');
      }
      for (const action of ['describe', 'call']) {
        await expect(server.dispatchTool('sap', { action: 'develop', params: { action, tool } })).rejects.toThrow();
        await expect(server.dispatchTool('sapDebug', { action, tool })).rejects.toThrow();
      }
    }
  });

  it.each(['DEV', 'QAS', 'PRD', '', 'UNKNOWN'])('matches the static catalog for %s across profiles and BASIS releases', role => {
    const environment = { ...process.env };
    try {
      delete process.env.SAP_MCP_CONFIRMATION_MODE;
      delete process.env.SAP_MCP_BASIS_RELEASE;
      for (const profile of ['focused', 'developer', 'business', 'operations', 'expert', 'safe', 'development',
        'development-workbench', 'diagnostic-readonly', 'legacy-full', 'business-readonly', 'operations-readonly']) {
        const server = configureServer(role, profile);
        for (const basisRelease of [751, 753, 757, undefined]) {
          expect(buildStaticToolCatalog({ systemRole: role, toolProfile: profile, basisRelease }))
            .toEqual(server.getConfiguredToolCatalog(basisRelease));
        }
      }
    } finally {
      process.env = environment;
    }
  });

  it.each([true, false])('routes focused object and transport reads correctly with statelessReads=%s', async statelessReads => {
    const previous = process.env.SAP_MCP_STATELESS_READS;
    const server = configureServer('DEV', 'focused', { SAP_MCP_STATELESS_READS: String(statelessReads) });
    if (previous === undefined) delete process.env.SAP_MCP_STATELESS_READS;
    else process.env.SAP_MCP_STATELESS_READS = previous;
    const mainClient = server['adtClient'];
    const readClient = mainClient.statelessClone;
    const mainSearch = jest.spyOn(mainClient, 'searchObject').mockResolvedValue([]);
    const statelessSearch = jest.spyOn(readClient, 'searchObject').mockResolvedValue([]);
    const mainTransport = jest.spyOn(mainClient, 'transportInfo').mockRejectedValue(new Error('fixture'));
    const statelessTransport = jest.spyOn(readClient, 'transportInfo').mockRejectedValue(new Error('fixture'));

    const objectUri = '/sap/bc/adt/programs/programs/zfixture/source/main';
    await server['dispatchTool']('searchObject', { query: 'ZFIXTURE', max: 1 });
    await expect(server['dispatchTool']('transportInfo', { objSourceUrl: objectUri })).rejects.toThrow('Failed to get transport info: fixture');

    const [activeSearch, inactiveSearch] = statelessReads ? [statelessSearch, mainSearch] : [mainSearch, statelessSearch];
    const [activeTransport, inactiveTransport] = statelessReads ? [statelessTransport, mainTransport] : [mainTransport, statelessTransport];
    expect(activeSearch).toHaveBeenCalledWith('ZFIXTURE', undefined, 1);
    expect(activeTransport).toHaveBeenCalledWith(objectUri, undefined, undefined);
    expect(inactiveSearch).not.toHaveBeenCalled();
    expect(inactiveTransport).not.toHaveBeenCalled();
    expect(server['readExecutionGate'] === server['executionGate']).toBe(!statelessReads);
  });

  it.each([true, false])('enforces access and shared source-read concurrency with statelessReads=%s', async stateless => {
    const environment = { ...process.env };
    const server = configureServer('DEV', 'focused', { SAP_MCP_STATELESS_READS: String(stateless),
      SAP_MCP_MAX_READ_CONCURRENT_TOOLS: '2' }) as any;
    const primary = server.adtClient;
    const read = stateless ? primary.statelessClone : primary;
    const scope = jest.spyOn(server.safetyPolicy, 'assertReadAllowed');
    const urls: string[] = [];
    let active = 0;
    let peak = 0;
    const http = jest.spyOn(read.httpClient['httpclient'], 'request').mockImplementation(async (value: unknown) => {
      const options = value as HttpClientOptions;
      if (options.method === 'GET' && options.url === '/sap/bc/adt/core/discovery') return { status: 200, statusText: 'OK', body: '', headers: { 'x-csrf-token': 'fixture' } };
      urls.push(options.url);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (options.url.includes('zfail')) throw new Error('private fixture data');
      return { status: 200, statusText: 'OK', body: 'one\r\ntwo\nthree', headers: {} };
    });
    const descriptor = (objectName: string) => ({ objectType: 'PROGRAM', objectName, startLine: 2, maxLines: 1 });
    const batch = (names: string[]) => server.executeToolRequest({ name: 'sapAdvanced', arguments: {
      action: 'read', tool: 'readObjects', params: { objects: names.map(descriptor) }
    } });
    try {
      const [first, second] = await Promise.all([batch(['Z1', 'SAP_DENIED', 'ZFAIL']), batch(['Z2', 'Z3', 'Z4'])]);
      const results = (output: any) => JSON.parse(output.content[0].text).result.objects;
      expect(results(first)).toEqual([
        expect.objectContaining({ objectName: 'Z1', source: 'two\n', sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/), totalLines: 3, hasMore: true }),
        expect.objectContaining({ objectName: 'SAP_DENIED', status: 'error' }),
        expect.objectContaining({ objectName: 'ZFAIL', status: 'error' })
      ]);
      expect(JSON.stringify(first)).not.toContain('private fixture data');
      expect(results(second).map((item: any) => item.objectName)).toEqual(['Z2', 'Z3', 'Z4']);
      expect(scope).toHaveBeenCalledTimes(6);
      expect(urls).toHaveLength(5);
      expect(peak).toBe(stateless ? 2 : 1);
      expect((await batch(Array.from({ length: 21 }, (_, index) => `Z${index}`))).isError).toBe(true);
      expect(urls).toHaveLength(5);
    } finally {
      process.env = environment;
      http.mockRestore();
      read.httpClient.close();
      primary.httpClient.close();
    }
  });

  it('applies the wire opt-out before the byte cap and unwraps focused delegation', async () => {
    const environment = { ...process.env };
    const server = configureServer('DEV', 'focused', { SAP_MCP_MAX_RESPONSE_BYTES: '1048576' }) as any;
    const tool = { name: 'describeClassicTable', arguments: { tableName: 'T000' } };
    const payload = { status: 'success', result: { data: 'x'.repeat(600_000) } };
    const handler = jest.spyOn(server.highLevelReadHandlers, 'handle').mockImplementation(async () => jsonToolResult(payload));
    try {
      delete process.env.SAP_MCP_EMIT_STRUCTURED_CONTENT;
      expect(jsonToolResult(payload)).toHaveProperty('structuredContent', payload);
      expect(JSON.parse((await server.executeToolRequest(tool)).content[0].text).code).toBe(413);
      const duplicate = JSON.stringify(jsonToolResult(payload));
      process.env.SAP_MCP_EMIT_STRUCTURED_CONTENT = 'no';
      const single = await server.executeToolRequest(tool);
      expect(single).not.toHaveProperty('structuredContent');
      expect(readInternalResult(single)).toEqual(payload);
      expect(Buffer.byteLength(duplicate) / Buffer.byteLength(JSON.stringify(single))).toBeCloseTo(2, 2);
      const focused = await server.executeToolRequest({ name: 'sap', arguments: { action: 'table', params: tool.arguments } });
      expect(focused).not.toHaveProperty('structuredContent');
      expect(JSON.parse(focused.content[0].text).result.result).toEqual(payload.result);
      handler.mockResolvedValue({ ...single, structuredContent: payload });
      expect(await server.executeToolRequest(tool)).not.toHaveProperty('structuredContent');
      const definition = server.visibleToolCatalog.find((item: { name: string }) => item.name === tool.name);
      const smallPayload = { status: 'success', result: { columns: [] } };
      definition.outputSchema = { type: 'object' };
      handler.mockImplementation(async () => jsonToolResult(smallPayload));
      expect(await server.executeToolRequest(tool)).toHaveProperty('structuredContent', smallPayload);
    } finally {
      handler.mockRestore();
      process.env = environment;
    }
  });

  it('discovers daily development chains without loading their individual schemas at startup', async () => {
    const server = configureServer('DEV', 'focused') as any;
    const results = await server.dispatchTool('sap', { action: 'develop', params: { action: 'search' } });
    expect(results.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      'runQualityCheck', 'applyRepositoryObjectCreation', 'applyObjectActivation', 'applyTransportCreation', 'applyTransportRelease'
    ]));
    const dispatch = jest.spyOn(server.safeQualityHandlers, 'handle').mockResolvedValue({ status: 'ok' });
    await expect(server.dispatchTool('sap', { action: 'develop', params: {
      action: 'call', tool: 'runQualityCheck', params: { qualityPlanId: 'plan-1' }
    } })).resolves.toEqual({ status: 'ok' });
    expect(dispatch).toHaveBeenCalledWith('runQualityCheck', { qualityPlanId: 'plan-1' });
  });

  it('routes focused debugging through the attached stateful client and rejects raw controls', async () => {
    const server = configureServer('DEV', 'focused') as any;
    const debug = (tool: string, params: Record<string, unknown> = {}) =>
      server.dispatchTool('sapDebug', { action: 'call', tool, params });
    const variables = jest.spyOn(server.adtClient, 'debuggerVariables').mockResolvedValue([{ NAME: 'LV_TEST', VALUE: '1' }]);
    expect(JSON.stringify(await debug('debuggerVariables', { parents: ['@ROOT'] }))).toContain('LV_TEST');
    expect(variables).toHaveBeenCalledWith(['@ROOT']);
    expect(server.gateSelector('debuggerVariables')).toBe(server.gateSelector('debuggerStackTrace'));
    await expect(debug('debuggerStep')).rejects.toThrow('unavailable');
    await expect(server.dispatchTool('debuggerVariables', { parents: ['@ROOT'] })).rejects.toThrow('unavailable');

    const qas = configureServer('QAS', 'focused') as any;
    expect(qas.getConfiguredToolCatalog().map((tool: { name: string }) => tool.name)).not.toContain('sapDebug');
    await expect(qas.dispatchTool('sapDebug', { action: 'search' })).rejects.toThrow('permit only local and read-only operations');
    await expect(qas.dispatchTool('sap', { action: 'develop', params: { action: 'search' } })).rejects.toThrow('requires focused on a DEV target');
  });

  it('waits for a focused breakpoint hit without occupying the attached session gate', async () => {
    const previousAuditPath = process.env.SAP_MCP_AUDIT_PATH;
    const server = configureServer('DEV', 'focused', { SAP_MCP_AUDIT_PATH: 'test-audit' }) as any;
    if (previousAuditPath === undefined) delete process.env.SAP_MCP_AUDIT_PATH;
    else process.env.SAP_MCP_AUDIT_PATH = previousAuditPath;
    const workflow = server.safeDebugHandlers.workflow;
    jest.spyOn(workflow.audit, 'append').mockResolvedValue(undefined);
    let markListening!: () => void;
    let endListener!: () => void;
    const listenerStarted = new Promise<void>(resolve => { markListening = resolve; });
    const listenerResult = new Promise<void>(resolve => { endListener = resolve; });
    const listen = jest.spyOn(workflow.listenerClient, 'debuggerListen').mockImplementation(() => {
      markListening();
      return listenerResult;
    });
    const stack = jest.spyOn(server.adtClient, 'debuggerStackTrace').mockResolvedValue({ stack: [] });
    const debug = (tool: string, params: Record<string, unknown> = {}) =>
      server.dispatchTool('sapDebug', { action: 'call', tool, params });
    const preview = await debug('previewDebugOperation', { operation: {
      kind: 'CREATE_LISTENER', debuggingMode: 'user', terminalId: 'test-terminal', ideId: 'test-ide', targetUser: 'TEST_USER'
    } });
    const apply = debug('applyDebugOperation', { debugOperationPlanId: preview.structuredContent.plan.debugOperationPlanId });
    try {
      await listenerStarted;
      await debug('debuggerStackTrace', { semanticURIs: true });
      expect(stack).toHaveBeenCalledWith(true);
      expect(listen).toHaveBeenCalledWith('user', 'test-terminal', 'test-ide', 'TEST_USER', true, true, { timeout: 120_000 });
    } finally {
      endListener();
      await expect(apply).resolves.toMatchObject({ result: { status: 'ended_without_debuggee' } });
    }
  });

  it.each([
    ['applyTextPoolChange', 'textPoolPlanId'],
    ['applyCloneObject', 'clonePlanId'],
    ['applyControlledRename', 'renamePlanId']
  ])('queues %s exactly once behind the primary write slot', async (name, idField) => {
    const environment = { ...process.env };
    const server = configureServer('DEV', 'development-workbench', {
      SAP_MCP_CONFIRMATION_MODE: 'auto', SAP_MCP_BASIS_RELEASE: '757', SAP_MCP_MAX_CONCURRENT_TOOLS: '1'
    });
    const gate = server['executionGate'];
    let release!: () => void;
    const occupied = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
    const acquire = jest.spyOn(gate, 'run');
    const request = server.executeToolRequest({ name, arguments: { [idField]: 'no-such-plan' } });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(gate['queue']).toHaveLength(1);
    } finally {
      release();
      await occupied;
      acquire.mockRestore();
      await server.close();
      process.env = environment;
    }
    expect(JSON.stringify(await request)).toContain('PLAN_NOT_FOUND');
  });

  it('treats the focused test action as DEV execution and leaves it out of read-only catalogs', async () => {
    const readonly = configureServer('DEV', 'diagnostic-readonly');
    const qas = configureServer('QAS', 'focused') as any;
    expect(readonly.getConfiguredToolCatalog().map(tool => tool.name)).not.toContain('unitTestEvaluation');
    await expect(qas.dispatchTool('sap', { action: 'test', params: { clas: 'ZCL_TEST' } }))
      .rejects.toThrow('permit only local and read-only operations');
  });

  it('keeps hidden writes, old BASIS reads, and unsafe arguments out of advanced dispatch', async () => {
    const server = configureServer('DEV', 'developer') as any;
    jest.spyOn(server, 'resolveBasisRelease').mockResolvedValue(751);
    await expect(server.dispatchTool('applyTransportCreation', {})).rejects.toThrow('unavailable');
    for (const tool of ['previewTransportCreation', 'applyTransportCreation', 'previewAbapChange', 'previewRepositoryObjectImport',
      'previewDebugOperation', 'debuggerVariables']) {
      for (const action of ['describe', 'read']) {
        await expect(server.dispatchTool('sapAdvanced', { action, tool })).rejects.toThrow('unavailable');
      }
    }
    await expect(server.dispatchTool('sapAdvanced', { action: 'describe', tool: 'rapGenIsAvailable' })).rejects.toThrow('unavailable');
    await expect(server.dispatchTool('sapAdvanced', { action: 'read', tool: 'runQuery', params: { sqlQuery: 'DELETE FROM T000' } })).rejects.toThrow(/read-only|SELECT/i);
  });

  it('routes search, source inspection, change preview and plan status through the compact entry', async () => {
    const previousAuditPath = process.env.SAP_MCP_AUDIT_PATH;
    const server = configureServer('DEV', 'focused', { SAP_MCP_AUDIT_PATH: 'test-audit' }) as any;
    if (previousAuditPath === undefined) delete process.env.SAP_MCP_AUDIT_PATH;
    else process.env.SAP_MCP_AUDIT_PATH = previousAuditPath;
    const workflow = server.safeAbapHandlers.workflow;
    jest.spyOn(server.objectHandlers.readDomain, 'searchObject').mockResolvedValue([{ name: 'ZTEST' }]);
    const resolved = {
      objectType: 'PROGRAM', objectName: 'ZTEST', packageName: 'ZPKG',
      sourceUrl: '/sap/bc/adt/programs/programs/ztest/source/main',
      activationUrl: '/sap/bc/adt/programs/programs/ztest'
    };
    jest.spyOn(workflow.resolver, 'resolve').mockResolvedValue(resolved);
    jest.spyOn(workflow.client, 'getObjectSource').mockResolvedValue('REPORT ztest.');
    if (workflow.readResolver !== workflow.resolver) {
      jest.spyOn(workflow.readResolver, 'resolve').mockResolvedValue(resolved);
      jest.spyOn(workflow.readClient, 'getObjectSource').mockResolvedValue('REPORT ztest.');
    }
    jest.spyOn(workflow.readClient, 'transportInfo').mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    jest.spyOn(workflow.readClient, 'transportDetails').mockResolvedValue({ 'tm:status': 'D' });
    jest.spyOn(workflow.readClient, 'syntaxCheck').mockResolvedValue([]);
    jest.spyOn(workflow.audit, 'append').mockResolvedValue(undefined);
    const write = jest.spyOn(workflow.client, 'setObjectSource').mockRejectedValue(new Error('Unexpected write'));

    const call = (name: string, args: Record<string, unknown>) => server.executeToolRequest({ name, arguments: args });
    const object = { objectType: 'PROGRAM', objectName: 'ZTEST' };
    const search = await call('sap', { action: 'search', params: { query: 'ZTEST' } });
    expect(JSON.stringify(search)).toContain('ZTEST');
    const read = await call('sap', { action: 'read', params: object });
    expect(read.structuredContent.result.result.source).toBe('REPORT ztest.');
    const preview = await call('sap', { action: 'edit', params: {
      ...object, transportRequest: 'DEVK900001', newSource: 'REPORT ztest.\nWRITE / 1.'
    } });
    const plan = preview.structuredContent.result.result.plan;
    expect(plan.status).toBe('PREVIEWED');
    const status = await call('getAbapChangeStatus', { changePlanId: plan.changePlanId });
    expect(JSON.parse(status.content[0].text).plan).toMatchObject({ changePlanId: plan.changePlanId, status: 'PREVIEWED' });
    expect(write).not.toHaveBeenCalled();
  });

  it('uses the resolved credential for the APC bridge', () => {
    const target = createGitBridgeTarget('https://example.test', '100', 'TEST_USER', 'fixture-secret');
    expect(target.authorization).toBe(`Basic ${Buffer.from('TEST_USER:fixture-secret').toString('base64')}`);
  });

  it.each(['true', 'false'])('uses the configured client and gate for inspectAbapObject with stateless reads %s', async stateless => {
    const previous = process.env.SAP_MCP_STATELESS_READS;
    try {
      const server = configureServer('DEV', 'focused', { SAP_MCP_STATELESS_READS: stateless }) as any;
      const primary: ADTClient = server.adtClient;
      const useClone = stateless === 'true';
      const client = useClone ? primary.statelessClone : primary;
      const gate = server.readExecutionGate;
      const workflow = server.safeAbapHandlers.workflow;
      expect(workflow.readClient).toBe(client);
      expect(workflow.readResolver.client).toBe(client);
      expect(workflow.readResolver === workflow.resolver).toBe(!useClone);
      expect(gate === server.executionGate).toBe(!useClone);
      expect(server.gateSelector('inspectAbapObject')).toBe(gate);
      expect(server.gateSelector('previewAbapChange')).toBe(gate);
      const run = jest.spyOn(gate, 'run');
      const objectUrl = '/sap/bc/adt/programs/programs/ztest';
      const sourceUrl = `${objectUrl}/source/main`;
      const source = 'REPORT ztest.';
      const search = jest.spyOn(client, 'searchObject').mockResolvedValue([{
        'adtcore:name': 'ZTEST', 'adtcore:type': 'PROG/P', 'adtcore:uri': objectUrl
      }]);
      const structure = jest.spyOn(client, 'objectStructure').mockResolvedValue({
        objectUrl,
        metaData: {
          'abapsource:sourceUri': 'source/main',
          'adtcore:changedAt': 0, 'adtcore:changedBy': 'TEST_USER', 'adtcore:createdAt': 0,
          'adtcore:language': 'EN', 'adtcore:name': 'ZTEST', 'adtcore:responsible': 'TEST_USER',
          'adtcore:type': 'PROG/P', 'adtcore:version': 'active'
        },
        links: []
      });
      const getSource = jest.spyOn(client, 'getObjectSource').mockResolvedValue(source);
      if (useClone) {
        jest.spyOn(primary, 'searchObject').mockRejectedValue(new Error('Unexpected write-session search'));
        jest.spyOn(primary, 'getObjectSource').mockRejectedValue(new Error('Unexpected write-session source read'));
      }

      const result = await server.executeToolRequest({
        name: 'inspectAbapObject', arguments: { objectType: 'PROGRAM', objectName: 'ZTEST' }
      });
      expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'success', source });
      expect(run).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith('ZTEST', undefined, 50);
      expect(structure).toHaveBeenCalledWith(objectUrl, 'active');
      expect(getSource).toHaveBeenCalledWith(sourceUrl);
    } finally {
      if (previous === undefined) delete process.env.SAP_MCP_STATELESS_READS;
      else process.env.SAP_MCP_STATELESS_READS = previous;
    }
  });

  it('wires RFC probes to a lazy connection pool without an interval timer', () => {
    const server = configureServer('DEV', 'focused') as any;
    const pool = server.rfcProbeHandlers.pool;
    expect(pool).toBeInstanceOf(RfcConnectionPool);
    expect(pool.stats()).toEqual({ total: 0, idle: 0, busy: 0 });
    expect(pool.autoTickTimer).toBeUndefined();
  });

  it('dispatches batch activation mode through the MCP preview and rejects malformed values before preview', async () => {
    const server = configureServer('DEV', 'development-workbench') as any;
    const preview = jest.spyOn(server.repositoryObjectImportHandlers.workflow, 'preview')
      .mockResolvedValue({ activationMode: 'batch' });
    const call = (activationMode: string) => server.executeToolRequest({
      name: 'previewRepositoryObjectImport', arguments: { packageName: '$FIXTURE', activationMode }
    });
    try {
      expect((await call('batch')).isError).not.toBe(true);
      expect(preview).toHaveBeenCalledWith({ packageName: '$FIXTURE', activationMode: 'batch' });
      for (const value of ['ba\u0000tch', 'x'.repeat(17)]) {
        const result = await call(value);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 400, error: expect.stringContaining('activationMode') });
      }
      expect(preview).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('cools down failed RFC probes in memory and never persists failed results', async () => {
    const previous = process.env.SAP_MCP_BASIS_RELEASE;
    delete process.env.SAP_MCP_BASIS_RELEASE;
    const server = configureServer('DEV', 'development') as any;
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const probe = jest.mocked(server.probeBasisRelease);
    const write = jest.spyOn(server.basisReleaseCache, 'write').mockReturnValue({ value: 751, expiresAt: start + 7_200_000 });
    server.basisReleaseProbeResult = undefined;
    try {
      await expect(server.resolveBasisRelease()).resolves.toBeUndefined();
      clock.mockReturnValue(start + 299_999);
      expect(server.getConfiguredToolCatalog()).toHaveLength(210);
      await expect(server.resolveBasisRelease()).resolves.toBeUndefined();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
      clock.mockReturnValue(start + 300_000);
      probe.mockResolvedValueOnce(751);
      await expect(server.resolveBasisRelease()).resolves.toBe(751);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(751);
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.SAP_MCP_BASIS_RELEASE;
      else process.env.SAP_MCP_BASIS_RELEASE = previous;
      await server.close();
    }
  });

  it('serves a disk hit immediately and refreshes it once without probing from healthcheck', async () => {
    const previous = process.env.SAP_MCP_BASIS_RELEASE;
    delete process.env.SAP_MCP_BASIS_RELEASE;
    const server = configureServer('DEV', 'legacy-full') as any;
    const expiresAt = Date.now() + 60_000;
    server.basisReleaseProbeResult = { value: 757, expiresAt, source: 'disk-cache' };
    let finishProbe!: (release: number) => void;
    const probe = jest.mocked(server.probeBasisRelease).mockReturnValue(new Promise(resolve => { finishProbe = resolve; }));
    const write = jest.spyOn(server.basisReleaseCache, 'write').mockReturnValue({ value: 751, expiresAt });
    try {
      await expect(server.dispatchTool('healthcheck', {})).resolves.toMatchObject({ sapRelease: { basisRelease: 757, source: 'disk-cache' } });
      expect(probe).not.toHaveBeenCalled();
      process.env.SAP_MCP_BASIS_RELEASE = '753';
      await expect(server.resolveBasisRelease()).resolves.toBe(753);
      expect(probe).not.toHaveBeenCalled();
      delete process.env.SAP_MCP_BASIS_RELEASE;
      expect(server.getConfiguredToolCatalog().some((tool: { name: string }) => tool.name === 'rapGenGenerate')).toBe(true);
      const refresh = server.basisReleaseProbe;
      await expect(Promise.all([server.resolveBasisRelease(), server.resolveBasisRelease()])).resolves.toEqual([757, 757]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
      finishProbe(751);
      await expect(refresh).resolves.toBe(751);
      await expect(server.dispatchTool('healthcheck', {})).resolves.toMatchObject({ sapRelease: { basisRelease: 751, source: 'rfc-probe' } });
      expect(server.getConfiguredToolCatalog().some((tool: { name: string }) => tool.name === 'rapGenGenerate')).toBe(false);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(751);
    } finally {
      finishProbe(751);
      if (previous === undefined) delete process.env.SAP_MCP_BASIS_RELEASE;
      else process.env.SAP_MCP_BASIS_RELEASE = previous;
      await server.close();
    }
  });

  it('keeps healthcheck local and shares an in-flight BASIS probe', async () => {
    const previous = process.env.SAP_MCP_BASIS_RELEASE;
    delete process.env.SAP_MCP_BASIS_RELEASE;
    try {
      const server = configureServer('DEV', 'development') as any;
      let finishProbe!: (release: number) => void;
      const probe = jest.spyOn(server, 'probeBasisRelease').mockReturnValue(new Promise(resolve => { finishProbe = resolve; }));
      server.basisReleaseProbeResult = undefined;
      jest.spyOn(server.basisReleaseCache, 'write').mockReturnValue({ value: 751, expiresAt: Date.now() + 60_000 });
      await expect(server.dispatchTool('healthcheck', {})).resolves.toMatchObject({ sapRelease: { source: 'unresolved' } });
      expect(probe).not.toHaveBeenCalled();
      expect(server.getConfiguredToolCatalog()).toHaveLength(210);
      const calls = Promise.all([server.resolveBasisRelease(), server.resolveBasisRelease()]);
      expect(probe).toHaveBeenCalledTimes(1);
      finishProbe(751);
      await expect(calls).resolves.toEqual([751, 751]);
      await expect(server.dispatchTool('healthcheck', {})).resolves.toMatchObject({ sapRelease: { basisRelease: 751, source: 'rfc-probe' } });
      process.env.SAP_MCP_BASIS_RELEASE = '757';
      await expect(server.dispatchTool('healthcheck', {})).resolves.toMatchObject({ sapRelease: { basisRelease: 757, source: 'configured-env' } });
      await server.close();
    } finally {
      if (previous === undefined) delete process.env.SAP_MCP_BASIS_RELEASE;
      else process.env.SAP_MCP_BASIS_RELEASE = previous;
    }
  });

  it.each([true, false])('binds the four preview workflows to the selected domain (stateless=%s)', async stateless => {
    const server = configureServer('DEV', 'development-workbench', { SAP_MCP_STATELESS_READS: String(stateless) }) as any;
    const primary = server.adtClient;
    const reads = stateless ? primary.statelessClone : primary;
    try {
      const change = server.safeAbapHandlers.workflow;
      const quality = server.safeQualityHandlers.workflow;
      const imported = server.repositoryObjectImportHandlers.workflow;
      expect(change.readClient).toBe(reads);
      expect(change.readResolver.client).toBe(reads);
      expect(quality.readClient).toBe(reads);
      expect(quality.readResolver.client).toBe(reads);
      expect(imported.reads).toBe(reads);
      for (const tool of ['previewAbapChange', 'previewQualityCheck', 'previewRepositoryObjectImport', 'previewUi5Operation']) {
        expect(server.gateSelector(tool)).toBe(server.readExecutionGate);
      }
      for (const tool of ['previewDebugOperation', 'previewDebugVariableChange', 'debuggerStackTrace',
        'debuggerVariables', 'debuggerChildVariables', 'previewTransportCleanup', 'previewTransportRelease']) {
        expect(server.gateSelector(tool)).toBe(server.executionGate);
      }
      expect(server.readExecutionGate === server.executionGate).toBe(!stateless);
      const ui5 = server.ui5WriteHandlers.workflow;
      jest.spyOn(ui5.deps.audit, 'append').mockResolvedValue(undefined);
      const request = jest.spyOn(reads.httpClient, 'request').mockRejectedValue(AdtErrorException.create(404, {}, '', 'Not found'));
      const writeRequest = stateless ? jest.spyOn(primary.httpClient, 'request').mockRejectedValue(new Error('wrong domain')) : undefined;
      await expect(ui5.preview({ kind: 'create_app', appName: 'ZAPP', packageName: 'ZPKG' })).resolves.toMatchObject({ status: 'preview' });
      expect(request).toHaveBeenCalledWith(expect.stringMatching(/filestore/), expect.objectContaining({ method: 'GET' }));
      if (writeRequest) expect(writeRequest).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it.each([
    ['DEV', '751', true], ['DEV', '757', false], ['DEV', '', false], ['QAS', '751', false]
  ])('routes pending preflights only in the applicable scope (%s/%s)', async (role, release, applicable) => {
    const server = configureServer(role, 'development-workbench', {
      SAP_MCP_STATELESS_READS: 'true', SAP_MCP_BASIS_RELEASE: release, SAP_MCP_SESSION_RECOVERY: 'true'
    }) as any;
    server.basisReleaseProbeResult = undefined;
    try {
      for (const name of ['previewAbapChange', 'previewRepositoryObjectImport']) {
        expect(server.gateSelector(name)).toBe(server.readExecutionGate);
      }
      expect(server.sessionSupervisor.recordNonReplayableFailure(
        AdtErrorException.create(400, {}, '', 'Session timed out'))).toBe(applicable);
      for (const name of ['previewAbapChange', 'previewRepositoryObjectImport']) {
        expect(server.gateSelector(name)).toBe(applicable ? server.executionGate : server.readExecutionGate);
      }
      server.sessionSupervisor.handleEvent({ type: 'drop-session' });
      expect(server.gateSelector('previewAbapChange')).toBe(server.readExecutionGate);
    } finally { await server.close(); }
  });

  it.each(['previewAbapChange', 'previewRepositoryObjectImport'])(
    'reroutes a queued %s after pending appears and retains read supervision', async name => {
    const server = configureServer('DEV', 'development-workbench', {
      SAP_MCP_STATELESS_READS: 'true', SAP_MCP_BASIS_RELEASE: '751',
      SAP_MCP_MAX_READ_CONCURRENT_TOOLS: '1', SAP_MCP_SESSION_RECOVERY: 'true'
    }) as any;
    const stages: string[] = [];
    const reconnect = jest.spyOn(server.adtClient, 'reconnect').mockImplementation(async () => { stages.push('reconnect'); });
    const writeRun = jest.spyOn(server.executionGate, 'run');
    const readExecute = jest.spyOn(server.readSessionSupervisor, 'execute');
    const dispatch = jest.fn(async () => { stages.push('dispatch'); return 'prepared'; });
    let releaseRead!: () => void;
    let releaseWrite!: () => void;
    const occupiedRead = server.readExecutionGate.run(() => new Promise<void>(resolve => { releaseRead = resolve; }));
    const occupiedWrite = server.executionGate.run(() => new Promise<void>(resolve => { releaseWrite = resolve; }));
    try {
      const preview = server.runSupervisedTool(name, dispatch);
      server.sessionSupervisor.recordNonReplayableFailure(AdtErrorException.create(400, {}, '', 'Session timed out'));
      releaseRead();
      await occupiedRead;
      // The queued preview releases its read slot before waiting for the write slot.
      await server.readExecutionGate.run(async () => { stages.push('read-slot-free'); });
      expect(dispatch).not.toHaveBeenCalled();
      expect(reconnect).not.toHaveBeenCalled();
      releaseWrite();
      await occupiedWrite;
      await expect(preview).resolves.toBe('prepared');
      expect(stages).toEqual(['read-slot-free', 'reconnect', 'dispatch']);
      expect(writeRun).toHaveBeenCalledTimes(2);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(readExecute).toHaveBeenCalledWith(name, dispatch);
      expect(server.gateSelector(name)).toBe(server.readExecutionGate);
    } finally { releaseRead(); releaseWrite(); await server.close(); }
  });

  it('does not recover through a read slot and rechecks cleared pending before dispatch', async () => {
    const server = configureServer('DEV', 'development-workbench', {
      SAP_MCP_STATELESS_READS: 'true', SAP_MCP_BASIS_RELEASE: '751', SAP_MCP_SESSION_RECOVERY: 'true'
    }) as any;
    const reconnect = jest.spyOn(server.adtClient, 'reconnect').mockResolvedValue(undefined);
    const dispatch = jest.fn().mockResolvedValue('prepared');
    let release!: () => void;
    const occupied = server.executionGate.run(() => new Promise<void>(resolve => { release = resolve; }));
    try {
      server.sessionSupervisor.recordNonReplayableFailure(AdtErrorException.create(400, {}, '', 'Session timed out'));
      await server.superviseTool('previewAbapChange', dispatch, server.readExecutionGate);
      expect(reconnect).not.toHaveBeenCalled();
      expect(server.sessionSupervisor.writeRecoveryPending).toBe(true);
      const preview = server.runSupervisedTool('previewAbapChange', dispatch);
      server.sessionSupervisor.handleEvent({ type: 'drop-session' });
      release();
      await occupied;
      await expect(preview).resolves.toBe('prepared');
      expect(reconnect).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledTimes(2);
    } finally { release(); await server.close(); }
  });

  it.each([true, false])('hands off release polling to the appropriate domain (stateless=%s)', async stateless => {
    const server = configureServer('DEV', 'development-workbench', { SAP_MCP_STATELESS_READS: String(stateless) }) as any;
    const primary = server.adtClient;
    const reads = stateless ? primary.statelessClone : primary;
    const handlers = server.safeTransportCreationHandlers;
    const workflow = handlers.releaseWorkflow;
    jest.spyOn(workflow.audit, 'append').mockResolvedValue(undefined);
    const previewDetails = jest.spyOn(primary, 'transportDetails').mockResolvedValue({ 'tm:status': 'D', 'tm:owner': 'TEST_USER' });
    const release = jest.spyOn(primary, 'transportRelease').mockResolvedValue([]);
    const sleep = jest.spyOn(workflow, 'sleep').mockResolvedValue(undefined);
    try {
      const preview = await workflow.preview({ transportNumber: 'DEVK900001' });
      let finish!: (value: unknown) => void;
      const response = new Promise(resolve => { finish = resolve; });
      let started!: () => void;
      const polling = new Promise<void>(resolve => { started = resolve; });
      const details = jest.spyOn(reads, 'transportDetails').mockImplementation(() => { started(); return response; });
      const applying = handlers.releaseConfirmation.options.applyConfirmed(preview.plan.transportReleasePlanId, 'auto-config');
      await polling;
      let otherWrite = false;
      const competing = server.executionGate.run(async () => { otherWrite = true; });
      try {
        expect(otherWrite).toBe(stateless);
        expect(sleep).not.toHaveBeenCalled();
      } finally { finish({ 'tm:status': 'R' }); }
      await expect(applying).resolves.toMatchObject({ status: 'success' });
      await competing;
      expect(release).toHaveBeenCalledTimes(1);
      expect(details).toHaveBeenCalledTimes(stateless ? 1 : 2);
      if (stateless) expect(previewDetails).toHaveBeenCalledTimes(1);
    } finally { await server.close(); }
  });

  it('coalesces a burst of 64 MCP reads before the queue and reconnects only the read domain', async () => {
    const server = configureServer('DEV', 'development-workbench', {
      SAP_MCP_STATELESS_READS: 'true', SAP_MCP_MAX_READ_CONCURRENT_TOOLS: '1', SAP_MCP_MAX_QUEUED_TOOLS: '1'
    }) as any;
    const primary = server.adtClient;
    const reads = primary.statelessClone;
    const reconnect = jest.spyOn(reads, 'reconnect').mockResolvedValue(undefined);
    const primaryReconnect = jest.spyOn(primary, 'reconnect').mockRejectedValue(new Error('wrong session'));
    const gate = jest.spyOn(server.readExecutionGate, 'run');
    const search = jest.spyOn(reads, 'searchObject').mockRejectedValueOnce(AdtErrorException.create(401, {}, '', 'Unauthorized'))
      .mockResolvedValue([{ 'adtcore:name': 'ZTEST', 'adtcore:type': 'PROG/P', 'adtcore:uri': '/sap/bc/adt/programs/programs/ztest' }]);
    try {
      const request = { name: 'searchObject', arguments: { query: 'ZTEST' } };
      const results = await Promise.all(Array.from({ length: 64 }, () => server.executeToolRequest(request)));
      expect(results.filter(result => result.isError).slice(0, 1)).toEqual([]);
      expect(gate).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledTimes(2);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(primaryReconnect).not.toHaveBeenCalled();
    } finally {
      delete process.env.SAP_MCP_MAX_READ_CONCURRENT_TOOLS;
      delete process.env.SAP_MCP_MAX_QUEUED_TOOLS;
      await server.close();
    }
  });

  it.each([
    'safe', 'development', 'diagnostic-readonly', 'legacy-full',
    'development-workbench', 'business-readonly', 'operations-readonly'
  ])('publishes complete runtime safety metadata for DEV %s', profile => {
    const catalog = (configureServer('DEV', profile) as any).toolCatalog as Array<Record<string, any>>;
    for (const tool of catalog) {
      expect(tool.annotations).toEqual(expect.objectContaining({
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean)
      }));
      expect(tool._meta).toEqual(expect.objectContaining({
        operationClass: expect.stringMatching(/^(local-only|read-only tenant|mutating tenant)$/),
        approvalRequired: expect.any(Boolean)
      }));
      expect(tool.annotations.readOnlyHint).toBe(tool._meta.operationClass !== 'mutating tenant');
      if (tool._meta.operationClass === 'local-only') expect(tool.annotations.openWorldHint).toBe(false);
    }
  });

  it('exposes high-level reads in compatible non-safe profiles only', () => {
    const expected = ['readRuntimeDumps', 'describeClassicTable', 'inspectSapSystem', 'getAbapMemberSource'];
    expect((configureServer('DEV', 'safe') as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .toEqual(expect.not.arrayContaining(expected));
    for (const profile of ['development', 'diagnostic-readonly', 'legacy-full']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining(expected));
    }
    expect((configureServer('DEV', 'development-workbench') as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .toEqual(expect.arrayContaining(expected));
    expect((configureServer('DEV', 'business-readonly') as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .toEqual(expect.arrayContaining(['inspectSapSystem', 'describeClassicTable']));
    expect((configureServer('DEV', 'operations-readonly') as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .toEqual(expect.arrayContaining(['inspectSapSystem', 'readRuntimeDumps']));
  });

  it.each(['DEV', 'QAS', 'PRD', '', 'UNKNOWN'])('dispatches offline graph analysis without SAP for role %p', async role => {
    for (const profile of ['development', 'development-workbench', 'diagnostic-readonly', 'operations-readonly', 'legacy-full']) {
      const server = configureServer(role, profile);
      const client = (server as any).adtClient;
      const query = jest.spyOn(client, 'runQuery').mockRejectedValue(new Error('SAP calls forbidden'));
      const response = await (server as any).dispatchTool('analyzeDependencyGraph', {
        operation: 'stats', graph: { nodes: [], edges: [] }
      });
      expect(response.structuredContent.result).toMatchObject({
        scope: 'caller-supplied-snapshot', sapConnectionVerified: false, analysis: { nodeCount: 0 }
      });
      const boundaries = await (server as any).dispatchTool('analyzeDependencyGraph', {
        operation: 'boundaries', graph: { nodes: [{ id: 'CLAS:ZROOT', name: 'ZROOT', type: 'CLAS' }], edges: [] },
        boundaryScope: { label: 'CR-OFFLINE', objectIds: ['CLAS:ZROOT'] }
      });
      expect(boundaries.structuredContent.result.analysis).toMatchObject({ objectCount: 1, transportMembershipVerified: false });
      expect(query).not.toHaveBeenCalled();
    }
  });

  it.each(['safe', 'business-readonly'])('hides and rejects offline graph analysis in %s', async profile => {
    const server = configureServer('DEV', profile);
    expect((server as any).toolCatalog.map((tool: { name: string }) => tool.name)).not.toContain('analyzeDependencyGraph');
    const handle = jest.spyOn((server as any).dependencyGraphHandlers, 'handle');
    await expect((server as any).dispatchTool('analyzeDependencyGraph', {
      operation: 'stats', graph: { nodes: [], edges: [] }
    })).rejects.toMatchObject({ code: -32601 });
    expect(handle).not.toHaveBeenCalled();
  });

  it.each(['DEV', 'QAS', 'PRD', '', 'UNKNOWN'])('exposes serial load graph reads for role %p without enabling writes', async role => {
    for (const profile of ['development', 'development-workbench', 'diagnostic-readonly', 'operations-readonly', 'legacy-full']) {
      const server = configureServer(role, profile);
      const get = jest.spyOn(server['readHandlers'].loadGraph['loadGraph'], 'getLoadGraph').mockResolvedValue({
        source: 'D010INC', loadsTotal: 0, loadedByTotal: 0,
        objectName: 'ZTEST', direction: 'loaded_by', loads: [], loadedBy: [], notes: [],
        collection: { loaded_by: { status: 'ok', rowCount: 0, rowLimit: 2000 } }
      });
      const result = await (server as any).dispatchTool('buildLoadDependencyGraph', { objectType: 'CLAS', objectName: 'ZTEST' });
      expect(result.structuredContent.result.collection.queryCount).toBe(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(toolOperationClass('buildLoadDependencyGraph')).toBe('read-only');
    }
  });

  it.each(['safe', 'business-readonly'])('hides and rejects load graph builder in %s before reads', async profile => {
    const server = configureServer('DEV', profile);
    const get = jest.spyOn(server['readHandlers'].loadGraph['loadGraph'], 'getLoadGraph');
    expect((server as any).toolCatalog.map((tool: { name: string }) => tool.name)).not.toContain('buildLoadDependencyGraph');
    await expect((server as any).dispatchTool('buildLoadDependencyGraph', {
      objectType: 'CLAS', objectName: 'ZTEST'
    })).rejects.toMatchObject({ code: -32601 });
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['DEV', 'QAS', 'PRD', '', 'UNKNOWN'])('dispatches transport scope as read-only for role %p', async role => {
    for (const profile of ['development', 'development-workbench', 'diagnostic-readonly', 'operations-readonly', 'legacy-full']) {
      const server = configureServer(role, profile);
      const query = jest.fn().mockResolvedValue({ values: [] });
      (server['readHandlers'].transportScope as any).runQuery = query;
      const result = await (server as any).dispatchTool('getTransportScope', { transports: ['DEVK900001'] });
      expect(result.structuredContent.result.collection.status).toBe('partial');
      expect(query).toHaveBeenCalledTimes(1);
      expect(toolOperationClass('getTransportScope')).toBe('read-only');
    }
  });

  it.each(['safe', 'business-readonly'])('hides and rejects transport scope in %s before I/O', async profile => {
    const server = configureServer('DEV', profile);
    const handler = jest.spyOn(server['readHandlers'].transportScope, 'handle');
    expect((server as any).toolCatalog.map((tool: { name: string }) => tool.name)).not.toContain('getTransportScope');
    await expect((server as any).dispatchTool('getTransportScope', { transports: ['DEVK900001'] })).rejects.toMatchObject({ code: -32601 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('exposes direct URL source reads only in development and diagnostic profiles', () => {
    for (const profile of ['development', 'diagnostic-readonly', 'legacy-full', 'development-workbench']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toContain('getObjectSource');
    }
    for (const profile of ['safe', 'business-readonly', 'operations-readonly']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).not.toContain('getObjectSource');
    }
  });

  it('exposes repository creation capabilities only in DEV development profiles', () => {
    const expected = [
      'listRepositoryObjectCreationCapabilities', 'describeRepositoryObjectCreation',
      'previewRepositoryObjectCreation', 'applyRepositoryObjectCreation', 'getRepositoryObjectCreationStatus'
    ];
    for (const profile of ['development', 'development-workbench']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining(expected));
    }
    for (const profile of ['safe', 'diagnostic-readonly', 'legacy-full', 'business-readonly', 'operations-readonly']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.not.arrayContaining(expected));
    }
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('hides and rejects repository creation capabilities for role %p', async role => {
    const server = configureServer(role, 'development');
    const handlers = (server as any).repositoryObjectCreationHandlers;
    const handle = jest.spyOn(handlers, 'handle');

    expect((server as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .not.toContain('listRepositoryObjectCreationCapabilities');
    await expect((server as any).dispatchTool('listRepositoryObjectCreationCapabilities', {}))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(handle).not.toHaveBeenCalled();
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('hides and rejects ABAP change and creation chains for role %p', async role => {
    const chainTools = [
      'previewAbapChange', 'applyAbapChange', 'getAbapChangeStatus',
      'previewAbapObjectCreation', 'applyAbapObjectCreation', 'getAbapObjectCreationStatus'
    ];
    for (const profile of [
      'focused', 'safe', 'development', 'development-workbench', 'legacy-full',
      'diagnostic-readonly', 'business-readonly', 'operations-readonly'
    ]) {
      const server = configureServer(role, profile);
      const handle = jest.spyOn((server as any).safeAbapHandlers, 'handle');
      const catalog = server.getConfiguredToolCatalog();
      for (const name of chainTools) {
        expect(catalog.some(tool => tool.name === name)).toBe(false);
        await expect((server as any).dispatchTool(name, {}))
          .rejects.toMatchObject({ code: 'POLICY_DENIED', stage: 'policy' });
      }
      expect(handle).not.toHaveBeenCalled();
    }
  });

  it('exposes the controlled repository import chain only in DEV development profiles', () => {
    const expected = [
      'previewRepositoryObjectImport', 'applyRepositoryObjectImport', 'getRepositoryObjectImportStatus'
    ];
    for (const profile of ['development', 'development-workbench']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining(expected));
    }
    for (const profile of ['safe', 'diagnostic-readonly', 'legacy-full', 'business-readonly', 'operations-readonly']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.not.arrayContaining(expected));
    }
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('hides and rejects the controlled repository import chain for role %p', async role => {
    const server = configureServer(role, 'development');
    const handlers = (server as any).repositoryObjectImportHandlers;
    const handle = jest.spyOn(handlers, 'handle');

    expect((server as any).toolCatalog.map((tool: { name: string }) => tool.name))
      .not.toContain('previewRepositoryObjectImport');
    await expect((server as any).dispatchTool('previewRepositoryObjectImport', { packageName: '$TMP' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(handle).not.toHaveBeenCalled();
  });

  it('exposes repository cleanup only in DEV development profiles', () => {
    for (const profile of ['development', 'development-workbench']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining([
        'previewRepositoryObjectCleanup', 'applyRepositoryObjectCleanup', 'getRepositoryObjectCleanupStatus'
      ]));
    }
    for (const profile of ['safe', 'diagnostic-readonly', 'legacy-full', 'business-readonly', 'operations-readonly']) {
      const names = (configureServer('DEV', profile) as any).toolCatalog.map((tool: { name: string }) => tool.name);
      expect(names).not.toContain('previewRepositoryObjectCleanup');
    }
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('hides and rejects raw advanced writes for role %p', async role => {
    const server = configureServer(role, 'legacy-full');
    const catalog = (server as any).toolCatalog as Array<{ name: string }>;
    const client = (server as any).adtClient;
    client.setDomainProperties = jest.fn();

    expect(catalog.map(tool => tool.name)).toEqual(expect.not.arrayContaining([...RAW_ADVANCED_MUTATION_TOOL_NAMES]));
    await expect((server as any).dispatchTool('setDomainProperties', {
      domainUrl: '/domain', properties: {}, metaData: {}, lockHandle: 'lock'
    })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(client.setDomainProperties).not.toHaveBeenCalled();
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('limits every profile to local/read-only tools for role %p', role => {
    for (const profile of [
      'safe', 'development', 'diagnostic-readonly', 'legacy-full',
      'development-workbench', 'business-readonly', 'operations-readonly'
    ]) {
      const server = configureServer(role, profile);
      const catalog = (server as any).toolCatalog as Array<{ name: string }>;
      expect(catalog.every(tool => ['local', 'read-only'].includes(String(toolOperationClass(tool.name))))).toBe(true);
      expect(catalog.map(tool => tool.name)).toEqual(expect.not.arrayContaining([
        ...RAW_ADVANCED_MUTATION_TOOL_NAMES,
        ...CONTROLLED_ADVANCED_MUTATION_TOOL_NAMES
      ]));
    }
  });

  it.each(['QAS', 'PRD', '', 'UNKNOWN'])('rejects hidden controlled apply before confirmation for role %p', async role => {
    const server = configureServer(role, 'development');
    const advancedHandlers = (server as any).safeAdvancedHandlers;
    const handle = jest.spyOn(advancedHandlers, 'handle');

    await expect((server as any).dispatchTool('applyRapOperation', { operationPlanId: 'forged-plan' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(handle).not.toHaveBeenCalled();
  });

  it('rejects controlled advanced operations in DEV diagnostic-readonly', async () => {
    const server = configureServer('DEV', 'diagnostic-readonly');
    const advancedHandlers = (server as any).safeAdvancedHandlers;
    const handle = jest.spyOn(advancedHandlers, 'handle');

    await expect((server as any).dispatchTool('applyDdicPropertyChange', { operationPlanId: 'forged-plan' }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(handle).not.toHaveBeenCalled();
  });

  it('rejects direct calls to read tools hidden by a task-focused profile', async () => {
    const server = configureServer('DEV', 'business-readonly');
    const client = (server as any).adtClient;
    client.dumps = jest.fn();

    await expect((server as any).dispatchTool('readRuntimeDumps', {
      from: '2026-08-17T00:00:00+08:00', to: '2026-08-17T01:00:00+08:00'
    })).rejects.toMatchObject({ code: -32601 });
    expect(client.dumps).not.toHaveBeenCalled();
  });
});
