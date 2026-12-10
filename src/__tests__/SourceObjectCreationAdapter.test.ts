import { type AbapObjectStructure, type ControlledSourceObjectKind, isClassStructure } from '../adt/index.js'
import { SourceObjectCreationAdapter } from '../safe/adapters/SourceObjectCreationAdapter'
import type { ControlledCreationAdtClient } from '../safe/adapters/controlledCreationTools'
import { RepositoryCreationOutcomeUnknownError } from '../safe/RepositoryObjectCreationWorkflow'
import type { PreparedRepositoryCreation, RepositoryCreationPlan } from '../safe/repositoryCreationTypes'
import { SafetyPolicy } from '../safe/SafetyPolicy'
import { AdtErrorException } from '../adt/AdtException'

const policy = new SafetyPolicy({
  sapUrl: 'https://dev.example.test', sapClient: '300', sapUser: '068157', systemRole: 'DEV',
  allowedHosts: 'dev.example.test', allowedClients: '300', allowedNamespaces: 'Z',
  auditPath: './audit', toolProfile: 'development'
})

const cases = [
  {
    kind: 'ABAP_CLASS' as const,
    type: 'CLAS/OC' as const,
    name: 'ZCL_MCP_TEST',
    source: 'CLASS zcl_mcp_test DEFINITION PUBLIC FINAL CREATE PUBLIC.\nENDCLASS.\nCLASS zcl_mcp_test IMPLEMENTATION.\nENDCLASS.\n',
    sourceUrl: '/sap/bc/adt/oo/classes/zcl_mcp_test/includes/main'
  },
  {
    kind: 'ABAP_INTERFACE' as const,
    type: 'INTF/OI' as const,
    name: 'ZIF_MCP_TEST',
    source: 'INTERFACE zif_mcp_test PUBLIC.\nENDINTERFACE.\n',
    sourceUrl: '/sap/bc/adt/oo/interfaces/zif_mcp_test/source/main'
  },
  {
    kind: 'PROGRAM_INCLUDE' as const,
    type: 'PROG/I' as const,
    name: 'ZMCP_TEST_INCLUDE',
    source: 'DATA gv_test TYPE string.\n',
    sourceUrl: '/sap/bc/adt/programs/includes/zmcp_test_include/source/main'
  }
]

function baseClient(): jest.Mocked<ControlledCreationAdtClient> {
  return {
    searchObject: jest.fn(), transportInfo: jest.fn(), transportDetails: jest.fn(),
    validateControlledPackage: jest.fn(), getControlledPackageConstraints: jest.fn(),
    readControlledPackage: jest.fn(), createControlledPackage: jest.fn(),
    validateControlledSourceObject: jest.fn(), createControlledSourceObjectShell: jest.fn(), getStatelessControlledCreationClient: jest.fn(),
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
  client.searchObject.mockImplementation(async name => name === 'Z001' ? [{
    'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
  }] : [])
  client.readControlledPackage.mockResolvedValue({
    name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'S4H', responsible: '068157'
  })
  client.validateControlledSourceObject.mockResolvedValue({ success: true })
  client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'S4HK900009' }] } as never)
  client.transportDetails.mockResolvedValue({ 'tm:status': 'D' } as never)
  const shell = {
    location: objectUrl(testCase), name: testCase.name, adtType: testCase.type
  }
  client.createControlledSourceObjectShell.mockResolvedValue(shell)
  jest.mocked(client.getStatelessControlledCreationClient!).mockReturnValue(client)
  client.objectStructure.mockImplementation(async (_url, version) => structure(testCase, version || 'inactive'))
  client.lock.mockResolvedValue({ LOCK_HANDLE: 'LOCK-1' } as never)
  client.unLock.mockResolvedValue('')
  client.syntaxCheck.mockResolvedValue([])
  client.activate.mockResolvedValue({ success: true, messages: [], inactive: [] })
  client.getObjectSource.mockResolvedValue(testCase.source.replace(/\n/g, '\r\n'))
  return client
}

