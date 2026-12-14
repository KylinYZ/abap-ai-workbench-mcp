import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildConfiguredToolCatalog, legacyHandlerFor } from '../config/StaticToolCatalog.js';
import { AuthHandlers } from '../handlers/AuthHandlers.js';
import { DiscoveryHandlers } from '../handlers/DiscoveryHandlers.js';
import { ReportHandlers } from '../handlers/ReportHandlers.js';

describe('static tool registration', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses the catalog registrations for legacy dispatch in catalog order', () => {
    const authDefinitions = AuthHandlers.prototype.getTools();
    const getAuthTools = vi.spyOn(AuthHandlers.prototype, 'getTools');
    const catalog = buildConfiguredToolCatalog({ systemRole: 'DEV', toolProfile: 'legacy-full' });
    const names = catalog.map(tool => tool.name);
    const legacyNames = names.filter(name => legacyHandlerFor(name) !== undefined);

    expect(legacyNames.slice(0, authDefinitions.length)).toEqual(authDefinitions.map(tool => tool.name));
    for (const definition of authDefinitions) {
      expect(legacyHandlerFor(definition.name)).toBe('authHandlers');
      expect(catalog.find(tool => tool.name === definition.name)).toMatchObject(definition);
    }
    expect(getAuthTools).toHaveBeenCalledTimes(1);
    expect(legacyHandlerFor('adtDiscovery')).toBe('discoveryHandlers');
    expect(names[names.indexOf(legacyNames.at(-1)!) + 1]).toBe('healthcheck');
    expect(legacyHandlerFor('healthcheck')).toBeUndefined();
    expect(legacyHandlerFor('getReportVariants')).toBeUndefined();
    expect(legacyHandlerFor('unknownTool')).toBeUndefined();
  });

  it('rejects duplicate legacy owners and accepts a subsequent clean build', () => {
    const duplicate = AuthHandlers.prototype.getTools()[0];
    const discoveryDefinitions = DiscoveryHandlers.prototype.getTools();
    vi.spyOn(DiscoveryHandlers.prototype, 'getTools').mockReturnValueOnce([...discoveryDefinitions, duplicate]);
    const options = { systemRole: 'DEV', toolProfile: 'legacy-full' };

    expect(() => buildConfiguredToolCatalog(options)).toThrow(
      "Duplicate MCP tool name 'login' registered by 'authHandlers' and 'discoveryHandlers'."
    );
    expect(buildConfiguredToolCatalog(options).filter(tool => tool.name === 'login')).toHaveLength(1);
    expect(legacyHandlerFor('login')).toBe('authHandlers');
  });

  it('checks ownership across groups before profile or role filtering', () => {
    const duplicate = AuthHandlers.prototype.getTools()[0];
    const reportDefinitions = ReportHandlers.prototype.getTools();
    vi.spyOn(ReportHandlers.prototype, 'getTools').mockReturnValueOnce([...reportDefinitions, duplicate]);

    expect(() => buildConfiguredToolCatalog({ systemRole: 'QAS', toolProfile: 'safe' })).toThrow(
      "Duplicate MCP tool name 'login' registered by 'authHandlers' and 'coverage'."
    );
  });
});
