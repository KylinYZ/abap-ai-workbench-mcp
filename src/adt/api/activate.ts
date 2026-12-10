import { adtException, ValidateObjectUrl } from "../AdtException"
import { AdtHTTP } from "../AdtHTTP"
import { XMLValidator } from "fast-xml-parser"
import {
  fullParse,
  encodeEntity,
  isArray,
  isString,
  xmlArray,
  xmlNode,
  xmlNodeAttr
} from "../utilities"

export interface InactiveObject {
  "adtcore:uri": string
  "adtcore:type": string
  "adtcore:name": string
  "adtcore:parentUri": string
}
export interface InactiveObjectElement extends InactiveObject {
  user: string
  deleted: boolean
  linked?: boolean
  "adtcore:description"?: string
}
export interface InactiveObjectRecord {
  object?: InactiveObjectElement
  transport?: InactiveObjectElement
}

export class InactiveObjectFeedDecodeError extends Error {
  constructor(
    public readonly category: "INVALID_XML" | "INVALID_FEED_SCHEMA" | "INCOMPLETE_FEED",
    message: string
  ) {
    super(message)
    this.name = "InactiveObjectFeedDecodeError"
  }
}

export interface ActivationResultMessage {
  objDescr: string
  type: string
  line: number
  href: string
  forceSupported: boolean
  shortText: string
}
export interface ActivationResult {
  success: boolean
  messages: ActivationResultMessage[]
  inactive: InactiveObjectRecord[]
}

export class ActivationResponseDecodeError extends Error {
  constructor(public readonly category: "INVALID_XML" | "INVALID_ACTIVATION_RESPONSE" = "INVALID_XML") {
    super(category === "INVALID_XML" ? "Malformed activation response XML" : "Unrecognized activation response schema")
    this.name = "ActivationResponseDecodeError"
  }
}

function normalizeChecklist(raw: any, inherited: Record<string, string> = {}): any {
  if (!raw || typeof raw !== "object") return raw
  const bindings = inactiveNamespaceBindings(raw, inherited)
  const result: Record<string, any> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("@_xmlns")) continue
    const attribute = key.startsWith("@_")
    const name = attribute ? key.slice(2) : key
    const parts = name.split(":")
    const scopedBindings = attribute ? bindings : inactiveNamespaceBindings(value, bindings)
    const namespace = parts.length > 1 ? scopedBindings[parts[0]] : (attribute ? undefined : scopedBindings[""])
    const local = namespace === "http://www.sap.com/abapxml/checklist" ? parts.at(-1)! : name
    const normalized = attribute ? `@_${local}` : local
    result[normalized] = Array.isArray(value)
      ? value.map(child => normalizeChecklist(child, bindings))
      : normalizeChecklist(value, bindings)
  }
  return result
}

export interface MainInclude {
  "adtcore:uri": string
  "adtcore:type": string
  "adtcore:name": string
}

function toElement(source: any) {
  if (!source || !source["ioc:ref"]) return undefined
  const deleted = source["@_ioc:deleted"]
  return {
    ...xmlNodeAttr(source["ioc:ref"]),
    // XML Schema boolean also permits 0/1. Unknown values fail closed.
    deleted: deleted === undefined ? false : ![false, "false", 0, "0"].includes(deleted),
    user: source["@_ioc:user"],
    ...([true, "true", 1, "1"].includes(source["@_ioc:linked"]) ? { linked: true } : {})
  } as InactiveObjectElement
}

/**
 * Prefixes are aliases in XML, including on older ADT feeds. Normalize only
 * the existing entry/object/ref schema and the known inactive/core namespaces.
 * Preserve all attributes on their original element, especially user/deleted.
 */
