import type {
    TraceDBAccessResponse, TraceHitList, TraceRequestList, TraceResults,
    TraceStatementOptions, TraceStatementResponse
} from '../adt/index.js';
import type { ToolSchemaProperty } from '../types/tools.js';
import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';

const MAX_ROWS = 1000;
const MAX_DEPTH = 100;
const DEFAULT_COMPACT_ROWS = 20;

export const hitListSortBy = ['netTime', 'grossTime', 'hitCount'] as const;
export const dbSortBy = ['databaseTime', 'totalTime', 'totalCount'] as const;

interface TraceOutputOptions<SortBy extends string = never> {
    format: 'full' | 'compact';
    top?: number;
    sortBy?: SortBy;
    maxDepth?: number;
}

export function traceOutputProperties(sort?: readonly string[], callTree = false): Record<string, ToolSchemaProperty> {
    return {
        top: { type: 'integer', minimum: 1, maximum: MAX_ROWS, description: 'Maximum number of returned rows.' },
        format: { type: 'string', enum: ['full', 'compact'], description: 'Compact returns columns and rows, with top defaulting to 20.' },
        ...(sort && { sortBy: { type: 'string', enum: [...sort], description: 'Sort descending before applying top.' } }),
        ...(callTree && { maxDepth: { type: 'integer', minimum: 0, maximum: MAX_DEPTH, description: 'Maximum depth relative to the current branch. Zero returns its root level.' } })
    };
}

function invalid(message: string): never {
    throw new McpError(ErrorCode.InvalidParams, message);
}

function boundedInteger(value: unknown, key: string, min: number, max: number) {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        invalid(key + ' must be an integer from ' + min + ' to ' + max + '.');
    }
    return value;
}

export function traceOutputOptions<SortBy extends string = never>(
    args: Record<string, unknown>, sort?: readonly SortBy[], callTree = false
): TraceOutputOptions<SortBy> {
    const { format = 'full', sortBy } = args;
    if (format !== 'full' && format !== 'compact') invalid('format must be full or compact.');
    if (sortBy !== undefined && !sort?.includes(sortBy as SortBy)) {
        invalid(sort ? 'sortBy must be one of ' + sort.join(', ') + '.' : 'sortBy is unsupported for this tool.');
    }
    if (!callTree && args.maxDepth !== undefined) invalid('maxDepth is only supported for the call tree.');
    return {
        format, sortBy: sortBy as SortBy | undefined,
        top: boundedInteger(args.top, 'top', 1, MAX_ROWS) ?? (format === 'compact' ? DEFAULT_COMPACT_ROWS : undefined),
        maxDepth: boundedInteger(args.maxDepth, 'maxDepth', 0, MAX_DEPTH)
    };
}

export function statementOptions(value: unknown): TraceStatementOptions {
    if (value === undefined) return {};
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            invalid('options must be a JSON object.');
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('options must be a JSON object.');
    const options = value as Record<string, unknown>;
    const result: TraceStatementOptions = {};
    for (const key of Object.keys(options)) {
        switch (key) {
            case 'id':
            case 'autoDrillDownThreshold':
                result[key] = boundedInteger(options[key], 'options.' + key, 0, Number.MAX_SAFE_INTEGER);
                break;
            case 'withDetails':
            case 'withSystemEvents':
                if (typeof options[key] !== 'boolean') invalid('options.' + key + ' must be boolean.');
                result[key] = options[key];
                break;
            default:
                invalid('Unsupported ADT statement option.');
        }
    }
    return result;
}

function newestFirst<T extends { published: Date }>(rows: T[]) {
    const timestamp = ({ published }: T) => {
        const time = published.getTime();
        return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
    };
    return rows.toSorted((a, b) => timestamp(b) - timestamp(a));
}

function selectRows<T>(rows: T[], top: number | undefined) {
    return top === undefined ? rows : rows.slice(0, top);
}

function rowMetadata(availableRows: number, returnedRows: number) {
    return { availableRows, returnedRows, limited: returnedRows < availableRows };
}

export function presentRuns({ runs, ...feed }: TraceResults, options: TraceOutputOptions) {
    const rows = selectRows(newestFirst(runs), options.top);
    const metadata = rowMetadata(runs.length, rows.length);
    if (options.format === 'full') {
        return { ...feed, runs: rows, ...(options.top !== undefined && { rowMetadata: metadata }) };
    }
    return {
        ...metadata,
        columns: ['id', 'published', 'title', 'objectName', 'runtime', 'state', 'diagnosticCodes'],
        rows: rows.map(({ id, published, title, extendedData, diagnostics }) => [
            id, published, title, extendedData.objectName, extendedData.runtime,
            extendedData.state.value, diagnostics?.map(item => item.code) ?? []
        ]),
        diagnostics: Object.fromEntries(rows.flatMap(row => row.diagnostics ?? []).map(({ code, message }) => [code, message]))
    };
}

