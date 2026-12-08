import type { TransportInfo, TransportRequest } from '../adt/index.js';
import { backendDiagnostic, previewDiagnosticError } from './PreviewDiagnostics.js';
import { assertTrkorrToken, quoteSqlToken } from './TransportRegistration.js';
import { SafeAbapError } from './errors.js';
import { mapReadOperations } from '../lib/readOperations.js';

/** Existing-request validation only. This interface never creates or changes CTS records. */
export interface ExistingTransportClient {
  transportInfo(objectUrl: string, devClass?: string, operation?: string): Promise<TransportInfo>;
  transportDetails(transportNumber: string): Promise<TransportRequest>;
  runQuery?(sql: string, limit?: number, decode?: boolean): Promise<TransportQueryResult>;
}

export interface TransportQueryResult {
  columns?: Array<{ name: string }>;
  values?: Record<string, unknown>[];
}

export interface ExistingTransportTarget {
  objectName: string;
  /** Only complete R3TR source objects have a proven compatibility identity. */
  objectType: string;
  packageName?: string;
  checkUri: string;
  exists: boolean;
  basisRelease?: number;
}

export interface ExistingTransportEvidence {
  channel: 'ADT' | 'CURRENT_USER_TASK';
  transportRequest: string;
  task?: string;
  registrationKind?: 'LIMU_REPS';
  registrationReadback?: 'CURRENT_USER_TASK_PROVEN';
}

export function assertTransportEvidenceUnchanged(
  previous: ExistingTransportEvidence | undefined,
  current: ExistingTransportEvidence
): void {
  if (previous && (previous.channel !== current.channel
    || previous.task !== current.task || previous.transportRequest !== current.transportRequest
    || previous.registrationKind !== current.registrationKind)) {
    throw new SafeAbapError('STATE_DRIFT', 'CTS_VALIDATION',
      'The transport validation channel or current-user task changed since preview. Create a fresh preview.');
  }
}

const R3TR_TYPES: Record<string, string> = { PROGRAM: 'PROG', CLASS: 'CLAS', PROG: 'PROG', CLAS: 'CLAS', INTF: 'INTF' };
const GUIDANCE = 'Inspect the object and current-user task in SE09/SE10. If a new workbench request is needed, create it there and make a fresh preview.';

/**
 * Keep successful ADT availability checks authoritative. Missing routes or a known
 * user-tree details response require an already-registered, locked object in the
 * same package and current user's task.
 * Request status alone cannot prove package or object applicability.
 */
export async function validateExistingTransport(
  client: ExistingTransportClient,
  target: ExistingTransportTarget,
  transportRequest: string,
  sapUser: string,
  allowedStatuses: readonly string[] = ['D', 'L', 'MODIFIABLE'],
  assertPackage?: (packageName?: string) => unknown,
  parallelReads = false
): Promise<ExistingTransportEvidence> {
  const compatibilityRequired = await validateAvailability(client, target, transportRequest, sapUser, allowedStatuses, assertPackage);
  if (!compatibilityRequired) return { channel: 'ADT', transportRequest };
  return readTaskEvidence(client, target, transportRequest, sapUser, parallelReads);
}

/** One package check for a ZIP batch. Query snapshots live only for this invocation. */
export async function validateExistingTransportBatch(
  client: ExistingTransportClient,
  targets: ExistingTransportTarget[],
  transportRequest: string,
  sapUser: string,
  assertPackage: (packageName?: string) => unknown,
  parallelReads = false
): Promise<ExistingTransportEvidence[]> {
  if (!targets.length) return [];
  if (targets.some(target => target.checkUri !== targets[0].checkUri || target.packageName !== targets[0].packageName)) {
    throw evidenceMissing('ONE_EXACT_PACKAGE_REFERENCE_REQUIRED');
  }
  const compatibilityRequired = await validateAvailability(client, targets[0], transportRequest, sapUser, ['D'], assertPackage);
  if (!compatibilityRequired) return targets.map(() => ({ channel: 'ADT', transportRequest }));
  if (!client.runQuery) throw evidenceMissing('READ_ONLY_SQL_UNAVAILABLE');
  const snapshot = new Map<string, Promise<TransportQueryResult>>();
  const queryClient = {
    runQuery(sql: string, limit?: number, decode?: boolean): Promise<TransportQueryResult> {
      if (!snapshot.has(sql)) snapshot.set(sql, client.runQuery!.call(client, sql, limit, decode));
      return snapshot.get(sql)!;
    }
  };
  const result: ExistingTransportEvidence[] = [];
  for (const target of targets) result.push(await readTaskEvidence(queryClient, target, transportRequest, sapUser, parallelReads));
  return result;
}

