import type { ADTClient } from '../adt/index.js';
import { AdvancedOperationPlanStore } from '../safe/AdvancedOperationPlanStore';
import { DdicPropertyChangeWorkflow } from '../safe/DdicPropertyChangeWorkflow';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import { DatabaseTableAppendPrecheck } from '../safe/adapters/DatabaseTableAppendPrecheck';
import { SafeAdvancedHandlers } from '../handlers/SafeAdvancedHandlers';

const source = [
  "@EndUserText.label : 'Existing business table'",
  '@AbapCatalog.tableCategory : #TRANSPARENT',
  'define table zexisting {',
  '  key mandt : abap.clnt not null;',
  '  key id : abap.char(10) not null;',
  "  @EndUserText.label : 'Comment with fake field znew : abap.char(3);'",
  '  value : abap.char(20);',
  '}', ''
].join('\n');

function policy(systemRole = 'DEV', toolProfile = 'development') {
  return new SafetyPolicy({
    sapUrl: 'https://dev.example.com', sapClient: '200', sapUser: 'DEVELOPER',
    systemRole, toolProfile, allowedHosts: 'dev.example.com', allowedClients: '200', allowedNamespaces: 'Z,Y', auditPath: './audit'
  });
}

function harness() {
  const client = {
    searchObject: jest.fn().mockResolvedValue([{
      'adtcore:name': 'ZEXISTING', 'adtcore:type': 'TABL/DT', 'adtcore:packageName': 'ZPKG',
      'adtcore:uri': '/sap/bc/adt/ddic/tables/zexisting'
    }]),
    transportInfo: jest.fn().mockResolvedValue({ DEVCLASS: 'ZPKG', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] }),
    transportDetails: jest.fn().mockResolvedValue({ 'tm:status': 'D' }),
    readControlledTable: jest.fn().mockResolvedValue({ name: 'ZEXISTING', packageName: 'ZPKG', version: 'active' }),
    readControlledTableSource: jest.fn().mockResolvedValue(source),
    readControlledTableSettings: jest.fn().mockResolvedValue({
      name: 'ZEXISTING', dataClass: 'APPL1', sizeCategory: 0, buffering: 'NOT_ALLOWED', loggingEnabled: true, storageType: 'C'
    }),
    getDataElementProperties: jest.fn().mockResolvedValue({ metaData: { name: 'ZFLAG' }, properties: { dataType: 'CHAR' } }),
    lock: jest.fn(), unLock: jest.fn(), activate: jest.fn(), activateControlledTable: jest.fn(),
    writeControlledTableSource: jest.fn(), writeControlledTableSettings: jest.fn(), runControlledTableCheck: jest.fn(),
    createControlledTableShell: jest.fn(), setObjectSource: jest.fn(), setDomainProperties: jest.fn(),
    getDomainProperties: jest.fn(), getTextElements: jest.fn(), setTextElements: jest.fn(), setDataElementProperties: jest.fn()
  };
  const plans = new AdvancedOperationPlanStore(900_000);
  const audit = { append: jest.fn() };
  const workflow = new DdicPropertyChangeWorkflow(client as never, policy(), plans, audit);
  const input = {
    operation: { kind: 'APPEND_DATABASE_TABLE_FIELDS', objectName: 'ZEXISTING', transportRequest: 'DEVK900001', fields: [{ name: 'ZNEW', type: 'CHAR', length: 10 }] }
  };
  return { client, plans, audit, workflow, input, precheck: new DatabaseTableAppendPrecheck(client as unknown as ADTClient, policy()) };
}

function expectReadOnly(client: ReturnType<typeof harness>['client']) {
  for (const name of [
    'lock', 'unLock', 'activate', 'activateControlledTable', 'writeControlledTableSource', 'writeControlledTableSettings',
    'runControlledTableCheck', 'createControlledTableShell', 'setObjectSource', 'setDomainProperties', 'setTextElements', 'setDataElementProperties'
  ] as const) expect(client[name]).not.toHaveBeenCalled();
}