export function presentRequests({ requests, ...feed }: TraceRequestList, options: TraceOutputOptions) {
    const rows = selectRows(newestFirst(requests), options.top);
    const metadata = rowMetadata(requests.length, rows.length);
    if (options.format === 'full') {
        return { ...feed, requests: rows, ...(options.top !== undefined && { rowMetadata: metadata }) };
    }
    return {
        ...metadata,
        columns: ['id', 'published', 'title', 'processType', 'completed', 'maximal', 'isAggregated'],
        rows: rows.map(({ id, published, title, extendedData: data }) => [
            id, published, title, data.processType, data.executions.completed, data.executions.maximal, data.isAggregated
        ])
    };
}

export function presentHitList({ entries, parentLink }: TraceHitList, options: TraceOutputOptions<typeof hitListSortBy[number]>) {
    const sortBy = options.sortBy ?? (options.top !== undefined ? 'netTime' : undefined);
    const metric = (entry: TraceHitList['entries'][number]) => {
        if (sortBy === 'hitCount') return entry.hitCount;
        if (sortBy === 'grossTime') return entry.grossTime.time;
        return entry.proceduralNetTime.time;
    };
    const rows = selectRows(sortBy ? entries.toSorted((a, b) => metric(b) - metric(a)) : entries, options.top);
    const metadata = rowMetadata(entries.length, rows.length);
    if (options.format === 'full') {
        return { parentLink, entries: rows, ...(options.top !== undefined && { rowMetadata: metadata }) };
    }
    return {
        parentLink, sortBy, ...metadata,
        columns: ['index', 'description', 'calledProgram', 'netTime', 'grossTime', 'hitCount', 'dbAccessAnchor'],
        rows: rows.map(row => [row.index, row.description, row.calledProgram ?? null,
            row.proceduralNetTime.time, row.grossTime.time, row.hitCount, row.dbAccessAnchor ?? null])
    };
}

export function presentDbAccess({ dbaccesses, tables, parentLink }: TraceDBAccessResponse, options: TraceOutputOptions<typeof dbSortBy[number]>) {
    const sortBy = options.sortBy ?? (options.top !== undefined ? 'databaseTime' : undefined);
    const metric = (entry: TraceDBAccessResponse['dbaccesses'][number]) => {
        if (sortBy === 'totalCount') return entry.totalCount;
        if (sortBy === 'totalTime') return entry.accessTime.total;
        return entry.accessTime.database;
    };
    const rows = selectRows(sortBy ? dbaccesses.toSorted((a, b) => metric(b) - metric(a)) : dbaccesses, options.top);
    const metadata = rowMetadata(dbaccesses.length, rows.length);
    if (options.format === 'full') {
        const visibleTables = new Set(rows.map(row => row.tableName));
        return { parentLink, dbaccesses: rows,
            tables: options.top === undefined ? tables : tables.filter(table => visibleTables.has(table.name)),
            ...(options.top !== undefined && { rowMetadata: metadata }) };
    }
    return {
        parentLink, sortBy, ...metadata,
        columns: ['index', 'tableName', 'statement', 'type', 'databaseTime', 'totalTime', 'totalCount', 'bufferedCount'],
        rows: rows.map(row => [row.index, row.tableName, row.statement, row.type,
            row.accessTime.database, row.accessTime.total, row.totalCount, row.bufferedCount])
    };
}

export function presentStatements({ statements, ...result }: TraceStatementResponse, options: TraceOutputOptions) {
    const { maxDepth, top } = options;
    const branchRoot = statements.reduce((depth, row) => Math.min(depth, row.callLevel), Infinity);
    const visible = maxDepth === undefined ? statements : statements.filter(row => row.callLevel <= branchRoot + maxDepth);
    const rows = selectRows(visible, top);
    const metadata = rowMetadata(statements.length, rows.length);
    const viewHint = result.withDetails ? undefined : 'SAP returned a procedure-level view. Use options.withDetails to request detail, and options.id to expand a node.';
    if (options.format === 'full') {
        return { ...result, statements: rows, ...(top !== undefined || maxDepth !== undefined ? { rowMetadata: metadata } : {}), viewHint };
    }
    return {
        ...result, ...metadata, viewHint,
        columns: ['id', 'callerId', 'callLevel', 'description', 'calledProgram', 'netTime', 'grossTime', 'hitCount', 'directSubnodeCount'],
        rows: rows.map(row => [row.id, row.callerId, row.callLevel, row.description, row.calledProgram ?? null,
            row.proceduralNetTime.time, row.grossTime.time, row.hitCount, row.directSubnodeCount])
    };
}
