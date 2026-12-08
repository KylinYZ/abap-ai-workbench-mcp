import net from 'node:net';
import crypto from 'node:crypto';

/**
 * ============================================================================
 * ZADT_VSP APC WebSocket 桥客户端（最小 RFC 6455 实现，基于 node:net）
 * ============================================================================
 *
 * 对接 ZCL_VSP_APC_HANDLER 的 JSON 消息协议（真机验证：sap-dev，2026-10-06）：
 *   - 握手：GET {path}?sap-client=<n> HTTP/1.1 + Upgrade: websocket +
 *     Sec-WebSocket-Key（RFC 6455 4.1），需 Basic Authorization 头——Node 全局
 *     WebSocket 构造器不支持自定义头，故直接走 TCP 套接字自实现。
 *   - 服务端连接后立即推送 welcome 帧：{"id":"welcome","success":true,
 *     "data":{"session":...,"version":...,"domains":[...]}}。
 *   - 请求：{"id":"<相关id>","domain":"...","action":"...","params":{...}}，
 *     响应携带同 id；无 id 的服务端推送（welcome 等）通过 onPush 上抛。
 *   - 帧：client→server 必须 mask（RFC 6455 5.3）；server→client 不 mask；
 *     处理 opcode 1(text)/0(continuation)/8(close)/9(ping→自动 pong)。
 *
 * 生命周期：每个调用会话独立（connect → request* → close），与本项目分级
 * 执行门解耦——桥走独立 TCP，不占用 ADT 的 stateful/stateless 会话。
 */

export interface ApcBridgeOptions {
  host: string
  port: number
  /** WebSocket 路径（含 sap-client 查询参数） */
  path: string
  /** Basic 认证值（"Basic base64(user:pass)"） */
  authorization: string
  /** 握手与单请求超时（毫秒） */
  timeoutMs?: number
}

export interface ApcBridgeWelcome {
  id: string
  success: boolean
  data: { session?: string; version?: string; domains?: string[] }
}

export type ApcBridgeFrameHandler = (payload: string) => void;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** RFC 6455 握手应答校验值：base64(sha1(key + GUID))。 */
export function expectedAcceptKey(clientKey: string): string {
  return crypto.createHash('sha1').update(clientKey + WS_GUID).digest('base64');
}

/** 客户端文本帧编码（必须 mask）。 */
export function encodeTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8');
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (data.length < 126) {
    header = Buffer.from([0x81, 0x80 | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/** 服务端帧解析状态机：从缓冲区提取完整帧（返回 null 表示不完整）。 */
export function parseFrame(buffer: Buffer): { opcode: number; payload: Buffer; rest: Buffer } | null {
  const header = parseFrameHeader(buffer);
  if (!header || buffer.length < header.size) return null;
  const { opcode, masked, offset, size } = header;
  const payload = Buffer.from(buffer.subarray(offset + (masked ? 4 : 0), size));
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, rest: buffer.subarray(size) };
}

function parseFrameHeader(buffer: Buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < 4) return null;
    len = buffer.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(64 * 1024 * 1024)) throw new Error('websocket frame exceeds the 64 MiB guard');
    len = Number(big);
    offset = 10;
  }
  return { opcode, masked, offset, size: offset + (masked ? 4 : 0) + len };
}

/** 桥连接：一次握手 + JSON 请求相关联的响应读取。 */
export class ApcWebSocketConnection {
  private socket: net.Socket | null = null;
  private header = Buffer.alloc(0);
  private frameChunks: Buffer[] = [];
  private frameBytes = 0;
  private frameSize = 0;
  private pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private pushHandler: ((payload: string, parsed: unknown) => void) | null = null;
  private closedByServer = false;
  welcome!: ApcBridgeWelcome & { data: Record<string, unknown> }; // connect() 握手后填充

  // welcome 在 connect() 握手后填充（构造两段式）
  private constructor(welcome: ApcBridgeWelcome) {
    this.welcome = welcome;
  }

