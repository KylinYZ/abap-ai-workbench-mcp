import { McpError, ErrorCode } from "../lib/McpErrorCompat.js";
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { isSessionExpiredError, type TraceStatementOptions } from '../adt/index.js';
import { serializeJsonText } from '../lib/jsonResponse';
import {
    dbSortBy, hitListSortBy, traceOutputProperties, traceOutputOptions, statementOptions,
    presentRuns, presentRequests, presentHitList, presentDbAccess, presentStatements
} from './traceOutput.js';

export class TraceHandlers extends BaseHandler {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'tracesList',
                description: 'Retrieves traces newest first by publication time. Reports size/time limits and aggregation when recorded by SAP.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        ...traceOutputProperties(),
                        user: {
                            type: 'string',
                            description: 'The user.',
                        }
                    }
                }
            },
            {
                name: 'tracesListRequests',
                description: 'Retrieves trace requests newest first by publication time.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        ...traceOutputProperties(),
                        user: {
                            type: 'string',
                            description: 'The user.',
                        }
                    }
                }
            },
            {
                name: 'tracesHitList',
                description: 'Retrieves a trace hit list and optionally ranks hotspots by procedural net time, gross time, or hit count.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        ...traceOutputProperties(hitListSortBy),
                        id: {
                            type: 'string',
                            description: 'The ID of the trace.'
                        },
                        withSystemEvents: {
                            type: 'boolean',
                            description: 'Whether to include system events.',
                        }
                    },
                    required: ['id']
                }
            },
            {
                name: 'tracesDbAccess',
                description: 'Retrieves trace database accesses and optionally ranks measured SQL operations by database time, total time, or execution count.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        ...traceOutputProperties(dbSortBy),
                        id: {
                            type: 'string',
                            description: 'The ID of the trace.'
                        },
                        withSystemEvents: {
                            type: 'boolean',
                            description: 'Whether to include system events.',
                        }
                    },
                    required: ['id']
                }
            },
            {
                name: 'tracesStatements',
                description: 'Retrieves a trace call tree in SAP order. Limit rows and depth in the current branch; use options.id to expand a node.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        ...traceOutputProperties(undefined, true),
                        id: {
                            type: 'string',
                            description: 'The ID of the trace.'
                        },
                        options: {
                            type: 'string',
                            description: 'JSON-encoded ADT options: id (node ID), autoDrillDownThreshold, withDetails, withSystemEvents.',
                        }
                    },
                    required: ['id']
                }
            },
            {
                name: 'tracesSetParameters',
                description: 'Sets trace parameters.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        parameters: {
                            type: 'string',
                            description: 'The trace parameters.'
                        }
                    },
                    required: ['parameters']
                }
            },
            {
                name: 'tracesCreateConfiguration',
                description: 'Creates a trace configuration.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        config: {
                            type: 'string',
                            description: 'The trace configuration.'
                        }
                    },
                    required: ['config']
                }
            },
            {
                name: 'tracesDeleteConfiguration',
                description: 'Deletes a trace configuration.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        id: {
                            type: 'string',
                            description: 'The ID of the trace configuration.'
                        }
                    },
                    required: ['id']
                }
            },
            {
                name: 'tracesDelete',
                description: 'Deletes a trace.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        id: {
                            type: 'string',
                            description: 'The ID of the trace.'
                        }
                    },
                    required: ['id']
                }
            }
        ];
    }

    async handle(toolName: string, args: any): Promise<any> {
        switch (toolName) {
            case 'tracesList':
                return this.handleTracesList(args);
            case 'tracesListRequests':
                return this.handleTracesListRequests(args);
            case 'tracesHitList':
                return this.handleTracesHitList(args);
            case 'tracesDbAccess':
                return this.handleTracesDbAccess(args);
            case 'tracesStatements':
                return this.handleTracesStatements(args);
            case 'tracesSetParameters':
                return this.handleTracesSetParameters(args);
            case 'tracesCreateConfiguration':
                return this.handleTracesCreateConfiguration(args);
            case 'tracesDeleteConfiguration':
                return this.handleTracesDeleteConfiguration(args);
            case 'tracesDelete':
                return this.handleTracesDelete(args);
            default:
                throw new McpError(ErrorCode.MethodNotFound, `Unknown trace tool: ${toolName}`);
        }
    }

    async handleTracesList(args: any): Promise<any> {
        return this.handleTraceRead('traces', async () => {
            const options = traceOutputOptions(args);
            return presentRuns(await this.readDomain.tracesList(args.user), options);
        });
    }

    async handleTracesListRequests(args: any): Promise<any> {
        return this.handleTraceRead('requests', async () => {
            const options = traceOutputOptions(args);
            return presentRequests(await this.readDomain.tracesListRequests(args.user), options);
        });
    }

    async handleTracesHitList(args: any): Promise<any> {
        return this.handleTraceRead('hitList', async () => {
            const options = traceOutputOptions(args, hitListSortBy);
            return presentHitList(await this.readDomain.tracesHitList(args.id, args.withSystemEvents), options);
        });
    }

    async handleTracesDbAccess(args: any): Promise<any> {
        return this.handleTraceRead('dbAccess', async () => {
            const options = traceOutputOptions(args, dbSortBy);
            return presentDbAccess(await this.readDomain.tracesDbAccess(args.id, args.withSystemEvents), options);
        });
    }

    async handleTracesStatements(args: any): Promise<any> {
        return this.handleTraceRead('statements', async () => {
            const output = traceOutputOptions(args, undefined, true);
            const options: TraceStatementOptions = statementOptions(args.options);
            return presentStatements(await this.readDomain.tracesStatements(args.id, options), output);
        });
    }

    private async handleTraceRead(field: string, read: () => Promise<unknown>) {
        const startTime = performance.now();
        try {
            const result = await read();
            this.trackRequest(startTime, true);
            return { content: [{ type: 'text', text: serializeJsonText({ status: 'success', [field]: result }) }] };
        } catch (error) {
            this.trackRequest(startTime, false);
            if (error instanceof McpError || isSessionExpiredError(error)) throw error;
            throw new McpError(
                ErrorCode.InternalError,
                'Failed to read trace ' + field + ': ' + (error instanceof Error ? error.message : 'Unknown error')
            );
        }
    }

    async handleTracesSetParameters(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const result = await this.adtclient.tracesSetParameters(args.parameters);
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new McpError(
                ErrorCode.InternalError,
                `Failed to set trace parameters: ${error.message || 'Unknown error'}`
            );
        }
    }

    async handleTracesCreateConfiguration(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const result = await this.adtclient.tracesCreateConfiguration(args.config);
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new McpError(
                ErrorCode.InternalError,
                `Failed to create trace configuration: ${error.message || 'Unknown error'}`
            );
        }
    }

    async handleTracesDeleteConfiguration(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const result = await this.adtclient.tracesDeleteConfiguration(args.id);
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new McpError(
                ErrorCode.InternalError,
                `Failed to delete trace configuration: ${error.message || 'Unknown error'}`
            );
        }
    }

    async handleTracesDelete(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const result = await this.adtclient.tracesDelete(args.id);
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new McpError(
                ErrorCode.InternalError,
                `Failed to delete trace: ${error.message || 'Unknown error'}`
            );
        }
    }
}
