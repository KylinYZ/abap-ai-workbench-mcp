/** Inspect bounded evidence only; never return an ICF HTML body or request data. */
export function sapRuntimeDiagnostic(error: unknown): { category: 'SAP_RUNTIME_DUMP'; guidance: string } | undefined {
  let current = error;
  let status: number | undefined;
  let rabax = false;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (typeof current === 'string') {
      rabax ||= /\bRABAX_STATE\b/i.test(current.slice(0, 16384));
      break;
    }
    if (typeof current !== 'object') break;
    const record = current as Record<string, any>;
    const candidate = record.response?.status ?? record.status ?? record.err;
    if (status === undefined && Number.isInteger(candidate)) status = candidate;
    for (const value of [record.message, record.localizedMessage, record.response?.body, record.response?.data]) {
      if (typeof value === 'string') rabax ||= /\bRABAX_STATE\b/i.test(value.slice(0, 16384));
    }
    current = record.parent ?? record.cause;
  }
  if (!rabax || status !== 500) return undefined;
  return {
    category: 'SAP_RUNTIME_DUMP',
    guidance: 'SAP returned HTTP 500 with RABAX_STATE. Inspect ST22 for the same user and time window; readRuntimeDumps may be used if the ADT dump feed is available. On 7.51 the feed may be unavailable; no automatic SNAP fallback is provided. Do not replay the operation until its outcome is verified.'
  };
}
