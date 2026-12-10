import { AdtErrorException } from '../adt/AdtException'
import type { AbapObjectStructure, ControlledSourceObjectInput, ControlledSourceObjectKind, SearchResult } from '../adt/index.js'
import { SourceObjectCreationAdapter } from '../safe/adapters/SourceObjectCreationAdapter'
import type { ControlledCreationAdtClient } from '../safe/adapters/controlledCreationTools'
import { RepositoryCreationOutcomeUnknownError } from '../safe/RepositoryObjectCreationWorkflow'
import type { PreparedRepositoryCreation, RepositoryCreationPlan } from '../safe/repositoryCreationTypes'
import { SafetyPolicy } from '../safe/SafetyPolicy'
import { selectCdsCreationCompatibility } from '../adt/api/cdsCreationCompatibility'

const policy = new SafetyPolicy({
  sapUrl: 'https://dev.example.test', sapClient: '300', sapUser: '068157', systemRole: 'DEV',
  allowedHosts: 'dev.example.test', allowedClients: '300', allowedNamespaces: 'Z',
  auditPath: './audit', toolProfile: 'development'
})

const cases = [
  {
    kind: 'CDS_DATA_DEFINITION' as const, type: 'DDLS/DF' as const, name: 'ZI_MCP_TEST',
    source: '@EndUserText.label: \'MCP\'\ndefine view entity ZI_MCP_TEST as select from t000 { key mandt }\n',
    objectUrl: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test', reference: undefined
  },
  {
    kind: 'CDS_ACCESS_CONTROL' as const, type: 'DCLS/DL' as const, name: 'ZI_MCP_ROLE',
    source: '@MappingRole: true\ndefine role ZI_MCP_ROLE { grant select on ZI_MCP_TEST where true; }\n',
    objectUrl: '/sap/bc/adt/acm/dcl/sources/zi_mcp_role',
    reference: { name: 'ZI_MCP_TEST', type: 'STOB/DO', uri: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test' }
  },
  {
    kind: 'CDS_METADATA_EXTENSION' as const, type: 'DDLX/EX' as const, name: 'ZE_MCP_TEST',
    source: '@Metadata.layer: #CUSTOMER\nannotate entity ZI_MCP_TEST with { @EndUserText.label: \'ID\' mandt; }\n',
    objectUrl: '/sap/bc/adt/ddic/ddlx/sources/ze_mcp_test',
    reference: { name: 'ZI_MCP_TEST', type: 'DDLS/DF', uri: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test' }
  },
  {
    kind: 'CDS_ANNOTATION_DEFINITION' as const, type: 'DDLA/ADF' as const, name: 'ZMCP_ANNOTATION',
    source: '@Scope:[#VIEW]\ndefine annotation ZMCP_ANNOTATION { enabled : Boolean; }\n',
    objectUrl: '/sap/bc/adt/ddic/ddla/sources/zmcp_annotation', reference: undefined
  },
  {
    kind: 'SERVICE_DEFINITION' as const, type: 'SRVD/SRV' as const, name: 'ZUI_MCP_TEST',
    source: '@EndUserText.label: \'MCP\'\ndefine service ZUI_MCP_TEST { expose ZI_MCP_TEST; }\n',
    objectUrl: '/sap/bc/adt/ddic/srvd/sources/zui_mcp_test',
    reference: { name: 'ZI_MCP_TEST', type: 'STOB/DO', uri: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test' }
  },
  {
    kind: 'BEHAVIOR_DEFINITION' as const, type: 'BDEF/BDO' as const, name: 'ZI_MCP_TEST',
    source: 'managed implementation in class zbp_i_mcp_test unique;\nstrict ( 2 );\ndefine behavior for ZI_MCP_TEST alias Test\nlock master\n{ create; }\n',
    objectUrl: '/sap/bc/adt/bo/behaviordefinitions/zi_mcp_test',
    reference: { name: 'ZI_MCP_TEST', type: 'STOB/DO', uri: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test' }
  },
  {
    kind: 'CDS_TYPE' as const, type: 'DRTY/STY' as const, name: 'ZZ_MCP_TYPE_CHECK',
    source: '@EndUserText.label: \'MCP\'\ndefine type ZZ_MCP_TYPE_CHECK: abap.char(40);\n',
    objectUrl: '/sap/bc/adt/ddic/drty/sources/zz_mcp_type_check', reference: undefined
  },
  {
    kind: 'CDS_ASPECT' as const, type: 'DRAS/RAS' as const, name: 'ZZ_MCP_ASPECT_CHECK',
    source: '@EndUserText.label: \'MCP\'\ndefine aspect ZZ_MCP_ASPECT_CHECK { value: abap.char(40); }\n',
    objectUrl: '/sap/bc/adt/ddic/dras/sources/zz_mcp_aspect_check', reference: undefined
  },
  {
    kind: 'CDS_ENTITY_BUFFER' as const, type: 'DTEB/DF' as const, name: 'ZZ_MCP_BUFFER',
    source: 'define view entity buffer on ZI_MCP_TEST\n  layer core\n  type single\n',
    objectUrl: '/sap/bc/adt/ddic/dteb/sources/zz_mcp_buffer',
    reference: { name: 'ZI_MCP_TEST', type: 'STOB/DO', uri: '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test' }
  }
]

function baseClient(): jest.Mocked<ControlledCreationAdtClient> {
  return {
    searchObject: jest.fn(), transportInfo: jest.fn(), transportDetails: jest.fn(),
    validateControlledPackage: jest.fn(), getControlledPackageConstraints: jest.fn(),
    readControlledPackage: jest.fn(), createControlledPackage: jest.fn(),
    validateControlledSourceObject: jest.fn(), createControlledSourceObjectShell: jest.fn(),
    objectStructure: jest.fn(), getObjectSource: jest.fn(), setObjectSource: jest.fn(),
    syntaxCheck: jest.fn(), activate: jest.fn(),
    validateControlledTableShell: jest.fn(), createControlledTableShell: jest.fn(),
    readControlledTable: jest.fn(), readControlledTableSource: jest.fn(), writeControlledTableSource: jest.fn(),
    runControlledTableCheck: jest.fn(), readControlledTableSettings: jest.fn(), writeControlledTableSettings: jest.fn(),
    activateControlledTable: jest.fn(), activateControlledTableSettings: jest.fn(),
    lock: jest.fn(), unLock: jest.fn(), deleteObject: jest.fn()
  } as jest.Mocked<ControlledCreationAdtClient>
}

function clientFor(testCase: typeof cases[number]): jest.Mocked<ControlledCreationAdtClient> {
  const client = baseClient()
  client.searchObject.mockImplementation(async (name, type) => {
    if (name === 'Z001') return [object('Z001', 'DEVC/K', '/sap/bc/adt/packages/z001')]
    if (testCase.reference && name === testCase.reference.name && (type === 'STOB' || type === 'DDLS/DF')) {
      return [object(testCase.reference.name, testCase.reference.type, testCase.reference.uri)]
    }
    return []
  })
  client.readControlledPackage.mockResolvedValue({
    name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'S4H', responsible: '068157'
  })
  client.validateControlledSourceObject.mockResolvedValue({ success: true })
  client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'S4HK900009' }] } as never)
  client.transportDetails.mockResolvedValue({ 'tm:status': 'D' } as never)
  client.createControlledSourceObjectShell.mockResolvedValue({
    location: testCase.objectUrl, name: testCase.name, adtType: testCase.type
  })
  client.objectStructure.mockImplementation(async url => url === testCase.objectUrl
    ? structure(testCase.name, testCase.type, testCase.objectUrl)
    : referenceStructure(testCase.reference!))
  client.lock.mockResolvedValue({ LOCK_HANDLE: 'LOCK-1' } as never)
  client.unLock.mockResolvedValue('')
  client.syntaxCheck.mockResolvedValue([])
  client.activate.mockResolvedValue({ success: true, messages: [], inactive: [] })
  client.getObjectSource.mockResolvedValue(testCase.source.replace(/\n/g, '\r\n'))
  return client
}

