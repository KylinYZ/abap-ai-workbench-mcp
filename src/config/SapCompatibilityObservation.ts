/** Sanitized compatibility evidence from a single SAP operation. */
export interface CompatibilityObservation {
  operationId: 'repository.package.identity' | 'repository.cds.create' | 'repository.data-element.create'
    | 'repository.database-table.create' | 'repository.ddic-structure.create'
  ruleVersion: 1
  route: 'adt-package' | 'tadir-package' | 'adt-cds-751' | 'adt-cds-default'
    | 'adt-data-element-751' | 'adt-data-element-default' | 'adt-table-shell' | 'adt-structure-shell' | null
  status:
    | 'ok'
    | 'absent'
    | 'not-acceptable'
    | 'forbidden'
    | 'unauthorized'
    | 'error'
    | 'skipped'
    | 'unknown'
  evidence: 'configured-rule' | 'read-observed' | 'discovery-declared'
  reason: string
}
