import type { ADTClient } from '../../adt/index.js';
import { assertAdvancedMutationAllowed, assertAllowedKeys, assertBoundedJson, stableHash } from '../advancedWorkflowTools.js';
import { SafeAbapError } from '../errors.js';
import { backendDiagnostic } from '../PreviewDiagnostics.js';
import { SafetyPolicy } from '../SafetyPolicy.js';
import { buildDdicStructureDdl, type DatabaseTableFieldInput } from '../tableDefinition.js';

export type TableAppendReadClient = Pick<ADTClient, 'searchObject' | 'transportInfo' | 'transportDetails' | 'getDataElementProperties'>
  & Partial<Pick<ADTClient, 'readControlledTable' | 'readControlledTableSource' | 'readControlledTableSettings'>>;

interface PrecheckIssue {
  code: string;
  stage: string;
  message: string;
  diagnostic?: ReturnType<typeof backendDiagnostic>;
}

export interface TableAppendPrecheckResult {
  status: 'unsupported';
  operationKind: 'APPEND_DATABASE_TABLE_FIELDS';
  confirmationRequired: false;
  executable: false;
  blocked: true;
  target: { objectName: string; transportRequest: string };
  requestedFields: DatabaseTableFieldInput[];
  evidence: Record<string, unknown>;
  blockers: PrecheckIssue[];
  requiredEvidence: string[];
  nextStep: string;
}

interface SourceField {
  name: string;
  key: boolean;
  type: string;
  notNull: boolean;
}

const REQUIRED_EVIDENCE = [
  'Target DEV release/SP, existing-table ADT write media type/schema, lock resource, transport registration and activation contract.',
  'Separate verification of direct field append and independent Append Structure on the target release.',
  'Active field order/key and complete technical settings before and after activation, including conversion requirements.',
  'Dedicated DEV table containing sample records, original data preservation, new-field initial/null semantics and repeated execution.',
  'Data-preserving recovery procedure after applications have populated the appended fields.'
];

export class DatabaseTableAppendPrecheck {
  constructor(private readonly client: TableAppendReadClient, private readonly policy: SafetyPolicy) {}

