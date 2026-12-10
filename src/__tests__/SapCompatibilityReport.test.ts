import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompatibilityObservation } from '../config/SapCompatibilityObservation.js';
import {
  SapCompatibilityReportStore,
  diffSapCompatibilityReports,
  type SapCompatibilityReport,
  type SapCompatibilityReportTarget
} from '../config/SapCompatibilityReport.js';

const target: SapCompatibilityReportTarget = {
  fingerprint: 'a'.repeat(64), basisRelease: 751,
  basisReleaseSource: 'configured-env', buildVersion: '0.13.0'
};

function observation(overrides: Partial<CompatibilityObservation> = {}): CompatibilityObservation {
  return {
    operationId: 'repository.cds.create', ruleVersion: 1,
    route: 'adt-cds-751', status: 'unknown', evidence: 'configured-rule',
    reason: 'cds_configured_rule_selected', ...overrides
  };
}

function recorded(store: SapCompatibilityReportStore, operationId: CompatibilityObservation['operationId'],
  evidence: CompatibilityObservation['evidence']): CompatibilityObservation {
  return store.report(target).operations.find(operation => operation.operationId === operationId)!
    .observations.find(item => item.evidence === evidence)!;
}

function packageObservation(route: 'adt-package' | 'tadir-package', status: CompatibilityObservation['status'],
  reason: string): CompatibilityObservation {
  return observation({ operationId: 'repository.package.identity', evidence: 'read-observed', route, status, reason });
}