async function validateAvailability(
  client: ExistingTransportClient,
  target: ExistingTransportTarget,
  transportRequest: string,
  sapUser: string,
  allowedStatuses: readonly string[],
  assertPackage?: (packageName?: string) => unknown
): Promise<boolean> {
  let compatibilityRequired = false;
  try {
    const info = await client.transportInfo(target.checkUri, target.packageName, 'I');
    if (!info || typeof info !== 'object') {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_PREFLIGHT', 'SAP returned no transport availability metadata.');
    }
    assertPackage?.(info.DEVCLASS || target.packageName);
    if (info.MESSAGES?.some(message => ['E', 'A', 'X', 'ERROR', 'ABORT'].includes(String(message.SEVERITY).toUpperCase()))) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION', 'SAP rejected transport availability for the target object.');
    }
    const packageName = String(info.DEVCLASS ?? '').trim().toUpperCase();
    if (packageName.startsWith('$') || (packageName && target.packageName && packageName !== target.packageName.toUpperCase())) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION', 'SAP transport metadata does not match the resolved transportable package.');
    }
    const available = new Set([
      ...(Array.isArray(info.TRANSPORTS) ? info.TRANSPORTS : []).map(item => item?.TRKORR),
      info.LOCKS?.HEADER?.TRKORR,
      ...(Array.isArray(info.LOCKS?.TASKS) ? info.LOCKS.TASKS : []).map(item => item?.TRKORR)
    ].filter(Boolean).map(value => String(value).toUpperCase()));
    if (!available.has(transportRequest)) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
        `Transport ${transportRequest} is not available for this package.`, { availableTransports: [...available] });
    }
  } catch (error) {
    if (error instanceof SafeAbapError && error.code === 'POLICY_DENIED') throw error;
    if (!routeUnavailable(error)) {
      const failure = previewDiagnosticError(error, error instanceof SafeAbapError ? 'CTS_VALIDATION' : 'CTS_PREFLIGHT', {
        operation: 'Existing-request object availability', objectName: target.objectName,
        endpoint: '/sap/bc/adt/cts/transportchecks'
      }, 'TRANSPORT_INVALID');
      if (error instanceof SafeAbapError) failure.message = `${error.message} ${failure.message}`;
      throw failure;
    }
    if (!client.runQuery) {
      throw previewDiagnosticError(error, 'CTS_PREFLIGHT', {
        operation: 'Existing-request object availability', objectName: target.objectName,
        endpoint: '/sap/bc/adt/cts/transportchecks'
      }, 'TRANSPORT_INVALID');
    }
    compatibilityRequired = true;
  }

  try {
    const details = await client.transportDetails(transportRequest);
    const treeResponse = details?.detailsResponse;
    const userWorkbenchTree = treeResponse?.shape === 'USER_WORKBENCH_TREE';
    if (userWorkbenchTree) compatibilityRequired = true;
    const number = String(details?.['tm:number'] ?? '').trim().toUpperCase();
    if ((number && number !== transportRequest) || (userWorkbenchTree && treeResponse.requestedNumber !== transportRequest)) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_DETAILS', 'SAP returned details for a different transport request.');
    }
    const requestType = String((details as unknown as Record<string, unknown>)?.['tm:type'] ?? '').trim().toUpperCase();
    if (compatibilityRequired && requestType && requestType !== 'K') {
      const suppliedTaskOwner = requestType === 'S' && number === transportRequest
        ? String(details['tm:owner'] ?? '').trim().toUpperCase() : '';
      if (compatibilityRequired && suppliedTaskOwner === sapUser.trim().toUpperCase()) {
        throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
          `Transport ${transportRequest} is your task. Supply its parent workbench request number from SE09/SE10.`);
      }
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_DETAILS', 'SAP did not return a workbench request.');
    }
    const status = String(details?.['tm:status'] ?? '').trim().toUpperCase();
    if (status === 'R' || status.includes('RELEASE')) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION', `Transport ${transportRequest} is already released.`);
    }
    if (!allowedStatuses.includes(status) && !(userWorkbenchTree && !status)) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_DETAILS', `SAP did not prove transport ${transportRequest} is unreleased and modifiable.`);
    }
    if (userWorkbenchTree) {
      for (const request of treeResponse.matchingRequests) {
        if (request.released || request.status === 'R' || request.status.includes('RELEASE')) {
          throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION', `Transport ${transportRequest} is already released.`);
        }
        if (request.number !== transportRequest || !allowedStatuses.includes(request.status)
          || (request.type && String(request.type).trim().toUpperCase() !== 'K')) {
          throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_DETAILS', 'The user request tree contains incompatible transport details.');
        }
      }
    }
  } catch (error) {
    if (error instanceof SafeAbapError && error.code === 'POLICY_DENIED') throw error;
    if (!routeUnavailable(error)) {
      const failure = previewDiagnosticError(error, error instanceof SafeAbapError ? error.stage as 'CTS_DETAILS' | 'CTS_VALIDATION' : 'CTS_DETAILS', {
        operation: 'Existing-request state validation', objectName: transportRequest,
        endpoint: '/sap/bc/adt/cts/transportrequests'
      }, 'TRANSPORT_INVALID');
      if (error instanceof SafeAbapError) failure.message = `${error.message} ${failure.message}`;
      throw failure;
    }
    if (!client.runQuery) {
      throw previewDiagnosticError(error, 'CTS_DETAILS', {
        operation: 'Existing-request state validation', objectName: transportRequest,
        endpoint: '/sap/bc/adt/cts/transportrequests'
      }, 'TRANSPORT_INVALID');
    }
    compatibilityRequired = true;
  }
  return compatibilityRequired;
}

