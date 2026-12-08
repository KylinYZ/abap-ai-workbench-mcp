import { adtException } from "../AdtException";
import { AdtHTTP } from "../AdtHTTP";
import { fullParse, toInt, xmlArray, xmlNode, xmlNodeAttr } from "../utilities";
import { Link } from "./objectstructure";
export enum TypeKinds {
    ANY = '~',
    CHAR = 'C',
    CLASS = '*',
    CLIKE = '&',
    CSEQUENCE = '?',
    DATA = '#',
    DATE = 'D',
    DECFLOAT = '/',
    DECFLOAT16 = 'a',
    DECFLOAT34 = 'e',
    DREF = 'l',
    FLOAT = 'F',
    HEX = 'X',
    INT = 'I',
    INT1 = 'b',
    INT8 = '8',
    INT2 = 's',
    INTF = '+',
    IREF = 'm',
    NUM = 'N',
    NUMERIC = '%',
    OREF = 'r',
    PACKED = 'P',
    SIMPLE = '$',
    STRING = 'g',
    STRUCT1 = 'u',
    STRUCT2 = 'v',
    TABLE = 'h',
    TIME = 'T',
    W = 'w',
    XSEQUENCE = '!',
    XSTRING = 'y',
    BREF = 'j'
}

export interface QueryResultColumn {
    name: string;
    type: TypeKinds;
    description: string;
    keyAttribute: boolean;
    colType: string;
    isKeyFigure: boolean;
    length: number;
}

export interface QueryResult {
    columns: QueryResultColumn[]
    values: any[]
}
export interface ServiceBinding {
    releaseSupported: boolean;
    published: boolean;
    repair: boolean;
    bindingCreated: boolean;
    responsible: string;
    masterLanguage: string;
    masterSystem: string;
    name: string;
    type: string;
    changedAt: string;
    version: string;
    createdAt: string;
    changedBy: string;
    createdBy: string;
    description: string;
    language: string;
    packageRef: ServiceBindingPackageRef;
    links: Link[];
    services: ServiceBindingService[];
    binding: ServiceBindingBinding;
}

export interface ServiceBindingBinding {
    type: string;
    version: string;
    category: number;
    implementation: {
        name: string;
    }
}

export interface ServiceBindingPackageRef {
    uri: string;
    type: string;
    name: string;
    description?: string;
}

export interface ServiceBindingService {
    name: string;
    version: number;
    releaseState: string;
    serviceDefinition: ServiceBindingPackageRef;
}

export interface BindingServiceResult {
    link: Link;
    services: BindingService[];
}

export interface BindingService {
    repositoryId: string;
    serviceId: string;
    serviceVersion: string;
    serviceUrl: string;
    annotationUrl: string;
    published: string;
    created: string;
    serviceInformation: BindingServiceInformation;
}

export interface BindingServiceInformation {
    name: string;
    version: string;
    url: string;
    collection: BindingServiceCollection[];
}

export interface BindingServiceCollection {
    name: string;
    navigation: BindingServiceNavigation[];
}

export interface BindingServiceNavigation {
    name: string;
    target: string;
}


export const parseServiceBinding = (xml: string) => {
    const s = fullParse(xml, { removeNSPrefix: true, parseAttributeValue: false })
    const attrs = xmlNodeAttr(s.serviceBinding)
    for (const key of ["releaseSupported", "published", "repair", "bindingCreated"])
        attrs[key] = !`${attrs[key]}`.match(/false/i)
    const packageRef = xmlNodeAttr(s.serviceBinding.packageRef)
    // fast-xml-parser returns a single object for one link and an array for
    // multiple links; normalize both forms for newly created bindings.
    const links = xmlArray(s, "serviceBinding", "link").map(xmlNodeAttr)
    const parseService = (name: string) => (service: any) => {
        const { "@_version": version, "@_releaseState": releaseState } = service
        const serviceDefinition = xmlNodeAttr(service.serviceDefinition)
        return { name, version, releaseState, serviceDefinition }
    }
    const { "@_name": serviceName } = xmlNode(s, "serviceBinding", "services")
    const services = xmlArray(s, "serviceBinding", "services", "content").map(parseService(serviceName))
    const parseBinding = (b: any) => ({ ...xmlNodeAttr(b), implementation: { ...xmlNodeAttr(b.implementation) } })
    const binding = parseBinding(s.serviceBinding.binding)

    return { ...attrs, packageRef, links, services, binding } as ServiceBinding
}

