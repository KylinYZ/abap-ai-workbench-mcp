import { McpError, ErrorCode } from '../lib/McpErrorCompat.js';
import type { ToolDefinition } from '../types/tools.js';
import { AbapChangeWorkflow } from '../safe/AbapChangeWorkflow.js';
import { AbapChangeConfirmation, type AbapChangeConfirmationOptions } from '../safe/AbapChangeConfirmation.js';
import { AbapCreationConfirmation, type AbapCreationConfirmationOptions } from '../safe/AbapCreationConfirmation.js';
import { AbapObjectCreationWorkflow } from '../safe/AbapObjectCreationWorkflow.js';
import type { CreationObjectInput } from '../safe/creationTypes.js';
export { selectProfileTools } from '../config/ToolProfiles.js';

type SafeToolDefinition = ToolDefinition & {
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  _meta: {
    operationClass: 'local-only' | 'read-only tenant' | 'mutating tenant';
    approvalRequired: boolean;
  };
};

export const SAFE_TOOL_NAMES = new Set([
  'inspectAbapObject',
  'previewAbapChange',
  'applyAbapChange',
  'getAbapChangeStatus',
  'previewAbapObjectCreation',
  'applyAbapObjectCreation',
  'getAbapObjectCreationStatus'
]);

export class SafeAbapHandlers {
  private readonly confirmation: AbapChangeConfirmation;
  private readonly creationConfirmation?: AbapCreationConfirmation;
  private readonly autoApprove: () => boolean;

  constructor(
    private readonly workflow: AbapChangeWorkflow,
    confirmationOptions: AbapChangeConfirmationOptions = {
      allowTextConfirmation: false,
      supportsFormElicitation: () => false,
      elicitInput: async () => { throw new Error('Form elicitation is unavailable.'); }
    },
    private readonly creationWorkflow?: AbapObjectCreationWorkflow,
    creationConfirmationOptions: AbapCreationConfirmationOptions = {
      allowTextConfirmation: false,
      supportsFormElicitation: () => false,
      elicitInput: async () => { throw new Error('Form elicitation is unavailable.'); }
    }
  ) {
    this.autoApprove = () => confirmationOptions.autoApprove?.() === true;
    this.confirmation = new AbapChangeConfirmation(workflow, confirmationOptions);
    if (creationWorkflow) {
      this.creationConfirmation = new AbapCreationConfirmation(creationWorkflow, creationConfirmationOptions);
    }
  }

  supports(toolName: string): boolean {
    return SAFE_TOOL_NAMES.has(toolName);
  }

  getTools(): SafeToolDefinition[] {
    return SafeAbapHandlers.getTools(this.autoApprove());
  }

