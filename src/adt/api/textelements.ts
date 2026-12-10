import { AdtHTTP } from "../AdtHTTP"
import { adtException, adtHttpStatus, isAdtError, isCsrfError } from "../AdtException"
import { objectStructure } from "./objectstructure"

export interface TextElement {
  id: string
  text: string
  maxLength?: number
  ddicReference?: string
}

export interface TextElementsResult {
  textElements: TextElement[]
  programName: string
}

export type TextElementCategory = "symbols" | "selections" | "headings"

export interface TextElementsReadOptions {
  /** Public reads can reject ambiguous 404s while write previews retain their default. */
  strict?: boolean
  /** In strict mode, verify a canonical program host after a text resource 404. Defaults to true. */
  probeProgram?: boolean
}

/** Uses numeric HTTP status only. ADT XML exceptions may carry status solely in err. */
export function isTextElementsNotFound(error: unknown): boolean {
  return hasExactTextElementsStatus(error, 404)
}

function hasExactTextElementsStatus(error: unknown, expected: number): boolean {
  if (isCsrfError(error)) return false
  const status = adtHttpStatus(error)
  if (status !== undefined)
    return status === expected && (!isAdtError(error) || error.err === expected)
  if (isAdtError(error)) return error.err === expected
  if (typeof error !== "object" || error === null) return false
  const candidate = error as { status?: unknown; response?: { status?: unknown } }
  // Conflicting adapter fields cannot establish an exact status.
  const statuses = [candidate.status, candidate.response?.status]
    .filter(value => value !== undefined)
  return statuses.length > 0 && statuses.every(value => value === expected)
}

function normalizeTextElementsProgram(program: string): string {
  const name = program.trim().toUpperCase()
  if (name.length > 40 || !/^(?:\/[A-Z0-9_]{1,9}\/)?[A-Z0-9_$]+$/.test(name))
    throw adtException("Invalid text elements program name")
  return name
}

/**
 * One independent GET of the program metadata resource, with identity validation.
 * A failed GET retains its original ADT/HTTP exception, including 401/403/404.
 */
export async function probeTextElementsProgram(h: AdtHTTP, program: string): Promise<void> {
  const name = normalizeTextElementsProgram(program)
  const host = `/sap/bc/adt/programs/programs/${encodeURIComponent(name.toLowerCase())}`
  const structure = await objectStructure(h, host)
  if (structure.metaData["adtcore:name"]?.toUpperCase() !== name ||
      structure.metaData["adtcore:type"] !== "PROG/P")
    throw adtException("Program host GET did not return the requested PROG/P metadata")
}

/** An independently verified program has missing ADT text resources. No backend body is included. */
export class TextElementsResourceUnavailableError extends Error {
  readonly code = "TEXT_ELEMENTS_RESOURCE_UNAVAILABLE"
  readonly programName: string
  readonly categories: readonly TextElementCategory[]

  constructor(program: string, categories: readonly TextElementCategory[], cause: unknown) {
    const name = normalizeTextElementsProgram(program)
    const missing = (["symbols", "selections", "headings"] as const)
      .filter(category => categories.includes(category))
    super(`Program ${name} exists, but ADT text resources returned HTTP 404 (${missing.join(", ")}). Text pool contents are undetermined.`, { cause })
    this.name = "TextElementsResourceUnavailableError"
    this.programName = name
    this.categories = missing
  }
}

/** Only bounded status information may leave the ADT layer in a tool error. */
export function textElementsReadErrorDetail(error: unknown): string | undefined {
  if (error instanceof TextElementsResourceUnavailableError) return `${error.code}: ${error.message}`
  if (isTextElementsNotFound(error)) return 'ADT returned HTTP 404. Verify the program name, resource and read access.'
  if (hasExactTextElementsStatus(error, 406)) return 'ADT returned HTTP 406 for the requested text media type.'
  const status = adtHttpStatus(error) ?? (isAdtError(error) ? error.err : undefined)
  if (status === 401) return 'ADT returned HTTP 401. Verify the SAP connection credentials.'
  if (status === 403) return 'ADT returned HTTP 403. Verify SAP read authorization.'
}

