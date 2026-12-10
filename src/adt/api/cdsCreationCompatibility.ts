export interface CdsCreationCompatibility {
  readonly route: 'adt-cds-751' | 'adt-cds-default'
  readonly ruleVersion: 1
  readonly postContentType: 'application/vnd.sap.adt.ddlsource+xml' | 'application/*'
  readonly sourceRule: 'canonical-main' | 'structure-link'
  readonly activationParentUri: string
  readonly readbackVersion: 'active' | 'workingArea'
}

/** Select only the two creation protocols already exercised by this client. */
export function selectCdsCreationCompatibility(
  basisRelease: number | undefined,
  packageUrl: string
): CdsCreationCompatibility {
  if (basisRelease === 751) {
    return Object.freeze({
      route: 'adt-cds-751', ruleVersion: 1,
      postContentType: 'application/vnd.sap.adt.ddlsource+xml',
      sourceRule: 'canonical-main', activationParentUri: '', readbackVersion: 'active'
    })
  }
  return Object.freeze({
    route: 'adt-cds-default', ruleVersion: 1,
    postContentType: 'application/*',
    sourceRule: 'structure-link', activationParentUri: packageUrl, readbackVersion: 'workingArea'
  })
}

export function assertCdsCreationCompatibility(
  decision: CdsCreationCompatibility | undefined,
  packageUrl: string,
  currentBasisRelease?: number
): asserts decision is CdsCreationCompatibility {
  if (!decision || !['adt-cds-751', 'adt-cds-default'].includes(decision.route)) {
    throw new Error('CDS_COMPATIBILITY_PLAN_INVALID')
  }
  const expected = selectCdsCreationCompatibility(decision.route === 'adt-cds-751' ? 751 : undefined, packageUrl)
  const fields = ['route', 'ruleVersion', 'postContentType', 'sourceRule', 'activationParentUri', 'readbackVersion'] as const
  if (fields.some(field => decision[field] !== expected[field])) {
    throw new Error('CDS_COMPATIBILITY_PLAN_INVALID')
  }
  // Missing current evidence cannot overturn a confirmed protocol. Different
  // releases sharing the default protocol are not execution-strategy drift.
  if (currentBasisRelease !== undefined
    && selectCdsCreationCompatibility(currentBasisRelease, packageUrl).route !== decision.route) {
    throw new Error('CDS_COMPATIBILITY_DRIFT: The current SAP BASIS requires a different CDS creation protocol. Create a new preview.')
  }
}