  /** 握手并等待 welcome 帧。 */
  static async connect(options: ApcBridgeOptions): Promise<ApcWebSocketConnection> {
    const timeoutMs = options.timeoutMs ?? 30000;
    const clientKey = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: options.host, port: options.port });
    const conn = new (ApcWebSocketConnection as any)(null) as ApcWebSocketConnection;
    conn.socket = socket;

    const { handshake, extra } = await new Promise<{ handshake: string; extra: Buffer }>((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('websocket handshake timed out')); }, timeoutMs);
      socket.once('error', (e) => { clearTimeout(timer); reject(e); });
      socket.once('connect', () => {
        socket.write(
          `GET ${options.path} HTTP/1.1\r\n` +
          `Host: ${options.host}:${options.port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${clientKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Authorization: ${options.authorization}\r\n\r\n`
        );
      });
      const handshakeChunks: Buffer[] = [];
      const delimiter = Buffer.from('\r\n\r\n');
      let matched = 0;
      const onData = (chunk: Buffer) => {
        for (let index = 0; index < chunk.length; index++) {
          const byte = chunk[index];
          matched = byte === delimiter[matched] ? matched + 1 : byte === delimiter[0] ? 1 : 0;
          if (matched !== delimiter.length) continue;
          handshakeChunks.push(chunk.subarray(0, index + 1));
          socket.off('data', onData);
          clearTimeout(timer);
          resolve({ handshake: Buffer.concat(handshakeChunks).subarray(0, -4).toString('utf8'), extra: chunk.subarray(index + 1) });
          return;
        }
        handshakeChunks.push(chunk);
      };
      socket.on('data', onData);
    });

    const statusLine = handshake.split('\r\n')[0];
    if (!statusLine.includes(' 101 ')) {
      socket.destroy();
      throw new Error(`websocket handshake refused: ${statusLine}`);
    }
    const acceptMatch = handshake.match(/sec-websocket-accept:\s*(\S+)/i);
    if (!acceptMatch || acceptMatch[1] !== expectedAcceptKey(clientKey)) {
      socket.destroy();
      throw new Error('websocket accept key mismatch');
    }

    // 等 welcome 帧（无 id 匹配需求，取首条推送）
    try {
      conn.welcome = await new Promise<ApcBridgeWelcome>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('welcome frame timed out')), timeoutMs);
        conn.pushHandler = (_payload, parsed) => {
          clearTimeout(timer);
          if (parsed instanceof SyntaxError) reject(parsed);
          else resolve(parsed as ApcBridgeWelcome);
        };
        socket.on('data', (chunk) => conn.onData(chunk));
        socket.on('close', () => conn.onClose());
        socket.on('error', () => conn.onClose());
        conn.onData(extra);
      });
    } catch (error) {
      conn.close();
      throw error;
    }
    return conn;
  }

  private onData(chunk: Buffer): void {
    while (chunk.length > 0) {
      if (!this.frameSize) {
        const prefixSize = Math.min(10 - this.header.length, chunk.length);
        const prefix = chunk.subarray(0, prefixSize);
        const candidate = this.header.length ? Buffer.concat([this.header, prefix]) : prefix;
        let header;
        try {
          header = parseFrameHeader(candidate);
        } catch {
          this.header = Buffer.alloc(0);
          return;
        }
        if (!header) {
          this.header = candidate;
          return;
        }
        this.frameSize = header.size;
        if (this.header.length) this.frameChunks.push(this.header);
        this.frameBytes = this.header.length;
        this.header = Buffer.alloc(0);
      }
      const count = Math.min(this.frameSize - this.frameBytes, chunk.length);
      this.frameChunks.push(chunk.subarray(0, count));
      this.frameBytes += count;
      chunk = chunk.subarray(count);
      if (this.frameBytes !== this.frameSize) return;
      const frame = parseFrame(this.frameChunks.length === 1 ? this.frameChunks[0] : Buffer.concat(this.frameChunks, this.frameSize))!;
      this.frameChunks = [];
      this.frameBytes = this.frameSize = 0;
      if (frame.opcode === 0x9) this.socket?.write(pongFrame(frame.payload));
      if (frame.opcode === 0x8) { this.onClose(); return; }
      if (frame.opcode === 0x1) this.deliver(frame.payload.toString('utf8'));
    }
  }

  private onClose(): void {
    this.closedByServer = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('websocket closed by server while a request was pending'));
    }
    this.pending.clear();
    this.socket = null;
  }

  private deliver(payload: string): void {
    let id = '';
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
      id = typeof parsed?.id === 'string' ? parsed.id : '';
    } catch (error) { parsed = error; }
    const pendingEntry = id ? this.pending.get(id) : undefined;
    if (pendingEntry) {
      this.pending.delete(id);
      clearTimeout(pendingEntry.timer);
      pendingEntry.resolve(parsed);
      return;
    }
    if (this.pending.size === 0 && !id) {
      this.pushHandler?.(payload, parsed);
      return;
    }
    // 不匹配的推送：作为 push 上抛（welcome 类）
    this.pushHandler?.(payload, parsed);
  }

  /** 发送 JSON 请求并等待同 id 响应（超时抛错）。 */
  async request(payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (!this.socket) throw new Error('websocket connection is closed');
    const id = String(payload.id ?? '');
    const timeout = timeoutMs ?? 60000;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`websocket request timed out after ${timeout} ms (id=${id})`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(encodeTextFrame(JSON.stringify(payload)));
    });
  }

  /** 发送 close 帧并销毁套接字。 */
  close(): void {
    if (this.socket) {
      try { this.socket.write(Buffer.from([0x88, 0x00])); } catch (e) { }
      this.socket.destroy();
      this.socket = null;
    }
  }
}

function pongFrame(payload: Buffer): Buffer {
  const header = Buffer.alloc(2 + (payload.length > 125 ? 2 : 0));
  header[0] = 0x8a;
  if (payload.length <= 125) {
    header[1] = payload.length;
    return Buffer.concat([header, payload]);
  }
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}