function object(name: string, type: string, uri: string): SearchResult {
  return { 'adtcore:name': name, 'adtcore:type': type, 'adtcore:uri': uri }
}

function structure(name: string, type: string, url: string): AbapObjectStructure {
  return {
    objectUrl: url,
    metaData: {
      'adtcore:name': name, 'adtcore:type': type, 'adtcore:version': 'active',
      'adtcore:changedAt': 0, 'adtcore:createdAt': 0, 'adtcore:changedBy': '068157',
      'adtcore:responsible': '068157', 'adtcore:language': 'ZH',
      'abapsource:sourceUri': `./${name.toLowerCase()}/source/main`
    },
    links: []
  }
}

function referenceStructure(reference: NonNullable<typeof cases[number]['reference']>): AbapObjectStructure {
  const result = structure(reference.name, reference.type, reference.uri)
  ;(result.metaData as unknown as Record<string, unknown>)['ddl:sourceType'] = 'view entity'
  return result
}

function request(testCase: typeof cases[number]): Record<string, unknown> {
  return {
    objectKind: testCase.kind, name: testCase.name, description: '受控 CDS 对象', packageName: 'Z001',
    transportRequest: 'S4HK900009', source: testCase.source,
    ...(testCase.reference ? { referencedObjectName: testCase.reference.name } : {})
  }
}

