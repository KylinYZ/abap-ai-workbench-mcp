/**
 * 工具响应文本序列化的唯一出口。
 *
 * 背景:MCP 工具响应的 `content[].text` 由各 handler 用 JSON.stringify 构造,
 * 此前均为压缩形态(无缩进)。压缩对 LLM 消费更省 token(大响应 pretty 化会
 * 膨胀 30%~60% 字节),但人工在客户端日志里核对返回时不可读。本模块提供
 * 部署级开关 `SAP_MCP_JSON_PRETTY=true` 切换缩进格式(2 空格),默认保持
 * 压缩。每次读取环境变量，只有其值变化时才重新解析格式选项。
 *
 * 注意边界——只有"响应文本"走这里;以下场景必须保持压缩口径,不得替换:
 *   - MrtrElicitation 的 canonical 签名(哈希稳定性);
 *   - requestLimits 的字节计量(阈值语义按数据量,不随展示格式膨胀);
 *   - logger 的单行日志。
 */

/** 布尔环境变量解析:与 SessionResilienceConfig 的 booleanValue 同语义。 */
function booleanValue(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes') return true;
  if (value === 'false' || value === '0' || value === 'no') return false;
  throw new Error(`${name} received '${raw}'; expected true or false.`);
}

let cachedPrettyValue: string | undefined;
let cachedPretty = false;

/** SAP_MCP_JSON_PRETTY 是否开启(默认 false = 压缩)。 */
export function isJsonPrettyEnabled(environment?: Record<string, string | undefined>): boolean {
  const key = 'SAP_MCP_JSON_PRETTY';
  if (environment) return booleanValue(environment[key], key, false);
  const raw = process.env[key];
  if (raw !== cachedPrettyValue) {
    cachedPretty = booleanValue(raw, key, false);
    cachedPrettyValue = raw;
  }
  return cachedPretty;
}

/**
 * 序列化工具响应文本:统一处理 bigint(JSON.stringify 原生抛
 * "Do not know how to serialize a BigInt"),并按部署开关决定缩进。
 * 所有 handler 的 `text:` 字段与本文件出口之外不宜再直接 stringify 响应。
 */
export function serializeJsonText(value: unknown, environment?: Record<string, string | undefined>): string {
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item,
    isJsonPrettyEnabled(environment) ? 2 : 0);
}

const compactResponseText = new WeakMap<object, { value: unknown; text: string }>();

export const INTERNAL_TOOL_RESULT = Symbol.for('sap.mcp.internalResult');

export function attachInternalResult<T extends object>(result: T, payload: unknown): T {
  return Object.defineProperty(result, INTERNAL_TOOL_RESULT, { value: payload });
}

export function readInternalResult(result: object): unknown {
  return (result as Record<symbol, unknown>)[INTERNAL_TOOL_RESULT];
}

export function isEmitStructuredContentEnabled(environment = process.env): boolean {
  const key = 'SAP_MCP_EMIT_STRUCTURED_CONTENT';
  return booleanValue(environment[key], key, true);
}

export function jsonToolResult<T extends object>(structuredContent: T, outputSchema?: object) {
  const pretty = isJsonPrettyEnabled();
  let convertedBigInt = false;
  const text = JSON.stringify(structuredContent, (_key, item) => {
    if (typeof item !== 'bigint') return item;
    convertedBigInt = true;
    return item.toString();
  }, pretty ? 2 : 0);
  const emit = isEmitStructuredContentEnabled();
  const result = attachInternalResult({ content: [{ type: 'text' as const, text }],
    ...(emit || outputSchema ? { structuredContent } : {}) }, structuredContent);
  if (!pretty && !convertedBigInt) compactResponseText.set(result, { value: structuredContent, text });
  return result;
}

export function getCompactResponseText(result: object, structuredContent: unknown): string | undefined {
  const cached = compactResponseText.get(result);
  return cached?.value === structuredContent ? cached?.text : undefined;
}
