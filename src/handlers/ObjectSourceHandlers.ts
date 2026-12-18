import { McpError, ErrorCode } from "../lib/McpErrorCompat.js";
import { BaseHandler } from './BaseHandler';
import { sapFailure } from '../lib/sapFailure.js';
import type { ToolDefinition } from '../types/tools';
import { session_types, type ADTClient } from "../adt/index.js";
import { sourceCache } from '../lib/sourceCache';
import { serializeJsonText } from '../lib/jsonResponse';

interface TextToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
}

export class ObjectSourceHandlers extends BaseHandler {
  getTools(): ToolDefinition[] {
    return [
      {
        name: 'getObjectSource',
        description: 'Retrieves source code for ABAP objects. For large objects, use startLine/maxLines to page through the source instead of retrieving it all at once.',
        inputSchema: {
          type: 'object',
          properties: {
            objectSourceUrl: { type: 'string' },
            options: { type: 'string' },
            startLine: {
              type: 'number',
              description: '1-based line number to start from (default 1). Use with maxLines to page through large sources.',
            },
            maxLines: {
              type: 'number',
              description: 'Maximum number of lines to return from startLine. Omit to return the rest of the source.',
            }
          },
          required: ['objectSourceUrl']
        }
      },
      {
        name: 'setObjectSource',
        description: 'Sets source code for ABAP objects',
        inputSchema: {
          type: 'object',
          properties: {
            objectSourceUrl: { type: 'string' },
            source: { type: 'string' },
            lockHandle: { type: 'string' },
            transport: { type: 'string' }
          },
          required: ['objectSourceUrl', 'source', 'lockHandle']
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'getObjectSource':
        return this.handleGetObjectSource(args);
      case 'setObjectSource':
        return this.handleSetObjectSource(args);
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown object source tool: ${toolName}`);
    }
  }

  async handleGetObjectSource(args: {
    objectSourceUrl: string;
    options?: Parameters<ADTClient['getObjectSource']>[1];
    startLine?: number;
    maxLines?: number;
  }): Promise<TextToolResult> {
    
    const startTime = performance.now();
    try {
      const hasPaging = args.startLine !== undefined || args.maxLines !== undefined;
      const cachedSource = hasPaging ? sourceCache.get(args.objectSourceUrl) : undefined;
      const sourceOrigin = cachedSource === undefined ? 'sap' : 'cache';
      const cacheGeneration = sourceCache.generation;
      const fullSource = cachedSource === undefined
        ? await this.readDomain.getObjectSource(args.objectSourceUrl, args.options)
        : cachedSource;
      // Remember the source so a later syntaxCheckCode on the same URL can reuse
      // it without the caller re-sending it (issue #2).
      if (sourceOrigin === 'sap') sourceCache.set(args.objectSourceUrl, fullSource, cacheGeneration);
      this.trackRequest(startTime, true);

      const lines = fullSource.split('\n');
      const totalLines = lines.length;

      // Optional pagination for large sources (issue #4). When neither
      // parameter is provided, behaviour is unchanged: the whole source is returned.
      const startLine = Math.max(1, Number(args.startLine) || 1);
      const startIndex = startLine - 1;
      const endIndex = args.maxLines !== undefined
        ? startIndex + Math.max(0, Number(args.maxLines))
        : totalLines;
      const source = hasPaging ? lines.slice(startIndex, endIndex).join('\n') : fullSource;
      const returnedLines = hasPaging ? Math.min(endIndex, totalLines) - startIndex : totalLines;

      return {
        content: [
          {
            type: 'text',
            text: serializeJsonText({
              status: 'success',
              source,
              totalLines,
              startLine: hasPaging ? startLine : 1,
              returnedLines: Math.max(0, returnedLines),
              hasMore: hasPaging ? endIndex < totalLines : false,
              sourceOrigin
            })
          }
        ]
      };
    } catch (error: any) {
      this.trackRequest(startTime, false);
      if (sapFailure(error)) throw error;
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get object source: ${error.message || 'Unknown error'}`
      );
    }
  }

  async handleSetObjectSource(args: {
    objectSourceUrl: string;
    source: string;
    lockHandle: string;
    transport?: string;
  }): Promise<TextToolResult> {
    const startTime = performance.now();
    sourceCache.delete(args.objectSourceUrl);
    try {
      // dropSession/logout reset the client to stateless; writing source requires a stateful session
      this.adtclient.stateful = session_types.stateful;
      await this.adtclient.setObjectSource(
        args.objectSourceUrl,
        args.source,
        args.lockHandle,
        args.transport
      );
      // Cache the just-written source so a follow-up syntaxCheckCode can reuse it
      // without the caller re-sending it (issue #2).
      sourceCache.delete(args.objectSourceUrl);
      sourceCache.set(args.objectSourceUrl, args.source);
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text',
            text: serializeJsonText({
              status: 'success',
              updated: true
            })
          }
        ]
      };
    } catch (error: any) {
      sourceCache.delete(args.objectSourceUrl);
      this.trackRequest(startTime, false);
      if (sapFailure(error)) throw error;
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to set object source: ${error.message || 'Unknown error'}`
      );
    }
  }
}
