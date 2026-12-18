export type TransactionKind = 'DIALOG' | 'REPORT' | 'PARAMETER' | 'VARIANT' | 'OO' | 'AREA_MENU' | 'UNKNOWN'

export interface TransactionStartTarget {
  kind: TransactionKind
  calledTransaction?: string
  variant?: string
  className?: string
  method?: string
  targetProgram?: string
  skipInitialScreen?: boolean
}

const validTarget = (value: string) => value.length <= 20 && /^(?:\/[A-Z0-9_]+\/)?[A-Z0-9_]+$/.test(value)

export function transactionFlags(cinfo: string): number | undefined {
  return /^(?:0x)?[0-9a-f]{2}$/i.test(cinfo) ? Number.parseInt(cinfo, 16) : undefined
}

export async function parseTransactionStartTarget(
  program: string,
  flags: number | undefined,
  parameter: string,
  findTransaction: (candidates: string[]) => Promise<string | undefined>
): Promise<TransactionStartTarget> {
  if (parameter.startsWith('\\')) {
    const fields = new Map(parameter.split('\\').flatMap(part => {
      const match = /^(CLASS|METHOD|PROGRAM)=(.+)$/i.exec(part)
      return match ? [[match[1].toUpperCase(), match[2].trim()] as const] : []
    }))
    const className = fields.get('CLASS')
    const method = fields.get('METHOD')
    const targetProgram = fields.get('PROGRAM')
    return className
      ? { kind: 'OO', className, ...(method ? { method } : {}), ...(targetProgram ? { targetProgram } : {}) }
      : { kind: 'UNKNOWN' }
  }

  const variant = /^(@@?)(\S+)\s+(\S+)$/.exec(parameter)
  if (variant) {
    const [, marker, first, second] = variant
    if (marker === '@') {
      return validTarget(first) ? { kind: 'VARIANT', calledTransaction: first, variant: second } : { kind: 'VARIANT' }
    }
    // SAP editor and VSP parsers disagree on the token order for @@.
    const resolved = await findTransaction([...new Set([first, second].filter(validTarget))])
    return resolved
      ? { kind: 'VARIANT', calledTransaction: resolved, variant: resolved === first ? second : first }
      : { kind: 'VARIANT' }
  }

  const call = /^\/(\*|N)(\S+)(?:\s+(.*))?$/i.exec(parameter)
  if (call) {
    const calledTransaction = call[2].toUpperCase()
    if (!validTarget(calledTransaction)) return { kind: 'PARAMETER' }
    const skipInitialScreen = call[1] === '*'
    if (calledTransaction === 'OS_APPLICATION') {
      const fields = new Map((call[3] ?? '').split(';').flatMap(part => {
        const match = /^\s*(CLASS|METHOD)\s*=\s*(\S+)\s*$/i.exec(part)
        return match ? [[match[1].toUpperCase(), match[2]] as const] : []
      }))
      const className = fields.get('CLASS')
      const method = fields.get('METHOD')
      if (className && method) return { kind: 'OO', calledTransaction, className, method, skipInitialScreen }
    }
    return { kind: 'PARAMETER', calledTransaction, skipInitialScreen }
  }

  if (flags === undefined) return { kind: 'UNKNOWN' }
  if (flags & 0x80) return { kind: 'REPORT', ...((flags & 0x10) && parameter ? { variant: parameter } : {}) }
  if (flags & 0x01) return { kind: 'AREA_MENU' }
  if (flags & 0x08) return { kind: 'OO' }
  if (flags & 0x02) return { kind: parameter.startsWith('@') ? 'VARIANT' : 'UNKNOWN' }
  return { kind: (flags === 0 || flags === 0x04) && program && !parameter ? 'DIALOG' : 'UNKNOWN' }
}
