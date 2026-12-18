import { adtHttpStatus, fromException, isAdtError, isCsrfError, isHttpError } from "./AdtException"
import https from "https"
import type http from "node:http"
import {
  AdtException,
  adtException,
  isAdtException,
  isLoginError,
  LogCallback
} from "."
import { logError, logResponse } from "./requestLogger"
import { isString } from "./utilities"
import { AxiosHttpClient } from "./AxiosHttpClient"
import type { StatelessConcurrencyLimiter } from '../lib/StatelessConcurrencyLimiter.js'
import { Singleflight, stableRequestKey } from '../lib/Singleflight.js'
import { sourceCache } from '../lib/sourceCache.js'
import { AsyncLocalStorage } from 'node:async_hooks'

export type Method =
  | "get"
  | "GET"
  | "delete"
  | "DELETE"
  | "head"
  | "HEAD"
  | "options"
  | "OPTIONS"
  | "post"
  | "POST"
  | "put"
  | "PUT"
  | "patch"
  | "PATCH"
  | "purge"
  | "PURGE"
  | "link"
  | "LINK"
  | "unlink"
  | "UNLINK"

const FETCH_CSRF_TOKEN = "fetch"
const CSRF_TOKEN_HEADER = "x-csrf-token"
const SESSION_HEADER = "X-sap-adt-sessiontype"
const runningInNode =
  typeof process !== "undefined" &&
  process.versions != null &&
  process.versions.node != null
let lastClientId = 0
export enum session_types {
  stateful = "stateful",
  stateless = "stateless",
  keep = ""
}

export interface HttpResponse {
  body: string
}

export interface BasicCredentials {
  username: string
  password: string
}

export interface ClientOptions {
  headers?: Record<string, string>
  httpAgent?: http.Agent
  httpsAgent?: https.Agent
  baseURL?: string
  debugCallback?: LogCallback
  timeout?: number
  signal?: AbortSignal
  auth?: BasicCredentials
  keepAlive?: boolean
  restrictToConfiguredTarget?: boolean
  sessionEventCallback?: (event: SessionEvent) => void
  statelessLimiter?: StatelessConcurrencyLimiter
}

export type SessionEvent = {
  type: "keepalive-success" | "keepalive-failure" | "reconnect" | "logout" | "drop-session"
  status?: number
  errorType?: string
}

export interface RequestOptions extends ClientOptions {
  method?: Method
  headers?: Record<string, string>
  httpsAgent?: https.Agent
  qs?: Record<string, any>
  baseURL?: string
  timeout?: number
  auth?: BasicCredentials
  body?: string | Buffer
  url?: string
}

export type HeaderValue = string | string[] | number | boolean | null

export const isHeaderValue = (v: any): v is HeaderValue =>
  v === null ||
  typeof v === "string" ||
  typeof v === "number" ||
  typeof v === "boolean" ||
  (Array.isArray(v) && v.every(item => typeof item === "string"))

export type ResponseHeaders = Record<string, HeaderValue> &
  Partial<{ "set-cookie": string[] }>

export type BearerFetcher = () => Promise<string>
let adtRequestNumber = 0
export interface HttpClientResponse {
  body: string
  status: number
  statusText: string
  headers: ResponseHeaders
  request?: any
}

export interface RequestMetadata {
  adtRequestNumber?: number
  adtStartTime?: Date
}

export interface HttpClientOptions extends RequestOptions, RequestMetadata {
  url: string
}

/** Stable library-level code used when an AbortSignal cancels a request. */
export const REQUEST_CANCELLED_CODE = "ADT_REQUEST_CANCELLED"
/**
 * Abstract HTTP client
 * cookies, authentication and CSRF tokens usually handled by higher level intercacve
 */
export interface HttpClient {
  /**
   * HTTP request
   * @param options url, headers,...
   * @returns the result of the HTTP call
   *
   * expected to throw only AdtException errors
   */
  request: (options: HttpClientOptions) => Promise<HttpClientResponse>
}

