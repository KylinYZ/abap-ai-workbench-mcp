import { AbapCreationResolver } from '../safe/AbapCreationResolver';
import { SafetyPolicy } from '../safe/SafetyPolicy';
import type { CreationAdtClient } from '../safe/creationTypes';
import { sourceHash } from '../safe/sourceTools';

const policy = new SafetyPolicy({
  sapUrl: 'https://dev.example.com',
  sapClient: '100',
  systemRole: 'DEV',
  allowedHosts: 'dev.example.com',
  allowedClients: '100',
  allowedNamespaces: 'Z',
  auditPath: './audit'
});
function client(): jest.Mocked<CreationAdtClient> {
  return {
    searchObject: jest.fn(async query => query === 'Z001' ? [{
      'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
    }] as never : []),
    objectStructure: jest.fn(),
    mainPrograms: jest.fn(),
    transportInfo: jest.fn(),
    transportDetails: jest.fn(),
    getObjectSource: jest.fn(),
    setObjectSource: jest.fn(),
    syntaxCheck: jest.fn(),
    lock: jest.fn(),
    unLock: jest.fn(),
    activate: jest.fn(),
    validateNewObject: jest.fn(),
    createObject: jest.fn(),
    deleteObject: jest.fn()
  } as unknown as jest.Mocked<CreationAdtClient>;
}

