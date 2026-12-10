import { RuntimeDumpFeedError } from '../adt/index.js';
import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { backendDiagnostic } from '../safe/PreviewDiagnostics.js';
import { serializeJsonText } from '../lib/jsonResponse.js';
import { sapRuntimeDiagnostic } from '../lib/SapRuntimeDiagnostics.js';

export class RuntimeDumpDiagnosticError extends McpError {
  constructor(error: unknown) {
    const stage = error instanceof RuntimeDumpFeedError ? error.stage : 'DUMP_FEED_READ';
    const diagnostic = {
      stage,
      endpoint: '/sap/bc/adt/runtime/dumps',
      ...backendDiagnostic(error),
      ...sapRuntimeDiagnostic(error)
    };
    super(ErrorCode.InternalError, 'Runtime dump feed read failed.', { diagnostic });
  }
}

export function runtimeDumpFailure(error: RuntimeDumpDiagnosticError): Record<string, any> {
  const structuredContent = {
    status: 'error',
    error: {
      code: 'RUNTIME_DUMP_READ_FAILED',
      message: 'The ADT runtime dump feed could not be read. Check the indicated endpoint and authorization, then retry the same bounded window. If the feed is unavailable on 7.51, inspect ST22 for the same user and time window; no automatic SNAP fallback is provided.',
      ...(error.data as { diagnostic: Record<string, unknown> })
    }
  };
  return { content: [{ type: 'text', text: serializeJsonText(structuredContent) }], structuredContent, isError: true };
}
