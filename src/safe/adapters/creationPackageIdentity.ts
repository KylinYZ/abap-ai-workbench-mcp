import type { CompatibilityObservation } from '../../config/SapCompatibilityObservation.js'
import type { ControlledPackageDocument } from '../../adt/index.js'
import { SafeAbapError } from '../errors.js'
import type { ControlledCreationAdtClient } from './controlledCreationTools.js'
import { creationPreviewRead } from './creationPreviewDiagnostic.js'
import { decidePackageIdentityFallback, packageIdentityReadObservation } from './packageIdentityCompatibility.js'

const DATAPREVIEW = '/sap/bc/adt/datapreview/freestyle'

export async function readCreationPackageIdentity(
  client: ControlledCreationAdtClient,
  packageName: string,
  sapUser: string,
  basisRelease?: number,
  observe?: (observation: CompatibilityObservation) => void
): Promise<ControlledPackageDocument> {
  // Observation sinks must never affect the selected route, result or original failure.
  const record = (observation: CompatibilityObservation): void => {
    try { observe?.(observation) } catch { /* A diagnostic sink cannot block package reads. */ }
  }
  const packageEndpoint = `/sap/bc/adt/packages/${encodeURIComponent(packageName.toLowerCase())}`
  return creationPreviewRead('PACKAGE_METADATA', packageEndpoint, async () => {
    try {
      const identity = await client.readControlledPackage(packageName)
      record(packageIdentityReadObservation('adt-package', { ok: true }))
      return identity
    } catch (error) {
      record(packageIdentityReadObservation('adt-package', { ok: false, error }))
      const decision = decidePackageIdentityFallback(error, basisRelease, Boolean(client.runQuery))
      record(decision.observation)
      if (!decision.fallback) throw error
    }

    try {
      const identity = await readTadirPackageIdentity(client, packageName, sapUser)
      record(packageIdentityReadObservation('tadir-package', { ok: true }))
      return identity
    } catch (error) {
      record(packageIdentityReadObservation('tadir-package', { ok: false, error }))
      throw error
    }
  })
}

async function readTadirPackageIdentity(
  client: ControlledCreationAdtClient,
  packageName: string,
  sapUser: string
): Promise<ControlledPackageDocument> {
  const query = client.runQuery!.bind(client)
  return creationPreviewRead('PACKAGE_METADATA', DATAPREVIEW, async () => {
    if (!/^[A-Z0-9_/]{1,30}$/.test(packageName) || !/^[A-Za-z0-9_@.\/-]{1,40}$/.test(sapUser)) {
      throw incompletePackageIdentity()
    }
    const packageRows = await query(
      `SELECT pgmid, object, obj_name, srcsystem, masterlang FROM tadir WHERE pgmid = 'R3TR' AND object = 'DEVC' AND obj_name = '${packageName}'`,
      2, false
    )
    const repositoryEntry = packageRows.values[0]
    const masterSystem = column(repositoryEntry, 'SRCSYSTEM')
    const languageKey = column(repositoryEntry, 'MASTERLANG')
    const projectedLanguage = projectedColumnValue(repositoryEntry, 'MASTERLANG')
    if (packageRows.values.length !== 1 || column(repositoryEntry, 'PGMID') !== 'R3TR'
      || column(repositoryEntry, 'OBJECT') !== 'DEVC' || column(repositoryEntry, 'OBJ_NAME') !== packageName
      || !/^[A-Z0-9]{3}$/.test(masterSystem)) {
      throw incompletePackageIdentity()
    }
    if (languageKey === '') {
      const languageInitial = typeof projectedLanguage === 'string'
        || (projectedLanguage == null && packageRows.columns?.some(({ name }) => columnNameMatches(name, 'MASTERLANG')))
      if (!languageInitial) throw incompletePackageIdentity()
      const configuredLanguage = configuredSapLanguage()
      if (!configuredLanguage) throw incompletePackageIdentity()
      return { name: packageName, language: configuredLanguage, masterLanguage: configuredLanguage, masterSystem, responsible: sapUser }
    }
    if (!/^[A-Z0-9]$/.test(languageKey)) {
      throw incompletePackageIdentity()
    }
    const languageRows = await query(`SELECT spras, laiso FROM t002 WHERE spras = '${languageKey}'`, 2, false)
    const languageRow = languageRows.values[0]
    const language = column(languageRow, 'LAISO')
    if (languageRows.values.length !== 1 || column(languageRow, 'SPRAS') !== languageKey || !/^[A-Z]{2}$/.test(language)) {
      throw incompletePackageIdentity()
    }
    return { name: packageName, language, masterLanguage: language, masterSystem, responsible: sapUser }
  })
}

function configuredSapLanguage(): string | undefined {
  const language = process.env.SAP_LANGUAGE?.trim().toUpperCase()
  return /^[A-Z]{2}$/.test(language ?? '') ? language : undefined
}

function column(row: unknown, name: string): string {
  const value = projectedColumnValue(row, name)
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

function projectedColumnValue(row: unknown, name: string): unknown {
  if (!row || typeof row !== 'object') return undefined
  return Object.entries(row).find(([key]) => columnNameMatches(key, name))?.[1]
}

function columnNameMatches(key: string, name: string): boolean {
  return key.toUpperCase().split(/[.~]/).pop() === name
}

function incompletePackageIdentity(): SafeAbapError {
  return new SafeAbapError('VALIDATION_FAILED', 'PACKAGE_METADATA',
    'The SAP_BASIS 751 package identity fallback could not prove the exact package, original system and language.',
    { diagnostic: { stage: 'PACKAGE_METADATA', endpoint: DATAPREVIEW, category: 'PACKAGE_IDENTITY_UNPROVEN' } })
}
