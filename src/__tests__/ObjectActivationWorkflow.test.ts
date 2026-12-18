/**
 * 受控对象激活工作流测试（ObjectActivationWorkflow）。
 *
 * 覆盖点（全部 mock adtclient，绝不连接真实 SAP）：
 * - preview：只读收集候选（跳过 deleted 与 transport-only 条目）、生成 immutable
 *   plan（planId、上下文、payloadHash、TTL）、可选 objectNames 过滤、
 *   无候选/超上限/未知字段的边界行为；preview 阶段绝不调用 activate。
 * - apply：确认后精确调用 activate 一次；重复 apply、未知 plan、过期 plan 拒绝。
 * - 激活异常或 success=false：plan 置 UNKNOWN_OUTCOME 并停止，绝不重试。
 */
import { SafetyPolicy } from '../safe/SafetyPolicy';
import { ObjectActivationPlanStore } from '../safe/ObjectActivationPlanStore';
import { ObjectActivationWorkflow } from '../safe/ObjectActivationWorkflow';
import type { InactiveObjectRecord } from '../adt/index.js';
import type { PreviewObjectActivationInput } from '../safe/objectActivationTypes.js';
import { inactiveObjects, InactiveObjectFeedDecodeError } from '../adt/api/activate';
import { objectStructure } from '../adt/api/objectstructure';
import { SafeAbapError } from '../safe/errors';
import type { AdtHTTP } from '../adt/AdtHTTP';
import { syntheticInactiveObjectsXml } from './fixtures/inactiveObjects';
import { SafeActivationHandlers } from '../handlers/SafeActivationHandlers';
import { parseOfflineActivation } from './fixtures/activation';

/**
 * preview 并收窄类型：只有 status='preview' 才返回 plan 视图，
 * no_inactive_objects 分支由专门用例断言。
 */
async function expectPreview(workflow: ObjectActivationWorkflow, input: PreviewObjectActivationInput = {}) {
  const result = await workflow.preview(input);
  if (result.status !== 'preview') throw new Error(`Expected a preview plan but got ${result.status}`);
  return result;
}

/**
 * 构造 inactiveObjects 的 mock 返回：
 * 两个可激活候选 + 一个 deleted 条目 + 一个纯 transport 条目（均应被跳过）。
 */
function inactiveRecords(): InactiveObjectRecord[] {
  return [
    {
      object: {
        'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha',
        'adtcore:type': 'CLAS/OC',
        'adtcore:name': 'ZCL_ALPHA',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg',
        user: 'DEVUSER',
        deleted: false
      }
    },
    {
      object: {
        'adtcore:uri': '/sap/bc/adt/programs/programs/zprog_beta',
        'adtcore:type': 'PROG/P',
        'adtcore:name': 'ZPROG_BETA',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg',
        user: 'DEVUSER',
        deleted: false
      }
    },
    {
      object: {
        'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_deleted',
        'adtcore:type': 'CLAS/OC',
        'adtcore:name': 'ZCL_DELETED',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg',
        user: 'DEVUSER',
        deleted: true
      }
    },
    {
      transport: {
        'adtcore:uri': '/sap/bc/adt/transport',
        'adtcore:type': 'TRKORR',
        'adtcore:name': 'S4HK900009',
        'adtcore:parentUri': '/sap/bc/adt/transport',
        user: 'DEVUSER',
        deleted: false
      }
    }
  ];
}

function classTree(): InactiveObjectRecord[] {
  const root = inactiveRecords()[0];
  const uri = root.object!['adtcore:uri'];
  const include = (name: string, suffix: string, parent = uri): InactiveObjectRecord => ({
    object: {
      ...root.object!,
      'adtcore:name': name,
      'adtcore:type': 'CLAS/OC',
      'adtcore:uri': `${uri}/${suffix}`,
      'adtcore:parentUri': parent
    }
  });
  return [
    root,
    include('ZCL_ALPHA_DEFINITIONS', 'includes/definitions'),
    include('ZCL_ALPHA_IMPLEMENTATIONS', 'includes/implementations'),
    include('ZCL_ALPHA_METHOD', 'methods/run', `${uri}/includes/implementations`)
  ];
}

function classIncludeWithoutParent() {
  const root = inactiveRecords()[0].object!;
  const parentUri = root['adtcore:uri'];
  const include = { ...root,
    'adtcore:uri': parentUri + '/includes/definitions',
    'adtcore:type': 'CLAS/OCN/definitions',
    'adtcore:parentUri': ''
  };
  const childXml = '<class:include class:includeType="definitions" adtcore:name="ZCL_ALPHA" adtcore:type="CLAS/OCN/definitions" abapsource:sourceUri="./includes/definitions"/>';
  const structureXml = '<class:abapClass xmlns:class="http://www.sap.com/adt/oo/classes" xmlns:adtcore="http://www.sap.com/adt/core"'
    + ' xmlns:abapsource="http://www.sap.com/adt/abapsource" class:visibility="public" adtcore:name="ZCL_ALPHA" adtcore:type="CLAS/OC">'
    + childXml + '</class:abapClass>';
  const request = jest.fn().mockResolvedValue({ body: structureXml });
  const readStructure = (uri: string, version: 'inactive') => objectStructure({ request } as unknown as AdtHTTP, uri, version);
  return { include, parentUri, childXml, structureXml, request, readStructure,
    searchObject: jest.fn().mockResolvedValue([root]) };
}

/** ADT activate 的成功响应样例。 */
const activationSuccess = {
  success: true,
  messages: [
    { objDescr: 'ZCL_ALPHA', type: 'S', line: 0, href: '/sap/bc/adt/oo/classes/zcl_alpha', forceSupported: false, shortText: 'Object activated' }
  ],
  inactive: []
};

function setup(overrides: Record<string, unknown> = {}, ttlMs = 60_000) {
  // 可变时钟：过期测试通过推进 clock.now 模拟 TTL 超时
  const clock = { now: 1_000 };
  const policy = new SafetyPolicy({
    sapUrl: 'https://dev.example.test', sapClient: '100', sapUser: 'DEVUSER', systemRole: 'DEV',
    allowedHosts: 'dev.example.test', allowedClients: '100', allowedNamespaces: 'Z',
    auditPath: 'C:\\audit', toolProfile: 'development-workbench'
  });
  const client = {
    inactiveObjects: jest.fn().mockResolvedValue(inactiveRecords()),
    activate: jest.fn(),
    ...overrides
  };
  if (!overrides.activate) {
    client.activate.mockImplementation(async () => {
      client.inactiveObjects.mockResolvedValue([]);
      return activationSuccess;
    });
  }
  const auditEvents: Record<string, unknown>[] = [];
  const audit = { append: jest.fn(async event => { auditEvents.push(event); }) };
  const store = new ObjectActivationPlanStore(ttlMs, () => clock.now, () => 'activation-1');
  const workflow = new ObjectActivationWorkflow(client as never, policy, store, audit);
  const workflow751 = new ObjectActivationWorkflow(client as never, policy, store, audit, async () => 751);
  return { workflow, workflow751, client, auditEvents, store, policy, clock };
}

