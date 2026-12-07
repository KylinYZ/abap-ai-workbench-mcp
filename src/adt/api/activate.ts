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
  "adtcore:description"?: string
}
export interface InactiveObjectRecord {
  object?: InactiveObjectElement
  transport?: InactiveObjectElement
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
    user: source["@_ioc:user"]
  } as InactiveObjectElement
}

function parseInactive(raw: any): InactiveObjectRecord[] {
  return xmlArray(raw, "ioc:inactiveObjects", "ioc:entry").map((obj: any) => {
    return {
      object: toElement(xmlNode(obj, "ioc:object")),
      transport: toElement(xmlNode(obj, "ioc:transport"))
    }
  })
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
      if (normalized in result) throw adtException("Duplicate inactive object attribute identity")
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
  if (separator >= 0 && !uri) throw adtException("Unbound namespace prefix in inactive object XML")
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
        `<adtcore:objectReference adtcore:uri="${encodeEntity(i["adtcore:uri"])}" adtcore:type="${encodeEntity(i["adtcore:type"])}" adtcore:parentUri="${encodeEntity(i["adtcore:parentUri"])}" adtcore:name="${encodeEntity(i["adtcore:name"])}"/>`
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
    const raw = fullParse(response.body)
    inactive = parseInactive(normalizeInactiveNamespaces(raw))
    messages = xmlArray(raw, "chkl:messages", "msg").map((m: any) => {
      const message = xmlNodeAttr(m)
      message.shortText = (m.shortText && m.shortText.txt) || "Syntax error"
      return message
    }) as ActivationResultMessage[]
    if (inactive.length > 0) success = false
    else
      messages.some(m => {
        if (m.type.match(/[EAX]/)) success = false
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

  // SAP user IDs may have leading zeroes. Numeric attribute coercion loses
  // authenticated identity and must not run on an inactive-object feed.
  if (XMLValidator.validate(response.body) !== true) throw adtException("Malformed inactive object feed XML")
  const raw = normalizeInactiveNamespaces(fullParse(response.body, { parseAttributeValue: false }))
  if (Object.keys(raw).length !== 1 || !Object.prototype.hasOwnProperty.call(raw, "ioc:inactiveObjects")) {
    throw adtException("Unrecognized inactive object feed schema")
  }
  const root = raw["ioc:inactiveObjects"]
  if (!validInactiveNode(root, ["ioc:entry"], true)) {
    throw adtException("Unrecognized inactive object feed contents")
  }
  for (const [key, value] of Object.entries(root || {})) {
    if (!key.startsWith("@_")) continue
    const localName = key.slice(2).replace(/^\{[^}]*\}/, "").split(":").pop()!.toLowerCase()
    const marker = String(value).trim().toLowerCase()
    const incomplete = (["truncated", "hasmore", "hasmoreentries", "hasmoreobjects"].includes(localName) && !["false", "0"].includes(marker))
      || (["complete", "iscomplete"].includes(localName) && !["true", "1"].includes(marker))
      || (["next", "nextpage", "nextlink", "nexttoken"].includes(localName) && marker !== "")
    if (incomplete) throw adtException("Inactive object feed is incomplete or paginated; the complete inactive scope cannot be verified")
  }
  for (const entry of xmlArray<any>(raw, "ioc:inactiveObjects", "ioc:entry")) {
    if (!validInactiveNode(entry, ["ioc:object", "ioc:transport"]) || (!entry["ioc:object"] && !entry["ioc:transport"])) {
      throw adtException("Unrecognized inactive object entry")
    }
    for (const kind of ["ioc:object", "ioc:transport"]) {
      const element = entry[kind]
      if (element === undefined) continue
      if (!validInactiveNode(element, ["ioc:ref"]) || !element["ioc:ref"]) {
        throw adtException("Unrecognized inactive object reference schema")
      }
      const reference = element["ioc:ref"]
      if (!validInactiveNode(reference, []) || ["uri", "type", "name"].some(field =>
        typeof reference[`@_adtcore:${field}`] !== "string" || !reference[`@_adtcore:${field}`].trim())) {
        throw adtException("Inactive object reference is missing its SAP core identity")
      }
    }
  }
  return parseInactive(raw)
}

/** Metadata attributes are allowed, while text, foreign elements and repeated singleton nodes are rejected. */
function validInactiveNode(node: any, children: string[], allowEmpty = false): boolean {
  if (node === "") return allowEmpty
  if (!node || typeof node !== "object" || Array.isArray(node)) return false
  return Object.keys(node).every(key => children.includes(key) || key.startsWith("@_")
    || (key === "#text" && String(node[key]).trim() === ""))
}
