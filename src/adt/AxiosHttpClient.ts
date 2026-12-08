import http from 'node:http'
import https from 'node:https'
import axios, {
  Axios,
  AxiosRequestConfig,
  AxiosResponseHeaders,
  AxiosHeaders,
  RawAxiosResponseHeaders,
  isAxiosError,
  AxiosResponse
} from "axios"
import { ClientOptions, HttpClient } from "."
import {
  HttpClientException,
  HttpClientOptions,
  HttpClientResponse,
  REQUEST_CANCELLED_CODE,
  RequestMetadata,
  RequestOptions,
  ResponseHeaders
} from "./AdtHTTP"
import { hasMessage, isString } from "./utilities"

const toAxiosConfig = (
  options: RequestOptions & RequestMetadata
): AxiosRequestConfig & RequestMetadata => {
  const config: AxiosRequestConfig & RequestMetadata = {
    method: options.method || "GET",
    url: options.url,
    headers: options.headers || {},
    params: options.qs,
    httpAgent: options.httpAgent,
    httpsAgent: options.httpsAgent,
    timeout: options.timeout,
    signal: options.signal,
    auth: options.auth,
    data: options.body,
    adtRequestNumber: options.adtRequestNumber,
    adtStartTime: options.adtStartTime
  }
  return config
}

const convertheaders = (
  raw: RawAxiosResponseHeaders | AxiosResponseHeaders
): ResponseHeaders => {
  let headers: ResponseHeaders = {}
  if (raw instanceof AxiosHeaders) {
    for (const [key, value] of raw) {
      if (value instanceof AxiosHeaders)
        headers = { ...headers, ...convertheaders(value) }
      else headers[key] = value
    }
  }

  for (const k of Object.keys(raw)) {
    const val = raw[k]
    if (val instanceof AxiosHeaders)
      headers = { ...headers, ...convertheaders(val) }
    else headers[k] = val
  }
  return headers
}

const axiosRespToHttp = (raw: AxiosResponse): HttpClientResponse => {
  const { data, status, statusText, headers } = raw
  const body = !data ? "" : isString(data) ? data : JSON.stringify(data)
  return {
    body,
    status,
    statusText,
    headers: convertheaders(headers)
  }
}

export const keepAliveAgentOptions = Object.freeze({
  keepAlive: true, keepAliveMsecs: 15_000, timeout: 55_000, maxSockets: 16, maxFreeSockets: 8
})

export class AxiosHttpClient implements HttpClient {
  private axios: Axios
  private readonly httpAgent?: http.Agent
  private readonly httpsAgent?: https.Agent
  constructor(
    private baseURL: string,
    private config?: ClientOptions,
    private sapClient?: string
  ) {
    const conf = toAxiosConfig({ ...config })
    if (!conf.httpAgent) this.httpAgent = new http.Agent(keepAliveAgentOptions)
    if (!conf.httpsAgent) this.httpsAgent = new https.Agent(keepAliveAgentOptions)
    this.axios = axios.create({
      ...conf,
      baseURL,
      headers: AxiosHeaders.concat({ 'Accept-Encoding': 'gzip, deflate' }, config?.headers),
      httpAgent: conf.httpAgent ?? this.httpAgent,
      httpsAgent: conf.httpsAgent ?? this.httpsAgent,
      responseType: 'text',
      transformResponse: [],
      transitional: { silentJSONParsing: false, forcedJSONParsing: false },
      ...(config?.restrictToConfiguredTarget && { maxRedirects: 0 })
    })
  }

  close(): void {
    this.httpAgent?.destroy()
    this.httpsAgent?.destroy()
  }
  async request(options: HttpClientOptions): Promise<HttpClientResponse> {
    try {
      const config = toAxiosConfig(options)
      if (this.config?.restrictToConfiguredTarget) {
        const target = new URL(config.url ?? '', this.baseURL)
        if (target.origin !== new URL(this.baseURL).origin || target.username || target.password) {
          throw new Error('ADT request does not match the configured SAP system origin')
        }
        const clients = [...target.searchParams].filter(([key]) => key.toLowerCase() === 'sap-client')
        const queryClient = Object.entries(options.qs ?? {}).filter(([key]) => key.toLowerCase() === 'sap-client')
        if ([...clients, ...queryClient].some(([, client]) => client !== this.sapClient)) {
          throw new Error('ADT request does not match the configured SAP client')
        }
        config.url = target.href
        if (!target.searchParams.has('sap-client')) {
          config.params = { ...config.params, 'sap-client': this.sapClient }
        }
      }
      const raw = await this.axios.request(config)
      return axiosRespToHttp(raw)
    } catch (error) {
      if (!isAxiosError(error)) {
        const message = hasMessage(error)
          ? error.message
          : "Unknown error in HTTP client"
        throw new HttpClientException(
          message,
          undefined,
          undefined,
          this.config,
          options,
          undefined,
          error
        )
      }
      const response = error.response && axiosRespToHttp(error.response)
      throw new HttpClientException(
        error.message,
        axios.isCancel(error) ? REQUEST_CANCELLED_CODE : error.code,
        error.status,
        this.config,
        options,
        response,
        error
      )
    }
  }
}
