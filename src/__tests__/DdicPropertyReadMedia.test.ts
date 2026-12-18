import { vi } from 'vitest';
import { AdtErrorException } from '../adt/AdtException.js';
import type { AdtHTTP } from '../adt/AdtHTTP.js';
import { getDataElementProperties, getDomainProperties } from '../adt/api/objectcontents.js';

const dtelUrl = '/sap/bc/adt/ddic/dataelements/zexample';
const domainUrl = '/sap/bc/adt/ddic/domains/zexample';
const dtelV1 = 'application/vnd.sap.adt.dataelements.v1+xml';
const dtelV2 = 'application/vnd.sap.adt.dataelements.v2+xml';
const domainV1 = 'application/vnd.sap.adt.domains.v1+xml';
const domainV2 = 'application/vnd.sap.adt.domains.v2+xml';
const dtel = '<wb:wbobj core:name="ZEXAMPLE"><core:packageRef core:name="ZPKG"/><de:dataElement>'
  + '<de:dataType>NUMC</de:dataType><de:dataTypeLength>000003</de:dataTypeLength>'
  + '<de:shortFieldLabel>007</de:shortFieldLabel><de:changeDocument>true</de:changeDocument>'
  + '</de:dataElement></wb:wbobj>';
const domain = '<d:domain core:name="ZEXAMPLE"><d:content>'
  + '<d:typeInformation><d:datatype>CHAR</d:datatype><d:length>4</d:length></d:typeInformation>'
  + '<d:outputInformation><d:lowercase>true</d:lowercase></d:outputInformation>'
  + '<d:valueInformation><d:fixValues>'
  + '<d:fixValue><d:low>0001</d:low><d:high>0009</d:high><d:text>First</d:text></d:fixValue>'
  + '<d:fixValue><d:low>0</d:low><d:text>0</d:text></d:fixValue>'
  + '</d:fixValues></d:valueInformation></d:content></d:domain>';

function httpFailure(status: number) {
  return AdtErrorException.create({ status, statusText: 'SAP error', body: '', headers: {} }, {});
}

function mockAdt() {
  const request = vi.fn<AdtHTTP['request']>();
  return { request, http: { request } as unknown as AdtHTTP };
}

describe('DDIC property media negotiation', () => {
  it.each([dtelV2, dtelV1])('parses the data element when negotiated as %s', async contentType => {
    const { request, http } = mockAdt();
    request.mockResolvedValue({ body: dtel, headers: { 'content-type': contentType }, status: 200, statusText: 'OK' });
    const requestedAccept = dtelV2 + ', ' + dtelV1 + ';q=0.9';
    expect(await getDataElementProperties(http, dtelUrl, 'inactive')).toMatchObject({
      metaData: { name: 'ZEXAMPLE', packageName: 'ZPKG' },
      properties: { dataType: 'NUMC', dataTypeLength: 3, changeDocument: true, fieldLabels: { shortFieldLabel: '007' } },
      media: { contentType, usedFallback: false, requestedAccept }
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(dtelUrl, {
      method: 'GET', qs: { version: 'inactive' }, headers: { Accept: requestedAccept }
    });
  });

  it('retains the original default Accept for domain reads after two media refusals', async () => {
    const { request, http } = mockAdt();
    request.mockRejectedValueOnce(httpFailure(406)).mockRejectedValueOnce(httpFailure(406));
    request.mockResolvedValueOnce({ body: domain, headers: {}, status: 200, statusText: 'OK' });
    const result = await getDomainProperties(http, domainUrl, 'active');
    expect(result.properties).toMatchObject({
      typeInformation: { datatype: 'CHAR', length: 4 }, outputInformation: { lowercase: true },
      valueInformation: { fixValues: [{ low: '0001', high: '0009', text: 'First' }, { low: '0', text: '0' }] }
    });
    expect(result.media).toEqual({ requestedAccept: '*/*', usedFallback: true });
    expect(request.mock.calls).toEqual([domainV2 + ', ' + domainV1 + ';q=0.9', domainV1, '*/*'].map(Accept => [
      domainUrl, { method: 'GET', qs: { version: 'active' }, headers: { Accept } }
    ]));
  });

  it.each([401, 403, 404, 500])('propagates HTTP %d without retrying', async status => {
    const { request, http } = mockAdt();
    const failure = httpFailure(status);
    request.mockRejectedValueOnce(failure);
    await expect(getDomainProperties(http, domainUrl)).rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops fallback when the v1 request returns an authorization error', async () => {
    const { request, http } = mockAdt();
    const denied = httpFailure(403);
    request.mockRejectedValueOnce(httpFailure(406)).mockRejectedValueOnce(denied);
    await expect(getDataElementProperties(http, dtelUrl)).rejects.toBe(denied);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
