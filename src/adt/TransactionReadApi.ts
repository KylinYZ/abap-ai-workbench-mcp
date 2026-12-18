import type { AdtHTTP } from './AdtHTTP.js'
import { sapInternalLanguageKey } from './KnowledgeQueriesApi.js'
import { parseTransactionStartTarget, transactionFlags, type TransactionStartTarget } from './TransactionStartTarget.js'
import { fullParse, xmlRoot } from './utilities.js'

/**
 * ============================================================================
 * 事务码元数据只读 API（关闭能力矩阵缺口 read.transaction）
 * ============================================================================
 *
 * 回答"这个事务码对应哪个程序、描述是什么"。对齐 VSP vibing-steampunk
 * pkg/adt/client.go GetTransaction（L1384-1412）的任务语义：name/description/
 * program 三要素。
 *
 * 通道差异（重要，真机实测 2026-09-17）：VSP 走 ADT vit/wb 端点
 * /sap/bc/adt/vit/wb/object_type/TRAN/object_name/<tcode>，专用 DEV（7.58）
 * 返回 "No URI-Mapping defined for URI .../object_name/SE"——该系统没有
 * TRAN 的 vit 映射（截断形态的回显也是端点缺陷的一部分）。本实现改走
 * 经典表 TSTC（事务码 → 程序）+ TSTCT（多语言描述）的自由 SQL，与
 * spool-jobs/callees 同通道，在目标系统实际可用。
 *
 * 业务规则：
 *   - 全部只读 SELECT；无锁无传输无写入。
 *   - 事务码白名单：1-20 位（大写字母、数字、下划线和命名空间斜杠）。
 *   - 描述语言：TSTCT.SPRSL，可选覆盖（默认 EN）；目标语言无翻译时描述为空
 *     而非回退主语言（与数据元素标签的 ADT 行为不同，如实透出）。
 */

/** getTransaction 的返回（对齐 VSP Transaction：name/description/program）。 */
export interface GetTransactionResult extends Partial<TransactionStartTarget> {
  /** 事务码（大写）。 */
  transaction: string
  /** 事务描述（TSTCT.TTEXT；目标语言无翻译或描述通道受限时缺失）。 */
  description?: string
  /** 承载程序（TSTC.PGMNA；报表/对话框事务才有）。 */
  program?: string
  /** 初始屏幕号，保留 NUMC 的前导零。 */
  screen?: string
  cinfo?: string
  /** TSTCP.PARAM 的原始启动定义，去掉 CHAR 填充。 */
  parameter?: string
  package?: string
  evidence?: Array<'TSTC' | 'TSTCT' | 'TSTCP' | 'TADIR' | 'ADT_TRANT'>
  /** 描述语言（显式传入则回显大写）。 */
  language?: string
  /** 描述通道受限等边界说明（如 TSTCT datapreview 受限）。 */
  note?: string
}

/** 自由 SQL 执行通道（与 CrossReferenceApi.AdtFreestyleQueryCapability 同构）。 */
export interface TransactionQueryCapability {
  runQuery(sqlQuery: string, rowNumber?: number, decode?: boolean): Promise<{ values?: Record<string, unknown>[] }>
  httpClient?: Pick<AdtHTTP, 'request'>
}

