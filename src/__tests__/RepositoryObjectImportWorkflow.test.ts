import { createHash } from 'node:crypto';
import { writeFileSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RepositoryObjectImportWorkflow,
  type RepositoryImportAdtClient
} from '../safe/RepositoryObjectImportWorkflow';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import type { AuditSink } from '../safe/AbapChangeWorkflow';
import { writeZipStoredEntries } from '../abapgit/zip-reader';
import * as serialization from '../abapgit/serialization';
import * as deploymentPlan from '../abapgit/deployment-plan';
import { sourceCache } from '../lib/sourceCache';
import { transportEvidenceFixture } from './fixtures/transportEvidence';

/**
 * 受控对象导入工作流单测（离线内存模型，绝不连接 SAP）——v2 双包模式。
 * 断言九类内容：
 *   1. preview 输入校验：ZIP 二选一、$ 本地包（缺省模式）/transportable 包
 *      （带传输号）互斥规则、包存在性、命名空间白名单、类型包含白名单；
 *   2. 包模式语义：local-package 仅 PROG 可导（INTF/CLAS 进 skips 带原因）；
 *      transportable 模式 CLAS/PROG 可导、INTF 仍跳过（接口池生成损坏）；
 *   3. transportable 传输校验：传输存在/未释放（assertTransportAvailable）；
 *   4. apply 本地模式：PROG 建壳→锁→写（无传输）→激活(preaudit)→readback；
 *   5. apply transportable：CLAS 建壳带 corrNr、PUT 带传输号、激活带 preaudit；
 *   6. 漂移：preview 后源码被改 → STATE_DRIFT（写未发出）；
 *   7. UNKNOWN：写请求发出后失败 → OUTCOME_UNKNOWN 终结；
 *   8. 确定性失败：激活错误 → ACTIVATION_FAILED（锁仍释放）；
 *   9. 状态机：单次消费 / 过期 / 未知 plan / 跨工作流拒绝 + 审计事件。
 */

function policy(): SafetyPolicy {
  return new SafetyPolicy({
    sapUrl: 'https://dev.example.com:44300',
    sapClient: '100',
    sapUser: 'DEVEL',
    systemRole: 'DEV',
    allowedHosts: 'dev.example.com',
    allowedClients: '100',
    allowedNamespaces: 'Z,Y',
    auditPath: 'C:\\audit',
    toolProfile: 'development-workbench'
  });
}

/** 样例 abapGit 离线包（INTF+CLAS+PROG 三对象 + DEVC/W3MI 跳过面）。 */
function sampleZipEntries() {
  return [
    { path: 'zif_hello.intf.abap', text: 'INTERFACE ZIF_HELLO.\n  METHODS say_hello.\nENDINTERFACE.' },
    { path: 'zcl_hello.clas.abap', text: 'CLASS zcl_hello DEFINITION PUBLIC FINAL.\n  PUBLIC SECTION.\n    INTERFACES ZIF_HELLO.\nENDCLASS.\nCLASS zcl_hello IMPLEMENTATION.\nENDCLASS.' },
    { path: 'zcl_hello.clas.testclasses.abap', text: 'CLASS ltcl_hello DEFINITION FINAL FOR TESTING.\nENDCLASS.' },
    { path: 'zcl_hello.clas.macros.abap', text: '' },
    { path: 'zcl_hello.clas.xml', text: '<?xml version="1.0"?><abapGit><TPOOL><item><ID>S</ID><KEY>00</KEY><ENTRY>Hello class</ENTRY></item></TPOOL></abapGit>' },
    { path: 'zprog.prog.abap', text: "REPORT zprog.\nWRITE: 'hello'." },
    { path: 'package.devc.xml', text: '<?xml version="1.0"?><DEVC/>',
    },
    { path: 'zmime.w3mi.abap', text: 'dummy w3mi payload' }
  ];
}

/** 仅 PROG 的样例包（本地模式语义）。 */
function progOnlyZipEntries() {
  return [
    { path: 'zprog.prog.abap', text: "REPORT zprog.\nWRITE: 'hello'." },
    { path: 'package.devc.xml', text: '<?xml version="1.0"?><DEVC/>' }
  ];
}

/** 仅 CLAS 的样例包（751 激活语义隔离验证；testclasses 拆分不参与）。 */
function clasOnlyZipEntries() {
  return [
    { path: 'zcl_hello.clas.abap', text: 'CLASS zcl_hello DEFINITION PUBLIC FINAL.\nENDCLASS.\nCLASS zcl_hello IMPLEMENTATION.\nENDCLASS.' },
    { path: 'package.devc.xml', text: '<?xml version="1.0"?><DEVC/>' }
  ];
}

function base64Zip(entries: ReadonlyArray<{ path: string; text: string }>): string {
  return writeZipStoredEntries(entries as Array<{ path: string; text: string }>).toString('base64');
}

function importTransportInfo(uri: string, packageName = 'Z001') {
  const type = uri.includes('/oo/classes/') ? 'CLAS' : 'PROG';
  return { URI: uri, DEVCLASS: packageName, TADIRDEVC: packageName, RESULT: 'S',
    PGMID: type === 'PROG' ? 'LIMU' : 'R3TR', OBJECT: type === 'PROG' ? 'REPS' : type,
    OBJECTNAME: decodeURIComponent(uri.split('/').pop()!).toUpperCase(),
    TRANSPORTS: [{ TRKORR: 'S4DK900109' }] };
}

interface MockObject {
  adtType: string;
  sources: Record<string, string>;
  activated: boolean;
}

type MockObjectMap = Record<string, MockObject>;

/** 内存对象模型驱动的窄客户端 mock（可注入写失败/激活失败）。 */
function clientHarness(initial: MockObjectMap = {}) {
  const objects: MockObjectMap = JSON.parse(JSON.stringify(initial));
  const calls: string[] = [];
  let activateFailureFor: string | undefined;
  let writeFailureFor: string | undefined;

  const canonicalUrl = (adtType: string, name: string): string => {
    const lower = name.toLowerCase();
    if (adtType === 'CLAS/OC') return `/sap/bc/adt/oo/classes/${lower}`;
    if (adtType === 'INTF/OI') return `/sap/bc/adt/oo/interfaces/${lower}`;
    return `/sap/bc/adt/programs/programs/${lower}`;
  };
  // ADT 真机形态：include links 返回相对 href（followUrl 语义=相对 objectUrl 追加）
  const classIncludes = (url: string): Array<Record<string, unknown>> => ([
    { 'class:includeType': 'main', links: [{ type: 'text/plain', href: 'source/main' }] },
    { 'class:includeType': 'definitions', links: [{ type: 'text/plain', href: 'includes/definitions' }] },
    { 'class:includeType': 'implementations', links: [{ type: 'text/plain', href: 'includes/implementations' }] },
    { 'class:includeType': 'testclasses', links: [{ type: 'text/plain', href: 'includes/testclasses' }] }
  ]);

  const client = {
    searchObject: jest.fn(async (query: string, objType?: string) => {
      const upper = query.toUpperCase();
      if (objType === 'DEVC/K') {
        return [{ 'adtcore:name': upper, 'adtcore:type': 'DEVC/K', 'adtcore:uri': `/sap/bc/adt/packages/${lower(upper)}` }];
      }
      return Object.entries(objects)
        .filter(([, object]) => object.adtType === objType)
        .filter(([url]) => url.toUpperCase().endsWith(`/${upper}`))
        .map(([url, object]) => ({ 'adtcore:name': upper, 'adtcore:type': object.adtType, 'adtcore:uri': url }));
    }),
    objectStructure: jest.fn(async (objectUrl: string, version?: string) => {
      const object = objects[objectUrl.replace(/\/(source\/main|includes\/\w+)$/, '')];
      if (!object) throw Object.assign(new Error('Request failed with status code 404'), { status: 404 });
      const name = decodeURIComponent(objectUrl.split('/').pop() || '').toUpperCase();
      if (object.adtType === 'CLAS/OC') {
        return {
          objectUrl,
          metaData: {
            'adtcore:name': name, 'adtcore:type': object.adtType,
            'adtcore:version': object.activated ? 'active' : 'inactive',
            // isClassStructure 以 class:visibility 判定类结构（缺失会被当简单结构解析）
            'class:visibility': 'public', 'class:final': true, 'class:abstract': false
          },
          includes: classIncludes(objectUrl)
        };
      }
      return {
        objectUrl,
        metaData: {
          'adtcore:name': name, 'adtcore:type': object.adtType,
          'adtcore:version': object.activated ? 'active' : 'inactive',
          'abapsource:sourceUri': 'source/main'
        },
        links: [{ type: 'text/plain', href: 'source/main' }]
      };
    }),
    getObjectSource: jest.fn(async (objectSourceUrl: string, _options?: { version?: string }) => sourceText(objectSourceUrl)),
    setObjectSource: jest.fn(async (objectSourceUrl: string, source: string) => {
      if (writeFailureFor && objectSourceUrl === writeFailureFor) {
        throw new Error('write failed: session terminated');
      }
      sourceWrite(objectSourceUrl, source);
    }),
    lock: jest.fn(async () => ({ LOCK_HANDLE: `LOCK-${calls.length}` })),
    unLock: jest.fn(async () => 'unlocked'),
    activate: jest.fn(async (objectRef: { 'adtcore:objectUrl': string; 'adtcore:uri': string }) => {
      const objectUrl = objectRef['adtcore:uri'];
      const object = objects[objectUrl];
      if (!object) throw new Error('activate: object missing');
      if (activateFailureFor === objectUrl) {
        return { success: false, messages: [{ shortText: 'activation failed: E message' }] };
      }
      object.activated = true;
      return { success: true, messages: [] };
    }),
    readControlledPackage: jest.fn(async (packageName: string) => {
      // transportable 包带完整身份；$ 本地包不存 masterSystem（真机实证）
      if (packageName.startsWith('$')) return { language: 'EN', masterLanguage: 'EN', responsible: 'DEVEL' };
      return { language: 'EN', masterLanguage: 'EN', masterSystem: 'SAP', responsible: 'DEVEL' };
    }),
    transportInfo: jest.fn(async (uri: string, packageName?: string) => importTransportInfo(uri, packageName)),
    transportDetails: jest.fn(async () => ({ 'tm:status': 'D' })),
    createImportShell: jest.fn(async (input: { objectType: string; name: string }) => {
      const adtType = input.objectType === 'CLAS' ? 'CLAS/OC' : input.objectType === 'INTF' ? 'INTF/OI' : 'PROG/P';
      const url = canonicalUrl(adtType, input.name);
      objects[url] = { adtType, sources: {}, activated: false };
      return { location: url };
    })
  };

  // 源 URL → 所属对象（mock 内部解析；生产由 ADT 服务端路由）
  function ownerOf(objectSourceUrl: string): { object: MockObject | undefined } {
    for (const [url, object] of Object.entries(objects)) {
      if (objectSourceUrl.startsWith(`${url}/`)) return { object };
    }
    return { object: undefined };
  }
  function sourceText(objectSourceUrl: string): string {
    return ownerOf(objectSourceUrl).object?.sources[objectSourceUrl] ?? '';
  }
  function sourceWrite(objectSourceUrl: string, source: string): void {
    const owner = ownerOf(objectSourceUrl);
    if (!owner.object) throw new Error('write to unknown object');
    owner.object.sources[objectSourceUrl] = source;
  }

  return {
    client: client as unknown as RepositoryImportAdtClient,
    raw: client,
    objects,
    calls,
    injectWriteFailure: (url: string) => { writeFailureFor = url; },
    injectActivationFailure: (url: string) => { activateFailureFor = url; }
  };
}