function normalizeInactiveNamespaces(raw: any, inherited: Record<string, string> = {}): any {
  if (!raw || typeof raw !== "object") return raw
  const namespaces = inactiveNamespaceBindings(raw, inherited)
  const result: Record<string, any> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("@_xmlns") || key === "?xml") continue
    if (key === "#text") {
      result[key] = value
    } else if (key.startsWith("@_")) {
      const normalized = `@_${inactiveXmlName(key.slice(2), namespaces, true)}`
      if (normalized in result) throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Duplicate inactive object attribute identity")
      result[normalized] = value
    } else {
      // A declaration on each child scopes its own element name. Resolve array
      // entries separately and retain siblings using different alias prefixes.
      for (const child of Array.isArray(value) ? value : [value]) {
        const bindings = inactiveNamespaceBindings(child, namespaces)
        const normalized = inactiveXmlName(key, bindings, false)
        const node = normalizeInactiveNamespaces(child, bindings)
        if (normalized in result) {
          if (!Array.isArray(result[normalized])) result[normalized] = [result[normalized]]
          result[normalized].push(node)
        } else {
          result[normalized] = node
        }
      }
    }
  }
  return result
}

function inactiveNamespaceBindings(raw: any, inherited: Record<string, string>): Record<string, string> {
  const bindings: Record<string, string> = { xml: "http://www.w3.org/XML/1998/namespace", ...inherited }
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(raw)) {
      if (key === "@_xmlns") bindings[""] = raw[key]
      else if (key.startsWith("@_xmlns:")) bindings[key.slice(8)] = raw[key]
    }
  }
  return bindings
}

function inactiveXmlName(name: string, bindings: Record<string, string>, attribute: boolean): string {
  const separator = name.indexOf(":")
  const prefix = separator < 0 ? "" : name.slice(0, separator)
  const localName = separator < 0 ? name : name.slice(separator + 1)
  const uri = attribute && separator < 0 ? "" : bindings[prefix]
  if (separator >= 0 && !uri) throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Unbound namespace prefix in inactive object XML")
  const aliases: Record<string, string> = {
    "http://www.sap.com/adt/activation/inactiveobjects": "ioc",
    "http://www.sap.com/adt/inactivectsobjects": "ioc",
    "http://www.sap.com/abapxml/inactiveCtsObjects": "ioc",
    "http://www.sap.com/adt/core": "adtcore"
  }
  return aliases[uri] ? `${aliases[uri]}:${localName}` : uri ? `{${uri}}${localName}` : localName
}

