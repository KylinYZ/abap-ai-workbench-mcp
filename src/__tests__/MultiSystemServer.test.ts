import childProcess from 'child_process';
import { buildStaticToolCatalog } from '../config/StaticToolCatalog';
import type { SapSystemConfig } from '../config/MultiSystemConfig';
import { MultiSystemServer } from '../multi/MultiSystemServer';
import { SystemWorkerClient, WorkerTransportError } from '../multi/SystemWorkerClient';
import { configureLogLevel, createLogger } from '../lib/logger';
import { sourceCache } from '../lib/sourceCache';

it('lists per-target tools without starting a worker or modifying process state', async () => {
  const fork = jest.spyOn(childProcess, 'fork');
  const log = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  configureLogLevel('debug');
  sourceCache.set('/cached', 'original');
  const generation = sourceCache.generation;
  const environment = { ...process.env };
  const dev: SapSystemConfig = { id: 'dev', role: 'DEV', client: '100', profile: 'development-workbench',
    environment: { SAP_MCP_TOOL_PROFILE: 'development-workbench' } };
  const qas: SapSystemConfig = { ...dev, id: 'qas', role: 'QAS' };
  const ops: SapSystemConfig = { ...qas, id: 'ops', profile: 'operations-readonly',
    environment: { SAP_MCP_TOOL_PROFILE: 'operations-readonly' } };
  const server = new MultiSystemServer({ systems: new Map([['dev', dev], ['qas', qas], ['ops', ops]]) }, 'must-not-run');
  try {
    const list = await server['getCatalog']();
    expect(list.tools[0].name).toBe('listSapSystems');
    expect(list.tools.find(tool => tool.name === 'applyAbapChange')?.inputSchema).toMatchObject({
      required: expect.arrayContaining(['system']), properties: { system: { enum: ['dev'] } }
    });
    for (const name of ['searchObject', 'readObjects']) {
      expect(list.tools.find(tool => tool.name === name)?.inputSchema.properties?.system).toMatchObject({ enum: ['dev', 'qas', 'ops'] });
    }
    for (const tool of list.tools.filter(tool => tool.name.startsWith('rapGen'))) {
      expect(tool.inputSchema.properties?.system).not.toMatchObject({ enum: expect.arrayContaining(['ops']) });
    }
    expect(fork).not.toHaveBeenCalled();
    expect(sourceCache.generation).toBe(generation);
    expect(sourceCache.get('/cached')).toBe('original');
    expect(process.env).toEqual(environment);
    expect(log).not.toHaveBeenCalled();
    createLogger('catalog-test').debug('logger state retained');
    expect(log).toHaveBeenCalledTimes(1);
    expect(() => buildStaticToolCatalog({ systemRole: 'DEV', toolProfile: 'unsupported' })).toThrow('Unsupported');
  } finally {
    log.mockRestore();
    fork.mockRestore();
    configureLogLevel('warn');
    sourceCache.clear();
  }
});

it.each([
  { label: 'direct ABAP Unit', name: 'unitTestEvaluation', args: { clas: 'ZCL_TEST' }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'focused ABAP Unit', name: 'sap', args: { action: 'test', params: { clas: 'ZCL_TEST' } }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'normalized focused ABAP Unit', name: 'sap', args: { action: '  TeSt  ', params: { clas: 'ZCL_TEST' } }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'focused quality', name: 'sap', args: { action: 'quality' }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'focused read', name: 'sap', args: { action: 'read' }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'focused edit preview', name: 'sap', args: { action: 'edit' }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'focused help', name: 'sap', args: { action: 'help' }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'invalid legacy create graph', name: 'sap', args: { action: 'create', params: { objects: [] } }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'develop call', name: 'sap', args: { action: 'develop', params: { action: 'call', tool: 'runQualityCheck' } }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'develop describe', name: 'sap', args: { action: 'develop', params: { action: 'describe', tool: 'runQualityCheck' } }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'unsupported develop spelling', name: 'sap', args: { action: ' Develop ', params: { action: 'call', tool: 'runQualityCheck' } }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'read-only advanced route', name: 'sapAdvanced', args: { action: 'read', tool: 'searchObject' }, expected: 'WORKER_CHILD_EXITED' },
  { label: 'debug route', name: 'sapDebug', args: { action: 'describe', tool: 'debuggerStackTrace' }, expected: 'OUTCOME_UNKNOWN' },
  { label: 'local tool', name: 'healthcheck', args: {}, expected: 'WORKER_CHILD_EXITED' },
  { label: 'undispatched ABAP Unit', name: 'sap', args: { action: 'test' }, dispatched: false, expected: 'WORKER_CHILD_EXITED' }
])('classifies worker transport errors for $label', async ({ name, args, dispatched = true, expected }) => {
  const request = jest.spyOn(SystemWorkerClient.prototype, 'request')
    .mockRejectedValue(new WorkerTransportError('WORKER_CHILD_EXITED', 'test worker exited', dispatched));
  const dev: SapSystemConfig = { id: 'dev', role: 'DEV', client: '100', profile: 'development-workbench',
    environment: { SAP_MCP_TOOL_PROFILE: 'focused' } };
  const server = new MultiSystemServer({ systems: new Map([['dev', dev]]) }, 'must-not-run');
  try {
    const signal = new AbortController().signal;
    const result = await server['route']({ name, arguments: { system: 'dev', ...args } }, signal);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({ method: 'call', call: { name, arguments: args, requestState: undefined } }, signal, undefined);
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining(`"code":"${expected}"`) }],
      _meta: { 'sap/target': { system: 'dev', client: '100' } }
    });
  } finally {
    server['closeWorkers']();
    request.mockRestore();
  }
});
