import { adtException, ValidateObjectUrl } from "../AdtException"
import { SAPRC } from "../AdtException"
import { AdtHTTP } from "../AdtHTTP"
import {
  fullParse,
  JSON2AbapXML,
  parse,
  parseSapDate,
  toSapDate,
  xmlArray,
  xmlNode,
  xmlNodeAttr
} from "../utilities"
import { Link } from "./objectstructure"
import { XMLValidator } from "fast-xml-parser"

interface TransportHeader {
  TRKORR: string
  TRFUNCTION: string
  TRSTATUS: string
  TARSYSTEM: string
  AS4USER: string
  AS4DATE: string
  AS4TIME: string
  AS4TEXT: string
  CLIENT: string
}
interface TransportLock {
  HEADER: TransportHeader
  TASKS: TransportHeader[]
  OBJECT_KEY: {
    OBJ_NAME: string
    OBJECT: string
    PGMID: string
  }
}
export interface TransportInfo {
  PGMID: string
  OBJECT: string
  OBJECTNAME: string
  OPERATION: string
  DEVCLASS: string
  CTEXT: string
  KORRFLAG: string
  AS4USER: string
  PDEVCLASS: string
  DLVUNIT: string
  MESSAGES?: {
    SEVERITY: string
    SPRSL: string
    ARBGB: string
    MSGNR: number
    VARIABLES: string[]
    TEXT: string
  }[]
  NAMESPACE: string
  RESULT: string
  RECORDING: string
  EXISTING_REQ_ONLY: string
  TRANSPORTS: TransportHeader[]
  TADIRDEVC?: string
  URI?: string
  LOCKS?: TransportLock
}

export interface TransportConfigurationEntry {
  createdBy: string
  changedBy: string
  client: string
  link: string
  etag: string
  createdAt: number
  changedAt: number
}
export enum TransportDateFilter {
  SinceYesterday = 0,
  SincleTwoWeeks = 1,
  SinceFourWeeks = 2,
  DateRange = 3
}

export interface SimpleTransportConfiguration {
  DateFilter:
    | TransportDateFilter.SinceYesterday
    | TransportDateFilter.SincleTwoWeeks
    | TransportDateFilter.SinceFourWeeks
  WorkbenchRequests: boolean
  TransportOfCopies: boolean
  Released: boolean
  User: string
  CustomizingRequests: boolean
  Modifiable: boolean
}

export interface RangeTransportConfiguration {
  DateFilter: TransportDateFilter
  FromDate: number
  ToDate: number
  WorkbenchRequests: boolean
  TransportOfCopies: boolean
  Released: boolean
  User: string
  CustomizingRequests: boolean
  Modifiable: boolean
}

export type TransportConfiguration =
  | SimpleTransportConfiguration
  | RangeTransportConfiguration

function extractLocks(raw: any): TransportLock | undefined {
  const lock = raw && raw.CTS_OBJECT_LOCK
  if (!lock) return
  try {
    const holder = lock.LOCK_HOLDER
    const TASKS: TransportHeader[] = xmlArray(holder, "TASK_HEADERS").map(
      (x: any) => x.CTS_TASK_HEADER
    )
    return {
      HEADER: holder.REQ_HEADER,
      OBJECT_KEY: xmlNode(lock, "OBJECT_KEY"),
      TASKS
    }
  } catch {
    return
  }
}

function extractTransports(raw: any): TransportHeader[] {
  return xmlArray(raw, "CTS_REQUEST").map((x: any) => x.REQ_HEADER)
}

export async function transportInfo(
  h: AdtHTTP,
  URI: string,
  DEVCLASS: string = "",
  OPERATION: string = "I"
): Promise<TransportInfo> {
  ValidateObjectUrl(URI)
  const body = JSON2AbapXML({
    DEVCLASS,
    OPERATION,
    URI
  })

  const headers = {
    Accept:
      "application/vnd.sap.as+xml;charset=UTF-8;dataname=com.sap.adt.transport.service.checkData",
    "Content-Type":
      "application/vnd.sap.as+xml; charset=UTF-8; dataname=com.sap.adt.transport.service.checkData"
  }
  const response = await h.request("/sap/bc/adt/cts/transportchecks", {
    body,
    method: "POST",
    headers
  })
  const { REQUESTS, LOCKS, MESSAGES, ...header } = parse(response.body)[
    "asx:abap"
  ]["asx:values"].DATA
  const messages = xmlArray<NonNullable<TransportInfo['MESSAGES']>[number]>(MESSAGES, "CTS_MESSAGE")
  for (const message of messages) {
    if (!message || typeof message.SEVERITY !== 'string' || !message.SEVERITY.trim()) {
      throw adtException('CTS preflight returned a message without severity')
    }
    if (/[EAX]/.test(message.SEVERITY.trim().toUpperCase())) {
      throw adtException(String(message.TEXT || 'CTS preflight rejected the request'))
    }
  }
  const TRANSPORTS = extractTransports(REQUESTS)
  return { ...header, LOCKS: extractLocks(LOCKS), TRANSPORTS }
}

