import type { CompatibilityObservation } from '../../config/SapCompatibilityObservation.js'
import { isAdtError, isHttpError } from '../../adt/AdtException.js'
import { backendDiagnostic } from '../PreviewDiagnostics.js'
import { SafeAbapError } from '../errors.js'

/** The 751 workaround requires an explicit ADT 404 and an available query channel. */
export function decidePackageIdentityFallback(
  error: unknown,
  basisRelease: number | undefined,
  hasQueryChannel: boolean
): { fallback: boolean; observation: CompatibilityObservation } {
  const status = isAdtError(error) ? error.err : isHttpError(error) ? error.status : undefined
  let reason: string
  if (backendDiagnostic(error).category === 'AUTHORIZATION_DENIED') reason = 'backend_authorization_denied'
  else if (status !== 404) reason = 'adt_failure_not_explicit_404'
  else if (basisRelease === undefined) reason = 'basis_release_unknown'
  else if (basisRelease !== 751) reason = 'basis_release_not_751'
  else if (!hasQueryChannel) reason = 'query_channel_unavailable'
  else reason = 'basis_751_adt_404_tadir_allowed'
  const fallback = reason === 'basis_751_adt_404_tadir_allowed'
  return {
    fallback,
    observation: {
      operationId: 'repository.package.identity', ruleVersion: 1,
      route: fallback ? 'tadir-package' : null,
      status: fallback ? 'unknown' : 'skipped', evidence: 'configured-rule', reason
    }
  }
}

/** Diagnostic values only select fixed reason codes, never observation payload text. */
export function packageIdentityReadObservation(
  route: 'adt-package' | 'tadir-package',
  outcome: { ok: true } | { ok: false; error: unknown }
): CompatibilityObservation {
  let status: CompatibilityObservation['status'] = 'ok'
  let reason = 'package_read_ok'
  if (!outcome.ok) {
    const error = outcome.error
    const diagnostic = error instanceof SafeAbapError
      ? error.details?.diagnostic as ReturnType<typeof backendDiagnostic>
      : backendDiagnostic(error)
    if (diagnostic?.httpStatus === 401) { status = 'unauthorized'; reason = 'package_read_unauthorized' }
    else if (diagnostic?.category === 'AUTHORIZATION_DENIED') { status = 'forbidden'; reason = 'package_read_forbidden' }
    else if (diagnostic?.httpStatus === 404) { status = 'absent'; reason = 'package_read_absent' }
    else if (diagnostic?.httpStatus === 406) { status = 'not-acceptable'; reason = 'package_read_not_acceptable' }
    else if (diagnostic?.category === 'TIMEOUT') { status = 'error'; reason = 'package_read_timeout' }
    else if (diagnostic?.category === 'PACKAGE_IDENTITY_UNPROVEN') { status = 'error'; reason = 'package_identity_unproven' }
    else { status = 'error'; reason = 'package_read_error' }
  }
  return { operationId: 'repository.package.identity', ruleVersion: 1, route, status, evidence: 'read-observed', reason }
}