/** 与 ED1 V-02 原始 7.51 feed 对应的条目形状：空 owner 根、members 带 linked CTS 任务。 */
function legacyClassTree(): InactiveObjectRecord[] {
  const rootUri = '/sap/bc/adt/oo/classes/zed1v02d';
  const requestUri = '/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925379';
  const taskUri = '/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925380';
  const task = {
    'adtcore:uri': taskUri, 'adtcore:type': '/RQ', 'adtcore:name': 'ED1K925380',
    'adtcore:parentUri': requestUri, 'adtcore:description': 'MCP DDIC handler ZCL_MCP_DDIC_HANDLER'
  };
  const transport = { ...task, user: 'DEVUSER', deleted: false, linked: true };
  const object = (uri: string, type: string, parentUri?: string): InactiveObjectRecord['object'] => ({
    'adtcore:uri': uri, 'adtcore:type': type, 'adtcore:name': 'ZED1V02D', 'adtcore:parentUri': parentUri ?? '',
    user: '', deleted: false
  });
  const member = (uri: string, type: string): InactiveObjectRecord => ({ object: object(uri, type, rootUri), transport });
  return [
    { object: object(rootUri, 'CLAS/OC') },
    member(`${rootUri}/includes/definitions`, 'CLAS/OCN/definitions'),
    member(`${rootUri}/includes/implementations`, 'CLAS/OCN/implementations'),
    member(`${rootUri}/includes/macros`, 'CLAS/OCN/macros'),
    member(`${rootUri}/includes/testclasses`, 'CLAS/OCN/testclasses'),
    member(`${rootUri}/source/main#type=CLAS%2FOSI;name=ZED1V02D`, 'CLAS/OSI'),
    member(`${rootUri}/source/main#type=CLAS%2FOSO;name=ZED1V02D`, 'CLAS/OSO'),
    member(`${rootUri}/source/main#type=CLAS%2FOSU;name=ZED1V02D`, 'CLAS/OSU')
  ];
}