export const extractBindingLinks = (binding: ServiceBinding) => {
    const url = binding.links.find(l => l.rel === "http://www.sap.com/categories/odatav2")?.href
    if (!url) return []
    return binding.services.map(service => {
        const { name: servicename, version: serviceversion, serviceDefinition: { name: srvdname } } = service
        const query = { servicename, serviceversion, srvdname }
        return { service, query, url }
    })
}

const decodeSapDate = (raw: string) =>
    new Date(`${raw.substr(0, 4)}-${raw.substr(4, 2)}-${raw.substr(6, 2)}`)

const parseValue = (type: TypeKinds | undefined, raw: string) => {
    switch (type) {
        case TypeKinds.DATE:
            return decodeSapDate(raw)
        case TypeKinds.DECFLOAT:
        case TypeKinds.DECFLOAT16:
        case TypeKinds.DECFLOAT34:
        case TypeKinds.FLOAT:
        case TypeKinds.NUM:
        case TypeKinds.NUMERIC:
        case TypeKinds.PACKED:
            return parseFloat(raw)
        case TypeKinds.INT:
        case TypeKinds.INT1:
        case TypeKinds.INT8:
        case TypeKinds.INT2:
            return parseInt(raw, 10)
        case TypeKinds.TIME:
            return raw // converting to date doesn't sound like a great idea
        default:
            return raw
    }
}

export const decodeQueryResult = (original: QueryResult): QueryResult => {
    const { columns } = original
    const types = new Map<string, TypeKinds>()
    for (const c of columns) types.set(c.name, c.type)
    const values = original.values.map(l => {
        const decoded = (k: string) => parseValue(types.get(k), l[k])
        return Object.keys(l).reduce((o: any, k) => { o[k] = decoded(k); return o }, {})
    })
    return { columns, values }
}

const parseColumn = (raw: any) => {
    const { "@_name": name = "",
        "@_type": type = "",
        "@_description": description,
        "@_keyAttribute": keyAttribute = false,
        "@_colType": colType,
        "@_isKeyFigure": isKeyFigure = false,
        "@_length": length = 0,
    } = raw.metadata
    const values = xmlArray(raw, "dataSet", "data")
    const meta: QueryResultColumn = { name, type, description, keyAttribute, colType, isKeyFigure, length }
    return { values, meta }
}

const decodeXmlText = (value: string): string => value.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g, (entity, code: string) => {
    if (code === 'amp') return '&'
    if (code === 'lt') return '<'
    if (code === 'gt') return '>'
    if (code === 'quot') return '"'
    if (code === 'apos') return "'"
    const number = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff) ? String.fromCodePoint(number) : entity
})

type QueryField = ReturnType<typeof parseColumn>

