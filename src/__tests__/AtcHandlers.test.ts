import type { ADTClient } from '../adt/index.js';
import { ErrorCode } from '../lib/McpErrorCompat.js';
import { AtcResponseParseError, createAtcRun } from '../adt/api/atc.js';
import { AtcHandlers } from '../handlers/AtcHandlers';

describe('AtcHandlers raw ADT additions', () => {
  it('reads ATC documentation from the exact URI', async () => {
    const client = { atcDocumentation: jest.fn().mockResolvedValue('<html>Help</html>') };
    const handlers = new AtcHandlers(client as unknown as ADTClient);
    const tool = handlers.getTools().find(candidate => candidate.name === 'atcDocumentation');

    expect(tool).toMatchObject({
      inputSchema: { required: ['docUri'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false }
    });
    await handlers.handle('atcDocumentation', { docUri: '/sap/bc/adt/atc/doc/1' });
    expect(client.atcDocumentation).toHaveBeenCalledWith('/sap/bc/adt/atc/doc/1');
  });
});

describe('AtcHandlers ADT diagnostics', () => {
  it('reports worklist allocation failure before submitting an ATC run', async () => {
    const request = jest.fn().mockRejectedValue(Object.assign(new Error('SECRET'), { response: { status: 500 } }));
    const client = { createAtcRun: jest.fn(() => createAtcRun({ request } as never, 'DEFAULT', '/object')) };
    const handlers = new AtcHandlers(client as unknown as ADTClient);
    await expect(handlers.handle('createAtcRun', { variant: 'DEFAULT', mainUrl: '/object' })).rejects.toMatchObject({
      data: { stage: 'ATC_VARIANT', endpoint: '/sap/bc/adt/atc/worklists', method: 'POST', httpStatus: 500 }
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('includes the actual start endpoint and HTTP category for a failed ATC run', async () => {
    const client = {
      createAtcRun: jest.fn(() => createAtcRun({ request: jest.fn().mockResolvedValueOnce({ body: 'ABCD' }).mockRejectedValue(
        Object.assign(new Error('SECRET'), { response: { status: 400 } })
      ) } as never, 'DEFAULT', '/object'))
    };
    const handlers = new AtcHandlers(client as unknown as ADTClient);

    await expect(handlers.handle('createAtcRun', { variant: 'DEFAULT', mainUrl: '/object' }))
      .rejects.toMatchObject({
        code: ErrorCode.InternalError,
        message: expect.stringContaining('Create ATC run failed (HTTP_ERROR)'),
        data: {
          operation: 'Create ATC run',
          stage: 'ATC_SUBMISSION',
          endpoint: '/sap/bc/adt/atc/runs',
          method: 'POST',
          category: 'HTTP_ERROR',
          httpStatus: 400
        }
      });
  });

  it('includes the worklist endpoint and response parse category without raw XML', async () => {
    const client = {
      atcWorklists: jest.fn().mockRejectedValue(new AtcResponseParseError({
        stage: 'ATC_WORKLIST_RESPONSE',
        endpoint: '/sap/bc/adt/atc/worklists/{runResultId}',
        method: 'GET'
      }))
    };
    const handlers = new AtcHandlers(client as unknown as ADTClient);

    await expect(handlers.handle('atcWorklists', { runResultId: 'RUN' }))
      .rejects.toMatchObject({
        code: ErrorCode.InternalError,
        message: expect.stringContaining('Get ATC worklist failed (RESPONSE_PARSE_FAILED)'),
        data: {
          operation: 'Get ATC worklist',
          stage: 'ATC_WORKLIST_RESPONSE',
          endpoint: '/sap/bc/adt/atc/worklists/{runResultId}',
          method: 'GET',
          category: 'RESPONSE_PARSE_FAILED'
        }
      });
  });
});
