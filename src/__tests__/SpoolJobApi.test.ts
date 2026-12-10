import {
  listSpoolRequests,
  listJobs,
  bindSpoolJobQueryRunner,
  createSpoolJobClient,
  readSpoolContent,
} from '../adt/SpoolJobApi.js';
import { normalizeRepositoryName } from '../adt/CrossReferenceApi.js';
import type { SpoolJobRow, SpoolJobQueryRunner } from '../adt/SpoolJobApi.js';

/**
 * SpoolJobApi 只读契约测试（mock 自由 SQL 通道，绝不连接真实 SAP）。
 * 断言五类内容（各段标注对齐的 VSP 来源）：
 *   1. SQL 拼装契约：TSP01/TST01/TBTCP/TBTCO 查询逐字对齐 VSP spool.go L115-119/
 *      L171-190/L192-216 与 jobs.go L100-124/L154-157；
 *   2. 注入防线：控制字符/引号在查询生成前拒绝；状态码白名单；LIKE 通配转换；
 *   3. 行解析：TSP01 行 → SpoolRequest、TST01 头增补、TBTCP 步骤引用（含
 *      listident 补零到 10 位）；
 *   4. 作业清单：TBTCO 行解析（状态释义、起止时间、时长）、步骤增补、程序反查；
 *   5. 边界说明：notes 随结果返回（job log / spool content 不在子集内）。
 */

/** 构造按表路由的查询通道 mock（记录每次 SQL 与限额）。 */
function runnerRouter(routes: {
  tsp01?: SpoolJobRow[];
  tst01?: SpoolJobRow[];
  tbtcp?: SpoolJobRow[];
  tbtco?: SpoolJobRow[];
  tst03?: SpoolJobRow[];
}): SpoolJobQueryRunner & { calls: Array<{ sql: string; limit: number }> } {
  const calls: Array<{ sql: string; limit: number }> = [];
  const run = jest.fn(async (sql: string, limit: number) => {
    calls.push({ sql, limit });
    const lower = sql.toLowerCase();
    let rows: SpoolJobRow[] | undefined;
    if (lower.includes('from tsp01')) rows = routes.tsp01;
    else if (lower.includes('from tst01')) rows = routes.tst01;
    else if (lower.includes('from tst03')) rows = routes.tst03;
    else if (lower.includes('from tbtcp')) rows = routes.tbtcp;
    else if (lower.includes('from tbtco')) rows = routes.tbtco;
    if (!rows) throw new Error(`unexpected sql in test: ${sql}`);
    return rows;
  });
  return Object.assign(run, { calls }) as unknown as SpoolJobQueryRunner & { calls: Array<{ sql: string; limit: number }> };
}

function sqlAt(runner: SpoolJobQueryRunner & { calls: Array<{ sql: string; limit: number }> }, index: number): string {
  return runner.calls[index].sql;
}

/* ==========================================================================
 * 1) spool 清单（listSpoolRequests）
 * ========================================================================== */