/** A 404 can mean a missing target/request, so it never enables fallback. */
function routeUnavailable(error: unknown): boolean {
  const diagnostic = backendDiagnostic(error);
  return diagnostic.category === 'URI_MAPPING_MISSING'
    || (diagnostic.category === 'HTTP_ERROR' && diagnostic.httpStatus === 501);
}

function evidenceMissing(reason: string, diagnostic?: ReturnType<typeof backendDiagnostic>): SafeAbapError {
  return new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
    `Existing-request compatibility evidence is insufficient (${reason}). ${GUIDANCE}`,
    { compatibilityEvidence: { channel: 'CURRENT_USER_TASK', reason, ...(diagnostic ? { diagnostic } : {}) } });
}

/** Require real columns, including an explicitly empty OBJFUNC. Missing values are unknown. */
function column(row: Record<string, unknown>, name: string): string | undefined {
  const key = Object.keys(row).find(value => value.toUpperCase().split(/[.~]/).pop() === name);
  return key === undefined || row[key] === null || row[key] === undefined ? undefined : String(row[key]).trim().toUpperCase();
}

/**
 * datapreview omits initial cell values. Only these blank-filtered SQL columns may
 * be reconstructed, and only when the returned projected schema confirms them.
 */
function initialColumn(result: TransportQueryResult, row: Record<string, unknown>, name: string): string | undefined {
  const value = column(row, name);
  if (value !== undefined) return value;
  return result.columns?.some(item => item.name.toUpperCase().split(/[.~]/).pop() === name) ? '' : undefined;
}

