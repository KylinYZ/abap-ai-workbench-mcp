import { Agent, createServer, Server } from "http"
import { Agent as HttpsAgent } from "https"
import { AddressInfo } from "net"
import { deflateSync, gzipSync } from 'node:zlib'
import { AbapAdtServer } from '../index.js'
import {
  AdtHTTP,
  HttpClient,
  HttpClientException,
  HttpClientOptions,
  REQUEST_CANCELLED_CODE
} from "../adt/index.js"
import { AxiosHttpClient } from "../adt/index.js"
import {
  fromException,
  isRequestCancelled
} from "../adt/index.js"

const response = {
  body: "",
  status: 200,
  statusText: "OK",
  headers: { "x-csrf-token": "token" }
}

describe("AbortSignal requests", () => {
  let server: Server
  let baseURL: string
  const clients: AxiosHttpClient[] = []
  const ports: number[] = []
  function createClient(options?: ConstructorParameters<typeof AxiosHttpClient>[1]) {
    const client = new AxiosHttpClient(baseURL, options, '001')
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    server = createServer((request, result) => {
      ports.push(request.socket.remotePort!)
      if (request.url?.startsWith('/encoding')) {
        const deflate = request.url.includes('deflate')
        result.setHeader('Content-Encoding', deflate ? ' DeFlAtE ' : ' GZip ')
        if (request.url.includes('empty')) result.writeHead(204).end()
        else result.end((deflate ? deflateSync : gzipSync)('压缩内容'))
        return
      }
      if (request.url?.startsWith('/echo')) {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => result.end(JSON.stringify({
          url: request.url, auth: request.headers.authorization,
          type: request.headers['content-type'], body: Buffer.concat(chunks).toString()
        })))
        return
      }
      if (request.url?.startsWith('/json')) {
        result.setHeader('Content-Type', 'application/json')
        result.setHeader('X-Observed-Encoding', request.headers['accept-encoding'] ?? '')
        result.end('{ "x": 1, "x": 2 }\n')
        return
      }
      if (request.url?.startsWith('/redirect')) {
        result.writeHead(302, { Location: '/json' })
        result.end('<redirect/>')
        return
      }
      if (request.url === "/hang") {
        // Leave the response pending so cancellation, rather than a server reply, ends the call.
        request.on("close", () => result.end())
        return
      }
      if (request.url === "/created") {
        result.writeHead(201, { Location: "/sap/bc/adt/oo/interfaces/zif_created" })
        result.end("created")
        return
      }
      result.writeHead(200)
      result.end("ok")
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, "127.0.0.1", () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address() as AddressInfo
    baseURL = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    for (const client of clients) client.close()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  test('reuses a TCP socket and preserves raw JSON responses and headers', async () => {
    const client = createClient()
    for (const agent of [client['httpAgent']!, client['httpsAgent']!]) {
      expect(agent).toHaveProperty('options', expect.objectContaining({ keepAlive: true, timeout: 55_000, keepAliveMsecs: 15_000 }))
      expect(agent).toMatchObject({ maxSockets: 16, maxFreeSockets: 8 })
    }
    for (let index = 0; index < 2; index++) {
      await expect(client.request({ url: '/json' })).resolves.toMatchObject({
        body: '{ "x": 1, "x": 2 }\n', headers: { 'x-observed-encoding': 'gzip, deflate' }
      })
    }
    expect(ports.at(-1)).toBe(ports.at(-2))
  })

  test('keeps custom agents and rejects foreign targets and redirects', async () => {
    const httpAgent = new Agent()
    const httpsAgent = new HttpsAgent({ rejectUnauthorized: true })
    const client = createClient({ httpAgent, httpsAgent, restrictToConfiguredTarget: true })
    try {
      const addRequest = jest.spyOn(httpAgent as any, 'addRequest')
      await client.request({ url: '/ok' })
      expect(addRequest).toHaveBeenCalledTimes(1)
      expect(client['httpsAgent']).toBeUndefined()
      expect(client['config']?.httpsAgent).toBe(httpsAgent)
      await expect(client.request({ url: 'http://other.invalid/json' })).rejects.toThrow('origin')
      await expect(client.request({ url: baseURL.replace('://', '://user@') })).rejects.toThrow('origin')
      await expect(client.request({ url: '/json?sap-client=002' })).rejects.toThrow('client')
      await expect(client.request({ url: '/json', qs: { 'SAP-CLIENT': '002' } })).rejects.toThrow('client')
      await expect(client.request({ url: '/redirect' })).rejects.toMatchObject({ response: { status: 302, body: '<redirect/>' } })
    } finally {
      httpAgent.destroy()
      httpsAgent.destroy()
    }
  })

  test('reuses the same connection after idling longer than the request timeout', async () => {
    const client = createClient()
    await client.request({ url: '/ok', timeout: 150 })
    const firstPort = ports.at(-1)
    const connection = jest.fn()
    server.on('connection', connection)
    try {
      await new Promise(resolve => setTimeout(resolve, 250))
      await expect(client.request({ url: '/ok', timeout: 150 })).resolves.toMatchObject({ body: 'ok' })
      expect(connection).toHaveBeenCalledTimes(0)
      expect(ports.at(-1)).toBe(firstPort)
    } finally {
      server.off('connection', connection)
    }
  })

  test("aborts an in-flight HTTP request without waiting for timeout", async () => {
    const client = createClient()
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = client.request({
      url: "/hang",
      timeout: 60_000,
      signal: controller.signal
    })

    setTimeout(() => controller.abort(), 25)

    const error = await pending.catch(caught => caught)
    expect(isRequestCancelled(error)).toBe(true)
    expect(error.code).toBe(REQUEST_CANCELLED_CODE)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  test("keeps requests without a signal compatible", async () => {
    const client = createClient()

    await expect(client.request({ url: "/ok" })).resolves.toMatchObject({
      body: "ok",
      status: 200
    })
  })

  test('supports pre-abort, timeout, decompression and empty HEAD/204 responses', async () => {
    const client = createClient()
    await expect(client.request({ url: '/hang', signal: AbortSignal.abort() })).rejects.toMatchObject({ code: REQUEST_CANCELLED_CODE })
    await expect(client.request({ url: '/hang', timeout: 25 })).rejects.toMatchObject({ code: 'ECONNABORTED' })
    for (const url of ['/encoding/gzip', '/encoding/deflate']) {
      await expect(client.request({ url })).resolves.toMatchObject({ body: '压缩内容' })
      await expect(client.request({ url, method: 'HEAD' })).resolves.toMatchObject({ body: '' })
    }
    await expect(client.request({ url: '/encoding/empty' })).resolves.toMatchObject({ status: 204, body: '' })
  })

  test('preserves query parameters, body bytes, content type and explicit authorization', async () => {
    const client = createClient({ restrictToConfiguredTarget: true, auth: { username: 'dev', password: 'fixture' } })
    const send = async (body: string | Buffer, authorization?: string) => JSON.parse((await client.request({
      url: '/echo?existing=1', qs: { added: 'x y', missing: undefined }, method: 'POST', body,
      headers: { 'Content-Type': 'text/plain', ...(authorization ? { Authorization: authorization } : {}) }
    })).body)
    expect(await send('')).toEqual({ url: '/echo?existing=1&added=x+y&sap-client=001',
      auth: 'Basic ' + Buffer.from('dev:fixture').toString('base64'), type: 'text/plain', body: '' })
    expect(await send(Buffer.from('源代码'), 'Bearer local')).toMatchObject({ auth: 'Bearer local', body: '源代码' })
  })

  test('loads the HTTP client and MCP server without loading axios', async () => {
    expect(AbapAdtServer).toBeDefined()
    await createClient().request({ url: '/ok' })
    expect(Object.keys(require.cache).filter(path => /[\\/]node_modules[\\/]axios[\\/]/.test(path))).toEqual([])
  })

  test("preserves ordinary response headers required by ADT create contracts", async () => {
    const client = createClient()

    await expect(client.request({ url: "/created", method: "POST" })).resolves.toMatchObject({
      body: "created",
      status: 201,
      headers: { location: "/sap/bc/adt/oo/interfaces/zif_created" }
    })
  })

  test("passes a request signal through AdtHTTP and exposes stable cancellation detection", async () => {
    const requests: HttpClientOptions[] = []
    const httpClient: HttpClient = {
      request: async options => {
        requests.push(options)
        return response
      }
    }
    const http = new AdtHTTP(httpClient, "developer", "secret", "001", "EN")
    const controller = new AbortController()

    await http.request("/sap/bc/adt/test", { signal: controller.signal })

    expect(requests).toHaveLength(2)
    expect(requests[1].signal).toBe(controller.signal)

    const transportError = new HttpClientException(
      "request cancelled",
      REQUEST_CANCELLED_CODE,
      undefined,
      undefined,
      { url: "/sap/bc/adt/test" }
    )
    expect(isRequestCancelled(transportError)).toBe(true)
    expect(isRequestCancelled(fromException(transportError))).toBe(true)
    expect(isRequestCancelled(new Error("network failed"))).toBe(false)
  })
})

describe('ADT session probes', () => {
  const discovery = '/sap/bc/adt/core/discovery'
  const graph = '/sap/bc/adt/compatibility/graph'
  const missingToken = { ...response, headers: {} }

  test.each([405, 501, 404, 200, 204])('remembers GET discovery after an incompatible HEAD (%i)', async status => {
    const request = jest.fn(async (options: HttpClientOptions) => options.method === 'HEAD'
      ? { ...missingToken, status } : response)
    const adt = new AdtHTTP({ request }, 'developer', 'fixture', '100', 'EN')
    await adt.login()
    expect(adt.csrfToken).toBe('token')
    expect(request.mock.calls.map(([call]) => [call.method, call.url])).toEqual([['HEAD', discovery], ['GET', discovery]])
    await adt['keep_session']()
    await adt['keep_session']()
    await adt.reconnect()
    await adt.dropSession()
    expect(request.mock.calls.slice(2).map(([call]) => [call.method, call.url])).toEqual(Array(3).fill(['GET', discovery]))
    expect(adt.loggedin).toBe(false)
  })

  test.each([404, 405, 501, 200])('keeps compatibility graph after discovery GET fails (%i)', async status => {
    const request = jest.fn(async (options: HttpClientOptions) => options.url === discovery
      ? { ...missingToken, status: options.method === 'HEAD' ? 405 : status } : response)
    const adt = new AdtHTTP({ request }, 'developer', 'fixture', '100', 'EN')
    await adt.login()
    await adt.login()
    await adt['keep_session']()
    await adt['keep_session']()
    expect(request.mock.calls.map(([call]) => [call.method, call.url])).toEqual([
      ['HEAD', discovery], ['GET', discovery], ['GET', graph], ['GET', graph], ['GET', graph]
    ])
  })

  test('logs in with an empty HEAD response and fails immediately on an authentication error', async () => {
    const request = jest.fn(async (_options: HttpClientOptions) => response)
    const adt = new AdtHTTP({ request }, 'developer', 'fixture', '100', 'EN')
    await adt.login()
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'HEAD', url: discovery }))
    expect(adt.csrfToken).toBe('token')
    request.mockResolvedValueOnce({ ...response, status: 401 })
    await expect(adt.login()).rejects.toBeDefined()
    expect(request).toHaveBeenCalledTimes(2)
  })
})

describe('ADT session compatibility over HTTP', () => {
  const discovery = '/sap/bc/adt/core/discovery'
  const logoff = '/sap/public/bc/icf/logoff'
  let server: Server
  let adt: AdtHTTP
  let headStatus: number
  let getStatus: number
  let requests: { method: string | undefined; url: URL; cookie: string | undefined }[]
  const sessionEvent = jest.fn()
  const getToken = jest.fn(async () => 'fixture-bearer')

  beforeEach(async () => {
    headStatus = 400
    getStatus = 200
    requests = []
    sessionEvent.mockClear()
    getToken.mockClear()
    server = createServer((request, result) => {
      const url = new URL(request.url!, 'http://localhost')
      requests.push({ method: request.method, url, cookie: request.headers.cookie })
      if (url.pathname === logoff) {
        result.writeHead(403, { 'x-csrf-token': 'Required' }).end('Forbidden')
      } else if (url.pathname === discovery) {
        result.writeHead(request.method === 'HEAD' ? headStatus : getStatus, {
          'x-csrf-token': 'local-csrf', 'Set-Cookie': 'SAP_SESSIONID_TEST_200=local-session; Path=/'
        }).end()
      } else {
        result.writeHead(404).end()
      }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    adt = new AdtHTTP(`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      'developer', getToken, '200', 'EN', { sessionEventCallback: sessionEvent })
  })

  afterEach(async () => {
    adt.close()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  function probes() {
    return requests.map(({ method, url }) => `${method} ${url.pathname}`)
  }

  test('uses GET after HEAD 400 and reuses the working probe for keepalive, drop and login', async () => {
    await adt.login()
    expect(adt.csrfToken).toBe('local-csrf')
    expect(adt.ascookies()).toContain('SAP_SESSIONID_TEST_200=local-session')
    await adt['keep_session']()
    await adt['keep_session']()
    await adt.dropSession()
    expect(adt.loggedin).toBe(false)
    await adt.login()
    expect(probes()).toEqual([`HEAD ${discovery}`, ...Array(4).fill(`GET ${discovery}`)])
    expect(sessionEvent).toHaveBeenCalledWith({ type: 'keepalive-success' })
  })

  test.each([401, 403])('fails immediately on HEAD %i', async status => {
    headStatus = status
    await expect(adt.login()).rejects.toBeDefined()
    expect(probes()).toEqual([`HEAD ${discovery}`])
    expect(adt.loggedin).toBe(false)
  })

  test('fails on GET 400 without probing the compatibility graph', async () => {
    getStatus = 400
    await expect(adt.login()).rejects.toBeDefined()
    expect(probes()).toEqual([`HEAD ${discovery}`, `GET ${discovery}`])
    expect(adt.loggedin).toBe(false)
  })

  test.each(['logout', 'pauseAuthentication'] as const)('keeps local session paused after remote %s returns 403', async operation => {
    await adt.login()
    await expect(adt[operation]()).rejects.toMatchObject({ status: 403 })
    const logoffRequest = requests.at(-1)!
    expect(logoffRequest.url.pathname).toBe(logoff)
    expect(logoffRequest.url.searchParams.getAll('sap-client')).toEqual(['200'])
    expect(logoffRequest.cookie).toContain('SAP_SESSIONID_TEST_200=local-session')
    expect(adt.loggedin).toBe(false)
    expect(adt.csrfToken.toLowerCase()).toBe('fetch')
    expect(adt.ascookies()).toBe('')
    if (operation === 'logout') expect(sessionEvent).toHaveBeenCalledWith({ type: 'logout' })
    await expect(adt.request(discovery)).rejects.toThrow('explicitly logged out')
    expect(requests.at(-1)).toBe(logoffRequest)
    await adt.login()
    expect(getToken).toHaveBeenCalledTimes(2)
    expect(adt.loggedin).toBe(true)
  })
})