/** Derive a host only from the exact program text base URI, never from an arbitrary raw URI. */
function textElementsProgram(url: string): string | undefined {
  const match = /^\/sap\/bc\/adt\/textelements\/programs\/([^/?#]+)$/.exec(url)
  if (!match) return undefined
  try {
    return normalizeTextElementsProgram(decodeURIComponent(match[1]))
  } catch {
    return undefined
  }
}

/**
 * Builds the text elements base URL for an object.
 *
 * @param objectType  ADT type string, e.g. "PROG/P", "CLAS/OC", "FUGR/F"
 * @param objectName  Object name.  Names containing "/" (namespace objects) are URL-encoded.
 */
export function textElementsUrl(
  objectType: string,
  objectName: string
): string {
  const lower = objectName.toLowerCase()
  const encoded = lower.includes("/") ? encodeURIComponent(lower) : lower

  const upperType = objectType.toUpperCase()
  if (upperType.startsWith("CLAS"))
    return `/sap/bc/adt/textelements/classes/${encoded}`
  if (upperType.startsWith("FUGR"))
    return `/sap/bc/adt/textelements/functiongroups/${encoded}`
  return `/sap/bc/adt/textelements/programs/${encoded}`
}

export function parseTextElements(body: string): TextElement[] {
  const elements: TextElement[] = []
  let currentMaxLength: number | undefined
  let currentDdicReference: string | undefined
  for (const raw of body.split("\n")) {
    const line = raw.trim()
    if (line.startsWith("@MaxLength:")) {
      const n = parseInt(line.slice("@MaxLength:".length), 10)
      currentMaxLength = isNaN(n) ? undefined : n
    } else if (line.startsWith("@DDICReference:")) {
      currentDdicReference = line.slice("@DDICReference:".length)
    } else if (line.includes("=")) {
      const eq = line.indexOf("=")
      const id = line.slice(0, eq).trim()
      const text = line.slice(eq + 1)
      if (id) {
        elements.push({
          id,
          text,
          maxLength: currentMaxLength,
          ddicReference: currentDdicReference
        })
        currentMaxLength = undefined
        currentDdicReference = undefined
      }
    }
  }
  return elements
}

const VALID_HEADINGS = new Set([
  "LISTHEADER",
  "COLUMNHEADER_1",
  "COLUMNHEADER_2",
  "COLUMNHEADER_3",
  "COLUMNHEADER_4"
])

function validateTextElements(
  elements: TextElement[],
  category: TextElementCategory
): void {
  for (const el of elements) {
    const id = el.id.toUpperCase()
    if (category === "symbols") {
      if (id.length !== 3)
        throw adtException(`Symbol key "${el.id}" must be exactly 3 characters`)
      if (/\s/.test(id))
        throw adtException(`Symbol key "${el.id}" must not contain blanks`)
      if (el.maxLength && el.text.length > el.maxLength)
        throw adtException(
          `Symbol "${el.id}" text exceeds maxLength ${el.maxLength}`
        )
    } else if (category === "headings") {
      if (!VALID_HEADINGS.has(id))
        throw adtException(
          `Invalid heading key "${el.id}". Allowed: ${[...VALID_HEADINGS].join(", ")}`
        )
      const limit = id === "LISTHEADER" ? 71 : 255
      if (el.text.length > limit)
        throw adtException(
          `Heading "${el.id}" text exceeds maximum length of ${limit}`
        )
    } else if (category === "selections") {
      if (el.text.length > 30)
        throw adtException(
          `Selection "${el.id}" text exceeds maximum length of 30`
        )
    }
  }
}

export function formatTextElements(
  elements: TextElement[],
  category: TextElementCategory
): string {
  validateTextElements(elements, category)
  const lines: string[] = []
  for (const el of elements) {
    if (category === "symbols") {
      // S/4 真机实测（DS512 一致性校验）：每个文本符号前必须有自己的 @MaxLength
      // 指令行，缺失或一条指令修饰多个符号都会被 SAP 以“文本元素包含错误”拒绝。
      // 调用方未给 maxLength 时按 SE32 新建符号默认上限 132 兜底。
      lines.push(`@MaxLength:${el.maxLength && el.maxLength > 0 ? el.maxLength : 132}`)
    }
    if (category === "selections" && el.ddicReference)
      lines.push(`@DDICReference:${el.ddicReference}`)
    lines.push(`${el.id.toUpperCase()}=${el.text}`)
    if (category !== "headings") lines.push("")
  }
  return lines.join("\n")
}

/**
 * Retrieves text elements (selection texts) for an ABAP object.
 *
 * @param h   HTTP client
 * @param url Text elements base URL, e.g. from {@link textElementsUrl}
 */
export async function getTextElements(
  h: AdtHTTP,
  url: string,
  category: TextElementCategory = "symbols",
  options: TextElementsReadOptions = {}
): Promise<TextElementsResult> {
  const programName = url.split("/").pop() || url
  const program = options.strict ? textElementsProgram(url) : undefined
  const resource = `${url}/source/${category}`
  try {
    // sap-demo accepts text/plain. dev200 (BASIS 816) requires the per-category media type.
    const response = await h.request(resource, { headers: { Accept: 'text/plain' } }).catch(error => {
      if (!program || !hasExactTextElementsStatus(error, 406)) throw error
      return h.request(resource, { headers: { Accept: `application/vnd.sap.adt.textelements.${category}.v1` } })
    })
    return {
      textElements: parseTextElements(response.body),
      programName: decodeURIComponent(programName)
    }
  } catch (error) {
    if (!isTextElementsNotFound(error)) throw error
    if (!options.strict)
      return { textElements: [], programName: decodeURIComponent(programName) }
    if (!program || options.probeProgram === false) throw error
    await probeTextElementsProgram(h, program)
    throw new TextElementsResourceUnavailableError(program, [category], error)
  }
}

/**
 * Writes text elements for an ABAP object.
 * The caller is responsible for locking (via the generic `lock()`) before
 * and unlocking (via `unLock()` then activating) after.
 *
 * @param h          HTTP client
 * @param url        Text elements base URL, e.g. from {@link textElementsUrl}
 * @param elements   Array of text elements to write
 * @param lockHandle Lock handle obtained from `lock()`
 * @param transport  Optional transport/correction number
 */
export async function setTextElements(
  h: AdtHTTP,
  url: string,
  category: TextElementCategory,
  elements: TextElement[],
  lockHandle: string,
  transport?: string
): Promise<void> {
  const qs: Record<string, string> = { lockHandle }
  if (transport) qs.corrNr = transport
  const body = formatTextElements(elements, category)
  const u = `${url}/source/${category}`
  // 媒体类型按系统自适应（415 重试）：同一端点在不同系统的白名单相反——
  //   sap-demo（2026-09-30 实测）：只认 text/plain，v1 专用类型 415；
  //   sap-dev（2026-10-04 实测）：只认 application/vnd.sap.adt.textelements.<sub>.v1，
  //   text/plain 415。先发 ADT 规范的 v1 类型，415 再退 text/plain 重试。
  const v1Accept = `application/vnd.sap.adt.textelements.${category}.v1`
  try {
    await h.request(u, {
      method: "PUT",
      headers: { "Content-Type": v1Accept, Accept: v1Accept },
      qs,
      body
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/415|Unsupported Media Type|not acceptable/i.test(message)) throw error
    await h.request(u, {
      method: "PUT",
      headers: { "Content-Type": "text/plain; charset=UTF-8", Accept: "text/plain" },
      qs,
      body
    })
  }
}
