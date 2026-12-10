import { buildSqlValueBatches, LEGACY_DATAPREVIEW_SQL_LENGTH, runSqlInBatches } from '../adt/DatapreviewSqlBatching.js';

describe('legacy datapreview SQL value batching', () => {
  it('plans 250-character batches across the SQL size boundary without dropping values', () => {
    const values = Array.from({ length: 20 }, (_, index) => `'SPOOL_TEMSE_OBJECT_${index + 1}'`);
    const batches = buildSqlValueBatches(values, batch => `SELECT x FROM tst01 WHERE dname IN ( ${batch.join(', ')} )`, 'temse');
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      const sql = `SELECT x FROM tst01 WHERE dname IN ( ${batch.join(', ')} )`;
      expect(sql.length).toBeLessThanOrEqual(LEGACY_DATAPREVIEW_SQL_LENGTH);
      expect(sql).not.toMatch(/[\r\n]/);
    }
    expect(batches.flat()).toEqual(values);
  });

  it('accepts exactly 250 characters and accounts for escaped quotes', () => {
    const render = (batch: readonly string[]) => `SELECT x FROM t WHERE k IN ( ${batch.join(', ')} )`;
    const literal = `'${'A'.repeat(250 - render(["''"]).length)}'`;
    expect(render([literal])).toHaveLength(250);
    expect(buildSqlValueBatches([literal, "'O''BRIEN'"], render, 'op')).toEqual([[literal], ["'O''BRIEN'"]]);
  });

  it('preflights later values before sending any query', async () => {
    const run = jest.fn();
    await expect(runSqlInBatches(run, 'SELECT x FROM t', 'k', ["'OK'", `'${'X'.repeat(250)}'`], {
      operation: 'op', legacy: true, rowLimit: count => count
    })).rejects.toThrow(/250-character/);
    expect(run).not.toHaveBeenCalled();
  });

  it('propagates a later batch failure instead of returning partial rows', async () => {
    const failure = new Error('denied');
    const run = jest.fn().mockResolvedValueOnce([1]).mockRejectedValueOnce(failure);
    const values = ["'" + 'A'.repeat(150) + "'", "'" + 'B'.repeat(150) + "'"];
    await expect(runSqlInBatches(run, 'SELECT x FROM t', 'k', values, {
      operation: 'op', legacy: true, rowLimit: count => count
    })).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('rejects an oversized single value before executing any batch', () => {
    const render = (batch: readonly string[]) => `SELECT x FROM t WHERE k IN ( ${batch.join(', ')} )`;
    expect(() => buildSqlValueBatches([`'${'A'.repeat(250)}'`, `'B'`], render, 'op'))
      .toThrow(/single value exceeds the 250-character/);
  });

  it('rejects multiline SQL so a literal cannot split the statement', () => {
    expect(() => buildSqlValueBatches([`'A\nB'`], batch => `SELECT x WHERE k IN ( ${batch.join(', ')} )`, 'op'))
      .toThrow(/single value exceeds/);
  });

  it('runs modern reads as one query and reports a saturated batch', async () => {
    const calls: Array<{ sql: string; limit: number; saturated?: boolean }> = [];
    const rows = await runSqlInBatches(async (sql, limit) => {
      calls.push({ sql, limit });
      return Array.from({ length: limit }, (_, index) => index);
    }, 'SELECT x FROM t', 'k', ["'1'", "'2'"], {
      operation: 'op', legacy: false, rowLimit: count => count * 2,
      onLimitReached: () => { calls[calls.length - 1].saturated = true }
    });
    expect(calls[0].sql).toBe("SELECT x FROM t WHERE k IN ( '1', '2' )");
    expect(calls[0].limit).toBe(4);
    expect(calls[0].saturated).toBe(true);
    expect(rows).toHaveLength(4);
  });

  it('reads every legacy IN batch sequentially and preserves all returned rows', async () => {
    const values = Array.from({ length: 500 }, (_, index) => `'${String(index).padStart(10, '0')}'`);
    const statements: string[] = [];
    const rows = await runSqlInBatches(async (sql, limit) => {
      statements.push(sql);
      expect(sql.length).toBeLessThanOrEqual(250);
      const literals = [...sql.matchAll(/'\d+'/g)].map(match => match[0]);
      expect(limit).toBe(literals.length * 2);
      return literals;
    }, 'SELECT listident FROM tbtcp', 'listident', values, {
      operation: 'op', legacy: true, rowLimit: count => count * 2
    });
    expect(statements.length).toBeGreaterThan(1);
    expect(rows).toEqual(values);
  });

  it('returns no query and executes nothing for an empty value list', async () => {
    const run = jest.fn();
    await expect(runSqlInBatches(run, 'SELECT x FROM t', 'k', [], {
      operation: 'op', legacy: true, rowLimit: () => 1
    })).resolves.toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});