describe('DatabaseTableAppendPrecheck', () => {
  it('returns active source/field/settings/package/transport evidence and explicit unsupported without creating a plan', async () => {
    const test = harness();
    const result = await test.workflow.preview(test.input);
    expect(result).toMatchObject({
      status: 'unsupported', executable: false, blocked: true, confirmationRequired: false,
      evidence: {
        repository: { objectName: 'ZEXISTING', packageName: 'ZPKG' },
        activeDefinition: { hash: expect.any(String) },
        sourceBaseline: { hash: expect.any(String), bytes: Buffer.byteLength(source) },
        activeFields: [
          { name: 'MANDT', key: true }, { name: 'ID', key: true }, { name: 'VALUE', key: false }
        ],
        transport: { available: true, packageMatches: true, status: 'D' },
        technicalSettings: { completeness: 'creation-client-projection', hash: expect.any(String) },
        directAppend: 'unverified', appendStructure: 'unverified', conversionRequired: 'unknown', dataPreservation: 'unverified'
      },
      blockers: expect.arrayContaining([expect.objectContaining({ code: 'TABLE_APPEND_WRITE_CONTRACT_UNVERIFIED' })])
    });
    expect(result).not.toHaveProperty('plan');
    expect(result).not.toHaveProperty('operationPlanId');
    expect(test.audit.append).not.toHaveBeenCalled();
    expectReadOnly(test.client);
    expect(test.client.readControlledTableSource).toHaveBeenCalledWith('ZEXISTING', 'active');
    expect(test.client.readControlledTableSettings).toHaveBeenCalledWith('ZEXISTING', 'active');
    expect(() => test.plans.get('any-id')).toThrow('not found');
    await expect(test.workflow.apply('any-id')).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    expectReadOnly(test.client);
  });

  it('retains exact original source hashes and existing ordered keys when only whitespace changes', async () => {
    const test = harness();
    const first = await test.precheck.precheck(test.input);
    test.client.readControlledTableSource.mockResolvedValue(source.replace(/\n/g, '\r\n'));
    const second = await test.precheck.precheck(test.input);
    expect(first.evidence.sourceBaseline).not.toEqual(second.evidence.sourceBaseline);
    expect(first.evidence.activeFields).toEqual(second.evidence.activeFields);
  });

  it('rejects duplicate, key, NOT NULL, unbounded or injected fields before SAP reads', async () => {
    const invalidFields = [
      [], [{ name: 'ZNEW', type: 'CHAR', key: true }], [{ name: 'ZNEW', type: 'CHAR', notNull: true }],
      [{ name: 'ZNEW', type: 'CHAR', key: 'false' }], [{ name: 'ZNEW', type: 'CHAR', notNull: 0 }],
      [{ name: 'ZNEW', type: 'CHAR', length: '10' }], [{ name: 'ZNEW', type: 'CHAR', length: 1.1 }],
      [{ name: 'ZNEW', type: 'CHAR; delete zexisting;' }], [{ name: 'ZNEW', type: 'CHAR', source: 'arbitrary' }],
      [{ name: 'ZNEW', type: 'CHAR' }, { name: 'znew', type: 'CHAR' }],
      Array.from({ length: 51 }, (_, index) => ({ name: `ZNEW${index}`, type: 'INT4' }))
    ];
    for (const fields of invalidFields) {
      const test = harness();
      await expect(test.precheck.precheck({ operation: { ...test.input.operation, fields } })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(test.client.searchObject).not.toHaveBeenCalled();
      expectReadOnly(test.client);
    }
  });

  it.each([
    ['QAS', 'development'], ['PRD', 'development'], ['', 'development'], ['DEV', 'business'], ['DEV', 'safe']
  ])('enforces existing workflow policy for role %s / profile %s before reads', async (role, profile) => {
    const test = harness();
    const precheck = new DatabaseTableAppendPrecheck(test.client as unknown as ADTClient, policy(role, profile));
    await expect(precheck.precheck(test.input)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(test.client.searchObject).not.toHaveBeenCalled();
  });

  it('requires a customer Z/Y table even if broader namespaces are configured', async () => {
    const test = harness();
    const broadPolicy = new SafetyPolicy({
      sapUrl: 'https://dev.example.com', sapClient: '200', systemRole: 'DEV', toolProfile: 'development',
      allowedHosts: 'dev.example.com', allowedClients: '200', allowedNamespaces: 'S,Z', auditPath: './audit'
    });
    const precheck = new DatabaseTableAppendPrecheck(test.client as unknown as ADTClient, broadPolicy);
    await expect(precheck.precheck({ operation: { ...test.input.operation, objectName: 'STANDARD' } })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(test.client.searchObject).not.toHaveBeenCalled();
  });

  it.each(['properties', 'source', 'url', 'lockHandle', 'autoApprove', 'writeContract'])('rejects caller-supplied %s', async key => {
    const test = harness();
    await expect(test.workflow.preview({ operation: { ...test.input.operation, [key]: 'attempt' } })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expectReadOnly(test.client);
  });

  it.each([
    ['readControlledTable', 'ACTIVE_DEFINITION'], ['readControlledTableSource', 'ACTIVE_SOURCE'], ['readControlledTableSettings', 'TECHNICAL_SETTINGS']
  ] as const)('preserves evidence failures at %s without trying a fallback', async (method, stage) => {
    const test = harness();
    test.client[method].mockRejectedValue(new Error('No URI-Mapping defined for URI password=private-secret'));
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'READ_EVIDENCE_UNAVAILABLE', stage, diagnostic: { category: 'URI_MAPPING_MISSING' } }));
    expect(JSON.stringify(result)).not.toContain('private-secret');
    expectReadOnly(test.client);
  });

  it('reports unavailable read APIs as unsupported with no attempted write or checkrun', async () => {
    const test = harness();
    const { readControlledTable, readControlledTableSource, readControlledTableSettings, ...partial } = test.client;
    const result = await new DatabaseTableAppendPrecheck(partial as unknown as ADTClient, policy()).precheck(test.input);
    expect(result.blockers.filter(issue => issue.code === 'READ_API_UNAVAILABLE').map(issue => issue.stage)).toEqual([
      'ACTIVE_DEFINITION', 'ACTIVE_SOURCE', 'TECHNICAL_SETTINGS'
    ]);
    expectReadOnly(test.client);
  });

  it.each([
    [403, 'AUTHORIZATION_DENIED'], [504, 'TIMEOUT'], [500, 'HTTP_ERROR']
  ] as const)('returns fixed diagnostics for HTTP %s without backend bodies or arbitrary exception fields', async (status, category) => {
    const test = harness();
    const failure = Object.assign(new Error('raw-backend-message Bearer top-secret at https://private-system/path'), {
      arbitrary: 'backend-private-property', response: { status, body: 'session-secret', data: { message: 'backend-secret' } }
    });
    test.client.transportInfo.mockRejectedValue(failure);
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers).toContainEqual({
      code: 'READ_EVIDENCE_UNAVAILABLE', stage: 'TRANSPORT_INFO',
      message: 'Read-only evidence could not be obtained. Review the ADT capability and display authorization on the target system.',
      diagnostic: { category, httpStatus: status }
    });
    expect(JSON.stringify(result)).not.toMatch(/raw-backend|top-secret|private-system|session-secret|backend-secret|backend-private-property/);
    expectReadOnly(test.client);
  });

  it.each(['R', '', 'L'])('keeps transport status %s unproven', async status => {
    const test = harness();
    test.client.transportDetails.mockResolvedValue({ 'tm:status': status });
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'TRANSPORT_UNPROVEN' }));
  });

  it('rejects mismatched package metadata in CTS and active table', async () => {
    const test = harness();
    test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'OTHER', TRANSPORTS: [{ TRKORR: 'DEVK900001' }] });
    test.client.readControlledTable.mockResolvedValue({ name: 'ZEXISTING', packageName: 'OTHER', version: 'active' });
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers.map(issue => issue.code)).toEqual(expect.arrayContaining(['TRANSPORT_UNPROVEN', 'ACTIVE_IDENTITY_MISMATCH']));
  });

  it('reports field conflicts case-insensitively from active fields', async () => {
    const test = harness();
    test.input.operation.fields = [{ name: 'value', type: 'CHAR', length: 10 }];
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'FIELD_ALREADY_EXISTS' }));
  });

  it.each([
    source.replace('#TRANSPARENT', '#STRUCTURE'), source.replace('define table zexisting', 'define table zother'),
    source.replace('  value : abap.char(20);', '  include zstructure;'),
    source.replace('}', '} extra'), source.replace('  value : abap.char(20);', '  value : abap.char(20)')
  ])('leaves unsupported source shapes unproven', async activeSource => {
    const test = harness();
    test.client.readControlledTableSource.mockResolvedValue(activeSource);
    const result = await test.precheck.precheck(test.input);
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'ACTIVE_FIELDS_UNPROVEN' }));
    expectReadOnly(test.client);
  });

  it('reads referenced data elements and reports hidden currency reference requirements', async () => {
    const test = harness();
    test.client.getDataElementProperties.mockResolvedValue({ metaData: { name: 'ZFLAG' }, properties: { dataType: 'CURR' } });
    const result = await test.precheck.precheck({ operation: { ...test.input.operation, fields: [{ name: 'ZNEW', type: 'ZFLAG' }] } });
    expect(test.client.getDataElementProperties).toHaveBeenCalledWith('/sap/bc/adt/ddic/dataelements/zflag', 'active');
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'REFERENCE_SEMANTICS_UNPROVEN' }));
    expectReadOnly(test.client);
  });

  it('returns explicit reference blockers for CURR/QUAN without emitting source or executing ABAP', async () => {
    const test = harness();
    const result = await test.precheck.precheck({ operation: {
      ...test.input.operation, fields: [{ name: 'ZAMOUNT', type: 'CURR', length: 15, decimals: 2, referenceField: 'CURRENCY' }]
    } });
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'REFERENCE_SEMANTICS_UNPROVEN' }));
    expect(result).not.toHaveProperty('source');
    expectReadOnly(test.client);
  });

  it('exposes the precheck through the existing DDIC preview schema without enabling apply', async () => {
    const test = harness();
    const applyConfirmed = jest.fn();
    const elicitInput = jest.fn();
    const handler = new SafeAdvancedHandlers({
      previewDdicPropertyChange: args => test.workflow.preview(args),
      previewPackageChange: jest.fn(), previewRapOperation: jest.fn(), status: jest.fn()
    }, { supportsFormElicitation: () => true, elicitInput, applyConfirmed });
    const schema = handler.getTools().find(tool => tool.name === 'previewDdicPropertyChange')!.inputSchema;
    expect(schema.properties.operation.properties?.kind.enum).toContain('APPEND_DATABASE_TABLE_FIELDS');
    expect(schema.properties.operation.properties?.fields).toMatchObject({ type: 'array', maxItems: 50, items: { additionalProperties: false } });
    const result = await handler.handle('previewDdicPropertyChange', test.input);
    expect(result).toMatchObject({ structuredContent: { status: 'unsupported', executable: false, confirmationRequired: false } });
    expect(JSON.stringify(result)).not.toContain('下一步调用对应的 apply');
    expect(applyConfirmed).not.toHaveBeenCalled();
    expect(elicitInput).not.toHaveBeenCalled();
    expectReadOnly(test.client);
  });

  it('strips plan identifiers and private fields from a blocked workflow result at the handler boundary', async () => {
    const test = harness();
    const blocked = await test.precheck.precheck(test.input);
    const handler = new SafeAdvancedHandlers({
      previewDdicPropertyChange: jest.fn().mockResolvedValue({ ...blocked, plan: { operationPlanId: 'forbidden-plan' }, operationPlanId: 'forbidden-id', privatePayload: 'private' }),
      previewPackageChange: jest.fn(), previewRapOperation: jest.fn(), status: jest.fn()
    }, { supportsFormElicitation: () => false, elicitInput: jest.fn(), applyConfirmed: jest.fn() });
    const response = await handler.handle('previewDdicPropertyChange', test.input);
    expect(response.structuredContent).toMatchObject({ blocked: true, executable: false, confirmationRequired: false });
    expect(response.structuredContent).not.toHaveProperty('plan');
    expect(response.structuredContent).not.toHaveProperty('operationPlanId');
    expect(response.structuredContent).not.toHaveProperty('privatePayload');
    expect(JSON.stringify(response)).not.toMatch(/forbidden-plan|forbidden-id/);
  });
});
