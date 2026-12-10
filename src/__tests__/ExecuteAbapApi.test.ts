/**
 * 受控 ABAP 执行 API 测试（devtools.execute-abap 的执行核；VSP
 * workflows_execute.go ExecuteABAP 语义移植）。ExecuteAbapHttp 全 mock。
 *
 * mock 形态对齐 ExecuteAbapHttp 接口：分方法（create/lock/updateSource/
 * unlock/activate/runUnitTest/deleteObject），非统一 (url, init) 通道。
 * runUnitTest 返回 UnitTestClass[]（ADT 元数据字段必须齐备）。
 * 注意：清理步 cleanupOnce 会重新 LOCK 一次再 DELETE（真实 SAP 删除程序
 * 必须先持 MODIFY 锁）——调用序列断言须包含收尾的第二个 LOCK。
 */
import {
  executeAbapViaUnitTest, executeWrapperSource, execResult, payloadFailure,
  riskLevelABAP, unitTestFlagsFor, PAYLOAD_START_MARKER, EXEC_RESULT_MARKER,
  type ExecuteAbapHttp, type UnitTestClass
} from '../adt/ExecuteAbapApi';
import { UnitTestAlertKind, UnitTestSeverity } from '../adt/api/unittest';

/** 构造合规的 UnitTestMethod（ADT 元数据字段齐备）。 */
function testMethod(executionTime: number, alerts: any[]): NonNullable<UnitTestClass['testmethods']>[number] {
  return {
    'adtcore:uri': '/sap/bc/adt/oo/classes/ltc_executor/methods/execute_payload',
    'adtcore:type': 'CLAS/OM',
    'adtcore:name': 'EXECUTE_PAYLOAD',
    uriType: 'local',
    unit: 'method',
    executionTime,
    alerts: alerts as NonNullable<UnitTestClass['testmethods']>[number]['alerts']
  };
}

/** 构造合规的 UnitTestClass（ADT 元数据字段齐备；alerts 可挂类级或方法级）。 */
function testClass(alerts: any[], testmethods?: UnitTestClass['testmethods']): UnitTestClass {
  return {
    'adtcore:uri': '/sap/bc/adt/oo/classes/ltc_executor',
    'adtcore:type': 'CLAS/OC',
    'adtcore:name': 'LTC_EXECUTOR',
    uriType: 'local',
    durationCategory: 'short',
    riskLevel: 'harmless',
    testmethods: testmethods ?? [],
    alerts: alerts as UnitTestClass['alerts']
  };
}

describe('execResult（EXEC_RESULT 提取）', () => {
  it('extracts the value after EXEC_RESULT marker, trimming SAP closing quote', () => {
    expect(execResult('EXEC_RESULT:42').value).toBe('42');
    // SAP 把消息包进自己的句子并加引号——按前缀匹配的原因
    expect(execResult("Critical Assertion Error: 'EXEC_RESULT:42'").value).toBe('42');
    expect(execResult('no marker here').found).toBe(false);
  });
});

describe('payloadFailure（失败 alert 挑选）', () => {
  it('skips the closing assertion and picks the payload-killing exception', () => {
    const closing = { kind: 'failedAssertion', severity: 'critical', title: 'EXEC_RESULT:42' };
    const exception = { kind: 'exception', severity: 'high', title: 'COMPUTE_INT_ZERODIVIDE' };
    expect(payloadFailure([closing, exception])?.kind).toBe('exception');
  });
});