function plan(prepared: PreparedRepositoryCreation): RepositoryCreationPlan {
  return {
    creationPlanId: 'plan-cds', createdAt: 1, expiresAt: 2, status: 'APPLYING',
    context: { systemHost: 'dev.example.test', client: '300', sapUser: '068157', systemRole: 'DEV', toolProfile: 'development' },
    target: prepared.target, transportRequest: prepared.transportRequest, summary: prepared.summary,
    payloadHash: 'hash', payloadBytes: 1, payload: prepared.payload, stages: [], compensationLimits: prepared.compensationLimits
  }
}

describe('CDS SourceObjectCreationAdapter', () => {
  it('falls back to the configured language when a 751 package has an empty master language', async () => {
    const originalLanguage = process.env.SAP_LANGUAGE
    process.env.SAP_LANGUAGE = 'ZH'
    try {
      const testCase = cases[0]
      const client = clientFor(testCase)
      client.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
      ;(client.runQuery as jest.Mock) = jest.fn()
        .mockResolvedValueOnce({ columns: [], values: [{ PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'Q21', MASTERLANG: '' }] })
      const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
      const prepared = await adapter.prepare({ ...request(testCase) }, { systemRole: 'DEV', toolProfile: 'development', basisRelease: 751 })
      expect((prepared.payload as Record<string, unknown>).input).toMatchObject({ language: 'ZH', masterLanguage: 'ZH', masterSystem: 'Q21' })
      expect(client.runQuery).toHaveBeenCalledTimes(1)
    } finally {
      if (originalLanguage === undefined) delete process.env.SAP_LANGUAGE
      else process.env.SAP_LANGUAGE = originalLanguage
    }
  })

  it('uses the 751 CDS main subresource and verifies the active source even without a source link on the shell', async () => {
    const dataDefinition = cases[0]
    const source = "@AbapCatalog.sqlViewName: 'ZMCPSQLVIEW'\ndefine view ZI_MCP_TEST as select from t000 { key mandt }\n"
    const client = clientFor(dataDefinition)
    const withoutSourceLink = structure(dataDefinition.name, dataDefinition.type, dataDefinition.objectUrl)
    delete withoutSourceLink.metaData['abapsource:sourceUri']
    client.objectStructure.mockResolvedValue(withoutSourceLink)
    client.getObjectSource.mockResolvedValue(source)
    const adapter = new SourceObjectCreationAdapter('CDS_DATA_DEFINITION', client, policy)
    const prepared = await adapter.prepare({ ...request(dataDefinition), source }, { systemRole: 'DEV', toolProfile: 'development', basisRelease: 751 })
    await expect(adapter.execute(plan(prepared), () => undefined)).resolves.toMatchObject({ actualResources: [{ type: 'DDLS/DF', name: dataDefinition.name }] })
    const sourceUrl = `${dataDefinition.objectUrl}/source/main`
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledWith(expect.objectContaining({ basisRelease: 751 }))
    expect(client.setObjectSource).toHaveBeenCalledWith(sourceUrl, source, 'LOCK-1', 'S4HK900009')
    expect(client.activate).toHaveBeenCalledWith(expect.objectContaining({ 'adtcore:type': 'DDLS/DF', 'adtcore:parentUri': '' }), true)
    expect(client.objectStructure).toHaveBeenLastCalledWith(dataDefinition.objectUrl, 'active')
    expect(client.getObjectSource).toHaveBeenLastCalledWith(sourceUrl, { version: 'active' })
  })

  it.each(cases)('previews and executes the complete $kind lifecycle', async testCase => {
    const client = clientFor(testCase)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(prepared.review).toMatchObject({
      objectKind: testCase.kind, name: testCase.name,
      referencedObjectName: testCase.reference?.name,
      shellContract: { adtType: testCase.type, objectUrl: testCase.objectUrl }
    })

    const stages: string[] = []
    await expect(adapter.execute(plan(prepared), stage => stages.push(stage))).resolves.toMatchObject({
      actualResources: [{ type: testCase.type, name: testCase.name }]
    })
    expect(client.setObjectSource).toHaveBeenCalledWith(
      `${testCase.objectUrl}/source/main`,
      testCase.source,
      'LOCK-1',
      'S4HK900009'
    )
    expect(client.syntaxCheck).toHaveBeenCalledWith(
      `${testCase.objectUrl}/source/main`,
      testCase.objectUrl,
      testCase.source,
      undefined,
      'active'
    )
    expect(stages).toContain('VERIFY_SOURCE')
    expect(stages.includes('REVALIDATE_REFERENCE')).toBe(Boolean(testCase.reference))
  })

  it('rejects missing, inactive, changed, or extension DDLS references before writes', async () => {
    const testCase = cases[2]
    const missing = clientFor(testCase)
    missing.searchObject.mockImplementation(async name => name === 'Z001'
      ? [object('Z001', 'DEVC/K', '/sap/bc/adt/packages/z001')]
      : [])
    await expect(new SourceObjectCreationAdapter(testCase.kind, missing, policy).prepare(request(testCase)))
      .rejects.toThrow('was not found')

    const inactive = clientFor(testCase)
    const inactiveReference = referenceStructure(testCase.reference!)
    inactiveReference.metaData['adtcore:version'] = 'inactive'
    inactive.objectStructure.mockImplementation(async url => url === testCase.reference!.uri
      ? inactiveReference
      : structure(testCase.name, testCase.type, testCase.objectUrl))
    await expect(new SourceObjectCreationAdapter(testCase.kind, inactive, policy).prepare(request(testCase)))
      .rejects.toThrow('is not active')

    const extension = clientFor(testCase)
    const extensionMetadata = referenceStructure(testCase.reference!)
    ;(extensionMetadata.metaData as unknown as Record<string, unknown>)['ddl:sourceType'] = 'view entity extend'
    extension.objectStructure.mockResolvedValue(extensionMetadata)
    await expect(new SourceObjectCreationAdapter(testCase.kind, extension, policy).prepare(request(testCase)))
      .rejects.toThrow('cannot annotate DDLS extension')
  })

  it('rejects source/reference drift locally and preserves unknown activation outcomes', async () => {
    const dcl = cases[1]
    const client = clientFor(dcl)
    const adapter = new SourceObjectCreationAdapter(dcl.kind, client, policy)
    await expect(adapter.prepare({ ...request(dcl), referencedObjectName: 'ZI_OTHER' }))
      .rejects.toThrow('ZI_OTHER')
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()

    const prepared = await adapter.prepare(request(dcl))
    client.activate.mockRejectedValue(new Error('activation response lost'))
    await expect(adapter.execute(plan(prepared), jest.fn()))
      .rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(client.activate).toHaveBeenCalledTimes(1)
    expect(client.deleteObject).not.toHaveBeenCalled()
  })

  it('rejects behavior definitions whose repository name differs from the root entity', async () => {
    const behavior = cases[5]
    const client = clientFor(behavior)
    await expect(new SourceObjectCreationAdapter(behavior.kind, client, policy).prepare({
      ...request(behavior), name: 'ZI_OTHER'
    })).rejects.toThrow('must match its root CDS entity')
    expect(client.searchObject).not.toHaveBeenCalled()
  })

  it('reads STOB activity from its owning DDLS object URL while freezing the search URI', async () => {
    const testCase = cases.find(item => item.kind === 'CDS_ACCESS_CONTROL')!
    const client = clientFor(testCase)
    const fragmentUri = '/sap/bc/adt/ddic/ddl/sources/zi_mcp_test/source/main#name=zi_mcp_test'
    client.searchObject.mockImplementation(async (name, type) => {
      if (name === 'Z001') return [object('Z001', 'DEVC/K', '/sap/bc/adt/packages/z001')]
      if (name === 'ZI_MCP_TEST' && type === 'STOB') return [object('ZI_MCP_TEST', 'STOB/DO', fragmentUri)]
      return []
    })
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)

    const prepared = await adapter.prepare(request(testCase))

    expect(client.objectStructure).toHaveBeenCalledWith('/sap/bc/adt/ddic/ddl/sources/zi_mcp_test', 'active')
    expect((prepared.payload as any).reference.uri).toBe(fragmentUri)
  })
})


