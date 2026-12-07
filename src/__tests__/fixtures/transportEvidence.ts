import type { TransportQueryResult } from '../../safe/ExistingTransportValidation';

/** datapreview omits initial values but retains the projected column schema. */
export function transportEvidenceFixture(options: {
  request?: string;
  task?: string;
  objectName?: string;
  objectType?: string;
  packageName?: string;
  user?: string;
} = {}) {
  const request = options.request ?? 'DEVK900001';
  const taskNumber = options.task ?? 'DEVK900002';
  const objectName = options.objectName ?? 'ZTEST';
  const objectType = options.objectType ?? 'PROG';
  const header: Record<string, unknown> = { TRKORR: request, TRSTATUS: 'D', TRFUNCTION: 'K', AS4USER: 'REQUEST_OWNER' };
  const task: Record<string, unknown> = {
    TRKORR: taskNumber, STRKORR: request, TRSTATUS: 'D', TRFUNCTION: 'S', AS4USER: options.user ?? 'DEVEL'
  };
  const directory: Record<string, unknown> = {
    PGMID: 'R3TR', OBJECT: objectType, OBJ_NAME: objectName, DEVCLASS: options.packageName ?? 'ZPKG'
  };
  const registration: Record<string, unknown> = {
    TRKORR: taskNumber, PGMID: 'R3TR', OBJECT: objectType, OBJ_NAME: objectName, LOCKFLAG: 'X'
  };
  const query = jest.fn(async (sql: string): Promise<TransportQueryResult> => {
    let values: Record<string, unknown>[];
    if (/FROM e070 WHERE trkorr/.test(sql)) values = [header];
    else if (/FROM e070 WHERE strkorr/.test(sql)) values = [task];
    else if (/FROM tadir/.test(sql)) values = [directory];
    else if (/FROM e071/.test(sql)) values = [registration];
    else throw new Error('Unexpected CTS evidence query.');
    const fields = /^SELECT (.+) FROM/i.exec(sql)![1].split(',').map(field => field.trim().toUpperCase());
    return { columns: fields.map(name => ({ name })), values: JSON.parse(JSON.stringify(values)) };
  });
  return { query, header, task, directory, registration };
}
