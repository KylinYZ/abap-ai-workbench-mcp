import type { AdtHTTP } from '../adt/AdtHTTP'
import { createControlledSourceObjectShell, type ControlledSourceObjectInput } from '../adt/api/sourceObjectCreation'
import { assertCdsCreationCompatibility, selectCdsCreationCompatibility } from '../adt/api/cdsCreationCompatibility'

const packageUrl = '/sap/bc/adt/packages/z001'

it.each([750, 751, 752, 757, undefined])('selects the existing CDS protocol purely for BASIS %s', release => {
  const decision = selectCdsCreationCompatibility(release, packageUrl)
  expect(decision).toEqual(release === 751 ? {
    route: 'adt-cds-751', ruleVersion: 1,
    postContentType: 'application/vnd.sap.adt.ddlsource+xml',
    sourceRule: 'canonical-main', activationParentUri: '', readbackVersion: 'active'
  } : {
    route: 'adt-cds-default', ruleVersion: 1,
    postContentType: 'application/*',
    sourceRule: 'structure-link', activationParentUri: packageUrl, readbackVersion: 'workingArea'
  })
  expect(Object.isFrozen(decision)).toBe(true)
  expect(() => assertCdsCreationCompatibility(decision, packageUrl, release)).not.toThrow()
})

it.each([751, 757, undefined])('uses the frozen POST contract for BASIS %s in one request', async release => {
  const decision = selectCdsCreationCompatibility(release, packageUrl)
  const input: ControlledSourceObjectInput = {
    objectKind: 'CDS_DATA_DEFINITION', adtType: 'DDLS/DF', name: 'ZI_TEST',
    description: 'CDS', packageName: 'Z001', transportRequest: 'S4HK900009',
    language: 'EN', masterLanguage: 'EN', masterSystem: 'S4H', responsible: 'DEV',
    basisRelease: release === 751 ? 757 : 751, cdsCreationCompatibility: decision
  }
  const request = jest.fn().mockResolvedValue({
    status: 201, body: '', headers: { location: '/sap/bc/adt/ddic/ddl/sources/zi_test' }
  })
  await createControlledSourceObjectShell({ request } as unknown as AdtHTTP, input)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('/sap/bc/adt/ddic/ddl/sources', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': decision.postContentType, Accept: 'application/*' }
  }))
})

it('rejects missing fixed decisions and explicit protocol drift', () => {
  expect(() => assertCdsCreationCompatibility(undefined, packageUrl)).toThrow('CDS_COMPATIBILITY_PLAN_INVALID')
  expect(() => assertCdsCreationCompatibility(selectCdsCreationCompatibility(751, packageUrl), packageUrl, 757))
    .toThrow('CDS_COMPATIBILITY_DRIFT')
})
