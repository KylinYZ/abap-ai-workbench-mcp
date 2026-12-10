import { AdtErrorException } from '../adt/AdtException'
import type { ControlledPackageDocument } from '../adt/index.js'
import { readCreationPackageIdentity } from '../safe/adapters/creationPackageIdentity'
import type { ControlledCreationAdtClient } from '../safe/adapters/controlledCreationTools'
import type { CompatibilityObservation } from '../config/SapCompatibilityObservation'

function packageIdentity(): ControlledPackageDocument {
  return { name: 'Z001', language: 'DE', masterLanguage: 'DE', masterSystem: 'S4H', responsible: 'OWNER' }
}

function baseClient(): ControlledCreationAdtClient {
  return {
    searchObject: jest.fn(), transportInfo: jest.fn(), transportDetails: jest.fn(),
    readControlledPackage: jest.fn(), runQuery: jest.fn(), createControlledPackage: jest.fn()
  } as unknown as ControlledCreationAdtClient
}

function packageError(status: number, message: string): AdtErrorException {
  return new AdtErrorException(status, {}, '', message)
}

function readReason(status: string): string {
  return status === 'error' ? 'package_read_error'
    : status === 'forbidden' ? 'package_read_forbidden'
      : 'package_read_absent'
}

it.each([
  { release: undefined, error: packageError(404, 'Resource not found'), hasQuery: false, reason: 'basis_release_unknown' },
  { release: 752, error: packageError(404, 'Resource not found'), hasQuery: true, reason: 'basis_release_not_751' },
  { release: 751, error: packageError(500, 'Internal error'), hasQuery: true, reason: 'adt_failure_not_explicit_404', status: 'error' },
  { release: 751, error: packageError(403, 'Forbidden'), hasQuery: true, reason: 'backend_authorization_denied', status: 'forbidden' },
  { release: 751, error: packageError(404, 'Not authorized'), hasQuery: true, reason: 'backend_authorization_denied', status: 'forbidden' },
  { release: 751, error: packageError(404, 'Resource not found'), hasQuery: false, reason: 'query_channel_unavailable' }
])('does not use TADIR when the rule rejects ADT failure %#', async ({ release, error, hasQuery, reason, status = 'absent' as const }) => {
  const readStatus = (status === 'error' || status === 'forbidden' ? status : 'absent') as 'error' | 'forbidden' | 'absent'
  const client = baseClient()
  ;(client.readControlledPackage as jest.Mock).mockRejectedValue(error)
  if (!hasQuery) delete (client as Partial<ControlledCreationAdtClient>).runQuery
  const observations: CompatibilityObservation[] = []
  await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', release, observation => observations.push(observation)))
    .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { httpStatus: error.err } } })
  if (hasQuery) expect(client.runQuery).not.toHaveBeenCalled()
  else expect(client.runQuery).toBeUndefined()
  expect(observations).toEqual([
    { operationId: 'repository.package.identity', ruleVersion: 1, route: 'adt-package', status: readStatus, evidence: 'read-observed', reason: readReason(readStatus) },
    { operationId: 'repository.package.identity', ruleVersion: 1, route: null, status: 'skipped', evidence: 'configured-rule', reason }
  ])
})

it('keeps a 401 ADT failure as unauthorized without querying SAP tables', async () => {
  const client = baseClient()
  const error = packageError(401, 'Authentication failed')
  ;(client.readControlledPackage as jest.Mock).mockRejectedValue(error)
  const observations: CompatibilityObservation[] = []
  await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', 751, observation => observations.push(observation)))
    .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { httpStatus: 401, category: 'AUTHORIZATION_DENIED' } } })
  expect(client.runQuery).not.toHaveBeenCalled()
  expect(observations[0]).toEqual({ operationId: 'repository.package.identity', ruleVersion: 1, route: 'adt-package', status: 'unauthorized', evidence: 'read-observed', reason: 'package_read_unauthorized' })
})