describe('AbapCreationResolver', () => {
  it.each(['REPORT', 'PROGRAM'])('accepts leading blank and ABAP comment lines before %s without altering source', async keyword => {
    const source = `\r\n* 程序说明\r\n  " header\r\n\t\r\n  ${keyword.toLowerCase()} znew.\r\nWRITE / 'demo'.\r\n`;
    const [resolved] = await new AbapCreationResolver(client(), policy).resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source
    }]);
    expect(resolved.source).toBe(source);
    expect(resolved.sourceHash).toBe(sourceHash(source));
  });

  it.each([
    '* REPORT znew.\n" comment only',
    '* header\nWRITE / \'first\'.\nREPORT znew.',
    '* header\nREPORT zother.',
    '* header\nREPORT znew_suffix.',
    '* header\nREPORT znew',
    '  * not a column-one comment\nREPORT znew.'
  ])('rejects a program without an exact first declaration after its header (%s)', async source => {
    const adt = client();
    await expect(new AbapCreationResolver(adt, policy).resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source
    }])).rejects.toMatchObject({ code: 'INVALID_CREATION_GRAPH' });
    expect(adt.searchObject).not.toHaveBeenCalled();
  });

  it.each(['\n', '\r\n', '\r'])('accepts function-module comment headers with %j line endings and preserves the full source', async newline => {
    const source = ['', '* 函数说明', '  " header', '', 'FUNCTION z_fm.', 'ENDFUNCTION.', ''].join(newline);
    const resolved = await new AbapCreationResolver(client(), policy).resolve([
      { objectType: 'FUNCTION_GROUP', objectName: 'ZFG', description: 'Group', packageName: 'Z001' },
      { objectType: 'FUNCTION_MODULE', objectName: 'Z_FM', description: 'Module', parentFunctionGroup: 'ZFG', source }
    ]);
    expect(resolved[1].source).toBe(source);
    expect(resolved[1].sourceHash).toBe(sourceHash(source));
  });

  it.each([
    '* FUNCTION z_fm.\n" ENDFUNCTION.',
    '* header\nDATA value TYPE i.\nFUNCTION z_fm.\nENDFUNCTION.',
    '* header\nFUNCTION z_other.\nENDFUNCTION.',
    '* header\nFUNCTION z_fm_suffix.\nENDFUNCTION.',
    '* header\nFUNCTION z_fm.\n',
    '* header\nFUNCTION z_fm.\nENDFUNCTION.\nWRITE / \'extra\'.',
    '* header\nFUNCTION z_fm.\nENDFUNCTION.\n" trailing comment'
  ])('preserves function-module declaration and tail rejection (%s)', async source => {
    await expect(new AbapCreationResolver(client(), policy).resolve([
      { objectType: 'FUNCTION_GROUP', objectName: 'ZFG', description: 'Group', packageName: 'Z001' },
      { objectType: 'FUNCTION_MODULE', objectName: 'Z_FM', description: 'Module', parentFunctionGroup: 'ZFG', source }
    ])).rejects.toMatchObject({ code: 'INVALID_CREATION_GRAPH' });
  });

  it('falls back to TADIR SQL when quick search fails (A7 degradation)', async () => {
    // quick search 端点间歇 400（真机实证）；降级用 TADIR 只读 SQL 判定缺席
    const adt = client();
    adt.searchObject = jest.fn(async (_query: string) => { throw new Error('Request failed with status code 400'); });
    adt.runQuery = jest.fn(async (sql: string) => {
      expect(sql).not.toMatch(/AND.*AND/);  // datapreview 真机限制：WHERE 不得多条件 AND
      // resolve 先查父包（TADIR obj_name=Z001，客户端过滤 DEVC）再查目标（REPOSRC ZNEW）
      return sql.includes('FROM reposrc')
        ? { values: [] }
        : { values: [{ OBJ_NAME: 'Z001', OBJECT: 'DEVC', PGMID: 'R3TR' }] };
    });
    const resolver = new AbapCreationResolver(adt, policy);
    await expect(resolver.resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source: 'REPORT znew.'
    }])).resolves.toEqual([expect.objectContaining({ objectType: 'PROGRAM' })]);
    expect(adt.runQuery).toHaveBeenCalled();
  });

  it('reports OBJECT_ALREADY_EXISTS via the REPOSRC fallback when the program exists', async () => {
    const adt = client();
    adt.searchObject = jest.fn(async (_query: string) => { throw new Error('Request failed with status code 400'); });
    // PROGRAM 走 REPOSRC 源码级判定（TADIR 孤儿不算存在）
    adt.runQuery = jest.fn(async () => ({ values: [{ PROGNAME: 'ZEXISTS' }] }));
    const resolver = new AbapCreationResolver(adt, policy);
    await expect(resolver.assertTargetsAbsent([{
      objectType: 'PROGRAM', objectName: 'ZEXISTS', description: 'x', adtType: 'PROG/P',
      packageName: 'Z001', parentName: 'Z001', parentPath: '/sap/bc/adt/packages/z001',
      objectUrl: '', sourceUrl: undefined, source: 'REPORT zexists.', sourceHash: 'h'
    } as never])).rejects.toMatchObject({ code: 'OBJECT_ALREADY_EXISTS' });
  });

  it('fails honestly when both quick search and the TADIR fallback fail', async () => {
    const adt = client();
    adt.searchObject = jest.fn(async (_query: string) => { throw new Error('Request failed with status code 400'); });
    adt.runQuery = jest.fn(async () => { throw new Error('datapreview budget exhausted'); });
    const resolver = new AbapCreationResolver(adt, policy);
    await expect(resolver.assertTargetsAbsent([{
      objectType: 'PROGRAM', objectName: 'ZANY', description: 'x', adtType: 'PROG/P',
      packageName: 'Z001', parentName: 'Z001', parentPath: '/sap/bc/adt/packages/z001',
      objectUrl: '', sourceUrl: undefined, source: 'REPORT zany.', sourceHash: 'h'
    } as never])).rejects.toMatchObject({
      code: 'OBJECT_RESOLUTION_FAILED',
      message: expect.stringContaining('TADIR fallback also failed')
    });
  });

  it('resolves a new program without accepting ADT URLs from the caller', async () => {
    const resolver = new AbapCreationResolver(client(), policy);
    await expect(resolver.resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source: 'REPORT znew.'
    }])).resolves.toEqual([expect.objectContaining({
      objectType: 'PROGRAM', adtType: 'PROG/P', objectUrl: '/sap/bc/adt/programs/programs/znew',
      parentPath: '/sap/bc/adt/packages/z001', sourceHash: expect.any(String)
    })]);
  });

  it('accepts a function group followed by its first function module', async () => {
    const resolver = new AbapCreationResolver(client(), policy);
    const result = await resolver.resolve([
      { objectType: 'FUNCTION_GROUP', objectName: 'ZFG', description: 'Group', packageName: 'Z001' },
      {
        objectType: 'FUNCTION_MODULE', objectName: 'Z_FM', description: 'Module', parentFunctionGroup: 'ZFG',
        source: 'FUNCTION z_fm.\nENDFUNCTION.'
      }
    ]);
    expect(result.map(item => item.objectType)).toEqual(['FUNCTION_GROUP', 'FUNCTION_MODULE']);
    expect(result[1]).toMatchObject({ parentFunctionGroup: 'ZFG', activationParentUrl: '/sap/bc/adt/functions/groups/zfg' });
  });

  it('accepts function-module parameters as part of the complete source signature', async () => {
    const adt = client();
    adt.searchObject.mockImplementation(async query => query === 'ZFG' ? [{
      'adtcore:name': 'ZFG', 'adtcore:type': 'FUGR/F',
      'adtcore:uri': '/sap/bc/adt/functions/groups/zfg', 'adtcore:packageName': 'Z001'
    }] as never : []);
    const source = [
      'FUNCTION z_fm',
      '  IMPORTING',
      '    VALUE(iv_input) TYPE string',
      '  EXPORTING',
      '    VALUE(ev_output) TYPE string.',
      '',
      '  ev_output = iv_input.',
      'ENDFUNCTION.'
    ].join('\n');

    await expect(new AbapCreationResolver(adt, policy).resolve([{
      objectType: 'FUNCTION_MODULE', objectName: 'Z_FM', description: 'Module',
      parentFunctionGroup: 'ZFG', source
    }])).resolves.toEqual([expect.objectContaining({ source, sourceHash: expect.any(String) })]);
  });

  it('rejects standalone function-group creation until its Eclipse activation protocol is captured', async () => {
    const resolver = new AbapCreationResolver(client(), policy);
    await expect(resolver.resolve([{
      objectType: 'FUNCTION_GROUP', objectName: 'ZFG', description: 'Group', packageName: 'Z001'
    }])).rejects.toMatchObject({ code: 'INVALID_CREATION_GRAPH', stage: 'validate' });
  });

  it('rejects unsupported graphs, generated group source, and invalid source framing', async () => {
    const resolver = new AbapCreationResolver(client(), policy);
    await expect(resolver.resolve([])).rejects.toMatchObject({ code: 'INVALID_CREATION_GRAPH' });
    await expect(resolver.resolve([{
      objectType: 'FUNCTION_GROUP', objectName: 'ZFG', description: 'Group', packageName: 'Z001', source: 'FUNCTION-POOL zfg.'
    }])).rejects.toThrow('forbidden');
    await expect(resolver.resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source: 'WRITE test.'
    }])).rejects.toThrow('must start');
  });

  it('rejects an existing target without treating it as a source change', async () => {
    const adt = client();
    adt.searchObject.mockImplementation(async query => query === 'ZNEW' ? [{
      'adtcore:name': 'ZNEW', 'adtcore:type': 'PROG/P', 'adtcore:uri': '/sap/bc/adt/programs/programs/znew'
    }] as never : [{
      'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
    }] as never);
    await expect(new AbapCreationResolver(adt, policy).resolve([{
      objectType: 'PROGRAM', objectName: 'ZNEW', description: 'New', packageName: 'Z001', source: 'REPORT znew.'
    }])).rejects.toMatchObject({ code: 'OBJECT_ALREADY_EXISTS' });
  });

  it('requires an existing parent function group for a standalone function module', async () => {
    const resolver = new AbapCreationResolver(client(), policy);
    await expect(resolver.resolve([{
      objectType: 'FUNCTION_MODULE', objectName: 'Z_FM', description: 'Module', parentFunctionGroup: 'ZMISSING',
      source: 'FUNCTION z_fm.\nENDFUNCTION.'
    }])).rejects.toMatchObject({ code: 'PARENT_NOT_FOUND' });
  });

  it('derives a function-group include name from its three-character suffix', async () => {
    const adt = client();
    adt.searchObject.mockImplementation(async query => query === 'ZFG' ? [{
      'adtcore:name': 'ZFG', 'adtcore:type': 'FUGR/F',
      'adtcore:uri': '/sap/bc/adt/functions/groups/zfg', 'adtcore:packageName': 'Z001'
    }] as never : query === 'Z001' ? [{
      'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
    }] as never : []);

    await expect(new AbapCreationResolver(adt, policy).resolve([{
      objectType: 'FUNCTION_GROUP_INCLUDE', objectName: 'TOP', description: 'Top include',
      parentFunctionGroup: 'ZFG', source: 'FUNCTION-POOL zfg.'
    }])).resolves.toEqual([expect.objectContaining({
      objectType: 'FUNCTION_GROUP_INCLUDE', objectName: 'LZFGTOP', creationName: 'TOP', adtType: 'FUGR/I',
      objectUrl: '/sap/bc/adt/functions/groups/zfg/includes/lzfgtop', sourceUrl: '/sap/bc/adt/functions/groups/zfg/includes/lzfgtop/source/main',
      packageName: 'Z001'
    })]);
    expect(adt.mainPrograms).not.toHaveBeenCalled();
  });

  it('accepts Eclipse-style numeric function-group include suffixes', async () => {
    const adt = client();
    adt.searchObject.mockImplementation(async query => query === 'ZMCP_ADT_TEST' ? [{
      'adtcore:name': 'ZMCP_ADT_TEST', 'adtcore:type': 'FUGR/F',
      'adtcore:uri': '/sap/bc/adt/functions/groups/zmcp_adt_test', 'adtcore:packageName': 'Z001'
    }] as never : query === 'Z001' ? [{
      'adtcore:name': 'Z001', 'adtcore:type': 'DEVC/K', 'adtcore:uri': '/sap/bc/adt/packages/z001'
    }] as never : []);

    await expect(new AbapCreationResolver(adt, policy).resolve([{
      objectType: 'FUNCTION_GROUP_INCLUDE', objectName: '001', description: 'Include',
      parentFunctionGroup: 'ZMCP_ADT_TEST', source: 'DATA gv_zmcp_adt_test001 TYPE i VALUE 1.'
    }])).resolves.toEqual([expect.objectContaining({
      objectType: 'FUNCTION_GROUP_INCLUDE',
      objectName: 'LZMCP_ADT_TEST001',
      creationName: '001',
      adtType: 'FUGR/I',
      objectUrl: '/sap/bc/adt/functions/groups/zmcp_adt_test/includes/lzmcp_adt_test001',
      sourceUrl: '/sap/bc/adt/functions/groups/zmcp_adt_test/includes/lzmcp_adt_test001/source/main',
      packageName: 'Z001'
    })]);
  });

  it('rejects an invalid function-group include suffix', async () => {
    await expect(new AbapCreationResolver(client(), policy).resolve([{
      objectType: 'FUNCTION_GROUP_INCLUDE', objectName: 'TOOLONG', description: 'Include',
      parentFunctionGroup: 'ZFG', source: 'FUNCTION-POOL zfg.'
    }])).rejects.toThrow('three-character include suffix');
  });
});
