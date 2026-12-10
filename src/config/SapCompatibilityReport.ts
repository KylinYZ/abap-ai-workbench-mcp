import type { CompatibilityObservation } from './SapCompatibilityObservation.js';

const OPERATIONS = [
  'repository.cds.create', 'repository.package.identity', 'repository.data-element.create',
  'repository.database-table.create', 'repository.ddic-structure.create'
] as const;
const EVIDENCE = ['configured-rule', 'discovery-declared', 'read-observed'] as const;
const STATUSES = [
  'ok', 'absent', 'not-acceptable', 'forbidden', 'unauthorized', 'error', 'skipped', 'unknown'
] as const;
const ROUTES = {
  'repository.cds.create': ['adt-cds-751', 'adt-cds-default'],
  'repository.package.identity': ['adt-package', 'tadir-package'],
  'repository.data-element.create': ['adt-data-element-751', 'adt-data-element-default'],
  'repository.database-table.create': ['adt-table-shell'],
  'repository.ddic-structure.create': ['adt-structure-shell']
} as const;
const RELEASE_SOURCES = [
  'configured-env', 'rfc-probe', 'disk-cache', 'unresolved', 'manual', 'cvers+system-info', 'unknown'
];

const SHELL_DISCOVERY_REASONS = [
  'shell_discovery_unauthorized', 'shell_discovery_forbidden', 'shell_discovery_not_acceptable',
  'shell_discovery_timeout', 'shell_discovery_error', 'shell_collection_not_advertised',
  'shell_content_type_not_advertised', 'shell_content_type_not_confirmed', 'shell_content_type_advertised',
  'shell_template_type_advertised'
] as const;

// Keep these category codes aligned with the producers. Raw diagnostics never enter the store.
const REASONS: Readonly<Record<string, readonly string[]>> = {
  'repository.database-table.create/discovery-declared': SHELL_DISCOVERY_REASONS,
  'repository.ddic-structure.create/discovery-declared': SHELL_DISCOVERY_REASONS,
  'repository.package.identity/configured-rule': [
    'backend_authorization_denied', 'adt_failure_not_explicit_404', 'basis_release_unknown',
    'basis_release_not_751', 'query_channel_unavailable', 'basis_751_adt_404_tadir_allowed'
  ],
  'repository.package.identity/read-observed': [
    'package_read_ok', 'package_read_unauthorized', 'package_read_forbidden', 'package_read_absent',
    'package_read_not_acceptable', 'package_read_timeout', 'package_identity_unproven', 'package_read_error'
  ],
  'repository.cds.create/configured-rule': [
    'cds_basis_unknown_default', 'cds_configured_rule_selected',
    'cds_compatibility_drift', 'cds_compatibility_plan_invalid'
  ],
  'repository.cds.create/read-observed': ['cds_readback_verified'],
  'repository.data-element.create/configured-rule': [
    'data_element_basis_unknown_default', 'data_element_configured_rule_selected',
    'data_element_compatibility_drift', 'data_element_compatibility_plan_invalid'
  ],
  'repository.data-element.create/read-observed': ['data_element_readback_verified'],
  'repository.cds.create/discovery-declared': [
    'cds_discovery_unauthorized', 'cds_discovery_forbidden', 'cds_discovery_not_acceptable',
    'cds_discovery_error', 'cds_collection_not_advertised', 'cds_content_type_not_advertised',
    'cds_content_type_advertised', 'cds_content_type_not_confirmed'
  ]
};

type OperationId = typeof OPERATIONS[number];
type Evidence = typeof EVIDENCE[number];
type Status = typeof STATUSES[number];

// A new ADT package read starts a fresh attempt. Both read routes then coexist in that attempt.
const SLOTS: ReadonlyArray<{
  operationId: OperationId;
  evidence: Evidence;
  route: CompatibilityObservation['route'];
}> = [
  { operationId: 'repository.cds.create', evidence: 'configured-rule', route: null },
  { operationId: 'repository.cds.create', evidence: 'discovery-declared', route: null },
  { operationId: 'repository.cds.create', evidence: 'read-observed', route: null },
  { operationId: 'repository.package.identity', evidence: 'configured-rule', route: null },
  { operationId: 'repository.package.identity', evidence: 'read-observed', route: 'adt-package' },
  { operationId: 'repository.package.identity', evidence: 'read-observed', route: 'tadir-package' },
  { operationId: 'repository.data-element.create', evidence: 'configured-rule', route: null },
  { operationId: 'repository.data-element.create', evidence: 'read-observed', route: null },
  { operationId: 'repository.database-table.create', evidence: 'discovery-declared', route: null },
  { operationId: 'repository.ddic-structure.create', evidence: 'discovery-declared', route: null }
];

