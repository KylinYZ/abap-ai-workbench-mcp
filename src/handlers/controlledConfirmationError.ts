import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { ConfirmationRequiredError } from '../lib/MrtrElicitation.js';
import { SafeAbapError } from '../safe/errors.js';

export function rethrowControlledConfirmationError(toolName: string, error: unknown): never {
  if (error instanceof ConfirmationRequiredError || error instanceof McpError || error instanceof SafeAbapError) {
    throw error;
  }
  throw new McpError(ErrorCode.InternalError, `${toolName} failed.`);
}