export async function activate(
  h: AdtHTTP,
  object: InactiveObject | InactiveObject[],
  preauditRequested?: boolean
): Promise<ActivationResult>
export async function activate(
  h: AdtHTTP,
  objectName: string,
  objectUrl: string,
  mainInclude?: string,
  preauditRequested?: boolean
): Promise<ActivationResult>
export async function activate(
  h: AdtHTTP,
  objectNameOrObjects: string | InactiveObject | InactiveObject[],
  objectUrlOrPreauditReq: string | boolean = true,
  mainInclude?: string,
  preauditRequested = true
) {
  let objects: string[] = []
  let incl = ""
  if (isString(objectNameOrObjects)) {
    if (!isString(objectUrlOrPreauditReq))
      throw adtException("Invalid parameters, objectUrl should be  a string")
    ValidateObjectUrl(objectUrlOrPreauditReq || "")

    if (mainInclude) incl = `?context=${encodeURIComponent(mainInclude)}`
    objects.push(
      `<adtcore:objectReference adtcore:uri="${encodeEntity(objectUrlOrPreauditReq + incl)}" adtcore:name="${encodeEntity(objectNameOrObjects)}"/>`
    )
  } else {
    let inactives: InactiveObject[]
    if (isString(objectUrlOrPreauditReq))
      throw adtException(
        "Invalid parameters, preauditRequested should be a boolean"
      )
    preauditRequested = objectUrlOrPreauditReq
    if (isArray(objectNameOrObjects)) {
      inactives = objectNameOrObjects
    } else inactives = [objectNameOrObjects]
    inactives.forEach(i => ValidateObjectUrl(i["adtcore:uri"]))
    objects = inactives.map(
      i =>
        `<adtcore:objectReference adtcore:uri="${encodeEntity(i["adtcore:uri"])}" adtcore:type="${encodeEntity(i["adtcore:type"])}"${i["adtcore:parentUri"] ? ` adtcore:parentUri="${encodeEntity(i["adtcore:parentUri"])}"` : ""} adtcore:name="${encodeEntity(i["adtcore:name"])}"/>`
    )
  }
  const qs = { method: "activate", preauditRequested }

  const body =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">` +
    objects.join(`\n`) +
    `</adtcore:objectReferences>`
  const response = await h.request("/sap/bc/adt/activation", {
    body,
    method: "POST",
    qs
  })
  let messages: ActivationResultMessage[] = []
  let success = true
  let inactive: InactiveObjectRecord[] = []
  if (response.body) {
    if (XMLValidator.validate(response.body) !== true) throw new ActivationResponseDecodeError()
    const raw = fullParse(response.body)
    const roots = Object.keys(raw).filter(key => key !== "?xml")
    if (roots.length !== 1) throw new ActivationResponseDecodeError("INVALID_ACTIVATION_RESPONSE")
    const rootName = roots[0]
    const bindings = inactiveNamespaceBindings(raw[rootName], {})
    const [prefix, local] = rootName.includes(":") ? rootName.split(":") : ["", rootName]
    const namespace = bindings[prefix]
    const checklistResponse = local === "messages" && namespace === "http://www.sap.com/abapxml/checklist"
    const inactiveResponse = local === "inactiveObjects" && [
      "http://www.sap.com/adt/activation/inactiveobjects",
      "http://www.sap.com/adt/inactivectsobjects",
      "http://www.sap.com/abapxml/inactiveCtsObjects"
    ].includes(namespace)
    if (inactiveResponse) {
      inactive = decodeInactiveObjects(response.body)
      return { messages, success: inactive.length === 0, inactive } as ActivationResult
    }
    if (!checklistResponse) throw new ActivationResponseDecodeError("INVALID_ACTIVATION_RESPONSE")
    const checklist = normalizeChecklist(raw)
    const root = checklist.messages
    if (!validInactiveNode(root, ["msg", "properties"], true)) {
      throw new ActivationResponseDecodeError("INVALID_ACTIVATION_RESPONSE")
    }
    messages = xmlArray(root, "msg").map((m: any) => {
      const message = xmlNodeAttr(m)
      if (!message || !/^[EAWISX]$/i.test(String(message.type || "").trim())) {
        throw new ActivationResponseDecodeError("INVALID_ACTIVATION_RESPONSE")
      }
      message.shortText = String(m.shortText?.txt?.["#text"] ?? m.shortText?.txt ?? "Syntax error")
      return message
    }) as ActivationResultMessage[]
    if (inactive.length > 0) success = false
    else
      messages.some(m => {
        if (/^[EAX]$/i.test(String(m.type || "").trim())) success = false
        return !success
      })
  }
  return { messages, success, inactive } as ActivationResult
}

export async function mainPrograms(h: AdtHTTP, IncludeUrl: string) {
  ValidateObjectUrl(IncludeUrl)
  const response = await h.request(`${IncludeUrl}/mainprograms`)
  const parsed = fullParse(response.body)
  const includes = xmlArray(
    parsed["adtcore:objectReferences"],
    "adtcore:objectReference"
  ).map(xmlNodeAttr)
  return includes as MainInclude[]
}

export function inactiveObjectsInResults(
  results: ActivationResult
): InactiveObject[] {
  const obj = results.inactive.filter(x => x.object).map(x => x.object)
  return obj.map(o => {
    const { user, deleted, ...rest } = o!
    return rest
  })
}

export async function inactiveObjects(h: AdtHTTP, Accept?: string) {
  Accept =
    Accept ||
    "application/vnd.sap.adt.inactivectsobjects.v1+xml, application/xml;q=0.8"
  const headers = { Accept }

  const response = await h.request("/sap/bc/adt/activation/inactiveobjects", {
    headers
  })

  return decodeInactiveObjects(response.body)
}