  static getTools(autoApprove: boolean): SafeToolDefinition[] {
    return [
      {
        name: 'inspectAbapObject',
        description: 'Read allow-listed ABAP source. Verify a stable sourceHash across pages.',
        inputSchema: {
          type: 'object',
          properties: {
            objectType: { type: 'string', description: 'PROGRAM, INCLUDE, CLASS, or FUNCTION_MODULE' },
            objectName: { type: 'string', description: 'Exact ABAP object name' },
            classInclude: {
              type: 'string',
              enum: ['definitions', 'implementations', 'macros', 'testclasses'],
              description: 'CLASS only. Hash covers this include.'
            },
            startLine: {
              type: 'number',
              description: 'Optional 1-based source line. Use with maxLines for large sources.',
              minimum: 1,
              maximum: 10_000_000,
            },
            maxLines: {
              type: 'number',
              description: 'Optional maximum source lines to return. Recommended page size: 300.',
              minimum: 1,
              maximum: 1_000,
            },
            summary: {
              type: 'boolean',
              description: 'Return current hash, lines and UTF-8 byte count. No paging.'
            },
            ifSourceHash: {
              type: 'string',
              description: 'Check SAP live. Omit source on SHA-256 match (64 hex digits).'
            }
          },
          required: ['objectType', 'objectName']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        _meta: { operationClass: 'read-only tenant', approvalRequired: false }
      },
      {
        name: 'previewAbapChange',
        description: 'Validate and preview one complete ABAP source change. Provide exactly one candidate through newSource, newSourcePath, or replacement. Large diffs return the first bounded page; use getAbapChangeStatus paging for more. Then call applyAbapChange directly; do not request a separate chat confirmation. Preview does not lock, write, or activate SAP objects. '
          + (autoApprove ? 'The server auto policy applies this plan directly when applyAbapChange is called.' : 'The apply tool obtains the single server-managed confirmation.'),
        inputSchema: {
          type: 'object',
          properties: {
            objectType: { type: 'string', description: 'PROGRAM, INCLUDE, CLASS, or FUNCTION_MODULE' },
            objectName: { type: 'string', description: 'Exact ABAP object name' },
            newSource: { type: 'string', description: 'Complete proposed source. Exactly one of newSource, newSourcePath, and replacement is allowed.' },
            newSourcePath: {
              type: 'string',
              description: 'Absolute path to the user-selected UTF-8 source file on the MCP host. Exactly one candidate field is allowed.'
            },
            replacement: {
              type: 'object',
              description: 'Unique exact fragment replacement against the sourceHash returned by inspectAbapObject. Exactly one candidate field is allowed.',
              properties: {
                baselineHash: { type: 'string', description: 'SHA-256 of the complete current SAP source returned by inspectAbapObject' },
                oldText: { type: 'string', description: 'Exact text that must occur exactly once in the selected source resource' },
                newText: { type: 'string', description: 'Exact replacement text' }
              },
              required: ['baselineHash', 'oldText', 'newText'],
              additionalProperties: false
            },
            transportRequest: { type: 'string', description: 'Existing unreleased ten-character transport request' },
            classInclude: {
              type: 'string',
              enum: ['definitions', 'implementations', 'macros', 'testclasses'],
              description: 'Optional CLASS-only include granularity: edit this class include instead of the main source'
            }
          },
          required: ['objectType', 'objectName', 'transportRequest'],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        _meta: { operationClass: 'read-only tenant', approvalRequired: false }
      },
      {
        name: 'applyAbapChange',
        description: autoApprove
          ? 'Apply one previously displayed change plan directly under the server auto policy. Mutates SAP and records auto-config approval. Call after showing the preview.'
          : 'Open the server-managed confirmation for one previously displayed change plan, then apply only if accepted. Call this directly after showing the preview; do not ask for a separate chat confirmation. Mutates SAP after confirmation.',
        inputSchema: {
          type: 'object',
          properties: {
            changePlanId: { type: 'string', description: 'Short-lived plan identifier returned by previewAbapChange' },
            textConfirmation: { type: 'string', description: 'Exact one-time text phrase, only when form elicitation is unavailable and fallback is enabled' }
          },
          required: ['changePlanId']
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true
        },
        _meta: { operationClass: 'mutating tenant', approvalRequired: !autoApprove }
      },
      {
        name: 'getAbapChangeStatus',
        description: 'Read local status, stage results, any ambiguous-write readback evidence, and an optional bounded page of the frozen diff.',
        inputSchema: {
          type: 'object',
          properties: {
            changePlanId: { type: 'string', description: 'Change plan identifier' },
            diffStartLine: { type: 'number', description: 'Optional 1-based frozen-diff line for paging; also pass diffStartColumn from the previous page.', minimum: 1, maximum: 1_000_000 },
            diffStartColumn: { type: 'number', description: 'Optional 1-based UTF-16 character column within the first returned line.', minimum: 1, maximum: 20_000_000 },
            diffMaxLines: { type: 'number', description: 'Optional page size up to 300; default is 300.', minimum: 1, maximum: 300 }
          },
          required: ['changePlanId'],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        _meta: { operationClass: 'local-only', approvalRequired: false }
      },
      {
        name: 'previewAbapObjectCreation',
        description: 'Legacy ABAP creation preview for program and function-group objects. For new integrations use previewRepositoryObjectCreation. Does not mutate SAP.',
        inputSchema: {
          type: 'object',
          properties: {
            objects: {
              type: 'array',
              description: 'One object, or one new function group followed by its first function module',
              minItems: 1,
              maxItems: 2,
              items: {
                type: 'object',
                properties: {
                  objectType: { type: 'string', description: 'PROGRAM, FUNCTION_GROUP, or FUNCTION_MODULE' },
                  objectName: { type: 'string', description: 'Exact ABAP object name' },
                  description: { type: 'string', description: 'Short object description' },
                  packageName: { type: 'string', description: 'Transportable package; forbidden for FUNCTION_MODULE' },
                  parentFunctionGroup: { type: 'string', description: 'Required only for FUNCTION_MODULE' },
                  source: { type: 'string', description: 'Complete source; required for PROGRAM and FUNCTION_MODULE, forbidden for FUNCTION_GROUP' }
                },
                required: ['objectType', 'objectName', 'description']
              }
            },
            transportRequest: { type: 'string', description: 'Existing unreleased ten-character transport request' }
          },
          required: ['objects', 'transportRequest']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        _meta: { operationClass: 'read-only tenant', approvalRequired: false }
      },
      {
        name: 'applyAbapObjectCreation',
        description: 'Apply one previously previewed object-creation plan. Mutates SAP and requires explicit user confirmation.',
        inputSchema: {
          type: 'object',
          properties: {
            creationPlanId: { type: 'string', description: 'Short-lived plan identifier returned by previewAbapObjectCreation' },
            textConfirmation: { type: 'string', description: 'Exact one-time text phrase, only when form elicitation is unavailable and fallback is enabled' }
          },
          required: ['creationPlanId']
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true
        },
        _meta: { operationClass: 'mutating tenant', approvalRequired: true }
      },
      {
        name: 'getAbapObjectCreationStatus',
        description: 'Read local status, created-object inventory, and compensation results for one creation plan without returning source code.',
        inputSchema: {
          type: 'object',
          properties: {
            creationPlanId: { type: 'string', description: 'Creation plan identifier' }
          },
          required: ['creationPlanId']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        _meta: { operationClass: 'local-only', approvalRequired: false }
      }
    ];
  }

  async handle(toolName: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    switch (toolName) {
      case 'inspectAbapObject':
        return this.workflow.inspect(
          String(args.objectType || ''),
          String(args.objectName || ''),
          {
            startLine: args.startLine as number | undefined,
            maxLines: args.maxLines as number | undefined,
            ...(args.classInclude !== undefined ? { classInclude: args.classInclude as string } : {}),
            ...(args.summary !== undefined ? { summary: args.summary as boolean } : {}),
            ...(args.ifSourceHash !== undefined ? { ifSourceHash: args.ifSourceHash as string } : {})
          }
        );
      case 'previewAbapChange':
        return this.previewChange({
          objectType: String(args.objectType || ''),
          objectName: String(args.objectName || ''),
          newSource: args.newSource as string | undefined,
          newSourcePath: args.newSourcePath as string | undefined,
          replacement: args.replacement === undefined ? undefined : args.replacement as {
            baselineHash: string;
            oldText: string;
            newText: string;
          },
          transportRequest: String(args.transportRequest || ''),
          classInclude: typeof args.classInclude === 'string' ? args.classInclude : undefined
        });
      case 'applyAbapChange':
        return {
          ...await this.confirmation.confirmAndApply(
          String(args.changePlanId || ''),
          typeof args.textConfirmation === 'string' ? args.textConfirmation : undefined
          ),
          codeChangeConfirmationMode: this.autoApprove() ? 'auto' : 'native'
        };
      case 'getAbapChangeStatus':
        return {
          status: 'success',
          plan: this.workflow.status(String(args.changePlanId || '')),
          ...(args.diffStartLine !== undefined || args.diffStartColumn !== undefined || args.diffMaxLines !== undefined
            ? { diffPage: await this.workflow.diffPage(String(args.changePlanId || ''), {
              diffStartLine: args.diffStartLine as number | undefined,
              diffStartColumn: args.diffStartColumn as number | undefined,
              diffMaxLines: args.diffMaxLines as number | undefined
            }) }
            : {})
        };
      case 'previewAbapObjectCreation':
        return this.requireCreationWorkflow().preview({
          objects: Array.isArray(args.objects) ? args.objects as CreationObjectInput[] : [],
          transportRequest: String(args.transportRequest || '')
        });
      case 'applyAbapObjectCreation':
        return this.requireCreationConfirmation().confirmAndApply(
          String(args.creationPlanId || ''),
          typeof args.textConfirmation === 'string' ? args.textConfirmation : undefined
        );
      case 'getAbapObjectCreationStatus':
        return {
          status: 'success',
          plan: this.requireCreationWorkflow().status(String(args.creationPlanId || ''))
        };
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown safe ABAP tool: ${toolName}`);
    }
  }

  private requireCreationWorkflow(): AbapObjectCreationWorkflow {
    if (!this.creationWorkflow) {
      throw new McpError(ErrorCode.InternalError, 'ABAP object creation workflow is unavailable.');
    }
    return this.creationWorkflow;
  }

  private async previewChange(input: {
    objectType: string;
    objectName: string;
    newSource?: string;
    newSourcePath?: string;
    replacement?: {
      baselineHash: string;
      oldText: string;
      newText: string;
    };
    transportRequest: string;
    classInclude?: string;
  }): Promise<Record<string, unknown>> {
    const preview = await this.workflow.preview(input);
    const result = {
      ...preview,
      confirmationRequired: !this.autoApprove(),
      codeChangeConfirmationMode: this.autoApprove() ? 'auto' : 'native'
    };
    return {
      content: [{ type: 'text', text: renderChangePreview(result) }],
      structuredContent: result
    };
  }

  private requireCreationConfirmation(): AbapCreationConfirmation {
    if (!this.creationConfirmation) {
      throw new McpError(ErrorCode.InternalError, 'ABAP object creation confirmation is unavailable.');
    }
    return this.creationConfirmation;
  }
}

function renderChangePreview(preview: Record<string, unknown>): string {
  const plan = preview.plan as Record<string, unknown> | undefined;
  const object = plan?.object as Record<string, unknown> | undefined;
  const summary = plan?.diffSummary as Record<string, unknown> | undefined;
  const page = preview.diffPage as Record<string, unknown> | undefined;
  const diff = String(page?.diff || '');
  const fence = markdownFence(diff);
  return [
    '## ABAP 代码变更预览',
    '',
    `- 对象：${String(object?.objectType || '')} ${String(object?.objectName || '')}`,
    `- 传输请求：${String(plan?.transportRequest || '')}`,
    `- 变更统计：+${Number(summary?.addedLines || 0)} / -${Number(summary?.removedLines || 0)}`,
    `- 变更计划：${String(plan?.changePlanId || '')}`,
    '',
    `${fence}diff`,
    diff,
    fence,
    '',
    ...(page?.hasMore ? [`差异已分段：本页 ${Number(page.returnedLines)} 行，从第 ${Number(page.startLine)} 行开始；续读用 getAbapChangeStatus 的 diffStartLine=${Number(page.nextStartLine)}${Number(page.nextStartColumn) > 1 ? `，diffStartColumn=${Number(page.nextStartColumn)}` : ''}。`, ''] : []),
    preview.codeChangeConfirmationMode === 'auto'
      ? '下一步直接调用 `applyAbapChange`，服务端自动审批策略会直接执行此计划并记录审批来源。'
      : '下一步直接调用 `applyAbapChange` 打开唯一的服务器确认选项；无需先在聊天中要求文字确认。'
  ].join('\n');
}

function markdownFence(content: string): string {
  // Keep remote source containing backticks from terminating the visible diff block.
  const longestRun = Math.max(0, ...[...content.matchAll(/`+/g)].map(match => match[0].length));
  return '`'.repeat(Math.max(3, longestRun + 1));
}
