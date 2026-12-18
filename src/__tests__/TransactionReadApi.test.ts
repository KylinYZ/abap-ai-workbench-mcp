import {
  getTransaction,
  normalizeTransactionCode,
  createTransactionReadClient
} from '../adt/TransactionReadApi.js';

/**
 * TransactionReadApi 只读契约测试（mock SQL 通道，绝不连接真实 SAP）。
 * 断言四类内容：
 *   1. SQL 拼装契约：TSTC/TSTCT 两条 SELECT 逐字对齐（tcode 字面量引号转义）；
 *   2. 行解析：program/description 映射、无翻译缺失、无程序缺失；
 *   3. 注入与校验防线：事务码白名单、语言键校验、不存在事务码明确报错；
 *   4. 客户端绑定（decode=true 由绑定固定）。
 */

function runnerMock(rows: Record<string, unknown>[]) {
  const calls: string[] = [];
  const run = jest.fn(async (sql: string) => {
    calls.push(sql);
    const lower = sql.toLowerCase();
    if (lower.includes('from tstct')) {
      return { values: rows.filter(r => r.TTEXT !== undefined) };
    }
    if (lower.includes('from tstcp')) return { values: rows.filter(r => r.PARAM !== undefined) };
    if (lower.includes('from tadir')) return { values: rows.filter(r => r.DEVCLASS !== undefined) };
    if (lower.includes('from tstc where tcode in')) return { values: rows.filter(r => r.VARIANT_TARGET).map(r => ({ TCODE: r.VARIANT_TARGET })) };
    if (lower.includes('from tstc where')) return { values: rows.filter(r => r.TCODE !== undefined) };
    throw new Error(`unexpected sql: ${sql}`);
  });
  return Object.assign(run, { calls }) as unknown as
    ((sql: string, rowLimit?: number) => Promise<{ values?: Record<string, unknown>[] }>) & { calls: string[] };
}

describe('getTransaction (VSP GetTransaction 语义，TSTC/TSTCT 通道)', () => {
  it('reads program and description with both SELECTs', async () => {
    const runner = runnerMock([{ TCODE: 'SE38', PGMNA: 'SAPMS38M', TTEXT: 'ABAP Editor', DYPNO: 100, CINFO: '00', DEVCLASS: 'SEU' }]);
    const result = await getTransaction(runner, { transaction: ' se38 ', language: 'en' });
    expect(runner.calls[0]).toBe("SELECT tcode, pgmna, dypno, cinfo FROM tstc WHERE tcode = 'SE38'");
    // SPRSL 是 1 位 SAP 内部语言键：2 位 ISO 字面量（'EN'）超列宽会被
    // datapreview 拒（真机实测 400）——查询前必须转内部键（en→e）
    expect(runner.calls[1]).toBe("SELECT ttext FROM tstct WHERE sprsl = 'E' AND tcode = 'SE38'");
    expect(result.transaction).toBe('SE38');
    expect(result.program).toBe('SAPMS38M');
    expect(result.description).toBe('ABAP Editor');
    expect(result.language).toBe('EN');
    expect(result).toMatchObject({ kind: 'DIALOG', screen: '0100', cinfo: '00', package: 'SEU', evidence: ['TSTC', 'TSTCT', 'TADIR'] });
    expect(runner.calls).toHaveLength(3);
  });

  it.each([
    ['02', '/*/ABC/ZTX FIELD=007;', { kind: 'PARAMETER', calledTransaction: '/ABC/ZTX', skipInitialScreen: true }],
    ['02', '/NSE38', { kind: 'PARAMETER', calledTransaction: 'SE38', skipInitialScreen: false }],
    ['02', '@SM30 ZVAR', { kind: 'VARIANT', calledTransaction: 'SM30', variant: 'ZVAR' }],
    ['08', '\\CLASS=ZCL_TEST\\METHOD=START\\PROGRAM=ZTEST', { kind: 'OO', className: 'ZCL_TEST', method: 'START', targetProgram: 'ZTEST' }],
    ['02', '/*OS_APPLICATION CLASS=ZCL_TEST;METHOD=START;', { kind: 'OO', className: 'ZCL_TEST', method: 'START' }],
    ['90', 'ZREPORT_VAR', { kind: 'REPORT', variant: 'ZREPORT_VAR' }],
    ['01', '', { kind: 'AREA_MENU' }],
    ['XX', 'unrecognized format', { kind: 'UNKNOWN', note: expect.stringContaining('could not be fully resolved') }]
  ])('parses startup metadata for CINFO %s / %s', async (CINFO, PARAM, expected) => {
    const runner = runnerMock([{ TCODE: '/ABC/ZTX', PGMNA: 'ZPGM', CINFO, PARAM }]);
    const result = await getTransaction(runner, { transaction: '/abc/ztx' });
    expect(result).toMatchObject({ transaction: '/ABC/ZTX', program: 'ZPGM', cinfo: CINFO, ...expected });
    if (PARAM) expect(result).toMatchObject({ parameter: PARAM, evidence: ['TSTC', 'TSTCP'] });
  });

  it.each(['@@SM30 ZVAR', '@@ZVAR SM30'])('resolves %s only when the candidate is unique', async PARAM => {
    const row = { TCODE: 'ZTX', CINFO: '02', PARAM, VARIANT_TARGET: 'SM30' };
    const input = { transaction: 'ZTX' };
    const result = await getTransaction(runnerMock([row]), input);
    expect(result).toMatchObject({ kind: 'VARIANT', calledTransaction: 'SM30', variant: 'ZVAR' });
    const ambiguous = await getTransaction(runnerMock([row, { VARIANT_TARGET: 'ZVAR' }]), input);
    expect(ambiguous).toMatchObject({ kind: 'VARIANT', parameter: PARAM, note: expect.stringContaining('could not be fully resolved') });
    expect(ambiguous.calledTransaction).toBeUndefined();
  });

  it('preserves partial evidence when a startup or package table is unavailable', async () => {
    const runner = jest.fn(async (sql: string) => {
      if (/from tstc where/i.test(sql)) return { values: [{ PGMNA: 'ZPGM', CINFO: '02' }] };
      if (/from tstct /i.test(sql)) return { values: [{ TTEXT: 'Description' }] };
      throw new Error('sensitive upstream details');
    });
    const result = await getTransaction(runner, { transaction: 'ZTX' });
    expect(result).toMatchObject({ program: 'ZPGM', description: 'Description', kind: 'UNKNOWN', evidence: ['TSTC', 'TSTCT'] });
    expect(result.note).toContain('TSTCP');
    expect(result.note).toContain('TADIR');
    expect(result.note).not.toContain('sensitive');
  });

  it('returns no description when the target language has no translation', async () => {
    const runner = runnerMock([{ TCODE: 'SE38', PGMNA: 'SAPMS38M' }]);
    const result = await getTransaction(runner, { transaction: 'SE38', language: 'ZH' });
    expect(result.description).toBeUndefined();
    expect(result.program).toBe('SAPMS38M');
    expect(result.language).toBe('ZH');
  });

  it('degrades gracefully when the description channel fails (TSTCT restricted)', async () => {
    // 专用 DEV 实测：TSTCT datapreview 一律 Internal server error（环境级限制）
    const calls: string[] = [];
    const runner = jest.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.toLowerCase().includes('from tstct')) throw new Error('Internal server error');
      if (sql.toLowerCase().includes('from tstc')) return { values: [{ TCODE: 'SE38', PGMNA: 'SAPMS38M' }] };
      throw new Error('unexpected: ' + sql);
    }) as any;
    const result = await getTransaction(runner, { transaction: 'SE38', language: 'EN' });
    expect(result.program).toBe('SAPMS38M');
    expect(result.description).toBeUndefined();
    expect(result.note).toContain('TSTCT');
  });

  it('reports a clear error for a transaction that does not exist', async () => {
    const runner = runnerMock([]);
    await expect(getTransaction(runner, { transaction: 'ZZZZ' })).rejects.toThrow(/does not exist in TSTC/);
  });

  it('rejects malformed transaction codes and language keys', async () => {
    const runner = runnerMock([]);
    await expect(getTransaction(runner, { transaction: "A';--" })).rejects.toThrow(/not a transaction code/);
    await expect(getTransaction(runner, { transaction: '' })).rejects.toThrow(/not a transaction code/);
    await expect(getTransaction(runner, { transaction: 'SE38', language: 'CHN' })).rejects.toThrow(/language key/);
    expect(runner.calls).toHaveLength(0);
  });
});