describe('CDS frozen compatibility decisions', () => {
  const context = { systemRole: 'DEV', toolProfile: 'development' as const }
  const packageUrl = '/sap/bc/adt/packages/z001'

  it.each([751, 752, 757, undefined])('freezes the complete protocol for BASIS %s and adds no discovery requests', async basisRelease => {
    const client = clientFor(cases[0])
    client.findCollectionByUrl = jest.fn()
    const observe = jest.fn()
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, { observe })
    const prepared = await adapter.prepare(request(cases[0]), { ...context, basisRelease })
    const decision = selectCdsCreationCompatibility(basisRelease, packageUrl)
    expect(prepared.review.compatibility).toEqual(decision)
    expect((prepared.payload as { input: ControlledSourceObjectInput }).input.cdsCreationCompatibility).toEqual(decision)
    expect(observe).toHaveBeenCalledWith({
      operationId: 'repository.cds.create', ruleVersion: 1, route: decision.route,
      evidence: 'configured-rule', status: basisRelease === undefined ? 'unknown' : 'ok',
      reason: basisRelease === undefined ? 'cds_basis_unknown_default' : 'cds_configured_rule_selected'
    })
    await adapter.execute(plan(prepared), jest.fn())
    expect(client.activate).toHaveBeenCalledWith(expect.objectContaining({
      'adtcore:parentUri': decision.activationParentUri
    }), true)
    expect(client.getObjectSource).toHaveBeenLastCalledWith(`${cases[0].objectUrl}/source/main`, {
      version: decision.readbackVersion
    })
    expect(observe).toHaveBeenLastCalledWith({
      operationId: 'repository.cds.create', ruleVersion: 1, route: decision.route,
      evidence: 'read-observed', status: 'ok', reason: 'cds_readback_verified'
    })
    expect(client.findCollectionByUrl).not.toHaveBeenCalled()
    expect(client.searchObject).toHaveBeenCalledTimes(3)
    expect(client.readControlledPackage).toHaveBeenCalledTimes(1)
    expect(client.validateControlledSourceObject).toHaveBeenCalledTimes(2)
    expect(client.objectStructure).toHaveBeenCalledTimes(2)
  })

  it.each([[751, 757], [757, 751], [undefined, 751]])('rejects meaningful route drift from %s to %s before writes', async (previewRelease, currentRelease) => {
    const client = clientFor(cases[0])
    const observe = jest.fn()
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, {
      observe, currentBasisRelease: () => currentRelease
    })
    const prepared = await adapter.prepare(request(cases[0]), { ...context, basisRelease: previewRelease })
    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow('CDS_COMPATIBILITY_DRIFT')
    for (const write of [client.createControlledSourceObjectShell, client.lock, client.setObjectSource,
      client.activate, client.unLock, client.deleteObject]) expect(write).not.toHaveBeenCalled()
    expect(client.searchObject).toHaveBeenCalledTimes(2)
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'error', reason: 'cds_compatibility_drift', evidence: 'configured-rule'
    }))
  })

  it.each([[751, undefined], [752, 757], [undefined, 757]])('uses the frozen route from %s when current BASIS is %s', async (previewRelease, currentRelease) => {
    const client = clientFor(cases[0])
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, {
      currentBasisRelease: () => currentRelease
    })
    const prepared = await adapter.prepare(request(cases[0]), { ...context, basisRelease: previewRelease })
    // The optional release hint must never override the frozen wire decisions.
    const input = (prepared.payload as { input: ControlledSourceObjectInput }).input
    input.basisRelease = previewRelease === 751 ? 757 : 751
    await expect(adapter.execute(plan(prepared), jest.fn())).resolves.toBeDefined()
    expect(client.activate).toHaveBeenCalledWith(expect.objectContaining({
      'adtcore:parentUri': previewRelease === 751 ? '' : packageUrl
    }), true)
    expect(client.getObjectSource).toHaveBeenLastCalledWith(`${cases[0].objectUrl}/source/main`, {
      version: previewRelease === 751 ? 'active' : 'workingArea'
    })
  })

  it.each(['postContentType', 'sourceRule', 'activationParentUri', 'readbackVersion', 'route', 'ruleVersion'])('rejects a changed frozen %s before writes', async field => {
    const client = clientFor(cases[0])
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy)
    const prepared = await adapter.prepare(request(cases[0]), { ...context, basisRelease: 751 })
    const serializedPlan = JSON.parse(JSON.stringify(plan(prepared))) as RepositoryCreationPlan
    const input = (serializedPlan.payload as { input: ControlledSourceObjectInput }).input
    input.cdsCreationCompatibility = { ...input.cdsCreationCompatibility!, [field]: 'changed' }
    await expect(adapter.execute(serializedPlan, jest.fn())).rejects.toThrow('CDS_COMPATIBILITY_PLAN_INVALID')
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(client.lock).not.toHaveBeenCalled()
    expect(client.setObjectSource).not.toHaveBeenCalled()
  })

  it('keeps shell timeouts unknown with one create attempt and no invented read observations', async () => {
    const client = clientFor(cases[0])
    const observe = jest.fn()
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, { observe })
    const prepared = await adapter.prepare(request(cases[0]), { ...context, basisRelease: 751 })
    client.createControlledSourceObjectShell.mockRejectedValue(new Error('timeout private-response-secret'))
    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledTimes(1)
    expect(client.lock).not.toHaveBeenCalled()
    expect(client.setObjectSource).not.toHaveBeenCalled()
    expect(client.activate).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
    expect(observe.mock.calls.filter(([entry]) => entry.operationId === 'repository.cds.create'
      && entry.evidence === 'read-observed')).toEqual([])
    expect(JSON.stringify(observe.mock.calls)).not.toContain('private-response-secret')
  })

  it('forwards package observations and isolates observation sink failures from writes', async () => {
    const client = clientFor(cases[0])
    const observe = jest.fn(() => { throw new Error('sink failure') })
    const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, { observe })
    const prepared = await adapter.prepare(request(cases[0]), context)
    await expect(adapter.execute(plan(prepared), jest.fn())).resolves.toBeDefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ operationId: 'repository.package.identity' }))
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledTimes(1)
  })
})


