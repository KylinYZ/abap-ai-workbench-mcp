import {
  TRANSPORT_IMPORT_MAX_REQUESTS,
  TransportImportStatusInputError,
  parseTransportImportStatusInput,
  type TransportImportStatusClient
} from '../adt/index.js';
import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { serializeJsonText } from '../lib/jsonResponse';
import type { ToolDefinition } from '../types/tools.js';

const TOOL_NAME = 'getTransportImportStatus';

export class TransportImportStatusHandlers {
  constructor(private readonly transportImportStatus: TransportImportStatusClient) {}

  supports(toolName: string): boolean {
    return toolName === TOOL_NAME;
  }

  getTools(): ToolDefinition[] {
    return [{
      name: TOOL_NAME,
      description: 'Read visible TPALOG steps, recorded targets and return codes for transport requests on the selected SAP connection. Export steps E, e and f are identified. Results report evidence and completeness without inferring successful import.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          transportRequests: {
            type: 'array',
            description: 'Transport request IDs, e.g. DEVK900123. Duplicate IDs are read once.',
            items: { type: 'string', minLength: 1, maxLength: 20 },
            minItems: 1,
            maxItems: TRANSPORT_IMPORT_MAX_REQUESTS
          },
          since: {
            type: 'string',
            description: 'Inclusive UTC lower boundary, in YYYY-MM-DDTHH:mm:ssZ format, e.g. 2026-12-01T00:00:00Z.'
          }
        },
        required: ['transportRequests']
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      _meta: { operationClass: 'read-only tenant', approvalRequired: false }
    }];
  }

  async handle(toolName: string, argumentsValue: Record<string, unknown> = {}) {
    if (!this.supports(toolName)) {
      throw new McpError(ErrorCode.MethodNotFound, 'Unknown transport import status tool: ' + toolName);
    }
    try {
      const input = parseTransportImportStatusInput(argumentsValue);
      const result = await this.transportImportStatus.getTransportImportStatus(input);
      const structuredContent = { status: result.unavailable ? 'unavailable' : 'success', result };
      return {
        ...(result.unavailable ? { isError: true as const } : {}),
        content: [{ type: 'text' as const, text: serializeJsonText(structuredContent) }],
        structuredContent
      };
    } catch (error) {
      if (error instanceof TransportImportStatusInputError) throw new McpError(ErrorCode.InvalidParams, error.message);
      throw new McpError(ErrorCode.InternalError, TOOL_NAME + ' failed to read TPALOG.');
    }
  }
}
