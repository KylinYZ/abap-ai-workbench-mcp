import {
  AdtHTTP,
  HttpClientException,
  HttpClientResponse,
  isHttpClientException,
  REQUEST_CANCELLED_CODE,
  RequestOptions
} from "./AdtHTTP"
import {
  fullParse,
  hasMessage,
  isNativeError,
  isNumber,
  isObject,
  isString,
  xmlArray
} from "./utilities"
import { isLeft } from "fp-ts/lib/These"
import * as t from "io-ts"
import reporter from "io-ts-reporters"
const ADTEXTYPEID = Symbol.for("ADT EXCEPTION")
const CSRFEXTYPEID = Symbol.for("BAD CSRF")
const HTTPEXTYPEID = Symbol.for("HTTP EXCEPTION")

export enum SAPRC {
  Success = "S",
  Info = "I",
  Warning = "W",
  Error = "E",
  CriticalError = "A",
  Exception = "X"
}
export interface ExceptionProperties {
  conflictText: string
  ideUser: string
  "com.sap.adt.communicationFramework.subType": string
  "T100KEY-ID": string
  "T100KEY-NO": string
}

const isResponse = (r: any): r is HttpClientResponse =>
  isObject(r) && !!r?.status && isString(r?.statusText)

export class AdtErrorException extends Error {
  get typeID(): symbol {
    return ADTEXTYPEID
  }

  public static create(
    resp: HttpClientResponse,
    properties: ExceptionProperties | Record<string, string>
  ): AdtErrorException
  public static create(
    err: number,
    properties: ExceptionProperties | Record<string, string>,
    type: string,
    message: string,
    parent?: Error,
    namespace?: string,
    localizedMessage?: string,
    response?: HttpClientResponse
  ): AdtErrorException
  public static create(
    errOrResponse: number | HttpClientResponse,
    properties: ExceptionProperties | Record<string, string>,
    type?: string,
    message?: string,
    parent?: Error,
    namespace?: string,
    localizedMessage?: string,
    response?: HttpClientResponse
  ): AdtErrorException {
    if (!isNumber(errOrResponse)) {
      return this.create(
        errOrResponse.status,
        properties,
        "",
        errOrResponse.statusText || "Unknown error in adt client",
        undefined,
        undefined,
        undefined,
        errOrResponse
      )
    } else {
      return new AdtErrorException(
        errOrResponse,
        properties,
        type!,
        message!,
        parent,
        namespace,
        localizedMessage,
        response
      )
    }
  }

  constructor(
    public readonly err: number,
    public readonly properties: ExceptionProperties | Record<string, string>,
    public readonly type: string,
    public readonly message: string,
    public readonly parent?: Error,
    public readonly namespace?: string,
    public readonly localizedMessage?: string,
    public readonly response?: HttpClientResponse
  ) {
    super()
  }
}

// tslint:disable-next-line:max-classes-per-file
class AdtCsrfException extends Error {
  get typeID(): symbol {
    return CSRFEXTYPEID
  }
  constructor(
    public readonly message: string,
    public readonly status: number
  ) {
    super()
  }
}
// tslint:disable-next-line:max-classes-per-file
class AdtHttpException extends Error {
  get typeID(): symbol {
    return HTTPEXTYPEID
  }
  get status(): number {
    if (isHttpClientException(this.parent)) return this.parent.status || 0
    const p: any = this.parent
    const status = p?.response?.status
    return isNumber(status) ? status : 0
  }
  get code() {
    const p: any = this.parent
    if (isHttpClientException(p)) return p.code
    return undefined
  }
  get message() {
    return this.parent.message
  }
  get name() {
    return this.parent.name
  }
  constructor(public readonly parent: Error) {
    super()
  }
}

export type AdtException =
  | AdtErrorException
  | AdtCsrfException
  | AdtHttpException

export function isAdtError(e: unknown): e is AdtErrorException {
  return (e as any)?.typeID === ADTEXTYPEID
}
export function isCsrfError(e: unknown): e is AdtCsrfException {
  return (e as any)?.typeID === CSRFEXTYPEID
}
export function isHttpError(e: unknown): e is AdtHttpException {
  return (e as any)?.typeID === HTTPEXTYPEID
}
export function isAdtException(e: unknown): e is AdtException {
  return isAdtError(e) || isCsrfError(e) || isHttpError(e)
}
export function adtHttpStatus(error: unknown): number | undefined {
  if (isHttpError(error) || isCsrfError(error)) return error.status || undefined
  if (isAdtError(error)) return error.response?.status
}
/** Identifies cancellation without exposing Axios-specific error details. */
export const isRequestCancelled = (e: unknown): boolean =>
  (typeof e === "object" &&
    e !== null &&
    "code" in e &&
    e.code === REQUEST_CANCELLED_CODE) ||
  (isHttpError(e) && e.code === REQUEST_CANCELLED_CODE)
export const isLoginError = (adtErr: AdtException) =>
  (isHttpError(adtErr) && adtErr.status === 401) ||
  (isAdtError(adtErr) && adtErr.response?.status === 401) || isCsrfError(adtErr)

const sessionExpiryText = /\bsession\s+(?:timed\s*out|timeout|expired|has expired)\b/i

