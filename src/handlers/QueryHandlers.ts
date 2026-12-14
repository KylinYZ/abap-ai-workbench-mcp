import type { ADTClient } from '../adt/index.js';
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { serializeJsonText } from '../lib/jsonResponse';
import { assertReadOnlyQuery, tableProjection } from '../lib/requestLimits.js';
import { encodeTable, tabularFormatProperty } from '../lib/tabularResponse.js';

type QueryClient = Pick<ADTClient, 'tableContents' | 'runQuery'>;

export class QueryHandlers extends BaseHandler<QueryClient> {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'tableContents',
                description: 'Retrieves the contents of an ABAP table.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        columns: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200 },
                        format: tabularFormatProperty,
                        ddicEntityName: {
                            type: 'string',
                            description: 'The name of the DDIC entity (table or view).'
                        },
                        rowNumber: {
                            type: 'number',
                            description: 'The maximum number of rows to retrieve.',
                        },
                        decode: {
                            type: 'boolean',
                            description: 'Whether to decode the data.',
                        },
                        sqlQuery: {
                            type: 'string',
                            description: 'An optional SQL query to filter the data.',
                        }
                    },
                    required: ['ddicEntityName']
                }
            },
            {
                name: 'runQuery',
                description: 'Runs a SQL query on the target system.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        format: tabularFormatProperty,
                        sqlQuery: {
                            type: 'string',
                            description: 'The SQL query to execute.'
                        },
                        rowNumber: {
                            type: 'number',
                            description: 'The maximum number of rows to retrieve.',
                        },
                        decode: {
                            type: 'boolean',
                            description: 'Whether to decode the data.',
                        }
                    },
                    required: ['sqlQuery']
                }
            }
        ];
    }

    async handle(toolName: string, arguments_: any): Promise<any> {
        switch (toolName) {
            case 'tableContents':
                return this.handleTableContents(arguments_);
            case 'runQuery':
                return this.handleRunQuery(arguments_);
            default:
                throw new Error(`Tool ${toolName} not implemented in QueryHandlers`);
        }
    }

    async handleTableContents(args: any): Promise<any> {
        const startTime = performance.now();
        const projection = args.columns === undefined ? undefined : tableProjection(args);
        const sqlQuery = projection ? `SELECT ${projection.columns.join(', ')} FROM ${projection.table}` : args.sqlQuery;
        assertReadOnlyQuery('tableContents', sqlQuery);
        try {
            const result = await this.adtclient.tableContents(
                projection?.table ?? args.ddicEntityName,
                args.rowNumber,
                args.decode,
                sqlQuery
            );
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result: formatQueryResult(result, args.format)
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new Error(`Failed to retrieve table contents: ${error.message || 'Unknown error'}`);
        }
    }

    async handleRunQuery(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const result = await this.adtclient.runQuery(
                args.sqlQuery,
                args.rowNumber,
                args.decode
            );
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            result: formatQueryResult(result, args.format)
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new Error(`Failed to run query: ${error.message || 'Unknown error'}`);
        }
    }
}

function formatQueryResult<T extends { values: object[] }>(result: T, format: unknown) {
    return result && { ...result, values: encodeTable(result.values, format) };
}