function recordFallback(store: SapCompatibilityReportStore): void {
  store.record(packageObservation('adt-package', 'absent', 'package_read_absent'));
  store.record(observation({ operationId: 'repository.package.identity', evidence: 'configured-rule',
    route: 'tadir-package', reason: 'basis_751_adt_404_tadir_allowed' }));
  store.record(packageObservation('tadir-package', 'ok', 'package_read_ok'));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

afterEach(() => vi.useRealTimers());

describe('SapCompatibilityReportStore', () => {
  it('projects an empty report with stable operation/evidence order and skipped observations', () => {
    const store = new SapCompatibilityReportStore();
    const report = store.report(target);
    expect(report.schemaVersion).toBe(1);
    expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(report.target).toEqual(target);
    expect(report.operations.map(item => item.operationId)).toEqual([
      'repository.cds.create', 'repository.package.identity', 'repository.data-element.create',
      'repository.database-table.create', 'repository.ddic-structure.create'
    ]);
    expect(report.operations.map(item => item.observations.map(value => value.evidence))).toEqual([
      ['configured-rule', 'discovery-declared', 'read-observed'], ['configured-rule', 'read-observed', 'read-observed'],
      ['configured-rule', 'read-observed'], ['discovery-declared'], ['discovery-declared']
    ]);
    expect(report.operations.flatMap(item => item.observations)).toHaveLength(10);
    for (const item of report.operations.flatMap(operation => operation.observations)) {
      expect(item).toMatchObject({ ruleVersion: 1, status: 'skipped', reason: 'not_observed' });
    }
    expect(report.writeWorkflowLiveVerified).toBe(false);
    expect(store.summary().byEvidence.map(item => [item.recordedCount, item.statuses.skipped])).toEqual([
      [0, 3], [0, 3], [0, 4]
    ]);
  });

  it('keeps only the latest observation per operation + evidence, including route changes', () => {
    const store = new SapCompatibilityReportStore();
    store.record(observation());
    store.record(observation({ route: 'adt-cds-default', status: 'skipped', reason: 'cds_compatibility_drift' }));
    store.record(observation({ evidence: 'read-observed', status: 'ok', reason: 'cds_readback_verified' }));
    store.record(observation({ evidence: 'discovery-declared', route: 'adt-cds-default', reason: 'cds_content_type_advertised' }));
    store.record(observation({ operationId: 'repository.package.identity', route: 'adt-package', reason: 'basis_751_adt_404_tadir_allowed' }));
    expect(recorded(store, 'repository.cds.create', 'configured-rule')).toEqual(observation({
      route: 'adt-cds-default', status: 'skipped', reason: 'cds_compatibility_drift'
    }));
    expect(recorded(store, 'repository.cds.create', 'read-observed').status).toBe('ok');
    expect(recorded(store, 'repository.cds.create', 'discovery-declared').reason).toBe('cds_content_type_advertised');
    expect(recorded(store, 'repository.package.identity', 'configured-rule').route).toBe('adt-package');
    expect(store.summary().byEvidence.map(item => item.recordedCount)).toEqual([2, 1, 1]);
  });

  it('does not turn configured or discovery declarations into read observations or live write verification', () => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ status: 'ok' }));
    store.record(observation({ evidence: 'discovery-declared', status: 'ok' }));
    expect(recorded(store, 'repository.cds.create', 'read-observed').status).toBe('skipped');
    store.record(observation({ evidence: 'read-observed', status: 'ok', reason: 'cds_readback_verified' }));
    expect(store.report(target).writeWorkflowLiveVerified).toBe(false);
    expect(store.summary().writeWorkflowLiveVerified).toBe(false);
  });

  it('keeps failures and unknown write outcomes as their original statuses', () => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ evidence: 'read-observed', status: 'unknown', reason: 'cds_readback_verified' }));
    expect(recorded(store, 'repository.cds.create', 'read-observed').status).toBe('unknown');
    store.record(observation({ evidence: 'read-observed', status: 'error', reason: 'cds_compatibility_drift' }));
    expect(recorded(store, 'repository.cds.create', 'read-observed').status).toBe('error');
    expect(store.summary().byEvidence.find(item => item.evidence === 'read-observed')!.statuses.error).toBe(1);
  });

  it.each(['ok', 'absent', 'not-acceptable', 'forbidden', 'unauthorized', 'error', 'skipped', 'unknown'] as const)
    ('preserves read-observed status %s and its summary count', status => {
      const store = new SapCompatibilityReportStore();
      store.record(observation({ status, evidence: 'read-observed' }));
      expect(recorded(store, 'repository.cds.create', 'read-observed').status).toBe(status);
      const summary = store.summary().byEvidence.find(item => item.evidence === 'read-observed')!;
      expect(summary.recordedCount).toBe(1);
      expect(summary.statuses[status]).toBe(status === 'skipped' ? 4 : 1);
    });

  it('retains ADT 404 and TADIR results for the same package read attempt', () => {
    const store = new SapCompatibilityReportStore();
    recordFallback(store);
    const reads = store.report(target).operations[1].observations.filter(item => item.evidence === 'read-observed');
    expect(reads).toEqual([
      packageObservation('adt-package', 'absent', 'package_read_absent'),
      packageObservation('tadir-package', 'ok', 'package_read_ok')
    ]);
    expect(store.summary().byEvidence.find(item => item.evidence === 'read-observed')!.recordedCount).toBe(2);
  });

  it.each(['ok', 'absent', 'forbidden', 'error'] as const)
    ('clears previous fallback evidence on a fresh ADT observation with status %s', status => {
      const store = new SapCompatibilityReportStore();
      store.record(observation());
      recordFallback(store);
      store.record(packageObservation('adt-package', status, 'package_read_ok'));
      const items = store.report(target).operations[1].observations;
      expect(items[0]).toMatchObject({ status: 'skipped', reason: 'not_observed', route: null });
      expect(items[1]).toMatchObject({ status, route: 'adt-package' });
      expect(items[2]).toMatchObject({ status: 'skipped', reason: 'not_observed', route: 'tadir-package' });
      expect(recorded(store, 'repository.cds.create', 'configured-rule').reason).toBe('cds_configured_rule_selected');
    });

  it('replaces TADIR results within one attempt and accepts a later complete fallback attempt', () => {
    const store = new SapCompatibilityReportStore();
    recordFallback(store);
    store.record(packageObservation('tadir-package', 'error', 'package_read_timeout'));
    expect(store.report(target).operations[1].observations[2].status).toBe('error');
    recordFallback(store);
    expect(store.report(target).operations[1].observations[2].status).toBe('ok');
  });

  it('reports the latest accepted observation time and clears it with session state', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T01:00:00Z'));
    const store = new SapCompatibilityReportStore();
    expect(store.summary().lastObservedAt).toBeNull();
    store.record(observation());
    expect(store.summary().lastObservedAt).toBe('2026-12-10T01:00:00.000Z');
    vi.setSystemTime(new Date('2026-12-10T02:00:00Z'));
    store.report(target);
    expect(store.summary().lastObservedAt).toBe('2026-12-10T01:00:00.000Z');
    store.record(packageObservation('adt-package', 'absent', 'package_read_absent'));
    expect(store.summary().lastObservedAt).toBe('2026-12-10T02:00:00.000Z');
    vi.setSystemTime(new Date('2026-12-10T03:00:00Z'));
    expect(() => store.record(observation({ ruleVersion: 2 } as unknown as Partial<CompatibilityObservation>))).toThrow();
    expect(store.summary().lastObservedAt).toBe('2026-12-10T02:00:00.000Z');
    store.clear();
    expect(store.summary().lastObservedAt).toBeNull();
  });
  it('clear resets all evidence and independent server stores keep independent state', () => {
    const first = new SapCompatibilityReportStore();
    const second = new SapCompatibilityReportStore();
    for (const evidence of ['configured-rule', 'discovery-declared', 'read-observed'] as const) {
      first.record(observation({ evidence }));
    }
    second.record(observation({ status: 'forbidden', reason: 'cds_compatibility_plan_invalid' }));
    first.clear();
    first.clear();
    expect(first.summary()).toEqual(new SapCompatibilityReportStore().summary());
    expect(recorded(second, 'repository.cds.create', 'configured-rule').status).toBe('forbidden');
    first.record(observation({ route: 'adt-cds-default' }));
    expect(recorded(first, 'repository.cds.create', 'configured-rule').route).toBe('adt-cds-default');
  });

  it('returns snapshots and protects stored values from input/report/summary mutation', () => {
    const store = new SapCompatibilityReportStore();
    const input = observation();
    store.record(input);
    input.status = 'error';
    const report = store.report(target);
    report.operations[0].observations[0].status = 'forbidden';
    report.target.fingerprint = 'b'.repeat(64);
    store.summary().byEvidence[0].statuses.unknown = 123;
    expect(recorded(store, 'repository.cds.create', 'configured-rule').status).toBe('unknown');
    expect(store.report(target).target.fingerprint).toBe(target.fingerprint);
    expect(store.summary().byEvidence[0].statuses.unknown).toBe(1);
  });

  it('has deterministic output independent of recording order', () => {
    const first = new SapCompatibilityReportStore();
    const second = new SapCompatibilityReportStore();
    const inputs = [observation(), observation({ evidence: 'read-observed', status: 'ok' }),
      observation({ operationId: 'repository.package.identity', route: 'tadir-package' })];
    inputs.forEach(item => first.record(item));
    [...inputs].reverse().forEach(item => second.record(item));
    expect(diffSapCompatibilityReports(first.report(target), second.report(target)).changed).toBe(false);
    expect({ ...first.summary(), lastObservedAt: null }).toEqual({ ...second.summary(), lastObservedAt: null });
  });

  it.each(['cds_basis_unknown_default', 'cds_configured_rule_selected', 'cds_compatibility_drift', 'cds_compatibility_plan_invalid'])
    ('keeps fixed reason code %s', reason => {
      const store = new SapCompatibilityReportStore();
      store.record(observation({ reason }));
      expect(recorded(store, 'repository.cds.create', 'configured-rule').reason).toBe(reason);
    });

  it.each([
    'password=secret', 'Basic c2VjcmV0', 'https://user:secret@sap.example',
    'error message from backend', 'ERROR\npassword_secret', '<xml>secret</xml>', '',
    'a'.repeat(500), 'password_secret', 'cds_configured_rule_selected_secret', 'CDS_CONFIGURED_RULE_SELECTED', 'PASSWORD', 'READ_OK\n', null, { secret: 'password' }
  ])('redacts invalid reason payload %# before storage', reason => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ reason: reason as string }));
    expect(recorded(store, 'repository.cds.create', 'configured-rule').reason).toBe('reason_redacted');
    expect(JSON.stringify(store)).not.toContain('password');
  });

  it.each([
    'backend_authorization_denied', 'adt_failure_not_explicit_404', 'basis_release_unknown',
    'basis_release_not_751', 'query_channel_unavailable', 'basis_751_adt_404_tadir_allowed'
  ])('keeps package fallback producer reason %s', reason => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ operationId: 'repository.package.identity', route: null, reason }));
    expect(recorded(store, 'repository.package.identity', 'configured-rule').reason).toBe(reason);
  });

  it.each([
    'package_read_ok', 'package_read_unauthorized', 'package_read_forbidden', 'package_read_absent',
    'package_read_not_acceptable', 'package_read_timeout', 'package_identity_unproven', 'package_read_error'
  ])('keeps package read producer reason %s', reason => {
    const store = new SapCompatibilityReportStore();
    store.record(packageObservation('adt-package', 'unknown', reason));
    expect(recorded(store, 'repository.package.identity', 'read-observed').reason).toBe(reason);
  });

  it.each([
    'cds_discovery_unauthorized', 'cds_discovery_forbidden', 'cds_discovery_not_acceptable',
    'cds_discovery_error', 'cds_collection_not_advertised', 'cds_content_type_not_advertised',
    'cds_content_type_advertised', 'cds_content_type_not_confirmed'
  ])('keeps describeCdsDiscovery producer reason %s', reason => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ evidence: 'discovery-declared', reason }));
    expect(recorded(store, 'repository.cds.create', 'discovery-declared').reason).toBe(reason);
  });

  it('restricts reason codes to their producer operation and evidence', () => {
    const store = new SapCompatibilityReportStore();
    store.record(observation({ reason: 'package_read_ok' }));
    expect(recorded(store, 'repository.cds.create', 'configured-rule').reason).toBe('reason_redacted');
    store.record(observation({ evidence: 'discovery-declared', reason: 'cds_readback_verified' }));
    expect(recorded(store, 'repository.cds.create', 'discovery-declared').reason).toBe('reason_redacted');
    store.record(observation({ evidence: 'read-observed', reason: 'cds_readback_verified' }));
    expect(recorded(store, 'repository.cds.create', 'read-observed').reason).toBe('cds_readback_verified');
  });

  it('projects all fields explicitly and drops nested credentials and arbitrary metadata', () => {
    const store = new SapCompatibilityReportStore();
    store.record({ ...observation(), password: 'secret', url: 'https://user:pass@sap',
      details: { token: 'token-secret' }, liveVerified: true } as CompatibilityObservation);
    const report = store.report({ ...target, user: 'user-secret', password: 'secret',
      url: 'https://user:pass@sap' } as SapCompatibilityReportTarget);
    expect(Object.keys(report.target)).toEqual(['fingerprint', 'basisRelease', 'basisReleaseSource', 'buildVersion']);
    expect(Object.keys(report.operations[0].observations[0])).toEqual([
      'operationId', 'ruleVersion', 'route', 'status', 'evidence', 'reason'
    ]);
    expect(JSON.stringify(report)).not.toMatch(/secret|https|password|details|liveVerified/);
  });

  it('validates and projects metadata without persisting it in the store', () => {
    const store = new SapCompatibilityReportStore();
    expect(store.report({ fingerprint: 'A'.repeat(64), basisRelease: NaN,
      basisReleaseSource: 'https://user:pass@sap', buildVersion: 'secret message' }).target)
      .toEqual({ fingerprint: 'a'.repeat(64) });
    expect(store.report({ fingerprint: target.fingerprint, buildVersion: '0.13.0-rc.1+abc' }).target.buildVersion)
      .toBe('0.13.0-rc.1+abc');
    expect(store.report({ fingerprint: target.fingerprint }).target).toEqual({ fingerprint: target.fingerprint });
  });

  it.each(['https://user:secret@sap', '', 'a'.repeat(63), 'g'.repeat(64), `${'a'.repeat(64)}\n`])
    ('rejects unsafe fingerprint %# with a fixed error', fingerprint => {
      expect(() => new SapCompatibilityReportStore().report({ fingerprint }))
        .toThrow('INVALID_COMPATIBILITY_FINGERPRINT');
    });

  it.each([
    { operationId: 'secret-operation' }, { ruleVersion: 2 }, { route: 'https://secret' },
    { route: undefined }, { status: 'live-verified' }, { evidence: 'real-dev-verified' },
    { operationId: 'repository.package.identity', route: 'adt-cds-751' },
    { operationId: 'repository.package.identity', route: 'adt-package', evidence: 'discovery-declared' },
    { operationId: 'repository.database-table.create', route: 'adt-table-shell', evidence: 'read-observed' },
    { operationId: 'repository.ddic-structure.create', route: 'adt-table-shell', evidence: 'discovery-declared' }
  ])('rejects invalid observation %# without losing existing state', invalid => {
    const store = new SapCompatibilityReportStore();
    store.record(observation());
    expect(() => store.record({ ...observation(), ...invalid } as CompatibilityObservation))
      .toThrow('INVALID_COMPATIBILITY_OBSERVATION');
    expect(recorded(store, 'repository.cds.create', 'configured-rule')).toEqual(observation());
  });
});