function structure(testCase: typeof cases[number], version: string): AbapObjectStructure {
  const metadata = {
    'adtcore:name': testCase.name,
    'adtcore:type': testCase.type,
    'adtcore:version': version,
    'adtcore:changedAt': 0,
    'adtcore:createdAt': 0,
    'adtcore:changedBy': '068157',
    'adtcore:responsible': '068157',
    'adtcore:language': 'ZH'
  }
  if (testCase.kind === 'ABAP_CLASS') {
    return {
      objectUrl: objectUrl(testCase),
      metaData: {
        ...metadata,
        'abapoo:modeled': false,
        'class:abstract': false,
        'class:category': 'generalObjectType',
        'class:final': true,
        'class:sharedMemoryEnabled': false,
        'class:visibility': 'public'
      },
      includes: [{
        'abapsource:sourceUri': './wrong-source-uri',
        'adtcore:changedAt': 0,
        'adtcore:changedBy': '068157',
        'adtcore:createdAt': 0,
        'adtcore:createdBy': '068157',
        'adtcore:name': testCase.name,
        'adtcore:type': 'CLAS/OM',
        'adtcore:version': version,
        'class:includeType': 'main',
        links: [{ href: `./${testCase.name.toLowerCase()}/includes/main`, rel: 'source', type: 'text/plain' }]
      }]
    }
  }
  return {
    objectUrl: objectUrl(testCase),
    metaData: { ...metadata, 'abapsource:sourceUri': `./${testCase.name.toLowerCase()}/source/main` },
    links: []
  }
}

function objectUrl(testCase: typeof cases[number]): string {
  const collection = testCase.kind === 'ABAP_CLASS' ? '/sap/bc/adt/oo/classes'
    : testCase.kind === 'ABAP_INTERFACE' ? '/sap/bc/adt/oo/interfaces'
      : '/sap/bc/adt/programs/includes'
  return `${collection}/${testCase.name.toLowerCase()}`
}

function request(testCase: typeof cases[number]): Record<string, unknown> {
  return {
    objectKind: testCase.kind,
    name: testCase.name,
    description: '受控源码对象',
    packageName: 'Z001',
    transportRequest: 'S4HK900009',
    source: testCase.source
  }
}

function plan(prepared: PreparedRepositoryCreation): RepositoryCreationPlan {
  return {
    creationPlanId: 'plan-1', createdAt: 1, expiresAt: 2, status: 'APPLYING',
    context: { systemHost: 'dev.example.test', client: '300', sapUser: '068157', systemRole: 'DEV', toolProfile: 'development' },
    target: prepared.target, transportRequest: prepared.transportRequest, summary: prepared.summary,
    payloadHash: 'hash', payloadBytes: 1, payload: prepared.payload, stages: [], compensationLimits: prepared.compensationLimits
  }
}

