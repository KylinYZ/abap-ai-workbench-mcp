import http from 'node:http'
import https from 'node:https'
import { promisify } from 'node:util'
import { gunzip, unzip } from 'node:zlib'
import {
  type ClientOptions, type HttpClient, HttpClientException, type HttpClientOptions,
  type HttpClientResponse, REQUEST_CANCELLED_CODE
} from './AdtHTTP'

const decompressGzip = promisify(gunzip)
const decompressDeflate = promisify(unzip)

export const keepAliveAgentOptions = Object.freeze({
  keepAlive: true, keepAliveMsecs: 15_000, timeout: 55_000, maxSockets: 16, maxFreeSockets: 8
})

// Keep the historical class name for embedded ADT client consumers.
export class AxiosHttpClient implements HttpClient {
  private readonly httpAgent?: http.Agent
  private readonly httpsAgent?: https.Agent

  constructor(
    private readonly baseURL: string,
    private readonly config?: ClientOptions,
    private readonly sapClient?: string
  ) {
    if (!config?.httpAgent) this.httpAgent = new http.Agent(keepAliveAgentOptions)
    if (!config?.httpsAgent) this.httpsAgent = new https.Agent(keepAliveAgentOptions)
  }

  close(): void {
    this.httpAgent?.destroy()
    this.httpsAgent?.destroy()
  }

  async request(options: HttpClientOptions): Promise<HttpClientResponse> {
    const signal = options.signal ?? this.config?.signal
    try {
      signal?.throwIfAborted()
      const target = new URL(options.url, this.baseURL)
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error('Unsupported ADT HTTP protocol')
      }
      if (this.config?.restrictToConfiguredTarget &&
          (target.origin !== new URL(this.baseURL).origin || target.username || target.password)) {
        throw new Error('ADT request does not match the configured SAP system origin')
      }
      for (const [key, value] of Object.entries(options.qs ?? {})) appendQuery(target.searchParams, key, value)
      if (this.config?.restrictToConfiguredTarget) {
        const clients = [...target.searchParams].filter(([key]) => key.toLowerCase() === 'sap-client')
        const rawClients = Object.entries(options.qs ?? {}).filter(([key]) => key.toLowerCase() === 'sap-client')
        if ([...clients, ...rawClients].some(([, client]) => client !== this.sapClient)) {
          throw new Error('ADT request does not match the configured SAP client')
        }
        if (!clients.length && this.sapClient !== undefined) target.searchParams.append('sap-client', this.sapClient)
      }

      const headers: http.OutgoingHttpHeaders = { 'accept-encoding': 'gzip, deflate' }
      for (const values of [this.config?.headers, options.headers]) {
        for (const [key, value] of Object.entries(values ?? {})) headers[key.toLowerCase()] = value
      }
      const auth = options.auth ?? this.config?.auth
      if (auth && headers.authorization === undefined) {
        headers.authorization = 'Basic ' + Buffer.from(auth.username + ':' + auth.password).toString('base64')
      }
      const body = options.body
      if (body !== undefined && headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
        headers['content-length'] = Buffer.byteLength(body)
      }
      const tls = target.protocol === 'https:'
      const agent = tls ? options.httpsAgent ?? this.config?.httpsAgent ?? this.httpsAgent
        : options.httpAgent ?? this.config?.httpAgent ?? this.httpAgent
      const transport = tls ? https : http
      const method = (options.method ?? 'GET').toUpperCase()
      const timeout = options.timeout ?? this.config?.timeout
      const response = await new Promise<HttpClientResponse>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined
        const clearRequestTimer = () => clearTimeout(timer)
        const fail = (error: Error) => {
          clearRequestTimer()
          reject(error)
        }
        const req = transport.request(target, { method, headers, agent, signal }, res => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.once('error', fail)
          res.once('close', clearRequestTimer)
          res.once('end', () => {
            clearRequestTimer()
            const status = res.statusCode ?? 0
            const responseHeaders = res.headers as HttpClientResponse['headers']
            const contentEncoding = responseHeaders['content-encoding']
            const encoding = typeof contentEncoding === 'string' ? contentEncoding.trim().toLowerCase() : undefined
            const raw = Buffer.concat(chunks)
            const decoded = raw.length && encoding === 'gzip' ? decompressGzip(raw)
              : raw.length && encoding === 'deflate' ? decompressDeflate(raw) : Promise.resolve(raw)
            decoded.then(data => {
              if (raw.length && (encoding === 'gzip' || encoding === 'deflate')) {
                delete responseHeaders['content-encoding']
              }
              resolve({ body: data.toString('utf8').replace(/^\uFEFF/, ''), status,
                statusText: res.statusMessage ?? '', headers: responseHeaders })
            }, reject)
          })
        })
        req.once('error', fail)
        req.once('close', clearRequestTimer)
        req.end(body)
        if (timeout) {
          timer = setTimeout(() => {
            req.destroy(Object.assign(new Error(`timeout of ${timeout}ms exceeded`), { code: 'ECONNABORTED' }))
          }, timeout)
          timer.unref?.()
        }
      })
      signal?.throwIfAborted()
      if (response.status < 200 || response.status >= 300) {
        throw new HttpClientException('Request failed with status code ' + response.status,
          undefined, response.status, this.config, options, response)
      }
      return response
    } catch (error) {
      if (error instanceof HttpClientException) throw error
      const code = signal?.aborted ? REQUEST_CANCELLED_CODE : (error as NodeJS.ErrnoException)?.code
      throw new HttpClientException(signal?.aborted ? 'Request cancelled' :
        error instanceof Error ? error.message : 'Unknown error in HTTP client', code,
      undefined, this.config, options, undefined, error)
    }
  }
}

function appendQuery(query: URLSearchParams, key: string, value: unknown): void {
  if (value == null) return
  if (value instanceof Date) query.append(key, value.toISOString())
  else if (Array.isArray(value)) {
    const flat = value.every(item => item == null || typeof item !== 'object')
    value.forEach((item, index) => appendQuery(query, flat ? key.replace(/\[\]$/, '') + '[]' : key + '[' + index + ']', item))
  } else if (typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) appendQuery(query, key + '[' + name + ']', item)
  } else query.append(key, String(value))
}
