import childProcess from 'child_process';
import { buildStaticToolCatalog } from '../config/StaticToolCatalog';
import type { SapSystemConfig } from '../config/MultiSystemConfig';
import { MultiSystemServer } from '../multi/MultiSystemServer';
import { configureLogLevel, createLogger } from '../lib/logger';
import { sourceCache } from '../lib/sourceCache';

it('lists per-target tools without starting a worker or modifying process state', async () => {
  const fork = jest.spyOn(childProcess, 'fork');
  const log = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  configureLogLevel('debug');
  sourceCache.set('/cached', 'original');
  const generation = sourceCache.generation;
  const environment = { ...process.env };
  const dev: SapSystemConfig = { id: 'dev', role: 'DEV', client: '100', profile: 'development-workbench', environment: {} };
  const qas: SapSystemConfig = { ...dev, id: 'qas', role: 'QAS' };
  const server = new MultiSystemServer({ systems: new Map([['dev', dev], ['qas', qas]]) }, 'must-not-run');
  try {
    const list = await server['getCatalog']();
    expect(list.tools[0].name).toBe('listSapSystems');
    expect(list.tools.find(tool => tool.name === 'applyAbapChange')?.inputSchema).toMatchObject({
      required: expect.arrayContaining(['system']), properties: { system: { enum: ['dev'] } }
    });
    expect(list.tools.find(tool => tool.name === 'searchObject')?.inputSchema.properties?.system).toMatchObject({ enum: ['dev', 'qas'] });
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