describe('SourceObjectCreationAdapter', () => {
  const context751 = { systemRole: 'DEV', toolProfile: 'development' as const, basisRelease: 751 }

  function package404Client() {
    const client = clientFor(cases[0])
    client.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
    client.runQuery = jest.fn()
      .mockResolvedValueOnce({ columns: [], values: [{ PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'ED1', MASTERLANG: '1' }] })
      .mockResolvedValueOnce({ columns: [], values: [{ SPRAS: '1', LAISO: 'ZH' }] })
    return client
  }

  it('uses the 0.13.3 package identity reader for a 751 CLAS package GET 404', async () => {
    const client = package404Client()
    const observe = jest.fn()
    const adapter = new SourceObjectCreationAdapter('ABAP_CLASS', client, policy, { observe })
    const prepared = await adapter.prepare(request(cases[0]), context751)
    expect((prepared.payload as any).input).toMatchObject({
      basisRelease: 751, language: 'ZH', masterLanguage: 'ZH', masterSystem: 'ED1', responsible: policy.sapUser
    })
    expect(client.runQuery).toHaveBeenNthCalledWith(1,
      "SELECT pgmid, object, obj_name, srcsystem, masterlang FROM tadir WHERE pgmid = 'R3TR' AND object = 'DEVC' AND obj_name = 'Z001'", 2, false)
    expect(client.runQuery).toHaveBeenNthCalledWith(2, "SELECT spras, laiso FROM t002 WHERE spras = '1'", 2, false)
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'repository.package.identity', route: 'tadir-package', status: 'ok', evidence: 'read-observed'
    }))
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(client.transportInfo).toHaveBeenCalledWith('/sap/bc/adt/packages/z001', 'Z001', 'I')
    await adapter.execute(plan(prepared), jest.fn())
    expect(client.activate).toHaveBeenCalledWith(expect.objectContaining({ 'adtcore:type': 'CLAS/OC' }), false)
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledTimes(1)
    expect(client.readControlledPackage).toHaveBeenCalledTimes(1)
    expect(client.runQuery).toHaveBeenCalledTimes(2)
  })

  it('uses configured language only for a proven initial package master language', async () => {
    const previous = process.env.SAP_LANGUAGE
    process.env.SAP_LANGUAGE = 'ZH'
    try {
      const client = package404Client()
      jest.mocked(client.runQuery!).mockReset().mockResolvedValue({ columns: [], values: [{
        PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'ED1', MASTERLANG: ''
      }] } as never)
      const prepared = await new SourceObjectCreationAdapter('ABAP_CLASS', client, policy).prepare(request(cases[0]), context751)
      expect((prepared.payload as any).input).toMatchObject({ masterLanguage: 'ZH', masterSystem: 'ED1' })
      expect(client.runQuery).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === undefined) delete process.env.SAP_LANGUAGE
      else process.env.SAP_LANGUAGE = previous
    }
  })

  it.each([
    [undefined, 404, 'Resource not found'], [816, 404, 'Resource not found'],
    [751, 401, 'Unauthorized'], [751, 403, 'Forbidden'], [751, 404, 'Not authorized'],
    [751, 500, 'Internal error'], [751, 504, 'Timed out']
  ] as const)('keeps CLAS package read failure scoped on BASIS %s HTTP %s', async (basisRelease, status, message) => {
    const client = package404Client()
    client.readControlledPackage.mockRejectedValue(new AdtErrorException(status, {}, '', message))
    await expect(new SourceObjectCreationAdapter('ABAP_CLASS', client, policy).prepare(request(cases[0]), { ...context751, basisRelease }))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: {
        endpoint: '/sap/bc/adt/packages/z001', httpStatus: status
      } } })
    expect(client.runQuery).not.toHaveBeenCalled()
    expect(client.validateControlledSourceObject).not.toHaveBeenCalled()
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
  })

  it('keeps the exact package route when a 751 404 has no query channel', async () => {
    const client = package404Client()
    delete client.runQuery
    await expect(new SourceObjectCreationAdapter('ABAP_CLASS', client, policy).prepare(request(cases[0]), context751))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: {
        endpoint: '/sap/bc/adt/packages/z001', httpStatus: 404
      } } })
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
  })

  it.each(['wrong-package', 'duplicate', 'missing-system', 'missing-language', 'wrong-language'])('rejects unproven fallback identity %s before validation', async kind => {
    const client = package404Client()
    const row: Record<string, string> = { PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'ED1', MASTERLANG: '1' }
    if (kind === 'wrong-package') row.OBJ_NAME = 'ZOTHER'
    if (kind === 'missing-system') delete row.SRCSYSTEM
    if (kind === 'missing-language') delete row.MASTERLANG
    jest.mocked(client.runQuery!).mockReset()
      .mockResolvedValueOnce({ columns: [], values: kind === 'duplicate' ? [row, row] : [row] } as never)
      .mockResolvedValueOnce({ columns: [], values: [{ SPRAS: 'E', LAISO: 'EN' }] } as never)
    await expect(new SourceObjectCreationAdapter('ABAP_CLASS', client, policy).prepare(request(cases[0]), context751))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: {
        endpoint: '/sap/bc/adt/datapreview/freestyle', category: 'PACKAGE_IDENTITY_UNPROVEN'
      } } })
    expect(client.validateControlledSourceObject).not.toHaveBeenCalled()
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
  })

  it.each([
    ['object-search', 'OBJECT_SEARCH', '/sap/bc/adt/repository/informationsystem/search'],
    ['package-search', 'PACKAGE_SEARCH', '/sap/bc/adt/repository/informationsystem/search'],
    ['validation', 'OBJECT_VALIDATION', '/sap/bc/adt/oo/validation/objectname'],
    ['cts', 'CTS_PREFLIGHT', '/sap/bc/adt/cts/transportchecks'],
    ['details', 'CTS_DETAILS', '/sap/bc/adt/cts/transportrequests/S4HK900009']
  ])('identifies the actual %s 404 stage without trying a write route', async (failure, stage, endpoint) => {
    const client = clientFor(cases[0])
    const error = new AdtErrorException(404, {}, '', 'private-backend-response')
    client.runQuery = jest.fn()
    if (failure.endsWith('search')) {
      const original = client.searchObject.getMockImplementation()!
      client.searchObject.mockImplementation(async (...args) => {
        if (args[0] === (failure === 'object-search' ? cases[0].name : 'Z001')) throw error
        return original(...args)
      })
    }
    if (failure === 'validation') client.validateControlledSourceObject.mockRejectedValue(error)
    if (failure === 'cts') client.transportInfo.mockRejectedValue(error)
    if (failure === 'details') client.transportDetails.mockRejectedValue(error)
    const result = await new SourceObjectCreationAdapter('ABAP_CLASS', client, policy)
      .prepare(request(cases[0]), context751).catch(error => error)
    expect(result).toMatchObject({ stage, details: { diagnostic: { stage, endpoint, httpStatus: 404 } } })
    expect(JSON.stringify(result.toResponse())).not.toContain('private-backend-response')
    expect(client.runQuery).not.toHaveBeenCalled()
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(client.lock).not.toHaveBeenCalled()
  })

  it.each([751, 816, undefined])('freezes the independent class activation mode from BASIS %s', async basisRelease => {
    const client = clientFor(cases[0])
    const adapter = new SourceObjectCreationAdapter('ABAP_CLASS', client, policy)
    const prepared = await adapter.prepare(request(cases[0]), { ...context751, basisRelease })
    await adapter.execute(plan(prepared), jest.fn())
    expect(client.activate).toHaveBeenCalledWith(expect.objectContaining({
      'adtcore:uri': objectUrl(cases[0]), 'adtcore:type': 'CLAS/OC', 'adtcore:parentUri': '/sap/bc/adt/packages/z001'
    }), basisRelease !== 751)
  })

  it.each(['shell', 'source', 'activation'])('does not fall back after a CLAS %s dispatch 404', async stage => {
    const client = clientFor(cases[0])
    const adapter = new SourceObjectCreationAdapter('ABAP_CLASS', client, policy)
    const prepared = await adapter.prepare(request(cases[0]), context751)
    const error = new AdtErrorException(404, {}, '', 'Resource not found')
    if (stage === 'shell') client.createControlledSourceObjectShell.mockRejectedValue(error)
    if (stage === 'source') client.setObjectSource.mockRejectedValue(error)
    if (stage === 'activation') client.activate.mockRejectedValue(error)
    client.runQuery = jest.fn()
    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledTimes(1)
    expect(client.readControlledPackage).toHaveBeenCalledTimes(1)
    expect(client.runQuery).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
    expect(client.setObjectSource).toHaveBeenCalledTimes(stage === 'shell' ? 0 : 1)
    expect(client.activate).toHaveBeenCalledTimes(stage === 'activation' ? 1 : 0)
  })

  it.each(cases)('prepares without writes and executes the complete $kind lifecycle', async testCase => {
    const client = clientFor(testCase)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(prepared.review).toMatchObject({
      objectKind: testCase.kind, name: testCase.name, source: testCase.source,
      shellContract: { adtType: testCase.type, objectUrl: objectUrl(testCase) }
    })

    const stages: string[] = []
    await expect(adapter.execute(plan(prepared), stage => stages.push(stage))).resolves.toMatchObject({
      actualResources: [{ type: testCase.type, name: testCase.name }]
    })
    expect(client.setObjectSource).toHaveBeenCalledWith(
      testCase.sourceUrl, testCase.source, 'LOCK-1', 'S4HK900009'
    )
    expect(client.syntaxCheck).toHaveBeenCalledWith(
      testCase.sourceUrl, objectUrl(testCase), testCase.source, undefined, 'active'
    )
    expect(client.activate).toHaveBeenCalledTimes(1)
    expect(stages).toEqual([
      'REVALIDATE_ABSENCE', 'VALIDATE_TRANSPORT', 'CREATE_SHELL', 'RESOLVE_CREATED_OBJECT',
      'LOCK_RESOURCE', 'WRITE_SOURCE', 'RUN_CHECKS', 'UNLOCK_RESOURCE', 'ACTIVATE_OBJECT',
      'VERIFY_ACTIVE_OBJECT', 'VERIFY_SOURCE'
    ])
  })

  it('uses a stateless client for class shell and reads while retaining stateful mutations', async () => {
    const testCase = cases[0]
    const client = clientFor(testCase)
    const stateless = {
      ...client,
      createControlledSourceObjectShell: jest.fn().mockResolvedValue({
        location: objectUrl(testCase), name: testCase.name, adtType: testCase.type
      }),
      objectStructure: jest.fn().mockImplementation(async (_url, version) => structure(testCase, version || 'inactive')),
      getObjectSource: jest.fn().mockResolvedValue(testCase.source.replace(/\n/g, '\r\n')),
      setObjectSource: jest.fn().mockResolvedValue(undefined),
      syntaxCheck: jest.fn().mockResolvedValue([]),
      activate: jest.fn().mockResolvedValue({ success: true, messages: [], inactive: [] })
    } as jest.Mocked<ControlledCreationAdtClient>
    jest.mocked(client.getStatelessControlledCreationClient!).mockReturnValue(stateless)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)

    await expect(adapter.execute(plan(await adapter.prepare(request(testCase))), jest.fn())).resolves.toBeDefined()

    expect(stateless.createControlledSourceObjectShell).toHaveBeenCalledTimes(1)
    expect(stateless.objectStructure).toHaveBeenLastCalledWith(objectUrl(testCase), 'workingArea')
    expect(client.createControlledSourceObjectShell).not.toHaveBeenCalled()
    expect(stateless.setObjectSource).not.toHaveBeenCalled()
    expect(stateless.syntaxCheck).not.toHaveBeenCalled()
    expect(stateless.activate).not.toHaveBeenCalled()
    expect(client.lock).toHaveBeenCalledWith(objectUrl(testCase), 'MODIFY')
    expect(client.setObjectSource).toHaveBeenCalledTimes(1)
    expect(client.syntaxCheck).toHaveBeenCalledTimes(1)
    expect(client.activate).toHaveBeenCalledTimes(1)
    expect(client.unLock).toHaveBeenCalledWith(objectUrl(testCase), 'LOCK-1')
  })

  it('proves exact ownership before writing after HTTP 200 without Location', async () => {
    const testCase = cases[1]
    const client = clientFor(testCase)
    client.readControlledPackage.mockResolvedValue({
      name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'SAP', responsible: 'SAP'
    })
    let shellCreated = false
    client.createControlledSourceObjectShell.mockImplementation(async () => {
      shellCreated = true
      return {
        location: objectUrl(testCase), name: testCase.name, adtType: testCase.type,
        ownershipEvidence: 'POST_CREATE_READBACK_REQUIRED'
      }
    })
    client.searchObject.mockImplementation(async name => {
      if (name === 'Z001') return [{
        'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
      }]
      return shellCreated && name === testCase.name ? [{
        'adtcore:name': testCase.name, 'adtcore:type': testCase.type,
        'adtcore:uri': objectUrl(testCase), 'adtcore:packageName': 'Z001'
      }] : []
    })
    client.objectStructure.mockImplementation(async () => {
      const value = structure(testCase, 'active')
      return {
        ...value,
        metaData: {
          ...value.metaData,
          'adtcore:description': '受控源码对象', 'adtcore:masterLanguage': 'ZH',
          'adtcore:masterSystem': 'S4H', 'adtcore:responsible': '68157'
        }
      } as AbapObjectStructure
    })
    client.transportInfo.mockResolvedValue({
      OBJECTNAME: testCase.name, URI: objectUrl(testCase),
      TRANSPORTS: [{ TRKORR: 'S4HK900009' }]
    } as never)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))
    const stages: string[] = []

    await expect(adapter.execute(plan(prepared), stage => stages.push(stage))).resolves.toMatchObject({
      actualResources: [{ type: testCase.type, name: testCase.name }]
    })
    if (testCase.kind === 'ABAP_CLASS') {
      expect(client.getStatelessControlledCreationClient).toHaveBeenCalledTimes(1)
    } else {
      expect(client.getStatelessControlledCreationClient).not.toHaveBeenCalled()
    }
    expect(client.createControlledSourceObjectShell).toHaveBeenCalledWith(expect.objectContaining({ name: testCase.name }))
    expect(stages).toContain('PROVE_SHELL_OWNERSHIP')
    expect(client.setObjectSource).toHaveBeenCalledTimes(1)
  })

  it('uses the authenticated user when the parent package exposes SAP responsibility', async () => {
    const testCase = cases[1]
    const client = clientFor(testCase)
    client.readControlledPackage.mockResolvedValue({
      name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'S4H', responsible: 'SAP'
    })
    const prepared = await new SourceObjectCreationAdapter(testCase.kind, client, policy).prepare(request(testCase))
    expect((prepared.payload as any).input.responsible).toBe('068157')
  })

  it('keeps HTTP 200 ownership unknown when exact readback evidence is missing', async () => {
    const testCase = cases[1]
    const client = clientFor(testCase)
    client.createControlledSourceObjectShell.mockResolvedValue({
      location: objectUrl(testCase), name: testCase.name, adtType: testCase.type,
      ownershipEvidence: 'POST_CREATE_READBACK_REQUIRED'
    })
    const prepared = await new SourceObjectCreationAdapter(testCase.kind, client, policy).prepare(request(testCase))
    const executionPlan = plan(prepared)

    await expect(new SourceObjectCreationAdapter(testCase.kind, client, policy).execute(executionPlan, jest.fn()))
      .rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(executionPlan.actualResources).toBeUndefined()
    expect(client.lock).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
  })

  it('accepts an include description proven by exact search when active metadata omits it', async () => {
    const testCase = cases[2]
    const client = clientFor(testCase)
    let shellCreated = false
    client.createControlledSourceObjectShell.mockResolvedValue({
      location: objectUrl(testCase), name: testCase.name, adtType: testCase.type,
      ownershipEvidence: 'POST_CREATE_READBACK_REQUIRED'
    })
    client.searchObject.mockImplementation(async name => name === 'Z001' ? [{
      'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
    }] : shellCreated ? [{
      'adtcore:name': testCase.name, 'adtcore:type': testCase.type,
      'adtcore:uri': objectUrl(testCase), 'adtcore:packageName': 'Z001', 'adtcore:description': '受控源码对象'
    }] : [])
    client.createControlledSourceObjectShell.mockImplementation(async () => {
      shellCreated = true
      return { location: objectUrl(testCase), name: testCase.name, adtType: testCase.type, ownershipEvidence: 'POST_CREATE_READBACK_REQUIRED' }
    })
    client.objectStructure.mockImplementation(async () => {
      const value = structure(testCase, 'active')
      return { ...value, metaData: {
        ...value.metaData, 'adtcore:masterLanguage': 'ZH', 'adtcore:masterSystem': 'S4H'
      } } as AbapObjectStructure
    })
    client.transportInfo.mockResolvedValue({
      OBJECTNAME: testCase.name, URI: objectUrl(testCase), TRANSPORTS: [{ TRKORR: 'S4HK900009' }]
    } as never)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))
    await expect(adapter.execute(plan(prepared), jest.fn())).resolves.toBeDefined()
  })

  it('preserves a source-write unknown outcome when unlock also fails', async () => {
    const testCase = cases[0]
    const client = clientFor(testCase)
    client.setObjectSource.mockRejectedValue(new Error('socket reset after PUT'))
    client.unLock.mockRejectedValue(new Error('unlock response lost'))
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))

    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow('Source write outcome is unknown')
    expect(client.unLock).toHaveBeenCalledTimes(1)
    expect(client.activate).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
  })

  it('treats an activation exception as unknown without retrying', async () => {
    const testCase = cases[1]
    const client = clientFor(testCase)
    client.activate.mockRejectedValue(new Error('activation timeout'))
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))

    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(client.activate).toHaveBeenCalledTimes(1)
    expect(client.getObjectSource).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
  })

  it('rejects a source URL outside the created object resource before locking', async () => {
    const testCase = cases[1]
    const client = clientFor(testCase)
    client.objectStructure.mockResolvedValue({
      ...structure(testCase, 'inactive'),
      metaData: {
        ...structure(testCase, 'inactive').metaData,
        'abapsource:sourceUri': '../programs/includes/zother/source/main'
      }
    } as AbapObjectStructure)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))

    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow('controlled source URL')
    expect(client.lock).not.toHaveBeenCalled()
    expect(client.setObjectSource).not.toHaveBeenCalled()
  })

  it('compensates only the exact object owned by the current plan', async () => {
    const testCase = cases[2]
    const client = clientFor(testCase)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    const prepared = await adapter.prepare(request(testCase))
    const owned = plan(prepared)
    owned.actualResources = [{ type: testCase.type, name: testCase.name }]

    await expect(adapter.compensate!(owned, jest.fn())).resolves.toBe(true)
    expect(client.deleteObject).toHaveBeenCalledWith(objectUrl(testCase), 'LOCK-1', 'S4HK900009')
    await expect(adapter.compensate!(plan(prepared), jest.fn())).resolves.toBe(false)
    expect(client.deleteObject).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['ABAP_CLASS', 'ZCL_MCP_TEST', 'CLASS zcl_other DEFINITION. ENDCLASS. CLASS zcl_other IMPLEMENTATION. ENDCLASS.'],
    ['ABAP_INTERFACE', 'ZIF_MCP_TEST', 'INTERFACE zif_other. ENDINTERFACE.']
  ] as Array<[ControlledSourceObjectKind, string, string]>)('rejects a mismatched %s source frame before any SAP call', async (kind, name, source) => {
    const client = baseClient()
    const adapter = new SourceObjectCreationAdapter(kind, client, policy)
    await expect(adapter.prepare({
      objectKind: kind, name, description: 'Mismatch', packageName: 'Z001',
      transportRequest: 'S4HK900009', source
    })).rejects.toThrow(name)
    expect(client.searchObject).not.toHaveBeenCalled()
  })

  it('rejects class source or SAP metadata that drifts from the public final contract', async () => {
    const testCase = cases[0]
    const client = clientFor(testCase)
    const adapter = new SourceObjectCreationAdapter(testCase.kind, client, policy)
    await expect(adapter.prepare({
      ...request(testCase),
      source: 'CLASS zcl_mcp_test DEFINITION PUBLIC CREATE PUBLIC.\nENDCLASS.\nCLASS zcl_mcp_test IMPLEMENTATION.\nENDCLASS.\n'
    })).rejects.toThrow('public and final')
    expect(client.searchObject).not.toHaveBeenCalled()

    const prepared = await adapter.prepare(request(testCase))
    const drifted = structure(testCase, 'inactive')
    if (!isClassStructure(drifted)) throw new Error('Expected class structure fixture.')
    drifted.metaData['class:final'] = false
    client.objectStructure.mockResolvedValue(drifted)
    await expect(adapter.execute(plan(prepared), jest.fn())).rejects.toThrow('public and final contract')
    expect(client.lock).not.toHaveBeenCalled()
  })
})
