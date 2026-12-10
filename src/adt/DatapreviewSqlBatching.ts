/** ED1/7.51 limits the complete SQL statement; leave room below its observed 255-character ceiling. */
export const LEGACY_DATAPREVIEW_SQL_LENGTH = 250

export function fitsLegacyDatapreviewSql(sql: string): boolean {
  return sql.length <= LEGACY_DATAPREVIEW_SQL_LENGTH && !/[\r\n]/.test(sql)
}

/** Plan every batch before executing any: an oversized value must never disappear from the query. */
export function buildSqlValueBatches<T>(
  values: readonly T[],
  renderSql: (values: readonly T[]) => string,
  operation: string,
  hardCap = LEGACY_DATAPREVIEW_SQL_LENGTH
): T[][] {
  if (!Number.isInteger(hardCap) || hardCap < 1) throw new Error(`${operation}: invalid SQL length budget.`)
  const fits = (batch: readonly T[]) => {
    const sql = renderSql(batch)
    return sql.length <= hardCap && !/[\r\n]/.test(sql)
  }
  const batches: T[][] = []
  let batch: T[] = []
  for (const value of values) {
    if (!fits([value])) {
      throw new Error(`${operation}: a single value exceeds the ${hardCap}-character single-line datapreview limit.`)
    }
    if (batch.length && !fits([...batch, value])) {
      batches.push(batch)
      batch = []
    }
    batch.push(value)
  }
  if (batch.length) batches.push(batch)
  return batches
}

/** Values are SQL literals already validated/quoted by the owning API, never raw user input. */
export async function runSqlInBatches<Row>(
  runQuery: (sql: string, rowLimit: number) => Promise<readonly Row[]>,
  baseSql: string,
  column: string,
  values: readonly string[],
  options: {
    operation: string
    legacy: boolean
    rowLimit: (valueCount: number) => number
    onLimitReached?: () => void
  }
): Promise<Row[]> {
  if (!values.length) return []
  const renderSql = (batch: readonly string[]) => `${baseSql} WHERE ${column} IN ( ${batch.join(', ')} )`
  const batches = options.legacy ? buildSqlValueBatches(values, renderSql, options.operation) : [values]
  const rows: Row[] = []
  for (const batch of batches) {
    const limit = options.rowLimit(batch.length)
    const result = await runQuery(renderSql(batch), limit)
    rows.push(...result)
    if (result.length >= limit) options.onLimitReached?.()
  }
  return rows
}
