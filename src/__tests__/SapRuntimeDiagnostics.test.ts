import { sapRuntimeDiagnostic } from '../lib/SapRuntimeDiagnostics';

describe('SAP runtime diagnostic evidence', () => {
  it('recognizes a nested HTTP 500 RABAX response without returning backend data', () => {
    const result = sapRuntimeDiagnostic({ parent: { response: {
      status: 500, body: '<html>RABAX_STATE SECRET https://private-host</html>'
    } } });
    expect(result).toMatchObject({ category: 'SAP_RUNTIME_DUMP', guidance: expect.stringContaining('ST22') });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|private-host|<html>/);
  });

  it.each([
    { response: { status: 500, body: 'ordinary ICF failure' } },
    { response: { status: 403, body: 'RABAX_STATE' } },
    new Error('RABAX_STATE'),
    { response: { status: 500, body: `${'x'.repeat(16384)} RABAX_STATE` } }
  ])('does not infer a dump from insufficient or out-of-budget evidence (%#)', error => {
    expect(sapRuntimeDiagnostic(error)).toBeUndefined();
  });
});