it('keeps a timeout ADT failure without querying SAP tables', async () => {
  const client = baseClient()
  const error = packageError(504, 'Request timed out')
  ;(client.readControlledPackage as jest.Mock).mockRejectedValue(error)
  const observations: CompatibilityObservation[] = []
  await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', 751, observation => observations.push(observation)))
    .rejects.toMatchObject({ stage: 'PACKAGE_METADATA', details: { diagnostic: { httpStatus: 504, category: 'TIMEOUT' } } })
  expect(client.runQuery).not.toHaveBeenCalled()
  expect(observations[0]).toEqual({ operationId: 'repository.package.identity', ruleVersion: 1, route: 'adt-package', status: 'error', evidence: 'read-observed', reason: 'package_read_timeout' })
})

it('uses TADIR once for an accurate BASIS 751 404 and observes the accepted route', async () => {
  const client = baseClient()
  const observations: CompatibilityObservation[] = []
  ;(client.readControlledPackage as jest.Mock).mockRejectedValue(packageError(404, 'Resource not found'))
  const query = client.runQuery as jest.Mock
  query.mockResolvedValueOnce({
    columns: [{ name: 'TADIR.MASTERLANG' }],
    values: [{ PGMID: 'R3TR', OBJECT: 'DEVC', OBJ_NAME: 'Z001', SRCSYSTEM: 'Q21', MASTERLANG: null }]
  })
  process.env.SAP_LANGUAGE = 'ZH'
  try {
    await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', 751, observation => observations.push(observation)))
      .resolves.toMatchObject({ name: 'Z001', language: 'ZH', masterLanguage: 'ZH', masterSystem: 'Q21' })
  } finally {
    delete process.env.SAP_LANGUAGE
  }
  expect(query).toHaveBeenCalledTimes(1)
  expect(observations).toEqual([
    { operationId: 'repository.package.identity', ruleVersion: 1, route: 'adt-package', status: 'absent', evidence: 'read-observed', reason: 'package_read_absent' },
    { operationId: 'repository.package.identity', ruleVersion: 1, route: 'tadir-package', status: 'unknown', evidence: 'configured-rule', reason: 'basis_751_adt_404_tadir_allowed' },
    { operationId: 'repository.package.identity', ruleVersion: 1, route: 'tadir-package', status: 'ok', evidence: 'read-observed', reason: 'package_read_ok' }
  ])
})

it('reports incomplete TADIR evidence and preserves the original validation failure', async () => {
  const client = baseClient()
  ;(client.readControlledPackage as jest.Mock).mockRejectedValue(packageError(404, 'Resource not found'))
  ;(client.runQuery as jest.Mock).mockResolvedValueOnce({ columns: [], values: [] })
  const observations: CompatibilityObservation[] = []
  await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', 751, observation => observations.push(observation)))
    .rejects.toMatchObject({ details: { diagnostic: { category: 'PACKAGE_IDENTITY_UNPROVEN' } } })
  expect(client.runQuery).toHaveBeenCalledTimes(1)
  expect(observations[2]).toEqual({ operationId: 'repository.package.identity', ruleVersion: 1, route: 'tadir-package', status: 'error', evidence: 'read-observed', reason: 'package_identity_unproven' })
  expect(observations.every(({ reason }) => typeof reason === 'string' && reason.length > 0)).toBe(true)
  expect(JSON.stringify(observations)).not.toContain('Z001')
})

it('emits exactly one result observation for successful ADT reads', async () => {
  const client = baseClient()
  ;(client.readControlledPackage as jest.Mock).mockResolvedValue(packageIdentity())
  const observations: CompatibilityObservation[] = []
  await expect(readCreationPackageIdentity(client, 'Z001', 'OWNER', 751, observation => observations.push(observation)))
    .resolves.toBeDefined()
  expect(client.runQuery).not.toHaveBeenCalled()
  expect(observations).toHaveLength(1)
  expect(observations[0]).toEqual({ operationId: 'repository.package.identity', ruleVersion: 1, route: 'adt-package', status: 'ok', evidence: 'read-observed', reason: 'package_read_ok' })
})