function scanQueryFields(body: string): QueryField[] | undefined {
    if (body.includes('\r')) body = body.replace(/\r\n?/g, '\n')
    let position = body.charCodeAt(0) === 0xfeff ? 1 : 0
    const declaration = /\s*<\?xml\s+[^?]*\?>/y
    const tag = /\s*<(\/?)([\w.-]+:)?([\w.-]+)((?:\s+[\w.:-]+\s*=\s*"[^"<]*")*)\s*(\/?)>/y
    const attributes = /\s+([\w.-]+:)?([\w.-]+)\s*=\s*"([^"]*)"/g
    function takeTag(name: string, closing = false) {
        tag.lastIndex = position
        const match = tag.exec(body)
        if (match?.[3] !== name || Boolean(match[1]) !== closing || (closing && (match[4] || match[5]))) return undefined
        position = tag.lastIndex
        return match
    }
    declaration.lastIndex = position
    if (declaration.test(body)) position = declaration.lastIndex
    const root = takeTag('tableData')
    if (!root) return undefined
    const fields: QueryField[] = []
    while (!root[5]) {
        const end = takeTag('tableData', true)
        if (end) {
            if (end[2] !== root[2]) return undefined
            break
        }
        const column = takeTag('columns')
        if (!column || column[5] || column[4]) return undefined
        const metadata = takeTag('metadata')
        if (!metadata?.[4]) return undefined
        if (!metadata[5]) {
            const close = takeTag('metadata', true)
            if (!close || close[2] !== metadata[2]) return undefined
        }
        const raw: Record<string, unknown> = {}
        for (const [, prefix, name, text] of metadata[4].matchAll(attributes)) {
            if (prefix === 'xmlns:' || (!prefix && name === 'xmlns')) continue
            if (Object.hasOwn(raw, `@_${name}`)) return undefined
            const value = decodeXmlText(text)
            const trimmed = value.trim()
            if (trimmed === 'true' || trimmed === 'false') raw[`@_${name}`] = trimmed === 'true'
            else if (/^[0-9]{1,15}$/.test(trimmed)) raw[`@_${name}`] = Number(trimmed)
            else if (trimmed !== '' && Number.isFinite(Number(trimmed))) return undefined
            else raw[`@_${name}`] = value
        }
        const dataset = takeTag('dataSet')
        if (!dataset || dataset[4]) return undefined
        const values: string[] = []
        let lonePairedEmpty = false
        while (!dataset[5]) {
            const end = takeTag('dataSet', true)
            if (end) {
                if (end[2] !== dataset[2]) return undefined
                break
            }
            const cell = takeTag('data')
            if (!cell || cell[4]) return undefined
            if (cell[5]) {
                values.push('')
                continue
            }
            const textEnd = body.indexOf('<', position)
            if (textEnd === -1) return undefined
            const text = body.slice(position, textEnd)
            position = textEnd
            const close = takeTag('data', true)
            if (!close || close[2] !== cell[2]) return undefined
            lonePairedEmpty = !text
            values.push(decodeXmlText(text))
        }
        const close = takeTag('columns', true)
        if (!close || close[2] !== column[2]) return undefined
        fields.push({ meta: parseColumn({ metadata: raw }).meta, values: values.length === 1 && lonePairedEmpty ? [] : values })
    }
    return body.slice(position).trim() === '' ? fields : undefined
}

export function parseQueryResponse(body: string): QueryResult {
    const fields = scanQueryFields(body) ?? parseQueryFields(body)
    const columns = fields.map(field => field.meta)
    const longest = fields.reduce((size, field) => Math.max(size, field.values.length), 0)
    const values = Array.from({ length: longest }, (_, index) => Object.fromEntries(
        fields.map(field => [field.meta.name, field.values[index]])
    ))
    return { columns, values }
}

function parseQueryFields(body: string): QueryField[] {
    const numericEntities = /&#(?:\d+|[xX][\da-fA-F]+);/.test(body)
    if (numericEntities && body.includes('&#X')) {
        body = body.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|&#X(?=[\da-fA-F]+;)/g,
            token => token === '&#X' ? '&#x' : token)
    }
    const raw = fullParse(body, { removeNSPrefix: true, parseTagValue: false, htmlEntities: numericEntities })
    return xmlArray(raw, 'tableData', 'columns').map(parseColumn)
}