export interface SapCompatibilityReportTarget {
  /** Caller supplies the SHA-256 system fingerprint, with no connection details. */
  fingerprint: string;
  basisRelease?: number;
  basisReleaseSource?: string;
  buildVersion?: string;
}

export interface SapCompatibilityReport {
  schemaVersion: 1;
  generatedAt: string;
  target: SapCompatibilityReportTarget;
  operations: Array<{
    operationId: OperationId;
    observations: CompatibilityObservation[];
  }>;
  /** Compatibility observations cannot confer controlled-write maturity. */
  writeWorkflowLiveVerified: false;
}

export interface SapCompatibilitySummary {
  operationCount: number;
  /** Time of the latest accepted record(), null before observation or after clear(). */
  lastObservedAt: string | null;
  byEvidence: Array<{
    evidence: Evidence;
    recordedCount: number;
    statuses: Record<Status, number>;
  }>;
  writeWorkflowLiveVerified: false;
}

const OBSERVATION_FIELDS = ['ruleVersion', 'route', 'status', 'reason'] as const;
const TARGET_FIELDS = ['fingerprint', 'basisRelease', 'basisReleaseSource', 'buildVersion'] as const;

export interface SapCompatibilityReportDiff {
  schemaVersion: 1;
  changed: boolean;
  targetChanges: Array<{
    field: typeof TARGET_FIELDS[number];
    before: string | number | null;
    after: string | number | null;
  }>;
  changes: Array<{
    operationId: OperationId;
    evidence: Evidence;
    /** Identifies the per-route package read slot, null for operation + evidence slots. */
    route: CompatibilityObservation['route'];
    changedFields: Array<typeof OBSERVATION_FIELDS[number]>;
    before: CompatibilityObservation;
    after: CompatibilityObservation;
  }>;
}

function slotKey(observation: Pick<CompatibilityObservation, 'operationId' | 'evidence' | 'route'>): string {
  const key = `${observation.operationId}/${observation.evidence}`;
  return observation.operationId === 'repository.package.identity' && observation.evidence === 'read-observed'
    ? `${key}/${observation.route}` : key;
}

function projectObservation(observation: CompatibilityObservation): CompatibilityObservation {
  if (!observation || !OPERATIONS.includes(observation.operationId)
    || observation.ruleVersion !== 1 || !EVIDENCE.includes(observation.evidence)
    || !STATUSES.includes(observation.status)) {
    throw new Error('INVALID_COMPATIBILITY_OBSERVATION');
  }
  const routes: readonly string[] = ROUTES[observation.operationId];
  if ((observation.route !== null && !routes.includes(observation.route))
    || !SLOTS.some(slot => slotKey(slot) === slotKey(observation))) {
    throw new Error('INVALID_COMPATIBILITY_OBSERVATION');
  }
  const reasons = REASONS[`${observation.operationId}/${observation.evidence}`];
  const reason = reasons.includes(observation.reason)
    || observation.reason === 'not_observed' || observation.reason === 'reason_redacted'
    ? observation.reason : 'reason_redacted';
  return {
    operationId: observation.operationId,
    ruleVersion: 1,
    route: observation.route,
    status: observation.status,
    evidence: observation.evidence,
    reason
  };
}

function projectTarget(target: SapCompatibilityReportTarget): SapCompatibilityReportTarget {
  if (!target || typeof target.fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(target.fingerprint)) {
    throw new Error('INVALID_COMPATIBILITY_FINGERPRINT');
  }
  const result: SapCompatibilityReportTarget = { fingerprint: target.fingerprint.toLowerCase() };
  if (typeof target.basisRelease === 'number' && Number.isInteger(target.basisRelease)
    && target.basisRelease >= 700 && target.basisRelease <= 999) {
    result.basisRelease = target.basisRelease;
  }
  if (typeof target.basisReleaseSource === 'string' && RELEASE_SOURCES.includes(target.basisReleaseSource)) {
    result.basisReleaseSource = target.basisReleaseSource;
  }
  if (typeof target.buildVersion === 'string' && target.buildVersion.length <= 80
    && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(target.buildVersion)) {
    result.buildVersion = target.buildVersion;
  }
  return result;
}

function projectOperations(observations: ReadonlyMap<string, CompatibilityObservation>): SapCompatibilityReport['operations'] {
  return OPERATIONS.map(operationId => ({
    operationId,
    observations: SLOTS.filter(slot => slot.operationId === operationId).map(slot => {
      const stored = observations.get(slotKey(slot));
      return stored ? projectObservation(stored) : {
        operationId, ruleVersion: 1, route: slot.route, status: 'skipped',
        evidence: slot.evidence, reason: 'not_observed'
      };
    })
  }));
}