describe('wrapper 模板与 riskLevel', () => {
  it('embeds user code between markers and places the closing assertion', () => {
    const source = executeWrapperSource('ZTEMP_EXEC_123', 'RISK LEVEL HARMLESS', 'lv_result', 'lv_result = 42.');
    expect(source).toContain('CLASS ltc_executor DEFINITION FOR TESTING RISK LEVEL HARMLESS DURATION SHORT.');
    expect(source).toContain(PAYLOAD_START_MARKER);
    expect(source).toContain('lv_result = 42.');
    expect(source).toContain(`cl_abap_unit_assert=>fail( msg = |${EXEC_RESULT_MARKER}{ lv_result }| ).`);
  });

  it('maps riskLevel to the ABAP RISK LEVEL clause and unit-test flags', () => {
    expect(riskLevelABAP('harmless')).toBe('RISK LEVEL HARMLESS');
    expect(riskLevelABAP('dangerous')).toBe('RISK LEVEL DANGEROUS');
    expect(riskLevelABAP('critical')).toBe('RISK LEVEL CRITICAL');
    expect(unitTestFlagsFor('dangerous')).toMatchObject({ harmless: true, dangerous: true, critical: false });
    expect(unitTestFlagsFor('critical')).toMatchObject({ critical: true });
  });
});