it('stops on protocol drift learned during preflight before the first write', async () => {
  const client = clientFor(cases[0])
  let release = 751
  const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, {
    currentBasisRelease: () => release
  })
  const prepared = await adapter.prepare(request(cases[0]), {
    systemRole: 'DEV', toolProfile: 'development', basisRelease: 751
  })
  client.validateControlledSourceObject.mockImplementation(async () => {
    release = 757
    return { success: true }
  })
  await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow('CDS_COMPATIBILITY_DRIFT')
  expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
  expect(client.lock).not.toHaveBeenCalled()
  expect(client.setObjectSource).not.toHaveBeenCalled()
  expect(client.activate).not.toHaveBeenCalled()
})

it.each(['preflight', 'source-write', 'activation', 'readback'])('does not describe a %s failure as observed read evidence', async stage => {
  const client = clientFor(cases[0])
  const observe = jest.fn()
  const adapter = new SourceObjectCreationAdapter(cases[0].kind, client, policy, { observe })
  const prepared = await adapter.prepare(request(cases[0]))
  const failure = new Error('private-response-secret')
  if (stage === 'preflight') client.validateControlledSourceObject.mockRejectedValue(failure)
  if (stage === 'source-write') client.setObjectSource.mockRejectedValue(failure)
  if (stage === 'activation') client.activate.mockRejectedValue(failure)
  if (stage === 'readback') client.getObjectSource.mockRejectedValue(failure)
  await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow()
  expect(observe.mock.calls.filter(([entry]) => entry.operationId === 'repository.cds.create'
    && entry.evidence === 'read-observed')).toEqual([])
  expect(JSON.stringify(observe.mock.calls)).not.toContain('private-response-secret')
})