async function readTaskEvidence(
  client: Pick<ExistingTransportClient, 'runQuery'>,
  target: ExistingTransportTarget,
  transportRequest: string,
  sapUser: string,
  parallelReads = false
): Promise<ExistingTransportEvidence> {
  const r3trType = R3TR_TYPES[target.objectType];
  const packageName = String(target.packageName ?? '').trim().toUpperCase();
  const objectName = target.objectName.toUpperCase();
  const user = sapUser.trim().toUpperCase();
  if (!target.exists || !r3trType) throw evidenceMissing('EXACT_EXISTING_R3TR_OBJECT_REQUIRED');
  if (!/^(?:\/[A-Z0-9_]+\/)?[A-Z][A-Z0-9_]*$/.test(packageName)
    || !/^(?:\/[A-Z0-9_]+\/)?[A-Z][A-Z0-9_]*$/.test(objectName)
    || !user || user.length > 12 || /[\u0000-\u001f\u007f]/.test(user)) {
    throw evidenceMissing('RESOLVED_PACKAGE_OBJECT_AND_CURRENT_USER_REQUIRED');
  }
  const runner = client.runQuery?.bind(client);
  if (!runner) throw evidenceMissing('READ_ONLY_SQL_UNAVAILABLE');
  const request = quoteSqlToken(assertTrkorrToken(transportRequest));
  const type = quoteSqlToken(r3trType);
  const name = quoteSqlToken(objectName);
  const legacyProgram = target.basisRelease === 751 && r3trType === 'PROG'
    && target.checkUri.toLowerCase() === `/sap/bc/adt/programs/programs/${encodeURIComponent(objectName.toLowerCase())}/source/main`;
  if (legacyProgram && objectName.length > 40) throw evidenceMissing('EXACT_PROGRAM_MAIN_SOURCE_REQUIRED');
  try {
    const readHeader = () => runner(
      `SELECT trkorr, strkorr, trstatus, trfunction, as4user FROM e070 WHERE trkorr = ${request}${legacyProgram ? '' : " AND strkorr = ''"}`, 3, true
    );
    const readDirectory = () => runner(
      `SELECT pgmid, object, obj_name, devclass FROM tadir WHERE pgmid = 'R3TR' AND object = ${type} AND obj_name = ${name}`, 3, true
    );
    const readTasks = () => runner(
      `SELECT trkorr, strkorr, trstatus, trfunction, as4user FROM e070 WHERE strkorr = ${request} AND as4user = ${quoteSqlToken(user)}`, 101, true
    );
    const wave = parallelReads ? await mapReadOperations([readHeader, readDirectory, readTasks], read => read(), true) : undefined;
    const headerResult = wave ? wave[0] : await readHeader();
    const headers = headerResult.values;
    const parentRequest = headers?.length === 1 ? column(headers[0], 'STRKORR') : undefined;
    if (legacyProgram && headers?.length === 1 && column(headers[0], 'TRKORR') === transportRequest
      && column(headers[0], 'TRSTATUS') === 'D' && column(headers[0], 'TRFUNCTION') === 'S'
      && column(headers[0], 'AS4USER') === user && parentRequest !== transportRequest
      && parentRequest && /^[A-Z0-9]{10}$/.test(parentRequest)) {
      const parentResult = await runner(
        `SELECT trkorr, strkorr, trstatus, trfunction FROM e070 WHERE trkorr = ${quoteSqlToken(parentRequest)} AND strkorr = ''`, 3, true
      );
      const parents = parentResult.values;
      if (parents?.length === 1 && column(parents[0], 'TRKORR') === parentRequest
        && initialColumn(parentResult, parents[0], 'STRKORR') === ''
        && column(parents[0], 'TRSTATUS') === 'D' && column(parents[0], 'TRFUNCTION') === 'K') {
        throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
          `Transport ${transportRequest} is your task under workbench request ${parentRequest}. Supply the parent request number and create a fresh preview.`,
          { compatibilityEvidence: { channel: 'CURRENT_USER_TASK', reason: 'TASK_NUMBER_SUPPLIED', transportRequest: parentRequest, task: transportRequest } });
      }
    }
    if (!headers || headers.length !== 1
      || column(headers[0], 'TRKORR') !== transportRequest
      || initialColumn(headerResult, headers[0], 'STRKORR') !== ''
      || column(headers[0], 'TRSTATUS') !== 'D'
      || column(headers[0], 'TRFUNCTION') !== 'K') {
      throw evidenceMissing('EXACT_MODIFIABLE_WORKBENCH_REQUEST_REQUIRED');
    }
    const directory = (wave ? wave[1] : await readDirectory()).values;
    if (!directory || directory.length !== 1
      || column(directory[0], 'PGMID') !== 'R3TR'
      || column(directory[0], 'OBJECT') !== r3trType
      || column(directory[0], 'OBJ_NAME') !== objectName
      || column(directory[0], 'DEVCLASS') !== packageName) {
      throw evidenceMissing('EXACT_OBJECT_PACKAGE_MEMBERSHIP_REQUIRED');
    }
    const tasks = (wave ? wave[2] : await readTasks()).values;
    if (!tasks || tasks.length >= 101) throw evidenceMissing('COMPLETE_CURRENT_USER_TASK_LIST_REQUIRED');
    const eligible = tasks.filter(row => column(row, 'STRKORR') === transportRequest
      && column(row, 'AS4USER') === user && column(row, 'TRSTATUS') === 'D' && column(row, 'TRFUNCTION') === 'S')
      .map(row => column(row, 'TRKORR'))
      .filter((value): value is string => value !== undefined && /^[A-Z0-9]{10}$/.test(value) && value !== transportRequest);
    if (!eligible.length) throw evidenceMissing('MODIFIABLE_CURRENT_USER_WORKBENCH_TASK_REQUIRED');
    const entryResults: TransportQueryResult[] = [];
    if (legacyProgram) {
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE pgmid = 'R3TR' AND object = 'PROG' AND obj_name = ${name} AND objfunc = '' AND lockflag = 'X'`, 101, true
      ));
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE pgmid = 'LIMU' AND object = 'REPS' AND obj_name = ${name} AND objfunc = '' AND lockflag = 'X'`, 101, true
      ));
    } else {
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE trkorr IN (${eligible.map(quoteSqlToken).join(', ')}) AND pgmid = 'R3TR' AND object = ${type} AND obj_name = ${name} AND objfunc = '' AND lockflag = 'X'`, 101, true
      ));
    }
    if (entryResults.some(result => !result.values || result.values.length >= 101)) {
      throw evidenceMissing('COMPLETE_EXACT_TASK_REGISTRATION_REQUIRED');
    }
    const entries = entryResults.flatMap((result, index) => result.values!.map(row => ({ row, result, limu: legacyProgram && index === 1 })));
    // Historical neutral rows survive object deletion. Only a live X lock is evidence.
    const registered = entries.filter(({ row, result, limu }) => {
      const objectFunction = initialColumn(result, row, 'OBJFUNC');
      return eligible.includes(column(row, 'TRKORR') ?? '')
        && column(row, 'PGMID') === (limu ? 'LIMU' : 'R3TR') && column(row, 'OBJECT') === (limu ? 'REPS' : r3trType)
        && column(row, 'OBJ_NAME') === objectName && column(row, 'LOCKFLAG') === 'X'
        && (objectFunction === '' || (limu && objectFunction === undefined));
    });
    const taskNumbers = new Set(registered.map(({ row }) => column(row, 'TRKORR')));
    if (registered.length !== entries.length || taskNumbers.size !== 1) {
      throw evidenceMissing('UNIQUE_NONDELETION_LOCKED_OBJECT_IN_CURRENT_USER_TASK_REQUIRED');
    }
    return { channel: 'CURRENT_USER_TASK', transportRequest, task: [...taskNumbers][0],
      ...(registered.every(({ row }) => column(row, 'PGMID') === 'LIMU') ? { registrationKind: 'LIMU_REPS' as const } : {}) };
  } catch (error) {
    if (error instanceof SafeAbapError) throw error;
    throw evidenceMissing('READ_ONLY_EVIDENCE_QUERY_FAILED', backendDiagnostic(error));
  }
}

export async function revalidateExistingTransportTask(
  client: ExistingTransportClient,
  target: ExistingTransportTarget,
  evidence: ExistingTransportEvidence,
  sapUser: string,
  parallelReads = false
): Promise<void> {
  if (evidence.channel !== 'CURRENT_USER_TASK') return;
  const current = await readTaskEvidence(client, target, evidence.transportRequest, sapUser, parallelReads);
  assertTransportEvidenceUnchanged(evidence, current);
}

/** Post-write proof stays scoped to the task established before the first write. */
export async function verifyExistingTransportRegistration(
  client: ExistingTransportClient,
  target: ExistingTransportTarget,
  evidence: ExistingTransportEvidence,
  sapUser: string,
  parallelReads = false
): Promise<void> {
  if (evidence.channel !== 'CURRENT_USER_TASK') return;
  try {
    await revalidateExistingTransportTask(client, target, evidence, sapUser, parallelReads);
  } catch (error) {
    throw new SafeAbapError('TRANSPORT_REGISTRATION_UNKNOWN', 'transport-registration',
      `Source was written but registration under the validated current-user task could not be verified. ${GUIDANCE}`,
      { transportRequest: evidence.transportRequest, task: evidence.task,
        ...(error instanceof SafeAbapError ? error.details : {}) });
  }
}