export async function createTransport(
  h: AdtHTTP,
  REF: string,
  REQUEST_TEXT: string,
  DEVCLASS: string,
  OPERATION: string = "I",
  transportLayer = ""
): Promise<string> {
  ValidateObjectUrl(REF)
  const body = JSON2AbapXML({ DEVCLASS, REQUEST_TEXT, REF, OPERATION })
  const qs = transportLayer ? { transportLayer } : {}
  const response = await h.request("/sap/bc/adt/cts/transports", {
    body,
    qs,
    headers: {
      Accept: "text/plain",
      "Content-Type":
        "application/vnd.sap.as+xml; charset=UTF-8; dataname=com.sap.adt.CreateCorrectionRequest"
    },
    method: "POST"
  })
  const transport = response.body?.split("/").pop()
  return transport || ""
}

export interface TransportObject {
  "tm:pgmid": string
  "tm:type": string
  "tm:name": string
  "tm:obj_func"?: string
  "tm:dummy_uri": string
  "tm:obj_info": string
}
export interface TransportTask {
  "tm:number": string
  "tm:owner": string
  "tm:desc": string
  "tm:status": string
  "tm:uri": string
  links: Link[]
  objects: TransportObject[]
}

export interface TransportRequest extends TransportTask {
  "tm:parent"?: string
  "tm:type"?: string
  tasks: TransportTask[]
  detailsResponse?: {
    shape: "USER_WORKBENCH_TREE"
    requestedNumber: string
    matchingRequests: Array<{
      number: string
      status: string
      type?: string
      released: boolean
      owner?: string
      description?: string
      tasks?: Array<{ number: string; owner: string; status: string }>
    }>
  }
}

export interface TransportTarget {
  "tm:name": string
  "tm:desc": string
  modifiable: TransportRequest[]
  released: TransportRequest[]
}

export interface TransportsOfUser {
  workbench: TransportTarget[]
  customizing: TransportTarget[]
}
const parseTask = (t: any) => {
  const task = {
    ...xmlNodeAttr(t),
    links: xmlArray(t, "atom:link").map(xmlNodeAttr),
    objects: xmlArray(t, "tm:abap_object").map(xmlNodeAttr)
  }
  if (task["tm:desc"]) task["tm:desc"] = task["tm:desc"]
  return task as TransportTask
}
const parseRequest = (r: any) => {
  const request: TransportRequest = {
    ...parseTask(r),
    tasks: xmlArray(r, "tm:task").map(parseTask)
  }
  // 真机实证（2026-09-30 sap-demo）：请求级对象条目在 <tm:all_objects> 包装元素
  // 之下（属性形态 tm:pgmid/tm:type/tm:name，无 tm:obj_func），直接子级
  // tm:abap_object 不存在——此前 objects 恒为空数组，导致清理链的传输证据
  // 核验"看不到"任何登记条目而必然 VERIFICATION_FAILED。此处兼容两种形态。
  const allObjects = xmlArray(r, "tm:all_objects", "tm:abap_object").map(xmlNodeAttr)
  if (allObjects.length > 0) {
    request.objects = [...request.objects, ...allObjects]
  }
  return request
}
const parseTargets = (s: any) => ({
  ...xmlNodeAttr(s),
  modifiable: xmlArray(s, "tm:modifiable", "tm:request").map(parseRequest),
  released: xmlArray(s, "tm:released", "tm:request").map(parseRequest)
})