/** 单元格容错字符串化。 */
function cell(row: Record<string, unknown>, column: string): string {
  const value = row[column]
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** 事务码规范化（TSTC.TCODE 为 CHAR(20)）。 */
export function normalizeTransactionCode(value: unknown, capability: string): string {
  const tcode = String(value ?? '').trim().toUpperCase()
  if (!tcode || tcode.length > 20 || !/^[A-Z0-9_/]+$/.test(tcode)) {
    throw new Error(
      `${capability}: "${String(value ?? '')}" is not a transaction code ` +
      `(allowed: A-Z 0-9 _ /, at most 20 characters).`
    )
  }
  return tcode
}

/**
 * TSTC 确认事务身份，TSTCT 保留按语言查询的行为，TSTCP 和包归属按需补充。
 */
export async function getTransaction(
  runQuery: (sql: string, rowLimit?: number) => Promise<{ values?: Record<string, unknown>[] }>,
  input: { transaction: string; language?: string },
  http?: Pick<AdtHTTP, 'request'>
): Promise<GetTransactionResult> {
  const capability = 'getTransaction'
  const tcode = normalizeTransactionCode(input?.transaction, capability)
  const language = String(input?.language ?? 'EN').trim().toUpperCase()
  if (!/^[A-Z]{1,2}$/.test(language)) {
    throw new Error(`${capability}: "${language}" is not a valid SAP language key (1-2 letters).`)
  }

  // TSTC：事务码 → 程序（VSP 的 program 字段同源语义）
  const tcodeLiteral = `'${tcode.replace(/'/g, "''")}'`
  const tcodeRows = (await runQuery(`SELECT tcode, pgmna, dypno, cinfo FROM tstc WHERE tcode = ${tcodeLiteral}`, 1)).values ?? []
  if (tcodeRows.length === 0) {
    throw new Error(`${capability}: transaction ${tcode} does not exist in TSTC.`)
  }
  const row = tcodeRows[0]
  const program = cell(row, 'PGMNA')
  const dynpro = cell(row, 'DYPNO')
  const screen = /^\d{1,4}$/.test(dynpro) && Number(dynpro) > 0 ? dynpro.padStart(4, '0') : undefined
  const cinfo = cell(row, 'CINFO')
  const flags = transactionFlags(cinfo)
  const evidence: NonNullable<GetTransactionResult['evidence']> = ['TSTC']
  const notes: string[] = []

  // TSTCT：多语言描述（独立查询：TSTC 存在但无该语言描述时 description 缺失）。
  // 关键修正（2026-09-18）：TSTCT.SPRSL 是 1 位 SAP 内部语言键——2 位 ISO
  // 字面量（'EN'）超出列宽会直接 400（真机实测；第十七轮记录的"TSTCT
  // datapreview 受限"实为此因 + 会话查询预算耗尽的叠加假象）。查询前经
  // sapInternalLanguageKey 转内部键（EN→E、DE→D、ZH→1）。查询失败仍容错
  // 为"描述缺失 + note"，不让它拖垮 program 主语义。
  let description: string | undefined
  try {
    const sprsl = sapInternalLanguageKey(language, capability)
    const textRows = (await runQuery(
      `SELECT ttext FROM tstct WHERE sprsl = '${sprsl}' AND tcode = ${tcodeLiteral}`,
      1
    )).values ?? []
    description = textRows.length > 0 ? cell(textRows[0], 'TTEXT') || undefined : undefined
    if (description) evidence.push('TSTCT')
  } catch {
    notes.push('description unavailable: reading TSTCT failed')
  }

  let parameter = ''
  const needsDefinition = flags !== undefined && (flags & 0x1a) !== 0
  if (needsDefinition || flags === undefined || !program) {
    try {
      const [definition] = (await runQuery(`SELECT param FROM tstcp WHERE tcode = ${tcodeLiteral}`, 1)).values ?? []
      if (definition) parameter = cell(definition, 'PARAM')
      if (parameter) evidence.push('TSTCP')
      else if (needsDefinition) notes.push('startup definition missing in TSTCP')
    } catch {
      notes.push('startup definition unavailable: reading TSTCP failed')
    }
  }

  const target = await parseTransactionStartTarget(program, flags, parameter, async candidates => {
    if (!candidates.length) return undefined
    const literals = candidates.map(candidate => `'${candidate.replace(/'/g, "''")}'`).join(', ')
    try {
      const rows = (await runQuery(`SELECT tcode FROM tstc WHERE tcode IN (${literals})`, candidates.length)).values ?? []
      const matches = [...new Set(rows.map(match => cell(match, 'TCODE')).filter(tcode => candidates.includes(tcode)))]
      return matches.length === 1 ? matches[0] : undefined
    } catch {
      return undefined
    }
  })
  if (target.kind === 'UNKNOWN' || (target.kind === 'VARIANT' && !target.calledTransaction)
      || (target.kind === 'OO' && (!target.className || !target.method))) {
    notes.push('startup target could not be fully resolved from TSTC/TSTCP')
  }

  let packageName = ''
  try {
    const [directory] = (await runQuery(
      `SELECT devclass FROM tadir WHERE pgmid = 'R3TR' AND object = 'TRAN' AND obj_name = ${tcodeLiteral}`, 1
    )).values ?? []
    if (directory) packageName = cell(directory, 'DEVCLASS')
    if (packageName) evidence.push('TADIR')
  } catch {
    notes.push('reading the development package from TADIR failed')
  }
  if (!packageName && http) {
    try {
      const { body } = await http.request(`/sap/bc/adt/vit/wb/object_type/TRANT/object_name/${encodeURIComponent(tcode)}`, {
        method: 'GET', headers: { Accept: 'application/vnd.sap.adt.basic.object.properties+xml' }
      })
      const header = xmlRoot(fullParse(body, { removeNSPrefix: true, parseAttributeValue: false }))
      if (header?.['@_name']?.toUpperCase() === tcode) packageName = header.packageRef?.['@_name']?.trim() ?? ''
      if (packageName) evidence.push('ADT_TRANT')
    } catch {
      notes.push('reading the development package from ADT TRANT failed')
    }
  }

  return {
    transaction: tcode,
    ...(description ? { description } : {}),
    ...(program ? { program } : {}),
    ...(screen ? { screen } : {}),
    ...(cinfo ? { cinfo } : {}),
    ...(parameter ? { parameter } : {}),
    ...target,
    ...(packageName ? { package: packageName } : {}),
    evidence,
    ...(input?.language !== undefined ? { language } : {}),
    ...(notes.length ? { note: notes.join('. ') } : {})
  }
}

/** 处理器注入用的窄客户端接口。 */
export interface TransactionReadClient {
  getTransaction(input: { transaction: string; language?: string }): Promise<GetTransactionResult>
}

/** 把 runQuery 通道绑定成处理器可注入的窄客户端（decode=true 由绑定固定）。 */
export function createTransactionReadClient(client: TransactionQueryCapability): TransactionReadClient {
  return {
    getTransaction: input => getTransaction(
      async (sql, rowLimit) => (await client.runQuery(sql, rowLimit, true)) ?? { values: [] },
      input,
      client.httpClient
    )
  }
}
