import { adtHttpStatus, isAdtError, isSessionExpiredError } from './AdtException.js';
import { buildSqlValueBatches } from './DatapreviewSqlBatching.js';

export const TRANSPORT_IMPORT_MAX_REQUESTS = 20;
export const TRANSPORT_IMPORT_MAX_ROWS = 500;
const REQUEST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/;
const UTC_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.000)?Z$/;
const EXPORT_STEPS = new Set(['E', 'e', 'f']);
const COLUMNS = ['TRKORR', 'TRCLI', 'TRSTEP', 'RETCODE', 'TRTIME', 'TARSYSTEM'] as const;

export interface GetTransportImportStatusInput {
  transportRequests: string[];
  since?: string;
}

export interface TransportImportQueryTarget {
  systemAlias?: string;
  systemId?: string;
  client?: string;
}

export interface TransportImportLogStep {
  sourceClient: string;
  targetSystem: string;
  step: string;
  stepKind: 'EXPORT' | 'UNCLASSIFIED';
  returnCode: string;
  trtime: string;
  timestampUtc: string | null;
}

type EvidenceStatus = 'EXPORT_ONLY' | 'NO_VISIBLE_RECORDS' | 'PARTIAL_EVIDENCE' | 'UNAVAILABLE';
type UnavailableReason = 'AUTHENTICATION_REQUIRED' | 'AUTHORIZATION_DENIED' | 'RESOURCE_UNAVAILABLE' | 'INVALID_RESPONSE';

export interface GetTransportImportStatusResult {
  source: { table: 'TPALOG'; channel: 'ADT_DATA_PREVIEW'; queryTarget: TransportImportQueryTarget };
  since?: string;
  rowLimit: number;
  truncated: boolean;
  invalidRows: number;
  unavailable?: { reason: UnavailableReason; httpStatus?: number };
  requests: { transportRequest: string; status: EvidenceStatus; steps: TransportImportLogStep[] }[];
  notes: string[];
}

export interface TransportImportStatusClient {
  getTransportImportStatus(input: GetTransportImportStatusInput): Promise<GetTransportImportStatusResult>;
}

interface QueryClient {
  readonly client?: string;
  runQuery(sqlQuery: string, rowNumber?: number, decode?: boolean): Promise<{
    values?: Record<string, unknown>[];
    columns?: { name: string }[];
  }>;
}

interface TransportImportLogRow {
  request: string;
  step: TransportImportLogStep;
}

export class TransportImportStatusInputError extends Error {}

function parseUtcSecond(value: string): string | null {
  const match = UTC_PATTERN.exec(value);
  if (!match || match[1].startsWith('0000-')) return null;
  const iso = match[1] + '.000Z';
  const timestamp = new Date(iso);
  return !Number.isNaN(timestamp.getTime()) && timestamp.toISOString() === iso ? match[1] + 'Z' : null;
}

export function parseTransportImportStatusInput(input: unknown): GetTransportImportStatusInput {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => key !== 'transportRequests' && key !== 'since')) {
    throw new TransportImportStatusInputError('getTransportImportStatus accepts only transportRequests and since.');
  }
  const { transportRequests, since } = input as Record<string, unknown>;
  if (!Array.isArray(transportRequests) || transportRequests.length === 0 ||
    transportRequests.length > TRANSPORT_IMPORT_MAX_REQUESTS) {
    throw new TransportImportStatusInputError('transportRequests must contain 1 to ' + TRANSPORT_IMPORT_MAX_REQUESTS + ' request IDs.');
  }
  const requests = new Set<string>();
  for (const raw of transportRequests) {
    const request = typeof raw === 'string' ? raw.trim() : '';
    if (!REQUEST_PATTERN.test(request)) {
      throw new TransportImportStatusInputError('Each transport request ID must have 1–20 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.');
    }
    requests.add(request.toUpperCase());
  }
  if (since === undefined) return { transportRequests: [...requests] };
  const utc = typeof since === 'string' ? parseUtcSecond(since) : null;
  if (!utc) throw new TransportImportStatusInputError('since must be a valid UTC timestamp in YYYY-MM-DDTHH:mm:ssZ format.');
  return { transportRequests: [...requests], since: utc };
}

function columnName(name: string): string {
  // Data Preview may qualify the column with its table name.
  return name.toUpperCase().replace(/^TPALOG[.~]/, '');
}

function readStep(row: Record<string, unknown>): TransportImportLogRow {
  const cells = new Map(Object.entries(row).map(([key, value]) => [columnName(key), value]));
  const cell = (name: typeof COLUMNS[number]) => {
    const value = cells.get(name);
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  };
  const step = cell('TRSTEP');
  const trtime = cell('TRTIME');
  const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(trtime);
  const timestampUtc = parts
    ? parseUtcSecond(parts[1] + '-' + parts[2] + '-' + parts[3] + 'T' + parts[4] + ':' + parts[5] + ':' + parts[6] + 'Z')
    : null;
  return {
    request: cell('TRKORR').toUpperCase(),
    step: {
      sourceClient: cell('TRCLI'),
      targetSystem: cell('TARSYSTEM'),
      step,
      stepKind: EXPORT_STEPS.has(step) ? 'EXPORT' : 'UNCLASSIFIED',
      returnCode: cell('RETCODE'),
      trtime,
      timestampUtc
    }
  };
}

