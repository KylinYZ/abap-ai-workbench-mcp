import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const isolatedSuites = [
  'AbapChangeConfirmation',
  'AbapChangeWorkflow',
  'AbapMemberSourceReader',
  'AbapObjectCreationWorkflow',
  'AdtAxiosHttpClient',
  'AnalyzeLint',
  'AuthHandlers',
  'CdsSourceObjectCreationAdapter',
  'CodeAnalysisHandlers',
  'DdicPrimitiveCreationAdapter',
  'DebugConfirmation',
  'ElicitationRouting',
  'FocusedTaskHandlers',
  'GitBridgeApi',
  'JsonResponse',
  'MessageClassCreationAdapter',
  'ModernProtocol',
  'MultiSystemServer',
  'ObjectSourceHandlers',
  'OpenRfcTransportPolicy',
  'QualityCheckWorkflow',
  'RepositoryCreationCoverageManifest',
  'RepositoryObjectCreationConfirmation',
  'RepositoryObjectImportWorkflow',
  'RfcProbeHandlers',
  'RuntimeGuardrails',
  'SafeActivationHandlers',
  'SapReleaseCapability',
  'SourceObjectCreationAdapter',
  'SystemWorkerClient',
  'ToolCatalogBudget',
  'ToolCatalogIntegrity',
  'TransportCleanup',
  'TransportCreation',
  'TransportRelease',
  'VitestCompatibility',
  'VspCapabilityParity',
  'Wave2ReadConcurrency',
  'Wave3ATabular',
  'logger',
  'requestLimits',
  'sourceCache'
].map(name => `src/__tests__/${name}.test.ts`);

const defaults = {
  globals: true,
  environment: 'node',
  setupFiles: ['./scripts/vitest-setup.ts']
};

export default defineConfig({
  test: {
    maxWorkers: Math.min(8, Math.max(2, Math.floor(availableParallelism() / 2))),
    projects: [
      { test: { ...defaults, name: 'fast', pool: 'threads', isolate: false,
        include: ['src/**/__tests__/**/*.test.ts'], exclude: isolatedSuites } },
      { test: { ...defaults, name: 'isolated', pool: 'forks', isolate: true,
        include: isolatedSuites } }
    ],
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', '**/*.test.ts', '**/*.spec.ts', '**/*.d.ts'],
      reportsDirectory: 'coverage',
      reporter: ['text', 'lcov'],
      thresholds: {
        'src/config/RuntimeGuardrails.ts': { statements: 95, branches: 85, lines: 95 },
        'src/lib/ToolExecutionGate.ts': { statements: 100, branches: 90, functions: 100, lines: 100 },
        'src/lib/requestLimits.ts': { statements: 95, branches: 90, lines: 95 },
        'src/lib/sourceCache.ts': { statements: 90, branches: 85, lines: 90 },
        'src/safe/ChangePlanStore.ts': { statements: 90, lines: 90 }
      }
    }
  }
});
