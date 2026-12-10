import { backendDiagnostic } from '../PreviewDiagnostics.js';
import { SafeAbapError } from '../errors.js';

export async function creationPreviewRead<Result>(
  stage: 'OBJECT_SEARCH' | 'PACKAGE_SEARCH' | 'PACKAGE_METADATA' | 'OBJECT_VALIDATION' | 'TARGET_ADT_DISCOVERY' | 'CTS_PREFLIGHT' | 'CTS_DETAILS',
  endpoint: string,
  read: () => Promise<Result>
): Promise<Result> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof SafeAbapError) throw error;
    const diagnostic = backendDiagnostic(error);
    throw new SafeAbapError('VALIDATION_FAILED', stage,
      `Repository creation preview failed during ${stage} (${diagnostic.category}). Check the indicated ADT endpoint and authorizations before creating a fresh preview.`,
      { diagnostic: { stage, endpoint, ...diagnostic } });
  }
}