function compareText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareLogRows(left: TransportImportLogRow, right: TransportImportLogRow): number {
  return compareText(right.step.trtime, left.step.trtime)
    || compareText(left.request, right.request)
    || compareText(left.step.targetSystem, right.step.targetSystem)
    || compareText(left.step.sourceClient, right.step.sourceClient)
    || compareText(left.step.step, right.step.step)
    || compareText(left.step.returnCode, right.step.returnCode);
}

function unavailableReason(status: number | undefined): UnavailableReason | undefined {
  if (status === 401) return 'AUTHENTICATION_REQUIRED';
  if (status === 403) return 'AUTHORIZATION_DENIED';
  if (status === 404 || status === 405 || status === 501) return 'RESOURCE_UNAVAILABLE';
}

/** Bind the routed read connection. The caller may supply its known target identity. */
export function createTransportImportStatusClient(
  client: QueryClient,
  queryTarget?: TransportImportQueryTarget
): TransportImportStatusClient {
  return {
    async getTransportImportStatus(input) {
      const { transportRequests, since } = parseTransportImportStatusInput(input);
      const source = {
        table: 'TPALOG' as const,
        channel: 'ADT_DATA_PREVIEW' as const,
        queryTarget: { ...(client.client ? { client: client.client } : {}), ...queryTarget }
      };
      const notes = [
        'TPALOG is read on the selected SAP connection. TARSYSTEM is the target recorded on each step and TRCLI is the request source client.',
        'TRTIME and the inclusive since boundary use UTC.',
        'E, e and f are export steps. Other step codes are reported without inferring an import outcome.',
        'An empty result describes visible rows on this connection and within the requested time range.'
      ];
      const base = { source, ...(since ? { since } : {}), rowLimit: TRANSPORT_IMPORT_MAX_ROWS, notes };
      const unavailable = (reason: UnavailableReason, httpStatus?: number): GetTransportImportStatusResult => ({
        ...base,
        truncated: false,
        invalidRows: 0,
        unavailable: { reason, ...(httpStatus === undefined ? {} : { httpStatus }) },
        requests: transportRequests.map(transportRequest => ({ transportRequest, status: 'UNAVAILABLE', steps: [] }))
      });

      // Both operands are allowlisted before interpolation. Preserve NUMC and CHAR as returned by ADT.
      const timeFilter = since ? " AND trtime >= '" + since.replace(/\D/g, '') + "'" : '';
      const renderSql = (requestLiterals: readonly string[]) =>
        'SELECT ' + COLUMNS.join(', ').toLowerCase() + ' FROM tpalog WHERE trkorr IN (' + requestLiterals.join(', ') + ')'
        + timeFilter + ' ORDER BY trtime DESCENDING, trkorr, tarsystem, trcli, trstep, retcode';
      const requestLiterals = transportRequests.map(request => "'" + request + "'");
      const batches = buildSqlValueBatches(requestLiterals, renderSql, 'getTransportImportStatus');
      const rows: TransportImportLogRow[] = [];
      for (const batch of batches) {
        let result;
        try {
          // Any batch can contain all of the newest rows across the requested transports.
          result = await client.runQuery(renderSql(batch), TRANSPORT_IMPORT_MAX_ROWS + 1, false);
        } catch (error) {
          const status = adtHttpStatus(error) ?? (isAdtError(error) ? error.err : undefined);
          const reason = isSessionExpiredError(error) ? 'AUTHENTICATION_REQUIRED' : unavailableReason(status);
          if (reason) return unavailable(reason, status);
          throw error;
        }
        const returnedColumns = result?.columns?.map(column => columnName(column.name));
        if (!Array.isArray(result?.values) || (returnedColumns && !COLUMNS.every(name => returnedColumns.includes(name)))) {
          return unavailable('INVALID_RESPONSE');
        }
        rows.push(...result.values.map(row => readStep(row ?? {})));
      }

      // Apply one row budget in SQL sort order, before deduplication can hide truncation.
      const truncated = rows.length > TRANSPORT_IMPORT_MAX_ROWS;
      rows.sort(compareLogRows);
      const grouped = new Map(transportRequests.map(request => [request, { steps: new Map<string, TransportImportLogStep>(), incomplete: false }]));
      let invalidRows = 0;
      let unattributedRows = false;
      for (const { request, step } of rows.slice(0, TRANSPORT_IMPORT_MAX_ROWS)) {
        const group = grouped.get(request);
        if (!group) {
          invalidRows++;
          unattributedRows = true;
          continue;
        }
        if (since && step.timestampUtc && step.timestampUtc < since) continue;
        if (!step.timestampUtc || !step.targetSystem || step.step.length !== 1 || !/^\d{1,4}$/.test(step.returnCode)) {
          invalidRows++;
          group.incomplete = true;
        }
        group.steps.set(JSON.stringify(step), step);
      }
      if (truncated) notes.push('The shared log row limit was exceeded. Older rows or entire requests may be omitted.');
      if (invalidRows) notes.push('Some log rows could not be fully interpreted or attributed to a requested transport.');
      const requests = transportRequests.map(transportRequest => {
        const { steps: distinctSteps, incomplete } = grouped.get(transportRequest)!;
        const steps = [...distinctSteps.values()];
        let status: EvidenceStatus = 'PARTIAL_EVIDENCE';
        if (!truncated && !unattributedRows && !incomplete) {
          if (steps.length === 0) status = 'NO_VISIBLE_RECORDS';
          else if (steps.every(step => step.stepKind === 'EXPORT')) status = 'EXPORT_ONLY';
        }
        return { transportRequest, status, steps };
      });
      return { ...base, truncated, invalidRows, requests };
    }
  };
}
