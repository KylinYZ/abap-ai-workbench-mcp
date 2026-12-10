// 文本元素协议层格式测试：S/4 真机实测的 @MaxLength 每符号指令布局（DS512 一致性要求）
import {
  TextElementsResourceUnavailableError,
  formatTextElements,
  getTextElements,
  isTextElementsNotFound,
  parseTextElements,
  probeTextElementsProgram,
  textElementsUrl
} from '../adt/api/textelements';
import { ADTClient } from '../adt/AdtClient';
import { AdtErrorException, fromError, fromResponse, isAdtError, isCsrfError, isHttpError } from '../adt/AdtException';
import { HttpClientException, type AdtHTTP, type HttpClientResponse } from '../adt/AdtHTTP';

describe('textelements plain format (S/4 DS512 verified)', () => {
  it('emits one @MaxLength directive per symbol, defaulting to 132', () => {
    const body = formatTextElements(
      [{ id: '001', text: 'Probe first text' }, { id: '002', text: 'Probe second text', maxLength: 60 }],
      'symbols'
    );
    expect(body).toBe('@MaxLength:132\n001=Probe first text\n\n@MaxLength:60\n002=Probe second text\n');
  });

  it('round-trips symbols through parse with the directive preserved', () => {
    const body = formatTextElements([{ id: '001', text: 'Hello', maxLength: 132 }], 'symbols');
    const parsed = parseTextElements(body);
    expect(parsed).toEqual([{ id: '001', text: 'Hello', maxLength: 132 }]);
  });

  it('keeps selections and headings layouts unchanged', () => {
    expect(formatTextElements([{ id: 'P_BUKRS', text: 'Company Code' }], 'selections'))
      .toBe('P_BUKRS=Company Code\n');
    expect(formatTextElements([{ id: 'LISTHEADER', text: 'Report Title' }], 'headings'))
      .toBe('LISTHEADER=Report Title');
  });

  it('builds the text pool subresource URL per object type', () => {
    expect(textElementsUrl('PROG/P', 'ZTXTPOOL')).toBe('/sap/bc/adt/textelements/programs/ztxtpool');
    expect(textElementsUrl('CLAS/OC', 'ZCL_DEMO')).toBe('/sap/bc/adt/textelements/classes/zcl_demo');
  });
});

