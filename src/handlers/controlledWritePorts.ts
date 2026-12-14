import type { ToolExecutionGate } from '../lib/ToolExecutionGate.js';
import type { ElicitRequestFormParams, ElicitResult } from '../lib/McpErrorCompat.js';

export interface ControlledConfirmation {
  supportsFormElicitation(): boolean;
  elicitInput(params: ElicitRequestFormParams, timeoutMs: number): Promise<ElicitResult>;
  autoApprove(): boolean;
}

export function withWriteGate<Input, Status>(gate: Pick<ToolExecutionGate, 'run'>, workflow: {
  preview(input: Input): Promise<Record<string, unknown>>;
  applyConfirmed(id: string): Promise<Record<string, unknown>>;
  status(id: string): Status;
}) {
  return {
    preview: (input: Input) => workflow.preview(input),
    applyConfirmed: (id: string) => gate.run(() => workflow.applyConfirmed(id)),
    status: (id: string) => workflow.status(id)
  };
}
