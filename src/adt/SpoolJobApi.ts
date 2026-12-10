import { normalizeRepositoryName, type CrossReferenceRow } from './CrossReferenceApi.js'
import { buildSqlValueBatches, fitsLegacyDatapreviewSql as fitsLegacyJobQuery,
  LEGACY_DATAPREVIEW_SQL_LENGTH as LEGACY_MAX_SQL_LENGTH, runSqlInBatches } from './DatapreviewSqlBatching.js'

/**
 * ============================================================================
 * SPOOL 请求与后台作业只读 SQL API（关闭能力矩阵缺口 diagnostics.spool-jobs
 * 的只读子集：作业清单 + spool 清单）
 * ============================================================================
 *
 * 回答"夜跑作业失败了"这类事后排查的第一段问题：哪些作业、哪些步骤、各自
 * 产生了哪些 spool 请求。数据来源是三张普通透明表 + 两张作业表，走本项目
 * 既有的自由 SQL 通道（runQuery/datapreview），与 getCallees 同型：
 *
 *   - TSP01：spool 请求（号、属主、标题、创建时间、文档类型、目标设备）
 *   - TST01：spool 指向的 TemSe 对象头（存储位置 D=数据库 / F=文件、码页、
 *     行数、字节数）
 *   - TBTCP：作业步骤表——既把 spool 请求关联到写它的作业步骤（LISTIDENT），
 *     也承载每个作业的程序/变体清单
 *   - TBTCO：作业头（状态、计划/实际起止时间、周期、服务器）
 *
 * 参考实现：VSP vibing-steampunk pkg/adt/spool.go（SpoolRequests L73-165、
 * spoolJobRefs L171-190、temseHeaders L192-216）与 pkg/adt/jobs.go（Jobs
 * L69-191、jobStatusText L53-55）；SQL 语句与 WHERE 谓词逐条注明行号。
 *
 * 本轮刻意不移植（边界，写进每个结果的 notes）——此边界随 RFC 基座落地可解除：
 *   - spool 内容读取（TST03 块的 TemSe 解码 + 码页/列表格式转换，VSP
 *     pkg/temse 约 209 行）：文件型存储（TST01.DSTOTYP<>'D'）在 VSP 里也要
 *     回退到 RFC/XBP 才能读，属 RFC 方向的邻域。
 *   - 作业日志（job log）：TemSe 对象大多存文件，VSP 经 RFC/XBP 读取
 *     （handlers_spool.go L19-21 noteJobLogViaRFC），依赖直接 RFC 网关，
 *     本项目暂无 RFC 传输（rfc-transport-spike 阶段 1 基座定为 open-rfc，
 *     见矩阵 rfc.* 行 liftCondition）。
 * 因此本 API 是 diagnostics.spool-jobs 的只读子集，矩阵行以 PARTIAL 记录。
 */

/** 单行查询结果：列名 -> 单元格值（datapreview 返回，容错字符串化后使用）。 */
export type SpoolJobRow = Record<string, unknown>

/**
 * 注入的自由 SQL 执行通道：sql 为已拼装的 ABAP SQL，rowLimit 为该次查询的
 * 行数上限（与 CrossReferenceApi.AdtFreestyleQueryCapability 同构，但逐次
 * 传入限额——VSP 对主查询/步骤表/头表使用不同的限额口径）。
 */
export type SpoolJobQueryRunner = (sql: string, rowLimit: number) => Promise<readonly SpoolJobRow[]>

/** 处理器注入用的窄客户端接口。 */
export interface SpoolJobClient {
  listSpoolRequests(input: SpoolFilterInput): Promise<SpoolListResult>
  listJobs(input: JobFilterInput): Promise<JobListResult>
  readSpoolContent(requestNumber: number): Promise<SpoolContentResult>
}


/** 单行 tsp01 → SpoolRequest（与 listSpoolRequests 的映射口径完全一致）。 */
function parseSpoolEntries(rows: readonly SpoolJobRow[]): SpoolRequest[] {
  return rows.map(row => ({
    number: cellInt(row, 'RQIDENT') ?? 0,
    client: cell(row, 'RQCLIENT'),
    owner: cell(row, 'RQOWNER'),
    created: parseSpoolStamp(cell(row, 'RQCRETIME')),
    title: cell(row, 'RQTITLE'),
    suffixes: [cell(row, 'RQ0NAME'), cell(row, 'RQ1NAME'), cell(row, 'RQ2NAME')],
    docType: cell(row, 'RQDOCTYPE'),
    device: cell(row, 'RQDEST'),
    copies: cellInt(row, 'RQCOPIES'),
    temse: cell(row, 'RQO1NAME')
  }))
}

/* ==========================================================================
 * Spool 内容读取（spool_read；本轮新增，关闭该行 PARTIAL 的最后差距）
 * VSP 来源：pkg/adt/spool.go Spool()（第 302 行起）——tsp01 单条 + tst01 头 +
 * tst03 内容（ORDER BY dpart, drowno）+ decodeHexCell（第 360 行）。
 * 范围注记：输出原始文本层（latin-1 近似）；VSP 的完整 ABAP list 格式解码器
 * （temse.List）不在移植范围，OTF/二进制文档类型返回 raw 说明而非解码内容。
 * ========================================================================== */

/** 单个 spool 请求的内容读取结果。 */
export interface SpoolContentResult {
  /** 请求条目（已含清单口径的 tst01 头富化：storage/codepage/lines/bytes）。 */
  request: SpoolRequest
  /** 文档类型（rqdoctype，如 LIST/OTF）。 */
  contentType: string
  /** 文本类内容（LIST/TEXT）解码后的文本；二进制/OTF 为空。 */
  text?: string
  /** 非文本类内容的说明（与 text 互斥出现）。 */
  rawNote?: string
}

/** 单条 hex 单元格 → 字节（对齐 VSP decodeHexCell，spool.go 第 360 行）。 */
function decodeHexCell(value: string): Uint8Array {
  const hex = value.trim()
  if (hex.length % 2 !== 0) throw new Error(`raw column has ${hex.length} hex digits`)
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(byte)) throw new Error(`raw column is not hex at offset ${i * 2}`)
    out[i] = byte
  }
  return out
}

/**
 * 读取一个 spool 请求的头部与内容。
 * 查询链：tsp01 单条确认存在 → tst01 头 → tst03 内容（dpart/drowno 排序，
 * 对齐 VSP 第 258 行）。dcontent 为 hex 单元格，解码后按 latin-1 近似为文本
 * （非精确编码，注释与 VSP 一致地声明该近似）。
 */
