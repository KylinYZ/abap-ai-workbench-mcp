import type { ADTClient } from '../adt/index.js';
import type { ToolExecutionGate } from '../lib/ToolExecutionGate.js';
import type { AuditLogger } from '../safe/AuditLogger.js';
import type { SafetyPolicy } from '../safe/SafetyPolicy.js';
import { DescriptionChangeWorkflow } from '../safe/DescriptionChangeWorkflow.js';
import { MessageTextWorkflow } from '../safe/MessageTextWorkflow.js';
import { TextPoolWorkflow } from '../safe/TextPoolWorkflow.js';
import { DescriptionChangeHandlers } from './DescriptionChangeHandlers.js';
import { type ControlledConfirmation, withWriteGate } from './controlledWritePorts.js';
import { MessageTextHandlers } from './MessageTextHandlers.js';
import { TextPoolHandlers } from './TextPoolHandlers.js';

interface MetadataWriteOptions {
  client: Pick<ADTClient, 'httpClient' | 'lock' | 'unLock' | 'getTextElements' | 'setTextElements'>;
  policy: SafetyPolicy;
  audit: Pick<AuditLogger, 'append'>;
  maxEntries: number;
  gate: Pick<ToolExecutionGate, 'run'>;
  confirmation: ControlledConfirmation;
}

export function createMetadataWriteHandlers({ client, policy, audit, maxEntries, gate, confirmation }: MetadataWriteOptions) {
  const locks = {
    lock: async (url: string, mode: string) => ({ ...await client.lock(url, mode) }),
    unLock: (url: string, handle: string) => client.unLock(url, handle)
  };
  const metadata = { http: client.httpClient, locks, policy, audit };
  const description = new DescriptionChangeWorkflow(metadata, policy.planTtlMs, maxEntries);
  const messages = new MessageTextWorkflow(metadata, policy.planTtlMs, maxEntries);
  const programUrl = (program: string) => `/sap/bc/adt/programs/programs/${program.toLowerCase()}`;
  const textPool = new TextPoolWorkflow({
    policy, audit, locks,
    read: async (program, category) => {
      const result = await client.getTextElements(programUrl(program), category);
      return result.textElements.map(element => ({
        id: element.id, text: element.text,
        ...(element.maxLength && element.maxLength > 0 ? { maxLength: element.maxLength } : {})
      }));
    },
    write: (program, category, elements, handle, transport) =>
      client.setTextElements(programUrl(program), category, elements, handle, transport)
  }, policy.planTtlMs, maxEntries);
  return {
    description: new DescriptionChangeHandlers(description, confirmation),
    messages: new MessageTextHandlers(messages, confirmation),
    textPool: new TextPoolHandlers(withWriteGate(gate, textPool), {
      ...confirmation,
      planSummary: id => {
        const plan = textPool.status(id);
        return { program: plan.program, category: plan.category, newCount: plan.newElements.length,
          systemHost: plan.systemHost, client: plan.client };
      }
    })
  };
}
