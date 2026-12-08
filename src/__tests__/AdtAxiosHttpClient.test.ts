import { Agent, createServer, Server } from "http"
import { Agent as HttpsAgent } from "https"
import { AddressInfo } from "net"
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

  beforeAll(done => {
    server = createServer((request, result) => {
      ports.push(request.socket.remotePort!)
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
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      baseURL = `http://127.0.0.1:${address.port}`
      done()
    })
  })

  afterAll(done => {
    for (const client of clients) client.close()
    server.close(done)
  })

  test('reuses a TCP socket and preserves raw JSON responses and headers', async () => {
    const client = createClient()
    for (const agent of [client['axios'].defaults.httpAgent, client['axios'].defaults.httpsAgent]) {
      expect(agent.options).toMatchObject({ keepAlive: true, timeout: 55_000, keepAliveMsecs: 15_000 })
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
      expect(client['axios'].defaults.httpAgent).toBe(httpAgent)
      expect(client['axios'].defaults.httpsAgent).toBe(httpsAgent)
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

  test("aborts an in-flight Axios request without waiting for timeout", async () => {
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