describe('normalizeTransactionCode', () => {
  it('upper-cases and whitelists', () => {
    expect(normalizeTransactionCode(' se38 ', 'x')).toBe('SE38');
    expect(normalizeTransactionCode('ZABC', 'x')).toBe('ZABC');
    expect(() => normalizeTransactionCode('A B', 'x')).toThrow();
    expect(() => normalizeTransactionCode('x'.repeat(21), 'x')).toThrow();
  });
});

describe('createTransactionReadClient binding', () => {
  it('binds runQuery with decode=true', async () => {
    const runQuery = jest.fn(async () => ({
      values: [{ TCODE: 'SE38', PGMNA: 'SAPMS38M' }, { TTEXT: 'ABAP Editor' }]
    }));
    const client = createTransactionReadClient({ runQuery });
    const result = await client.getTransaction({ transaction: 'SE38', language: 'EN' });
    expect(runQuery).toHaveBeenCalledWith(expect.stringContaining('FROM tstc'), 1, true);
    expect(result.program).toBe('SAPMS38M');
  });

  it.each(['/ABC/ZTX', 'ZOTHER'])('accepts a TRANT package only for the requested transaction (%s)', async name => {
    const request = jest.fn(async () => ({
      body: '<header core:name="' + name + '"><core:packageRef core:name="ZPKG"/></header>',
      headers: {}, status: 200, statusText: 'OK'
    }));
    const client = createTransactionReadClient({
      runQuery: runnerMock([{ TCODE: '/ABC/ZTX', PGMNA: 'ZPGM', CINFO: '00' }]), httpClient: { request }
    });
    const result = await client.getTransaction({ transaction: '/abc/ztx', language: 'DE' });
    expect(request).toHaveBeenCalledWith('/sap/bc/adt/vit/wb/object_type/TRANT/object_name/%2FABC%2FZTX', {
      method: 'GET', headers: { Accept: 'application/vnd.sap.adt.basic.object.properties+xml' }
    });
    expect(result.description).toBeUndefined();
    expect(result.package).toBe(name === '/ABC/ZTX' ? 'ZPKG' : undefined);
    expect(result.evidence).toEqual(name === '/ABC/ZTX' ? ['TSTC', 'ADT_TRANT'] : ['TSTC']);
  });
});