export async function readSpoolContent(runQuery: SpoolJobQueryRunner, requestNumber: number): Promise<SpoolContentResult> {
  if (!Number.isInteger(requestNumber) || requestNumber <= 0) {
    throw new Error('requestNumber must be a positive spool request number.')
  }
  const requestRows = await runQuery(`SELECT rqident, rqclient, rqowner, rqcretime, rqtitle, rq0name, rq1name, rq2name, rqdoctype, rqdest, rqcopies, rqpjreq, rqo1name FROM tsp01 WHERE rqident = ${requestNumber}`, 1)
  const requestRow = (requestRows || [])[0]
  if (!requestRow) throw new Error(`Spool request ${requestNumber} does not exist.`)

  // 复用清单解析：构造单行结果走既有 entry 映射（保持字段口径一致）
  const request = parseSpoolEntries(requestRows)[0]

  // 清单映射已富化 tst01 头（storage/codepage/lines/bytes），TemSe 对象名在 request.temse
  const temSeName = request.temse
  if (!temSeName) {
    return { request, contentType: request.docType || 'unknown', rawNote: 'No TemSe object attached to this request.' }
  }
  const headRows = await runQuery(`SELECT dname, dtype, drectyp, dcharcod, dstotyp, drows, dsize, dlinelen, dnoparts, dcreater FROM tst01 WHERE dname = ${quoteLiteral(temSeName, 'readSpoolContent')}`, 1)
  const head = (headRows || [])[0]
  const contentRows = await runQuery(`SELECT dpart, drowno, ddatalen, dcontent FROM tst03 WHERE dname = ${quoteLiteral(temSeName, 'readSpoolContent')} ORDER BY dpart, drowno`, 100000)

  // 按 tst01.dcharcod 解码：4103/4110 为 UTF-16LE（真机实测该 DEV 的 spool 即此
  // 编码），其余按 latin-1 近似；再清理 ABAP list 控制字节（颜色/格式指令），
  // 保留换行与制表——目标是可读文本层，非精确排版还原。
  const byteChunks: Uint8Array[] = []
  for (const row of contentRows || []) {
    byteChunks.push(decodeHexCell(cell(row, 'DCONTENT')))
  }
  const total = byteChunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of byteChunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  const codepage = head ? cell(head, 'DCHARCOD') : ''
  const rawText = codepage === '4103' || codepage === '4110'
    ? Buffer.from(bytes).toString('utf16le')
    : Buffer.from(bytes).toString('latin1')
  const content = rawText.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  const docType = request.docType || ''
  // LIST/TEXT 视为文本类；其余（OTF/PDF 等）不解码，返回长度说明
  const isTextLike = /LIST|TEXT/i.test(docType) || !docType

  // 头信息已随 request 携带（storage/codepage/lines/bytes）；此处仅做内容解码
  void head
  return {
    request,
    contentType: docType || 'unknown',
    ...(isTextLike
      ? { text: content }
      : { rawNote: `Document type ${docType} is binary/OTF; ${content.length} raw characters available but not decoded (ABAP list format decoder out of scope).` })
  }
}

/** 默认与上限行数（对齐 VSP：主查询默认 50，spool.go L74-77）。 */
export const DEFAULT_LIST_LIMIT = 50
export const MAX_LIST_LIMIT = 500
/** TBTCP 反查的行数上限（VSP spool.go L99：按作业名反查时给 5000）。 */
const JOB_REF_LIMIT = 5000
const JOB_KEY_BATCH_SIZE = 4
/** 长投影降级为 key 查询时仍保留客户端排序所需字段。 */
const JOB_KEY_SELECT = 'SELECT jobname, jobcount, strtdate, strttime, sdldate, sdltime FROM tbtco'
/** 751 长投影降级：joblog 不用于输出，可从 legacy 全投影中省略。 */
const JOB_DETAIL_CORE_SELECT = 'SELECT jobname, jobcount, status, reldate, reltime, enddate, endtime, sdluname, reaxserver, execserver, periodic, jobclass FROM tbtco'
const LEGACY_JOB_ORDER = 'strtdate DESCENDING, strttime DESCENDING'

type SpoolSelectionDiagnostic = {
  category: 'SQL_LENGTH_LIMIT' | 'ORDERING_UNSUPPORTED' | 'INCOMPLETE_SELECTION' | 'ROWS_CHANGED'
  reason: string
  sqlLength?: number
}

export class DatapreviewQueryError extends Error {
  readonly diagnostic: Readonly<{
    stage: string
    endpoint: string
    category: 'ORDER_SYNTAX' | 'SQL_SYNTAX' | 'QUERY_FAILED' | SpoolSelectionDiagnostic['category']
    httpStatus?: number
    sqlLength?: number
    sqlLimit?: number
  }>
  /** 非用户拒绝的 HTTP 400 才代表语句被端点拒绝；U5 折行回退专用内部信号。 */
  readonly statementRejected: boolean

  constructor(stage: string, error?: unknown, selection?: SpoolSelectionDiagnostic) {
    const failure = error as any
    const status = failure?.response?.status ?? failure?.status ?? failure?.err ?? failure?.parent?.response?.status
    const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status as number : undefined
    const message = String(failure?.message ?? '')
    const forbidden = /authoriz|authenticat|forbidden|access denied|no access|permission|csrf|login|session|timeout|network|ECONN|ETIMEDOUT|ENOTFOUND|cancel/i.test(message)
      || [401, 403, 404, 408, 429, 502, 503, 504].includes(httpStatus ?? 0)
      || /ECONN|ETIMEDOUT|ENOTFOUND|CANCEL/i.test(String(failure?.code ?? ''))
    const parserFailure = !forbidden && (httpStatus === undefined || httpStatus === 400 || httpStatus === 500)
    const orderSyntax = parserFailure && /(?:"DES(?:CENDING)?".*is not allowed here|ORDER\s+BY.*(?:not allowed|syntax|unsupported))/i.test(message)
    const sqlSyntax = parserFailure && /(?:is not allowed here.*is expected|(?:Open SQL|SQL).*(?:syntax error|parse error)|(?:syntax error|parse error).*SQL)/i.test(message)
    const category = selection?.category ?? (orderSyntax ? 'ORDER_SYNTAX' : sqlSyntax ? 'SQL_SYNTAX' : 'QUERY_FAILED')
    super(selection ? `${selection.reason} (${stage}, ${category}).` : `datapreview failed at ${stage} (${category}).`)
    const backendMessage = `${failure?.localizedMessage ?? ''} ${failure?.response?.body ?? ''}`
    this.statementRejected = !forbidden && httpStatus === 400
      && !/authoriz|authenticat|forbidden|access denied|no access|permission|csrf|login|session|timeout|network|cancel|权限|授权|认证|登录|会话|超时|取消|Berechtigung/i.test(backendMessage)
    this.diagnostic = Object.freeze({ stage, endpoint: '/sap/bc/adt/datapreview/freestyle', category, ...(httpStatus ? { httpStatus } : {}),
      ...(selection?.sqlLength !== undefined ? { sqlLength: selection.sqlLength, sqlLimit: LEGACY_MAX_SQL_LENGTH } : {}) })
  }
}