  async precheck(args: Record<string, unknown>): Promise<TableAppendPrecheckResult> {
    assertAllowedKeys(args, ['operation'], 'table append request');
    assertAllowedKeys(args.operation, ['kind', 'objectName', 'transportRequest', 'fields'], 'table append operation');
    const operation = args.operation;
    if (operation.kind !== 'APPEND_DATABASE_TABLE_FIELDS') throw invalid('Unsupported table append operation kind.');
    const objectName = identifier(operation.objectName, 16, 'table name');
    assertAdvancedMutationAllowed(this.policy, objectName);
    if (!/^[ZY]/.test(objectName)) throw invalid('Table append precheck requires a customer Z/Y table.');
    const transportRequest = this.policy.assertTransportFormat(String(operation.transportRequest || ''));
    const fields = parseFields(operation.fields);
    const blockers: PrecheckIssue[] = [{
      code: 'TABLE_APPEND_WRITE_CONTRACT_UNVERIFIED', stage: 'CAPABILITY',
      message: 'Existing-table append and conversion/data-preservation contracts require target-system evidence.'
    }];
    const evidence: Record<string, unknown> = {
      dataPreservation: 'unverified', conversionRequired: 'unknown',
      directAppend: 'unverified', appendStructure: 'unverified'
    };
    const read = async <Result>(stage: string, operation: () => Promise<Result>): Promise<Result | undefined> => {
      try {
        return await operation();
      } catch (error) {
        blockers.push({
          code: 'READ_EVIDENCE_UNAVAILABLE', stage,
          message: 'Read-only evidence could not be obtained. Review the ADT capability and display authorization on the target system.',
          diagnostic: backendDiagnostic(error)
        });
        return undefined;
      }
    };
    const matches = await read('RESOLVE_TABLE', () => this.client.searchObject(objectName, 'TABL/DT', 50));
    const exact = matches?.filter(match => match['adtcore:name'].toUpperCase() === objectName && match['adtcore:type'] === 'TABL/DT');
    const target = exact?.length === 1 ? exact[0] : undefined;
    const expectedUrl = `/sap/bc/adt/ddic/tables/${objectName.toLowerCase()}`;
    if (!target || target['adtcore:uri'] !== expectedUrl) {
      blockers.push({ code: 'TABLE_IDENTITY_UNPROVEN', stage: 'RESOLVE_TABLE', message: 'Expected one exact TABL/DT object with its canonical ADT URL.' });
    } else {
      const packageName = String(target['adtcore:packageName'] || '').toUpperCase();
      evidence.repository = { objectType: 'TABL/DT', objectName, packageName };
      if (!packageName || packageName.startsWith('$')) {
        blockers.push({ code: 'PACKAGE_UNSUPPORTED', stage: 'PACKAGE', message: 'A proven transportable package is required.' });
      } else {
        const info = await read('TRANSPORT_INFO', () => this.client.transportInfo(expectedUrl, packageName, 'I'));
        const details = await read('TRANSPORT_DETAILS', () => this.client.transportDetails(transportRequest));
        const available = [
          ...(info?.TRANSPORTS || []).map(item => item.TRKORR),
          info?.LOCKS?.HEADER?.TRKORR,
          ...(info?.LOCKS?.TASKS || []).map(item => item.TRKORR)
        ].includes(transportRequest);
        const packageMatches = info?.DEVCLASS === packageName;
        const status = details?.['tm:status'];
        evidence.transport = { request: transportRequest, available, packageMatches, status: status || 'unknown' };
        if (!available || !packageMatches || status !== 'D') {
          blockers.push({ code: 'TRANSPORT_UNPROVEN', stage: 'TRANSPORT', message: 'The requested transport must be available for the exact package and have status D.' });
        }
      }

      if (this.client.readControlledTable) {
        const metadata = await read('ACTIVE_DEFINITION', () => this.client.readControlledTable!(objectName, 'active'));
        if (metadata) {
          evidence.activeDefinition = { ...metadata, hash: stableHash(metadata) };
          if (metadata.name !== objectName || metadata.packageName?.toUpperCase() !== packageName || metadata.version && metadata.version !== 'active') {
            blockers.push({ code: 'ACTIVE_IDENTITY_MISMATCH', stage: 'ACTIVE_DEFINITION', message: 'Active definition identity, package or version differs from the requested table.' });
          }
        }
      } else missingReader(blockers, 'ACTIVE_DEFINITION');

      if (this.client.readControlledTableSource) {
        const source = await read('ACTIVE_SOURCE', () => this.client.readControlledTableSource!(objectName, 'active'));
        if (source !== undefined) {
          evidence.sourceBaseline = { hash: stableHash(source), bytes: Buffer.byteLength(source, 'utf8') };
          const inspection = inspectSource(source, objectName);
          evidence.activeFields = inspection.fields;
          if (!inspection.complete) {
            blockers.push({ code: 'ACTIVE_FIELDS_UNPROVEN', stage: 'ACTIVE_SOURCE', message: 'Active source exceeds the simple transparent-table DDL subset supported by this precheck.' });
          }
          const existing = new Set(inspection.fields.map(field => field.name));
          for (const field of fields) {
            if (existing.has(field.name)) blockers.push({ code: 'FIELD_ALREADY_EXISTS', stage: 'FIELD_CONFLICT', message: `Field ${field.name} already exists in the active definition.` });
          }
        }
      } else missingReader(blockers, 'ACTIVE_SOURCE');

      if (this.client.readControlledTableSettings) {
        const settings = await read('TECHNICAL_SETTINGS', () => this.client.readControlledTableSettings!(objectName, 'active'));
        if (settings) {
          evidence.technicalSettings = { observed: settings, hash: stableHash(settings), completeness: 'creation-client-projection' };
          if (settings.name !== objectName || settings.version && settings.version !== 'active') {
            blockers.push({ code: 'SETTINGS_IDENTITY_MISMATCH', stage: 'TECHNICAL_SETTINGS', message: 'Technical settings identity or version differs from the active target.' });
          }
          blockers.push({ code: 'COMPLETE_SETTINGS_UNPROVEN', stage: 'TECHNICAL_SETTINGS', message: 'The creation-client projection omits settings such as sharing, load-unit and complete buffering attributes.' });
        }
      } else missingReader(blockers, 'TECHNICAL_SETTINGS');
    }

    for (const field of fields) {
      if (field.referenceField || ['CURR', 'QUAN'].includes(field.type)) {
        blockers.push({ code: 'REFERENCE_SEMANTICS_UNPROVEN', stage: 'FIELD_TYPE', message: `Field ${field.name} requires currency/quantity reference validation against the complete active DDIC definition.` });
        continue;
      }
      try {
        const fragment = buildDdicStructureDdl({ name: 'ZAPPEND_CHECK', description: 'Append field precheck', fields: [field] });
        const declaration = fragment.match(new RegExp(`\\b${field.name.toLowerCase()}\\s*:\\s*([^;]+);`));
        const dataElement = declaration?.[1].trim();
        if (dataElement && !dataElement.startsWith('abap.')) {
          const result = await read(`DATA_ELEMENT_${field.name}`, () => this.client.getDataElementProperties(`/sap/bc/adt/ddic/dataelements/${encodeURIComponent(dataElement)}`, 'active'));
          if (result) {
            evidence[`dataElement_${field.name}`] = { name: result.metaData.name, dataType: result.properties.dataType, hash: stableHash(result) };
            if (result.metaData.name.toLowerCase() !== dataElement || !result.properties.dataType) {
              blockers.push({ code: 'DATA_ELEMENT_UNPROVEN', stage: 'FIELD_TYPE', message: `Data element for ${field.name} could not be proven.` });
            }
            if (['CURR', 'QUAN'].includes(result.properties.dataType.toUpperCase())) {
              blockers.push({ code: 'REFERENCE_SEMANTICS_UNPROVEN', stage: 'FIELD_TYPE', message: `Data element for ${field.name} requires currency/quantity reference validation.` });
            }
          }
        }
      } catch {
        blockers.push({ code: 'FIELD_TYPE_UNSUPPORTED', stage: 'FIELD_TYPE', message: `Field ${field.name} exceeds the bounded DDIC type forms supported by this precheck. Review type, length and decimal parameters.` });
      }
    }
    return {
      status: 'unsupported', operationKind: 'APPEND_DATABASE_TABLE_FIELDS', confirmationRequired: false, executable: false, blocked: true,
      target: { objectName, transportRequest }, requestedFields: fields, evidence, blockers,
      requiredEvidence: [...REQUIRED_EVIDENCE],
      nextStep: 'Review the precheck evidence and obtain separately authorized dedicated-DEV existing-table acceptance evidence before enabling an append apply workflow.'
    };
  }
}

