import { AdtErrorException } from '../adt/AdtException';
import { backendDiagnostic, previewDiagnosticError } from '../safe/PreviewDiagnostics';

describe('PreviewDiagnostics', () => {
  it.each([
    [new AdtErrorException(400, {}, '', 'No URI-Mapping defined for URI /sap/bc/adt/cts/transportchecks'), 'URI_MAPPING_MISSING', 400],
    [Object.assign(new Error('No URI-Mapping defined for URI'), { response: { status: 403 } }), 'AUTHORIZATION_DENIED', 403],
    [new AdtErrorException(0, {}, '', 'User is not authorized'), 'AUTHORIZATION_DENIED', undefined],
    [Object.assign(new Error('read failed'), { status: 404 }), 'HTTP_ERROR', 404],
    [Object.assign(new Error('read failed'), { response: { status: 500 } }), 'HTTP_ERROR', 500],
    [Object.assign(new Error('read failed'), { code: 'ETIMEDOUT' }), 'TIMEOUT', undefined],
    [Object.assign(new Error('read failed'), { status: 504 }), 'TIMEOUT', 504],
    [new Error('request timed out'), 'TIMEOUT', undefined],
    [Object.assign(new Error('read failed'), { code: 'ECONNRESET' }), 'CONNECTION_INTERRUPTED', undefined],
    [new Error('unexplained backend failure'), 'UNCLASSIFIED_FAILURE', undefined]
  ])('classifies backend evidence without treating every HTTP failure as a missing mapping (#%#)', (error, category, httpStatus) => {
    expect(backendDiagnostic(error)).toMatchObject({ category });
    expect(backendDiagnostic(error).httpStatus).toBe(httpStatus);
  });

  it.each([
    ['400', 'Session timed out', 'SESSION_EXPIRED', 400],
    ['403', 'Session has expired', 'SESSION_EXPIRED', 403],
    ['403', 'User is not authorized', 'AUTHORIZATION_DENIED', 403],
    ['400', 'No URI-Mapping defined for URI', 'URI_MAPPING_MISSING', 400]
  ] as const)('separates explicit session expiry from ordinary %s failures (%#)', (_status, message, category, httpStatus) => {
    const error = new AdtErrorException(Number(_status), {}, '', message);
    expect(backendDiagnostic(error)).toMatchObject({ category, httpStatus });
    const failure = previewDiagnosticError(error, 'CTS_PREFLIGHT', {
      operation: 'CTS preflight', objectName: 'ZPKG', endpoint: '/sap/bc/adt/cts/transportchecks'
    });
    expect(failure.cause).toBe(category === 'SESSION_EXPIRED' ? error : undefined);
    expect(failure.message).toContain(category);
  });

  it('reads nested ADT transport errors and emits only bounded diagnostic fields', () => {
    const secret = 'Authorization: Bearer secret-token password=plain-secret C:\\private\\source.abap WRITE confidential_source.';
    const error = Object.assign(new Error(secret), {
      parent: new AdtErrorException(400, {}, '', secret, undefined, undefined,
        'No URI-Mapping defined for URI https://user:pass@example.test/private?token=secret')
    });
    const response = previewDiagnosticError(error, 'CTS_PREFLIGHT', {
      operation: 'Import CTS preflight', objectName: 'ZPACKAGE', endpoint: '/sap/bc/adt/cts/transportchecks'
    }).toResponse();
    expect(response).toMatchObject({ error: { stage: 'CTS_PREFLIGHT', details: { diagnostic: {
      category: 'URI_MAPPING_MISSING', httpStatus: 400, existingRequestValidation: 'REQUIRED', compatibilityFallback: 'UNPROVEN_FOR_THIS_WORKFLOW'
    } } } });
    const serialized = JSON.stringify(response);
    for (const excluded of ['secret', 'private', 'confidential_source', 'user:pass', 'Bearer', 'Authorization']) {
      expect(serialized).not.toContain(excluded);
    }
    expect(serialized).toContain('SE09/SE10');
    expect(serialized).toContain('An existing request still requires');
  });
});