export async function runDatapreviewStage(
  runQuery: SpoolJobQueryRunner,
  sql: string,
  limit: number,
  stage: string
): Promise<readonly SpoolJobRow[]> {
  try {
    return await runQuery(sql, limit)
  } catch (error) {
    throw new DatapreviewQueryError(stage, error)
  }
}

/* ==========================================================================
 * 输入校验与字面量引用（SQL 注入防线：拼进 WHERE 之前的唯一闸门）
 * ========================================================================== */

/**
 * SQL 字面量引用（对齐 VSP spool.go/jobs.go 的 sqlQuote 用法）：单引号成对
 * 转义，控制字符/换行在转义前即拒绝——datapreview 执行自由 SQL，换行可以
 * 拆语句，只靠引号转义不够。
 */
function quoteLiteral(value: string, capability: string): string {
  const raw = String(value ?? '')
  if (/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/.test(raw)) {
    throw new Error(`${capability}: value contains control characters and is not put into a query.`)
  }
  return `'${raw.replace(/'/g, "''")}'`
}

/** 名字类输入（owner/program/job/user）：走仓库名白名单（大写 + [A-Z0-9_/$]）。 */
function nameLiteral(value: unknown, capability: string, label: string): string {
  return `'${normalizeRepositoryName(value, `${capability}.${label}`)}'`
}

/**
 * LIKE 模式字面量：title/jobname 允许 * 通配（转成 %），其余字符由
 * quoteLiteral 防线处理（VSP spool.go L82-84、jobs.go L76-78 同语义）。
 */
function likeLiteral(value: string, capability: string): string {
  return quoteLiteral(value.replace(/\*/g, '%'), capability)
}

/**
 * 日期边界解析：接受 YYYYMMDD 或 YYYY-MM-DD，返回 (plain, withTime) 形态。
 *   - 作业表日期列为 8 位（sdldate/strtdate...）
 *   - spool 时间戳列为 14 位 + 亚秒（rqcretime，VSP 对 to 边界追加 '99'，
 *     spool.go L92-95）
 */
function parseDateBoundary(value: unknown, capability: string, label: string): { plain: string; spool: string } {
  const raw = String(value ?? '').trim()
  const m = raw.match(/^(\d{4})-?(\d{2})-?(\d{2})$/)
  if (!m) {
    throw new Error(
      `${capability}: ${label} must be a date (YYYY-MM-DD or YYYYMMDD), got "${raw}".`
    )
  }
  const plain = `${m[1]}${m[2]}${m[3]}`
  return { plain, spool: plain }
}