describe('diffSapCompatibilityReports', () => {
  it('fills missing shell Discovery slots in older reports and compares the current declarations', () => {
    const store = new SapCompatibilityReportStore();
    const oldReport = store.report(target);
    oldReport.operations = oldReport.operations.filter(item => ![
      'repository.database-table.create', 'repository.ddic-structure.create'
    ].includes(item.operationId));
    expect(diffSapCompatibilityReports(oldReport, store.report(target)).changed).toBe(false);
    store.record(observation({ operationId: 'repository.database-table.create', route: 'adt-table-shell',
      evidence: 'discovery-declared', status: 'ok', reason: 'shell_content_type_advertised' }));
    expect(diffSapCompatibilityReports(oldReport, store.report(target)).changes).toMatchObject([{
      operationId: 'repository.database-table.create', evidence: 'discovery-declared',
      before: { status: 'skipped' }, after: { route: 'adt-table-shell', status: 'ok', reason: 'shell_content_type_advertised' }
    }]);
  });

  it('compares prior reports without a data-element operation and shows new observations', () => {
    const store = new SapCompatibilityReportStore();
    const oldReport = store.report(target);
    oldReport.operations = oldReport.operations.filter(item => item.operationId !== 'repository.data-element.create');
    expect(diffSapCompatibilityReports(oldReport, store.report(target)).changed).toBe(false);

    store.record(observation({ operationId: 'repository.data-element.create', route: 'adt-data-element-751',
      status: 'ok', reason: 'data_element_configured_rule_selected' }));
    expect(diffSapCompatibilityReports(oldReport, store.report(target)).changes).toMatchObject([{
      operationId: 'repository.data-element.create', evidence: 'configured-rule',
      before: { status: 'skipped' }, after: { route: 'adt-data-element-751', status: 'ok', reason: 'data_element_configured_rule_selected' }
    }]);
  });

  it('retains both package routes and fallback rules after offline array reordering', () => {
    const store = new SapCompatibilityReportStore();
    recordFallback(store);
    const before = store.report(target);
    const reordered = clone(before);
    reordered.operations.reverse().forEach(operation => operation.observations.reverse());
    expect(diffSapCompatibilityReports(before, reordered).changed).toBe(false);
    const packageOperation = reordered.operations.find(item => item.operationId === 'repository.package.identity')!;
    packageOperation.observations.find(item => item.route === 'tadir-package' && item.evidence === 'read-observed')!.status = 'error';
    const diff = diffSapCompatibilityReports(before, reordered);
    expect(diff.changes).toHaveLength(1);
    expect(diff.changes[0]).toMatchObject({ operationId: 'repository.package.identity',
      evidence: 'read-observed', route: 'tadir-package', changedFields: ['status'] });
    expect(diff.changes[0].before.status).toBe('ok');
    expect(diff.changes[0].after.status).toBe('error');
  });

  it('shows ADT recovery and discarded previous fallback evidence in separate slots', () => {
    const store = new SapCompatibilityReportStore();
    recordFallback(store);
    const before = store.report(target);
    store.record(packageObservation('adt-package', 'ok', 'package_read_ok'));
    const diff = diffSapCompatibilityReports(before, store.report(target));
    expect(diff.changes.map(item => [item.evidence, item.route, item.before.status, item.after.status])).toEqual([
      ['configured-rule', null, 'unknown', 'skipped'],
      ['read-observed', 'adt-package', 'absent', 'ok'],
      ['read-observed', 'tadir-package', 'ok', 'skipped']
    ]);
  });

  it('ignores time changes while summary records the latest observation time', () => {
    vi.useFakeTimers();
    const store = new SapCompatibilityReportStore();
    vi.setSystemTime(new Date('2026-12-10T01:00:00Z'));
    store.record(observation());
    const before = store.report(target);
    const beforeTime = store.summary().lastObservedAt;
    vi.setSystemTime(new Date('2026-12-10T02:00:00Z'));
    store.record(observation());
    const after = store.report(target);
    expect(store.summary().lastObservedAt).not.toBe(beforeTime);
    expect(after.generatedAt).not.toBe(before.generatedAt);
    const withTimes = { ...after, lastObservedAt: store.summary().lastObservedAt };
    expect(diffSapCompatibilityReports(before, withTimes).changed).toBe(false);
  });
  it('ignores timestamps, extra fields and operation/evidence array order in offline JSON', () => {
    const original = new SapCompatibilityReportStore().report(target);
    const changed = clone(original);
    changed.generatedAt = 'different timestamp';
    changed.operations.reverse().forEach(item => item.observations.reverse());
    const withExtras = { ...changed, timestamp: 'ignored', password: 'secret' };
    expect(diffSapCompatibilityReports(original, withExtras)).toEqual({
      schemaVersion: 1, changed: false, targetChanges: [], changes: []
    });
    expect(changed.operations[0].operationId).not.toBe(original.operations[0].operationId);
  });

  it('keeps status, route and reason changes with detached before/after values', () => {
    const store = new SapCompatibilityReportStore();
    store.record(observation());
    const before = store.report(target);
    store.record(observation({ status: 'error', route: 'adt-cds-default', reason: 'cds_compatibility_drift' }));
    const after = store.report(target);
    const diff = diffSapCompatibilityReports(before, after);
    expect(diff.changed).toBe(true);
    expect(diff.changes).toEqual([{
      operationId: 'repository.cds.create', evidence: 'configured-rule', route: null,
      changedFields: ['route', 'status', 'reason'],
      before: observation(), after: observation({ status: 'error', route: 'adt-cds-default', reason: 'cds_compatibility_drift' })
    }]);
    diff.changes[0].before.status = 'forbidden';
    expect(before.operations[0].observations[0].status).toBe('unknown');
  });

  it('retains evidence changes as separate source removal and addition', () => {
    const first = new SapCompatibilityReportStore();
    const second = new SapCompatibilityReportStore();
    first.record(observation({ evidence: 'configured-rule', status: 'ok' }));
    second.record(observation({ evidence: 'discovery-declared', status: 'ok' }));
    const diff = diffSapCompatibilityReports(first.report(target), second.report(target));
    expect(diff.changes.map(item => [item.evidence, item.before.status, item.after.status])).toEqual([
      ['configured-rule', 'ok', 'skipped'], ['discovery-declared', 'skipped', 'ok']
    ]);
  });

  it('retains target/version changes in stable field order', () => {
    const store = new SapCompatibilityReportStore();
    const diff = diffSapCompatibilityReports(store.report(target), store.report({
      fingerprint: 'b'.repeat(64), basisRelease: 758, basisReleaseSource: 'rfc-probe', buildVersion: '0.14.0'
    }));
    expect(diff.targetChanges.map(item => item.field)).toEqual([
      'fingerprint', 'basisRelease', 'basisReleaseSource', 'buildVersion'
    ]);
    expect(diff.targetChanges[1]).toEqual({ field: 'basisRelease', before: 751, after: 758 });
    expect(diff.changes).toEqual([]);
  });

  it('projects untrusted offline fields and reason text before returning a diff', () => {
    const store = new SapCompatibilityReportStore();
    const before = store.report(target);
    const after = clone(before);
    after.operations[0].observations[0] = { ...observation({ reason: 'secret message' }),
      password: 'secret' } as CompatibilityObservation;
    const diff = diffSapCompatibilityReports(before, after);
    expect(diff.changes[0].after.reason).toBe('reason_redacted');
    expect(JSON.stringify(diff)).not.toMatch(/secret|password/);
  });

  it('treats missing offline observations as skipped', () => {
    const store = new SapCompatibilityReportStore();
    const before = store.report(target);
    const missing = clone(before);
    missing.operations = [];
    expect(diffSapCompatibilityReports(before, missing).changed).toBe(false);
    store.record(observation());
    expect(diffSapCompatibilityReports(store.report(target), missing).changes[0].after.status).toBe('skipped');
  });

  it.each(['duplicate', 'mismatched-operation', 'unsupported-schema', 'invalid-status'])
    ('rejects ambiguous or invalid offline report %s', kind => {
      const report = new SapCompatibilityReportStore().report(target);
      const invalid = clone(report);
      if (kind === 'duplicate') invalid.operations[0].observations.push(invalid.operations[0].observations[0]);
      if (kind === 'mismatched-operation') invalid.operations[1].observations.push(observation());
      if (kind === 'unsupported-schema') (invalid as unknown as { schemaVersion: number }).schemaVersion = 2;
      if (kind === 'invalid-status') (invalid.operations[0].observations[0] as unknown as { status: string }).status = 'secret';
      expect(() => diffSapCompatibilityReports(report, invalid as SapCompatibilityReport)).toThrow(/INVALID_COMPATIBILITY/);
    });
});
