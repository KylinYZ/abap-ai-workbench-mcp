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
  /** BASIS 751 import object-root preflight with exact response identity validation. */
  importObjectRoot?: boolean;
  /** Import-only: CTS explicitly listed the request for the exact target package. */
  importCreatePackageConfirmed?: boolean;
  /** Import package-anchor checks need independent proof for every existing update. */
  importExistingUpdate?: boolean;
  /** Successful package availability permits a proven, currently unregistered update. */
  importUpdatePackageConfirmed?: boolean;
}

export interface ExistingTransportEvidence {
  channel: 'ADT' | 'CURRENT_USER_TASK';
  transportRequest: string;
  task?: string;
  /** 751 preview accepted this exact unclassified task. Readback must prove S. */
  taskType?: 'X';
  registrationKind?: 'LIMU_REPS';
  reason?: 'NEW_OBJECT_CREATE' | 'UNREGISTERED_OBJECT_UPDATE';
  registrationReadback?: 'CURRENT_USER_TASK_PROVEN';
}

export function assertTransportEvidenceUnchanged(
  previous: ExistingTransportEvidence | undefined,
  current: ExistingTransportEvidence
): void {
  if (previous && (previous.channel !== current.channel
    || previous.task !== current.task || previous.transportRequest !== current.transportRequest
    || previous.registrationKind !== current.registrationKind || previous.reason !== current.reason
    || previous.taskType !== current.taskType)) {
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
  const { compatibilityRequired, creationEvidenceRequired, packageConfirmed } =
    await validateAvailability(client, target, transportRequest, sapUser, allowedStatuses, assertPackage);
  if (!compatibilityRequired && !creationEvidenceRequired && !target.importExistingUpdate) return { channel: 'ADT', transportRequest };
  if (target.importExistingUpdate) target = { ...target, importUpdatePackageConfirmed: packageConfirmed && !compatibilityRequired };
  if (creationEvidenceRequired) target = { ...target, importCreatePackageConfirmed: true };
  return readTaskEvidence(client, target, transportRequest, sapUser, parallelReads);
}

/** Package batches retain their shared check. Import roots are checked individually. */
export async function validateExistingTransportBatch(
  client: ExistingTransportClient,
  targets: ExistingTransportTarget[],
  transportRequest: string,
  sapUser: string,
  assertPackage: (packageName?: string) => unknown,
  parallelReads = false
): Promise<ExistingTransportEvidence[]> {
  if (!targets.length) return [];
  const objectRoots = targets.every(usesImportObjectRoot);
  if (targets.some(target => target.packageName !== targets[0].packageName
    || (!objectRoots && target.checkUri !== targets[0].checkUri))) {
    throw evidenceMissing('ONE_EXACT_PACKAGE_REFERENCE_REQUIRED');
  }
  if (objectRoots) {
    const evidence: ExistingTransportEvidence[] = [];
    for (const target of targets) {
      evidence.push(await validateExistingTransport(client, target, transportRequest, sapUser, ['D'], assertPackage, parallelReads));
    }
    if (targets.length > 1 && evidence.some(item => item.reason === 'NEW_OBJECT_CREATE' && item.taskType === 'X')) {
      throw evidenceMissing('SINGLE_NEW_PROGRAM_X_TASK_REQUIRED');
    }
    return evidence;
  }
  const creationTarget = targets.find(requiresCreationEvidence);
  const { compatibilityRequired, creationEvidenceRequired, packageConfirmed } =
    await validateAvailability(client, creationTarget ?? targets[0], transportRequest, sapUser, ['D'], assertPackage);
  if (!compatibilityRequired && !creationEvidenceRequired && !targets.some(target => target.importExistingUpdate)) {
    return targets.map(() => ({ channel: 'ADT', transportRequest }));
  }
  if (!client.runQuery) throw evidenceMissing('READ_ONLY_SQL_UNAVAILABLE');
  const snapshot = new Map<string, Promise<TransportQueryResult>>();
  const queryClient = {
    runQuery(sql: string, limit?: number, decode?: boolean): Promise<TransportQueryResult> {
      if (!snapshot.has(sql)) snapshot.set(sql, client.runQuery!.call(client, sql, limit, decode));
      return snapshot.get(sql)!;
    }
  };
  const result: ExistingTransportEvidence[] = [];
  for (const target of targets) {
    if (!compatibilityRequired && !requiresCreationEvidence(target) && !target.importExistingUpdate) {
      result.push({ channel: 'ADT', transportRequest });
      continue;
    }
    result.push(await readTaskEvidence(queryClient, {
      ...target, importCreatePackageConfirmed: packageConfirmed,
      importUpdatePackageConfirmed: target.importExistingUpdate && packageConfirmed && !compatibilityRequired
    }, transportRequest, sapUser, parallelReads));
  }
  // A first create classifies X→S and would invalidate later frozen X entries.
  // Multi-object import needs a separate, proven transition protocol.
  if (targets.length > 1 && result.some(evidence => evidence.reason === 'NEW_OBJECT_CREATE' && evidence.taskType === 'X')) {
    throw evidenceMissing('SINGLE_NEW_PROGRAM_X_TASK_REQUIRED');
  }
  return result;
}

async function validateAvailability(
  client: ExistingTransportClient,
  target: ExistingTransportTarget,
  transportRequest: string,
  sapUser: string,
  allowedStatuses: readonly string[],
  assertPackage?: (packageName?: string) => unknown
): Promise<{ compatibilityRequired: boolean; packageConfirmed: boolean; creationEvidenceRequired: boolean }> {
  let compatibilityRequired = usesImportObjectRoot(target);
  let packageConfirmed = false;
  const creationEvidenceRequired = requiresCreationEvidence(target);
  try {
    const info = await client.transportInfo(target.checkUri, target.packageName, 'I');
    if (!info || typeof info !== 'object') {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_PREFLIGHT', 'SAP returned no transport availability metadata.');
    }
    if (usesImportObjectRoot(target)) {
      const objectType = R3TR_TYPES[target.objectType];
      const root = importObjectRoot(target);
      const programSource = objectType === 'PROG' && info.PGMID === 'LIMU' && info.OBJECT === 'REPS';
      if (!root || target.checkUri !== root || info.URI !== root || info.RESULT !== 'S'
        || info.OBJECTNAME !== target.objectName
        || !(programSource || (info.PGMID === 'R3TR' && info.OBJECT === objectType))
        || info.DEVCLASS !== target.packageName || info.TADIRDEVC !== target.packageName) {
        throw evidenceMissing('EXACT_IMPORT_OBJECT_AND_PACKAGE_REQUIRED');
      }
    }
    // Existing updates retain their resolved-package policy check. Creation needs
    // an independent package identity from SAP before that policy can run.
    const packageName = String(info.DEVCLASS ?? '').trim().toUpperCase();
    if (creationEvidenceRequired && (!packageName || packageName !== target.packageName?.trim().toUpperCase())) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
        'SAP did not return the exact target package for a new object.');
    }
    assertPackage?.(creationEvidenceRequired ? packageName : info.DEVCLASS || target.packageName);
    if (info.MESSAGES?.some(message => ['E', 'A', 'X', 'ERROR', 'ABORT'].includes(String(message.SEVERITY).toUpperCase()))) {
      throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION', 'SAP rejected transport availability for the target object.');
    }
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
    packageConfirmed = Boolean(packageName && packageName === target.packageName?.toUpperCase());
  } catch (error) {
    if (error instanceof SafeAbapError && error.code === 'POLICY_DENIED') throw error;
    // Exact root identity is a deterministic contract check, not a transport failure.
    if (error instanceof SafeAbapError
      && (error.details?.compatibilityEvidence as { reason?: string } | undefined)?.reason
        === 'EXACT_IMPORT_OBJECT_AND_PACKAGE_REQUIRED') throw error;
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
    if (creationEvidenceRequired) {
      throw evidenceMissing('NEW_OBJECT_PACKAGE_APPLICABILITY_REQUIRED');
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
    if ((compatibilityRequired || creationEvidenceRequired) && requestType && requestType !== 'K') {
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
  return { compatibilityRequired, packageConfirmed, creationEvidenceRequired: creationEvidenceRequired && packageConfirmed };
}

function requiresCreationEvidence(target: ExistingTransportTarget): boolean {
  return !target.exists && target.basisRelease === 751 && ['PROG', 'CLAS'].includes(target.objectType)
    && (usesImportObjectRoot(target) ? target.checkUri === importObjectRoot(target)
      : target.checkUri.toLowerCase() === `/sap/bc/adt/packages/${encodeURIComponent(String(target.packageName ?? '').trim().toLowerCase())}`);
}

function usesImportObjectRoot(target: ExistingTransportTarget): boolean {
  return target.basisRelease === 751 && target.importObjectRoot === true;
}

function importObjectRoot(target: ExistingTransportTarget): string | undefined {
  const name = encodeURIComponent(target.objectName.toLowerCase());
  switch (R3TR_TYPES[target.objectType]) {
    case 'CLAS': return `/sap/bc/adt/oo/classes/${name}`;
    case 'PROG': return `/sap/bc/adt/programs/programs/${name}`;
    case 'INTF': return `/sap/bc/adt/oo/interfaces/${name}`;
  }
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

/** An empty values array proves absence only with the actual projected schema. */
function assertExactLookup(result: TransportQueryResult, fields: string[], limit: number): void {
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.values)
    || result.values.length >= limit
    || !fields.every(field => result.columns!.some(item => item && typeof item.name === 'string'
      && item.name.toUpperCase().split(/[.~]/).pop() === field))
    || result.values.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw evidenceMissing('COMPLETE_EXACT_LOOKUP_REQUIRED');
  }
}

async function readTaskEvidence(
  client: Pick<ExistingTransportClient, 'runQuery'>,
  target: ExistingTransportTarget,
  transportRequest: string,
  sapUser: string,
  parallelReads = false,
  requireCreationRegistration = false,
  requireClassifiedTask = false
): Promise<ExistingTransportEvidence> {
  const r3trType = R3TR_TYPES[target.objectType];
  const packageName = String(target.packageName ?? '').trim().toUpperCase();
  const objectName = target.objectName.toUpperCase();
  const user = sapUser.trim().toUpperCase();
  const newImport = !target.exists && target.basisRelease === 751 && target.importCreatePackageConfirmed
    && ['PROG', 'CLAS'].includes(target.objectType)
    && (usesImportObjectRoot(target) ? target.checkUri === importObjectRoot(target)
      : target.checkUri.toLowerCase() === `/sap/bc/adt/packages/${encodeURIComponent(packageName.toLowerCase())}`);
  if ((!target.exists && !newImport) || !r3trType) throw evidenceMissing('EXACT_EXISTING_R3TR_OBJECT_REQUIRED');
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
    && (usesImportObjectRoot(target) ? target.checkUri === importObjectRoot(target)
      : target.checkUri.toLowerCase() === `/sap/bc/adt/programs/programs/${encodeURIComponent(objectName.toLowerCase())}/source/main`);
  const importUpdate = target.importExistingUpdate === true && target.exists;
  const globalProgram = legacyProgram || (importUpdate && r3trType === 'PROG');
  if (requireClassifiedTask && !legacyProgram) throw evidenceMissing('EXACT_751_PROGRAM_MAIN_SOURCE_REQUIRED');
  if (legacyProgram && objectName.length > 40) throw evidenceMissing('EXACT_PROGRAM_MAIN_SOURCE_REQUIRED');
  try {
    const readHeader = () => runner(
      `SELECT trkorr, strkorr, trstatus, trfunction, as4user FROM e070 WHERE trkorr = ${request}${legacyProgram ? '' : " AND strkorr = ''"}`, 3, true
    );
    const readDirectory = () => runner(
      `SELECT pgmid, object, obj_name, devclass${importUpdate ? ', delflag' : ''} FROM tadir WHERE pgmid = 'R3TR' AND object = ${type} AND obj_name = ${name}${importUpdate ? " AND delflag = ' '" : ''}`, 3, true
    );
    const readTasks = () => runner(
      `SELECT trkorr, strkorr, trstatus, trfunction, as4user FROM e070 WHERE strkorr = ${request} AND as4user = ${quoteSqlToken(user)}`, 101, true
    );
    const wave = parallelReads ? await mapReadOperations([readHeader, readDirectory, readTasks], read => read(), true) : undefined;
    const headerResult = wave ? wave[0] : await readHeader();
    if (importUpdate) assertExactLookup(headerResult, ['TRKORR', 'STRKORR', 'TRSTATUS', 'TRFUNCTION', 'AS4USER'], 3);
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
    const directoryResult = wave ? wave[1] : await readDirectory();
    if (importUpdate) assertExactLookup(directoryResult, ['PGMID', 'OBJECT', 'OBJ_NAME', 'DEVCLASS', 'DELFLAG'], 3);
    const directory = directoryResult.values;
    if ((newImport || requireCreationRegistration) && column(headers[0], 'AS4USER') !== user) {
      throw evidenceMissing('CURRENT_USER_OWNED_REQUEST_REQUIRED');
    }
    if (newImport) {
      if (directory?.some(row => column(row, 'PGMID') === 'R3TR'
        && column(row, 'OBJECT') === r3trType && column(row, 'OBJ_NAME') === objectName)) {
        const reason = 'EXACT_NEW_OBJECT_ABSENCE_REQUIRED';
        throw new SafeAbapError('TRANSPORT_INVALID', 'CTS_VALIDATION',
          `ZIP import cannot create ${objectName} while TADIR contains R3TR ${r3trType} ${objectName}. Verify the entry in SAP before creating a fresh preview.`,
          { compatibilityEvidence: { channel: 'CURRENT_USER_TASK', reason, objectType: r3trType, objectName } });
      }
      if (!directory || directory.length !== 0) throw evidenceMissing('EXACT_NEW_OBJECT_ABSENCE_REQUIRED');
    } else if (!directory || directory.length !== 1
      || column(directory[0], 'PGMID') !== 'R3TR'
      || column(directory[0], 'OBJECT') !== r3trType
      || column(directory[0], 'OBJ_NAME') !== objectName
      || column(directory[0], 'DEVCLASS') !== packageName
      || (importUpdate && initialColumn(directoryResult, directory[0], 'DELFLAG') !== '')) {
      throw evidenceMissing('EXACT_OBJECT_PACKAGE_MEMBERSHIP_REQUIRED');
    }
    const taskResult = wave ? wave[2] : await readTasks();
    if (importUpdate) assertExactLookup(taskResult, ['TRKORR', 'STRKORR', 'TRSTATUS', 'TRFUNCTION', 'AS4USER'], 101);
    const tasks = taskResult.values;
    if (!tasks || tasks.length >= 101) throw evidenceMissing('COMPLETE_CURRENT_USER_TASK_LIST_REQUIRED');
    // ED1 751 evidence proves server-side X→S for program writes. Existing edits
    // still need their exact locked registration below, including for X tasks.
    const allowUnclassifiedTask = legacyProgram || (newImport && r3trType === 'PROG')
      || requireClassifiedTask || requireCreationRegistration;
    const eligibleRows = tasks.filter(row => column(row, 'STRKORR') === transportRequest
      && column(row, 'AS4USER') === user && column(row, 'TRSTATUS') === 'D'
      && (column(row, 'TRFUNCTION') === 'S' || (allowUnclassifiedTask && column(row, 'TRFUNCTION') === 'X')));
    const eligible = eligibleRows
      .map(row => column(row, 'TRKORR'))
      .filter((value): value is string => value !== undefined && /^[A-Z0-9]{10}$/.test(value) && value !== transportRequest);
    if (!eligible.length) throw evidenceMissing('MODIFIABLE_CURRENT_USER_WORKBENCH_TASK_REQUIRED');
    const unclassifiedTask = eligibleRows.some(row => column(row, 'TRFUNCTION') === 'X');
    if ((newImport || requireCreationRegistration || requireClassifiedTask || unclassifiedTask)
      && (eligible.length !== 1 || eligibleRows.length !== 1)) {
      throw evidenceMissing('UNIQUE_MODIFIABLE_CURRENT_USER_WORKBENCH_TASK_REQUIRED');
    }
    if (unclassifiedTask && (requireClassifiedTask || requireCreationRegistration)) {
      throw evidenceMissing('CLASSIFIED_CURRENT_USER_WORKBENCH_TASK_REQUIRED');
    }
    if (newImport) {
      return { channel: 'CURRENT_USER_TASK', transportRequest, task: eligible[0], reason: 'NEW_OBJECT_CREATE',
        ...(unclassifiedTask ? { taskType: 'X' as const } : {}) };
    }
    const entryResults: TransportQueryResult[] = [];
    if (globalProgram) {
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE pgmid = 'R3TR' AND object = 'PROG' AND obj_name = ${name}${legacyProgram ? " AND objfunc = ''" : ''} AND lockflag = 'X'`, 101, true
      ));
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE pgmid = 'LIMU' AND object = 'REPS' AND obj_name = ${name}${legacyProgram ? " AND objfunc = ''" : ''} AND lockflag = 'X'`, 101, true
      ));
    } else if (importUpdate) {
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE pgmid = 'R3TR' AND object = ${type} AND obj_name = ${name} AND lockflag = 'X'`, 101, true
      ));
    } else {
      entryResults.push(await runner(
        `SELECT trkorr, pgmid, object, obj_name, objfunc, lockflag FROM e071 WHERE trkorr IN (${eligible.map(quoteSqlToken).join(', ')}) AND pgmid = 'R3TR' AND object = ${type} AND obj_name = ${name} AND objfunc = '' AND lockflag = 'X'`, 101, true
      ));
    }
    if (importUpdate) {
      for (const result of entryResults) {
        assertExactLookup(result, ['TRKORR', 'PGMID', 'OBJECT', 'OBJ_NAME', 'OBJFUNC', 'LOCKFLAG'], 101);
      }
      if (entryResults.every(result => result.values!.length === 0) && target.importUpdatePackageConfirmed) {
        if (eligible.length !== 1 || eligibleRows.length !== 1) {
          throw evidenceMissing('UNIQUE_MODIFIABLE_CURRENT_USER_WORKBENCH_TASK_REQUIRED');
        }
        return { channel: 'CURRENT_USER_TASK', transportRequest, task: eligible[0], reason: 'UNREGISTERED_OBJECT_UPDATE' };
      }
    }
    if (entryResults.some(result => !result.values || result.values.length >= 101)) {
      throw evidenceMissing('COMPLETE_EXACT_TASK_REGISTRATION_REQUIRED');
    }
    const entries = entryResults.flatMap((result, index) => result.values!.map(row => ({ row, result, limu: globalProgram && index === 1 })));
    // Historical neutral rows survive object deletion. Only a live X lock is evidence.
    const registered = entries.filter(({ row, result, limu }) => {
      const objectFunction = initialColumn(result, row, 'OBJFUNC');
      return eligible.includes(column(row, 'TRKORR') ?? '')
        && column(row, 'PGMID') === (limu ? 'LIMU' : 'R3TR') && column(row, 'OBJECT') === (limu ? 'REPS' : r3trType)
        && column(row, 'OBJ_NAME') === objectName && column(row, 'LOCKFLAG') === 'X'
        && (objectFunction === '' || (legacyProgram && limu && objectFunction === undefined));
    });
    const taskNumbers = new Set(registered.map(({ row }) => column(row, 'TRKORR')));
    if (registered.length !== entries.length || taskNumbers.size !== 1) {
      throw evidenceMissing('UNIQUE_NONDELETION_LOCKED_OBJECT_IN_CURRENT_USER_TASK_REQUIRED');
    }
    return { channel: 'CURRENT_USER_TASK', transportRequest, task: [...taskNumbers][0],
      ...(unclassifiedTask ? { taskType: 'X' as const } : {}),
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
  const current = await readTaskEvidence(client, {
    ...target, importCreatePackageConfirmed: evidence.reason === 'NEW_OBJECT_CREATE',
    importUpdatePackageConfirmed: evidence.reason === 'UNREGISTERED_OBJECT_UPDATE'
  }, evidence.transportRequest, sapUser, parallelReads);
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
    if (evidence.reason === 'NEW_OBJECT_CREATE') {
      const registered = await readTaskEvidence(client, { ...target, exists: true }, evidence.transportRequest, sapUser, parallelReads, true);
      // Creation has no registration baseline. Pin the task while recording the
      // first proven R3TR/REPS shape after the write.
      assertTransportEvidenceUnchanged({ ...evidence, reason: undefined, taskType: undefined,
        registrationKind: registered.registrationKind }, registered);
    } else {
      const registered = await readTaskEvidence(client, { ...target, importUpdatePackageConfirmed: false }, evidence.transportRequest, sapUser, parallelReads, false, evidence.taskType === 'X');
      // Successful readback consumes the preview's X marker only when the same
      // task is now classified S. A remaining X remains an unknown write outcome.
      assertTransportEvidenceUnchanged({ ...evidence, taskType: undefined,
        ...(evidence.reason === 'UNREGISTERED_OBJECT_UPDATE' ? { reason: undefined, registrationKind: registered.registrationKind } : {}) }, registered);
    }
  } catch (error) {
    throw new SafeAbapError('TRANSPORT_REGISTRATION_UNKNOWN', 'transport-registration',
      `Source was written but registration under the validated current-user task could not be verified. ${GUIDANCE}`,
      { transportRequest: evidence.transportRequest, task: evidence.task,
        ...(error instanceof SafeAbapError ? error.details : {}) });
  }
}