function lower(value: string): string { return value.toLowerCase(); }

function harness(options?: { initial?: MockObjectMap; ttlMs?: number; now?: () => number; basisRelease?: number }) {
  const { client, raw, objects, injectWriteFailure, injectActivationFailure } = clientHarness(options?.initial ?? {});
  const audit = { append: jest.fn().mockResolvedValue(undefined) } as unknown as AuditSink & { append: jest.Mock };
  const workflow = new RepositoryObjectImportWorkflow(
    {
      client, policy: policy(), audit,
      ...(options?.now ? { now: options.now } : {}),
      ...(options?.basisRelease !== undefined ? { resolveBasisRelease: async () => options.basisRelease } : {})
    },
    options?.ttlMs ?? 15 * 60 * 1000
  );
  return { workflow, client: raw, objects, audit, injectWriteFailure, injectActivationFailure };
}

describe('RepositoryObjectImportWorkflow', () => {
  beforeEach(() => sourceCache.clear());
  afterEach(() => sourceCache.clear());

  it.each([true, false])('falls back from unauthorized TADIR to object searches during preview and revalidation (parallel=%s)', async parallelReads => {
    const url = '/sap/bc/adt/programs/programs/zprog';
    const { client, raw } = clientHarness({ [url]: {
      adtType: 'PROG/P', activated: true, sources: { [`${url}/source/main`]: 'REPORT zprog.' }
    } });
    const runQuery = jest.fn(async (_sql: string) => { throw Object.assign(new Error('TADIR access denied'), { status: 403 }); });
    const search = client.searchObject.bind(client);
    let active = 0;
    let peak = 0;
    const searchObject = jest.fn(async (name: string, type?: string) => {
      if (type !== 'PROG/P') return search(name, type);
      peak = Math.max(peak, ++active);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        return await search(name, type);
      } finally {
        active--;
      }
    });
    const workflow = new RepositoryObjectImportWorkflow({
      client, readClient: { ...client, runQuery, searchObject }, parallelReads, policy: policy(),
      audit: { append: jest.fn().mockResolvedValue(undefined) }
    });
    const preview = await workflow.preview({ packageName: '$FIXTURE', zipBase64: base64Zip([
      ...progOnlyZipEntries(), { path: 'znew.prog.abap', text: 'REPORT znew.' }
    ]) }) as any;
    expect(preview.plan.objects).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectName: 'ZPROG', action: 'update' }),
      expect.objectContaining({ objectName: 'ZNEW', action: 'create' })
    ]));
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(runQuery.mock.calls[0][0]).toMatch(/FROM tadir/);
    expect(peak).toBe(parallelReads ? 2 : 1);
    searchObject.mockClear();

    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).resolves.toMatchObject({ plan: { status: 'APPLIED' } });
    expect(runQuery.mock.calls.length).toBeGreaterThan(1);
    expect(searchObject).toHaveBeenCalledWith('ZPROG', 'PROG/P', 10);
    expect(searchObject).toHaveBeenCalledWith('ZNEW', 'PROG/P', 10);
    expect(raw.createImportShell).toHaveBeenCalledTimes(1);
    expect(raw.createImportShell).toHaveBeenCalledWith(expect.objectContaining({ name: 'ZNEW' }));
  });

  function compatibilityHarness() {
    const test = harness({ initial: {
      '/sap/bc/adt/programs/programs/zprog': {
        adtType: 'PROG/P', activated: true,
        sources: { '/sap/bc/adt/programs/programs/zprog/source/main': 'REPORT zprog.' }
      }
    } });
    const evidence = transportEvidenceFixture({
      request: 'S4DK900109', task: 'S4DK900110', objectName: 'ZPROG', packageName: 'Z001'
    });
    const query = evidence.query.getMockImplementation()!;
    evidence.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM e071 WHERE pgmid = 'LIMU'/.test(sql)) result.values = [];
      return result;
    });
    Object.assign(test.client, { runQuery: evidence.query });
    test.client.transportInfo.mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    test.client.transportDetails.mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    return { ...test, evidence };
  }

  it('updates an exactly registered existing PROG and distinguishes CTS proof from source readback', async () => {
    const test = compatibilityHarness();
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(progOnlyZipEntries())
    }) as any;
    expect(preview.plan.objects[0].transportValidation).toEqual({
      channel: 'CURRENT_USER_TASK', transportRequest: 'S4DK900109', task: 'S4DK900110'
    });
    const result = await test.workflow.applyConfirmed(preview.plan.importPlanId) as any;
    expect(result.plan.status).toBe('APPLIED');
    expect(result.plan.objects[0].transportValidation.registrationReadback).toBe('CURRENT_USER_TASK_PROVEN');
    expect(test.evidence.query).toHaveBeenCalledTimes(22);
    expect(test.client.createImportShell).not.toHaveBeenCalled();
  });

  it('rejects mixed ZIP creates when the package route cannot prove new-object applicability', async () => {
    const test = compatibilityHarness();
    const error = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    }).catch(value => value);
    expect(error).toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'EXACT_EXISTING_R3TR_OBJECT_REQUIRED' }
    } });
    expect(error.message).toContain('SE09/SE10');
    expect(test.client.createImportShell).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  function packageAnchorHarness(basisRelease: number | undefined = 816) {
    const url = '/sap/bc/adt/programs/programs/zprog';
    const test = harness({ basisRelease, initial: {
      [url]: { adtType: 'PROG/P', activated: true, sources: { [`${url}/source/main`]: 'REPORT zprog.' } }
    } });
    const evidence = transportEvidenceFixture({ request: 'S4DK900219', task: 'S4DK900220',
      objectName: 'ZPROG', packageName: 'Z001' });
    const locks: Record<string, unknown>[][] = [[{ ...evidence.registration }], []];
    const query = evidence.query.getMockImplementation()!;
    evidence.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/FROM tadir/.test(sql) && /object IN/.test(sql)) {
        result.values = Object.entries(test.objects).map(([objectUrl, object]) => ({
          OBJECT: object.adtType === 'CLAS/OC' ? 'CLAS' : 'PROG',
          OBJ_NAME: objectUrl.split('/').pop()!.toUpperCase(), DELFLAG: ' '
        }));
      }
      if (/FROM e071/.test(sql)) result.values = locks[sql.includes("pgmid = 'LIMU'") ? 1 : 0].map(row => ({ ...row }));
      return result;
    });
    Object.assign(test.client, { runQuery: evidence.query });
    test.client.transportInfo.mockResolvedValue({ DEVCLASS: 'Z001', TRANSPORTS: [{ TRKORR: 'S4DK900219' }] } as never);
    test.client.transportDetails.mockResolvedValue({ 'tm:number': 'S4DK900219', 'tm:status': 'D', 'tm:type': 'K' } as never);
    const input = { packageName: 'Z001', transportRequest: 'S4DK900219', zipBase64: base64Zip(progOnlyZipEntries()) };
    return { ...test, evidence, locks, input };
  }

  it.each([false, true])('rejects the 109 global lock despite 219 package availability (mixed=%s)', async mixed => {
    const test = packageAnchorHarness();
    test.locks[0][0].TRKORR = 'S4DK900109';
    const input = { ...test.input, zipBase64: base64Zip(mixed ? sampleZipEntries() : progOnlyZipEntries()) };
    await expect(test.workflow.preview(input)).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'UNIQUE_NONDELETION_LOCKED_OBJECT_IN_CURRENT_USER_TASK_REQUIRED' }
    } });
    expect(test.client.transportInfo).toHaveBeenCalledExactlyOnceWith('/sap/bc/adt/packages/z001', 'Z001', 'I');
    expect(test.client.createImportShell).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    expect(test.client.lock).not.toHaveBeenCalled();
  });

  it.each(['R3TR', 'LIMU'])('accepts exact %s registration through post-write readback', async pgmid => {
    const test = packageAnchorHarness();
    if (pgmid === 'LIMU') {
      test.locks[1].push({ ...test.locks[0][0], PGMID: 'LIMU', OBJECT: 'REPS' });
      test.locks[0].length = 0;
    }
    const preview = await test.workflow.preview(test.input) as any;
    expect(preview.plan.objects[0].transportValidation).toMatchObject({ channel: 'CURRENT_USER_TASK', task: 'S4DK900220' });
    const applied = await test.workflow.applyConfirmed(preview.plan.importPlanId) as any;
    expect(applied.plan.objects[0].transportValidation.registrationReadback).toBe('CURRENT_USER_TASK_PROVEN');
    expect(test.client.transportInfo).toHaveBeenCalledTimes(2);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(2);
    if (pgmid === 'LIMU') expect(applied.plan.objects[0].transportValidation.registrationKind).toBe('LIMU_REPS');
  });

  it.each(['R3TR', 'LIMU'])('proves an unregistered update then requires %s registration after writing', async pgmid => {
    const test = packageAnchorHarness();
    test.locks[0].length = 0;
    const preview = await test.workflow.preview(test.input) as any;
    expect(preview.plan.objects[0].transportValidation).toEqual({ channel: 'CURRENT_USER_TASK',
      transportRequest: 'S4DK900219', task: 'S4DK900220', reason: 'UNREGISTERED_OBJECT_UPDATE' });
    const write = test.client.setObjectSource.getMockImplementation()!;
    test.client.setObjectSource.mockImplementation(async (...args) => {
      await write(...args);
      test.locks[pgmid === 'LIMU' ? 1 : 0].push({ ...test.evidence.registration,
        PGMID: pgmid, OBJECT: pgmid === 'LIMU' ? 'REPS' : 'PROG' });
    });
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).resolves.toMatchObject({
      plan: { status: 'APPLIED', objects: [expect.objectContaining({ transportValidation:
        expect.objectContaining({ registrationReadback: 'CURRENT_USER_TASK_PROVEN' }) })] }
    });
  });

  it('marks an unregistered update outcome unknown when no registration follows the write', async () => {
    const test = packageAnchorHarness();
    test.locks[0].length = 0;
    const preview = await test.workflow.preview(test.input) as any;
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME',
      details: { plan: { status: 'OUTCOME_UNKNOWN', primaryError: { stage: 'transport-registration' } } } });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
  });

  it.each(['batch', 'object'])('rejects a lock acquired after preview at the %s recheck', async stage => {
    const test = packageAnchorHarness();
    const preview = await test.workflow.preview(test.input) as any;
    if (stage === 'batch') test.locks[0][0].TRKORR = 'S4DK900109';
    else {
      const read = test.client.getObjectSource.getMockImplementation()!;
      test.client.getObjectSource.mockImplementationOnce(async (...args) => {
        const source = await read(...args);
        test.locks[0][0].TRKORR = 'S4DK900109';
        return source;
      });
    }
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    expect(test.client.lock).not.toHaveBeenCalled();
  });

  it.each([undefined, null, {}, { values: [] }, { columns: [], values: [] },
    { columns: [{ name: 'TRKORR' }], values: [] }, { columns: [{ name: null }], values: [] }])
    ('rejects malformed empty global lookups %#', async invalid => {
      const test = packageAnchorHarness();
      const query = test.evidence.query.getMockImplementation()!;
      test.evidence.query.mockImplementation(async sql => /FROM e071/.test(sql) ? invalid as any : query(sql));
      await expect(test.workflow.preview(test.input)).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
      expect(test.client.setObjectSource).not.toHaveBeenCalled();
    });

  it('classifies four deleted historical programs as creates alongside the active update', async () => {
    const test = packageAnchorHarness();
    const deletedNames = ['ZOLD1', 'ZOLD2', 'ZOLD3', 'ZOLD4'];
    const entries = [...progOnlyZipEntries(), ...deletedNames.map(name => ({ path: `${name.toLowerCase()}.prog.abap`, text: `REPORT ${name}.` }))];
    const preview = await test.workflow.preview({ ...test.input, zipBase64: base64Zip(entries) }) as any;
    expect(preview.plan.objects.filter((item: any) => item.action === 'create').map((item: any) => item.objectName)).toEqual(deletedNames);
    expect(preview.plan.objects.find((item: any) => item.objectName === 'ZPROG').action).toBe('update');
    expect(test.evidence.query.mock.calls.find(([sql]) => /object IN/.test(sql))![0]).toContain("delflag = ' '");
    test.locks[0][0].TRKORR = 'S4DK900109';
    await expect(test.workflow.preview({ ...test.input, zipBase64: base64Zip(entries) })).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
    expect(test.client.createImportShell).not.toHaveBeenCalled();
  });

  it.each([true, false])('checks a new 751 class through activation and frozen task readback (task matches=%s)', async matches => {
    const test = harness({ basisRelease: 751 });
    const request = 'S4DK900109';
    const task = 'S4DK900110';
    const classUrl = '/sap/bc/adt/oo/classes/zcl_hello';
    const sourceUrl = `${classUrl}/source/main`;
    test.client.transportInfo.mockImplementation(async uri => ({ ...importTransportInfo(uri), TRANSPORTS: [{ TRKORR: request }] }));
    const evidence = transportEvidenceFixture({ request, task, objectName: 'ZCL_HELLO', objectType: 'CLAS', packageName: 'Z001' });
    evidence.header.AS4USER = 'DEVEL';
    if (!matches) evidence.registration.TRKORR = 'S4DK900111';
    const query = evidence.query.getMockImplementation()!;
    evidence.query.mockImplementation(async sql => {
      const result = await query(sql);
      if (/\bFROM tadir\b/i.test(sql) && !(classUrl in test.objects)) return { ...result, values: [] };
      if (/\bFROM e071\b/i.test(sql)) expect(test.objects[classUrl]?.sources[sourceUrl]).toBeTruthy();
      return result;
    });
    Object.assign(test.client, { runQuery: evidence.query });

    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: request, zipBase64: base64Zip(clasOnlyZipEntries())
    }) as any;
    expect(preview.plan.objects[0]).toMatchObject({
      action: 'create', transportValidation: { channel: 'CURRENT_USER_TASK', task, reason: 'NEW_OBJECT_CREATE' }
    });
    expect(test.client.createImportShell).not.toHaveBeenCalled();
    expect(evidence.query.mock.calls.some(([sql]) => /\bFROM e071\b/i.test(sql))).toBe(false);

    const apply = test.workflow.applyConfirmed(preview.plan.importPlanId);
    if (matches) {
      await expect(apply).resolves.toMatchObject({ plan: { status: 'APPLIED', objects: [
        expect.objectContaining({ transportValidation: expect.objectContaining({ registrationReadback: 'CURRENT_USER_TASK_PROVEN' }) })
      ] } });
    } else {
      await expect(apply).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', details: { plan: {
        status: 'OUTCOME_UNKNOWN', primaryError: { stage: 'transport-registration' }
      } } });
    }
    expect(test.client.createImportShell).toHaveBeenCalledTimes(1);
    expect(test.client.activate).toHaveBeenCalledWith(expect.objectContaining({ 'adtcore:uri': classUrl }), false);
    expect(test.client.getObjectSource).toHaveBeenCalledWith(sourceUrl, { version: 'active' });
    expect(evidence.query.mock.calls.some(([sql]) => /\bFROM e071\b/i.test(sql))).toBe(true);
  });

  it('validates every frozen batch item before writing when a later registration loses eligibility', async () => {
    const test = harness();
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    }) as any;
    test.client.transportInfo.mockResolvedValueOnce({ ...importTransportInfo('/sap/bc/adt/oo/classes/zcl_hello'), TRANSPORTS: [] } as never);
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({
      code: 'TRANSPORT_INVALID', details: { plan: { status: 'FAILED', outcomes: [
        expect.objectContaining({ result: 'NOT_ATTEMPTED' }),
        expect.objectContaining({ result: 'NOT_ATTEMPTED' })
      ] } }
    });
    expect(test.client.lock).not.toHaveBeenCalled();
    expect(test.client.createImportShell).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('pins the task across preview and apply and refuses CTS scope changes before writes', async () => {
    const test = compatibilityHarness();
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(progOnlyZipEntries())
    }) as any;
    test.evidence.task.TRKORR = 'S4DK900111';
    test.evidence.registration.TRKORR = 'S4DK900111';
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
    expect(test.client.lock).not.toHaveBeenCalled();
  });

  it('stops as OUTCOME_UNKNOWN after CTS post-write proof fails and never replays or compensates', async () => {
    const test = compatibilityHarness();
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(progOnlyZipEntries())
    }) as any;
    const activate = test.client.activate.getMockImplementation()!;
    test.client.activate.mockImplementationOnce(async objectRef => {
      const result = await activate(objectRef);
      test.evidence.registration.LOCKFLAG = '';
      return result;
    });
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({
      code: 'UNKNOWN_OUTCOME', details: { plan: {
        status: 'OUTCOME_UNKNOWN', primaryError: { stage: 'transport-registration' },
        stages: expect.arrayContaining([
          expect.objectContaining({ stage: 'SOURCE_VERIFIED:PROG ZPROG', success: true }),
          expect.objectContaining({ stage: 'TRANSPORT_REGISTRATION_UNKNOWN:PROG ZPROG', success: false })
        ])
      } }
    });
    expect(test.client.setObjectSource).toHaveBeenCalledTimes(1);
    expect(test.client.createImportShell).not.toHaveBeenCalled();
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it.each([undefined, 752, 816])('keeps BASIS %s on one package check per preview and apply batch', async basisRelease => {
    const test = harness({ basisRelease });
    // Older package responses need neither object identity nor TADIRDEVC.
    test.client.transportInfo.mockResolvedValue({ TRANSPORTS: [{ TRKORR: 'S4DK900109' }] } as never);
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    }) as any;
    expect(test.client.transportInfo).toHaveBeenCalledTimes(1);
    await test.workflow.applyConfirmed(preview.plan.importPlanId);
    expect(test.client.transportInfo).toHaveBeenCalledTimes(2);
    expect(test.client.transportDetails).toHaveBeenCalledTimes(2);
    expect(test.client.transportInfo.mock.calls).toEqual([
      ['/sap/bc/adt/packages/z001', 'Z001', 'I'],
      ['/sap/bc/adt/packages/z001', 'Z001', 'I']
    ]);
  });

  function rootCompatibilityHarness() {
    const classUrl = '/sap/bc/adt/oo/classes/zcl_hello';
    const test = harness({ basisRelease: 751, initial: {
      [classUrl]: { adtType: 'CLAS/OC', activated: true,
        sources: { [`${classUrl}/source/main`]: clasOnlyZipEntries()[0].text } }
    } });
    const evidence = transportEvidenceFixture({ request: 'S4DK900109', task: 'S4DK900110',
      objectName: 'ZCL_HELLO', objectType: 'CLAS', packageName: 'Z001' });
    Object.assign(test.client, { runQuery: evidence.query });
    test.client.transportInfo.mockRejectedValue(new Error('No URI-Mapping defined for URI'));
    return { ...test, evidence, classUrl,
      preview: () => test.workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109',
        zipBase64: base64Zip(clasOnlyZipEntries()) }) as Promise<any> };
  }

  it('keeps the 751 update URI-mapping fallback scoped to exact locked evidence through apply', async () => {
    const test = rootCompatibilityHarness();
    const preview = await test.preview();
    expect(preview.plan.objects[0]).toMatchObject({ action: 'update', transportValidation: {
      channel: 'CURRENT_USER_TASK', task: 'S4DK900110'
    } });
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).resolves.toMatchObject({ plan: {
      status: 'APPLIED', objects: [expect.objectContaining({ transportValidation:
        expect.objectContaining({ registrationReadback: 'CURRENT_USER_TASK_PROVEN' }) })]
    } });
    expect(test.client.transportInfo.mock.calls).toEqual([
      [test.classUrl, 'Z001', 'I'], [test.classUrl, 'Z001', 'I']
    ]);
    expect(test.evidence.query.mock.calls.some(([sql]) => /FROM tadir/.test(sql))).toBe(true);
    expect(test.evidence.query.mock.calls.some(([sql]) => /FROM e070/.test(sql))).toBe(true);
    expect(test.evidence.query.mock.calls.some(([sql]) => /FROM e071/.test(sql))).toBe(true);
    expect(test.client.createImportShell).not.toHaveBeenCalled();
  });

  it.each(['released', 'other-owner', 'wrong-parent', 'unlocked', 'deletion', 'other-task', 'wrong-package'])
    ('rejects unsafe 751 update URI-mapping fallback evidence: %s', async change => {
      const test = rootCompatibilityHarness();
      if (change === 'released') test.evidence.header.TRSTATUS = 'R';
      if (change === 'other-owner') test.evidence.task.AS4USER = 'OTHER';
      if (change === 'wrong-parent') test.evidence.task.STRKORR = 'S4DK900999';
      if (change === 'unlocked') test.evidence.registration.LOCKFLAG = '';
      if (change === 'deletion') test.evidence.registration.OBJFUNC = 'D';
      if (change === 'other-task') test.evidence.registration.TRKORR = 'S4DK900999';
      if (change === 'wrong-package') test.evidence.directory.DEVCLASS = 'ZOTHER';
      await expect(test.preview()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
      expect(test.client.lock).not.toHaveBeenCalled();
      expect(test.client.setObjectSource).not.toHaveBeenCalled();
    });

  it('rejects a changed fallback task before any 751 update write and keeps the root URI', async () => {
    const test = rootCompatibilityHarness();
    const preview = await test.preview();
    test.evidence.task.TRKORR = 'S4DK900111';
    test.evidence.registration.TRKORR = 'S4DK900111';
    await expect(test.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(test.client.transportInfo.mock.calls.map(call => call[0])).toEqual([test.classUrl, test.classUrl]);
    expect(test.client.lock).not.toHaveBeenCalled();
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it.each([
    new Error('Unknown backend failure'),
    Object.assign(new Error('not authorized'), { status: 403 }),
    Object.assign(new Error('request timeout'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('Not found'), { status: 404 })
  ])('keeps unknown, authorization, timeout and ordinary 404 failures out of the 751 update fallback %#', async error => {
    const test = rootCompatibilityHarness();
    test.client.transportInfo.mockRejectedValue(error);
    await expect(test.preview()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', stage: 'CTS_PREFLIGHT' });
    // The batch existence lookup precedes CTS. No compatibility evidence query may follow it.
    expect(test.evidence.query.mock.calls.some(([sql]) => /FROM e070|FROM e071/.test(sql))).toBe(false);
    expect(test.client.setObjectSource).not.toHaveBeenCalled();
  });

  it('rejects 751 creation on missing object-root mapping even with a valid task available', async () => {
    const test = rootCompatibilityHarness();
    delete test.objects[test.classUrl];
    const query = test.evidence.query.getMockImplementation()!;
    test.evidence.query.mockImplementation(async sql => /FROM tadir/.test(sql)
      ? { values: [] } : query(sql));
    await expect(test.preview()).rejects.toMatchObject({ code: 'TRANSPORT_INVALID', details: {
      compatibilityEvidence: { reason: 'NEW_OBJECT_PACKAGE_APPLICABILITY_REQUIRED' }
    } });
    expect(test.client.transportInfo).toHaveBeenCalledWith(test.classUrl, 'Z001', 'I');
    expect(test.evidence.query.mock.calls.some(([sql]) => /FROM e070|FROM e071/.test(sql))).toBe(false);
    expect(test.client.createImportShell).not.toHaveBeenCalled();
  });

  let tempDir: string;
  beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'repo-import-')); });
  afterAll(() => { if (tempDir) rmSync(tempDir, { recursive: true, force: true }); });

  it('local-package mode: only PROG is importable, INTF/CLAS land in skips with reasons', async () => {
    const { workflow } = harness();
    const result = await workflow.preview({
      packageName: '$IMPORT',
      zipBase64: base64Zip(sampleZipEntries())
    }) as { plan: Record<string, any>; summary: string };

    expect(result.plan.status).toBe('PREVIEWED');
    expect(result.plan.mode).toBe('local-package');
    expect(result.plan.transportRequest).toBeUndefined();
    expect(result.plan.objects.map((item: Record<string, any>) => `${item.objectType}:${item.action}`)).toEqual(['PROG:create']);
    const skipTypes = result.plan.skips.map((skip: Record<string, any>) => skip.objectType);
    expect(skipTypes).toContain('DEVC');
    expect(skipTypes).toContain('W3MI');
    expect(skipTypes).toContain('INTF');
    expect(skipTypes).toContain('CLAS');
    const intfSkip = result.plan.skips.find((skip: Record<string, any>) => skip.objectType === 'INTF');
    expect(intfSkip.reason).toContain('interface-pool');
    const clasSkip = result.plan.skips.find((skip: Record<string, any>) => skip.objectType === 'CLAS');
    expect(clasSkip.reason).toContain('transportRequest');
    expect(result.plan.identity).toMatchObject({ language: 'EN', responsible: 'DEVEL' });
  });

  it('transportable mode: CLAS/PROG deployable, INTF still skipped, transport frozen', async () => {
    const { workflow, client } = harness();
    const result = await workflow.preview({
      packageName: 'Z001',
      transportRequest: 's4dk900109',
      zipBase64: base64Zip(sampleZipEntries())
    }) as { plan: Record<string, any> };

    expect(result.plan.mode).toBe('transportable');
    expect(result.plan.transportRequest).toBe('S4DK900109');
    const actions = result.plan.objects.map((item: Record<string, any>) => `${item.objectType}:${item.action}`).sort();
    expect(actions).toEqual(['CLAS:create', 'PROG:create']);
    // testclasses 部件拆出进 skips（类池生成损坏，系统修复前不写测试类）
    const clasObject = result.plan.objects.find((item: Record<string, any>) => item.objectName === 'ZCL_HELLO');
    expect(clasObject.parts.map((part: Record<string, any>) => part.part)).toEqual(['main']);
    expect(result.plan.skips.some((skip: Record<string, any>) => skip.objectName === 'ZCL_HELLO|testclasses')).toBe(true);
    expect(result.plan.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'zcl_hello.clas.abap', part: 'main', status: 'PLANNED',
        targetSourceUrl: '/sap/bc/adt/oo/classes/zcl_hello/source/main', sha256: clasObject.parts[0].sha256 }),
      expect.objectContaining({ path: 'zcl_hello.clas.macros.abap', part: 'macros', status: 'RESTRICTED', bytes: 0,
        sha256: createHash('sha256').digest('hex'), reason: expect.stringContaining('not verified') }),
      expect.objectContaining({ path: 'zcl_hello.clas.testclasses.abap', part: 'testclasses', status: 'RESTRICTED',
        reason: expect.stringContaining('class-pool generator') }),
      expect.objectContaining({ path: 'zcl_hello.clas.xml', status: 'REFERENCE_ONLY' }),
      expect.objectContaining({ path: 'zif_hello.intf.abap', status: 'SKIPPED', reason: expect.stringContaining('interface-pool') })
    ]));
    expect(result.plan.files.every((file: Record<string, unknown>) => !('text' in file))).toBe(true);
    expect(workflow.status(result.plan.importPlanId).files).toEqual(result.plan.files);
    const skipTypes = result.plan.skips.map((skip: Record<string, any>) => skip.objectType);
    expect(skipTypes).toContain('INTF');
    // 传输校验被调用（transportInfo + transportDetails）
    expect(client.transportInfo).toHaveBeenCalled();
    expect(client.transportDetails).toHaveBeenCalledWith('S4DK900109');
  });

  it('reports restricted-only archives without creating an apply plan or reading SAP', async () => {
    const { workflow, client } = harness();
    const input = sampleZipEntries().filter(entry => /\.(macros|testclasses)\.abap$/.test(entry.path));
    await expect(workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(input) }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'PLAN_BUILD', details: { files: [
        expect.objectContaining({ part: 'testclasses', status: 'RESTRICTED' }),
        expect.objectContaining({ part: 'macros', status: 'RESTRICTED' })
      ] } });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it.each([
    ['zcl_hello.clas.abap', 'ENTRY_IDENTIFICATION'],
    ['ZCL_HELLO.clas.abap', 'ENTRY_IDENTIFICATION'],
    ['other/zcl_hello.clas.abap', 'PLAN_BUILD']
  ])('rejects duplicate class source %s before looking up SAP', async (path, stage) => {
    const { workflow, client } = harness();
    const zipBase64 = base64Zip([...clasOnlyZipEntries(), { path, text: 'ambiguous source' }]);
    await expect(workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64 }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('rejects invalid inputs: mode/package mismatch, both sources, bad base64, and out-of-scope parts', async () => {
    const { workflow } = harness();
    const zip = base64Zip(progOnlyZipEntries());
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: zip, zipPath: 'C:\\x.zip' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ packageName: 'ZTR', zipBase64: zip }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ packageName: '$IMPORT', transportRequest: 'S4DK900109', zipBase64: zip }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: 'not-base64!' }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(workflow.preview({ packageName: '$IMPORT', transportRequest: 'S4DK900109', zipBase64: zip }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // 命名空间白名单：对象名必须以允许的命名空间开头
    await expect(workflow.preview({
      packageName: '$IMPORT',
      zipBase64: base64Zip([{ path: 'nv_bad.prog.abap', text: 'REPORT nv_bad.' }])
    })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('transportable mode validates the transport (released transport refused)', async () => {
    const { workflow, client } = harness();
    (client.transportDetails as jest.Mock).mockResolvedValue({ 'tm:status': 'R' });
    await expect(workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    })).rejects.toMatchObject({ code: 'TRANSPORT_INVALID' });
  });

  it('applies filters: typeFilter narrows the plan, nameFilter matches substrings', async () => {
    const { workflow } = harness();
    const zip = base64Zip(sampleZipEntries());
    const byType = await workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: zip, typeFilter: ['PROG'] }) as { plan: Record<string, any> };
    expect(byType.plan.objects.map((item: Record<string, any>) => item.objectName)).toEqual(['ZPROG']);
    expect(byType.plan.files).toContainEqual(expect.objectContaining({ path: 'zcl_hello.clas.abap', status: 'FILTERED' }));
    const byName = await workflow.preview({ packageName: '$IMPORT', zipBase64: zip, nameFilter: 'zprog' }) as { plan: Record<string, any> };
    expect(byName.plan.objects.map((item: Record<string, any>) => item.objectName)).toEqual(['ZPROG']);
  });

  it('deploys local-mode PROG through the full chain and marks the plan APPLIED', async () => {
    const { workflow, client, objects } = harness();
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    const result = await workflow.applyConfirmed(preview.plan.importPlanId) as Record<string, any>;

    expect(result.status).toBe('success');
    expect(result.plan.status).toBe('APPLIED');
    expect(result.plan.outcomes).toHaveLength(1);
    expect(result.plan.outcomes[0]).toMatchObject({ objectType: 'PROG', result: 'APPLIED' });
    expect(objects['/sap/bc/adt/programs/programs/zprog'].activated).toBe(true);
    expect(client.createImportShell).toHaveBeenCalledTimes(1);
    // 本地模式：建壳/写源不带传输号
    expect((client.createImportShell as jest.Mock).mock.calls[0][0].transport).toBe('');
    expect((client.setObjectSource as jest.Mock).mock.calls[0][3]).toBeUndefined();
    // 激活带 preauditRequested=true（受控创建链/VSP 同款）
    // typed objectReference：body 必须带 adtcore:type/parentUri（激活根因修复）
    expect(client.activate).toHaveBeenCalledWith({
      'adtcore:uri': '/sap/bc/adt/programs/programs/zprog',
      'adtcore:type': 'PROG/P',
      'adtcore:name': 'ZPROG',
      'adtcore:parentUri': '/sap/bc/adt/packages/$import'
    }, true);
    expect(client.unLock).toHaveBeenCalledTimes(1);
    // 终结后源码全文从内存剥离（parts.text 置空），hash 保留
    const after = workflow.status(preview.plan.importPlanId);
    for (const object of after.objects) {
      for (const part of object.parts) {
        expect((part as Record<string, unknown>).text).toBeUndefined();
      }
    }
  });

  it('deploys transportable CLAS with corrNr on shell creation and transport on PUT', async () => {
    const { workflow, client, objects } = harness();
    const preview = await workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    }) as { plan: Record<string, any> };
    const result = await workflow.applyConfirmed(preview.plan.importPlanId) as Record<string, any>;
    expect(result.status).toBe('success');
    const shellCall = (client.createImportShell as jest.Mock).mock.calls.find(call => call[0].objectType === 'CLAS')![0];
    expect(shellCall.transport).toBe('S4DK900109');
    expect(shellCall.packageName).toBe('Z001');
    const clasPut = (client.setObjectSource as jest.Mock).mock.calls.find(call => call[0].includes('zcl_hello'));
    expect(clasPut![3]).toBe('S4DK900109');
    expect(objects['/sap/bc/adt/oo/classes/zcl_hello'].activated).toBe(true);
  });

  it('uses CLAS activation without preaudit and verifies the active source on 751', async () => {
    const classUrl = '/sap/bc/adt/oo/classes/zcl_hello';
    const test = harness({ basisRelease: 751, initial: {
      [classUrl]: {
        adtType: 'CLAS/OC', activated: true,
        sources: { [`${classUrl}/source/main`]: 'CLASS zcl_hello DEFINITION PUBLIC FINAL.\nENDCLASS.\nCLASS zcl_hello IMPLEMENTATION.\nENDCLASS.' }
      }
    } });
    test.client.transportInfo.mockImplementation(async uri => importTransportInfo(uri));
    if (test.objects['/sap/bc/adt/oo/classes/zcl_hello']) {
      Object.assign(test.client, { runQuery: transportEvidenceFixture({ request: 'S4DK900109', task: 'S4DK900110', objectName: 'ZCL_HELLO', objectType: 'CLAS', packageName: 'Z001' }).query });
    }
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(clasOnlyZipEntries())
    }) as any;
    expect(preview.plan.objects[0]).toMatchObject({ objectType: 'CLAS', objectName: 'ZCL_HELLO', action: 'update' });
    const result = await test.workflow.applyConfirmed(preview.plan.importPlanId) as any;
    expect((test.client.activate as jest.Mock).mock.calls
      .filter(call => call[0]['adtcore:type'] === 'CLAS/OC')
      .every(call => call[1] === false)).toBe(true);
    expect(test.client.getObjectSource).toHaveBeenCalledWith(
      '/sap/bc/adt/oo/classes/zcl_hello/source/main', { version: 'active' });
    expect(result.plan.outcomes).toContainEqual(expect.objectContaining({
      objectType: 'CLAS', objectName: 'ZCL_HELLO', result: 'APPLIED'
    }));
    expect(test.client.createImportShell).not.toHaveBeenCalled();
  });

  it('keeps preaudit activation and verifies active class source for releases without the 751 evidence', async () => {
    const test = harness();
    const preview = await test.workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(sampleZipEntries())
    }) as any;
    await test.workflow.applyConfirmed(preview.plan.importPlanId);
    const classCall = (test.client.activate as jest.Mock).mock.calls
      .find(call => call[0]['adtcore:type'] === 'CLAS/OC');
    expect(classCall?.[1]).toBe(true);
    expect(test.client.getObjectSource).toHaveBeenCalledWith(
      '/sap/bc/adt/oo/classes/zcl_hello/source/main', { version: 'active' });
  });

  it('writes all planned class parts under one lock and verifies each active part after activation', async () => {
    const { workflow, client } = harness();
    const root = '/sap/bc/adt/oo/classes/zcl_hello';
    const zipBase64 = base64Zip([...sampleZipEntries(),
      { path: 'zcl_hello.clas.locals_def.abap', text: 'CLASS lcl_helper DEFINITION. ENDCLASS.' },
      { path: 'zcl_hello.clas.locals_imp.abap', text: 'CLASS lcl_helper IMPLEMENTATION. ENDCLASS.' }
    ]);
    const { plan } = await workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64, typeFilter: ['CLAS'] }) as any;
    const result = await workflow.applyConfirmed(plan.importPlanId);
    expect(result.plan).toMatchObject({ status: 'APPLIED', files: plan.files });
    expect(client.lock).toHaveBeenCalledExactlyOnceWith(root, 'MODIFY');
    expect(client.unLock).toHaveBeenCalledExactlyOnceWith(root, 'LOCK-0');
    const urls = [root + '/source/main', root + '/includes/definitions', root + '/includes/implementations'];
    expect((client.setObjectSource as jest.Mock).mock.calls.map(([url, , lock]) => [url, lock]))
      .toEqual(urls.map(url => [url, 'LOCK-0']));
    for (const url of urls) expect(client.getObjectSource).toHaveBeenCalledWith(url, { version: 'active' });
  });

  it('fails when a planned include differs in active source even though the work area matches', async () => {
    const { workflow, client } = harness();
    const path = '/sap/bc/adt/oo/classes/zcl_hello/includes/implementations';
    const getSource = client.getObjectSource.getMockImplementation()!;
    client.getObjectSource.mockImplementation(async (url, options) => url === path && options?.version === 'active'
      ? '' : getSource(url, options));
    const zipBase64 = base64Zip([...clasOnlyZipEntries(),
      { path: 'zcl_hello.clas.locals_imp.abap', text: 'CLASS lcl_helper IMPLEMENTATION. ENDCLASS.' }
    ]);
    const { plan } = await workflow.preview({ packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64 }) as any;
    await expect(workflow.applyConfirmed(plan.importPlanId)).rejects.toMatchObject({
      code: 'SOURCE_VERIFY_FAILED', stage: 'readback', message: expect.stringContaining('locals_imp'),
      details: { plan: { status: 'FAILED', outcomes: [expect.objectContaining({ result: 'FAILED' })] } }
    });
  });

  it('passes one non-preaudit flag only when a 751 batch contains CLAS', async () => {
    let lastClient: any;
    const activateBatch = jest.fn(async (references: any[], preauditRequested: boolean) => {
      for (const ref of references) await lastClient.activate({ 'adtcore:objectUrl': ref['adtcore:uri'], ...ref }, preauditRequested);
      return { success: true, messages: [] };
    });
    for (const basisRelease of [751, undefined]) {
      const classUrl = '/sap/bc/adt/oo/classes/zcl_hello';
      const test = harness({ basisRelease, initial: {
        [classUrl]: {
          adtType: 'CLAS/OC', activated: true,
          sources: { [`${classUrl}/source/main`]: 'CLASS zcl_hello DEFINITION PUBLIC FINAL.\nENDCLASS.\nCLASS zcl_hello IMPLEMENTATION.\nENDCLASS.' }
        }
      } });
      lastClient = test.client;
      Object.assign(test.client, { activateBatch });
      test.client.transportInfo.mockImplementation(async uri => importTransportInfo(uri));
      if (test.objects['/sap/bc/adt/oo/classes/zcl_hello']) {
        Object.assign(test.client, { runQuery: transportEvidenceFixture({ request: 'S4DK900109', task: 'S4DK900110', objectName: 'ZCL_HELLO', objectType: 'CLAS', packageName: 'Z001' }).query });
      }
      const preview = await test.workflow.preview({
        packageName: 'Z001', transportRequest: 'S4DK900109',
        zipBase64: base64Zip(clasOnlyZipEntries()), activationMode: 'batch'
      }) as any;
      expect(preview.plan.objects[0]).toMatchObject({ objectType: 'CLAS', objectName: 'ZCL_HELLO', action: 'update' });
      await test.workflow.applyConfirmed(preview.plan.importPlanId);
      expect(activateBatch.mock.calls.at(-1)?.[1]).toBe(basisRelease === 751 ? false : true);
    }
  });

  it('deploys update objects without shell creation and baselines existing sources', async () => {
    const objectUrl = '/sap/bc/adt/programs/programs/zprog';
    const sourceUrl = `${objectUrl}/source/main`;
    const originalSource = "REPORT zprog.\nWRITE: 'old'.";
    const existing = {
      [objectUrl]: {
        adtType: 'PROG/P', activated: true,
        sources: { [sourceUrl]: originalSource }
      }
    };
    const { workflow, client } = harness({ initial: existing });
    sourceCache.set(sourceUrl, originalSource);
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    expect(preview.plan.objects[0].action).toBe('update');
    const activate = client.activate.getMockImplementation()!;
    client.activate.mockImplementationOnce(async (...args) => {
      expect(sourceCache.get(sourceUrl)).toBeUndefined();
      sourceCache.set(sourceUrl, originalSource);
      return activate(...args);
    });
    const result = await workflow.applyConfirmed(preview.plan.importPlanId) as Record<string, any>;
    expect(result.status).toBe('success');
    expect(sourceCache.get(sourceUrl)).toBeUndefined();
    expect(client.createImportShell).not.toHaveBeenCalled();
    expect(client.getObjectSource).not.toHaveBeenCalledWith(sourceUrl, { version: 'inactive' });
    expect(client.getObjectSource).toHaveBeenCalledWith(sourceUrl, { version: 'workingArea' });
    expect((client.setObjectSource as jest.Mock).mock.calls.some(call =>
      call[0] === '/sap/bc/adt/programs/programs/zprog/source/main' && String(call[1]).includes('hello'))).toBe(true);
  });

  it('stages and activates a batch only when explicitly requested, then verifies each source', async () => {
    const { workflow, client } = harness();
    const activateBatch = jest.fn(async (references: Parameters<NonNullable<RepositoryImportAdtClient['activateBatch']>>[0]) => {
      for (const ref of references) await client.activate({ 'adtcore:objectUrl': ref['adtcore:uri'], ...ref });
      return { success: true, messages: [] };
    });
    Object.assign(client, { activateBatch });
    const zipBase64 = base64Zip([...progOnlyZipEntries(), { path: 'zsecond.prog.abap', text: 'REPORT zsecond.' }]);
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64, activationMode: 'batch' }) as any;
    expect(preview.plan.activationMode).toBe('batch');
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).resolves.toMatchObject({ status: 'success', applied: 2 });
    expect(activateBatch).toHaveBeenCalledTimes(1);
    expect(activateBatch.mock.calls[0][0]).toHaveLength(2);
    expect(client.getObjectSource).toHaveBeenCalledWith('/sap/bc/adt/programs/programs/zprog/source/main', { version: 'workingArea' });
    expect(client.getObjectSource).toHaveBeenCalledWith('/sap/bc/adt/programs/programs/zsecond/source/main', { version: 'workingArea' });
  });

  it('reports structured batch activation errors while retaining unknown individual outcomes', async () => {
    const { workflow, client } = harness();
    const activateBatch = jest.fn().mockResolvedValue({
      success: false, messages: [{ type: 'E', shortText: 'Invalid statement', objDescr: 'ZPROG', line: 3 }]
    });
    Object.assign(client, { activateBatch });
    const zipBase64 = base64Zip([...progOnlyZipEntries(), { path: 'zsecond.prog.abap', text: 'REPORT zsecond.' }]);
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64, activationMode: 'batch' }) as any;
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({
      code: 'ACTIVATION_FAILED', details: {
        activation: { messages: [{ type: 'E', shortText: 'Invalid statement', objDescr: 'ZPROG', line: 3 }] },
        plan: { status: 'OUTCOME_UNKNOWN', primaryError: { code: 'ACTIVATION_FAILED' } }
      }
    });
    expect(activateBatch).toHaveBeenCalledTimes(1);
  });

  it('fails fast with STATE_DRIFT when an update target changed after preview (no write issued)', async () => {
    const existing = {
      '/sap/bc/adt/programs/programs/zprog': {
        adtType: 'PROG/P', activated: true,
        sources: { '/sap/bc/adt/programs/programs/zprog/source/main': "REPORT zprog.\nWRITE: 'old'." }
      }
    };
    const { workflow, objects } = harness({ initial: existing });
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    // preview 之后目标被他人改动
    objects['/sap/bc/adt/programs/programs/zprog'].sources['/sap/bc/adt/programs/programs/zprog/source/main'] = "REPORT zprog.\nWRITE: 'someone-else'.";
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    const view = workflow.status(preview.plan.importPlanId);
    expect(view.status).toBe('FAILED');
    expect(view.outcomes?.[0]).toMatchObject({ objectName: 'ZPROG', result: 'FAILED' });
  });

  it('terminates OUTCOME_UNKNOWN when a source write fails after being sent', async () => {
    const { workflow, injectWriteFailure, client } = harness();
    const sourceUrl = '/sap/bc/adt/programs/programs/zprog/source/main';
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    sourceCache.set(sourceUrl, '* cached source');
    injectWriteFailure(sourceUrl);
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(sourceCache.get(sourceUrl)).toBeUndefined();
    const view = workflow.status(preview.plan.importPlanId);
    expect(view.status).toBe('OUTCOME_UNKNOWN');
    expect(view.outcomes?.[0]).toMatchObject({ objectName: 'ZPROG', result: 'UNKNOWN' });
    expect(client.activate).not.toHaveBeenCalled();
  });

  it('fails deterministically on activation errors and still releases the lock', async () => {
    const { workflow, client, injectActivationFailure } = harness();
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    injectActivationFailure('/sap/bc/adt/programs/programs/zprog');
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'ACTIVATION_FAILED' });
    const view = workflow.status(preview.plan.importPlanId);
    expect(view.status).toBe('FAILED');
    expect(view.primaryError?.message).toContain('ZPROG');
    expect(client.unLock).toHaveBeenCalledTimes(1);
  });

  it('enforces single consumption, expiry, unknown plans, and context binding', async () => {
    const { workflow } = harness();
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    await workflow.applyConfirmed(preview.plan.importPlanId);
    await expect(workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(workflow.status(preview.plan.importPlanId).status).toBe('APPLIED');
    expect(() => workflow.status('no-such-plan')).toThrow(/does not exist/);

    // 过期：now 推进越过 TTL
    let clock = Date.now();
    const expiring = harness({ ttlMs: 1000, now: () => clock });
    const expiringPreview = await expiring.workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    clock += 2000;
    await expect(expiring.workflow.applyConfirmed(expiringPreview.plan.importPlanId)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });

    // 跨工作流（上下文一致但 plan 不在其存储）→ PLAN_NOT_FOUND
    const other = harness();
    await expect(other.workflow.applyConfirmed(preview.plan.importPlanId)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('records audit events across the lifecycle', async () => {
    const { workflow, audit } = harness();
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as { plan: Record<string, any> };
    await workflow.applyConfirmed(preview.plan.importPlanId);
    const eventTypes = audit.append.mock.calls.map(call => call[0].eventType);
    expect(eventTypes).toContain('REPO_IMPORT_PREVIEW_CREATED');
    expect(eventTypes).toContain('REPO_IMPORT_COMPLETED');
  });

  it('identifies unreadable ZIP files without leaking their absolute paths', async () => {
    const { workflow, client } = harness();
    const directory = mkdtempSync(join(tmpdir(), 'mcp-import-test-'));
    let error;
    try {
      error = await workflow.preview({ packageName: '$IMPORT', zipPath: join(directory, 'customer-secret.zip') }).catch(value => value);
    } finally {
      rmdirSync(directory);
    }
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', stage: 'ZIP_READ', details: {
      diagnostic: { category: 'FILE_NOT_FOUND', backendCode: 'ENOENT' }
    } });
    expect(JSON.stringify(error.toResponse())).not.toContain('customer-secret');
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('identifies malformed ZIPs before making SAP calls', async () => {
    const { workflow, client } = harness();
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: Buffer.from('broken ZIP').toString('base64') }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'ZIP_PARSE' });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('rejects a ZIP entry whose expanded length differs from its central directory', async () => {
    const { workflow, client } = harness();
    const zip = writeZipStoredEntries([{ path: 'zprog.prog.abap', text: 'REPORT zprog.' }]);
    const centralOffset = zip.readUInt32LE(zip.length - 6);
    zip.writeUInt32LE(1, centralOffset + 24);
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: zip.toString('base64') }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'ZIP_PARSE', details: {
        diagnostic: { entryPath: 'zprog.prog.abap', reason: 'uncompressed size mismatch' }
      } });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('rejects non-UTF-8 source before reading SAP so the planned text matches the file hash', async () => {
    const { workflow, client } = harness();
    const path = 'zprog.prog.abap';
    const zip = writeZipStoredEntries([{ path, text: 'REPORT zprog.' }]);
    zip[30 + Buffer.byteLength(path, 'utf8')] = 0xff;
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: zip.toString('base64') }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'PLAN_BUILD',
        message: expect.stringContaining('not losslessly readable as UTF-8') });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('reports the relative archive entry and decoding reason for an unreadable PROG entry', async () => {
    const { workflow, client } = harness();
    const zip = Buffer.from(base64Zip([{ path: 'src/ztest.prog.abap', text: 'REPORT ztest.' }]), 'base64');
    zip.writeUInt16LE(99, zip.readUInt32LE(zip.length - 6) + 10);
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: zip.toString('base64') }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'ZIP_PARSE', details: {
        diagnostic: { entryPath: 'src/ztest.prog.abap', reason: 'unsupported compression method 99' }
      } });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it.each([
    ['ENTRY_IDENTIFICATION', serialization, 'parseAbapGitOfflineEntries'],
    ['PLAN_BUILD', deploymentPlan, 'buildDeploymentPlan']
  ] as const)('preserves the first offline failure stage %s with sanitized diagnostics', async (stage, module, method) => {
    const { workflow, client } = harness();
    const stub = jest.spyOn(module as any, method).mockImplementationOnce(() => {
      throw new Error('Authorization: Bearer TOKEN C:\\private\\source.abap WRITE RAW_SOURCE.');
    });
    let error;
    try {
      error = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }).catch(value => value);
    } finally {
      stub.mockRestore();
    }
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', stage });
    expect(JSON.stringify(error.toResponse())).not.toMatch(/TOKEN|private|RAW_SOURCE/);
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it('reports metadata-only PROG input as an empty plan before reading SAP', async () => {
    const { workflow, client } = harness();
    await expect(workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip([
      { path: 'zprog.prog.xml', text: '<abapGit />' }
    ]) })).rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'PLAN_BUILD' });
    expect(client.searchObject).not.toHaveBeenCalled();
  });

  it.each([
    ['PACKAGE_SEARCH', 'searchObject'],
    ['PACKAGE_METADATA', 'readControlledPackage'],
    ['OBJECT_SEARCH', 'searchObject'],
    ['SOURCE_BASELINE', 'getObjectSource']
  ])('labels preview backend failures at %s and avoids leaking backend source', async (stage, method) => {
    const initial: MockObjectMap = stage === 'SOURCE_BASELINE' ? {
      '/sap/bc/adt/programs/programs/zprog': { adtType: 'PROG/P', activated: true, sources: {} }
    } : {};
    const { workflow, client, audit } = harness({ initial });
    const backendError = new Error('password=SECRET Bearer TOKEN C:\\private\\source.abap WRITE RAW_SOURCE.');
    const mock = client[method as keyof typeof client] as jest.Mock;
    if (stage === 'OBJECT_SEARCH') mock.mockImplementationOnce(async () => [
      { 'adtcore:name': '$IMPORT', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/$import' }
    ]);
    mock.mockRejectedValueOnce(backendError);
    const error = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }).catch(value => value);
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', stage });
    expect(JSON.stringify(error.toResponse())).not.toMatch(/SECRET|TOKEN|private|RAW_SOURCE/);
    if (stage === 'OBJECT_SEARCH' || stage === 'SOURCE_BASELINE') {
      expect(error.details.diagnostic.objectName).toBe('ZPROG');
    }
    expect(client.createImportShell).not.toHaveBeenCalled();
    expect(client.setObjectSource).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it.each([
    ['CTS_PREFLIGHT', new Error('No URI-Mapping defined for URI'), 'URI_MAPPING_MISSING'],
    ['CTS_PREFLIGHT', Object.assign(new Error('not authorized'), { status: 403 }), 'AUTHORIZATION_DENIED'],
    ['CTS_PREFLIGHT', Object.assign(new Error('request timeout'), { code: 'ETIMEDOUT' }), 'TIMEOUT'],
    ['CTS_DETAILS', Object.assign(new Error('request not found'), { status: 404 }), 'HTTP_ERROR'],
    ['CTS_VALIDATION', undefined, 'REQUEST_RELEASED'],
    ['CTS_VALIDATION', undefined, 'REQUEST_UNAVAILABLE']
  ])('retains existing-request checks and identifies the CTS failure stage (#%#)', async (stage, backendError, category) => {
    const { workflow, client } = harness();
    if (stage === 'CTS_PREFLIGHT') (client.transportInfo as jest.Mock).mockRejectedValueOnce(backendError);
    if (stage === 'CTS_DETAILS') (client.transportDetails as jest.Mock).mockRejectedValueOnce(backendError);
    if (category === 'REQUEST_RELEASED') (client.transportDetails as jest.Mock).mockResolvedValueOnce({ 'tm:status': 'R' });
    if (category === 'REQUEST_UNAVAILABLE') (client.transportInfo as jest.Mock).mockResolvedValueOnce({ ...importTransportInfo('/sap/bc/adt/programs/programs/zprog'), TRANSPORTS: [] });
    const error = await workflow.preview({
      packageName: 'Z001', transportRequest: 'S4DK900109', zipBase64: base64Zip(progOnlyZipEntries())
    }).catch(value => value);
    expect(error).toMatchObject({ code: 'TRANSPORT_INVALID', stage, details: {
      diagnostic: { category, existingRequestValidation: 'REQUIRED', compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW' }
    } });
    expect(error.message).toContain('SE09/SE10');
    expect(error.message).toContain('An existing request still requires');
    expect(client.createImportShell).not.toHaveBeenCalled();
    expect(client.setObjectSource).not.toHaveBeenCalled();
    expect(client.readControlledPackage).not.toHaveBeenCalled();
    if (stage === 'CTS_PREFLIGHT') expect(client.transportDetails).not.toHaveBeenCalled();
  });

  it('previews existing PROG updates without requesting shell identity metadata', async () => {
    const { workflow, client } = harness({ initial: {
      '/sap/bc/adt/programs/programs/zprog': {
        adtType: 'PROG/P', activated: true,
        sources: { '/sap/bc/adt/programs/programs/zprog/source/main': 'REPORT zprog.' }
      }
    } });
    (client.readControlledPackage as jest.Mock).mockRejectedValue(new Error('metadata endpoint unavailable'));
    const preview = await workflow.preview({ packageName: '$IMPORT', zipBase64: base64Zip(progOnlyZipEntries()) }) as any;
    expect(preview.plan.objects[0]).toMatchObject({ objectType: 'PROG', action: 'update' });
    expect(preview.plan.identity).toBeUndefined();
    expect(client.readControlledPackage).not.toHaveBeenCalled();
    expect(client.createImportShell).not.toHaveBeenCalled();
  });

  it.each([
    { existing: false, transportable: false },
    { existing: true, transportable: false },
    { existing: false, transportable: true },
    { existing: true, transportable: true }
  ])('freezes the same 4,044-line PROG plan for inline and file inputs, existing=$existing transportable=$transportable', async ({ existing, transportable }) => {
    const source = ['REPORT zprog.', ...Array.from({ length: 4043 }, (_, line) => `WRITE / '中文第 ${line + 2} 行'.`)].join('\n');
    const zip = writeZipStoredEntries([{ path: 'src/zprog.prog.abap', text: source }]);
    const initial: MockObjectMap = existing ? {
      '/sap/bc/adt/programs/programs/zprog': { adtType: 'PROG/P', activated: true, sources: {
        '/sap/bc/adt/programs/programs/zprog/source/main': 'REPORT zprog.'
      } }
    } : {};
    const { workflow, client } = harness({ initial });
    if (existing && transportable) {
      const evidence = transportEvidenceFixture({ request: 'S4DK900109', task: 'S4DK900110', objectName: 'ZPROG', packageName: 'Z001' });
      const query = evidence.query.getMockImplementation()!;
      evidence.query.mockImplementation(async sql => {
        const result = await query(sql);
        if (/FROM e071 WHERE pgmid = 'LIMU'/.test(sql)) result.values = [];
        return result;
      });
      Object.assign(client, { runQuery: evidence.query });
    }
    const target = transportable ? { packageName: 'Z001', transportRequest: 'S4DK900109' } : { packageName: '$IMPORT' };
    const inline = await workflow.preview({ ...target, zipBase64: zip.toString('base64') }) as any;
    const directory = mkdtempSync(join(tmpdir(), 'mcp-import-test-'));
    const zipPath = join(directory, 'customer-secret.zip');
    let file: any;
    try {
      writeFileSync(zipPath, zip);
      file = await workflow.preview({ ...target, zipPath });
    } finally {
      rmSync(zipPath, { force: true });
      rmdirSync(directory);
    }
    expect(file.plan.objects).toEqual(inline.plan.objects);
    expect(file.plan.source.zipSha256).toBe(inline.plan.source.zipSha256);
    expect(file.plan.objects[0]).toMatchObject({ objectType: 'PROG', objectName: 'ZPROG', action: existing ? 'update' : 'create' });
    expect(file.plan.objects[0].parts[0].bytes).toBe(Buffer.byteLength(source));
    expect(file.plan.source.zipPath).toBeUndefined();
    expect(JSON.stringify(file)).not.toContain('customer-secret');
    expect(JSON.stringify(file)).not.toContain('中文第');
    if (transportable) {
      expect(client.transportInfo).toHaveBeenCalledTimes(2);
      expect(client.transportDetails).toHaveBeenCalledTimes(2);
    } else {
      expect(client.transportInfo).not.toHaveBeenCalled();
    }
    expect(client.createImportShell).not.toHaveBeenCalled();
  });
});
