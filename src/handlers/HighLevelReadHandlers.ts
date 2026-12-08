import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';
import { RuntimeDumpReader, type RuntimeDumpInput } from '../read/RuntimeDumpReader.js';
import { ClassicTableInspector } from '../read/ClassicTableInspector.js';
import { SystemInspector } from '../read/SystemInspector.js';
import { AbapMemberSourceReader, type AbapMemberSourceInput } from '../read/AbapMemberSourceReader.js';
import { RuntimeDumpDiagnosticError, runtimeDumpFailure } from '../read/RuntimeDumpDiagnostics.js';
import { jsonToolResult } from '../lib/jsonResponse.js';
import { encodeTable, tabularFormatProperty } from '../lib/tabularResponse.js';
import type { CompoundSourceReader, SourceDescriptor } from '../read/CompoundSourceReader.js';

type HighLevelReadToolDefinition = ToolDefinition & {
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: true;
  };
  _meta: {
    operationClass: 'read-only tenant';
    approvalRequired: false;
  };
};

const HIGH_LEVEL_READ_TOOL_NAMES = new Set([
  'readRuntimeDumps',
  'describeClassicTable',
  'inspectSapSystem',
  'getAbapMemberSource',
  'readObjects'
]);

export class HighLevelReadHandlers {
  constructor(
    private readonly runtimeDumps: RuntimeDumpReader,
    private readonly classicTables: ClassicTableInspector,
    private readonly systemInspector?: SystemInspector,
    private readonly memberSources?: AbapMemberSourceReader,
    private readonly compoundSources?: CompoundSourceReader
  ) {}

  supports(toolName: string): boolean {
    return HIGH_LEVEL_READ_TOOL_NAMES.has(toolName);
  }

  getTools(): HighLevelReadToolDefinition[] {
    return [
      readOnlyTool(
        'readRuntimeDumps',
        'Read bounded ST22 runtime dump summaries for one explicit SAP-local time window without accepting raw feed queries.',
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: { type: 'string', description: 'ISO-8601 start timestamp with an explicit target-system offset.', maxLength: 40 },
            to: { type: 'string', description: 'ISO-8601 end timestamp with the same explicit target-system offset.', maxLength: 40 },
            limit: { type: 'number', description: 'Maximum summaries to return; defaults to 20.', minimum: 1, maximum: 50 },
            user: { type: 'string', description: 'Optional exact SAP user filter.', maxLength: 40 },
            objectName: { type: 'string', description: 'Optional contained ABAP object-name filter.', maxLength: 128 },
            runtimeError: { type: 'string', description: 'Optional contained runtime-error filter.', maxLength: 128 },
            exception: { type: 'string', description: 'Optional contained exception-class filter.', maxLength: 128 }
          },
          required: ['from', 'to']
        }
      ),
      readOnlyTool(
        'describeClassicTable',
        'Read classic ABAP Dictionary table column metadata through a server-generated zero-row data-preview query.',
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            tableName: { type: 'string', description: 'One classic ABAP Dictionary table name.', minLength: 1, maxLength: 30 },
            format: tabularFormatProperty
          },
          required: ['tableName']
        }
      ),
      readOnlyTool(
        'inspectSapSystem',
        'Inspect configured target identity and independently probe bounded SAP ADT capabilities without inferring a product release.',
        {
          type: 'object',
          additionalProperties: false,
          properties: {}
        }
      ),
      readOnlyTool(
        'getAbapMemberSource',
        'Read ABAP class members, class includes, or a function module using SAP-provided source ranges. Supply memberName or memberNames.',
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            objectName: { type: 'string', description: 'Exact ABAP object name.', minLength: 1, maxLength: 128 },
            objectType: { type: 'string', description: 'Supported ABAP object type.', enum: ['CLASS', 'FUNCTION_MODULE'] },
            memberName: { type: 'string', description: 'Exact class member/include or function-module name.', minLength: 1, maxLength: 128 },
            memberNames: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, minItems: 1, maxItems: 20 },
            version: { type: 'string', description: 'Source version; defaults to active.', enum: ['active', 'inactive', 'workingArea'] }
          },
          required: ['objectName', 'objectType'],
          oneOf: [{ required: ['memberName'] }, { required: ['memberNames'] }]
        }
      ),
      readOnlyTool(
        'readObjects',
        'Read active source for up to 20 allow-listed ABAP objects with per-object paging and errors.',
        {
          type: 'object', additionalProperties: false, required: ['objects'],
          properties: {
            objects: {
              type: 'array', minItems: 1, maxItems: 20,
              items: {
                type: 'object', additionalProperties: false, required: ['objectType', 'objectName'],
                properties: {
                  objectType: { type: 'string', enum: ['PROGRAM', 'INCLUDE', 'CLASS', 'FUNCTION_MODULE'] },
                  objectName: { type: 'string', minLength: 1, maxLength: 128 },
                  classInclude: { type: 'string', maxLength: 32 },
                  startLine: { type: 'integer', minimum: 1, maximum: 10_000_000 },
                  maxLines: { type: 'integer', minimum: 1, maximum: 1_000 }
                }
              }
            }
          }
        }
      )
    ];
  }

  async handle(toolName: string, argumentsValue: Record<string, unknown> = {}): Promise<Record<string, any>> {
    try {
      if (toolName === 'readRuntimeDumps') {
        return success(await this.runtimeDumps.read(argumentsValue as unknown as RuntimeDumpInput));
      }
      if (toolName === 'describeClassicTable') {
        const result = await this.classicTables.describe(argumentsValue.tableName);
        return success({ ...result, columns: encodeTable(result.columns, argumentsValue.format) });
      }
      if (toolName === 'inspectSapSystem' && this.systemInspector) {
        return success(await this.systemInspector.inspect());
      }
      if (toolName === 'getAbapMemberSource' && this.memberSources) {
        const input = argumentsValue as unknown as AbapMemberSourceInput;
        return success(input.memberNames === undefined ? await this.memberSources.read(input)
          : { members: await this.memberSources.readMany(input, input.memberNames) });
      }
      if (toolName === 'readObjects' && this.compoundSources) {
        return success({ objects: await this.compoundSources.read(argumentsValue.objects as SourceDescriptor[]) });
      }
      throw new McpError(ErrorCode.MethodNotFound, `Unknown high-level read tool: ${toolName}`);
    } catch (error) {
      if (error instanceof RuntimeDumpDiagnosticError) return runtimeDumpFailure(error);
      if (error instanceof McpError) throw error;
      // Raw ADT responses may contain target details, headers, or values; expose none of them.
      throw new McpError(ErrorCode.InternalError, `${toolName} failed.`);
    }
  }
}

function readOnlyTool(
  name: string,
  description: string,
  inputSchema: ToolDefinition['inputSchema']
): HighLevelReadToolDefinition {
  return {
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { operationClass: 'read-only tenant', approvalRequired: false }
  };
}

function success(result: unknown): Record<string, any> {
  return jsonToolResult({ status: 'success', result });
}