describe('ObjectActivationWorkflow', () => {
  async function ed1MethodRecords() {
    // Minimal V-02 feed shape, with only the SAP user anonymized.
    const body = `<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/abapxml/inactiveCtsObjects" xmlns:adtcore="http://www.sap.com/adt/core">
      <ioc:entry><ioc:object ioc:user="DEVUSER" ioc:deleted="false">
        <ioc:ref adtcore:uri="/sap/bc/adt/oo/classes/zed1v04n" adtcore:type="CLAS/OC" adtcore:name="ZED1V04N"/>
      </ioc:object><ioc:transport/></ioc:entry>
      <ioc:entry><ioc:object ioc:user="DEVUSER" ioc:deleted="false">
        <ioc:ref adtcore:uri="/sap/bc/adt/oo/classes/zed1v04n/source/main#type=CLAS%2FOM;name=HELLO"
          adtcore:type="CLAS/OM/public" adtcore:name="ZED1V04N                      HELLO" adtcore:parentUri="/sap/bc/adt/oo/classes/zed1v04n"/>
      </ioc:object><ioc:transport ioc:user="DEVUSER" ioc:linked="true">
        <ioc:ref adtcore:uri="/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925380" adtcore:type="/RQ"
          adtcore:name="ED1K925380" adtcore:parentUri="/sap/bc/adt/vit/wb/object_type/%20%20%20%20rq/object_name/ED1K925379"/>
      </ioc:transport></ioc:entry>
    </ioc:inactiveObjects>`;
    return inactiveObjects({ request: jest.fn().mockResolvedValue({ body }) } as unknown as AdtHTTP);
  }

  it('activates only the class root from the actual V02 public-method feed', async () => {
    const records = await ed1MethodRecords();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const preview = await expectPreview(test.workflow751, { objectNames: ['ZED1V04N'], objectType: 'CLAS/OC' });
    expect(preview.plan.objects).toHaveLength(1);
    await test.workflow751.apply('activation-1');
    expect(test.client.activate).toHaveBeenCalledWith([{
      'adtcore:uri': '/sap/bc/adt/oo/classes/zed1v04n', 'adtcore:type': 'CLAS/OC',
      'adtcore:name': 'ZED1V04N', 'adtcore:parentUri': ''
    }], false);
  });

  it.each(['name', 'fragment', 'owner', 'type'])('excludes the whole 751 class on invalid method %s evidence', async change => {
    const records = await ed1MethodRecords();
    const member = records.find(record => record.object?.['adtcore:type'] === 'CLAS/OM/public')!.object!;
    if (change === 'name') member['adtcore:name'] = 'ZOTHER'.padEnd(30) + 'HELLO';
    if (change === 'fragment') member['adtcore:uri'] += ';other=1';
    if (change === 'owner') member.user = 'OTHER';
    if (change === 'type') member['adtcore:type'] = 'CLAS/OM/unknown';
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    await expect(test.workflow751.preview({ objectNames: ['ZED1V04N'], objectType: 'CLAS/OC' }))
      .resolves.toMatchObject({ status: 'no_inactive_objects' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('checks the actual method fragment for drift before activation', async () => {
    const records = await ed1MethodRecords();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    await expectPreview(test.workflow751, { objectNames: ['ZED1V04N'], objectType: 'CLAS/OC' });
    const changed = structuredClone(records);
    changed.find(record => record.object?.['adtcore:type'] === 'CLAS/OM/public')!.object!['adtcore:uri'] += ';changed=1';
    test.client.inactiveObjects.mockResolvedValue(changed);
    await expect(test.workflow751.apply('activation-1')).rejects.toMatchObject({ code: 'STATE_DRIFT' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('keeps fragment-bearing method references excluded outside the 751 branch', async () => {
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(await ed1MethodRecords()) });
    await expect(test.workflow.preview({ objectNames: ['ZED1V04N'], objectType: 'CLAS/OC' }))
      .resolves.toMatchObject({ status: 'no_inactive_objects' });
  });

  it.each(['E', 'A', 'X'])('records a single-object %s checklist failure consistently and consumes its plan', async severity => {
    const test = setup({ activate: jest.fn().mockResolvedValue({ success: false,
      messages: [{ type: severity, shortText: 'Object activation failed' }], inactive: [] }) });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'ACTIVATION_FAILED',
      details: { plan: { status: 'ACTIVATION_FAILED', primaryError: { code: 'ACTIVATION_FAILED' } } } });
    const plan = test.store.get('activation-1');
    expect(plan.payload).toBeUndefined();
    expect(plan.terminalAt).toBeDefined();
    expect(plan.stages.at(-1)).toMatchObject({ stage: 'EXECUTE', success: false });
    expect(test.auditEvents.at(-1)).toMatchObject({ eventType: 'OBJECT_ACTIVATION_FAILED', success: false, unknownOutcome: false });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('classifies a preaudit inactive feed without inventing checklist errors', async () => {
    const test = setup({ activate: jest.fn(() => parseOfflineActivation(syntheticInactiveObjectsXml)) });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME',
      details: { diagnostic: { category: 'PREAUDIT_INACTIVE_FEED' }, plan: { status: 'UNKNOWN_OUTCOME', result: { messages: [] } } } });
  });
  it('previews from inactive objects only, freezes a bounded plan, and never activates during preview', async () => {
    const test = setup();
    const result = await expectPreview(test.workflow);

    expect(result).toMatchObject({
      status: 'preview',
      confirmationRequired: true,
      plan: {
        activationPlanId: 'activation-1',
        status: 'PREVIEWED',
        systemHost: 'dev.example.test',
        client: '100',
        systemRole: 'DEV',
        toolProfile: 'development-workbench'
      }
    });
    // deleted 与 transport-only 条目被跳过，只保留两个可激活候选
    expect(result.plan.objects.map(object => object.objectName)).toEqual(['ZCL_ALPHA', 'ZPROG_BETA']);
    expect(result.plan.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    // TTL 冻结进 plan：expiresAt - createdAt = 60s
    expect(Date.parse(result.plan.expiresAt) - Date.parse(result.plan.createdAt)).toBe(60_000);
    // preview 是纯只读：activate 绝不被调用
    expect(test.client.activate).not.toHaveBeenCalled();
    expect(test.auditEvents.map(event => event.eventType)).toEqual(['OBJECT_ACTIVATION_PREVIEW_CREATED']);
  });

  it('applies a confirmed plan exactly once with the frozen ADT references', async () => {
    const test = setup();
    await test.workflow.preview({});

    const result = await test.workflow.apply('activation-1');

    // activate 收到的是 preview 冻结的精确 ADT 引用集合，不是调用方输入
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.client.activate).toHaveBeenCalledWith([
      {
        'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha',
        'adtcore:type': 'CLAS/OC',
        'adtcore:name': 'ZCL_ALPHA',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg'
      },
      {
        'adtcore:uri': '/sap/bc/adt/programs/programs/zprog_beta',
        'adtcore:type': 'PROG/P',
        'adtcore:name': 'ZPROG_BETA',
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg'
      }
    ], true);
    expect(result).toMatchObject({
      status: 'success',
      plan: {
        status: 'SUCCEEDED',
        result: { kind: 'OBJECT_ACTIVATION', success: true, messageCount: 1, remainingInactiveCount: 0 }
      }
    });
    expect(test.auditEvents.map(event => event.eventType)).toEqual([
      'OBJECT_ACTIVATION_PREVIEW_CREATED', 'OBJECT_ACTIVATION_CONFIRMED', 'OBJECT_ACTIVATION_COMPLETED'
    ]);
    // 单次语义：成功后的 plan 拒绝再次 apply
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('honors an explicit objectNames filter when freezing the plan', async () => {
    const test = setup();
    const result = await expectPreview(test.workflow, { objectNames: ['zcl_alpha'] });

    expect(result.plan.objects.map(object => object.objectName)).toEqual(['ZCL_ALPHA']);
    await test.workflow.apply('activation-1');
    expect(test.client.activate).toHaveBeenCalledWith([expect.objectContaining({
      'adtcore:name': 'ZCL_ALPHA'
    })], true);
  });

  it('activates the complete evidenced class tree, preserves reference spelling, and ignores package siblings', async () => {
    const records = classTree();
    records[1].object!['adtcore:parentUri'] = records[1].object!['adtcore:parentUri'].toUpperCase();
    const unrelated = inactiveRecords()[1];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([...records, unrelated]) });
    const result = await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });

    expect(result.plan.objects.map(object => object.objectName)).toEqual([
      'ZCL_ALPHA', 'ZCL_ALPHA_DEFINITIONS', 'ZCL_ALPHA_IMPLEMENTATIONS', 'ZCL_ALPHA_METHOD'
    ]);
    const payload = test.store.get('activation-1').payload!;
    expect(payload.objects[1]['adtcore:parentUri']).toBe(records[1].object!['adtcore:parentUri']);
    expect(payload.targets).toEqual([{
      objectName: 'ZCL_ALPHA', objectType: 'CLAS/OC', objectUri: records[0].object!['adtcore:uri']
    }]);
    const applied = await test.workflow.apply('activation-1');
    expect(applied).toMatchObject({ plan: { status: 'SUCCEEDED', result: { verification: 'inactive-feed-clear' } } });
    expect(test.client.activate).toHaveBeenCalledWith(payload.objects, true);
    expect(test.client.inactiveObjects).toHaveBeenCalledTimes(3);
  });

  it('selects the verified 751 class root with linked task evidence and freezes the complete feed scope', async () => {
    const records = legacyClassTree();
    const searchObject = jest.fn().mockResolvedValue([{
      'adtcore:name': 'ZED1V02D', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': records[0].object!['adtcore:uri']
    }]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    const result = await expectPreview(test.workflow751, { objectNames: ['ZED1V02D'], objectType: 'CLAS/OC' });

    expect(result.plan.objects).toEqual([expect.objectContaining({
      objectType: 'CLAS/OC', objectName: 'ZED1V02D', objectUri: records[0].object!['adtcore:uri'], user: 'DEVUSER'
    })]);
    expect(result.diagnostics).toMatchObject({
      candidateCount: 1, excludedCount: 0, targetIssues: [],
      excludedObjects: []
    });
    const payload = test.store.get('activation-1').payload!;
    expect(payload.preauditRequested).toBe(false);
    expect(payload.legacyClassRoots).toBe(true);
    expect(Object.keys(payload.legacyClassScopeHashes!)).toHaveLength(1);
    expect(payload.legacyClassScopeHashes![Object.keys(payload.legacyClassScopeHashes!)[0]]).toMatch(/^[0-9a-f]{64}$/);

    await test.workflow751.apply('activation-1');
    expect(test.client.activate).toHaveBeenCalledWith([expect.objectContaining({
      'adtcore:uri': records[0].object!['adtcore:uri'], 'adtcore:type': 'CLAS/OC', 'adtcore:name': 'ZED1V02D', 'adtcore:parentUri': ''
    })], false);
    expect(test.client.inactiveObjects).toHaveBeenCalledTimes(3);
  });

  it('rejects a 751 class target with incomplete task evidence, malformed members, or a plain preaudit request', async () => {
    const records = legacyClassTree();
    delete (records[1].transport! as Partial<NonNullable<InactiveObjectRecord['transport']>>)['adtcore:parentUri'];
    const searchObject = jest.fn().mockResolvedValue([{
      'adtcore:name': 'ZED1V02D', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': records[0].object!['adtcore:uri']
    }]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    await expect(test.workflow751.preview({ objectNames: ['ZED1V02D'], objectType: 'CLAS/OC' })).resolves.toMatchObject({
      status: 'no_inactive_objects', diagnostics: { targetIssues: [{ code: 'INCOMPLETE_OBJECT_TREE' }] }
    });

    const plainRequest = setup({ inactiveObjects: jest.fn().mockResolvedValue(legacyClassTree()), searchObject });
    await expect(plainRequest.workflow751.preview({ objectNames: ['ZED1V02D'], objectType: 'CLAS/OC', preauditRequested: true }))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED', stage: 'PREVIEW' });
    expect(plainRequest.client.activate).not.toHaveBeenCalled();
  });

  it('treats ownership, task chain, member shape, and extra member changes as 751 scope drift', async () => {
    const records = legacyClassTree();
    const searchObject = jest.fn().mockResolvedValue([{
      'adtcore:name': 'ZED1V02D', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': records[0].object!['adtcore:uri']
    }]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    await expectPreview(test.workflow751, { objectNames: ['ZED1V02D'], objectType: 'CLAS/OC' });

    const current = structuredClone(records);
    current[1].transport!.linked = false;
    test.client.inactiveObjects.mockResolvedValue(current);
    await expect(test.workflow751.apply('activation-1')).rejects.toMatchObject({ code: 'STATE_DRIFT', stage: 'DRIFT_CHECK' });
    expect(test.client.activate).not.toHaveBeenCalled();
    expect(test.workflow751.status('activation-1')).toMatchObject({ status: 'FAILED', primaryError: { stage: 'DRIFT_CHECK' } });
  });

  it('discovers an exact repository root absent from the feed while requiring inactive owned child references', async () => {
    const records = classTree().slice(1);
    const searchObject = jest.fn().mockResolvedValue([
      { 'adtcore:name': 'ZCL_ALPHA_OTHER', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha_other' },
      { 'adtcore:name': 'ZCL_ALPHA', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': '/sap/bc/adt/oo/classes/ZCL_ALPHA' }
    ]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    const result = await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/OC' });
    expect(searchObject).toHaveBeenCalledWith('ZCL_ALPHA', 'CLAS/OC', 100);
    expect(result.plan.objects.map(object => object.objectName)).toEqual(records.map(record => record.object!['adtcore:name']));
    await test.workflow.apply('activation-1');
    const submitted = test.client.activate.mock.calls[0][0];
    expect(submitted).toHaveLength(3);
    expect(submitted.some((object: Record<string, string>) => object['adtcore:uri'].endsWith('/ZCL_ALPHA'))).toBe(false);
  });

  it('never converts a repository search hit into inactive or ownership evidence', async () => {
    const searchObject = jest.fn().mockResolvedValue([{
      'adtcore:name': 'ZCL_ALPHA', 'adtcore:type': 'CLAS/OC', 'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha'
    }]);
    const empty = setup({ inactiveObjects: jest.fn().mockResolvedValue([]), searchObject });
    expect(await empty.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: { targetIssues: [{ code: 'INACTIVE_EVIDENCE_MISSING' }] }
    });
    const records = classTree();
    delete (records[1].object as any).user;
    const unattributed = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    expect(await unattributed.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: {
        excludedObjects: [{ reasons: [{ code: 'OWNER_UNKNOWN', message: expect.any(String) }] }],
        targetIssues: [{ code: 'INCOMPLETE_OBJECT_TREE' }]
      }
    });
    expect(unattributed.client.activate).not.toHaveBeenCalled();
  });

  it('refuses ambiguous same-name objects and permits an explicit exact ADT type', async () => {
    const root = inactiveRecords()[0];
    const program: InactiveObjectRecord = { object: {
      ...root.object!, 'adtcore:type': 'PROG/P', 'adtcore:uri': '/sap/bc/adt/programs/programs/zcl_alpha'
    } };
    const records = [root, program];
    const ambiguous = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    expect(await ambiguous.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).toMatchObject({
      status: 'no_inactive_objects', diagnostics: { targetIssues: [{ code: 'AMBIGUOUS_TARGET' }] }
    });
    const typed = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await expectPreview(typed.workflow, { objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/OC' });
    expect(result.plan.objects).toHaveLength(1);
    expect(result.plan.objects[0].objectType).toBe('CLAS/OC');
  });

  it('selects a report main reference only with an explicit parent relation and typed identity', async () => {
    const root = inactiveRecords()[1];
    const main: InactiveObjectRecord = { object: {
      ...root.object!,
      'adtcore:uri': `${root.object!['adtcore:uri']}/source/main`,
      'adtcore:parentUri': root.object!['adtcore:uri']
    } };
    const unrelated = { object: { ...main.object!, 'adtcore:uri': '/sap/bc/adt/programs/programs/zother/source/main', 'adtcore:parentUri': '/sap/bc/adt/programs/programs/zother' } };
    const searchObject = jest.fn().mockResolvedValue([root.object]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([main, unrelated]), searchObject });
    const preview = await expectPreview(test.workflow, { objectNames: ['ZPROG_BETA'], objectType: 'PROG/P' });
    expect(preview.plan.objects.map(object => object.objectUri)).toEqual([main.object!['adtcore:uri']]);
    await test.workflow.apply('activation-1');
    expect(test.client.activate.mock.calls[0][0]).toEqual([expect.objectContaining({ 'adtcore:uri': main.object!['adtcore:uri'] })]);
  });

  it.each(['owner', 'missingOwner', 'deleted', 'type', 'name', 'parent', 'missingTarget', 'newSibling', 'missingSibling', 'missingSiblingUri'])(
    'refuses %s drift before dispatch and terminates the stale plan',
    async change => {
      const records = classTree();
      const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
      await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
      const current = structuredClone(records);
      if (change === 'owner') current[1].object!.user = 'OTHERUSER';
      if (change === 'missingOwner') delete (current[1].object as any).user;
      if (change === 'deleted') current[1].object!.deleted = true;
      if (change === 'type') current[0].object!['adtcore:type'] = 'PROG/P';
      if (change === 'name') current[0].object!['adtcore:name'] = 'ZOTHER';
      if (change === 'parent') current[0].object!['adtcore:parentUri'] = '/sap/bc/adt/packages/zother';
      if (change === 'missingTarget') current.length = 0;
      if (change === 'missingSibling') current.splice(1, 1);
      if (change === 'newSibling') current.push({ object: {
        ...current[1].object!, 'adtcore:name': 'ZCL_ALPHA_NEW', 'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha/includes/new'
      } });
      if (change === 'missingSiblingUri') delete (current[1].object as any)['adtcore:uri'];
      test.client.inactiveObjects.mockResolvedValue(current);

      await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'STATE_DRIFT' });
      expect(test.client.activate).not.toHaveBeenCalled();
      expect(test.workflow.status('activation-1')).toMatchObject({ status: 'FAILED', primaryError: { stage: 'DRIFT_CHECK' } });
      await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    }
  );

  it('does not treat a changed unrelated package sibling as target drift', async () => {
    const root = inactiveRecords()[0];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([root]) });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    test.client.inactiveObjects.mockResolvedValue([root, inactiveRecords()[1]]);
    await expect(test.workflow.apply('activation-1')).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
  });

  it('fails before dispatch when the live feed cannot be read', async () => {
    const test = setup();
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    test.client.inactiveObjects.mockRejectedValue(new Error('unavailable'));
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(test.workflow.status('activation-1').status).toBe('FAILED');
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it.each([
    ['<broken>private-source', 'INVALID_XML'],
    ['<foreign>private-source</foreign>', 'INVALID_FEED_SCHEMA'],
    [syntheticInactiveObjectsXml.replace('<ioc:inactiveObjects ', '<ioc:inactiveObjects truncated="true" '), 'INCOMPLETE_FEED']
  ])('returns real decode diagnostics through the preview entry (%#)', async (body, category) => {
    const http = { request: jest.fn().mockResolvedValue({ body }) };
    const test = setup({ inactiveObjects: jest.fn(() => inactiveObjects(http as unknown as AdtHTTP)) });
    const failure = await test.workflow.preview({}).catch(error => error);
    expect(failure).toBeInstanceOf(SafeAbapError);
    expect(failure.toResponse()).toMatchObject({ error: {
      code: 'VALIDATION_FAILED', stage: 'PREVIEW', details: { diagnostic: {
        stage: 'PREVIEW', operation: 'decodeInactiveObjects', category,
        endpoint: '/sap/bc/adt/activation/inactiveobjects'
      } }
    } });
    expect(JSON.stringify(failure.toResponse())).not.toContain('private-source');
    expect(test.client.activate).not.toHaveBeenCalled();
    expect(() => test.workflow.status('activation-1')).toThrow();
  });

  it('bounds and sanitizes feed read diagnostics while preserving status and safe backend codes', async () => {
    const error = Object.assign(new Error('password=secret ' + 'private-source'.repeat(5000)), {
      response: { status: 403, body: 'cookie=secret', data: { message: 'Authorization: secret' } }, code: 'arbitrary-secret'
    });
    const test = setup({ inactiveObjects: jest.fn().mockRejectedValue(error) });
    const failure = await test.workflow.preview({}).catch(error => error);
    expect(failure.details).toEqual({ diagnostic: {
      stage: 'PREVIEW', operation: 'readInactiveObjects', endpoint: '/sap/bc/adt/activation/inactiveobjects',
      category: 'AUTHORIZATION_DENIED', httpStatus: 403
    } });
    expect(JSON.stringify(failure.toResponse()).length).toBeLessThan(1500);
    expect(JSON.stringify(failure.toResponse())).not.toMatch(/secret|private-source/);
  });

  it.each(['read', 'decode'])('reports DRIFT_CHECK for a %s failure before dispatch', async kind => {
    const test = setup();
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    const failure = kind === 'decode'
      ? new InactiveObjectFeedDecodeError('INVALID_XML', 'Malformed XML')
      : Object.assign(new Error('timeout secret'), { code: 'ETIMEDOUT' });
    test.client.inactiveObjects.mockRejectedValue(failure);
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED', stage: 'DRIFT_CHECK', details: { diagnostic: {
        stage: 'DRIFT_CHECK', category: kind === 'decode' ? 'INVALID_XML' : 'TIMEOUT',
        endpoint: '/sap/bc/adt/activation/inactiveobjects'
      } }
    });
    expect(test.client.activate).not.toHaveBeenCalled();
    expect(test.workflow.status('activation-1')).toMatchObject({ status: 'FAILED', primaryError: { stage: 'DRIFT_CHECK' } });
  });

  it('preserves an underlying SafeAbapError during feed reads', async () => {
    const failure = new SafeAbapError('POLICY_DENIED', 'read-policy', 'Read denied.');
    const test = setup({ inactiveObjects: jest.fn().mockRejectedValue(failure) });
    await expect(test.workflow.preview({})).rejects.toBe(failure);
  });

  it.each(['read', 'decode', 'safe'])('keeps post-write %s failures unknown and exposes only workflow diagnostics', async kind => {
    const test = setup({ activate: jest.fn().mockResolvedValue(activationSuccess) });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    test.client.inactiveObjects.mockResolvedValueOnce(inactiveRecords());
    const failure = kind === 'decode' ? new InactiveObjectFeedDecodeError('INVALID_FEED_SCHEMA', 'Invalid schema')
      : kind === 'safe' ? new SafeAbapError('VALIDATION_FAILED', 'VERIFY', 'Failure', { secret: 'private-source', diagnostic: { secret: 'private-source' } })
        : Object.assign(new Error('private-source'), { code: 'ECONNRESET' });
    test.client.inactiveObjects.mockRejectedValue(failure);
    const result = await test.workflow.apply('activation-1').catch(error => error);
    expect(result).toMatchObject({ code: 'UNKNOWN_OUTCOME', stage: 'VERIFY', details: { plan: { status: 'UNKNOWN_OUTCOME' } } });
    if (kind === 'safe') expect(result.details).not.toHaveProperty('diagnostic');
    else expect(result.details.diagnostic).toMatchObject({ stage: 'VERIFY', category: kind === 'decode' ? 'INVALID_FEED_SCHEMA' : 'CONNECTION_INTERRUPTED' });
    expect(JSON.stringify(result.toResponse())).not.toContain('private-source');
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('consumes the plan before asynchronous drift checks so concurrent apply cannot dispatch twice', async () => {
    const test = setup();
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    const first = test.workflow.apply('activation-1');
    const second = test.workflow.apply('activation-1');
    await expect(second).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    await expect(first).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('refuses a truncated identity search and invalid objectType before creating a plan', async () => {
    const test = setup({ searchObject: jest.fn().mockResolvedValue(Array.from({ length: 100 }, () => inactiveRecords()[0].object)) });
    await expect(test.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).rejects.toMatchObject({ code: 'OBJECT_RESOLUTION_FAILED' });
    await expect(test.workflow.preview({ objectType: 'CLAS/OC' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(test.workflow.preview({ objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/*' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('fails closed on a deleted or owner-unknown sibling during exact preview', async () => {
    const records = classTree();
    records[1].object!.deleted = true;
    delete (records[2].object as any).user;
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await test.workflow.preview({ objectNames: ['ZCL_ALPHA'] });
    expect(result).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: {
        candidateCount: 0, excludedCount: 2,
        targetIssues: [{ objectName: 'ZCL_ALPHA', code: 'INCOMPLETE_OBJECT_TREE' }]
      }
    });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it.each(['residual', 'newSibling', 'readFailure'])('marks post-activation %s as UNKNOWN_OUTCOME without retry', async kind => {
    const records = classTree();
    const test = setup({
      inactiveObjects: jest.fn().mockResolvedValue(records),
      activate: jest.fn().mockResolvedValue(activationSuccess)
    });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    test.client.inactiveObjects.mockResolvedValueOnce(records);
    if (kind === 'readFailure') test.client.inactiveObjects.mockRejectedValue(new Error('malformed feed'));
    if (kind === 'newSibling') test.client.inactiveObjects.mockResolvedValue([{ object: {
      ...records[1].object!, 'adtcore:name': 'ZCL_ALPHA_NEW', 'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha/includes/new'
    } }]);
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' });
    expect(test.workflow.status('activation-1')).toMatchObject({ status: 'UNKNOWN_OUTCOME', primaryError: { stage: 'VERIFY' } });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('runs exact discovery, native confirmation, and verified activation through the normal handler entry', async () => {
    const records = classTree();
    const searchObject = jest.fn().mockResolvedValue([records[0].object]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), searchObject });
    test.clock.now = Date.now();
    const handlers = new SafeActivationHandlers(test.workflow, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'activate' } }),
      applyConfirmed: (id, mode) => test.workflow.apply(id, mode)
    });
    const preview = await handlers.handle('previewObjectActivation', { objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/OC' });
    expect(preview).toMatchObject({ structuredContent: { status: 'preview', plan: { objects: expect.any(Array) } } });
    expect(test.client.activate).not.toHaveBeenCalled();
    await expect(handlers.handle('applyObjectActivation', { activationPlanId: 'activation-1' }))
      .resolves.toMatchObject({ plan: { status: 'SUCCEEDED', result: { verification: 'inactive-feed-clear' } } });
    expect(test.client.activate.mock.calls[0][0]).toHaveLength(4);
    const status = await handlers.handle('getObjectActivationStatus', { activationPlanId: 'activation-1' });
    expect(status).toMatchObject({ structuredContent: { plan: { status: 'SUCCEEDED' } } });
  });

  it('previews and verifies typed current-user objects from placeholder XML through the handler', async () => {
    const body = syntheticInactiveObjectsXml
      .replace(/(<\/ioc:object>)(?!\s*<ioc:transport)/g, '$1<ioc:transport/>')
      .replace('<ioc:entry>\n    <ioc:transport', '<ioc:entry><ioc:object/>\n    <ioc:transport');
    const http = { request: jest.fn().mockResolvedValue({ body }) };
    const test = setup({
      inactiveObjects: jest.fn(() => inactiveObjects(http as unknown as AdtHTTP)),
      activate: jest.fn().mockImplementation(async () => {
        http.request.mockResolvedValue({ body: '<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/adt/activation/inactiveobjects"/>' });
        return activationSuccess;
      })
    });
    test.clock.now = Date.now();
    const handlers = new SafeActivationHandlers(test.workflow, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'activate' } }),
      applyConfirmed: (id, mode) => test.workflow.apply(id, mode)
    });
    const transport = await handlers.handle('previewObjectActivation', { objectNames: ['S4HK900009'] });
    expect(transport).toMatchObject({ structuredContent: {
      status: 'no_inactive_objects', diagnostics: { excludedObjects: [expect.objectContaining({ recordKind: 'transport', reasons: [{ code: 'TRANSPORT_ONLY', message: expect.any(String) }] })] }
    } });
    const preview = await handlers.handle('previewObjectActivation', { objectNames: ['ZPROG_OK'], objectType: 'PROG/P' });
    expect(preview).toMatchObject({ structuredContent: { status: 'preview', plan: { objects: [expect.objectContaining({ objectName: 'ZPROG_OK', objectType: 'PROG/P' })] } } });
    await expect(handlers.handle('applyObjectActivation', { activationPlanId: 'activation-1' }))
      .resolves.toMatchObject({ plan: { status: 'SUCCEEDED', result: { verification: 'inactive-feed-clear' } } });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.client.activate).toHaveBeenCalledWith([{
      'adtcore:name': 'ZPROG_OK', 'adtcore:type': 'PROG/P',
      'adtcore:uri': '/sap/bc/adt/programs/programs/zprog_ok', 'adtcore:parentUri': '/sap/bc/adt/packages/zpkg'
    }], true);
  });

  it('returns no_inactive_objects without creating a plan when nothing is inactive', async () => {
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([]) });
    const result = await test.workflow.preview({});

    expect(result).toMatchObject({ status: 'no_inactive_objects', confirmationRequired: false });
    // 没有创建任何 plan：查询未知 plan 应报 PLAN_NOT_FOUND
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('rejects partial explicit selection from raw XML and reports every directed exclusion', async () => {
    const http = { request: jest.fn().mockResolvedValue({ body: syntheticInactiveObjectsXml }) };
    const records = await inactiveObjects(http as unknown as AdtHTTP);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await test.workflow.preview({
      objectNames: [
        'ZPROG_OK', 'ZPROG_NO_PARENT', 'ZPROG_DELETED', 'ZPROG_FOREIGN',
        'ZPROG_NO_OWNER', 'S4HK900009', 'ZFG_ROOT', 'ZPROG_MISSING'
      ]
    });

    expect(result.status).toBe('no_inactive_objects');
    expect(result.diagnostics).toMatchObject({
      rawRecordCount: 8, matchingRecordCount: 8, candidateCount: 0,
      excludedCount: 5, notFoundObjectNames: ['ZPROG_MISSING'], truncated: false
    });
    const excluded = result.diagnostics!.excludedObjects;
    expect(excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectName: 'ZPROG_DELETED', reasons: [{ code: 'DELETED', message: expect.any(String) }] }),
      expect.objectContaining({ objectName: 'ZPROG_FOREIGN', reasons: [{ code: 'OWNER_MISMATCH', message: expect.any(String) }] }),
      expect.objectContaining({ objectName: 'ZPROG_NO_OWNER', reasons: [{ code: 'OWNER_UNKNOWN', message: expect.any(String) }] }),
      expect.objectContaining({ objectName: 'S4HK900009', recordKind: 'transport', reasons: [{ code: 'TRANSPORT_ONLY', message: expect.any(String) }] }),
      expect.objectContaining({ objectName: 'LZFG_ROOTTOP', reasons: expect.arrayContaining([
        { code: 'POLICY_DENIED', message: expect.any(String) }
      ]) })
    ]));
    expect(test.client.activate).not.toHaveBeenCalled();
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('explains an excluded target without claiming it was absent or creating a plan', async () => {
    const records = classTree();
    delete (records[1].object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await test.workflow.preview({ objectNames: ['ZCL_ALPHA'] });
    expect(result).toMatchObject({
      status: 'no_inactive_objects', confirmationRequired: false,
      diagnostics: {
        matchingRecordCount: 4, candidateCount: 0, excludedCount: 1, notFoundObjectNames: [],
        parentUri: { missingCount: 1, resolvedCount: 0, unresolvedCount: 1 },
        excludedObjects: [{
          objectName: 'ZCL_ALPHA_DEFINITIONS',
          reasons: [{ code: 'PARENT_URI_MISSING', message: expect.stringContaining('parentUri') }]
        }]
      }
    });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('freezes a missing Include parent only after read-only SAP class metadata proves its typed identity', async () => {
    const { include, parentUri, request, readStructure, searchObject } = classIncludeWithoutParent();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([{ object: include }]), objectStructure: readStructure, searchObject });
    const handlers = new SafeActivationHandlers(test.workflow, {
      supportsFormElicitation: () => false,
      elicitInput: jest.fn(),
      applyConfirmed: jest.fn()
    });
    const response = await handlers.handle('previewObjectActivation', { objectNames: ['ZCL_ALPHA'] });
    expect(response.structuredContent).toMatchObject({
      status: 'preview', diagnostics: { parentUri: { missingCount: 1, resolvedCount: 1, unresolvedCount: 0 } },
      plan: { objects: [{ objectName: 'ZCL_ALPHA', objectType: 'CLAS/OCN/DEFINITIONS', parentUri }] }
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(parentUri, { qs: { version: 'inactive' } });
    expect(include['adtcore:parentUri']).toBe('');
    expect(test.client.activate).not.toHaveBeenCalled();
    await expect(test.workflow.apply('activation-1')).resolves.toMatchObject({ status: 'success' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(test.client.activate).toHaveBeenCalledExactlyOnceWith([{
      'adtcore:uri': include['adtcore:uri'], 'adtcore:type': 'CLAS/OCN/DEFINITIONS',
      'adtcore:name': 'ZCL_ALPHA', 'adtcore:parentUri': parentUri
    }], true);
  });

  it.each(['root', 'name', 'type', 'uri', 'ambiguous', 'unavailable'])(
    'fails closed when missing Include parent evidence is %s', async evidence => {
      const { include, childXml, structureXml, request, readStructure, searchObject } = classIncludeWithoutParent();
      let xml = structureXml;
      if (evidence === 'root') xml = xml.replace('adtcore:name="ZCL_ALPHA"', 'adtcore:name="ZCL_OTHER"');
      if (evidence === 'name') xml = xml.replace(childXml, childXml.replace('ZCL_ALPHA', 'ZCL_OTHER'));
      if (evidence === 'type') xml = xml.replace('CLAS/OCN/definitions', 'CLAS/OCN/macros');
      if (evidence === 'uri') xml = xml.replace('./includes/definitions', '../zcl_other/includes/definitions');
      if (evidence === 'ambiguous') xml = xml.replace(childXml, childXml + childXml);
      if (evidence === 'unavailable') request.mockRejectedValue(new Error('Metadata unavailable.'));
      else request.mockResolvedValue({ body: xml });
      const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([{ object: include }]), objectStructure: readStructure, searchObject });
      await expect(test.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).resolves.toMatchObject({
        status: 'no_inactive_objects', diagnostics: {
          parentUri: { missingCount: 1, resolvedCount: 0, unresolvedCount: 1 },
          excludedObjects: [{ reasons: [{ code: 'PARENT_URI_MISSING' }] }],
          targetIssues: [{ code: 'INCOMPLETE_OBJECT_TREE' }]
        }
      });
      expect(() => test.workflow.status('activation-1')).toThrow();
    }
  );

  it('detects lost metadata evidence as drift before dispatch', async () => {
    const { include, childXml, structureXml, request, readStructure, searchObject } = classIncludeWithoutParent();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([{ object: include }]), objectStructure: readStructure, searchObject });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    request.mockResolvedValue({ body: structureXml.replace(childXml, '') });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'STATE_DRIFT', stage: 'DRIFT_CHECK' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('reports missing parents in an unfiltered preview without supplementing its activation scope', async () => {
    const { include, request, readStructure } = classIncludeWithoutParent();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([{ object: include }, inactiveRecords()[1]]), objectStructure: readStructure });
    const result = await expectPreview(test.workflow);
    expect(result.plan.objects.map(object => object.objectName)).toEqual(['ZPROG_BETA']);
    expect(result.diagnostics).toMatchObject({
      parentUri: { missingCount: 1, resolvedCount: 0, unresolvedCount: 1 },
      excludedObjects: [{ objectName: 'ZCL_ALPHA', reasons: [{ code: 'PARENT_URI_MISSING' }] }]
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['owner mismatch', 'owner missing', 'duplicate feed identity'])(
    'does not use class metadata to bypass %s', async issue => {
      const { include, request, readStructure, searchObject } = classIncludeWithoutParent();
      const records = [{ object: include }];
      if (issue === 'owner mismatch') include.user = 'OTHERUSER';
      if (issue === 'owner missing') include.user = '';
      if (issue === 'duplicate feed identity') records.push({ object: { ...include } });
      const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records), objectStructure: readStructure, searchObject });
      await expect(test.workflow.preview({ objectNames: ['ZCL_ALPHA'] })).resolves.toMatchObject({ status: 'no_inactive_objects' });
      expect(request).not.toHaveBeenCalled();
    }
  );

  it('reports an unobserved exact name without guessing a subobject relationship', async () => {
    const test = setup();
    const result = await test.workflow.preview({ objectNames: ['ZCL_ALPHA_INCLUDE'] });
    expect(result).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: {
        candidateCount: 0, matchingRecordCount: 0,
        excludedObjects: [], notFoundObjectNames: ['ZCL_ALPHA_INCLUDE']
      }
    });
  });

  it('allows a positively verified exact root without parentUri and preserves supplied child references', async () => {
    const records = classTree();
    delete (records[0].object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/OC' });
    expect(result.plan.objects).toHaveLength(4);
    await test.workflow.apply('activation-1');
    const submitted = test.client.activate.mock.calls[0][0];
    expect(submitted[0]).toEqual({
      'adtcore:uri': '/sap/bc/adt/oo/classes/zcl_alpha',
      'adtcore:type': 'CLAS/OC',
      'adtcore:name': 'ZCL_ALPHA',
      'adtcore:parentUri': ''
    });
    expect(submitted[1]['adtcore:parentUri']).toBeDefined();
  });

  it.each([
    ['PROG/P', '/sap/bc/adt/programs/programs/zroot'],
    ['CLAS/OC', '/sap/bc/adt/oo/classes/zroot'],
    ['INTF/OI', '/sap/bc/adt/oo/interfaces/zroot'],
    ['DTEL/DE', '/sap/bc/adt/ddic/dataelements/zroot'],
    ['DDLS/DF', '/sap/bc/adt/ddic/ddl/sources/zroot']
  ])('accepts an exact canonical %s root without a parent through preview and apply', async (objectType, uri) => {
    const record = inactiveRecords()[0];
    Object.assign(record.object!, { 'adtcore:name': 'ZROOT', 'adtcore:type': objectType, 'adtcore:uri': uri });
    delete (record.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const searchObject = jest.fn().mockResolvedValue([record.object]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([record]), searchObject });
    const result = await expectPreview(test.workflow, { objectNames: ['ZROOT'], objectType });
    expect(result.plan.objects).toEqual([expect.objectContaining({ objectName: 'ZROOT', parentUri: '' })]);
    await expect(test.workflow.apply('activation-1')).resolves.toMatchObject({
      plan: { status: 'SUCCEEDED', result: { verification: 'inactive-feed-clear' } }
    });
  });

  it.each([
    ['CLAS/OC', '/sap/bc/adt/oo/classes/zroot/methods/run'],
    ['CLAS/OC', '/sap/bc/adt/oo/classes/zother'],
    ['CLAS/OC', '/sap/bc/adt/programs/programs/zroot'],
    ['FUGR/F', '/sap/bc/adt/functions/groups/zroot'],
    ['DTEL/DE', '/sap/bc/adt/ddic/dataelements/zother'],
    ['DTEL/DE', '/sap/bc/adt/ddic/ddl/sources/zroot'],
    ['DTEL/DE', '/sap/bc/adt/ddic/dataelements/zroot/source/main'],
    ['DDLS/DF', '/sap/bc/adt/ddic/dataelements/zroot'],
    ['DDLS/DF', '/sap/bc/adt/ddic/ddl/sources/zroot/source/main']
  ])('requires parent proof for a noncanonical or unsupported root %s %s', async (objectType, uri) => {
    const record = inactiveRecords()[0];
    Object.assign(record.object!, { 'adtcore:name': 'ZROOT', 'adtcore:type': objectType, 'adtcore:uri': uri });
    delete (record.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([record]), searchObject: jest.fn().mockResolvedValue([record.object]) });
    await expect(test.workflow.preview({ objectNames: ['ZROOT'], objectType })).resolves.toMatchObject({
      status: 'no_inactive_objects', diagnostics: { targetIssues: [{ code: 'INCOMPLETE_OBJECT_TREE' }] }
    });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('keeps an unrelated same-name canonical root outside the explicitly typed target scope', async () => {
    const root = inactiveRecords()[0];
    delete (root.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const unrelated: InactiveObjectRecord = { object: {
      ...root.object!, 'adtcore:type': 'PROG/P', 'adtcore:uri': '/sap/bc/adt/programs/programs/zcl_alpha'
    } };
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([root, unrelated]) });
    const result = await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'], objectType: 'CLAS/OC' });
    expect(result.plan.objects).toHaveLength(1);
    expect(result.plan.objects[0].objectType).toBe('CLAS/OC');
    test.client.inactiveObjects.mockResolvedValue([root, { object: { ...unrelated.object!, user: 'OTHERUSER' } }]);
    await expect(test.workflow.apply('activation-1')).resolves.toMatchObject({ plan: { status: 'SUCCEEDED' } });
  });

  it('rejects a newly orphaned descendant during drift checking before activation', async () => {
    const records = classTree();
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    await expectPreview(test.workflow, { objectNames: ['ZCL_ALPHA'] });
    delete (records[1].object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'STATE_DRIFT', stage: 'DRIFT_CHECK' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('keeps parentless roots ineligible for unfiltered activation', async () => {
    const record = inactiveRecords()[0];
    delete (record.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([record]) });
    await expect(test.workflow.preview({})).resolves.toMatchObject({ status: 'no_inactive_objects' });
  });

  it.each([
    { objectType: undefined, uri: '/sap/bc/adt/oo/classes/zcl_alpha/other', issue: 'INCOMPLETE_OBJECT_TREE' },
    { objectType: 'CLAS/OC', uri: '/sap/bc/adt/oo/classes/zcl_alpha_test', issue: 'AMBIGUOUS_TARGET' }
  ])('refuses a probable child without parent edge %#', async ({ objectType, uri, issue }) => {
    const records = classTree();
    const missing: InactiveObjectRecord = { object: { ...records[0].object!, 'adtcore:uri': uri } };
    delete (missing.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:parentUri'];
    if (objectType === undefined) delete (missing.object as Partial<NonNullable<InactiveObjectRecord['object']>>)['adtcore:type'];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([...records, missing]) });
    const result = await test.workflow.preview({ objectNames: ['ZCL_ALPHA'], objectType });
    expect(result).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: { targetIssues: [{ code: issue }] }
    });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('never activates foreign, unattributed, deleted, or disallowed objects in an unfiltered preview', async () => {
    const http = { request: jest.fn().mockResolvedValue({ body: syntheticInactiveObjectsXml }) };
    const records = await inactiveObjects(http as unknown as AdtHTTP);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await expectPreview(test.workflow);
    expect(result.plan.objects.map(object => object.objectName)).toEqual(['ZPROG_OK', 'ZFG_ROOT']);
    await test.workflow.apply('activation-1');
    expect(test.client.activate.mock.calls[0][0]).toHaveLength(2);
  });

  it('reports namespace denial for an exact subobject name without adding it to a plan', async () => {
    const http = { request: jest.fn().mockResolvedValue({ body: syntheticInactiveObjectsXml }) };
    const records = await inactiveObjects(http as unknown as AdtHTTP);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await test.workflow.preview({ objectNames: ['LZFG_ROOTTOP'] });
    expect(result).toMatchObject({
      status: 'no_inactive_objects',
      diagnostics: { excludedObjects: [{ objectName: 'LZFG_ROOTTOP', reasons: [{ code: 'POLICY_DENIED', message: expect.any(String) }] }] }
    });
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('bounds directed exclusion details while retaining accurate counts', async () => {
    const records = Array.from({ length: 105 }, () => {
      const record = inactiveRecords()[0];
      record.object!.deleted = true;
      return record;
    });
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await test.workflow.preview({ objectNames: ['ZCL_ALPHA'] });
    expect(result.diagnostics).toMatchObject({
      rawRecordCount: 105, matchingRecordCount: 105, candidateCount: 0,
      excludedCount: 105, truncated: true
    });
    expect(result.diagnostics!.excludedObjects).toHaveLength(100);
  });

  it('enforces the configured system role before querying SAP even when called directly', async () => {
    const test = setup();
    const policy = new SafetyPolicy({
      sapUrl: 'https://dev.example.test', sapClient: '100', sapUser: 'DEVUSER', systemRole: 'QAS',
      allowedHosts: 'dev.example.test', allowedClients: '100', allowedNamespaces: 'Z',
      auditPath: 'C:\\audit', toolProfile: 'development-workbench'
    });
    const workflow = new ObjectActivationWorkflow(test.client, policy, test.store, { append: jest.fn() });
    await expect(workflow.preview({})).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(workflow.apply('activation-1')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(test.client.inactiveObjects).not.toHaveBeenCalled();
    expect(test.client.activate).not.toHaveBeenCalled();
  });

  it('rejects oversized candidate sets and unknown preview fields', async () => {
    // 51 个未激活对象超过单 plan 上限，必须显式过滤
    const flooded = Array.from({ length: 51 }, (_, index) => ({
      object: {
        'adtcore:uri': `/sap/bc/adt/oo/classes/zcl_bulk_${index}`,
        'adtcore:type': 'CLAS/OC',
        'adtcore:name': `ZCL_BULK_${index}`,
        'adtcore:parentUri': '/sap/bc/adt/packages/zpkg',
        user: 'DEVUSER',
        deleted: false
      }
    }));
    const flood = setup({ inactiveObjects: jest.fn().mockResolvedValue(flooded) });
    await expect(flood.workflow.preview({})).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const strict = setup();
    await expect(strict.workflow.preview({ forgedUri: '/sap/bc/adt/oo/classes/zcl_x' } as never))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(strict.client.activate).not.toHaveBeenCalled();
  });

  it('rejects unknown and expired plans before any activation', async () => {
    const expired = setup({}, 60_000);
    await expired.workflow.preview({});
    // 推进时钟越过 TTL：plan 惰性过期
    expired.clock.now = 61_000;
    await expect(expired.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(expired.client.activate).not.toHaveBeenCalled();

    const unknown = setup();
    await expect(unknown.workflow.apply('missing-plan')).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('marks an activation exception UNKNOWN_OUTCOME and never retries', async () => {
    const test = setup({ activate: jest.fn().mockRejectedValue(new Error('connection reset')) });
    await test.workflow.preview({});

    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({
      code: 'UNKNOWN_OUTCOME',
      details: { plan: { status: 'UNKNOWN_OUTCOME' } }
    });
    // 结果未知即停止：绝不能对同一 plan 再次执行
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.workflow.status('activation-1')).toMatchObject({
      status: 'UNKNOWN_OUTCOME',
      primaryError: { code: 'UNKNOWN_OUTCOME', stage: 'EXECUTE' }
    });
    expect(test.auditEvents.map(event => event.eventType)).toContain('OBJECT_ACTIVATION_UNKNOWN');
  });

  it.each([
    ['DTEL/DE', '/sap/bc/adt/ddic/dataelements/zroot'],
    ['DDLS/DF', '/sap/bc/adt/ddic/ddl/sources/zroot']
  ])('preserves the supplied parent and exact search type for modern %s roots', async (objectType, uri) => {
    const record = inactiveRecords()[0];
    Object.assign(record.object!, { 'adtcore:name': 'ZROOT', 'adtcore:type': objectType, 'adtcore:uri': uri });
    const searchObject = jest.fn().mockResolvedValue([record.object]);
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue([record]), searchObject });
    await expectPreview(test.workflow, { objectNames: ['ZROOT'], objectType });
    expect(searchObject).toHaveBeenCalledWith('ZROOT', objectType, 100);
    await test.workflow.apply('activation-1');
    expect(test.client.activate).toHaveBeenCalledWith([expect.objectContaining({
      'adtcore:type': objectType, 'adtcore:parentUri': record.object!['adtcore:parentUri']
    })], true);
  });

  it('retains parsed mixed checklist failures in both apply and status without replay', async () => {
    const test = setup({ activate: jest.fn(() => parseOfflineActivation()) });
    await test.workflow.preview({});
    const failure = await test.workflow.apply('activation-1').catch(error => error);
    expect(failure).toMatchObject({ code: 'ACTIVATION_FAILED', details: {
      diagnostic: { category: 'BACKEND_VALIDATION_FAILED' }, plan: { status: 'UNKNOWN_OUTCOME', result: {
        messageCount: 3, messages: [
          { objDescr: 'ZINCOMPLETE', type: 'E', line: 12, shortText: '未定义域或数据类型' },
          expect.objectContaining({ type: 'S' }), expect.objectContaining({ type: 'W' })
        ]
      } }
    } });
    expect(failure.message).toContain('未定义域或数据类型');
    expect(JSON.stringify(failure.toResponse())).not.toContain('https://backend.test');
    expect(test.workflow.status('activation-1').result).toEqual(failure.details.plan.result);
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
    expect(test.store.getForContext('activation-1', (test.workflow as any).status('activation-1'))).toBeDefined();
  });

  it.each([
    ['<html><body>private-source</body></html>', 'ACTIVATION_RESPONSE_INVALID'],
    ['<broken>private-source', 'ACTIVATION_RESPONSE_INVALID']
  ])('distinguishes a received invalid body from a transport failure (%#)', async (body, category) => {
    const test = setup({ activate: jest.fn(() => parseOfflineActivation(body)) });
    await test.workflow.preview({});
    const failure = await test.workflow.apply('activation-1').catch(error => error);
    expect(failure).toMatchObject({ code: 'UNKNOWN_OUTCOME', details: {
      diagnostic: { category, phase: 'RESPONSE_RECEIVED' }, plan: { status: 'UNKNOWN_OUTCOME' }
    } });
    expect(JSON.stringify(failure.toResponse())).not.toContain('private-source');
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it('exposes bounded sanitized checklist diagnostics for HTTP 200 validation failures', async () => {
    const messages = [
      { objDescr: 'ZE_TEST', type: 'S', line: 0, shortText: 'Object activated' },
      { objDescr: 'ZE_TEST', type: 'E', line: 12, shortText: 'Domain is undefined authorization=secret https://backend.test/link' },
      { objDescr: 'ZV_TEST', type: 'W', line: 3, shortText: 'Warning' }
    ];
    const test = setup({ activate: jest.fn().mockResolvedValue({ success: false, messages, inactive: [] }) });
    await test.workflow.preview({});
    const failure = await test.workflow.apply('activation-1').catch(error => error);
    const serialized = JSON.stringify(failure.toResponse());
    expect(failure).toMatchObject({
      code: 'ACTIVATION_FAILED',
      details: { diagnostic: { category: 'BACKEND_VALIDATION_FAILED', phase: 'RESPONSE_RECEIVED' } }
    });
    expect(failure.toResponse()).toMatchObject({ error: { details: { plan: {
      status: 'UNKNOWN_OUTCOME',
      result: { success: false, messageCount: 3, messages: [
        expect.objectContaining({ type: 'E', shortText: 'Domain is undefined [REDACTED]' }),
        expect.objectContaining({ type: 'S', shortText: 'Object activated' }),
        expect.objectContaining({ type: 'W', shortText: 'Warning' })
      ], truncated: false } } } } });
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('https://backend.test');
    expect(test.workflow.status('activation-1')).toMatchObject({ status: 'UNKNOWN_OUTCOME', result: { messageCount: 3 } });
    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({ code: 'PLAN_ALREADY_CONSUMED' });
  });

  it('treats an ADT failure result as UNKNOWN_OUTCOME because partial activation cannot be ruled out', async () => {
    const test = setup({
      activate: jest.fn().mockResolvedValue({ success: false, messages: [], inactive: [] })
    });
    await test.workflow.preview({});

    await expect(test.workflow.apply('activation-1')).rejects.toMatchObject({
      code: 'UNKNOWN_OUTCOME',
      details: { plan: { status: 'UNKNOWN_OUTCOME' } }
    });
    expect(test.client.activate).toHaveBeenCalledTimes(1);
  });

  it('passes preauditRequested=true through for PROG targets on 751 per V-01', async () => {
    const records = [inactiveRecords()[1]];
    const test = setup({ inactiveObjects: jest.fn().mockResolvedValue(records) });
    const result = await expectPreview(test.workflow751, { objectNames: ['ZPROG_BETA'], preauditRequested: true });
    expect(test.store.get('activation-1').payload!.preauditRequested).toBe(true);

    await test.workflow751.apply('activation-1');
    expect(test.client.activate).toHaveBeenCalledWith([expect.objectContaining({ 'adtcore:name': 'ZPROG_BETA' })], true);
    expect(result.plan.objects).toHaveLength(1);
  });

  it('keeps the execution payload out of every view and enforces the preview context', async () => {
    const test = setup();
    await test.workflow.preview({});
    const serialized = JSON.stringify(test.workflow.status('activation-1'));
    // 对外视图绝不包含执行载荷：既没有 ADT 原生引用键（adtcore:uri），
    // 也没有 preaudit 开关等 apply 专用字段
    expect(serialized).not.toContain('adtcore:uri');
    expect(serialized).not.toContain('preauditRequested');

    // 上下文绑定：不同 toolProfile 的会话不能读取或执行该 plan
    const foreignPolicy = new SafetyPolicy({
      sapUrl: 'https://dev.example.test', sapClient: '100', sapUser: 'DEVUSER', systemRole: 'DEV',
      allowedHosts: 'dev.example.test', allowedClients: '100', allowedNamespaces: 'Z',
      auditPath: 'C:\\audit', toolProfile: 'development'
    });
    const foreignWorkflow = new ObjectActivationWorkflow(
      test.client as never, foreignPolicy, test.store, { append: jest.fn() }
    );
    expect(() => foreignWorkflow.status('activation-1')).toThrow(expect.objectContaining({ code: 'POLICY_DENIED' }));
    await expect(foreignWorkflow.apply('activation-1')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(test.client.activate).not.toHaveBeenCalled();
  });
});
