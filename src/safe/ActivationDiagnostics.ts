import type { ActivationResult } from '../adt/api/activate.js';
import type { ObjectActivationResultSummary } from './objectActivationTypes.js';
import { sanitizeMessage } from './errors.js';

export function summarizeActivation(result: ActivationResult): ObjectActivationResultSummary {
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  const ordered = [...messages].sort((left, right) =>
    Number(/^[EAX]$/i.test(String(right?.type).trim())) - Number(/^[EAX]$/i.test(String(left?.type).trim())));
  return {
    kind: 'OBJECT_ACTIVATION',
    success: Boolean(result?.success),
    messageCount: messages.length,
    messages: ordered.slice(0, 20).map(message => ({
      objDescr: activationDiagnosticText(message?.objDescr, 128),
      type: String(message?.type || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 16),
      line: Number.isSafeInteger(Number(message?.line)) && Number(message.line) >= 0 ? Number(message.line) : 0,
      shortText: activationDiagnosticText(message?.shortText, 500)
    })),
    remainingInactiveCount: Array.isArray(result?.inactive) ? result.inactive.length : 0,
    truncated: messages.length > 20
  };
}

function activationDiagnosticText(value: unknown, limit: number): string {
  return sanitizeMessage(String(value ?? '').slice(0, 16384)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=][^\r\n]*/gi, '[REDACTED]')
    .replace(/\b(?:Basic|Bearer)\s+[^\s,;]+/gi, '[REDACTED]')
    .replace(/\b(?:password|passwd|pwd|token|secret|api[-_]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[REDACTED]')
    .replace(/(?:https?:\/\/|\/sap\/bc\/adt\/)[^\s<>"']*/gi, '[LINK REDACTED]'))
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