/**
 * Identifies an expired ADT session without treating ordinary HTTP failures
 * as authentication failures. SAP may report expiry in the status text or
 * body of a 400 or 403 response, including responses outside the ADT XML format.
 */
export const isSessionExpiredError = (error: unknown): boolean => {
  if (!isAdtException(error)) return false
  if (isLoginError(error)) return true
  if (isAdtError(error) && error.err === 401) return true
  if (isHttpError(error) && [400, 403].includes(error.status)) {
    const response = isHttpClientException(error.parent) ? error.parent.response : undefined
    return [error.message, response?.statusText, response?.body]
      .some(text => typeof text === 'string' && sessionExpiryText.test(text))
  }
  if (isAdtError(error) && [400, 403].includes(error.response?.status ?? error.err)) {
    return [
      error.message,
      error.localizedMessage,
      error.response?.statusText,
      error.response?.body
    ].some(text => typeof text === 'string' && sessionExpiryText.test(text))
  }
  return false
}

const simpleError = (response: HttpClientResponse) =>
  new AdtErrorException(response.status, {}, "", `Error ${response.status}:${response.statusText}`,
    undefined, undefined, undefined, response)

const isCsrfException = (r: HttpClientResponse) =>
  (r.status === 403 && r.headers["x-csrf-token"] === "Required") ||
  (r.status === 400 && r.statusText === "Session timed out") // hack to get login refresh to work on expired sessions

export const fromResponse = (data: string, response: HttpClientResponse) => {
  if (isCsrfException(response)) return new AdtCsrfException(data || response.statusText, response.status)
  if (!data) return simpleError(response)
  if (data.match(/CSRF/)) return new AdtCsrfException(data, response.status)
  const raw = fullParse(data as string)
  const root = raw["exc:exception"]
  if (!root && response.status === 401) return simpleError(response)
  const getf = (base: any, idx: string) => (base ? base[idx] : "")
  const properties: Record<string, string> = {}
  xmlArray(root, "properties", "entry").forEach((p: any) => {
    properties[p["@_key"]] = `${p["#text"]}`
      .replace(/^\s+/, "")
      .replace(/\s+$/, "")
  })
  return new AdtErrorException(
    response.status,
    properties,
    root.type["@_id"],
    root.message["#text"],
    undefined,
    getf(root.namespace, "@_id"),
    getf(root.localizedMessage, "#text"),
    response
  )
}

export const fromError = (error: unknown): AdtException => {
  try {
    if (isAdtError(error)) return error

    if (isHttpClientException(error)) {
      if (error.response) {
        if (error.status === 401) return new AdtHttpException(error)
        try {
          return fromResponse(error.response.body, error.response)
        } catch (e) {}
      }
      return new AdtHttpException(error)
    }
    if (hasMessage(error))
      return new AdtErrorException(500, {}, "", error.message)
  } catch (error) {}
  return AdtErrorException.create(500, {}, "Unknown error", `${error}`) // hopefully will never happen
}

function fromExceptionOrResponse_int(
  errOrResp: HttpClientResponse | HttpClientException,
  config?: RequestOptions
): AdtException {
  try {
    if (isResponse(errOrResp)) return fromResponse(errOrResp.body, errOrResp)
    else return fromError(errOrResp)
  } catch (e) {
    return isResponse(errOrResp)
      ? AdtErrorException.create(errOrResp, {})
      : fromError(e)
  }
}

export function fromException(
  errOrResp: unknown,
  config?: RequestOptions
): AdtException {
  if (isAdtException(errOrResp)) return errOrResp
  if (
    !isResponse(errOrResp) &&
    (!isNativeError(errOrResp) ||
      (isNativeError(errOrResp) && !isHttpClientException(errOrResp)))
  )
    return AdtErrorException.create(500, {}, "Unknown error", `${errOrResp}`) // hopefully will never happen
  return fromExceptionOrResponse_int(errOrResp, config)
}

export function adtException(message: string, number = 0) {
  return new AdtErrorException(number, {}, "", message)
}

export function ValidateObjectUrl(url: string) {
  // 防御：调用方传 undefined/空串时给出可读错误而非 TypeError（战役缺陷 3——
  // 'match' undefined 对 MCP 调用方完全不透明）
  if (typeof url !== "string" || url.trim() === "") {
    throw new AdtErrorException(
      0,
      {},
      "BADOBJECTURL",
      "Invalid Object URL: an object source URL is required (e.g. /sap/bc/adt/oo/classes/<name>/source/main)"
    )
  }
  if (url.match(/^\/sap\/bc\/adt\/[a-z]+\/[a-zA-Z%\$]?[\w%]+/)) return // valid
  throw new AdtErrorException(
    0,
    {},
    "BADOBJECTURL",
    "Invalid Object URL:" + url
  )
}

export function ValidateStateful(h: AdtHTTP) {
  if (h.isStateful) return
  throw new AdtErrorException(
    0,
    {},
    "STATELESS",
    "This operation can only be performed in stateful mode"
  )
}
export const validateParseResult = <T>(parseResult: t.Validation<T>): T => {
  if (isLeft(parseResult)) {
    const messages = reporter.report(parseResult)
    throw adtException(messages.slice(0, 3).join("\n"))
  }
  return parseResult.right
}

export const isErrorMessageType = (x: string | SAPRC | undefined) =>
  !!`${x}`.match(/^[EAX]$/i)
