import { MessageClassCreationAdapter } from '../safe/adapters/MessageClassCreationAdapter'
import type { ControlledCreationAdtClient } from '../safe/adapters/controlledCreationTools'
import { AdtErrorException } from '../adt/AdtException'
import { RepositoryCreationOutcomeUnknownError, RepositoryObjectCreationWorkflow } from '../safe/RepositoryObjectCreationWorkflow'
import { RepositoryObjectCreationRegistry } from '../safe/RepositoryObjectCreationRegistry'
import { RepositoryObjectCreationPlanStore } from '../safe/RepositoryObjectCreationPlanStore'
import { INITIAL_REPOSITORY_CREATION_CAPABILITIES } from '../safe/repositoryCreationCapabilities'
import type { PreparedRepositoryCreation, RepositoryCreationPlan } from '../safe/repositoryCreationTypes'
import { SafetyPolicy } from '../safe/SafetyPolicy'

const policy = new SafetyPolicy({
  sapUrl: 'https://dev.example.test', sapClient: '300', sapUser: '068157', systemRole: 'DEV',
  allowedHosts: 'dev.example.test', allowedClients: '300', allowedNamespaces: 'Z', auditPath: './audit', toolProfile: 'development'
})
const context = { systemRole: 'DEV', toolProfile: 'development' as const, systemHost: 'dev.example.test', client: '300', sapUser: '068157' }
const packageEntry = { PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'Q21', MASTERLANG: 'D' }
const createRequest = { objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009' }

function client(): jest.Mocked<ControlledCreationAdtClient> {
  return {
    searchObject: jest.fn(), transportInfo: jest.fn(), transportDetails: jest.fn(), readControlledPackage: jest.fn(), runQuery: jest.fn(),
    validateNewObject: jest.fn(), createObject: jest.fn(), createObjectStateless: jest.fn(), objectStructure: jest.fn(), getObjectSource: jest.fn(), setObjectSource: jest.fn(),
    activate: jest.fn(), lock: jest.fn(), unLock: jest.fn(), deleteObject: jest.fn()
  } as unknown as jest.Mocked<ControlledCreationAdtClient>
}

function configured(): jest.Mocked<ControlledCreationAdtClient> {
  const value = client()
  let source = '<?xml version="1.0"?><mc:messageClass xmlns:mc="http://www.sap.com/adt/MessageClass" xmlns:adtcore="http://www.sap.com/adt/core" adtcore:name="ZMSG"><adtcore:packageRef adtcore:name="Z001"/></mc:messageClass>'
  value.searchObject.mockImplementation(async name => name === 'Z001'
    ? [{ 'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001' }]
    : [])
  value.readControlledPackage.mockResolvedValue({ name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'S4H', responsible: '068157' })
  ;(value.validateNewObject as jest.Mock).mockResolvedValue({ success: true })
  value.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'S4HK900009' }] } as never)
  value.transportDetails.mockResolvedValue({ 'tm:status': 'D' } as never)
  ;(value.createObjectStateless as jest.Mock).mockResolvedValue(undefined)
  value.objectStructure.mockImplementation(async url => ({ objectUrl: url, metaData: { 'adtcore:name': 'ZMSG', 'adtcore:type': 'MSAG/N' }, links: [] } as never))
  value.getObjectSource.mockImplementation(async () => source)
  value.setObjectSource.mockImplementation(async (_url, nextSource) => { source = nextSource })
  value.lock.mockResolvedValue({ LOCK_HANDLE: 'LOCK-1' } as never)
  value.unLock.mockResolvedValue('')
  value.activate.mockResolvedValue({ success: true, messages: [], inactive: [] } as never)
  return value
}