/** In-memory bounded evidence. The server owns instance/reset lifetime. */
export class SapCompatibilityReportStore {
  private readonly observations = new Map<string, CompatibilityObservation>();
  private lastObservedAt: string | null = null;

  record(observation: CompatibilityObservation): void {
    const projected = projectObservation(observation);
    if (projected.operationId === 'repository.package.identity'
      && projected.evidence === 'read-observed' && projected.route === 'adt-package') {
      this.observations.delete('repository.package.identity/read-observed/tadir-package');
      this.observations.delete('repository.package.identity/configured-rule');
    }
    this.observations.set(slotKey(projected), projected);
    this.lastObservedAt = new Date().toISOString();
  }

  clear(): void {
    this.observations.clear();
    this.lastObservedAt = null;
  }

  report(target: SapCompatibilityReportTarget): SapCompatibilityReport {
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      target: projectTarget(target),
      operations: projectOperations(this.observations),
      writeWorkflowLiveVerified: false
    };
  }

  summary(): SapCompatibilitySummary {
    const observations = projectOperations(this.observations).flatMap(operation => operation.observations);
    return {
      operationCount: OPERATIONS.length,
      lastObservedAt: this.lastObservedAt,
      byEvidence: EVIDENCE.map(evidence => {
        const statuses: Record<Status, number> = {
          ok: 0, absent: 0, 'not-acceptable': 0, forbidden: 0,
          unauthorized: 0, error: 0, skipped: 0, unknown: 0
        };
        let recordedCount = 0;
        for (const observation of observations.filter(item => item.evidence === evidence)) {
          statuses[observation.status]++;
          if (this.observations.has(slotKey(observation))) recordedCount++;
        }
        return { evidence, recordedCount, statuses };
      }),
      writeWorkflowLiveVerified: false
    };
  }
}

/** Normalize snapshots directly so offline array order cannot trigger live-attempt resets. */
function normalizeReport(report: SapCompatibilityReport): Pick<SapCompatibilityReport, 'target' | 'operations'> {
  if (!report || report.schemaVersion !== 1 || !Array.isArray(report.operations)) {
    throw new Error('INVALID_COMPATIBILITY_REPORT');
  }
  const observations = new Map<string, CompatibilityObservation>();
  const operations = new Set<OperationId>();
  for (const operation of report.operations) {
    if (!operation || !OPERATIONS.includes(operation.operationId) || !Array.isArray(operation.observations)
      || operations.has(operation.operationId)) {
      throw new Error('INVALID_COMPATIBILITY_REPORT');
    }
    operations.add(operation.operationId);
    for (const observation of operation.observations) {
      const projected = projectObservation(observation);
      const key = slotKey(projected);
      if (operation.operationId !== projected.operationId || observations.has(key)) {
        throw new Error('INVALID_COMPATIBILITY_REPORT');
      }
      observations.set(key, projected);
    }
  }
  return { target: projectTarget(report.target), operations: projectOperations(observations) };
}

/** Pure offline diff. Timestamps and caller-added fields never participate. */
export function diffSapCompatibilityReports(
  before: SapCompatibilityReport,
  after: SapCompatibilityReport
): SapCompatibilityReportDiff {
  const previous = normalizeReport(before);
  const current = normalizeReport(after);
  const targetChanges: SapCompatibilityReportDiff['targetChanges'] = [];
  const changes: SapCompatibilityReportDiff['changes'] = [];
  for (const field of TARGET_FIELDS) {
    const oldValue = previous.target[field] ?? null;
    const newValue = current.target[field] ?? null;
    if (oldValue !== newValue) targetChanges.push({ field, before: oldValue, after: newValue });
  }
  for (let operationIndex = 0; operationIndex < OPERATIONS.length; operationIndex++) {
    for (let slotIndex = 0; slotIndex < previous.operations[operationIndex].observations.length; slotIndex++) {
      const oldValue = previous.operations[operationIndex].observations[slotIndex];
      const newValue = current.operations[operationIndex].observations[slotIndex];
      const changedFields = OBSERVATION_FIELDS.filter(field => oldValue[field] !== newValue[field]);
      if (changedFields.length > 0) {
        changes.push({
          operationId: OPERATIONS[operationIndex], evidence: oldValue.evidence,
          route: oldValue.operationId === 'repository.package.identity' && oldValue.evidence === 'read-observed'
            ? oldValue.route : null,
          changedFields, before: oldValue, after: newValue
        });
      }
    }
  }
  return { schemaVersion: 1, changed: targetChanges.length > 0 || changes.length > 0, targetChanges, changes };
}