function decodeInactiveObjects(body: string): InactiveObjectRecord[] {
  // SAP user IDs may have leading zeroes. Numeric attribute coercion loses
  // authenticated identity and must not run on an inactive-object feed.
  if (typeof body !== "string" || XMLValidator.validate(body) !== true) {
    throw new InactiveObjectFeedDecodeError("INVALID_XML", "Malformed inactive object feed XML")
  }
  const raw = normalizeInactiveNamespaces(fullParse(body, { parseAttributeValue: false }))
  if (Object.keys(raw).length !== 1 || !Object.prototype.hasOwnProperty.call(raw, "ioc:inactiveObjects")) {
    throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Unrecognized inactive object feed schema")
  }
  const root = raw["ioc:inactiveObjects"]
  if (!validInactiveNode(root, ["ioc:entry"], true)) {
    throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Unrecognized inactive object feed contents")
  }
  for (const [key, value] of Object.entries(root || {})) {
    if (!key.startsWith("@_")) continue
    const localName = key.slice(2).replace(/^\{[^}]*\}/, "").split(":").pop()!.toLowerCase()
    const marker = String(value).trim().toLowerCase()
    const incomplete = (["truncated", "hasmore", "hasmoreentries", "hasmoreobjects"].includes(localName) && !["false", "0"].includes(marker))
      || (["complete", "iscomplete"].includes(localName) && !["true", "1"].includes(marker))
      || (["next", "nextpage", "nextlink", "nexttoken"].includes(localName) && marker !== "")
    if (incomplete) throw new InactiveObjectFeedDecodeError("INCOMPLETE_FEED", "Inactive object feed is incomplete or paginated; the complete inactive scope cannot be verified")
  }
  const records: InactiveObjectRecord[] = []
  for (const entry of xmlArray<any>(raw, "ioc:inactiveObjects", "ioc:entry")) {
    if (!validInactiveNode(entry, ["ioc:object", "ioc:transport"])) {
      throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Unrecognized inactive object entry")
    }
    if (Object.keys(entry).length === 2 && isEmptyInactivePlaceholder(entry["ioc:object"])
      && isEmptyInactivePlaceholder(entry["ioc:transport"])) continue
    let validReferenceCount = 0
    for (const kind of ["ioc:object", "ioc:transport"]) {
      const element = entry[kind]
      if (element === undefined || isEmptyInactivePlaceholder(element)) continue
      if (!validInactiveNode(element, ["ioc:ref"]) || !element["ioc:ref"]) {
        throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Unrecognized inactive object reference schema")
      }
      const reference = element["ioc:ref"]
      if (!validInactiveNode(reference, []) || ["uri", "type", "name"].some(field =>
        typeof reference[`@_adtcore:${field}`] !== "string" || !reference[`@_adtcore:${field}`].trim())) {
        throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Inactive object reference is missing its SAP core identity")
      }
      validReferenceCount += 1
    }
    if (validReferenceCount === 0) {
      throw new InactiveObjectFeedDecodeError("INVALID_FEED_SCHEMA", "Inactive object entry has no valid object or transport reference")
    }
    records.push({
      object: toElement(entry["ioc:object"]),
      transport: toElement(entry["ioc:transport"])
    })
  }
  return records
}

function isEmptyInactivePlaceholder(element: unknown): boolean {
  return element === "" || (validInactiveNode(element, []) && Object.keys(element as object).every(key => key === "#text"))
}

/** Metadata attributes are allowed, while text, foreign elements and repeated singleton nodes are rejected. */
function validInactiveNode(node: any, children: string[], allowEmpty = false): boolean {
  if (node === "") return allowEmpty
  if (!node || typeof node !== "object" || Array.isArray(node)) return false
  return Object.keys(node).every(key => children.includes(key) || key.startsWith("@_")
    || (key === "#text" && String(node[key]).trim() === ""))
}