describe('listSpoolRequests (VSP spool.go SpoolRequests port)', () => {
  it.each([751, 752, 758, 816, undefined])('enriches every spool across the SQL size boundary on BASIS %s', async basisRelease => {
    const requests = Array.from({ length: 20 }, (_, index) => ({
      RQIDENT: String(index + 1),
      RQO1NAME: `SPOOL_TEMSE_OBJECT_${index + 1}`
    }));
    const statements: string[] = [];
    const runner: SpoolJobQueryRunner = async (sql, limit) => {
      statements.push(sql);
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.includes('FROM tsp01')) return requests;
      const values = [...sql.matchAll(/'([^']+)'/g)].map(match => match[1]);
      expect(limit).toBe(values.length * 2);
      if (sql.includes('FROM tst01')) return values.map(name => ({ DNAME: name, DSTOTYP: 'D' }));
      return values.map(id => ({ LISTIDENT: id, JOBNAME: `JOB_${Number(id)}` }));
    };
    const client = createSpoolJobClient(runner, async () => basisRelease);
    const result = await client.listSpoolRequests({ limit: 20 });
    expect(result.count).toBe(20);
    for (const request of result.requests) {
      expect(request).toMatchObject({ storage: 'D', job: { name: `JOB_${request.number}` } });
    }
    for (const table of ['tst01', 'tbtcp']) {
      const queries = statements.filter(sql => sql.includes(`FROM ${table}`));
      expect(queries.length).toBeGreaterThan(1);
    }
  });

  it('queries TSP01 ordered by creation and enriches from TST01 + TBTCP', async () => {
    const runner = runnerRouter({
      tsp01: [{
        RQIDENT: '42', RQCLIENT: '300', RQOWNER: 'DEVUSER',
        RQCRETIME: '20260917080000' + '00', RQTITLE: 'night run',
        RQ0NAME: 'LIST', RQ1NAME: 'LOCL', RQ2NAME: 'ZPROG',
        RQDOCTYPE: 'LIST', RQDEST: 'LOCL', RQCOPIES: '1', RQPJREQ: '3',
        RQO1NAME: 'TEMSE01'
      }],
      tst01: [{ DNAME: 'TEMSE01', DSTOTYP: 'D', DCHARCOD: '4103', DROWS: '120', DSIZE: '5400' }],
      tbtcp: [{
        JOBNAME: 'NIGHTJOB', JOBCOUNT: '20260917', STEPCOUNT: '1',
        PROGNAME: 'ZPROG', VARIANT: 'VAR1', AUTHCKNAM: 'DEVUSER', LISTIDENT: '0000000042'
      }]
    });
    const result = await listSpoolRequests(runner, {});
    // 主查询逐字对齐 VSP spool.go L115-119
    expect(sqlAt(runner, 0)).toBe('SELECT rqident, rqclient, rqowner, rqcretime, rqtitle, rq0name, rq1name, rq2name, rqdoctype, rqdest, rqcopies, rqpjreq, rqo1name FROM tsp01 ORDER BY rqcretime DESCENDING, rqident DESCENDING');
    expect(result.count).toBe(1);
    const request = result.requests[0];
    expect(request.number).toBe(42);
    expect(request.owner).toBe('DEVUSER');
    expect(request.created).toBe('2026-09-17T08:00:00');
    expect(request.suffixes).toEqual(['LIST', 'LOCL', 'ZPROG']);
    // TST01 头增补
    expect(request.storage).toBe('D');
    expect(request.codepage).toBe('4103');
    expect(request.lines).toBe(120);
    expect(request.bytes).toBe(5400);
    // TBTCP 作业引用增补
    expect(request.job).toEqual({
      name: 'NIGHTJOB', count: '20260917', step: 1,
      program: 'ZPROG', variant: 'VAR1', user: 'DEVUSER'
    });
    // 边界说明随结果返回
    expect(result.notes[0]).toContain('spool content');
  });

  it('pads listident to ten digits for the TBTCP enrichment predicate', async () => {
    const runner = runnerRouter({
      tsp01: [{ RQIDENT: '42', RQO1NAME: '' }],
      tbtcp: [],
      tst01: []
    });
    await listSpoolRequests(runner, {});
    // VSP padSpoolIDs L151-157：10 位补零
    expect(sqlAt(runner, 1)).toContain("listident IN ( '0000000042' )");
  });

  it('resolves the job filter via TBTCP and skips TSP01 when nothing matches', async () => {
    const runner = runnerRouter({
      tbtcp: []
    });
    const result = await listSpoolRequests(runner, { job: 'NIGHTJOB' });
    expect(sqlAt(runner, 0)).toContain("FROM tbtcp WHERE jobname = 'NIGHTJOB' AND listident <> '0000000000'");
    expect(result.requests).toEqual([]);
    expect(result.count).toBe(0);
  });

  it('builds WHERE terms for owner/title/program/date bounds', async () => {
    const runner = runnerRouter({ tsp01: [], tst01: [], tbtcp: [] });
    await listSpoolRequests(runner, {
      owner: 'devuser', title: 'night*', program: 'zprog_long_name', from: '2026-09-01', to: '2026-09-17'
    });
    const sql = sqlAt(runner, runner.calls.length - 1);
    expect(sql).toContain("rqowner = 'DEVUSER'");
    expect(sql).toContain("rqtitle LIKE 'night%'");
    // RQ2NAME 截断到 12 位（VSP spool.go L86-88）
    expect(sql).toContain("rq2name = 'ZPROG_LONG_N'");
    expect(sql).toContain("rqcretime >= '20260901000000'");
    // to 边界补齐到 23595999（亚秒段，VSP spool.go L95）
    expect(sql).toContain("rqcretime <= '2026091723595999'");
  });

  it('splits the job-filtered main query by transmitted SQL length and merges all batches', async () => {
    const refs = Array.from({ length: 12 }, (_, index) => ({
      JOBNAME: `JOB_${index}`, JOBCOUNT: String(index).padStart(8, '0'), LISTIDENT: String(index + 1).padStart(10, '0')
    }));
    const statements: string[] = [];
    const runner: SpoolJobQueryRunner = async (sql, limit) => {
      statements.push(sql);
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.startsWith('SELECT jobname, jobcount')) return refs;
      if (sql.includes('FROM tst01')) {
        return [...sql.matchAll(/'TEMSE_(\d+)'/g)].map(([, id]) => ({ DNAME: `TEMSE_${id}`, DSTOTYP: 'D' }));
      }
      const ids = [...sql.matchAll(/rqident IN \( ([^)]+) \)/g)].flatMap(match => match[1].split(', '));
      return ids.map(id => ({
        RQIDENT: String(Number(id)), RQO1NAME: `TEMSE_${Number(id)}`,
        RQCRETIME: `202609170${Number(id) % 10}00000000`
      })).sort((a, b) => b.RQCRETIME.localeCompare(a.RQCRETIME)).slice(0, limit);
    };
    const result = await listSpoolRequests(runner, { job: 'NIGHTJOB', owner: 'DEVUSER', limit: 2 }, 751);
    expect(result.count).toBe(2);
    expect(result.requests.map(request => request.number)).toEqual([9, 8]);
    expect(result.requests.map(request => request.job?.name)).toEqual(['JOB_8', 'JOB_7']);
    expect(result.requests.every(request => request.storage === 'D')).toBe(true);
    const mainQueries = statements.filter(sql => sql.includes('FROM tsp01'));
    expect(mainQueries.length).toBeGreaterThan(1);
    expect(mainQueries.every(sql => sql.includes("rqowner = 'DEVUSER'") && sql.includes('ORDER BY rqcretime DESCENDING'))).toBe(true);
    const queriedIds = mainQueries.flatMap(sql => sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number));
    expect(queriedIds.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
  });

  it.each(['USER007', 'DDIC'])('keeps owner %s and the complete time window on SAP before selecting keys', async owner => {
    const stamp = '2026' + '1210' + '01595900';
    const rows = [12, 11].map(id => ({
      RQIDENT: String(id), RQCRETIME: stamp, RQOWNER: owner, RQCLIENT: '200',
      RQTITLE: 'Night output', RQ0NAME: 'LIST', RQ1NAME: 'LOCL', RQ2NAME: 'ZPROG',
      RQDOCTYPE: 'LIST', RQDEST: 'LOCL', RQCOPIES: '2', RQPJREQ: '3', RQO1NAME: 'TEMSE_' + id
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.startsWith('SELECT rqident, rqcretime')) return rows.map(({ RQIDENT, RQCRETIME }) => ({ RQIDENT, RQCRETIME }));
      if (sql.includes('FROM tsp01')) return [...rows].reverse();
      if (sql.includes('FROM tst01')) return rows.map(row => ({ DNAME: row.RQO1NAME, DSTOTYP: 'D', DCHARCOD: '4103', DROWS: '10', DSIZE: '120' }));
      return rows.map(row => ({ LISTIDENT: row.RQIDENT.padStart(10, '0'), JOBNAME: 'NIGHTJOB', JOBCOUNT: '00000001', STEPCOUNT: '1' }));
    });
    const result = await listSpoolRequests(runner, { owner, from: '2026-12-09', to: '2026-12-10', limit: 2 }, 751);
    const selection = runner.mock.calls[0][0];
    expect(selection).toBe("SELECT rqident, rqcretime FROM tsp01 WHERE rqowner = '" + owner
      + "' AND rqcretime >= '20261209000000' AND rqcretime <= '" + ('2026' + '1210' + '23595999')
      + "' ORDER BY rqcretime DESCENDING, rqident DESCENDING");
    expect(selection).toHaveLength(owner.length === 7 ? 182 : 179);
    expect(runner.mock.calls[0][1]).toBe(2);
    expect(runner.mock.calls[1][0]).toContain('rqident IN ( 12, 11 )');
    expect(runner.mock.calls[1][0]).toHaveLength(167);
    const fullProjection = runner.mock.calls[1][0].split(' WHERE ')[0];
    const originalSql = selection.replace('SELECT rqident, rqcretime FROM tsp01', fullProjection)
      .replace(', rqident DESCENDING', '');
    expect(originalSql).toHaveLength(owner.length === 7 ? 265 : 262);
    expect(result.requests.map(request => request.number)).toEqual([12, 11]);
    expect(result.requests[0]).toMatchObject({ owner, client: '200', title: 'Night output', suffixes: ['LIST', 'LOCL', 'ZPROG'],
      docType: 'LIST', device: 'LOCL', copies: 2, pages: 3, temse: 'TEMSE_12', storage: 'D', codepage: '4103', lines: 10, bytes: 120,
      job: { name: 'NIGHTJOB', count: '00000001', step: 1 } });
    expect(result.count).toBe(2);
  });

  it.each([751, 816, undefined])('rejects a filtered selection that cannot fit even the key projection on BASIS %s', async release => {
    const runner = runnerRouter({ tsp01: [] });
    await expect(listSpoolRequests(runner, {
      owner: 'HANDQSJ', title: 'X'.repeat(60), from: '2026-12-09', to: '2026-12-10', limit: 20
    }, release)).rejects.toMatchObject({
      diagnostic: { stage: 'spool-main', category: 'SQL_LENGTH_LIMIT', sqlLength: expect.any(Number), sqlLimit: 250 }
    });
    expect(runner.calls).toHaveLength(0);
  });

  it('finds matching rows beyond an unrelated prefix and retains every predicate in the key selection', async () => {
    const rows = Array.from({ length: 1020 }, (_, index) => ({
      RQIDENT: String(index + 1), RQOWNER: index < 1000 ? 'OTHER' : 'USER007',
      RQCRETIME: '2026' + '1210' + String(100000 + index).padStart(6, '0') + '00',
      RQTITLE: "O'Brien output", RQ2NAME: 'ZPROG'
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      if (!sql.includes('FROM tsp01')) return [];
      if (sql.includes('rqident IN')) {
        const ids = sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number);
        return rows.filter(row => ids.includes(Number(row.RQIDENT)));
      }
      expect(sql).toContain("rqowner = 'USER007'");
      expect(sql).toContain("rqtitle LIKE 'O''Brien%'");
      expect(sql).toContain("rq2name = 'ZPROG'");
      expect(sql).toContain("rqcretime >= '20261209000000'");
      expect(sql).toContain("rqcretime <= '" + ('2026' + '1210' + '23595999') + "'");
      expect(sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
      return rows.filter(row => row.RQOWNER === 'USER007').reverse().slice(0, limit);
    });
    const result = await listSpoolRequests(runner, {
      owner: 'USER007', title: "O'Brien*", program: 'ZPROG', from: '2026-12-09', to: '2026-12-10', limit: 5
    }, 751);
    expect(result.requests.map(row => row.number)).toEqual([1020, 1019, 1018, 1017, 1016]);
  });

  it.each([20, 50, 500].flatMap(limit => [751, 816, undefined].map(release => ({ limit, release }))))(
    'reads all $limit selected spools with bounded detail and enrichment SQL on BASIS $release', async ({ limit, release }) => {
    const rows = Array.from({ length: limit }, (_, index) => ({
      RQIDENT: String(31000 + index), RQCRETIME: '2026' + '1210' + '01000000',
      RQO1NAME: 'SPOOL' + String(31000 + index).padStart(10, '0')
    })).reverse();
    const runner = jest.fn(async (sql: string, rowLimit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.startsWith('SELECT rqident, rqcretime')) return rows.slice(0, rowLimit);
      if (sql.includes('FROM tsp01')) {
        const ids = sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number);
        return rows.filter(row => ids.includes(Number(row.RQIDENT)));
      }
      if (sql.includes('FROM tst01')) {
        const names = [...sql.matchAll(/'(SPOOL\d+)'/g)].map(match => match[1]);
        return names.map(DNAME => ({ DNAME, DSTOTYP: 'D', DCHARCOD: '4103', DROWS: '2', DSIZE: '100' }));
      }
      return [...sql.matchAll(/'(\d{10})'/g)].map(([, LISTIDENT]) => ({ LISTIDENT, JOBNAME: 'NIGHTJOB' }));
    });
    const result = await listSpoolRequests(runner, { owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit }, release);
    expect(result.requests.map(row => row.number)).toEqual(rows.map(row => Number(row.RQIDENT)));
    expect(new Set(result.requests.map(row => row.number)).size).toBe(limit);
    expect(result.requests.every(row => row.storage === 'D' && row.codepage === '4103' && row.lines === 2
      && row.bytes === 100 && row.job?.name === 'NIGHTJOB')).toBe(true);
    expect(result.count).toBe(limit);
  });

  it.each([751, 816, undefined])('merges every job-filtered key batch before global limiting and keeps subsecond ordering on BASIS %s', async release => {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      RQIDENT: String(index + 1), RQOWNER: 'USER007',
      RQCRETIME: '2026' + '1210' + '010000' + String(99 - index).padStart(2, '0')
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.includes('FROM tbtcp')) return rows.map(row => ({ LISTIDENT: row.RQIDENT, JOBNAME: 'J' }));
      if (!sql.includes('FROM tsp01')) return [];
      if (!sql.includes('rqident IN')) {
        expect(limit).toBe(501);
        return rows.slice(0, limit);
      }
      const ids = sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number);
      const selected = rows.filter(row => ids.includes(Number(row.RQIDENT)));
      if (!sql.startsWith('SELECT rqident, rqcretime')) return selected;
      expect(sql).toContain("rqowner = 'USER007'");
      expect(sql).toContain("rqcretime >= '20261209000000'");
      expect(sql).toContain("rqcretime <= '" + ('2026' + '1210' + '23595999') + "'");
      expect(sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
      return selected.sort((a, b) => b.RQCRETIME.localeCompare(a.RQCRETIME)).slice(0, limit);
    });
    const result = await listSpoolRequests(runner, { job: 'J', owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 3 }, release);
    const queries = runner.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith('SELECT rqident, rqcretime'));
    if (release === 816) {
      expect(queries).toHaveLength(1);
      expect(queries[0]).not.toContain('rqident IN');
      expect(result.requests.map(row => row.number)).toEqual([1, 2, 3]);
      expect(result.requests.every(row => row.job?.name === 'J')).toBe(true);
      return;
    }
    expect(queries.length).toBeGreaterThan(1);
    const queriedIds = queries.flatMap(sql => sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number));
    expect(queriedIds.sort((a, b) => a - b)).toEqual(rows.map(row => Number(row.RQIDENT)));
    expect(result.requests.map(row => row.number)).toEqual([1, 2, 3]);
    expect(result.requests.every(row => row.job?.name === 'J')).toBe(true);
  });

  it.each([undefined, 752, 758, 816])('bounds the complete filtered selection with a key projection on release %s', async release => {
    const runner = runnerRouter({ tsp01: [] });
    await listSpoolRequests(runner, { owner: 'USER007', from: '2026-12-09', to: '2026-12-10' }, release);
    expect(runner.calls[0].sql.length).toBeLessThanOrEqual(250);
    expect(runner.calls[0].sql).toMatch(/^SELECT rqident, rqcretime FROM tsp01/);
    expect(runner.calls[0].sql).toContain("rqowner = 'USER007'");
    expect(runner.calls[0].sql).toContain("rqcretime >= '20261209000000'");
    expect(runner.calls[0].sql).toContain("rqcretime <= '2026121023595999'");
    expect(runner.calls[0].sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
    expect(runner.calls).toHaveLength(1);
  });

  it('selects two exact spools from 2000 job IDs with one 288-row owner/date prefix on BASIS 816', async () => {
    const rows = Array.from({ length: 2000 }, (_, index) => ({
      RQIDENT: String(10000 + index), RQOWNER: 'USER007',
      RQCRETIME: '20261210' + String(100000 + index).padStart(6, '0') + '00',
      RQO1NAME: `SPOOL${String(10000 + index).padStart(10, '0')}`
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
      if (sql.includes('FROM tbtcp')) {
        expect(limit).toBe(5000);
        return rows.map(row => ({ LISTIDENT: row.RQIDENT.padStart(10, '0'), JOBNAME: 'NIGHTJOB' }));
      }
      if (sql.includes('FROM tst01')) {
        return [...sql.matchAll(/'(SPOOL\d+)'/g)].map(([, DNAME]) => ({ DNAME, DSTOTYP: 'D', DCHARCOD: '4103' }));
      }
      if (!sql.includes('rqident IN')) {
        expect(sql).toContain("rqowner = 'USER007'");
        expect(sql).toContain("rqcretime >= '20261209000000'");
        expect(sql).toContain("rqcretime <= '2026121023595999'");
        expect(sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
        expect(limit).toBe(501);
        return rows.slice(-288).reverse();
      }
      const ids = sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number);
      const selected = rows.filter(row => ids.includes(Number(row.RQIDENT)));
      if (!sql.startsWith('SELECT rqident, rqcretime FROM tsp01')) return selected;
      expect(sql).toContain("rqowner = 'USER007'");
      expect(sql).toContain("rqcretime >= '20261209000000'");
      expect(sql).toContain("rqcretime <= '2026121023595999'");
      expect(sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
      expect(limit).toBe(2);
      return selected.reverse().slice(0, limit);
    });
    const result = await createSpoolJobClient(runner, async () => 816).listSpoolRequests({
      job: 'NIGHTJOB', owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 2
    });
    const selections = runner.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith('SELECT rqident, rqcretime FROM tsp01'));
    expect(selections).toHaveLength(1);
    expect(runner.mock.calls.filter(([sql]) => sql.includes('FROM tsp01'))).toHaveLength(2);
    expect(result.count).toBe(2);
    expect(result.requests.map(row => row.number)).toEqual([11999, 11998]);
    expect(result.requests.every(row => row.owner === 'USER007' && row.storage === 'D'
      && row.codepage === '4103' && row.job?.name === 'NIGHTJOB')).toBe(true);
  });

  it.each([0, 1, 501])('falls back to exhaustive ID batches when a %s-row prefix has fewer than LIMIT job matches', async prefixSize => {
    const jobRows = Array.from({ length: 100 }, (_, index) => ({
      RQIDENT: String(index + 1), RQCRETIME: '20261210010000' + String(99 - index).padStart(2, '0')
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      if (sql.includes('FROM tbtcp')) return jobRows.map(row => ({ LISTIDENT: row.RQIDENT, JOBNAME: 'J' }));
      if (!sql.includes('FROM tsp01')) return [];
      if (!sql.includes('rqident IN')) {
        expect(limit).toBe(501);
        return Array.from({ length: prefixSize }, (_, index) => ({
          RQIDENT: String(index + 1000), RQCRETIME: '2026121002000000'
        }));
      }
      const ids = sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number);
      return jobRows.filter(row => ids.includes(Number(row.RQIDENT))).slice(0, limit);
    });
    const result = await listSpoolRequests(runner, {
      job: 'J', owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 2
    }, 816);
    const selections = runner.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith('SELECT rqident, rqcretime'));
    expect(selections.length).toBeGreaterThan(2);
    expect(selections[0]).not.toContain('rqident IN');
    expect(selections.slice(1).every(sql => sql.includes('rqident IN'))).toBe(true);
    const queriedIds = selections.slice(1).flatMap(sql => sql.match(/rqident IN \( ([^)]+) \)/)![1].split(', ').map(Number));
    expect(queriedIds.sort((a, b) => a - b)).toEqual(jobRows.map(row => Number(row.RQIDENT)));
    expect(result.requests.map(row => row.number)).toEqual([1, 2]);
  });

  it('accepts a server-capped ordered prefix only when it has enough job matches', async () => {
    const refs = Array.from({ length: 2000 }, (_, index) => ({ LISTIDENT: String(index + 1), JOBNAME: 'J' }));
    const selected = [
      { RQIDENT: '2', RQCRETIME: '2026121001000099' },
      { RQIDENT: '1', RQCRETIME: '2026121001000099' }
    ];
    const runner = jest.fn(async (sql: string, limit: number) => {
      expect(sql.length).toBeLessThanOrEqual(250);
      if (sql.includes('FROM tbtcp')) return refs;
      if (!sql.includes('FROM tsp01')) return [];
      if (sql.includes('rqident IN')) return [...selected].reverse();
      expect(limit).toBe(501);
      return [{ RQIDENT: '3000', RQCRETIME: '2026121002000000' }, ...selected];
    });
    const result = await listSpoolRequests(runner, {
      job: 'J', owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 2
    }, 816);
    expect(result.requests.map(row => row.number)).toEqual([2, 1]);
    expect(runner.mock.calls.filter(([sql]) => sql.includes('FROM tsp01'))).toHaveLength(2);
  });

  it.each([400, 403])('propagates prefix query HTTP %s with stage diagnostics', async status => {
    const runner = jest.fn(async (sql: string) => {
      if (sql.includes('FROM tbtcp')) return Array.from({ length: 2000 }, (_, index) => ({ LISTIDENT: String(index + 1), JOBNAME: 'J' }));
      throw Object.assign(new Error(status === 403 ? 'No authorization' : 'Bad Request'), { status });
    });
    await expect(listSpoolRequests(runner, {
      job: 'J', owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 2
    }, 816)).rejects.toMatchObject({ diagnostic: { stage: 'spool-main', httpStatus: status } });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it.each([751, 816, undefined])('preserves full timestamps and numeric ties with the full projection on BASIS %s', async release => {
    const runner = runnerRouter({
      tsp01: [
        { RQIDENT: '99', RQCRETIME: '2026121001000001' },
        { RQIDENT: '2', RQCRETIME: '2026121001000099' },
        { RQIDENT: '3', RQCRETIME: '2026121001000099' }
      ], tbtcp: []
    });
    const result = await listSpoolRequests(runner, { limit: 3 }, release);
    expect(runner.calls[0].sql).toMatch(/^SELECT rqident, rqclient/);
    expect(runner.calls[0].sql).toMatch(/ORDER BY rqcretime DESCENDING, rqident DESCENDING$/);
    expect(result.requests.map(row => row.number)).toEqual([3, 2, 99]);
    expect(result.requests.map(row => row.created)).toEqual(Array(3).fill('2026-12-10T01:00:00'));
  });

  it.each(['missing', 'changed'].flatMap(state => [751, 816, undefined].map(release => ({ state, release }))))(
    'rejects $state detail rows after key selection on BASIS $release', async ({ state, release }) => {
    const stamp = '2026' + '1210' + '01000000';
    const runner = jest.fn().mockResolvedValueOnce([{ RQIDENT: '1', RQCRETIME: stamp }])
      .mockResolvedValueOnce(state === 'missing' ? [] : [{ RQIDENT: '1', RQCRETIME: stamp + '01' }]);
    await expect(listSpoolRequests(runner, { owner: 'USER007', from: '2026-12-09', to: '2026-12-10' }, release))
      .rejects.toMatchObject({ diagnostic: { stage: 'spool-main-details', category: 'ROWS_CHANGED' } });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it.each([
    Object.assign(new Error('Bad Request'), { status: 400 }),
    Object.assign(new Error('No authorization'), { status: 403 }),
    Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
  ])('preserves main query failures without an unordered retry %#', async failure => {
    const runner = jest.fn().mockRejectedValue(failure);
    await expect(listSpoolRequests(runner, { owner: 'USER007', from: '2026-12-09', to: '2026-12-10' }, 751))
      .rejects.toMatchObject({ diagnostic: { stage: 'spool-main', category: 'QUERY_FAILED' } });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it.each([751, 816, undefined])('propagates a later detail batch failure without returning a partial listing on BASIS %s', async release => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ RQIDENT: String(100000 + index), RQCRETIME: '2026' + '1210' + '01000000' }));
    const runner = jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(0, 10))
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    await expect(listSpoolRequests(runner, { owner: 'USER007', from: '2026-12-09', to: '2026-12-10', limit: 20 }, release))
      .rejects.toMatchObject({ diagnostic: { stage: 'spool-main-details', httpStatus: 403 } });
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it.each([751, 816, undefined])('rejects ordering failure instead of accepting an unbounded unordered prefix on BASIS %s', async release => {
    const runner = runnerRouter({ tsp01: [] });
    (runner as any).mockImplementationOnce(async () => {
      throw new Error('"DESCENDING" is not allowed here. "." is expected.');
    });
    await expect(listSpoolRequests(runner, { owner: 'HANDQSJ', from: '2026-12-09', to: '2026-12-10', limit: 20 }, release))
      .rejects.toMatchObject({ diagnostic: { stage: 'spool-main', category: 'ORDERING_UNSUPPORTED' } });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it.each([751, 816, undefined])('rejects an oversized job-filtered query without dropping its filters or IDs on BASIS %s', async release => {
    const runner = runnerRouter({ tbtcp: [{ JOBNAME: 'J', LISTIDENT: '1' }] });
    await expect(listSpoolRequests(runner, { job: 'J', title: 'X'.repeat(200) }, release)).rejects.toThrow(/250-character/);
    expect(runner.calls).toHaveLength(1);
  });

  it.each([751, 816, undefined])('reports saturated enrichment budgets on BASIS %s', async release => {
    const runner = runnerRouter({
      tsp01: [{ RQIDENT: '1' }],
      tbtcp: [{ LISTIDENT: '0000000001', JOBNAME: 'A' }, { LISTIDENT: '0000000001', JOBNAME: 'B' }]
    });
    const result = await listSpoolRequests(runner, {}, release);
    expect(result.requests[0].job?.name).toBe('B');
    expect(result.notes.join(' ')).toContain('spool-job-references reached its per-batch row budget');
  });

  it.each([751, 816, undefined])('fails explicitly when job preselection saturates its row budget on BASIS %s', async release => {
    const runner = runnerRouter({
      tbtcp: Array.from({ length: 5000 }, () => ({ LISTIDENT: '1', JOBNAME: 'J' })),
      tsp01: []
    });
    await expect(listSpoolRequests(runner, { job: 'J' }, release)).rejects.toMatchObject({
      diagnostic: { stage: 'spool-job-references', category: 'INCOMPLETE_SELECTION' }
    });
    expect(runner.calls).toHaveLength(1);
  });

  it.each([751, 816, undefined])('retains stage diagnostics on a later enrichment batch failure on BASIS %s', async release => {
    const runner = jest.fn(async (sql: string) => {
      if (sql.includes('FROM tsp01')) return [{ RQIDENT: '1', RQO1NAME: 'A'.repeat(100) }, { RQIDENT: '2', RQO1NAME: 'B'.repeat(100) }];
      if (sql.includes("'" + 'B'.repeat(100) + "'")) return [{ DNAME: 'B'.repeat(100) }];
      throw Object.assign(new Error('No authorization'), { status: 403 });
    });
    await expect(listSpoolRequests(runner, {}, release)).rejects.toMatchObject({ diagnostic: { stage: 'temse-headers', httpStatus: 403 } });
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('rejects control characters before any query', async () => {
    const runner = runnerRouter({});
    await expect(listSpoolRequests(runner, { title: 'a\nDROP TABLE' })).rejects.toThrow(/control characters/);
    expect(runner.calls).toHaveLength(0);
  });
});

/* ==========================================================================
 * 2) 作业清单（listJobs）
 * ========================================================================== */

// TBTCO 行样例：07:00:05 启动、07:01:00 结束（时长 55 秒）
const TBCO_ROW = {
  JOBNAME: 'NIGHTJOB', JOBCOUNT: '20260917', STATUS: 'F',
  SDLDATE: '20260917', SDLTIME: '070000', RELDATE: '20260917', RELTIME: '070001',
  STRTDATE: '20260917', STRTTIME: '070005', ENDDATE: '20260917', ENDTIME: '070100',
  SDLUNAME: 'DEVUSER', REAXSERVER: '', EXECSERVER: 'server01',
  PERIODIC: 'X', JOBCLASS: 'C', JOBLOG: 'LOGTMP'
};

describe('listJobs (VSP jobs.go Jobs port)', () => {
  it('queries TBTCO with status text, timestamps, duration, and step enrichment', async () => {
    const runner = runnerRouter({
      tbtco: [TBCO_ROW],
      tbtcp: [{
        JOBNAME: 'NIGHTJOB', JOBCOUNT: '20260917', STEPCOUNT: '1',
        PROGNAME: 'ZPROG', VARIANT: 'V1', AUTHCKNAM: 'DEVUSER',
        LANGUAGE: 'E', STATUS: 'F', LISTIDENT: '42', XPGPROG: '', EXTCMD: ''
      }]
    });
    const result = await listJobs(runner, { name: 'NIGHT*' });
    // LIKE 通配转换（VSP jobs.go L76-78）
    expect(sqlAt(runner, 0)).toContain("jobname LIKE 'NIGHT%'");
    // 主查询逐字对齐 VSP jobs.go L114-118
    expect(sqlAt(runner, 0)).toContain('SELECT jobname, jobcount, status, sdldate, sdltime, reldate, reltime, strtdate, strttime, enddate, endtime, sdluname, reaxserver, execserver, periodic, jobclass, joblog FROM tbtco');
    expect(sqlAt(runner, 0)).toContain('ORDER BY strtdate DESCENDING, strttime DESCENDING, sdldate DESCENDING, sdltime DESCENDING');
    expect(result.count).toBe(1);
    const job = result.jobs[0];
    expect(job.name).toBe('NIGHTJOB');
    expect(job.status).toBe('F');
    expect(job.statusText).toBe('finished');
    expect(job.server).toBe('server01');
    expect(job.periodic).toBe(true);
    expect(job.started).toBe('2026-09-17T07:00:05');
    expect(job.ended).toBe('2026-09-17T07:01:00');
    expect(job.durationSeconds).toBe(55);
    // 步骤增补
    expect(job.steps).toEqual([{
      step: 1, program: 'ZPROG', variant: 'V1', user: 'DEVUSER',
      lang: 'E', status: 'F', spool: 42
    }]);
    expect(result.notes[0]).toContain('RFC/XBP');
  });

  it('resolves the program filter via a TBTCP pre-query', async () => {
    const runner = runnerRouter({
      tbtcp: [{ JOBNAME: 'NIGHTJOB', JOBCOUNT: '20260917' }],
      tbtco: []
    });
    const result = await listJobs(runner, { program: 'zprog' });
    expect(sqlAt(runner, 0)).toContain("SELECT jobname, jobcount FROM tbtcp\nWHERE progname = 'ZPROG'\nORDER BY sdldate DESCENDING, sdltime DESCENDING");
    expect(sqlAt(runner, 1)).toContain("( jobname = 'NIGHTJOB' AND jobcount = '20260917' )");
    expect(result.jobs).toEqual([]);
  });

  it('falls back to WHERE-only with client-side sort when the endpoint rejects ORDER BY', async () => {
    // 专用 DEV 实测：tbtco 的 WHERE + ORDER BY 组合被 datapreview 拒绝
    const calls: string[] = [];
    const runner: SpoolJobQueryRunner = Object.assign(jest.fn(async (sql: string, limit: number) => {
      calls.push(sql);
      if (sql.includes('ORDER BY')) throw new Error('"DES" is not allowed here. "." is expected.');
      if (!sql.toLowerCase().includes('from tbt')) throw new Error(`unexpected: ${sql}`);
      // 乱序返回两行，验证客户端排序
      return [
        { JOBNAME: 'JOB_B', JOBCOUNT: '2', STATUS: 'F', SDLDATE: '20260917', SDLTIME: '080000', STRTDATE: '20260917', STRTTIME: '080005', ENDDATE: '20260917', ENDTIME: '080100', SDLUNAME: 'U', PERIODIC: '', EXECSERVER: 's1' },
        { JOBNAME: 'JOB_A', JOBCOUNT: '1', STATUS: 'F', SDLDATE: '20260917', SDLTIME: '090000', STRTDATE: '20260917', STRTTIME: '090005', ENDDATE: '20260917', ENDTIME: '090100', SDLUNAME: 'U', PERIODIC: '', EXECSERVER: 's1' }
      ];
    }), { calls });
    const result = await listJobs(runner, { from: '2026-09-10', to: '2026-09-17', limit: 50 });
    // 四键排序失败后先尝试双键排序，再回退为无排序。
    expect(calls[0]).toContain('ORDER BY strtdate DESCENDING');
    expect(calls[1]).toContain('ORDER BY strtdate DESCENDING, strttime DESCENDING');
    expect(calls[2]).not.toContain('ORDER BY');
    // 客户端按实际开始时间倒序
    expect(result.jobs.map(j => j.name)).toEqual(['JOB_A', 'JOB_B']);
  });

  it('whitelists status codes and normalizes exact job names', async () => {
    const runner = runnerRouter({ tbtco: [] });
    await listJobs(runner, { name: 'NIGHTJOB', status: 'f, r, X, Z' });
    const sql = sqlAt(runner, 0);
    expect(sql).toContain("jobname = 'NIGHTJOB'");
    // X 不在状态映射里，被剔除；F/Z 保留
    expect(sql).toContain("status IN ( 'F', 'R', 'Z' )");
  });

  it('keeps long job queries within ADT line limits and combines decoded SAP dates with local job times', async () => {
    const date = new Date('2026-09-17T00:00:00.000Z');
    const runner = jest.fn(async (sql: string) => {
      if (sql.split('\n').some(line => line.length > 255)) throw new Error('Unknown column name "JOB".');
      if (sql.includes('FROM tbtco')) return [
        { ...TBCO_ROW, JOBNAME: 'JOB_A', SDLDATE: date, RELDATE: new Date(NaN), STRTDATE: date, ENDDATE: date },
        { ...TBCO_ROW, JOBNAME: 'JOB_B', SDLDATE: date, STRTDATE: date, STRTTIME: '080000', ENDDATE: '00000000' }
      ];
      return [{ JOBNAME: 'JOB_A', JOBCOUNT: TBCO_ROW.JOBCOUNT, STEPCOUNT: 1 }];
    });
    const result = await listJobs(runner, { from: '2026-09-17', to: '2026-09-17', status: 'F', limit: 2 });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(result.jobs.map(job => job.name)).toEqual(['JOB_B', 'JOB_A']);
    expect(result.jobs[0].ended).toBeUndefined();
    expect(result.jobs[1]).toMatchObject({ scheduled: '2026-09-17T07:00:00',
      started: '2026-09-17T07:00:05', ended: '2026-09-17T07:01:00', durationSeconds: 55,
      steps: [expect.objectContaining({ step: 1 })] });
    expect(result.jobs[1].released).toBeUndefined();
  });

  it('rejects control characters and malformed dates before any query', async () => {
    const runner = runnerRouter({});
    // 名字类输入先过仓库名白名单（换行不在白名单内）
    await expect(listJobs(runner, { name: 'A\nB' })).rejects.toThrow(/not a repository name/);
    await expect(listJobs(runner, { from: 'not-a-date' })).rejects.toThrow(/must be a date/);
    expect(runner.calls).toHaveLength(0);
  });
});

describe('SAP_BASIS 7.51 SQL compatibility', () => {
  const headers = Array.from({ length: 9 }, (_, index) => ({
    ...TBCO_ROW, JOBNAME: `JOB_${index}`, JOBCOUNT: String(index).padStart(8, '0')
  }));

  it('preserves four-key primary ordering and batches step enrichment 4/4/1 with proportional row budgets', async () => {
    const calls: Array<{ sql: string; limit: number }> = [];
    const runner: SpoolJobQueryRunner = async (sql, limit) => {
      calls.push({ sql, limit });
      if (sql.includes('FROM tbtco')) return headers;
      const keys = [...sql.matchAll(/jobname = '([^']+)' AND jobcount = '([^']+)'/g)];
      return keys.flatMap(([, name, count]) => [2, 1].map(step => ({
        JOBNAME: name, JOBCOUNT: count, STEPCOUNT: String(step), PROGNAME: 'ZPROG'
      })));
    };
    const result = await listJobs(runner, {});
    expect(calls[0].sql).toContain('ORDER BY strtdate DESCENDING, strttime DESCENDING, sdldate DESCENDING, sdltime DESCENDING');
    expect(calls.slice(1).map(call => call.limit)).toEqual([80, 80, 20]);
    for (const call of calls.slice(1)) {
      expect((call.sql.match(/jobname = /g) ?? []).length).toBeLessThanOrEqual(4);
      expect(call.sql.split('\n').every(line => line.length <= 255)).toBe(true);
      expect(call.sql).not.toContain('WHERE ( (');
    }
    expect(result.jobs).toHaveLength(9);
    expect(result.jobs.every(job => job.steps?.map(step => step.step).join(',') === '1,2')).toBe(true);
  });

  it('uses two-key compatibility ordering only after recognizable syntax rejection and discloses LIMIT ties', async () => {
    const calls: string[] = [];
    const runner: SpoolJobQueryRunner = async sql => {
      calls.push(sql);
      if (sql.includes('FROM tbtcp')) return [];
      if (sql.includes('strttime DESCENDING, sdldate')) throw new Error('"DES" is not allowed here. "." is expected.');
      return [
        { ...headers[0], SDLTIME: '060000' },
        { ...headers[1], SDLTIME: '090000' }
      ];
    };
    const result = await listJobs(runner, { limit: 2 });
    expect(calls[1]).toMatch(/ORDER BY strtdate DESCENDING, strttime DESCENDING$/);
    expect(result.jobs.map(job => job.name)).toEqual(['JOB_1', 'JOB_0']);
    expect(result.notes.join(' ')).toMatch(/At LIMIT.*equally started.*degraded/);
  });

  it.each([
    new Error('HTTP 500'), new Error('network failure'),
    new Error('not authorized: ORDER BY syntax'),
    Object.assign(new Error('ORDER BY syntax'), { status: 403 }),
    Object.assign(new Error('ORDER BY syntax'), { code: 'ETIMEDOUT' }),
    new Error('no access')
  ])('does not retry unrelated failure %#', async failure => {
    const runner = jest.fn().mockRejectedValue(failure);
    await expect(listJobs(runner, {})).rejects.toMatchObject({ diagnostic: {
      stage: 'jobs-main', category: 'QUERY_FAILED'
    } });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('tries the single-line form once when a legacy parser rejects multiline SQL', async () => {
    const runner = jest.fn().mockRejectedValueOnce(new Error('"OR" is not allowed here. "." is expected.'))
      .mockResolvedValueOnce([]);
    await expect(listJobs(runner, {})).resolves.toMatchObject({ jobs: [] });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[0][0]).toContain('\n');
    expect(runner.mock.calls[1][0]).toBe(runner.mock.calls[0][0].replace(/\n/g, ' '));
  });

  it('propagates SQL syntax errors that are also present in the single-line form', async () => {
    const runner = jest.fn().mockRejectedValue(new Error('SQL syntax error in WHERE'));
    await expect(listJobs(runner, {})).rejects.toMatchObject({ diagnostic: { category: 'SQL_SYNTAX' } });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('preserves capped scheduled program preselection, deduplicates keys, merges all main batches before the global limit', async () => {
    const calls: Array<{ sql: string; limit: number }> = [];
    const runner: SpoolJobQueryRunner = async (sql, limit) => {
      calls.push({ sql, limit });
      if (sql.startsWith('SELECT jobname, jobcount FROM tbtcp')) return [...headers.slice(0, 7), headers[0]];
      if (sql.includes('FROM tbtcp')) return [];
      const keys = [...sql.matchAll(/jobname = '([^']+)' AND jobcount = '([^']+)'/g)];
      return keys.map(([, name, count]) => ({ ...headers[0], JOBNAME: name, JOBCOUNT: count,
        STRTTIME: `0${Number(count) + 1}0000` })).reverse().slice(0, limit);
    };
    const result = await listJobs(runner, { program: 'zprog', status: 'F', limit: 2 });
    expect(calls[0]).toEqual({ sql: "SELECT jobname, jobcount FROM tbtcp\nWHERE progname = 'ZPROG'\nORDER BY sdldate DESCENDING, sdltime DESCENDING", limit: 8 });
    expect(calls.filter(call => call.sql.includes('FROM tbtco'))).toHaveLength(2);
    for (const call of calls.filter(call => call.sql.includes('FROM tbtco'))) {
      expect((call.sql.match(/jobname = /g) ?? []).length).toBeLessThanOrEqual(4);
      expect((call.sql.match(/status IN/g) ?? []).length).toBe((call.sql.match(/jobname = /g) ?? []).length);
      expect(call.limit).toBe(2);
    }
    expect(result.jobs.map(job => job.name)).toEqual(['JOB_6', 'JOB_5']);
    expect(result.notes.join(' ')).toContain('Program preselection reached limit * 4');
    expect(calls.every(call => call.sql.split('\n').every(line => line.length <= 255))).toBe(true);
  });

  it('reports potentially truncated steps without issuing additional pages', async () => {
    const runner = jest.fn(async (sql: string) => sql.includes('FROM tbtco') ? [headers[0]] :
      Array.from({ length: 20 }, (_, index) => ({ ...headers[0], STEPCOUNT: String(index + 1) })));
    const result = await listJobs(runner, {});
    expect(runner).toHaveBeenCalledTimes(2);
    expect(result.jobs[0].steps).toHaveLength(20);
    expect(result.notes.join(' ')).toContain('steps may be truncated');
  });

  it('sends single-line SQL through spool job filtering, references and TemSe enrichment', async () => {
    const runner = runnerRouter({
      tsp01: [{ RQIDENT: '42', RQO1NAME: 'TEMSE01' }, { RQIDENT: '43', RQO1NAME: 'TEMSE02' }],
      tst01: [], tbtcp: [{ JOBNAME: 'NIGHTJOB', LISTIDENT: '42' }, { JOBNAME: 'NIGHTJOB', LISTIDENT: '43' }]
    });
    await listSpoolRequests(runner, { job: 'NIGHTJOB' });
    expect(runner.calls.every(call => !/[\r\n]/.test(call.sql))).toBe(true);
    expect(runner.calls.find(call => call.sql.includes('FROM tst01'))?.sql).toContain("IN ( 'TEMSE02', 'TEMSE01' )");
    const unfiltered = runnerRouter({ tsp01: [{ RQIDENT: '42' }, { RQIDENT: '43' }], tbtcp: [] });
    await listSpoolRequests(unfiltered, {});
    expect(unfiltered.calls[1].sql).toContain("IN ( '0000000043', '0000000042' )");
    expect(unfiltered.calls[1].sql).not.toMatch(/[\r\n]/);
  });

  it('keeps modern default behavior unchanged and enables 751 compatibility only for basisRelease 751', async () => {
    const runner = runnerRouter({ tbtco: [TBCO_ROW], tbtcp: [] });
    await listJobs(runner, { user: 'DEVUSER' });
    expect(sqlAt(runner, 0)).toContain('\nWHERE');

    const legacyRunner = runnerRouter({ tbtco: [TBCO_ROW], tbtcp: [] });
    await listJobs(legacyRunner, {}, 751);
    expect(sqlAt(legacyRunner, 0)).not.toMatch(/[\r\n]/);
    expect(sqlAt(legacyRunner, 0)).toContain('ORDER BY strtdate DESCENDING, strttime DESCENDING');
    expect(sqlAt(legacyRunner, 0).length).toBeLessThanOrEqual(250);
  });

  it('reads and enriches all 50 default jobs across the legacy SQL length boundary', async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      ...TBCO_ROW, JOBNAME: `JOB_${index}_${'X'.repeat(index % 24)}`, JOBCOUNT: String(index).padStart(8, '0')
    }));
    const runner = jest.fn(async (sql: string, limit: number) => {
      if (sql.length > 255 || /[\r\n]/.test(sql)) throw Object.assign(new Error('Datapreview rejected SQL'), { status: 400 });
      if (sql.includes('FROM tbtco')) return rows.slice(0, limit);
      return [...sql.matchAll(/jobname = '([^']+)' AND jobcount = '([^']+)'/g)].map(([, name, count]) => ({
        JOBNAME: name, JOBCOUNT: count, STEPCOUNT: '0001', PROGNAME: 'ZPROG'
      }));
    });
    const result = await listJobs(runner, {}, 751);
    expect(result.count).toBe(50);
    expect(new Set(result.jobs.map(job => job.count))).toEqual(new Set(rows.map(row => row.JOBCOUNT)));
    expect(result.jobs.every(job => job.steps?.[0]?.program === 'ZPROG' && job.statusText === 'finished'
      && typeof job.durationSeconds === 'number')).toBe(true);
    expect(runner.mock.calls.every(([sql]) => sql.length <= 250 && !/[\r\n]/.test(sql))).toBe(true);
  });

  it('retries a legacy ordered HTTP 400 once without ordering and reports limited selection', async () => {
    const runner = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Statement rejected'), { status: 400 }))
      .mockResolvedValueOnce([TBCO_ROW])
      .mockResolvedValueOnce([]);
    const result = await listJobs(runner, { limit: 1 }, 751);
    expect(runner.mock.calls[1][0]).toBe(runner.mock.calls[0][0].split(' ORDER BY ')[0]);
    expect(result.notes.join(' ')).toContain('latest matching selection is not guaranteed');
  });

  it.each([
    Object.assign(new Error('No authorization for table'), { status: 400 }),
    Object.assign(new Error('Bad Request'), { status: 400, localizedMessage: '没有权限' }),
    Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' })
  ])('preserves the first legacy failure when retrying would not fix the query %#', async failure => {
    const runner = jest.fn().mockRejectedValue(failure);
    await expect(listJobs(runner, {}, 751)).rejects.toMatchObject({ diagnostic: { stage: 'jobs-main', category: 'QUERY_FAILED' } });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('uses exact key/detail queries when filtered full projection exceeds the 751 wire limit', async () => {
    const runner = jest.fn(async (sql: string) => {
      if (sql.length > 250 || /[\r\n]/.test(sql)) throw Object.assign(new Error('SQL rejected'), { status: 400 });
    if (sql.includes('FROM tbtco') && sql.includes('jobclass')) {
        return [{ ...TBCO_ROW, JOBNAME: 'JOB_A', JOBCOUNT: '00000001' }];
      }
      if (sql.includes('FROM tbtco')) {
        return [{ JOBNAME: 'JOB_A', JOBCOUNT: '00000001', STRTDATE: '20260917', STRTTIME: '070005', SDLDATE: '20260917', SDLTIME: '070000' }];
      }
      return [];
    }) as unknown as SpoolJobQueryRunner & jest.Mock;
    const result = await listJobs(runner, { user: 'DEVUSER', status: 'F', from: '2026-09-17', to: '2026-09-17' }, 751);
    const calls = runner.mock.calls.map(call => call[0] as string);
    expect(calls[0]).toContain('SELECT jobname, jobcount, strtdate, strttime, sdldate, sdltime FROM tbtco');
    expect(calls[0]).toContain("sdluname = 'DEVUSER' AND status IN ( 'F' ) AND sdldate >= '20260917' AND sdldate <= '20260917'");
    expect(calls[1]).toContain("WHERE ( jobname = 'JOB_A' AND jobcount = '00000001' )");
    expect(calls[1]).not.toContain('ORDER BY');
    expect(calls.every(sql => sql.length <= 250 && !/[\r\n]/.test(sql))).toBe(true);
    expect(result.jobs[0]).toMatchObject({ name: 'JOB_A', count: '00000001', statusText: 'finished' });
  });

  it('dynamically batches program-filtered main queries and step enrichment by transmitted SQL length', async () => {
    const longNames = Array.from({ length: 9 }, (_, index) => `LONG_JOB_${index}_${'X'.repeat(49)}`);
    const programKeys = longNames.map((name, index) => ({ JOBNAME: name, JOBCOUNT: String(index).padStart(8, '0') }));
    const runner = jest.fn(async (sql: string) => {
      if (sql.length > 250 || /[\r\n]/.test(sql)) throw Object.assign(new Error('SQL rejected'), { status: 400 });
      if (sql.startsWith('SELECT jobname, jobcount FROM tbtcp')) return programKeys;
      const keys = [...sql.matchAll(/jobname = '([^']+)' AND jobcount = '([^']+)'/g)];
      if (sql.includes('FROM tbtco')) return keys.map(([, name, count]) => ({ ...TBCO_ROW, JOBNAME: name, JOBCOUNT: count }));
      return keys.flatMap(([, name, count]) => [1, 2].map(step => ({ JOBNAME: name, JOBCOUNT: count, STEPCOUNT: String(step), PROGNAME: 'ZPROG' })));
    }) as unknown as SpoolJobQueryRunner & jest.Mock;
    const result = await listJobs(runner, { program: 'ZPROG', user: 'DEVUSER', status: 'F' }, 751);
    const calls = runner.mock.calls.map(call => call[0] as string);
    expect(calls[0]).toContain('SELECT jobname, jobcount FROM tbtcp');
    const mainCalls = calls.filter(sql => sql.includes('FROM tbtco'));
    expect(mainCalls.length).toBeGreaterThan(1);
    expect(mainCalls.filter(sql => sql.includes("sdluname = 'DEVUSER'"))).toHaveLength(9);
    for (const sql of calls) {
      expect(sql.length).toBeLessThanOrEqual(250);
      expect(sql).not.toMatch(/[\r\n]/);
    }
    expect(result.jobs).toHaveLength(9);
    expect(result.jobs.every(job => job.steps?.length === 2)).toBe(true);
  });

  it('fails safe when a single filtered key query cannot fit the 751 wire limit', async () => {
    const names = Array.from({ length: 9 }, (_, index) => `LONG_JOB_${index}_${'X'.repeat(25)}`);
    const runner = jest.fn(async (sql: string) => {
      if (sql.length > 250 || /[\r\n]/.test(sql)) throw Object.assign(new Error('SQL rejected'), { status: 400 });
      if (sql.startsWith('SELECT jobname, jobcount FROM tbtcp')) {
        return names.map((name, index) => ({ JOBNAME: name, JOBCOUNT: String(index).padStart(8, '0') }));
      }
      return [];
    }) as unknown as SpoolJobQueryRunner & jest.Mock;
    await expect(listJobs(runner, { program: 'ZPROG', user: 'DEVUSER', status: 'F', from: '2026-09-17', to: '2026-09-17' }, 751))
      .rejects.toThrow(/exceeds the 250-character/);
  });
});

/* ==========================================================================
 * 3) 绑定与防线
 * ========================================================================== */

describe('binding and guards', () => {
  it('binds runQuery with decode=true and per-call limits', async () => {
    const runQuery = jest.fn(async () => ({ values: [] }));
    const runner = bindSpoolJobQueryRunner({ runQuery });
    await runner('SELECT 1 FROM tbtco', 7);
    expect(runQuery).toHaveBeenCalledWith('SELECT 1 FROM tbtco', 7, true);
  });

  it('createSpoolJobClient exposes both capabilities', async () => {
    const runner = runnerRouter({ tsp01: [], tst01: [], tbtcp: [], tbtco: [TBCO_ROW] });
    const client = createSpoolJobClient(runner);
    const jobs = await client.listJobs({ user: 'DEVUSER' });
    expect(jobs.count).toBe(1);
    const spools = await client.listSpoolRequests({ limit: 5 });
    expect(spools.requests).toEqual([]);
  });

  it('createSpoolJobClient resolves basis release lazily for job and spool listings', async () => {
    const resolveBasisRelease = jest.fn(async () => 751);
    const runner = runnerRouter({ tbtco: [TBCO_ROW], tbtcp: [], tsp01: [] });
    const client = createSpoolJobClient(runner, resolveBasisRelease);
    await client.listJobs({});
    expect(resolveBasisRelease).toHaveBeenCalledTimes(1);
    expect(sqlAt(runner, 0)).not.toMatch(/[\r\n]/);
    await client.listSpoolRequests({ owner: 'DEVUSER', limit: 1 });
    expect(resolveBasisRelease).toHaveBeenCalledTimes(2);
  });

  it('keeps the repository-name guard in place for name inputs', () => {
    expect(() => normalizeRepositoryName("A';--", 'x')).toThrow();
    expect(normalizeRepositoryName('NIGHTJOB', 'x')).toBe('NIGHTJOB');
  });
});


describe('readSpoolContent (spool_read; closes the PARTIAL content gap)', () => {
  const TSP01_ONE = {
    RQIDENT: '77', RQCLIENT: '300', RQOWNER: 'DEVUSER', RQCRETIME: '20260917030000000000',
    RQTITLE: 'Job list output', RQ0NAME: 'LOCL', RQ1NAME: '', RQ2NAME: 'ZPROG_STEP',
    RQDOCTYPE: 'LIST', RQDEST: 'LOCL', RQCOPIES: '1', RQPJREQ: '', RQO1NAME: 'TEMSE77'
  };
  const TST01_ONE = { DNAME: 'TEMSE77', DSTOTYP: 'D', DROWS: '1', DSIZE: '10', DCHARCOD: '4110' };
  // "HELLO" 的 UTF-16LE 字节 hex（码页 4110/4103 = UTF-16，真机即此编码）
  const TST03_ONE = { DPART: '1', DROWNO: '1', DDATALEN: '10', DCONTENT: '480045004C004C004F00' };

  it('decodes text-like LIST content with the aligned query chain', async () => {
    const runner = runnerRouter({ tsp01: [TSP01_ONE], tst01: [TST01_ONE], tst03: [TST03_ONE] });
    const result = await readSpoolContent(runner, 77);

    // 查询链：tsp01 单条 → tst01 头 → tst03 内容（dpart/drowno 排序，对齐 VSP 第 258 行）
    expect(runner.calls.map(c => /FROM (tsp01|tst01|tst03)/.exec(c.sql)![1])).toEqual(['tsp01', 'tst01', 'tst03']);
    expect(runner.calls.find(c => /FROM tst03/.test(c.sql))!.sql).toContain('ORDER BY dpart, drowno');
    // 请求条目复用清单口径（含 tst01 头富化字段）
    expect(result.request).toMatchObject({ number: 77, owner: 'DEVUSER', docType: 'LIST', temse: 'TEMSE77' });
    expect(result.contentType).toBe('LIST');
    expect(result.text).toBe('HELLO');
    expect(result.rawNote).toBeUndefined();
  });

  it('returns a raw note for binary/OTF documents instead of decoded content', async () => {
    const runner = runnerRouter({
      tsp01: [{ ...TSP01_ONE, RQDOCTYPE: 'OTF' }], tst01: [TST01_ONE], tst03: [TST03_ONE]
    });
    const result = await readSpoolContent(runner, 77);
    expect(result.text).toBeUndefined();
    expect(result.rawNote).toMatch(/binary\/OTF/);
    expect(result.rawNote).toContain('5');
  });

  it('falls back to latin-1 decoding for non-UTF16 code pages', async () => {
    const latin = runnerRouter({
      tsp01: [TSP01_ONE],
      tst01: [{ ...TST01_ONE, DCHARCOD: '1103' }],
      tst03: [{ DPART: '1', DROWNO: '1', DDATALEN: '5', DCONTENT: '48454C4C4F' }]
    });
    const result = await readSpoolContent(latin, 77);
    expect(result.text).toBe('HELLO');
  });

  it('rejects unknown spool numbers and invalid inputs', async () => {
    const runner = runnerRouter({ tsp01: [] });
    await expect(readSpoolContent(runner, 404)).rejects.toThrow(/does not exist/);
    await expect(readSpoolContent(runner, 0)).rejects.toThrow(/positive/);
    await expect(readSpoolContent(runner, 1.5)).rejects.toThrow(/positive/);
  });

  it('exposes readSpoolContent on the bound client', async () => {
    const runner = runnerRouter({ tsp01: [TSP01_ONE], tst01: [TST01_ONE], tst03: [TST03_ONE] });
    const client = createSpoolJobClient(runner);
    const result = await client.readSpoolContent(77);
    expect(result.request.number).toBe(77);
    expect(result.text).toBe('HELLO');
  });
});