/**
 * 行数上限裁剪:ADT datapreview 服务端对 rowNumber 存在 +1 口径(真机实证:
 * rowNumber=5 时返回 6 行),客户端在 parse 之后统一裁剪,保证"最多返回
 * rowNumber 行"的承诺语义;服务端多出的附加行按顺序丢弃。rowNumber 非法
 * (非有限数字或负数)时不裁剪,保持服务端原样返回。
 */
export function limitQueryRows<T extends { values: any[] }>(result: T, rowNumber: number): T {
    const limit = Number(rowNumber)
    if (Number.isFinite(limit) && limit >= 0 && result.values.length > limit) {
        return { ...result, values: result.values.slice(0, limit) }
    }
    return result
}

export const parseBindingDetails = (xml: string) => {
    const s = fullParse(xml, { removeNSPrefix: true, parseAttributeValue: false })
    const link = xmlNodeAttr(s?.serviceList?.link)
    const parseCollection = (c: any) => {
        const name = c["@_name"]
        const navigation = xmlArray(c, "navigation").map(xmlNodeAttr)
        return { name, navigation }
    }
    const parseService = (s: any) => {
        const base = xmlNodeAttr(s)
        const serviceInformation = xmlNodeAttr(s.serviceInformation)
        serviceInformation.collection = xmlArray(s, "serviceInformation", "collection").map(parseCollection)
        return ({ ...base, serviceInformation })
    }
    const services = xmlArray(s, "serviceList", "services").map(parseService)
    return { link, services } as BindingServiceResult
}

export const servicePreviewUrl = (service: BindingService, collectionName: string) => {
    const { serviceId, serviceInformation: { collection, url, name, version } } = service
    const annotation = `${name.substr(0, 28)}_VAN`
    const baseUrl = url.replace(/(https?:\/\/[^\/]+).*/, "$1")
    const cn = collection.find(c => c.name === collectionName)
    if (!cn) return
    const encrypt = (s: string) => s.split("").map(c => String.fromCharCode(c.charCodeAt(0) + 20)).join("")
    const names = cn.navigation.map(n => n.name).join("@@")
    const targets = cn.navigation.map(n => n.target).join("@@")
    const rawparm = [serviceId, cn.name, names, targets, annotation, version].join("##")
    return `${baseUrl}/sap/bc/adt/businessservices/odatav2/feap?feapParams=${encodeURIComponent(encrypt(rawparm))}`
}


export async function tableContents(
    h: AdtHTTP,
    ddicEntityName: string,
    rowNumber: number = 100,
    decode = true,
    sqlQuery = ""
) {
    const qs = { rowNumber, ddicEntityName }
    const headers = { Accept: "application/*" , "Content-Type": "text/plain" }
    const response = await h.request(
        `/sap/bc/adt/datapreview/ddic`,
        { qs, headers, method: "POST", body: sqlQuery }
    )
    const queryResult = parseQueryResponse(response.body)
    const limited = limitQueryRows(queryResult, rowNumber)
    if (decode) return decodeQueryResult(limited)
    return limited
}

export async function runQuery(
    h: AdtHTTP,
    sqlQuery: string,
    rowNumber: number = 100,
    decode = true
) {
    const qs = { rowNumber }
    const headers = { Accept: "application/*" , "Content-Type": "text/plain" }

    const response = await h.request(
        `/sap/bc/adt/datapreview/freestyle`,
        { qs, headers, method: "POST", body: sqlQuery }
    )
    const queryResult = parseQueryResponse(response.body)
    const limited = limitQueryRows(queryResult, rowNumber)
    if (decode) return decodeQueryResult(limited)
    return limited
}

export async function bindingDetails(
    h: AdtHTTP,
    binding: ServiceBinding,
    index = 0
) {
    const queries = extractBindingLinks(binding)
    const { query: qs, url } = queries[index]
    if (!qs || !url) throw adtException("Binding not found")
    const response = await h.request(
        url,
        { qs, headers: { Accept: "application/*" }, method: "GET" }
    )
    return parseBindingDetails(response.body)
}