// ED1 7.51 实测返回 `cts/adt/tm` 变体命名空间；较高版本沿用
// `cts/transportorganizer`。两者都只是工作台树容器，不构成请求本身的精确证据。
const USER_WORKBENCH_TREE_NAMESPACES = new Set([
  "http://www.sap.com/cts/transportorganizer",
  "http://www.sap.com/cts/adt/tm"
])

function userWorkbenchTreeResponse(parsed: any, body: string, transportNumber: string): TransportRequest["detailsResponse"] {
  const root = parsed?.["tm:root"]
  if (!root || Array.isArray(root) || root["tm:request"] !== undefined
    || !USER_WORKBENCH_TREE_NAMESPACES.has(root["@_xmlns:tm"])) return
  const workbench = root["tm:workbench"]
  if (!workbench || typeof workbench !== "object" || Array.isArray(workbench)) return
  const containers = [workbench, ...xmlArray<any>(workbench, "tm:target")]
  const requests = containers.flatMap(container => ["tm:modifiable", "tm:released"].flatMap(kind =>
    xmlArray<any>(container, kind, "tm:request").map(request => ({
      number: String(request?.["@_tm:number"] ?? "").trim().toUpperCase(),
      status: String(request?.["@_tm:status"] ?? "").trim().toUpperCase(),
      type: request?.["@_tm:type"],
      released: kind === "tm:released",
      row: request
    }))))
  if (!requests.length || requests.some(request => !/^[A-Z0-9]{10}$/.test(request.number) || !request.status)
    || XMLValidator.validate(body) !== true) return
  return {
    shape: "USER_WORKBENCH_TREE",
    requestedNumber: transportNumber,
    matchingRequests: requests.filter(request => request.number === transportNumber.toUpperCase()).map(({ row, ...request }) => ({
      ...request,
      ...(row["@_tm:owner"] !== undefined ? { owner: String(row["@_tm:owner"]).trim() } : {}),
      ...(row["@_tm:desc"] !== undefined ? { description: String(row["@_tm:desc"]).trim() } : {}),
      ...(row["tm:task"] !== undefined ? {
        tasks: xmlArray<any>(row, "tm:task").map(task => ({
          number: String(task?.["@_tm:number"] ?? "").trim().toUpperCase(),
          owner: String(task?.["@_tm:owner"] ?? "").trim(),
          status: String(task?.["@_tm:status"] ?? "").trim().toUpperCase()
        }))
      } : {})
    }))
  }
}

export async function transportDetails(h: AdtHTTP, transportNumber: string) {
  const Accept = "application/vnd.sap.adt.transportorganizer.v1+xml"
  const url = `/sap/bc/adt/cts/transportrequests/${transportNumber}`
  const raw = await h.request(url, { headers: { Accept } })
  const parsed = fullParse(raw.body)
  const details = parseRequest(xmlNode(parsed, "tm:root", "tm:request"))
  const treeResponse = userWorkbenchTreeResponse(parsed, raw.body, transportNumber)
  if (treeResponse) details.detailsResponse = treeResponse
  return details
}

export async function userTransports(h: AdtHTTP, user: string, targets = true) {
  const response = await h.request("/sap/bc/adt/cts/transportrequests", {
    qs: { user, targets }
  })

  const raw = fullParse(response.body)
  const workbench = xmlArray(raw, "tm:root", "tm:workbench", "tm:target").map(
    parseTargets
  )

  const customizing = xmlArray(
    raw,
    "tm:root",
    "tm:customizing",
    "tm:target"
  ).map(parseTargets)

  const retval: TransportsOfUser = { workbench, customizing }
  return retval
}

export async function transportsByConfig(
  h: AdtHTTP,
  configUri: string,
  targets = true
) {
  const response = await h.request("/sap/bc/adt/cts/transportrequests", {
    qs: { configUri, targets }
  })

  const raw = fullParse(response.body)
  const workbench = xmlArray(raw, "tm:root", "tm:workbench", "tm:target").map(
    parseTargets
  )

  const customizing = xmlArray(
    raw,
    "tm:root",
    "tm:customizing",
    "tm:target"
  ).map(parseTargets)

  const retval: TransportsOfUser = { workbench, customizing }
  return retval
}