/** 行内单元格容错字符串化（对齐 CrossReferenceApi.rowString 语义）。 */
function cell(row: SpoolJobRow, column: string): string {
  const value = row[column]
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** 容错整数化。 */
function cellInt(row: SpoolJobRow, column: string): number | undefined {
  const n = parseInt(cell(row, column), 10)
  return Number.isFinite(n) ? n : undefined
}

/** 行数边界收敛：默认 50，钳到 [1, 500]。 */
function normalizeLimit(value: unknown): number {
  const requested = Number(value ?? DEFAULT_LIST_LIMIT)
  const finite = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : DEFAULT_LIST_LIMIT
  return Math.min(finite, MAX_LIST_LIMIT)
}

/**
 * 现代版本保持 HEAD 的逐子句换行契约；ED1/7.51 使用单行 SQL，因为 datapreview
 * 按 SQL 全文限制长度。旧版端点仍可能拒绝排序语法，保留既有的受控重试。
 */
async function runWithOrderFallback(
  runQuery: SpoolJobQueryRunner,
  baseSql: string,
  where: string,
  orderBy: string,
  limit: number,
  notes: string[],
  stage = 'jobs-main',
  legacy = false
): Promise<readonly SpoolJobRow[]> {
  const separator = !legacy && stage.startsWith('jobs-') ? '\n' : ' '
  const withoutOrder = baseSql + (where ? `${separator}WHERE ${where}` : '')
  const withOrder = withoutOrder + (orderBy ? `${separator}ORDER BY ${orderBy}` : '')
  if (legacy && !fitsLegacyJobQuery(withOrder)) {
    throw new Error(`${stage.startsWith('spool-') ? 'listSpoolRequests' : 'listJobs'}: SQL exceeds the ${LEGACY_MAX_SQL_LENGTH}-character datapreview limit at ${stage}.`)
  }
  const query = async (sql: string) => {
    try {
      return await runDatapreviewStage(runQuery, sql, limit, stage)
    } catch (error) {
      if (!sql.includes('\n') || !(error instanceof DatapreviewQueryError) || error.diagnostic.category !== 'SQL_SYNTAX') throw error
      // Some older ADT releases reject multiline Open SQL.
      return runDatapreviewStage(runQuery, sql.replace(/\n/g, ' '), limit, stage)
    }
  }
  try {
    return await query(withOrder)
  } catch (firstError) {
    if (!(firstError instanceof DatapreviewQueryError) || !orderBy
      || !(firstError.diagnostic.category === 'ORDER_SYNTAX' || (legacy && firstError.statementRejected))) throw firstError
    if (!legacy && stage === 'jobs-main') {
      try {
        const rows = await query(withoutOrder + `${separator}ORDER BY strtdate DESCENDING, strttime DESCENDING`)
        if (rows.length >= limit) {
          notes.push('Compatibility ordering uses start date/time only. At LIMIT, equally started jobs may be omitted before scheduled-time/name ties are sorted client-side; selection across that tie is degraded.')
        }
        return rows
      } catch (error) {
        if (!(error instanceof DatapreviewQueryError) || error.diagnostic.category !== 'ORDER_SYNTAX') throw error
      }
    }
    const rows = await query(withoutOrder)
    if (rows.length >= limit) {
      notes.push('ORDER BY was rejected; rows were sorted client-side over fetched rows. At LIMIT, latest matching selection is not guaranteed.')
    }
    return rows
  }
}

/** SAP 14 位时间戳 → ISO 字符串（VSP parseSpoolTime，spool.go L348-358）。 */
function parseSpoolStamp(raw: string): string | undefined {
  const s = raw.trim()
  if (s.length < 14) return undefined
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`
  if (Number.isNaN(Date.parse(iso))) return undefined
  return iso
}

/** SAP 日期 + 时间列 → ISO 字符串（VSP parseSAPStamp，jobs.go）。 */
function parseSapStamp(dateRaw: unknown, timeRaw: string): string | undefined {
  // Data preview decodes DATS to a UTC Date. Keep the SAP calendar date without a local timezone conversion.
  if (dateRaw instanceof Date && !Number.isFinite(dateRaw.getTime())) return undefined
  const date = dateRaw instanceof Date
    ? dateRaw.toISOString().slice(0, 10).replace(/-/g, '')
    : String(dateRaw ?? '').trim()
  if (!/^\d{8}$/.test(date) || date === '00000000') return undefined
  return parseSpoolStamp(`${date}${(timeRaw.trim() + '000000').slice(0, 6)}`)
}

/* ==========================================================================
 * spool 清单（VSP spool.go SpoolRequests L73-165 的移植）
 * ========================================================================== */

/** listSpoolRequests 的过滤输入（全部可选；limit 恒生效）。 */
export interface SpoolFilterInput {
  /** 属主（精确，自动大写）。 */
  owner?: string
  /** 标题 LIKE 模式，* 通配。 */
  title?: string
  /** 写入程序（匹配 RQ2NAME 的前 12 位，VSP spool.go L85-90）。 */
  program?: string
  /** 只看该作业步骤写出的 spool（经 TBTCP.LISTIDENT 反查）。 */
  job?: string
  /** 创建日期下界（YYYY-MM-DD）。 */
  from?: string
  /** 创建日期上界（YYYY-MM-DD）。 */
  to?: string
  /** 返回条数上限：默认 50，上限 500。 */
  limit?: number
}

/** TBTCP 里的作业步骤引用（VSP SpoolJobRef，spool.go L59-66）。 */
export interface SpoolJobRef {
  name: string
  count: string
  step?: number
  program?: string
  variant?: string
  user?: string
}

/** 一个 spool 请求：TSP01 行 + TST01/TBTCP 增补（VSP SpoolRequest 等价）。 */
export interface SpoolRequest {
  number?: number
  client?: string
  owner?: string
  created?: string
  title?: string
  /** TSP01 的三段名字（RQ0/1/2NAME）：通常是清单种类、设备与写入程序。 */
  suffixes?: string[]
  docType?: string
  device?: string
  pages?: number
  copies?: number
  /** 持有内容的 TemSe 对象名（TSP01.RQO1NAME）。 */
  temse?: string
  /** 存储位置：D=数据库（TST03），F=应用服务器文件。 */
  storage?: string
  codepage?: string
  lines?: number
  bytes?: number
  /** 产出该请求的作业步骤（有则附）。 */
  job?: SpoolJobRef
}

/** listSpoolRequests 的返回（对齐 VSP spoolListResult）。 */
export interface SpoolListResult {
  requests: SpoolRequest[]
  count: number
  /** 边界说明：本子集不含 spool 内容读取与作业日志。 */
  notes: string[]
}

/**
 * 列出 spool 请求，创建时间倒序（VSP spool.go L73-165）。
 * 三段查询：TSP01 主查询 → TST01 头增补（存储/码页/行数/字节）→ TBTCP
 * 作业步骤反查（listident 补零到 10 位，VSP padSpoolIDs L151-157）。
 */
export async function listSpoolRequests(runQuery: SpoolJobQueryRunner, input: SpoolFilterInput, basisRelease?: number): Promise<SpoolListResult> {
  const capability = 'listSpoolRequests'
  const legacy = basisRelease === 751
  const limit = normalizeLimit(input?.limit)
  const terms: string[] = []
  const notes = spoolNotes()

  if (input?.owner !== undefined && String(input.owner).trim() !== '') {
    terms.push(`rqowner = ${nameLiteral(input.owner, capability, 'owner')}`)
  }
  if (input?.title !== undefined && String(input.title).trim() !== '') {
    terms.push(`rqtitle LIKE ${likeLiteral(String(input.title).trim(), capability)}`)
  }
  if (input?.program !== undefined && String(input.program).trim() !== '') {
    // RQ2NAME 只存程序名前 12 位（VSP spool.go L86-88 的截断口径）
    const program = normalizeRepositoryName(String(input.program).trim().toUpperCase(), `${capability}.program`).slice(0, 12)
    terms.push(`rq2name = ${quoteLiteral(program, capability)}`)
  }
  if (input?.from !== undefined && String(input.from).trim() !== '') {
    const { spool } = parseDateBoundary(input.from, capability, 'from')
    terms.push(`rqcretime >= ${quoteLiteral(`${spool}000000`, capability)}`)
  }
  if (input?.to !== undefined && String(input.to).trim() !== '') {
    // to 边界追加 '99' 覆盖亚秒段（VSP spool.go L95）
    const { spool } = parseDateBoundary(input.to, capability, 'to')
    terms.push(`rqcretime <= ${quoteLiteral(`${spool}23595999`, capability)}`)
  }

  // 按作业名过滤：先经 TBTCP 反查该作业步骤写出的 spool 号（VSP L98-113）
  let byJob: Map<number, SpoolJobRef> | undefined
  if (input?.job !== undefined && String(input.job).trim() !== '') {
    const job = normalizeRepositoryName(input.job, `${capability}.job`)
    const refs = await spoolJobRefs(runQuery, `jobname = ${quoteLiteral(job, capability)} AND listident <> '0000000000'`, JOB_REF_LIMIT, capability)
    // A row budget on the preselection cannot be recovered by splitting its downstream IN list.
    if (legacy && refs.limitReached) {
      throw new DatapreviewQueryError('spool-job-references', undefined, {
        category: 'INCOMPLETE_SELECTION', reason: `Job spool preselection reached its ${JOB_REF_LIMIT}-row budget; complete matching selection cannot be guaranteed`
      })
    }
    if (refs.limitReached) {
      notes.push(`Job spool preselection reached its ${JOB_REF_LIMIT}-row budget; matching spool requests may be omitted.`)
    }
    if (refs.rows.size === 0) {
      return { requests: [], count: 0, notes }
    }
    byJob = refs.rows
  }

  const mainSql = 'SELECT rqident, rqclient, rqowner, rqcretime, rqtitle, rq0name, rq1name, rq2name, rqdoctype, rqdest, rqcopies, rqpjreq, rqo1name FROM tsp01'
  const orderBy = 'rqcretime DESCENDING'
  const rows: SpoolJobRow[] = []
  if (legacy) {
    rows.push(...await readLegacySpoolRows(runQuery, mainSql, terms, byJob ? [...byJob.keys()].map(String).sort() : undefined, limit))
  } else if (byJob) {
    const ids = [...byJob.keys()].map(n => String(n)).sort()
    const where = [...terms, `rqident IN ( ${ids.join(', ')} )`].join(' AND ')
    rows.push(...await runWithOrderFallback(runQuery, mainSql, where, orderBy, limit, notes, 'spool-main'))
  } else {
    rows.push(...await runWithOrderFallback(runQuery, mainSql, terms.join(' AND '), orderBy, limit, notes, 'spool-main'))
  }

  const out: SpoolRequest[] = (rows ?? []).map(row => ({
    number: cellInt(row, 'RQIDENT'),
    client: cell(row, 'RQCLIENT'),
    owner: cell(row, 'RQOWNER'),
    created: parseSpoolStamp(cell(row, 'RQCRETIME')),
    title: cell(row, 'RQTITLE'),
    suffixes: [cell(row, 'RQ0NAME'), cell(row, 'RQ1NAME'), cell(row, 'RQ2NAME')],
    docType: cell(row, 'RQDOCTYPE'),
    device: cell(row, 'RQDEST'),
    copies: cellInt(row, 'RQCOPIES'),
    pages: cellInt(row, 'RQPJREQ'),
    temse: cell(row, 'RQO1NAME')
  }))
  // 751 已按完整时间戳排序，不能再用公开的秒级时间戳覆盖亚秒顺序。
  if (!legacy && out.length > 1) {
    out.sort((a, b) => {
      const byCreated = (b.created ?? '').localeCompare(a.created ?? '')
      if (byCreated !== 0) return byCreated
      return (b.number ?? 0) - (a.number ?? 0)
    })
  }
  // Each disjoint IN batch supplies its newest candidates; apply the public limit only after merging.
  out.splice(limit)

  if (out.length > 0) {
    // TST01 头（存储/码页/行数/字节）与 TBTCP 作业引用增补（VSP L136-150）
    const temseNames = [...new Set(out.map(r => r.temse).filter((n): n is string => Boolean(n)))]
    const headers = await temseHeaders(runQuery, temseNames, capability, legacy, notes)
    // listident 谓词需要补零到 10 位（VSP padSpoolIDs L151-157）
    let refs = byJob
    if (!refs) {
      const ids = [...new Set(out.map(request => quoteLiteral(String(request.number ?? 0).padStart(10, '0'), capability)))]
      const rows = await readSpoolInBatches(runQuery, SPOOL_JOB_REF_SELECT, 'listident', ids, 'spool-job-references', legacy, notes)
      refs = mapSpoolJobRefs(rows)
    }
    for (const r of out) {
      const header = headers.get(r.temse ?? '')
      if (header) {
        r.storage = header.storage
        r.codepage = header.codepage
        r.lines = header.lines
        r.bytes = header.bytes
      }
      const ref = refs.get(r.number ?? -1)
      if (ref) r.job = ref
    }
  }
  return { requests: out, count: out.length, notes: [...new Set(notes)] }
}

/** Keep every predicate and the total ordering on SAP before applying any row limit. */
async function readLegacySpoolRows(
  runQuery: SpoolJobQueryRunner,
  mainSql: string,
  terms: readonly string[],
  ids: readonly string[] | undefined,
  limit: number
): Promise<SpoolJobRow[]> {
  const orderBy = 'rqcretime DESCENDING, rqident DESCENDING'
  const where = (batch: readonly string[]) => [...terms, ...(ids ? [`rqident IN ( ${batch.join(', ')} )`] : [])].join(' AND ')
  const render = (select: string, batch: readonly string[]) => select + (where(batch) ? ` WHERE ${where(batch)}` : '') + ` ORDER BY ${orderBy}`
  // Only the projection changes. Fetching an unfiltered prefix would lose matching rows.
  const select = (ids ?? ['']).every(id => fitsLegacyJobQuery(render(mainSql, ids ? [id] : [])))
    ? mainSql : 'SELECT rqident, rqcretime FROM tsp01'
  const renderSelection = (batch: readonly string[]) => render(select, batch)
  for (const id of ids ?? ['']) {
    const sql = renderSelection(ids ? [id] : [])
    if (!fitsLegacyJobQuery(sql)) {
      throw new DatapreviewQueryError('spool-main', undefined, {
        category: 'SQL_LENGTH_LIMIT', reason: `Spool selection exceeds the ${LEGACY_MAX_SQL_LENGTH}-character single-line SQL budget even with a key projection; shorten the filters`,
        sqlLength: sql.length
      })
    }
  }
  const batches = ids ? buildSqlValueBatches(ids, renderSelection, 'listSpoolRequests') : [[]]
  const candidates: SpoolJobRow[] = []
  for (const batch of batches) {
    try {
      candidates.push(...await runDatapreviewStage(runQuery, renderSelection(batch), limit, 'spool-main'))
    } catch (error) {
      if (error instanceof DatapreviewQueryError && error.diagnostic.category === 'ORDER_SYNTAX') {
        throw new DatapreviewQueryError('spool-main', error, {
          category: 'ORDERING_UNSUPPORTED', reason: 'SAP rejected the ordering required for newest-first spool selection; complete ordered selection cannot be guaranteed'
        })
      }
      throw error
    }
  }
  // Preserve the subsecond portion for global selection, even though the public timestamp is seconds only.
  candidates.sort((left, right) => cell(right, 'RQCRETIME').localeCompare(cell(left, 'RQCRETIME'))
    || (cellInt(right, 'RQIDENT') ?? 0) - (cellInt(left, 'RQIDENT') ?? 0))
  const selected = candidates.slice(0, limit)
  if (select === mainSql || !selected.length) return selected

  const selectedIds = selected.map(row => {
    const id = cellInt(row, 'RQIDENT')
    if (!id || id < 1) {
      throw new DatapreviewQueryError('spool-main-details', undefined, {
        category: 'ROWS_CHANGED', reason: 'A selected spool key is invalid; retry the listing'
      })
    }
    return String(id)
  })
  const details = await runSqlInBatches((sql, rowLimit) => runDatapreviewStage(runQuery, sql, rowLimit, 'spool-main-details'),
    mainSql, 'rqident', selectedIds, { operation: 'listSpoolRequests', legacy: true, rowLimit: count => count })
  const byId = new Map(details.map(row => [cell(row, 'RQIDENT'), row]))
  return selected.map(key => {
    const detail = byId.get(cell(key, 'RQIDENT'))
    if (!detail || cell(detail, 'RQCRETIME') !== cell(key, 'RQCRETIME')) {
      throw new DatapreviewQueryError('spool-main-details', undefined, {
        category: 'ROWS_CHANGED', reason: 'Selected spool rows changed or disappeared during detail retrieval; retry the listing'
      })
    }
    return detail
  })
}

/** 本子集的固定边界说明（对齐 VSP handlers_spool.go 的 notes 语义）。 */
function spoolNotes(): string[] {
  return [
    'read-only SQL subset: spool content (TemSe/TST03 decode) and job logs (RFC/XBP) are not part of this tool'
  ]
}

/** TBTCP 反查：按 WHERE 谓词取作业步骤引用，按 spool 号键控（VSP L171-190）。 */
const SPOOL_JOB_REF_SELECT = 'SELECT jobname, jobcount, stepcount, progname, variant, authcknam, listident FROM tbtcp'

async function spoolJobRefs(
  runQuery: SpoolJobQueryRunner,
  where: string,
  limit: number,
  capability: string
): Promise<{ rows: Map<number, SpoolJobRef>; limitReached: boolean }> {
  const rows = await runDatapreviewStage(runQuery,
    `${SPOOL_JOB_REF_SELECT} WHERE ${where}`,
    limit,
    'spool-job-references'
  )
  return { rows: mapSpoolJobRefs(rows), limitReached: rows.length >= limit }
}

function mapSpoolJobRefs(rows: readonly SpoolJobRow[]): Map<number, SpoolJobRef> {
  const out = new Map<number, SpoolJobRef>()
  for (const row of rows ?? []) {
    const n = cellInt(row, 'LISTIDENT') ?? 0
    if (n === 0) continue
    out.set(n, {
      name: cell(row, 'JOBNAME'),
      count: cell(row, 'JOBCOUNT'),
      step: cellInt(row, 'STEPCOUNT'),
      program: cell(row, 'PROGNAME'),
      variant: cell(row, 'VARIANT'),
      user: cell(row, 'AUTHCKNAM')
    })
  }
  return out
}

/** TST01 头表读取：dname IN (...) → 存储/码页/行数/字节（VSP temseHeaders L192-216）。 */
async function temseHeaders(
  runQuery: SpoolJobQueryRunner,
  names: readonly string[],
  capability: string,
  legacy: boolean,
  notes: string[]
): Promise<Map<string, { storage: string; codepage: string; lines?: number; bytes?: number }>> {
  const out = new Map<string, { storage: string; codepage: string; lines?: number; bytes?: number }>()
  if (names.length === 0) return out
  const quoted = names.map(n => quoteLiteral(n, capability))
  const rows = await readSpoolInBatches(runQuery,
    'SELECT dname, dtype, drectyp, dcharcod, dstotyp, drows, dsize, dlinelen, dnoparts, dcreater FROM tst01',
    'dname', quoted, 'temse-headers', legacy, notes
  )
  for (const row of rows ?? []) {
    out.set(cell(row, 'DNAME'), {
      storage: cell(row, 'DSTOTYP'),
      codepage: cell(row, 'DCHARCOD'),
      lines: cellInt(row, 'DROWS'),
      bytes: cellInt(row, 'DSIZE')
    })
  }
  return out
}

async function readSpoolInBatches(
  runQuery: SpoolJobQueryRunner,
  baseSql: string,
  column: string,
  values: readonly string[],
  stage: 'temse-headers' | 'spool-job-references',
  legacy: boolean,
  notes: string[]
): Promise<readonly SpoolJobRow[]> {
  return runSqlInBatches((sql, limit) => runDatapreviewStage(runQuery, sql, limit, stage), baseSql, column, values, {
    operation: `listSpoolRequests (${stage})`, legacy, rowLimit: count => count * 2,
    onLimitReached: () => notes.push(`${stage} reached its per-batch row budget; enrichment may be truncated.`)
  })
}

/* ==========================================================================
 * 后台作业清单（VSP jobs.go Jobs L69-191 的移植）
 * ========================================================================== */

/** listJobs 的过滤输入（全部可选；limit 恒生效）。 */
export interface JobFilterInput {
  /** 作业名：精确，或带 * 通配的 LIKE 模式。 */
  name?: string
  /** 计划者用户（精确，自动大写）。 */
  user?: string
  /** 状态码一个或多个，如 F/R/A（TBTCO.STATUS）。 */
  status?: string
  /** 只看含运行该程序的步骤的作业（经 TBTCP 反查）。 */
  program?: string
  /** 计划日期下界（YYYY-MM-DD，按 sdldate）。 */
  from?: string
  /** 计划日期上界（YYYY-MM-DD）。 */
  to?: string
  /** 返回条数上限：默认 50，上限 500。 */
  limit?: number
}

/** 作业步骤（TBTCP 行，VSP JobStep 等价）。 */
export interface JobStep {
  step?: number
  program?: string
  variant?: string
  user?: string
  lang?: string
  status?: string
  /** 该步骤写出的 spool 请求号（TBTCP.LISTIDENT）。 */
  spool?: number
  /** 外部命令（EXTCMD/XPGPROG，当步骤不是 ABAP 程序时）。 */
  external?: string
}

/** 一个后台作业：TBTCO 行 + TBTCP 步骤增补（VSP Job 等价）。 */
export interface Job {
  name: string
  count: string
  status?: string
  /** 状态码的英文释义（VSP jobStatusText L53-55）。 */
  statusText?: string
  user?: string
  jobClass?: string
  periodic?: boolean
  server?: string
  scheduled?: string
  released?: string
  started?: string
  ended?: string
  /** 实际运行时长（started→ended 的秒数，有起止才给）。 */
  durationSeconds?: number
  steps?: JobStep[]
}

/** TBTCO.STATUS → 英文释义（VSP jobs.go L53-55 逐项对齐）。 */
const JOB_STATUS_TEXT: Record<string, string> = {
  P: 'scheduled', S: 'released', Y: 'ready', R: 'active', F: 'finished', A: 'cancelled', Z: 'put active'
}

/** listJobs 的返回（对齐 VSP jobListResult，附边界说明）。 */
export interface JobListResult {
  jobs: Job[]
  count: number
  /** 边界说明：作业日志读取（RFC/XBP）不在本子集内。 */
  notes: string[]
}

function jobKeyPredicate(row: SpoolJobRow): string {
  return `( jobname = ${quoteLiteral(cell(row, 'JOBNAME'), 'listJobs')} AND jobcount = ${quoteLiteral(cell(row, 'JOBCOUNT'), 'listJobs')} )`
}

function jobRowKey(row: SpoolJobRow): string {
  return `${cell(row, 'JOBNAME')}\u0000${cell(row, 'JOBCOUNT')}`
}

/**
 * 按实际传输 SQL 长度动态分批。现代版本沿用固定 4 key 批；751 批次必须
 * 包含 SELECT、完整 WHERE、OR 和 ORDER BY，且单批至少一个作业 key。
 */
function buildJobKeyBatches(
  jobs: readonly SpoolJobRow[],
  renderSql?: (predicates: readonly string[]) => string
): string[][] {
  if (!renderSql) {
    return Array.from({ length: Math.ceil(jobs.length / JOB_KEY_BATCH_SIZE) }, (_, index) =>
      jobs.slice(index * JOB_KEY_BATCH_SIZE, index * JOB_KEY_BATCH_SIZE + JOB_KEY_BATCH_SIZE).map(jobKeyPredicate))
  }
  const batches: string[][] = []
  let batch: string[] = []
  for (const job of jobs) {
    const predicate = jobKeyPredicate(job)
    if (!fitsLegacyJobQuery(renderSql([predicate]))) {
      throw new Error(`listJobs: a single job key query exceeds the ${LEGACY_MAX_SQL_LENGTH}-character datapreview limit.`)
    }
    if (batch.length && !fitsLegacyJobQuery(renderSql([...batch, predicate]))) {
      batches.push(batch)
      batch = []
    }
    batch.push(predicate)
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

async function boundedJobSteps(
  runQuery: SpoolJobQueryRunner,
  jobs: readonly Job[],
  notes: string[],
  legacy: boolean
): Promise<SpoolJobRow[]> {
  const collected: SpoolJobRow[] = []
  const select = 'SELECT jobname, jobcount, stepcount, progname, variant, authcknam, language, status, listident, xpgprog, extcmd FROM tbtcp'
  const orderBy = legacy ? 'stepcount' : 'jobname, jobcount, stepcount'
  const batches = buildJobKeyBatches(
    jobs.map(job => ({ JOBNAME: job.name, JOBCOUNT: job.count })),
    legacy ? predicates => `${select} WHERE ${predicates.join(' OR ')} ORDER BY ${orderBy}` : undefined
  )
  for (const predicates of batches) {
    const pageSize = predicates.length * 20
    const rows = await runWithOrderFallback(runQuery, select, predicates.join(legacy ? ' OR ' : '\nOR '),
      orderBy, pageSize, notes, 'jobs-steps', legacy)
    collected.push(...rows)
    if (rows.length >= pageSize) notes.push('Step enrichment reached the per-batch row budget (20 rows per selected job); steps may be truncated within that batch.')
  }
  return collected
}

async function readLegacyJobRows(
  runQuery: SpoolJobQueryRunner,
  mainSql: string,
  terms: readonly string[],
  programKeys: readonly SpoolJobRow[] | undefined,
  limit: number,
  notes: string[]
): Promise<SpoolJobRow[]> {
  const where = terms.join(' AND ')
  let selected: readonly SpoolJobRow[]
  if (programKeys) {
    const keyedWhere = (keys: readonly string[]) => where ? `${where} AND ( ${keys.join(' OR ')} )` : keys.join(' OR ')
    const candidates: SpoolJobRow[] = []
    for (const keys of buildJobKeyBatches(programKeys, keys => `${JOB_KEY_SELECT} WHERE ${keyedWhere(keys)}`)) {
      candidates.push(...await runWithOrderFallback(runQuery, JOB_KEY_SELECT, keyedWhere(keys), '', keys.length, notes, 'jobs-main-keys', true))
    }
    candidates.sort(compareJobRows)
    selected = candidates.slice(0, limit)
  } else {
    const filter = where ? ` WHERE ${where}` : ''
    const suffix = `${filter} ORDER BY ${LEGACY_JOB_ORDER}`
    const select = fitsLegacyJobQuery(mainSql + suffix) ? mainSql : JOB_KEY_SELECT
    const orderBy = fitsLegacyJobQuery(select + suffix) ? LEGACY_JOB_ORDER : ''
    selected = await runWithOrderFallback(runQuery, select, where, orderBy, limit, notes, 'jobs-main', true)
    if (selected.length >= limit) {
      notes.push(orderBy
        ? 'At LIMIT, jobs with the same start date/time may be omitted before client-side tie sorting.'
        : 'ORDER BY exceeded the datapreview SQL limit. At LIMIT, latest matching selection is not guaranteed.')
    }
    if (select === mainSql) return [...selected]
  }

  const details = new Map<string, SpoolJobRow>()
  for (const keys of buildJobKeyBatches(selected, keys => `${JOB_DETAIL_CORE_SELECT} WHERE ${keys.join(' OR ')}`)) {
    const rows = await runWithOrderFallback(runQuery, JOB_DETAIL_CORE_SELECT, keys.join(' OR '), '', keys.length, notes, 'jobs-main-details', true)
    for (const row of rows) details.set(jobRowKey(row), row)
  }
  const rows: SpoolJobRow[] = []
  for (const key of selected) {
    const detail = details.get(jobRowKey(key))
    if (detail) rows.push({ ...detail, ...key })
  }
  if (rows.length < selected.length) notes.push('Some selected jobs were missing when their details were retrieved.')
  return rows
}

function compareJobRows(left: SpoolJobRow, right: SpoolJobRow): number {
  const byStarted = (parseSapStamp(right.STRTDATE, cell(right, 'STRTTIME')) ?? '').localeCompare(parseSapStamp(left.STRTDATE, cell(left, 'STRTTIME')) ?? '')
  if (byStarted !== 0) return byStarted
  const byScheduled = (parseSapStamp(right.SDLDATE, cell(right, 'SDLTIME')) ?? '').localeCompare(parseSapStamp(left.SDLDATE, cell(left, 'SDLTIME')) ?? '')
  return byScheduled || cell(left, 'JOBNAME').localeCompare(cell(right, 'JOBNAME'))
}

/**
 * 列出后台作业，实际开始时间倒序，附步骤清单（VSP jobs.go L69-191）。
 * 步骤增补与作业日志边界说明随结果返回——日志本体在 VSP 也走 RFC/XBP。
 */
export async function listJobs(
  runQuery: SpoolJobQueryRunner,
  input: JobFilterInput,
  basisRelease?: number
): Promise<JobListResult> {
  const capability = 'listJobs'
  const limit = normalizeLimit(input?.limit)
  const notes = jobNotes()
  const legacy = basisRelease === 751
  const terms: string[] = []

  if (input?.name !== undefined && String(input.name).trim() !== '') {
    const name = String(input.name).trim().toUpperCase()
    // 含 * 或 % 走 LIKE，否则精确等值（VSP jobs.go L75-81）
    if (name.includes('*') || name.includes('%')) {
      terms.push(`jobname LIKE ${likeLiteral(name, capability)}`)
    } else {
      terms.push(`jobname = ${nameLiteral(name, capability, 'name')}`)
    }
  }
  if (input?.user !== undefined && String(input.user).trim() !== '') {
    terms.push(`sdluname = ${nameLiteral(input.user, capability, 'user')}`)
  }
  if (input?.status !== undefined && String(input.status).trim() !== '') {
    // 状态码白名单：只接受已知字母（防注入且防脏码）
    const codes = String(input.status).toUpperCase().split(/[\s,]+/).filter(code => code in JOB_STATUS_TEXT)
    if (codes.length > 0) {
      terms.push(`status IN ( ${codes.map(code => `'${code}'`).join(', ')} )`)
    }
  }
  if (input?.from !== undefined && String(input.from).trim() !== '') {
    const { plain } = parseDateBoundary(input.from, capability, 'from')
    terms.push(`sdldate >= ${quoteLiteral(plain, capability)}`)
  }
  if (input?.to !== undefined && String(input.to).trim() !== '') {
    const { plain } = parseDateBoundary(input.to, capability, 'to')
    terms.push(`sdldate <= ${quoteLiteral(plain, capability)}`)
  }
  let programKeys: SpoolJobRow[] | undefined
  if (input?.program !== undefined && String(input.program).trim() !== '') {
    const program = normalizeRepositoryName(String(input.program).trim().toUpperCase(), `${capability}.program`)
    const stepRows = await runWithOrderFallback(runQuery, 'SELECT jobname, jobcount FROM tbtcp',
      `progname = ${quoteLiteral(program, capability)}`, 'sdldate DESCENDING, sdltime DESCENDING',
      limit * 4, notes, 'jobs-program-keys', legacy)
    if (stepRows.length >= limit * 4) {
      notes.push('Program preselection reached limit * 4 step rows; matching jobs outside this scheduled-time candidate window may be omitted, including ties at the boundary.')
    }
    programKeys = [...new Map(stepRows.map(row => [jobRowKey(row), row])).values()]
    if (programKeys.length === 0) {
      return { jobs: [], count: 0, notes }
    }
  }

  const mainColumns = 'jobname, jobcount, status, sdldate, sdltime, reldate, reltime, strtdate, strttime, enddate, endtime, sdluname, reaxserver, execserver, periodic, jobclass'
  const mainSql = `SELECT ${mainColumns}${legacy ? '' : ', joblog'} FROM tbtco`
  const orderBy = 'strtdate DESCENDING, strttime DESCENDING, sdldate DESCENDING, sdltime DESCENDING'
  const rows: SpoolJobRow[] = []
  if (legacy) {
    rows.push(...await readLegacyJobRows(runQuery, mainSql, terms, programKeys, limit, notes))
  } else if (programKeys) {
    for (const keys of buildJobKeyBatches(programKeys)) {
      const where = keys.map(key => [...terms, key].join('\nAND ')).join('\nOR ')
      rows.push(...await runWithOrderFallback(runQuery, mainSql, where, orderBy, limit, notes))
    }
  } else {
    rows.push(...await runWithOrderFallback(runQuery, mainSql, terms.join('\nAND '), orderBy, limit, notes))
  }

  const jobs: Job[] = (rows ?? []).map(row => {
    const started = parseSapStamp(row.STRTDATE, cell(row, 'STRTTIME'))
    const ended = parseSapStamp(row.ENDDATE, cell(row, 'ENDTIME'))
    const status = cell(row, 'STATUS')
    const job: Job = {
      name: cell(row, 'JOBNAME'),
      count: cell(row, 'JOBCOUNT'),
      status,
      user: cell(row, 'SDLUNAME'),
      jobClass: cell(row, 'JOBCLASS'),
      periodic: cell(row, 'PERIODIC') === 'X',
      scheduled: parseSapStamp(row.SDLDATE, cell(row, 'SDLTIME')),
      released: parseSapStamp(row.RELDATE, cell(row, 'RELTIME')),
      started,
      ended
    }
    if (JOB_STATUS_TEXT[status]) job.statusText = JOB_STATUS_TEXT[status]
    const server = cell(row, 'EXECSERVER') || cell(row, 'REAXSERVER')
    if (server) job.server = server
    if (started && ended) {
      const seconds = Math.round((Date.parse(ended) - Date.parse(started)) / 1000)
      if (Number.isFinite(seconds)) job.durationSeconds = seconds
    }
    return job
  })
  // 回退场景的客户端排序：实际开始倒序，其次计划时间倒序（对齐 VSP 的
  // ORDER BY 意图；ISO 字符串可直接比较）
  if (jobs.length > 1) {
    jobs.sort((a, b) => {
      const byStarted = (b.started ?? '').localeCompare(a.started ?? '')
      if (byStarted !== 0) return byStarted
      const byScheduled = (b.scheduled ?? '').localeCompare(a.scheduled ?? '')
      if (byScheduled !== 0) return byScheduled
      return a.name.localeCompare(b.name)
    })
  }
  jobs.splice(limit)

  if (jobs.length > 0) {
    const stepRows = await boundedJobSteps(runQuery, jobs, notes, legacy)
    const index = new Map(jobs.map((j, i) => [`${j.name}\u0000${j.count}`, i]))
    const sorted = [...(stepRows ?? [])].sort((a, b) => {
      const key = (row: SpoolJobRow) =>
        `${cell(row, 'JOBNAME')}\u0000${cell(row, 'JOBCOUNT')}\u0000${cell(row, 'STEPCOUNT').padStart(4, '0')}`
      return key(a).localeCompare(key(b))
    })
    for (const row of sorted) {
      const i = index.get(`${cell(row, 'JOBNAME')}\u0000${cell(row, 'JOBCOUNT')}`)
      if (i === undefined) continue
      const step: JobStep = {
        program: cell(row, 'PROGNAME'),
        variant: cell(row, 'VARIANT'),
        user: cell(row, 'AUTHCKNAM'),
        lang: cell(row, 'LANGUAGE'),
        status: cell(row, 'STATUS'),
        spool: cellInt(row, 'LISTIDENT')
      }
      step.step = cellInt(row, 'STEPCOUNT')
      if (!step.program) {
        const external = `${cell(row, 'EXTCMD')} ${cell(row, 'XPGPROG')}`.trim()
        if (external) step.external = external
      }
      ;(jobs[i].steps ??= []).push(step)
    }
  }
  return { jobs, count: jobs.length, notes: [...new Set(notes)] }
}

/** 作业子集的固定边界说明。 */
function jobNotes(): string[] {
  return [
    'read-only SQL subset: job logs are TemSe objects most systems keep in files; reading them needs RFC/XBP (VSP parity) which this tool does not do'
  ]
}

/* ==========================================================================
 * 客户端绑定（窄接口注入，风格对齐 CrossReferenceApi.bind 模式）
 * ========================================================================== */

/**
 * 项目底层自由 SQL 能力的最小结构视图（duck typing，与
 * CrossReferenceApi.AdtFreestyleQueryCapability 同构）。
 */
export interface AdtFreestyleQueryCapability {
  runQuery(
    sqlQuery: string,
    rowNumber?: number,
    decode?: boolean
  ): Promise<{ values?: SpoolJobRow[] }>
}

/**
 * 把项目 runQuery 底层能力绑定成逐次限额的查询通道。
 * decode 必须为 true（状态码/补零标识依赖解码后的字符值）。
 */
export function bindSpoolJobQueryRunner(client: AdtFreestyleQueryCapability): SpoolJobQueryRunner {
  return async (sql, rowLimit) => {
    const result = await client.runQuery(sql, rowLimit, true)
    return result?.values ?? []
  }
}

/** 把查询通道绑定成处理器可注入的窄客户端。 */
export function createSpoolJobClient(
  runner: SpoolJobQueryRunner,
  resolveBasisRelease?: () => Promise<number | undefined>
): SpoolJobClient {
  return {
    listSpoolRequests: async input => listSpoolRequests(runner, input, await resolveBasisRelease?.()),
    listJobs: async input => {
      const basisRelease = await resolveBasisRelease?.()
      return listJobs(runner, input, basisRelease)
    },
    readSpoolContent: requestNumber => readSpoolContent(runner, requestNumber)
  }
}

/** 兼容导出：行类型与 CrossReferenceApi 的一致（同一 datapreview 通道）。 */
export type { CrossReferenceRow as SpoolJobSqlRow }