export class HttpClientException extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly status: number | undefined,
    readonly config: ClientOptions | undefined,
    readonly request: HttpClientOptions,
    readonly response?: HttpClientResponse,
    readonly parent?: unknown
  ) {
    super(message)
  }
}
export const isHttpClientException = (
  error: unknown
): error is HttpClientException => error instanceof HttpClientException

interface SessionSnapshot {
  readonly cookies: Readonly<Record<string, string>>
  readonly cookieHeader: string
  readonly csrfToken: string
  readonly generation: number
}

function sessionSnapshot(generation: number, csrfToken = FETCH_CSRF_TOKEN, cookies: Record<string, string> = {}): SessionSnapshot {
  return Object.freeze({ cookies: Object.freeze(cookies), cookieHeader: Object.values(cookies).join('; '), csrfToken, generation })
}

export const cacheableReadRequest = new AsyncLocalStorage<boolean>()

function isRepositoryReadPost(url: string): boolean {
  const path = url.split(/[?#]/, 1)[0]
  return /^\/sap\/bc\/adt\/repository\/(?:nodestructure\/?$|informationsystem\/)/i.test(path) ||
    /\/validation(?:\/|$)/i.test(path)
}

function isReadOnlyRequest(url: string, method: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true
  if (method !== 'POST') return false
  const path = url.split(/[?#]/, 1)[0]
  return isRepositoryReadPost(path) ||
    /^\/sap\/bc\/adt\/(?:datapreview\/(?:freestyle|ddic)$|checkruns\/?$|navigation\/target$)/i.test(path) ||
    /^\/sap\/bc\/adt\/abapsource\/(?:codecompletion\/|typehierarchy$|prettyprinter$)/i.test(path)
}

function isDatapreviewBudgetError(error: AdtException, reusedSession: boolean): boolean {
  if (/query (?:budget|limit)|session limit|maximum number of queries/i.test(error.message)) return true
  if (!reusedSession) return false
  return (isHttpError(error) ? error.status : isAdtError(error) ? error.response?.status : undefined) === 500
}

const SESSION_PROBES = [
  { method: 'GET', url: '/sap/bc/adt/core/discovery' },
  { method: 'GET', url: '/sap/bc/adt/compatibility/graph' }
] as const

export class AdtHTTP {
  private sessionProbe = 0
  readonly baseURL: string
  readonly id: number
  readonly password?: string
  isClone: boolean = false
  private currentSession = session_types.stateless
  private _stateful: session_types = session_types.stateless
  private configuredSession = session_types.stateless
  private needKeepalive = false
  readonly keepAlive?: NodeJS.Timer
  private commonHeaders: Record<string, string>
  private bearer?: string
  private getToken?: BearerFetcher
  private auth?: BasicCredentials
  private httpclient: HttpClient
  private debugCallback?: LogCallback
  private loginPromise?: Promise<void>
  private session = sessionSnapshot(0)
  private authenticationPaused = false
  private datapreviewQueries = 0
  private readonly statelessLimiter?: StatelessConcurrencyLimiter
  private readonly singleflight = new Singleflight()
  private sessionEventCallback?: (event: SessionEvent) => void
  get isStateful(): boolean {
    return (
      this.stateful === session_types.stateful ||
      (this.stateful === session_types.keep &&
        this.currentSession === session_types.stateful)
    )
  }
  get stateful(): session_types {
    return this._stateful
  }
  set stateful(value: session_types) {
    this._stateful = value
    this.configuredSession = value
    if (value !== session_types.keep) this.currentSession = value
  }
  private applySessionMode(value: session_types) {
    this._stateful = value
    if (value !== session_types.keep) this.currentSession = value
  }
  get csrfToken() {
    return this.session.csrfToken
  }
  set csrfToken(token: string) {
    this.session = sessionSnapshot(this.session.generation, token, { ...this.session.cookies })
  }
  get loggedin(): boolean {
    return this.csrfToken !== FETCH_CSRF_TOKEN
  }
  constructor(
    baseURLOrClient: string | HttpClient,
    readonly username: string,
    password: string | BearerFetcher,
    readonly client: string,
    readonly language: string,
    config?: ClientOptions
  ) {
    if (
      !(baseURLOrClient && username && (password || !isString(baseURLOrClient)))
    )
      throw adtException(
        "Invalid ADTClient configuration: url, login and password are required"
      )
    this.baseURL = isString(baseURLOrClient) ? baseURLOrClient : ""
    this.id = lastClientId++
    if (isString(password)) this.password = password
    else this.getToken = password
    this.commonHeaders = {
      ...config?.headers,
      Accept: "*/*",
      "Cache-Control": "no-cache"
    }
    this.httpclient = isString(baseURLOrClient)
      ? new AxiosHttpClient(baseURLOrClient, config, client)
      : baseURLOrClient
    this.debugCallback = config?.debugCallback
    this.sessionEventCallback = config?.sessionEventCallback
    this.statelessLimiter = config?.statelessLimiter
    if (config?.keepAlive) {
      const timer = setInterval(() => this.keep_session(), 120000)
      // Keepalive must not prevent graceful process/test shutdown.
      timer.unref?.()
      this.keepAlive = timer
    }
  }

  login(): Promise<void> {
    this.resumeAuthentication()
    return this.loginSession()
  }
  private loginSession(refreshBearer = false): Promise<void> {
    if (this.authenticationPaused) return Promise.reject(adtException('The SAP session was explicitly logged out'))
    if (this.loginPromise) return this.loginPromise
    const observed = this.session.generation
    const qs: Record<string, string> = {}
    if (this.client) qs["sap-client"] = this.client
    if (this.language) qs["sap-language"] = this.language
    this.loginPromise = Promise.resolve().then(async () => {
      const bearer = this.getToken ? (refreshBearer ? undefined : this.bearer) ?? await this.getToken() : undefined
      if (this.authenticationPaused || this.session.generation !== observed) throw adtException('The SAP login was cancelled')
      if (bearer) this.bearer = bearer
      else this.auth = { username: this.username, password: this.password || '' }
      const fresh = sessionSnapshot(observed + 1)
      const response = await this.probeSession((url, method) => this.send(url, { method, qs }, fresh), true)
      if (this.session.generation !== observed) throw adtException('The SAP login was cancelled')
      this.session = this.snapshotFromResponse(fresh, response)
      this.datapreviewQueries = 0
    }).finally(() => {
      this.loginPromise = undefined
    })
    return this.loginPromise
  }
  async reconnect(): Promise<void> {
    this.applySessionMode(this.configuredSession)
    await this.loginSession(true)
    this.notifySessionEvent({ type: "reconnect" })
  }
  ascookies(): string {
    return this.session.cookieHeader
  }
  async logout(): Promise<void> {
    const previousMode = this.stateful
    const snapshot = this.session
    this.authenticationPaused = true
    this.resetLocalSessionState()
    this.applySessionMode(session_types.stateless)
    try {
      await this.send("/sap/public/bc/icf/logoff", {
        qs: this.client ? { 'sap-client': this.client } : undefined
      }, snapshot)
    } finally {
      // Keep configured credentials available for an explicit future login;
      // local session state must be cleared even when SAP logoff fails.
      this.bearer = undefined
      this.applySessionMode(previousMode)
      this.notifySessionEvent({ type: "logout" })
    }
  }
  async pauseAuthentication(): Promise<void> {
    this.authenticationPaused = true
    const snapshot = this.session
    this.resetLocalSessionState()
    if (snapshot.csrfToken !== FETCH_CSRF_TOKEN) {
      try {
        await this.send('/sap/public/bc/icf/logoff', {
          qs: this.client ? { 'sap-client': this.client } : undefined
        }, snapshot)
      } finally {
        this.bearer = undefined
      }
    } else {
      this.bearer = undefined
    }
  }
  resumeAuthentication(): void {
    this.authenticationPaused = false
  }
  async dropSession(): Promise<void> {
    const previousMode = this.stateful
    this.applySessionMode(session_types.stateless)
    try {
      await this.probeSession((url, method) => this._request(url, { method }))
    } finally {
      this.resetLocalSessionState()
      this.applySessionMode(previousMode)
      this.notifySessionEvent({ type: "drop-session" })
    }
  }
  request(
    url: string,
    config?: RequestOptions
  ): Promise<HttpClientResponse> {
    const options = config ?? {}
    const method = (options.method ?? 'GET').toUpperCase()
    const datapreview = this.isClone && !this.isStateful && method === 'POST' &&
      /^\/sap\/bc\/adt\/datapreview\/(freestyle|ddic)$/.test(url)
    const execute = () => this.requestWithSession(url, options, datapreview, isReadOnlyRequest(url, method))
    if (this.isClone && !this.isStateful && cacheableReadRequest.getStore() && !options.signal && (method === 'GET' || datapreview)) {
      const key = stableRequestKey([this.baseURL, this.client, this.username, this.language, method, url,
        options.qs, options.headers, options.body, this.session.generation, sourceCache.generation])
      return this.singleflight.run(key, execute)
    }
    return execute()
  }
  async readInExistingStatefulSession(url: string, options: Pick<RequestOptions, 'qs' | 'headers' | 'signal'>): Promise<HttpClientResponse> {
    options.signal?.throwIfAborted()
    if (!this.isStateful || !this.loggedin || this.loginPromise || this.authenticationPaused) {
      throw adtException('The existing stateful SAP session is unavailable')
    }
    return this._request(url, { qs: options.qs, headers: options.headers, signal: options.signal, method: 'GET' })
  }
  private async requestWithSession(url: string, options: RequestOptions, datapreview: boolean, readOnly: boolean): Promise<HttpClientResponse> {
    const autologin = !this.loggedin
    while (this.loginPromise || !this.loggedin || (datapreview && this.datapreviewQueries >= 15)) {
      await this.loginSession()
      if (!this.loggedin) break
    }
    const reusedSession = datapreview && ++this.datapreviewQueries > 1
    const observed = this.session.generation
    try {
      return await this._request(url, options)
    } catch (error) {
      if (this.isStateful || this.authenticationPaused || !readOnly) throw error
      const adtErr = fromException(error, options)
      const expired = !autologin && isLoginError(adtErr)
      const budgetExceeded = datapreview && isDatapreviewBudgetError(adtErr, reusedSession)
      if (!expired && !budgetExceeded) throw error
      if (this.session.generation === observed) await this.loginSession(expired)
      // Reserve a slot in the current session, even if another request performed the rotation.
      while (this.loginPromise || (datapreview && this.datapreviewQueries >= 15)) await this.loginSession()
      if (datapreview) this.datapreviewQueries++
      return this._request(url, options)
    }
  }
  close(): void {
    if (this.keepAlive) clearInterval(this.keepAlive as unknown as NodeJS.Timeout)
    if (this.httpclient instanceof AxiosHttpClient) this.httpclient.close()
  }
  private keep_session = async () => {
    if (this.needKeepalive && this.loggedin) {
      try {
        await this.probeSession((url, method) => this._request(url, { method }))
        this.notifySessionEvent({ type: "keepalive-success" })
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === "number"
          ? (error as { status: number }).status
          : undefined
        this.notifySessionEvent({
          type: "keepalive-failure",
          status,
          errorType: isLoginError(error as AdtException) ? "session-expired" : "request-failed"
        })
      }
    }
    this.needKeepalive = true
  }
  private async probeSession(
    request: (url: string, method: Method) => Promise<HttpClientResponse>,
    fetchCsrf = false
  ): Promise<HttpClientResponse> {
    for (let index = this.sessionProbe; index < SESSION_PROBES.length; index++) {
      const { url, method } = SESSION_PROBES[index]
      const last = index === SESSION_PROBES.length - 1
      let response: HttpClientResponse
      try {
        response = await request(url, method)
      } catch (error) {
        const status = adtHttpStatus(fromException(error, { url, method }))
        if (!last && (status === 404 || status === 405 || status === 501)) continue
        throw error
      }
      const token = response.headers[CSRF_TOKEN_HEADER]
      if (fetchCsrf && (!isString(token) || !token.trim() || token.toLowerCase() === 'fetch')) {
        if (!last) continue
        throw adtException('SAP session probe did not return an x-csrf-token header')
      }
      this.sessionProbe = Math.max(this.sessionProbe, index)
      return response
    }
    throw adtException('No SAP session probe is available')
  }
  private resetLocalSessionState() {
    this.session = sessionSnapshot(this.session.generation + 1)
    this.datapreviewQueries = 0
    this.needKeepalive = false
  }
  private notifySessionEvent(event: SessionEvent) {
    this.sessionEventCallback?.(event)
  }
  private snapshotFromResponse(snapshot: SessionSnapshot, response: HttpClientResponse): SessionSnapshot {
    const token = response.headers[CSRF_TOKEN_HEADER]
    const cookies = { ...snapshot.cookies }
    if (runningInNode) for (const cookie of response.headers['set-cookie'] ?? []) {
      const [key] = cookie.split('=', 1)
      cookies[key] = cookie.replace(/path=\/,|path=\//g, '').split(';')[0]
    }
    return sessionSnapshot(snapshot.generation,
      snapshot.csrfToken === FETCH_CSRF_TOKEN && isString(token) ? token : snapshot.csrfToken, cookies)
  }

  private logResponse(
    exceptionOrResponse: AdtException | HttpClientResponse,
    options: HttpClientOptions
  ) {
    if (!this.debugCallback) return
    if (isAdtException(exceptionOrResponse))
      logError(this.id, exceptionOrResponse, this.debugCallback, options)
    else logResponse(this.id, exceptionOrResponse, options, this.debugCallback)
  }

  /**
   * HTTP request without automated login / retry
   *
   * @param url URL suffix
   * @param options request options
   */
  private async _request(
    url: string,
    options: RequestOptions
  ): Promise<HttpClientResponse> {
    const snapshot = this.session
    const method = (options.method ?? 'GET').toUpperCase()
    const changesRepository = !this.isClone && (['PUT', 'DELETE', 'PATCH'].includes(method) ||
      (method === 'POST' && /^\/sap\/bc\/adt\/(?:activation|oo\/|programs\/|functions\/|ddic\/|packages|repository\/|filestore\/)/i.test(url)
        && !options.qs?._action && !isRepositoryReadPost(url)))
    let response: HttpClientResponse
    if (changesRepository) sourceCache.clear()
    try {
      response = await this.send(url, options, snapshot)
    } finally {
      if (changesRepository) sourceCache.clear()
    }
    if (this.session.generation === snapshot.generation) {
      this.session = this.snapshotFromResponse(this.session, response)
    }
    return response
  }
  private async send(
    url: string,
    options: RequestOptions,
    snapshot: SessionSnapshot
  ): Promise<HttpClientResponse> {
    this.needKeepalive = false
    const headers: Record<string, string> = { ...this.commonHeaders, [CSRF_TOKEN_HEADER]: snapshot.csrfToken, ...options.headers }
    headers[SESSION_HEADER] = this.stateful
    if (!headers["Cookie"] && runningInNode)
      headers["Cookie"] = snapshot.cookieHeader

    adtRequestNumber++
    const adtStartTime = new Date()
    const config = {
      ...options,
      auth: this.auth,
      headers,
      adtStartTime,
      adtRequestNumber,
      url
    }
    if (this.bearer) headers.Authorization = `bearer ${this.bearer}`
    const execute = async () => {
      if (this.authenticationPaused && url !== '/sap/public/bc/icf/logoff') throw adtException('The SAP session was explicitly logged out')
      const response = await this.httpclient.request(config)
      if (response.status >= 400) throw fromException(response, config)
      this.logResponse(response, config)
      return response
    }
    try {
      return await (this.isClone && !this.isStateful && this.statelessLimiter ? this.statelessLimiter.run(execute) : execute())
    } catch (error) {
      const exc = fromException(error, config)
      this.logResponse(exc, config)
      throw exc
    }
  }
}