const serializeTransportConfig = (cfg: TransportConfiguration) => {
  const w = (k: string, v: string) =>
    `<configuration:property key="${k}">${v}</configuration:property>`
  const p = <T extends Record<string, any>>(v: T, k: string) => w(k, v[k])
  const td = (d: number) => `${toSapDate(new Date(d))}`
  const datelimit =
    cfg.DateFilter === TransportDateFilter.DateRange
      ? `${w("FromDate", td(cfg.FromDate))}${w("ToDate", td(cfg.ToDate))}`
      : ""
  return "".concat(
    `<configuration:configuration xmlns:configuration="http://www.sap.com/adt/configuration"> <configuration:properties>`,
    p(cfg, "WorkbenchRequests"),
    p(cfg, "CustomizingRequests"),
    p(cfg, "TransportOfCopies"),
    p(cfg, "DateFilter"),
    p(cfg, "Modifiable"),
    p(cfg, "Released"),
    p(cfg, "User"),
    datelimit,
    `</configuration:properties> </configuration:configuration>`
  )
}

export async function createTransportsConfig(h: AdtHTTP) {
  const headers = { Accept: "application/vnd.sap.adt.configuration.v1+xml" }
  const uri =
    "/sap/bc/adt/cts/transportrequests/searchconfiguration/configurations"
  const response = await h.request(uri, { method: "POST", headers })

  return parseTransportConfig(response.body)
}

export async function setTransportsConfig(
  h: AdtHTTP,
  uri: string,
  etag: string,
  config: TransportConfiguration
) {
  const body = serializeTransportConfig(config)
  const headers = {
    Accept: "application/vnd.sap.adt.configuration.v1+xml",
    "Content-Type": "application/vnd.sap.adt.configuration.v1+xml",
    "If-Match": etag
  }

  const response = await h.request(uri, { method: "PUT", headers, body })

  return parseTransportConfig(response.body)
}

function validateTransport(transportNumber: string) {
  if (transportNumber.length !== 10 || !transportNumber.match(/^[a-z]\w\wk/i))
    adtException("Invalid transport number:" + transportNumber)
}

export async function transportDelete(h: AdtHTTP, transportNumber: string) {
  validateTransport(transportNumber)

  await h.request("/sap/bc/adt/cts/transportrequests/" + transportNumber, {
    method: "DELETE",
    headers: { Accept: "application/*" }
  })
}
export interface TransportReleaseMessage {
  "chkrun:uri": string
  "chkrun:type": SAPRC
  "chkrun:shortText": string
}
export interface TransportReleaseReport {
  "chkrun:reporter": string
  "chkrun:triggeringUri": string
  "chkrun:status": "released" | "abortrelapifail" // perhaps other values?
  "chkrun:statusText": string
  messages: TransportReleaseMessage[]
}

export async function transportRelease(
  h: AdtHTTP,
  transportNumber: string,
  ignoreLocks = false,
  IgnoreATC = false
) {
  validateTransport(transportNumber)
  const action = IgnoreATC
    ? "relObjigchkatc"
    : ignoreLocks
      ? "relwithignlock"
      : "newreleasejobs"
  const response = await h.request(
    `/sap/bc/adt/cts/transportrequests/${transportNumber}/${action}`,
    {
      method: "POST",
      headers: { Accept: "application/*" }
    }
  )
  const raw = fullParse(response.body)
  const reports = xmlArray(
    raw,
    "tm:root",
    "tm:releasereports",
    "chkrun:checkReport"
  ).map((r: any) => {
    return {
      ...xmlNodeAttr(r),
      messages: xmlArray(
        r,
        "chkrun:checkMessageList",
        "chkrun:checkMessage"
      ).map(xmlNodeAttr)
    }
  })
  return reports as TransportReleaseReport[]
}
export interface TransportOwnerResponse {
  "tm:targetuser": string
  "tm:number": string
}

export async function transportSetOwner(
  h: AdtHTTP,
  transportNumber: string,
  targetuser: string
) {
  validateTransport(transportNumber)
  const body = `<?xml version="1.0" encoding="ASCII"?><tm:root xmlns:tm="http://www.sap.com/cts/adt/tm" tm:number="${transportNumber}" tm:targetuser="${targetuser}" tm:useraction="changeowner"/>`
  const response = await h.request(
    "/sap/bc/adt/cts/transportrequests/" + transportNumber,
    {
      method: "PUT",
      headers: { Accept: "application/*" },
      qs: { targetuser },
      body
    }
  )
  const raw = fullParse(response.body)
  return xmlNodeAttr(xmlNode(raw, "tm:root")) as TransportOwnerResponse
}

