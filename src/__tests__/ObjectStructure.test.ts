import { ADTClient } from '../adt/index.js';

describe('objectStructure class include links', () => {
  const objectUrl = '/sap/bc/adt/oo/classes/zcl_sample';
  const links = [
    { href: 'includes/definitions', rel: 'source' },
    { href: 'includes/definitions/versions', rel: 'versions' }
  ];

  it.each([0, 1, 2])('parses a class include with %i atom links', async linkCount => {
    const expectedLinks = links.slice(0, linkCount);
    const linkXml = expectedLinks.map(link => `<atom:link href="${link.href}" rel="${link.rel}"/>`).join('');
    const body = `
      <class:abapClass xmlns:class="http://www.sap.com/adt/oo/classes"
        xmlns:abapsource="http://www.sap.com/adt/abapsource"
        xmlns:atom="http://www.w3.org/2005/Atom" class:visibility="public">
        <class:include class:includeType="definitions" abapsource:sourceUri="includes/definitions">${linkXml}</class:include>
      </class:abapClass>`;
    const client = new ADTClient('https://dev.example.test', 'TEST_USER', 'not-used', '100', 'EN');
    const request = jest.spyOn(client.httpClient, 'request').mockResolvedValue({
      status: 200, statusText: 'OK', headers: {}, body
    });

    const result = await client.objectStructure(objectUrl, 'active');

    expect(request).toHaveBeenCalledWith(objectUrl, { qs: { version: 'active' } });
    expect(result).toMatchObject({
      objectUrl,
      includes: [{ 'class:includeType': 'definitions', 'abapsource:sourceUri': 'includes/definitions', links: expectedLinks }]
    });
  });
});