function parseFields(value: unknown): DatabaseTableFieldInput[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw invalid('Append fields must contain one to fifty entries.');
  assertBoundedJson(value, 'append fields', 32 * 1024);
  const names = new Set<string>();
  return value.map(entry => {
    assertAllowedKeys(entry, ['name', 'type', 'length', 'decimals', 'key', 'notNull', 'description', 'referenceField'], 'append field');
    const name = identifier(entry.name, 30, 'field name');
    if (names.has(name)) throw invalid(`Duplicate append field ${name}.`);
    names.add(name);
    if (entry.key !== undefined && entry.key !== false) throw invalid(`Append field ${name} must be non-key.`);
    if (entry.notNull !== undefined && entry.notNull !== false) throw invalid(`NOT NULL append semantics require target-system verification for ${name}.`);
    if (typeof entry.type !== 'string' || !/^(?:ABAP\.)?(?:\/[A-Z0-9_]+\/)?[A-Z][A-Z0-9_]{0,29}$/i.test(entry.type)) throw invalid(`Invalid type for ${name}.`);
    for (const dimension of ['length', 'decimals']) {
      if (entry[dimension] !== undefined && (typeof entry[dimension] !== 'number' || !Number.isInteger(entry[dimension]) || Number(entry[dimension]) < 0)) throw invalid(`Invalid ${dimension} for ${name}.`);
    }
    if (entry.description !== undefined && (typeof entry.description !== 'string' || !entry.description.trim() || entry.description.length > 120 || /[\r\n\x00-\x1f\x7f]/.test(entry.description))) throw invalid(`Invalid description for ${name}.`);
    const field: DatabaseTableFieldInput = { name, type: entry.type.replace(/^abap\./i, '').toUpperCase(), key: false, notNull: false };
    if (entry.length !== undefined) field.length = entry.length as number;
    if (entry.decimals !== undefined) field.decimals = entry.decimals as number;
    if (entry.description !== undefined) field.description = entry.description as string;
    if (entry.referenceField !== undefined) field.referenceField = identifier(entry.referenceField, 30, 'reference field');
    return field;
  });
}

function inspectSource(source: string, objectName: string): { complete: boolean; fields: SourceField[] } {
  const cleaned = source.replace(/'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|--[^\r\n]*/g, match => match.replace(/[^\r\n]/g, ' '));
  const transparent = /^\s*@AbapCatalog\.tableCategory\s*:\s*#TRANSPARENT\s*$/im.test(cleaned);
  const declarations = cleaned.replace(/^\s*@[A-Za-z][\w.]*\s*:[^\r\n]*$/gm, '');
  const table = declarations.match(/^\s*define\s+table\s+([A-Za-z][\w]*)\s*\{([^{}]*)\}\s*$/i);
  if (!transparent || table?.[1].toUpperCase() !== objectName) return { complete: false, fields: [] };
  const fields: SourceField[] = [];
  const entries = table[2].split(';');
  if (entries.pop()?.trim()) return { complete: false, fields };
  for (const entry of entries) {
    const field = entry.trim().match(/^(key\s+)?([A-Za-z][\w]*)\s*:\s*((?:abap\.[A-Za-z][\w]*(?:\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\))?|(?:\/[A-Za-z0-9_]+\/)?[A-Za-z][\w]*))\s*(not\s+null)?$/i);
    if (!field || fields.some(existing => existing.name === field[2].toUpperCase())) return { complete: false, fields };
    fields.push({ name: field[2].toUpperCase(), key: Boolean(field[1]), type: field[3], notNull: Boolean(field[4]) });
  }
  return { complete: fields.some(field => field.key), fields };
}

function missingReader(blockers: PrecheckIssue[], stage: string): void {
  blockers.push({ code: 'READ_API_UNAVAILABLE', stage, message: 'The configured ADT client does not expose this read capability.' });
}

function identifier(value: unknown, maximum: number, label: string): string {
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]*$/i.test(value.trim()) || value.trim().length > maximum) throw invalid(`Invalid ${label}.`);
  return value.trim().toUpperCase();
}

function invalid(message: string): SafeAbapError {
  return new SafeAbapError('VALIDATION_FAILED', 'TABLE_APPEND_PRECHECK', message);
}
