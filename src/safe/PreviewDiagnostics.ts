import { isSessionExpiredError } from '../adt/index.js';
import { SafeAbapError, type SafeErrorCode } from './errors.js';

export type PreviewDiagnosticStage =
  | 'ZIP_READ' | 'ZIP_PARSE' | 'ENTRY_IDENTIFICATION' | 'PLAN_BUILD'
  | 'PACKAGE_SEARCH' | 'PACKAGE_METADATA' | 'CTS_PREFLIGHT' | 'CTS_DETAILS'
  | 'CTS_VALIDATION' | 'OBJECT_SEARCH' | 'SOURCE_BASELINE';

interface DiagnosticContext {
  operation: string;
  objectName?: string;
  sourcePart?: string;
  endpoint?: '/sap/bc/adt/cts/transportchecks' | '/sap/bc/adt/cts/transportrequests';
}

export function previewDiagnosticError(
  error: unknown,
  stage: PreviewDiagnosticStage,
  context: DiagnosticContext,
  code: SafeErrorCode = 'VALIDATION_FAILED'
): SafeAbapError {
  const diagnostic = backendDiagnostic(error);
  const isCts = stage.startsWith('CTS_');
  if (stage === 'CTS_VALIDATION' && error instanceof SafeAbapError) {
    if (/already released/i.test(error.message)) diagnostic.category = 'REQUEST_RELEASED';
    else if (/not available for this package/i.test(error.message)) diagnostic.category = 'REQUEST_UNAVAILABLE';
  }
  const guidance = diagnostic.category === 'SESSION_EXPIRED'
    ? 'Restore the SAP session and create a fresh preview.'
    : isCts
    ? 'Inspect the package and request in SE09/SE10. If a new workbench request is needed, create it manually there. '
      + 'An existing request still requires proof that it is modifiable and applicable to the target object. '
      + 'Ask the administrator to verify the ADT endpoint and authorizations before creating a fresh preview.'
    : 'Check the input and the indicated read-only operation, then create a fresh preview.';
  const objectName = context.objectName && /^[A-Z0-9_/$]{1,64}$/.test(context.objectName)
    ? context.objectName : undefined;
  const sourcePart = context.sourcePart && /^[a-z_]{1,32}$/.test(context.sourcePart)
    ? context.sourcePart : undefined;
  const failure = new SafeAbapError(code, stage,
    `${context.operation} failed${objectName ? ` for ${objectName}` : ''} (${diagnostic.category}). ${guidance}`,
    {
      diagnostic: {
        stage,
        operation: context.operation,
        ...diagnostic,
        ...(objectName ? { objectName } : {}),
        ...(sourcePart ? { sourcePart } : {}),
        ...(context.endpoint ? { endpoint: context.endpoint } : {}),
        ...(isCts ? { existingRequestValidation: 'REQUIRED', compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW' } : {})
      }
    });
  if (diagnostic.category === 'SESSION_EXPIRED') Object.defineProperty(failure, 'cause', { value: error });
  return failure;
}

export function backendDiagnostic(error: unknown): { category: string; httpStatus?: number; backendCode?: string } {
  const signals: string[] = typeof error === 'string' ? [error.slice(0, 16384)] : [];
  let httpStatus: number | undefined;
  let backendCode: string | undefined;
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, any>;
    const status = record.response?.status ?? record.status ?? record.err;
    if (httpStatus === undefined && Number.isInteger(status) && status >= 100 && status <= 599) httpStatus = status;
    for (const message of [record.message, record.localizedMessage, record.response?.data?.message, record.response?.body]) {
      if (typeof message === 'string') signals.push(message.slice(0, 16384));
    }
    if (['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(record.code)) {
      backendCode = record.code;
    }
    current = record.parent ?? record.cause;
  }
  const text = signals.join(' ');
  let category = 'UNCLASSIFIED_FAILURE';
  if (isSessionExpiredError(error) && (httpStatus === 400 || httpStatus === 403)) category = 'SESSION_EXPIRED';
  else if (httpStatus === 401 || httpStatus === 403 || /\b(?:not authorized|unauthorized|forbidden|no authorization|insufficient authorizations?|permission denied)\b/i.test(text)) {
    category = 'AUTHORIZATION_DENIED';
  }
  else if (httpStatus === 408 || httpStatus === 504 || ['ETIMEDOUT', 'ECONNABORTED'].includes(backendCode ?? '')
    || /\b(?:timed?\s*out|timeout)\b/i.test(text)) category = 'TIMEOUT';
  else if (/No URI-Mapping defined for URI/i.test(text)) category = 'URI_MAPPING_MISSING';
  else if (httpStatus !== undefined) category = 'HTTP_ERROR';
  else if (backendCode === 'ENOENT') category = 'FILE_NOT_FOUND';
  else if (backendCode === 'EACCES' || backendCode === 'EPERM') category = 'FILE_ACCESS_DENIED';
  else if (backendCode === 'EISDIR') category = 'FILE_IS_DIRECTORY';
  else if (backendCode === 'ECONNRESET') category = 'CONNECTION_INTERRUPTED';
  return { category, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(backendCode ? { backendCode } : {}) };
}