export interface TransportAddUserResponse {
  "tm:number": string
  "tm:targetuser": string
  "tm:uri": string
  "tm:useraction": string
}
export async function transportAddUser(
  h: AdtHTTP,
  transportNumber: string,
  user: string
) {
  validateTransport(transportNumber)

  const body = `<?xml version="1.0" encoding="ASCII"?>
  <tm:root xmlns:tm="http://www.sap.com/cts/adt/tm" tm:number="${transportNumber}"
  tm:targetuser="${user}" tm:useraction="newtask"/>`

  const response = await h.request(
    "/sap/bc/adt/cts/transportrequests/" + transportNumber + "/tasks",
    {
      method: "POST",
      body,
      headers: { Accept: "application/*", "Content-Type": "text/plain" }
    }
  )
  const raw = fullParse(response.body)
  return xmlNodeAttr(xmlNode(raw, "tm:root")) as TransportAddUserResponse
}

export interface SystemUser {
  id: string
  title: string
}

export async function systemUsers(h: AdtHTTP) {
  const response = await h.request("/sap/bc/adt/system/users", {
    headers: { Accept: "application/atom+xml;type=feed" }
  })
  const raw = parse(response.body)
  return xmlArray(raw, "atom:feed", "atom:entry").map(
    (r: any): SystemUser => ({ id: r["atom:id"], title: r["atom:title"] })
  )
}

// tslint:disable: variable-name
export async function transportReference(
  h: AdtHTTP,
  pgmid: string,
  obj_wbtype: string,
  obj_name: string,
  tr_number = ""
) {
  const response = await h.request(
    "/sap/bc/adt/cts/transportrequests/reference",
    {
      headers: { Accept: "application/*" },
      qs: { obj_name, obj_wbtype, pgmid, tr_number }
    }
  )
  const raw = fullParse(response.body)
  const link = xmlNodeAttr(xmlNode(raw, "tm:root", "atom:link"))
  return link.href as string
}
const parseTransportConfigItemList = (body: string) => {
  const raw = fullParse(body, { parseAttributeValue: false })
  return xmlArray(
    raw,
    "configurations:configurations",
    "configuration:configuration"
  ).map((conf: any) => {
    const {
      "atom:link": { "@_href": link, "@_etag": etag },
      ...rest
    } = conf
    const { createdAt, changedAt, ...attrs } = xmlNodeAttr(rest)
    const item: TransportConfigurationEntry = {
      ...attrs,
      link,
      etag,
      createdAt: Date.parse(createdAt),
      changedAt: Date.parse(changedAt)
    }
    return item
  })
}

export async function transportConfigurations(h: AdtHTTP) {
  const headers = { Accept: "application/vnd.sap.adt.configurations.v1+xml" }
  const url =
    "/sap/bc/adt/cts/transportrequests/searchconfiguration/configurations"
  const response = await h.request(url, { headers })
  return parseTransportConfigItemList(response.body)
}

const parseTransportConfig = (r: string) => {
  const raw = fullParse(r, { parseAttributeValue: false })

  const props = xmlArray(
    raw,
    "configuration:configuration",
    "configuration:properties",
    "configuration:property"
  ).map((p: any) => {
    return { key: p["@_key"], value: p["#text"] }
  })
  const cfg: any = {}
  for (const { key, value } of props) cfg[key] = value
  const WorkbenchRequests = cfg.WorkbenchRequests
  const TransportOfCopies = cfg.TransportOfCopies
  const Released = cfg.Released
  const User = cfg.User
  const CustomizingRequests = cfg.CustomizingRequests
  const FromDate = cfg.FromDate && parseSapDate(`${cfg.FromDate}`)
  const ToDate = cfg.ToDate && parseSapDate(`${cfg.ToDate}`)
  const DateFilter = cfg.DateFilter
  const Modifiable = cfg.Modifiable

  return {
    WorkbenchRequests,
    TransportOfCopies,
    Released,
    User,
    CustomizingRequests,
    FromDate,
    ToDate,
    DateFilter,
    Modifiable
  } as TransportConfiguration
}

export async function getTransportConfiguration(h: AdtHTTP, url: string) {
  const headers = { Accept: "application/vnd.sap.adt.configuration.v1+xml" }
  const response = await h.request(url, { headers })
  return parseTransportConfig(response.body)
}