describe('textelements read diagnostics', () => {
  const url = '/sap/bc/adt/textelements/programs/ztxtpool';
  const programXml = '<program adtcore:name="ZTXTPOOL" adtcore:type="PROG/P"/>';

  function httpMock(notFound: boolean) {
    const request = jest.fn(async (requestedUrl: string) => {
      if (requestedUrl === `${url}/source/symbols` && notFound)
        throw Object.assign(new Error('Not found'), { status: 404 });
      if (requestedUrl === '/sap/bc/adt/programs/programs/ztxtpool')
        return { body: programXml };
      return { body: '@MaxLength:132\n001=Hello\n' };
    });
    return { request };
  }

  it('keeps the legacy empty read on an exact 404', async () => {
    const http = httpMock(true);
    const result = await getTextElements(http as any, url);
    expect(result).toEqual({ textElements: [], programName: 'ztxtpool' });
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it('passes non-404 errors unchanged', async () => {
    const http = httpMock(false);
    const denied = Object.assign(new Error('Denied'), { status: 403 });
    http.request.mockRejectedValueOnce(denied);
    await expect(getTextElements(http as any, url, 'symbols', { strict: true }))
      .rejects.toBe(denied);
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a confirmed program whose ADT text resource is missing', async () => {
    const http = httpMock(true);
    const error = await getTextElements(http as any, url, 'symbols', { strict: true })
      .catch(candidate => candidate);
    expect(error).toBeInstanceOf(TextElementsResourceUnavailableError);
    expect(error).toMatchObject({
      code: 'TEXT_ELEMENTS_RESOURCE_UNAVAILABLE',
      programName: 'ZTXTPOOL',
      categories: ['symbols']
    });
    expect(http.request.mock.calls.map(call => call[0])).toEqual([
      `${url}/source/symbols`,
      '/sap/bc/adt/programs/programs/ztxtpool'
    ]);
  });

  it('passes the original 404 when the program host is absent', async () => {
    const http = httpMock(true);
    const resourceError = AdtErrorException.create(404, {}, 'TEXT_RESOURCE', 'Missing texts');
    const hostError = AdtErrorException.create(404, {}, 'PROGRAM_NOT_FOUND', 'Missing program');
    http.request.mockRejectedValueOnce(resourceError).mockRejectedValueOnce(hostError);
    await expect(getTextElements(http as any, url, 'symbols', { strict: true }))
      .rejects.toBe(hostError);
    expect(http.request).toHaveBeenCalledTimes(2);
  });

  it('rejects a program host with the wrong identity', async () => {
    const http = httpMock(true);
    http.request.mockRejectedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ body: '<program adtcore:name="ZOTHER" adtcore:type="PROG/P"/>' });
    await expect(getTextElements(http as any, url, 'symbols', { strict: true }))
      .rejects.toThrow('Program host GET did not return the requested PROG/P metadata');
  });

  it('can disable the bounded host probe while retaining strict 404s', async () => {
    const http = httpMock(true);
    await expect(getTextElements(http as any, url, 'symbols', {
      strict: true,
      probeProgram: false
    })).rejects.toMatchObject({ status: 404 });
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it('uses exact numeric status for the shared classifier', () => {
    const notFound = Object.assign(new Error('Not found'), { status: 404 });
    const authError = Object.assign(new Error('Denied'), { status: 401 });
    const rawMessage = new Error('HTTP 404: Not found');
    expect(isTextElementsNotFound(notFound)).toBe(true);
    expect(isTextElementsNotFound(authError)).toBe(false);
    expect(isTextElementsNotFound(rawMessage)).toBe(false);
  });

  it('validates the program identity during the host probe', async () => {
    const http = httpMock(false);
    await expect(probeTextElementsProgram(http as any, 'ZTXTPOOL')).resolves.toBeUndefined();
    await expect(probeTextElementsProgram(http as any, 'bad name'))
      .rejects.toThrow('Invalid text elements program name');
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  function response(status: number, body = ''): HttpClientResponse {
    return { status, statusText: 'Test response', headers: {}, body };
  }

  function httpError(status: number, body = 'HTTP error') {
    return fromError(new HttpClientException(
      body, undefined, status, undefined, { url }, response(status, body)
    ));
  }

  it('recognizes actual ADT XML, response-only, err-only and wrapped HTTP 404s', () => {
    const xml = '<exc:exception><type id="NOT_FOUND"/><message>Resource absent</message></exc:exception>';
    const xmlError = fromResponse(xml, response(404, xml));
    const wrapped = httpError(404);
    expect(isAdtError(xmlError)).toBe(true);
    expect(isHttpError(wrapped)).toBe(true);
    for (const error of [xmlError, wrapped, fromResponse('', response(404)),
      AdtErrorException.create(404, {}, 'NOT_FOUND', 'Absent'),
      { response: { status: 404 } }, { status: 404 }, { status: 404, response: { status: 404 } }]) {
      expect(isTextElementsNotFound(error)).toBe(true);
    }
  });

  it('rejects message matches, string statuses, conflicting codes and CSRF exceptions', () => {
    const csrf = fromResponse('CSRF required', response(404));
    expect(isCsrfError(csrf)).toBe(true);
    for (const error of [undefined, null, 'HTTP 404', new Error('Failure 404'), { err: 404 },
      { status: '404' }, { response: { status: '404' } },
      { status: 403, response: { status: 404 } }, { status: 404, response: { status: 401 } },
      new AdtErrorException(401, {}, '', 'Denied', undefined, undefined, undefined, response(404)),
      new AdtErrorException(404, {}, '', 'Absent', undefined, undefined, undefined, response(403)), csrf]) {
      expect(isTextElementsNotFound(error)).toBe(false);
    }
  });

  it.each(['symbols', 'selections', 'headings'] as const)('returns a successful empty %s response without probing', async category => {
    const request = jest.fn().mockResolvedValue({ body: '' });
    await expect(getTextElements({ request } as unknown as AdtHTTP, url, category, { strict: true }))
      .resolves.toEqual({ textElements: [], programName: 'ztxtpool' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(`${url}/source/${category}`, { headers: { Accept: 'text/plain' } });
  });

  it('returns populated strict reads with the existing parser and no host request', async () => {
    const http = httpMock(false);
    await expect(getTextElements(http as unknown as AdtHTTP, url, 'symbols', { strict: true }))
      .resolves.toEqual({ programName: 'ztxtpool', textElements: [{ id: '001', text: 'Hello', maxLength: 132 }] });
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 405, 415, 500])('preserves typed HTTP %s at the resource and host boundaries', async status => {
    const failure = httpError(status, 'Backend failure mentioning 404');
    expect(isTextElementsNotFound(failure)).toBe(false);
    const request = jest.fn().mockRejectedValue(failure);
    await expect(getTextElements({ request } as unknown as AdtHTTP, url, 'symbols', { strict: true }))
      .rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockReset().mockRejectedValueOnce(AdtErrorException.create(404, {}, '', 'No text resource'))
      .mockRejectedValueOnce(failure);
    await expect(getTextElements({ request } as unknown as AdtHTTP, url, 'symbols', { strict: true }))
      .rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['symbols', 'selections', 'headings'] as const)('retries %s once on numeric 406 using its ADT media type', async category => {
    const request = jest.fn().mockRejectedValueOnce(httpError(406)).mockResolvedValueOnce({ body: '001=Hello' });
    await expect(getTextElements({ request } as unknown as AdtHTTP, url, category, { strict: true }))
      .resolves.toEqual({ textElements: [{ id: '001', text: 'Hello' }], programName: 'ztxtpool' });
    expect(request.mock.calls).toEqual([
      [`${url}/source/${category}`, { headers: { Accept: 'text/plain' } }],
      [`${url}/source/${category}`, { headers: { Accept: `application/vnd.sap.adt.textelements.${category}.v1` } }]
    ]);
  });

  it('preserves a second 406 and applies the existing host diagnostic after a fallback 404', async () => {
    const failure = httpError(406);
    const request = jest.fn().mockRejectedValue(failure);
    const h = { request } as unknown as AdtHTTP;
    await expect(getTextElements(h, url, 'symbols', { strict: true })).rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(2);
    request.mockReset().mockRejectedValueOnce(failure).mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce({ body: programXml });
    await expect(getTextElements(h, url, 'symbols', { strict: true })).rejects.toBeInstanceOf(TextElementsResourceUnavailableError);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    [url, {}, { status: 406 }],
    ['/sap/bc/adt/textelements/classes/zcl_test', { strict: true }, { status: 406 }],
    [url, { strict: true }, new Error('HTTP 406')],
    [url, { strict: true }, { status: 406, response: { status: 403 } }]
  ] as const)('does not negotiate for internal reads, unverified URIs or ambiguous errors', async (base, options, error) => {
    const request = jest.fn().mockRejectedValue(error);
    await expect(getTextElements({ request } as unknown as AdtHTTP, base, 'symbols', options)).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('preserves a transport timeout with 404 in its message', async () => {
    const failure = fromError(new HttpClientException('Timed out for program Z404', 'ETIMEDOUT', undefined, undefined, { url }));
    const request = jest.fn().mockRejectedValue(failure);
    await expect(getTextElements({ request } as unknown as AdtHTTP, url, 'symbols', { strict: true }))
      .rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    '/sap/bc/adt/programs/programs/ztxtpool',
    '/sap/bc/adt/textelements/classes/zcl_test',
    '/sap/bc/adt/textelements/functiongroups/zgroup',
    `${url}/`, `${url}?x=1`, `${url}#fragment`, `${url}/source/symbols`,
    '/sap/bc/adt/textelements/programs/..%2Fzother',
    '/sap/bc/adt/textelements/programs/%252FNS%252FZPROG',
    '/sap/bc/adt/textelements/programs/%ZZ',
    `https://example.invalid${url}`
  ])('derives no host or alternative resource from raw URI %s', async rawUrl => {
    const failure = httpError(404);
    const request = jest.fn().mockRejectedValue(failure);
    await expect(getTextElements({ request } as unknown as AdtHTTP, rawUrl, 'symbols', { strict: true }))
      .rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(`${rawUrl}/source/symbols`, { headers: { Accept: 'text/plain' } });
  });

  it('probes a namespaced program once with GET and matching metadata', async () => {
    const request = jest.fn().mockResolvedValue({ body: '<program adtcore:name="/NS/ZPROG" adtcore:type="PROG/P"/>' });
    await expect(probeTextElementsProgram({ request } as unknown as AdtHTTP, '/NS/ZPROG')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith('/sap/bc/adt/programs/programs/%2Fns%2Fzprog', { qs: {} });
  });

  it.each(['<html>Login required</html>', '<program adtcore:name="ZTXTPOOL" adtcore:type="CLAS/OC"/>',
    '<program adtcore:type="PROG/P"/>'])('rejects nonmatching host documents', async body => {
    const request = jest.fn().mockResolvedValue({ body });
    await expect(probeTextElementsProgram({ request } as unknown as AdtHTTP, 'ZTXTPOOL')).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('bounds aggregate diagnostics and preserves the original cause', () => {
    const failure = new Error('private backend body '.repeat(100));
    const error = new TextElementsResourceUnavailableError('ZTXTPOOL', ['headings', 'symbols', 'symbols', 'selections'], failure);
    expect(error.categories).toEqual(['symbols', 'selections', 'headings']);
    expect(error.message.length).toBeLessThan(250);
    expect(error.message).not.toContain('private backend body');
    expect(error.cause).toBe(failure);
    expect(isTextElementsNotFound(error)).toBe(false);
  });

  it('forwards the optional strict read setting through ADTClient', async () => {
    const client = new ADTClient('https://offline.invalid', 'test', 'test');
    const request = jest.spyOn(client.httpClient, 'request').mockRejectedValue(httpError(404));
    try {
      await expect(client.getTextElements(url, 'symbols', { strict: true, probeProgram: false }))
        .rejects.toMatchObject({ status: 404 });
      await expect(client.getTextElements(url)).resolves.toEqual({ textElements: [], programName: 'ztxtpool' });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
    }
  });
});
