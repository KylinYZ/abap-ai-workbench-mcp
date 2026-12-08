export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface RuntimeGuardrailValues {
  adtTimeoutMs: number;
  maxConcurrentTools: number;
  maxReadConcurrentTools: number;
  maxQueuedTools: number;
  queryDefaultRows: number;
  queryMaxRows: number;
  searchDefaultResults: number;
  searchMaxResults: number;
  maxArgumentBytes: number;
  maxResponseBytes: number;
  sourceCacheMaxEntries: number;
  sourceCacheMaxItemBytes: number;
  sourceCacheMaxTotalBytes: number;
  sourceCacheTtlMs: number;
  changePlanMaxEntries: number;
  rollbackFailedRetentionMs: number;
  logLevel: LogLevel;
}

type Environment = Record<string, string | undefined>;

export const PUBLIC_GUARDRAIL_FIELDS = {
  SAP_MCP_ADT_TIMEOUT_MS: { fallback: 60_000, minimum: 5_000, maximum: 600_000 },
  SAP_MCP_MAX_ARGUMENT_BYTES: { fallback: 5_242_880, minimum: 65_536, maximum: 52_428_800 },
  SAP_MCP_MAX_RESPONSE_BYTES: { fallback: 10_485_760, minimum: 1_048_576, maximum: 104_857_600 },
  SAP_MCP_QUERY_DEFAULT_ROWS: { fallback: 200, minimum: 1, maximum: 100_000 },
  SAP_MCP_QUERY_MAX_ROWS: { fallback: 5_000, minimum: 1, maximum: 100_000 },
  SAP_MCP_SEARCH_DEFAULT_RESULTS: { fallback: 50, minimum: 1, maximum: 10_000 },
  SAP_MCP_SEARCH_MAX_RESULTS: { fallback: 500, minimum: 1, maximum: 10_000 }
} as const;

function integer(environment: Environment, name: string, defaultValue: number, minimum: number, maximum: number): number {
  const raw = environment[name];
  if (raw === undefined || raw === '') return defaultValue;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} received '${raw}'; expected an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

export class RuntimeGuardrails {
  static fromEnvironment(environment: Environment = process.env): RuntimeGuardrailValues {
    const publicInteger = (name: keyof typeof PUBLIC_GUARDRAIL_FIELDS) => {
      const { fallback, minimum, maximum } = PUBLIC_GUARDRAIL_FIELDS[name];
      return integer(environment, name, fallback, minimum, maximum);
    };
    const values: RuntimeGuardrailValues = {
      adtTimeoutMs: publicInteger('SAP_MCP_ADT_TIMEOUT_MS'),
      // 写槽并发：SAP 写路径（stateful 会话/锁链）必须串行，默认 1。
      maxConcurrentTools: integer(environment, 'SAP_MCP_MAX_CONCURRENT_TOOLS', 1, 1, 1),
      maxReadConcurrentTools: integer(environment, 'SAP_MCP_MAX_READ_CONCURRENT_TOOLS', 6, 1, 12),
      maxQueuedTools: integer(environment, 'SAP_MCP_MAX_QUEUED_TOOLS', 50, 0, 1_000),
      queryDefaultRows: publicInteger('SAP_MCP_QUERY_DEFAULT_ROWS'),
      queryMaxRows: publicInteger('SAP_MCP_QUERY_MAX_ROWS'),
      searchDefaultResults: publicInteger('SAP_MCP_SEARCH_DEFAULT_RESULTS'),
      searchMaxResults: publicInteger('SAP_MCP_SEARCH_MAX_RESULTS'),
      maxArgumentBytes: publicInteger('SAP_MCP_MAX_ARGUMENT_BYTES'),
      maxResponseBytes: publicInteger('SAP_MCP_MAX_RESPONSE_BYTES'),
      sourceCacheMaxEntries: integer(environment, 'SAP_MCP_SOURCE_CACHE_MAX_ENTRIES', 256, 0, 1_000),
      sourceCacheMaxItemBytes: integer(environment, 'SAP_MCP_SOURCE_CACHE_MAX_ITEM_BYTES', 2_097_152, 65_536, 20_971_520),
      sourceCacheMaxTotalBytes: integer(environment, 'SAP_MCP_SOURCE_CACHE_MAX_TOTAL_BYTES', 32 * 1024 * 1024, 1, 256 * 1024 * 1024),
      sourceCacheTtlMs: integer(environment, 'SAP_MCP_SOURCE_CACHE_TTL_SECONDS', 900, 60, 3_600) * 1_000,
      changePlanMaxEntries: integer(environment, 'SAP_MCP_CHANGE_PLAN_MAX_ENTRIES', 100, 1, 1_000),
      rollbackFailedRetentionMs: integer(environment, 'SAP_MCP_ROLLBACK_FAILED_RETENTION_SECONDS', 86_400, 3_600, 604_800) * 1_000,
      logLevel: parseLogLevel(environment.SAP_MCP_LOG_LEVEL)
    };
    if (values.queryDefaultRows > values.queryMaxRows) {
      throw new Error('SAP_MCP_QUERY_DEFAULT_ROWS cannot exceed SAP_MCP_QUERY_MAX_ROWS.');
    }
    if (values.searchDefaultResults > values.searchMaxResults) {
      throw new Error('SAP_MCP_SEARCH_DEFAULT_RESULTS cannot exceed SAP_MCP_SEARCH_MAX_RESULTS.');
    }
    return values;
  }
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const value = raw || 'warn';
  if (value === 'error' || value === 'warn' || value === 'info' || value === 'debug') return value;
  throw new Error(`SAP_MCP_LOG_LEVEL received '${value}'; expected error, warn, info, or debug.`);
}
