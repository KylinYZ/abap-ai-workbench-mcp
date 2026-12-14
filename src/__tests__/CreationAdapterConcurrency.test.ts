import { describe, expect, it, vi } from 'vitest'
import { LockObjectCreationAdapter } from '../safe/adapters/LockObjectCreationAdapter.js'
import { MessageClassCreationAdapter } from '../safe/adapters/MessageClassCreationAdapter.js'
import type { ControlledCreationAdtClient } from '../safe/adapters/controlledCreationTools.js'
import type { RepositoryCreationPlan } from '../safe/repositoryCreationTypes.js'
import { SafetyPolicy } from '../safe/SafetyPolicy.js'

const context = {
  systemHost: 'dev.example.test', client: '300', sapUser: 'DEVELOPER',
  systemRole: 'DEV', toolProfile: 'development' as const
}
const policy = new SafetyPolicy({
  sapUrl: 'https://dev.example.test', sapClient: context.client, sapUser: context.sapUser,
  systemRole: context.systemRole, toolProfile: context.toolProfile,
  allowedHosts: context.systemHost, allowedClients: context.client, allowedNamespaces: 'Z', auditPath: './audit'
})
const packageUrl = '/sap/bc/adt/packages/zpkg'
const searchEndpoint = '/sap/bc/adt/repository/informationsystem/search'
const request = { name: 'ZMSG', description: 'Messages', packageName: 'ZPKG', transportRequest: 'S4HK900009' }

function mockSession() {
  const events: string[] = []
  async function read<T>(label: string, value: T): Promise<T> {
    events.push(`start ${label}`)
    await Promise.resolve()
    events.push(`finish ${label}`)
    return value
  }
  const mocks = {
    searchObject: vi.fn((name: string) => read(`search ${name}`, name === request.packageName
      ? [{ 'adtcore:name': name, 'adtcore:type': 'DEVC/K', 'adtcore:uri': packageUrl }]
      : [])),
    readControlledPackage: vi.fn(() => read('package metadata', {
      name: request.packageName, language: 'EN', masterLanguage: 'EN', masterSystem: 'S4H', responsible: context.sapUser
    })),
    validateNewObject: vi.fn(() => read('validation', { success: true })),
    transportInfo: vi.fn(() => read('transport preflight', { TRANSPORTS: [{ TRKORR: request.transportRequest }] })),
    transportDetails: vi.fn(() => read('transport details', { 'tm:status': 'D' })),
    createObjectStateless: vi.fn()
  }
  return { client: mocks as unknown as ControlledCreationAdtClient, mocks, events }
}

describe('Creation adapter main ADT session', () => {
  it('completes each preview request before starting the next', async () => {
    const { client, events } = mockSession()
    await expect(new MessageClassCreationAdapter(client, policy).prepare(request, context)).resolves.toMatchObject({
      target: { objectName: request.name }, transportRequest: request.transportRequest
    })
    expect(events).toEqual([
      'start search ZMSG', 'finish search ZMSG',
      'start search ZPKG', 'finish search ZPKG',
      'start package metadata', 'finish package metadata',
      'start validation', 'finish validation',
      'start transport preflight', 'finish transport preflight',
      'start transport details', 'finish transport details'
    ])
  })

  it('keeps the object-search diagnostic and does not start the package search on rejection', async () => {
    const { client, mocks } = mockSession()
    mocks.searchObject.mockRejectedValueOnce(new Error('target search failed'))

    await expect(new MessageClassCreationAdapter(client, policy).prepare(request, context)).rejects.toMatchObject({
      stage: 'OBJECT_SEARCH', details: { diagnostic: { stage: 'OBJECT_SEARCH', endpoint: searchEndpoint } }
    })
    expect(mocks.searchObject.mock.calls).toEqual([[request.name, 'MSAG/N', 10]])
    expect(mocks.readControlledPackage).not.toHaveBeenCalled()
  })

  it('does not start the primary-table search when the package search fails', async () => {
    const { client, mocks, events } = mockSession()
    const failure = new Error('package search failed')
    mocks.searchObject.mockImplementationOnce(async name => {
      events.push(`start search ${name}`)
      await Promise.resolve()
      events.push(`finish search ${name}`)
      return []
    })
    mocks.searchObject.mockRejectedValueOnce(failure)

    await expect(new LockObjectCreationAdapter(client, policy).prepare({
      ...request, name: 'EZLOCK', primaryTable: 'ZTABLE'
    })).rejects.toBe(failure)
    expect(mocks.searchObject.mock.calls).toEqual([['EZLOCK', 'ENQU/DL', 10], ['ZPKG', 'DEVC/K', 10]])
    expect(events).toEqual(['start search EZLOCK', 'finish search EZLOCK'])
  })

  it('keeps the CTS details diagnostic when the second transport read fails', async () => {
    const { client, mocks, events } = mockSession()
    mocks.transportDetails.mockRejectedValueOnce(new Error('transport details failed'))

    await expect(new MessageClassCreationAdapter(client, policy).prepare(request, context)).rejects.toMatchObject({
      stage: 'CTS_DETAILS', details: { diagnostic: { endpoint: `/sap/bc/adt/cts/transportrequests/${request.transportRequest}` } }
    })
    expect(events.slice(-2)).toEqual(['start transport preflight', 'finish transport preflight'])
  })

  it('does not leave a transport details request in flight when apply preflight fails', async () => {
    const { client, mocks } = mockSession()
    const adapter = new MessageClassCreationAdapter(client, policy)
    const prepared = await adapter.prepare(request, context)
    const plan: RepositoryCreationPlan = {
      ...prepared, context, creationPlanId: 'plan-1', status: 'APPLYING',
      createdAt: 1, expiresAt: 2, payloadHash: 'hash', payloadBytes: 1, stages: []
    }
    const failure = new Error('transport preflight failed')
    mocks.transportInfo.mockRejectedValueOnce(failure)
    let finishDetails!: (details: { 'tm:status': string }) => void
    const pendingDetails = new Promise<{ 'tm:status': string }>(resolve => { finishDetails = resolve })
    mocks.transportDetails.mockClear().mockReturnValueOnce(pendingDetails)

    try {
      const recordStage = vi.fn()
      await expect(adapter.execute(plan, recordStage)).rejects.toBe(failure)
      expect(mocks.transportDetails).not.toHaveBeenCalled()
      expect(mocks.createObjectStateless).not.toHaveBeenCalled()
      expect(recordStage.mock.calls).toEqual([['REVALIDATE_ABSENCE', true]])
    } finally {
      finishDetails({ 'tm:status': 'D' })
    }
  })
})
