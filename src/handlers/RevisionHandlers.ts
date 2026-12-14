import { McpError, ErrorCode } from "../lib/McpErrorCompat.js";
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import type { ADTClient } from '../adt/index.js';
import { serializeJsonText } from '../lib/jsonResponse';

type RevisionClient = Pick<ADTClient, 'revisions'>;

export class RevisionHandlers extends BaseHandler<RevisionClient> {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'revisions',
                description: 'Retrieves revisions for an object.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        objectUrl: {
                            type: 'string',
                            description: 'The URL of the object.'
                        },
                        clsInclude: {
                            type: 'string',
                            description: 'The class include.',
                        }
                    },
                    required: ['objectUrl']
                }
            }
        ];
    }

    async handle(toolName: string, args: any): Promise<any> {
        switch (toolName) {
            case 'revisions':
                return this.handleRevisions(args);
            default:
                throw new McpError(ErrorCode.MethodNotFound, `Unknown revision tool: ${toolName}`);
        }
    }

    async handleRevisions(args: any): Promise<any> {
        const startTime = performance.now();
        try {
            const revisions = await this.adtclient.revisions(args.objectUrl, args.clsInclude);
            this.trackRequest(startTime, true);
            return {
                content: [
                    {
                        type: 'text',
                        text: serializeJsonText({
                            status: 'success',
                            revisions
                        })
                    }
                ]
            };
        } catch (error: any) {
            this.trackRequest(startTime, false);
            throw new McpError(
                ErrorCode.InternalError,
                `Failed to get revisions: ${error.message || 'Unknown error'}`
            );
        }
    }
}