describe('executeAbapViaUnitTest（单次执行核）', () => {
  /** 步进 mock：记录调用序列（kind），按注册表响应。 */
  function makeHttp(opts: {
    testClasses?: UnitTestClass[]
    failActivate?: boolean
    failRun?: boolean
    failDelete?: boolean
  } = {}) {
    const calls: string[] = [];
    const http: ExecuteAbapHttp = {
      create: async () => { calls.push('CREATE'); },
      lock: async () => { calls.push('LOCK'); return { LOCK_HANDLE: 'L1' }; },
      updateSource: async () => { calls.push('SOURCE'); },
      unlock: async () => { calls.push('UNLOCK'); },
      activate: async () => {
        calls.push('ACTIVATE');
        if (opts.failActivate) throw new Error('activation failed: syntax error');
        return { messages: [], success: true };
      },
      runUnitTest: async () => {
        calls.push('RUNUNIT');
        if (opts.failRun) throw new Error('unit-test run failed');
        return opts.testClasses ?? [];
      },
      deleteObject: async () => {
        calls.push('DELETE');
        if (opts.failDelete) throw new Error('DELETE transport error');
      }
    };
    return { http, calls };
  }

  it('happy path: create → lock → write → unlock → activate → run → lock+delete，EXEC_RESULT 提取', async () => {
    // 收尾断言放在测试方法级（ABAP Unit 真实形态：failedAssertion 挂在 method 下）
    const cls = testClass([], [testMethod(2, [{
      kind: UnitTestAlertKind.failedAssertion, severity: UnitTestSeverity.critical,
      details: [], stack: [],
      title: "Critical Assertion Error: 'EXEC_RESULT:hello by DEVUSER'"
    }])]);
    const { http, calls } = makeHttp({ testClasses: [cls] });
    const result = await executeAbapViaUnitTest(http, `lv_result = 'hello'.`);
    expect(result.success).toBe(true);
    expect(result.cleanedUp).toBe(true);
    expect(result.executionTime).toBe(2);
    expect(result.output).toEqual(['hello by DEVUSER']);
    expect(result.failure).toBeUndefined();
    // 收尾清理重新 LOCK 一次再 DELETE（SAP 删除对象必须先持锁）
    expect(calls).toEqual(['CREATE', 'LOCK', 'SOURCE', 'UNLOCK', 'ACTIVATE', 'RUNUNIT', 'LOCK', 'DELETE']);
  });

  it('reports notRun when ABAP Unit returns zero test classes (absence is not a pass)', async () => {
    const { http } = makeHttp();
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.`);
    expect(result.success).toBe(false);
    expect(result.failure?.kind).toBe('notRun');
    expect(result.cleanedUp).toBe(true);
  });

  it('reports a risk-blocked class with zero methods as notRun and retains the SAP reason', async () => {
    const warning = {
      kind: UnitTestAlertKind.warning, severity: UnitTestSeverity.tolerable,
      title: 'Test class LTC_EXECUTOR was not executed',
      details: ['Risk level DANGEROUS exceeds the maximum permitted risk level HARMLESS.'],
      stack: []
    };
    const { http, calls } = makeHttp({ testClasses: [testClass([warning])] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.', { riskLevel: 'dangerous' });

    expect(result).toMatchObject({
      success: false, cleanedUp: true, output: [],
      failure: {
        kind: 'notRun', severity: 'tolerable', title: warning.title,
        details: expect.arrayContaining([warning.title, ...warning.details])
      }
    });
    expect(result.message).toContain(warning.title);
    expect(result.failure?.code).toBe('RISK_LEVEL_BLOCKED');
    expect(result.failure?.details?.join(' ')).toContain('cannot override');
    expect(result.rawAlerts).toEqual([warning]);
    expect(calls.filter(call => call === 'RUNUNIT')).toHaveLength(1);
    expect(calls.filter(call => call === 'DELETE')).toHaveLength(1);
  });

  it('reports zero methods without alerts as notRun without assuming a SAP risk configuration', async () => {
    const { http } = makeHttp({ testClasses: [testClass([])] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.');
    expect(result.success).toBe(false);
    expect(result.failure).toMatchObject({ kind: 'notRun', title: expect.stringContaining('no test method') });
    expect(result.rawAlerts).toEqual([]);
    expect(result.failure?.code).toBeUndefined();
  });

  it.each([
    'The risk level of test class exceeds upper limit',
    '测试类风险级别超过上限',
    '测试类风险等级超出最高级别'
  ])('labels an explicit SAP risk ceiling without retrying: %s', async title => {
    const { http, calls } = makeHttp({ testClasses: [testClass([{
      kind: UnitTestAlertKind.warning, severity: UnitTestSeverity.tolerable,
      title, details: [], stack: []
    }])] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.', { riskLevel: 'critical' });
    expect(result.failure).toMatchObject({ kind: 'notRun', code: 'RISK_LEVEL_BLOCKED' });
    expect(calls.filter(call => call === 'RUNUNIT')).toHaveLength(1);
  });

  it.each(['\n', '\r\n', '\r'])('rejects a 256-character source line before creating a program (%j)', async newline => {
    const { http, calls } = makeHttp();
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.${newline}${'中'.repeat(256)}`);
    expect(result.failure).toMatchObject({ kind: 'sourceLineTooLong', title: expect.stringContaining('line 2') });
    expect(result.message).toContain('255');
    expect(result.message).not.toContain('中');
    expect(calls).toEqual([]);
    expect(result.programName).toBe('');
  });

  it('accepts a 255-character line unchanged', async () => {
    const { http } = makeHttp();
    const source = `"${'x'.repeat(254)}`;
    http.updateSource = jest.fn(async () => {});
    await executeAbapViaUnitTest(http, source);
    expect(http.updateSource).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(source), 'L1', '');
  });

  it.each(['Duration exceeds upper limit', 'Risk level configuration unavailable'])('does not infer risk blocking from an unrelated warning: %s', async title => {
    const { http } = makeHttp({ testClasses: [testClass([{
      kind: UnitTestAlertKind.warning, severity: UnitTestSeverity.tolerable,
      title, details: [], stack: []
    }])] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.');
    expect(result.failure?.kind).toBe('notRun');
    expect(result.failure?.code).toBeUndefined();
  });

  it.each(['create', 'updateSource', 'activate'] as const)('gives safe ST22 guidance for RABAX during %s', async stage => {
    const { http, calls } = makeHttp();
    http[stage] = jest.fn().mockRejectedValue({ response: {
      status: 500, body: '<html>RABAX_STATE SECRET https://private-host</html>'
    } });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.');
    expect(result.failure?.kind).toBe('runtimeDump');
    expect(result.message).toContain('ST22');
    expect(result.message).toContain('Do not replay');
    expect(JSON.stringify(result)).not.toMatch(/SECRET|private-host|<html>/);
    expect(calls).not.toContain('RUNUNIT');
  });

  it.each(['RETURN.', 'CHECK 1 = 2.', 'EXIT.'])('preserves early-exit semantics for a listed method using %s', async code => {
    const { http } = makeHttp({ testClasses: [testClass([], [testMethod(0, [])])] });
    const result = await executeAbapViaUnitTest(http, code);
    expect(result.success).toBe(true);
    expect(result.failure).toBeUndefined();
    expect(result.output).toEqual([]);
  });

  it('retains a class-level completion marker even when SAP lists zero methods', async () => {
    const { http } = makeHttp({ testClasses: [testClass([{
      kind: UnitTestAlertKind.failedAssertion, severity: UnitTestSeverity.critical,
      title: 'EXEC_RESULT:', details: [], stack: []
    }])] });
    const result = await executeAbapViaUnitTest(http, 'CLEAR lv_result.');
    expect(result.success).toBe(true);
    expect(result.output).toEqual(['']);
  });

  it.each([true, false])('preserves specific runtime exceptions over zero-method classification (class alert=%s)', async classLevel => {
    const exception = {
      kind: UnitTestAlertKind.exception, severity: UnitTestSeverity.critical,
      title: 'Exception Error <COMPUTE_INT_ZERODIVIDE>',
      details: ['Division by zero in user code.'], stack: []
    };
    const cls = classLevel
      ? testClass([exception])
      : testClass([], [testMethod(1, [exception])]);
    const { http } = makeHttp({ testClasses: [cls] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1 / 0.');
    expect(result.success).toBe(false);
    expect(result.failure).toMatchObject({
      kind: 'exception', title: exception.title, severity: 'critical', details: exception.details
    });
  });

  it('preserves critical payload failures over zero-method classification', async () => {
    const { http } = makeHttp({ testClasses: [testClass([{
      kind: UnitTestAlertKind.failedAssertion, severity: UnitTestSeverity.critical,
      title: 'Setup failed', details: ['Before the payload method'], stack: []
    }])] });
    const result = await executeAbapViaUnitTest(http, 'lv_result = 1.');
    expect(result.failure).toMatchObject({ kind: 'failedAssertion', title: 'Setup failed' });
  });

  it('cleans up and preserves an exception thrown by the AUnit request', async () => {
    const { http, calls } = makeHttp({ failRun: true });
    await expect(executeAbapViaUnitTest(http, 'lv_result = 1.')).rejects.toThrow('unit-test run failed');
    expect(calls.filter(call => call === 'RUNUNIT')).toHaveLength(1);
    expect(calls.slice(-2)).toEqual(['LOCK', 'DELETE']);
  });

  it('reports syntax errors from the activation step without running unit tests', async () => {
    const { http, calls } = makeHttp({ failActivate: true });
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.`);
    expect(result.success).toBe(false);
    expect(result.failure?.kind).toBe('syntaxError');
    expect(result.cleanedUp).toBe(true);
    // 编译失败不进入运行步，但清理步照常执行
    expect(calls).toEqual(['CREATE', 'LOCK', 'SOURCE', 'UNLOCK', 'ACTIVATE', 'LOCK', 'DELETE']);
  });

  it('does not retry a failed DELETE and records the cleanup warning', async () => {
    const { http, calls } = makeHttp({ failDelete: true });
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.`);
    expect(result.cleanedUp).toBe(false);
    expect(result.cleanupWarnings?.some(w => w.includes('DELETE'))).toBe(true);
    // 一次 DELETE 失败后不再重试（UNKNOWN_OUTCOME 不回放）
    expect(calls.filter(c => c === 'DELETE')).toHaveLength(1);
  });

  it('keeps the temp program when keepProgram is set', async () => {
    const { http, calls } = makeHttp();
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.`, { keepProgram: true });
    expect(result.cleanedUp).toBe(false);
    expect(calls).not.toContain('DELETE');
  });

  it('rejects an invalid returnVariable before any SAP call', async () => {
    const { http, calls } = makeHttp();
    // 变量名直接拼进 wrapper 模板——非法字符必须在 create 之前被拒绝
    const result = await executeAbapViaUnitTest(http, `lv_result = 1.`, { returnVariable: '1bad name' });
    expect(result.success).toBe(false);
    expect(result.message).toContain('return variable');
    expect(calls).toEqual([]); // 未触发任何 SAP 调用
  });
});
