import { adtHttpStatus, isAdtError, isAdtException, isCsrfError, isSessionExpiredError } from '../adt/index.js';

// Only fixed labels and numeric status codes may leave the HTTP boundary.
export function sapFailure(error: unknown) {
  if (!isAdtException(error)) return undefined;
  const httpStatus = adtHttpStatus(error) ?? (isAdtError(error) ? error.err : undefined);
  const type = isAdtError(error) ? error.type : '';
  const detail = (reason: string, nextAction: string) => ({ reason, httpStatus, nextAction });
  if (isCsrfError(error) && httpStatus === 403) {
    return detail('CSRF_REQUIRED', 'Refresh the SAP session and inspect pending writes before continuing.');
  }
  if (isSessionExpiredError(error)) {
    return detail('SESSION_EXPIRED', 'Check SAP login and reconnect the session.');
  }
  switch (httpStatus) {
    case 403: return detail('AUTHORIZATION_DENIED', 'Check SAP authorizations for this operation and object.');
    case 404:
      if (/ExceptionResourceNotFound|ExceptionObjectNotFound/i.test(type)) {
        return detail('OBJECT_NOT_FOUND', 'Check the object name, type and version in ADT.');
      }
      if (/ExceptionResourceNotMapped|ExceptionNoResource|ExceptionUriNotMapped/i.test(type)) {
        return detail('RESOURCE_UNAVAILABLE', 'Check ADT Discovery for this resource and SAP release.');
      }
      return detail('NOT_FOUND_UNRESOLVED', 'Check both the ADT resource and the requested object.');
    case 406:
    case 415: return detail('MEDIA_TYPE_UNSUPPORTED', 'Check the media types supported by this SAP release.');
    case 423: return detail(/InvalidLockHandle/i.test(type) ? 'LOCK_INVALID' : 'LOCK_CONFLICT',
      'Inspect the SAP lock owner and stateful session before preparing a new change.');
    default: return undefined;
  }
}