function plan(prepared: PreparedRepositoryCreation): RepositoryCreationPlan {
  return { creationPlanId: 'plan-1', createdAt: 1, expiresAt: 2, status: 'APPLYING', context: { systemHost: 'dev.example.test', client: '300', sapUser: '068157', systemRole: 'DEV', toolProfile: 'development' }, target: prepared.target, transportRequest: prepared.transportRequest, summary: prepared.summary, payloadHash: 'hash', payloadBytes: 1, payload: prepared.payload, stages: [], compensationLimits: prepared.compensationLimits }
}

describe('MessageClassCreationAdapter', () => {
  it('uses the resolved 751 release to prove package identity before freezing an executable message class plan', async () => {
    const value = configured()
    value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
    const query = value.runQuery as jest.Mock
    query.mockResolvedValueOnce({ columns: [], values: [packageEntry] })
      .mockResolvedValueOnce({ columns: [], values: [{ SPRAS: 'D', LAISO: 'DE' }] })
    const workflow = new RepositoryObjectCreationWorkflow(
      new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES), context,
      new RepositoryObjectCreationPlanStore(60_000, () => 1000, () => 'legacy-message-plan'),
      [new MessageClassCreationAdapter(value, policy)], async () => 751
    )
    await expect(workflow.preview(createRequest)).resolves.toMatchObject({ status: 'preview' })
    expect(value.createObjectStateless).not.toHaveBeenCalled()
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("WHERE pgmid = 'R3TR' AND object = 'DEVC' AND obj_name = 'Z001'"), 2, false)
    expect(query).toHaveBeenNthCalledWith(2, "SELECT spras, laiso FROM t002 WHERE spras = 'D'", 2, false)
    await expect(workflow.apply('legacy-message-plan')).resolves.toMatchObject({ status: 'success', plan: { status: 'APPLIED' } })
    expect(value.createObjectStateless).toHaveBeenCalledWith(expect.objectContaining({ language: 'DE', masterLanguage: 'DE', masterSystem: 'Q21', responsible: context.sapUser }))
  })

  it.each([[752, 404, 'Resource not found'], [undefined, 404, 'Resource not found'], [751, 403, 'Forbidden'],
    [751, 404, 'Not authorized'], [751, 500, 'Failure']])('keeps the package failure for release %s and HTTP %s (%s)', async (basisRelease, status, message) => {
    const value = configured()
    value.readControlledPackage.mockRejectedValue(new AdtErrorException(status, {}, '', message))
    await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease }))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { httpStatus: status } } })
    expect(value.runQuery).not.toHaveBeenCalled()
  })

  it.each([
    { values: [] }, { values: [packageEntry, packageEntry] },
    { values: [{ ...packageEntry, OBJ_NAME: 'ZOTHER' }] }, { values: [{ ...packageEntry, SRCSYSTEM: '' }] }
  ])('rejects missing, ambiguous or mismatched package evidence %#', async ({ values }) => {
      const value = configured()
      value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
      ;(value.runQuery as jest.Mock).mockResolvedValue({ columns: [], values })
      await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease: 751 }))
        .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { category: 'PACKAGE_IDENTITY_UNPROVEN' } } })
      expect(value.transportInfo).not.toHaveBeenCalled()
    }
  )

  it('falls back to the configured language when a 751 package has an empty master language', async () => {
    const originalLanguage = process.env.SAP_LANGUAGE
    process.env.SAP_LANGUAGE = 'ZH'
    try {
      const value = configured()
      value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
      ;(value.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [], values: [{ ...packageEntry, MASTERLANG: '' }] })
      const workflow = new RepositoryObjectCreationWorkflow(
        new RepositoryObjectCreationRegistry(INITIAL_REPOSITORY_CREATION_CAPABILITIES), context,
        new RepositoryObjectCreationPlanStore(60_000, () => 1000, () => 'legacy-masterlang-plan'),
        [new MessageClassCreationAdapter(value, policy)], async () => 751
      )
      await expect(workflow.preview(createRequest)).resolves.toMatchObject({ status: 'preview' })
      expect(value.runQuery).toHaveBeenCalledTimes(1)
      expect(value.createObjectStateless).not.toHaveBeenCalled()
      await expect(workflow.apply('legacy-masterlang-plan')).resolves.toMatchObject({ status: 'success' })
      expect(value.createObjectStateless).toHaveBeenCalledWith(expect.objectContaining({
        language: 'ZH', masterLanguage: 'ZH', masterSystem: 'Q21', responsible: context.sapUser
      }))
    } finally {
      if (originalLanguage === undefined) delete process.env.SAP_LANGUAGE
      else process.env.SAP_LANGUAGE = originalLanguage
    }
  })

  it('rejects an empty master language without a valid configured language', async () => {
    const originalLanguage = process.env.SAP_LANGUAGE
    delete process.env.SAP_LANGUAGE
    try {
      const value = configured()
      value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
      ;(value.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [], values: [{ ...packageEntry, MASTERLANG: '' }] })
      await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease: 751 }))
        .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { category: 'PACKAGE_IDENTITY_UNPROVEN' } } })
      expect(value.runQuery).toHaveBeenCalledTimes(1)
    } finally {
      if (originalLanguage === undefined) delete process.env.SAP_LANGUAGE
      else process.env.SAP_LANGUAGE = originalLanguage
    }
  })

  it('rejects a malformed non-string master language before using the configured language', async () => {
    const value = configured()
    value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
    ;(value.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [], values: [{ ...packageEntry, MASTERLANG: 42 }] })
    await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease: 751 }))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { category: 'PACKAGE_IDENTITY_UNPROVEN' } } })
    expect(value.transportInfo).not.toHaveBeenCalled()
  })

  const { MASTERLANG: originalMasterLang, ...entryWithoutLanguage } = packageEntry

  it.each([
    { ...entryWithoutLanguage, MASTERLANG: null },
    entryWithoutLanguage,
    { ...entryWithoutLanguage, MASTERLANG: '   ' }
  ])('allows an initial projected master language to use the configured language %#', async row => {
    const originalLanguage = process.env.SAP_LANGUAGE
    process.env.SAP_LANGUAGE = 'ZH'
    try {
      const value = configured()
      value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
      ;(value.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [{ name: 'TADIR.MASTERLANG' }], values: [row] })
      const adapter = new MessageClassCreationAdapter(value, policy)
      const prepared = await adapter.prepare(createRequest, { ...context, basisRelease: 751 })
      expect(prepared.payload).toMatchObject({ language: 'ZH', masterLanguage: 'ZH', masterSystem: 'Q21' })
      expect(value.runQuery).toHaveBeenCalledTimes(1)
    } finally {
      if (originalLanguage === undefined) delete process.env.SAP_LANGUAGE
      else process.env.SAP_LANGUAGE = originalLanguage
    }
  })

  it.each([
    entryWithoutLanguage, { ...packageEntry, MASTERLANG: 'ZZ' }
  ])('rejects a missing projection or a malformed non-empty master language %#', async row => {
    const value = configured()
    value.readControlledPackage.mockRejectedValue(new AdtErrorException(404, {}, '', 'Resource not found'))
    ;(value.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [], values: [row] })
    await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease: 751 }))
      .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { category: 'PACKAGE_IDENTITY_UNPROVEN' } } })
    expect(value.transportInfo).not.toHaveBeenCalled()
  })

  it.each([
    ['OBJECT_SEARCH', 'searchObject', '/sap/bc/adt/repository/informationsystem/search'],
    ['PACKAGE_METADATA', 'readControlledPackage', '/sap/bc/adt/packages/z001'],
    ['OBJECT_VALIDATION', 'validateNewObject', '/sap/bc/adt/messageclass/validation'],
    ['CTS_PREFLIGHT', 'transportInfo', '/sap/bc/adt/cts/transportchecks'],
    ['CTS_DETAILS', 'transportDetails', '/sap/bc/adt/cts/transportrequests/S4HK900009']
  ])('reports %s with its actual endpoint and retains the failure boundary', async (stage, method, endpoint) => {
    const value = configured()
    ;(value[method as keyof typeof value] as jest.Mock).mockRejectedValue({ response: { status: 404, body: 'SECRET_BODY' } })
    const adapter = new MessageClassCreationAdapter(value, policy)
    const error = await adapter.prepare({ name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009' }).catch(failure => failure)
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', stage, details: { diagnostic: { stage, endpoint, category: 'HTTP_ERROR', httpStatus: 404 } } })
    expect(JSON.stringify(error.toResponse())).not.toMatch(/SECRET|UNSUPPORTED_ON_RELEASE/)
    expect(value.createObjectStateless).not.toHaveBeenCalled()
  })

  it('distinguishes package search from target search and preserves authorization classification', async () => {
    const value = configured()
    value.searchObject.mockImplementation(async name => {
      if (name === 'Z001') throw { response: { status: 403, body: 'SECRET_BODY' } }
      return []
    })
    const adapter = new MessageClassCreationAdapter(value, policy)
    await expect(adapter.prepare({ name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009' }))
      .rejects.toMatchObject({ stage: 'PACKAGE_SEARCH', details: { diagnostic: { category: 'AUTHORIZATION_DENIED', httpStatus: 403 } } })
  })

  it('rejects an already released CTS request inside the legacy user request tree', async () => {
    const value = configured()
    value.transportDetails.mockResolvedValue({
      detailsResponse: {
        shape: 'USER_WORKBENCH_TREE', requestedNumber: 'S4HK900009',
        matchingRequests: [{ number: 'S4HK900009', status: 'R', released: true, type: 'K' }]
      }
    } as never)
    await expect(new MessageClassCreationAdapter(value, policy).prepare(createRequest, { ...context, basisRelease: 751 }))
      .rejects.toMatchObject({ code: 'TRANSPORT_INVALID' })
    expect(value.createObjectStateless).not.toHaveBeenCalled()
  })

  it('creates a shell, writes bounded message XML, activates, and verifies active content', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const prepared = await adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [{ number: '001', text: 'Hello "SAP" & users' }] })
    const stages: string[] = []
    await expect(adapter.execute(plan(prepared), stage => stages.push(stage))).resolves.toMatchObject({ actualResources: [{ type: 'MSAG/N', name: 'ZMSG' }] })
    expect(value.createObjectStateless).toHaveBeenCalledWith(expect.objectContaining({ objtype: 'MSAG/N', contentType: 'application/*' }))
    expect(value.createObject).not.toHaveBeenCalled()
    expect(value.setObjectSource).toHaveBeenCalledWith(expect.stringContaining('/sap/bc/adt/messageclass/zmsg'), expect.stringContaining('mc:msgno="001" mc:msgtext="Hello &quot;SAP&quot; &amp; users"'), 'LOCK-1', 'S4HK900009')
    expect(stages).toEqual(['REVALIDATE_ABSENCE', 'VALIDATE_TRANSPORT', 'CREATE_SHELL', 'RESOLVE_CREATED_OBJECT', 'LOCK_RESOURCE', 'WRITE_SOURCE', 'UNLOCK_RESOURCE', 'ACTIVATE_OBJECT', 'VERIFY_ACTIVE_OBJECT', 'VERIFY_SOURCE'])
  })

  it('rejects duplicate numbers and overlong text before SAP validation', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const base = { objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009' }
    await expect(adapter.prepare({ ...base, messages: [{ number: '001', text: 'A' }, { number: '001', text: 'B' }] })).rejects.toThrow('duplicated')
    await expect(adapter.prepare({ ...base, messages: [{ number: '002', text: 'x'.repeat(73) }] })).rejects.toThrow('1-72')
    expect(value.validateNewObject).not.toHaveBeenCalled()
  })

  it('rejects preview when stateless message class creation is unavailable', async () => {
    const value = configured()
    value.createObjectStateless = undefined
    const adapter = new MessageClassCreationAdapter(value, policy)

    await expect(adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [] }))
      .rejects.toThrow('Controlled stateless message class creation is unavailable')
    expect(value.validateNewObject).not.toHaveBeenCalled()
    expect(value.createObject).not.toHaveBeenCalled()
  })

  it('keeps an uncertain stateless create outcome unknown without retry or compensation ownership', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const prepared = await adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [] })
    ;(value.createObjectStateless as jest.Mock).mockRejectedValue(new Error('timeout after POST'))
    const creationPlan = plan(prepared)

    await expect(adapter.execute(creationPlan, jest.fn())).rejects.toBeInstanceOf(RepositoryCreationOutcomeUnknownError)
    expect(value.createObjectStateless).toHaveBeenCalledTimes(1)
    expect(value.lock).not.toHaveBeenCalled()
    expect(value.deleteObject).not.toHaveBeenCalled()
    expect(creationPlan.actualResources).toBeUndefined()
  })

  it('unlocks a compensation lock when deletion fails', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const prepared = await adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [] })
    const creationPlan = plan(prepared)
    creationPlan.actualResources = [{ type: 'MSAG/N', name: 'ZMSG' }]
    value.deleteObject.mockRejectedValue(new Error('使用者 068157 当前编辑 ZMSG'))
    const stages: Array<[string, boolean, string | undefined]> = []

    await expect(adapter.compensate(creationPlan, (stage, success, message) => stages.push([stage, success, message])))
      .rejects.toThrow('Message class compensation outcome is unknown: 使用者 068157 当前编辑 ZMSG')
    expect(value.unLock).toHaveBeenCalledWith('/sap/bc/adt/messageclass/zmsg', 'LOCK-1')
    expect(stages).toEqual([
      ['COMPENSATION_LOCK_RESOURCE', true, undefined],
      ['COMPENSATION_UNLOCK_RESOURCE', true, undefined]
    ])
  })

  it('does not unlock an object after successful compensation deletion', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const prepared = await adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [] })
    const creationPlan = plan(prepared)
    creationPlan.actualResources = [{ type: 'MSAG/N', name: 'ZMSG' }]
    const stages: Array<[string, boolean, string | undefined]> = []

    await expect(adapter.compensate(creationPlan, (stage, success, message) => stages.push([stage, success, message])))
      .resolves.toBe(true)
    expect(value.deleteObject).toHaveBeenCalledWith('/sap/bc/adt/messageclass/zmsg', 'LOCK-1', 'S4HK900009')
    expect(value.unLock).not.toHaveBeenCalled()
    expect(stages).toEqual([
      ['COMPENSATION_LOCK_RESOURCE', true, undefined],
      ['COMPENSATE_CREATED_OBJECT', true, undefined]
    ])
  })

  it('preserves the deletion error when compensation unlock also fails', async () => {
    const value = configured()
    const adapter = new MessageClassCreationAdapter(value, policy)
    const prepared = await adapter.prepare({ objectKind: 'MESSAGE_CLASS', name: 'ZMSG', description: 'Messages', packageName: 'Z001', transportRequest: 'S4HK900009', messages: [] })
    const creationPlan = plan(prepared)
    creationPlan.actualResources = [{ type: 'MSAG/N', name: 'ZMSG' }]
    value.deleteObject.mockRejectedValue(new Error('delete rejected'))
    value.unLock.mockRejectedValue(new Error('unlock rejected'))
    const stages: Array<[string, boolean, string | undefined]> = []

    await expect(adapter.compensate(creationPlan, (stage, success, message) => stages.push([stage, success, message])))
      .rejects.toThrow('Message class compensation outcome is unknown: delete rejected')
    expect(stages).toEqual([
      ['COMPENSATION_LOCK_RESOURCE', true, undefined],
      ['COMPENSATION_UNLOCK_RESOURCE', false, 'unlock rejected']
    ])
  })
})
