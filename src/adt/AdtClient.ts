import { adtException } from "./AdtException"
import { sourceCache } from '../lib/sourceCache.js'
import {
  AdtHTTP,
  ClientOptions,
  session_types,
  BearerFetcher,
  HttpClient
} from "./AdtHTTP"

import {
  AbapClassStructure,
  abapDocumentation,
  AbapObjectStructure,
  activate,
  ActivationResult,
  adtCompatibilityGraph,
  AdtCompatibilityGraph,
  adtCoreDiscovery,
  AdtCoreDiscoveryResult,
  adtDiscovery,
  AdtDiscoveryResult,
  AdtLock,
  // AMDP 原生调试协议层（矩阵行 debug.amdp-adt 受控工作流的客户端委托基础）
  amdpDebuggerAwaitStop,
  amdpDebuggerReadVariable,
  amdpDebuggerStart,
  amdpDebuggerStep,
  amdpDebuggerSyncBreakpoints,
  amdpDebuggerTerminate,
  AmdpAwaitStopResult,
  AmdpBreakpointInput,
  AmdpDebugSession,
  AmdpScalar,
  annotationDefinitions,
  bindingDetails,
  BindingServiceResult,
  changePackageExecute,
  changePackagePreview,
  ChangePackageRefactoring,
  ChangePackageRefactoringProposal,
  checkRepo,
  ClassComponent,
  classComponents,
  classIncludes,
  codeCompletion,
  codeCompletionElement,
  codeCompletionFull,
  CompletionElementInfo,
  CompletionProposal,
  CreatableTypeIds,
  createObject,
  createControlledPackage,
  ControlledPackageInput,
  getControlledPackageConstraints,
  readControlledPackage,
  validateControlledPackage,
  createControlledSourceObjectShell,
  ControlledSourceObjectInput,
  validateControlledSourceObject,
  activateControlledTable,
  activateControlledTableSettings,
  ControlledTableShellInput,
  ControlledTableSettingsDocument,
  ControlledTableTechnicalSettings,
  createControlledTableShell,
  readControlledTable,
  readControlledTableSettings,
  readControlledTableSource,
  runControlledTableCheck,
  validateControlledTableShell,
  writeControlledTableSettings,
  writeControlledTableSource,
  createControlledServiceBinding,
  validateControlledServiceBinding,
  ControlledServiceBindingInput,
  createControlledStructureShell,
  validateControlledStructureShell,
  activateControlledStructure,
  ControlledStructureShellInput,
  ControlledStructureCreationResult,
  activateControlledTypeGroup,
  ControlledTypeGroupShellInput,
  ControlledTypeGroupCreationResult,
  validateControlledTypeGroupShell,
  createControlledTypeGroupShell,
  validateControlledTableTypeShell,
  createControlledTableTypeShell,
  readControlledTableType,
  writeControlledTableType,
  readControlledAbapTypeCapabilities,
  activateControlledTableType,
  ControlledTableTypeShellInput,
  ControlledTableTypeProperties,
  ControlledTableTypeDocument,
  ControlledTableTypeCreationResult,
  ControlledAbapTypeCapability,
  ControlledLockObjectShellInput,
  ControlledLockObjectCreationResult,
  validateControlledLockObjectShell,
  createControlledLockObjectShell,
  validateControlledLogicalExternalSchema,
  readControlledLogicalExternalSchemaSchema,
  createControlledLogicalExternalSchemaShell,
  readControlledLogicalExternalSchemaContent,
  writeControlledLogicalExternalSchemaContent,
  ControlledLogicalExternalSchemaShellInput,
  ControlledLogicalExternalSchemaContent,
  ControlledLogicalExternalSchemaCreationResult,
  validateControlledNumberRangeObject,
  readControlledNumberRangeObjectSchema,
  createControlledNumberRangeObjectShell,
  readControlledNumberRangeObjectContent,
  writeControlledNumberRangeObjectContent,
  ControlledNumberRangeObjectShellInput,
  ControlledNumberRangeObjectContent,
  ControlledNumberRangeObjectCreationResult,
  validateControlledSapObjectType,
  readControlledSapObjectTypeCreationContract,
  createControlledSapObjectType,
  readControlledSapObjectTypeContent,
  ControlledSapObjectTypeShellInput,
  ControlledSapObjectTypeCreationContent,
  ControlledSapObjectTypeCreationResult,
  validateControlledSapObjectNodeType,
  readControlledSapObjectNodeTypeCreationContract,
  createControlledSapObjectNodeType,
  readControlledSapObjectNodeTypeContent,
  ControlledSapObjectNodeTypeShellInput,
  ControlledSapObjectNodeTypeCreationContent,
  ControlledSapObjectNodeTypeCreationResult,
  validateControlledChangeDocumentObject,
  readControlledChangeDocumentObjectContract,
  createControlledChangeDocumentObjectShell,
  readControlledChangeDocumentObjectContent,
  writeControlledChangeDocumentObjectContent,
  ControlledChangeDocumentObjectShellInput,
  ControlledChangeDocumentObjectContent,
  ControlledChangeDocumentObjectCreationResult,
  createRepo,
  createTestInclude,
  createTransport,
  createTransportsConfig,
  ddicElement,
  DdicElement,
  DdicObjectReference,
  ddicRepositoryAccess,
  DebugAttach,
  DebugBreakpoint,
  DebugBreakpointError,
  DebugChildVariablesInfo,
  Debuggee,
  DebuggerListenOptions,
  debuggerAttach,
  debuggerChildVariables,
  debuggerDeleteBreakpoints,
  debuggerDeleteListener,
  debuggerGoToStack,
  debuggerGoToStackOld,
  debuggerListen,
  debuggerListeners,
  debuggerSaveSettings,
  DebuggerScope,
  debuggerSetBreakpoints,
  debuggerSetVariableValue,
  debuggerStack,
  debuggerStep,
  debuggerVariables,
  DebuggingMode,
  DebugListenerError,
  DebugSettings,
  DebugStackInfo,
  DebugStep,
  DebugStepType,
  DebugVariable,
  DefinitionLocation,
  deleteObject,
  Delta,
  dumps,
  DumpsFeed,
  externalRepoInfo,
  Feed,
  feeds,
  findDefinition,
  findObjectPath,
  fixEdits,
  FixProposal,
  fixProposals,
  FragmentLocation,
  fragmentMappings,
  getObjectSource,
  getTransportConfiguration,
  GitExternalInfo,
  GitObject,
  GitRemoteInfo,
  GitRepo,
  gitRepos,
  GitStaging,
  HierarchyNode,
  InactiveObject,
  InactiveObjectRecord,
  inactiveObjects,
  isClassStructure,
  isCreatableTypeId,
  isPackageType,
  loadTypes,
  lock,
  MainInclude,
  mainPrograms,
  NewObjectOptions,
  nodeContents,
  NodeParents,
  NodeStructure,
  objectRegistrationInfo,
  ObjectSourceOptions,
  objectStructure,
  objectStructureElements,
  ObjectType,
  ObjectTypeDescriptor,
  objectTypes,
  packageSearchHelp,
  PackageValueHelpResult,
  tracesHitList,
  tracesList,
  PackageValueHelpType,
  PathStep,
  prettyPrinter,
  prettyPrinterSetting,
  PrettyPrinterSettings,
  PrettyPrinterStyle,
  publishServiceBinding,
  pullRepo,
  pushRepo,
  QueryResult,
  RegistrationInfo,
  remoteRepoInfo,
  Revision,
  renameEvaluate,
  renamePreview,
  renameExecute,
  RenameRefactoring,
  RenameRefactoringProposal,
  revisions,
  runQuery,
  runUnitTest,
  searchObject,
  SearchResult,
  ServiceBinding,
  getDomainProperties,
  setDomainProperties,
  DomainProperties,
  DomainMetaData,
  setDataElementProperties,
  getDataElementProperties,
  DataElementProperties,
  DataElementMetaData,
  setObjectSource,
  setPrettyPrinterSetting,
  setTransportsConfig,
  simpleDebuggerStack,
  stageRepo,
  switchRepoBranch,
  syntaxCheck,
  syntaxCheckCDS,
  SyntaxCheckResult,
  syntaxCheckTypes,
  SystemUser,
  systemUsers,
  tableContents,
  transportAddUser,
  TransportAddUserResponse,
  TransportConfiguration,
  TransportConfigurationEntry,
  transportConfigurations,
  transportDelete,
  transportDetails,
  transportInfo,
  TransportInfo,
  TransportOwnerResponse,
  transportReference,
  transportRelease,
  TransportReleaseReport,
  transportsByConfig,
  transportSetOwner,
  TransportsOfUser,
  typeHierarchy,
  UnitTestClass,
  unlinkRepo,
  unLock,
  unpublishServiceBinding,
  UsageReference,
  usageReferences,
  UsageReferenceSnippet,
  usageReferenceSnippets,
  userTransports,
  validateNewObject,
  ValidateOptions,
  ValidationResult,
  atcCustomizing,
  atcCheckVariant,
  createAtcRun,
  atcWorklists,
  AtcWorkList,
  atcUsers,
  atcExemptProposal,
  isProposalMessage,
  atcContactUri,
  atcChangeContact,
  AtcProposal,
  atcRequestExemption,
  atcDocumentation,
  unitTestEvaluation,
  unitTestOccurrenceMarkers,
  tracesDbAccess,
  tracesStatements,
  TraceStatementOptions,
  tracesSetParameters,
  TraceParameters,
  TracesCreationConfig,
  tracesCreateConfiguration,
  tracesDeleteConfiguration,
  tracesListRequests,
  tracesDelete,
  UnitTestRunFlags,
  DefaultUnitTestRunFlags,
  ObjectVersion,
  extractMethodEvaluate,
  Range,
  ExtractMethodProposal,
  extractMethodPreview,
  extractMethodExecute,
  GenericRefactoring,
  objectEnhancements,
  ObjectEnhancementsResult,
  getTextElements,
  setTextElements,
  TextElement,
  TextElementsResult,
  TextElementsReadOptions,
  textElementsUrl,
  TextElementCategory,
  rapGenValidateInitial,
  rapGenGetSchema,
  rapGenGetContent,
  rapGenGetUiConfig,
  rapGenValidateContent,
  rapGenPreview,
  rapGenGenerate,
  rapGenIsAvailable,
  rapGenPublishService,
  RapGeneratorId,
  RapGeneratorContent,
  RapGeneratorValidationResult,
  RapGeneratorPreviewObject
} from "./api"
import { followUrl, isString } from "./utilities"
import https from "https"
import { keepAliveAgentOptions } from "./AxiosHttpClient"

export function createSSLConfig(
  allowUnauthorized: boolean,
  ca?: string
): ClientOptions {
  const httpsAgent = new https.Agent({
    ...keepAliveAgentOptions,
    ca,
    rejectUnauthorized: !allowUnauthorized // disable CA checks?
  })

  return { httpsAgent }
}
interface HttpOptions {
  baseUrlOrClient: string | HttpClient
  username: string
  password: string | BearerFetcher
  client: string
  language: string
  options: ClientOptions
}
export class ADTClient {
  private discovery?: AdtDiscoveryResult[]
  private fetcher?: () => Promise<string>

  public get httpClient() {
    return this.h
  }

  public static mainInclude(
    object: AbapObjectStructure,
    withDefault = true
  ): string {
    // packages don't really have any include
    if (isPackageType(object.metaData["adtcore:type"])) return object.objectUrl
    if (isClassStructure(object)) {
      const mainInclude = object.includes.find(
        x => x["class:includeType"] === "main"
      )
      const mainLink =
        mainInclude &&
        (mainInclude.links.find(x => x.type === "text/plain") ||
          mainInclude.links.find(x => !x.type)) // CDS have no type for the plain text link...
      if (mainLink) return followUrl(object.objectUrl, mainLink.href)
    } else {
      const source = object.metaData["abapsource:sourceUri"]
      if (source) return followUrl(object.objectUrl, source)
      const mainLink = object.links.find(x => x.type === "text/plain")
      if (mainLink) return followUrl(object.objectUrl, mainLink.href)
    }
    return withDefault
      ? followUrl(object.objectUrl, "/source/main")
      : object.objectUrl
  }

  /**
   * Returns true when `path` already refers to the main source of an object,
   * so callers can skip appending `/source/main`.
   *
   * Recognised patterns:
   *   - any path ending with `/source/main`  (programs, includes, FMs, …)
   *   - class include paths: `/oo/classes/<name>/includes/<include>`
   */
  public static isMainInclude(path: string): boolean {
    const stripped = path.replace(/\/+$/, "")
    if (stripped.endsWith("/source/main")) return true
    // Class includes: .../oo/classes/<name>/includes/<includeType>
    if (/\/oo\/classes\/[^/]+\/includes\/[^/]+$/.test(stripped)) return true
    return false
  }

  public static classIncludes(clas: AbapClassStructure) {
    const includes = new Map<classIncludes, string>()
    for (const i of clas.includes) {
      const mainLink = i.links.find(x => x.type === "text/plain")
      includes.set(
        i["class:includeType"] as classIncludes,
        followUrl(clas.objectUrl, mainLink!.href)
      )
    }
    return includes
  }
  get id() {
    return this.h.id
  }

  private h: AdtHTTP
  private pClone?: ADTClient
  private options: HttpOptions

  /**
   * Create an ADT client
   *
   * @argument baseUrlOrClient  Base url, i.e. http://vhcalnplci.local:8000
   * @argument username SAP logon user
   * @argument password Password
   * @argument client   Login client (optional)
   * @argument language Language key (optional)
   */
  constructor(
    baseUrlOrClient: string | HttpClient,
    username: string,
    password: string | BearerFetcher,
    client: string = "",
    language: string = "",
    options: ClientOptions = {}
  ) {
    if (
      !(baseUrlOrClient && username && (password || !isString(baseUrlOrClient)))
    )
      throw adtException(
        "Invalid ADTClient configuration: url, login and password are required"
      )
    if (typeof password !== "string") password = this.wrapFetcher(password)
    this.options = {
      baseUrlOrClient: baseUrlOrClient,
      username,
      password,
      client,
      language,
      options
    }
    this.h = this.createHttp()
  }

  private createHttp() {
    const o = this.options
    return new AdtHTTP(
      o.baseUrlOrClient,
      o.username,
      o.password,
      o.client,
      o.language,
      o.options
    )
  }

  private get pIsClone() {
    return this.h.isClone
  }

  private set pIsClone(isClone: boolean) {
    this.h.isClone = isClone
  }

  private wrapFetcher: (f: BearerFetcher) => BearerFetcher = fetcher => {
    let fetchBearer: Promise<string> | undefined
    if (this.fetcher) return this.fetcher
    this.fetcher = () => {
      fetchBearer ??= Promise.resolve().then(fetcher).finally(() => { fetchBearer = undefined })
      return fetchBearer
    }
    return this.fetcher
  }

  public get statelessClone(): ADTClient {
    if (this.pIsClone) return this
    if (!this.pClone) {
      const pw = this.fetcher || this.password
      if (!pw) throw adtException("Not logged in")
      this.pClone = new ADTClient(
        this.baseUrl,
        this.username,
        pw,
        this.client,
        this.language,
        {
          ...this.options.options,
          // Only the primary stateful client owns the 120-second keepalive timer.
          keepAlive: false,
          sessionEventCallback: undefined
        }
      )
      this.pClone.pIsClone = true
    }
    return this.pClone
  }
  public close(): void {
    this.pClone?.close()
    this.h.close()
  }
  public get stateful() {
    return this.h.stateful
  }
  public set stateful(stateful: session_types) {
    if (this.pIsClone)
      throw adtException("Stateful sessions not allowed in stateless clones")
    this.h.stateful = stateful
  }

  public get loggedin() {
    return this.h.loggedin
  }

  public get isStateful() {
    return this.h.isStateful
  }

  public get csrfToken() {
    return this.h.csrfToken
  }
  public get baseUrl() {
    return this.h.baseURL
  }
  public get client() {
    return this.h.client
  }
  public get language() {
    return this.h.language
  }
  public get username() {
    return this.h.username
  }
  private get password() {
    return this.h.password
  }

  /**
   * Logs on an ADT server. parameters provided on creation
   */
  public login() {
    // if loggedoff create a new client
    if (!this.h.username) this.h = this.createHttp()
    return this.h.login()
  }
  public reconnect() {
    return this.h.reconnect()
  }
  /**
   * Logs out current user, clearing cookies
   * The local session is cleared while the configured credentials remain
   * available for an explicit future login.
   *
   * @memberof ADTClient
   */
  public logout() {
    return this.h.logout()
  }
  public dropSession() {
    return this.h.dropSession()
  }

  public get sessionID() {
    const cookies = this.h.ascookies() || ""
    const sc = cookies.split(";").find(c => !!c.match(/SAP_SESSIONID/))
    return sc ? sc.split("=") : ""
  }

  public nodeContents(
    // tslint:disable: variable-name
    parent_type: NodeParents,
    parent_name?: string,
    user_name?: string,
    parent_tech_name?: string,
    rebuild_tree?: boolean,
    parentnodes?: number[]
  ): Promise<NodeStructure> {
    return nodeContents(
      this.h,
      parent_type,
      parent_name,
      user_name,
      parent_tech_name,
      rebuild_tree,
      parentnodes
    )
  }

  public async reentranceTicket(): Promise<string> {
    const response = await this.h.request(
      "/sap/bc/adt/security/reentranceticket"
    )
    return "" + response.body || ""
  }

  public transportInfo(
    objSourceUrl: string,
    devClass?: string,
    operation: string = "I"
  ) {
    return transportInfo(this.h, objSourceUrl, devClass, operation)
  }

  public createTransport(
    objSourceUrl: string,
    REQUEST_TEXT: string,
    DEVCLASS: string,
    transportLayer?: string
  ) {
    return createTransport(
      this.h,
      objSourceUrl,
      REQUEST_TEXT,
      DEVCLASS,
      "I",
      transportLayer
    )
  }

  public objectStructure(
    objectUrl: string,
    version?: ObjectVersion
  ): Promise<AbapObjectStructure> {
    return objectStructure(this.h, objectUrl, version)
  }
  public objectStructureElements(objectUrl: string, version?: ObjectVersion) {
    return objectStructureElements(this.h, objectUrl, version)
  }
  public activate(
    object: InactiveObject | InactiveObject[],
    preauditRequested?: boolean
  ): Promise<ActivationResult>
  public activate(
    objectName: string,
    objectUrl: string,
    mainInclude?: string,
    preauditRequested?: boolean
  ): Promise<ActivationResult>
  public activate(
    objectNameOrObjects: string | InactiveObject | InactiveObject[],
    objectUrlOrPreauditReq: string | boolean = true,
    mainInclude?: string,
    preauditRequested = true
  ) {
    if (isString(objectNameOrObjects))
      return activate(
        this.h,
        objectNameOrObjects,
        objectUrlOrPreauditReq as string, // validated downstream
        mainInclude,
        preauditRequested
      )
    else
      return activate(
        this.h,
        objectNameOrObjects,
        objectUrlOrPreauditReq as boolean // validated downstream
      )
  }

  public inactiveObjects(accept?: string) {
    return inactiveObjects(this.h, accept)
  }

  public mainPrograms(includeUrl: string) {
    return mainPrograms(this.h, includeUrl)
  }

  public lock(objectUrl: string, accessMode: string = "MODIFY") {
    return lock(this.h, objectUrl, accessMode)
  }
  public unLock(objectUrl: string, lockHandle: string) {
    return unLock(this.h, objectUrl, lockHandle)
  }

  public setDomainProperties(
    domainUrl: string,
    properties: DomainProperties,
    metaData: DomainMetaData,
    lockHandle: string,
    transport?: string
  ) {
    return setDomainProperties(
      this.h,
      domainUrl,
      properties,
      metaData,
      lockHandle,
      transport
    )
  }

  public getDomainProperties(domainUrl: string, version?: ObjectVersion) {
    return getDomainProperties(this.h, domainUrl, version)
  }

  public setDataElementProperties(
    dataElementUrl: string,
    properties: DataElementProperties,
    metaData: DataElementMetaData,
    lockHandle: string,
    transport?: string,
    basisRelease?: number
  ) {
    return setDataElementProperties(
      this.h,
      dataElementUrl,
      properties,
      metaData,
      lockHandle,
      transport,
      basisRelease
    )
  }

  public getDataElementProperties(
    dataElementUrl: string,
    version?: ObjectVersion
  ) {
    return getDataElementProperties(this.h, dataElementUrl, version)
  }

  /**
   * Retrieves a resource content (i.e. a program's source code)
   *
   * @param objectSourceUrl Resource URL
   * @param gitUser Username, only used for abapGit objects
   * @param gitPassword password, only used for abapGit objects
   */
  public getObjectSource(
    objectSourceUrl: string,
    options?: ObjectSourceOptions
  ) {
    return getObjectSource(this.h, objectSourceUrl, options)
  }

  public setObjectSource(
    objectSourceUrl: string,
    source: string,
    lockHandle: string,
    transport?: string
  ) {
    return setObjectSource(
      this.h,
      objectSourceUrl,
      source,
      lockHandle,
      transport
    )
  }

  /**
   * Search object by name pattern
   *
   * @param {string} query     case sensitive in older systems, no wildcard added
   * @param {string} [objType] if passed, only the first part is used i.e. PROG rather than PROG/P
   * @param {number} [max=100] max number of results
   * @returns
   * @memberof ADTClient
   */
  public searchObject(query: string, objType?: string, max: number = 100) {
    return searchObject(this.h, query, objType, max)
  }

  public findObjectPath(objectUrl: string) {
    return findObjectPath(this.h, objectUrl)
  }

  public validateNewObject(options: ValidateOptions) {
    return validateNewObject(this.h, options)
  }

  public createObject(
    objtype: CreatableTypeIds,
    name: string,
    parentName: string,
    description: string,
    parentPath: string,
    responsible?: string,
    transport?: string
  ): Promise<void>
  public createObject(options: NewObjectOptions): Promise<void>
  public createObject(
    optionsOrType: NewObjectOptions | CreatableTypeIds,
    name?: string,
    parentName?: string,
    description?: string,
    parentPath?: string,
    responsible: string = "",
    transport: string = ""
  ) {
    const write = () => {
      if (!isCreatableTypeId(optionsOrType)) return createObject(this.h, optionsOrType)
      if (!name || !parentName || !parentPath || !description)
        throw adtException("")
      return createObject(this.h, {
        description,
        name,
        objtype: optionsOrType as CreatableTypeIds,
        parentName,
        parentPath,
        responsible,
        transport
      })
    }
    return this.pIsClone ? this.#invalidateSourceCacheAround(write) : write()
  }

  async #invalidateSourceCacheAround<T>(write: () => Promise<T>): Promise<T> {
    // Explicit shell writes on the clone must still fence late source reads.
    sourceCache.clear()
    try {
      return await write()
    } finally {
      sourceCache.clear()
    }
  }

  public createObjectStateless(options: NewObjectOptions): Promise<void> {
    // Eclipse ADT creates repository shells on a stateless resource session;
    // enqueue sessions are reserved for the explicit lock/write lifecycle.
    return this.statelessClone.createObject(options)
  }

  public validateControlledPackage(input: ControlledPackageInput, mode: 'basic' | 'full') {
    return validateControlledPackage(this.h, input, mode)
  }

  public getControlledPackageConstraints(
    input: Pick<ControlledPackageInput, 'name' | 'parentPackageName' | 'softwareComponent'>
  ) {
    return getControlledPackageConstraints(this.h, input)
  }

  public readControlledPackage(packageName: string) {
    return readControlledPackage(this.h, packageName)
  }

  public createControlledPackage(input: ControlledPackageInput) {
    return createControlledPackage(this.h, input)
  }

  public validateControlledSourceObject(input: ControlledSourceObjectInput) {
    return validateControlledSourceObject(this.h, input)
  }

  public validateControlledServiceBinding(input: ControlledServiceBindingInput) {
    return validateControlledServiceBinding(this.h, input)
  }

  public createControlledServiceBinding(input: ControlledServiceBindingInput) {
    return createControlledServiceBinding(this.h, input)
  }

  public createControlledSourceObjectShell(input: ControlledSourceObjectInput) {
    const write = () => createControlledSourceObjectShell(this.h, input)
    return this.pIsClone ? this.#invalidateSourceCacheAround(write) : write()
  }

  public getStatelessControlledCreationClient(): ADTClient {
    return this.statelessClone
  }

  public validateControlledTableShell(input: Pick<ControlledTableShellInput, 'name' | 'description'>) {
    return validateControlledTableShell(this.h, input)
  }

  public createControlledTableShell(input: ControlledTableShellInput) {
    return createControlledTableShell(this.h, input)
  }

  public readControlledTable(name: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledTable(this.h, name, version)
  }

  public readControlledTableSource(name: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledTableSource(this.h, name, version)
  }

  public writeControlledTableSource(name: string, source: string, lockHandle: string, transportRequest: string) {
    return writeControlledTableSource(this.h, name, source, lockHandle, transportRequest)
  }

  public runControlledTableCheck(name: string, reporter: 'tableStatusCheck' | 'abapCheckRun', source?: string) {
    return runControlledTableCheck(this.h, name, reporter, source)
  }

  public readControlledTableSettings(name: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledTableSettings(this.h, name, version)
  }

  public writeControlledTableSettings(
    current: ControlledTableSettingsDocument,
    settings: ControlledTableTechnicalSettings,
    lockHandle: string,
    transportRequest: string
  ) {
    return writeControlledTableSettings(this.h, current, settings, lockHandle, transportRequest)
  }

  public activateControlledTable(name: string) {
    return activateControlledTable(this.h, name)
  }

  public activateControlledTableSettings(name: string) {
    return activateControlledTableSettings(this.h, name)
  }

  public validateControlledStructureShell(input: Pick<ControlledStructureShellInput, 'name' | 'description'>) {
    return validateControlledStructureShell(this.h, input)
  }

  public createControlledStructureShell(input: ControlledStructureShellInput, contentType: string): Promise<ControlledStructureCreationResult> {
    return createControlledStructureShell(this.h, input, contentType)
  }

  public activateControlledStructure(name: string) {
    return activateControlledStructure(this.h, name)
  }

  public validateControlledTypeGroupShell(input: Pick<ControlledTypeGroupShellInput, 'name' | 'description' | 'packageName'>) {
    return validateControlledTypeGroupShell(this.h, input)
  }

  public createControlledTypeGroupShell(input: ControlledTypeGroupShellInput, contentType: string): Promise<ControlledTypeGroupCreationResult> {
    return createControlledTypeGroupShell(this.h, input, contentType)
  }

  public activateControlledTypeGroup(name: string) {
    return activateControlledTypeGroup(this.h, name)
  }

  public validateControlledTableTypeShell(input: Pick<ControlledTableTypeShellInput, 'name' | 'description'>) {
    return validateControlledTableTypeShell(this.h, input)
  }

  public createControlledTableTypeShell(input: ControlledTableTypeShellInput): Promise<ControlledTableTypeCreationResult> {
    return createControlledTableTypeShell(this.h, input)
  }

  public readControlledTableType(name: string, version?: 'active' | 'inactive' | 'workingArea'): Promise<ControlledTableTypeDocument> {
    return readControlledTableType(this.h, name, version)
  }

  public writeControlledTableType(
    name: string,
    current: ControlledTableTypeDocument,
    properties: ControlledTableTypeProperties,
    lockHandle: string,
    transportRequest: string
  ): Promise<ControlledTableTypeDocument> {
    return writeControlledTableType(this.h, name, current, properties, lockHandle, transportRequest)
  }

  public readControlledAbapTypeCapabilities(): Promise<ControlledAbapTypeCapability[]> {
    return readControlledAbapTypeCapabilities(this.h)
  }

  public activateControlledTableType(name: string) {
    return activateControlledTableType(this.h, name)
  }

  public validateControlledLockObjectShell(input: Pick<ControlledLockObjectShellInput, 'name' | 'description' | 'packageName'>) {
    return validateControlledLockObjectShell(this.h, input)
  }

  public createControlledLockObjectShell(input: ControlledLockObjectShellInput, contentType: string): Promise<ControlledLockObjectCreationResult> {
    return createControlledLockObjectShell(this.h, input, contentType)
  }

  public validateControlledLogicalExternalSchema(input: Pick<ControlledLogicalExternalSchemaShellInput, 'name' | 'description' | 'packageName'>) {
    return validateControlledLogicalExternalSchema(this.h, input)
  }

  public readControlledLogicalExternalSchemaSchema() {
    return readControlledLogicalExternalSchemaSchema(this.h)
  }

  public createControlledLogicalExternalSchemaShell(input: ControlledLogicalExternalSchemaShellInput, contentType: string): Promise<ControlledLogicalExternalSchemaCreationResult> {
    return createControlledLogicalExternalSchemaShell(this.h, input, contentType)
  }

  public readControlledLogicalExternalSchemaContent(contentUrl: string, contentType: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledLogicalExternalSchemaContent(this.h, contentUrl, contentType, version)
  }

  public writeControlledLogicalExternalSchemaContent(contentUrl: string, content: ControlledLogicalExternalSchemaContent, contentType: string, lockHandle: string, transportRequest: string) {
    return writeControlledLogicalExternalSchemaContent(this.h, contentUrl, content, contentType, lockHandle, transportRequest)
  }

  public validateControlledNumberRangeObject(input: Pick<ControlledNumberRangeObjectShellInput, 'name' | 'description' | 'packageName'>) {
    return validateControlledNumberRangeObject(this.h, input)
  }

  public readControlledNumberRangeObjectSchema() {
    return readControlledNumberRangeObjectSchema(this.h)
  }

  public createControlledNumberRangeObjectShell(input: ControlledNumberRangeObjectShellInput, contentType: string): Promise<ControlledNumberRangeObjectCreationResult> {
    return createControlledNumberRangeObjectShell(this.h, input, contentType)
  }

  public readControlledNumberRangeObjectContent(contentUrl: string, contentType: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledNumberRangeObjectContent(this.h, contentUrl, contentType, version)
  }

  public writeControlledNumberRangeObjectContent(contentUrl: string, content: ControlledNumberRangeObjectContent, contentType: string, lockHandle: string, transportRequest: string) {
    return writeControlledNumberRangeObjectContent(this.h, contentUrl, content, contentType, lockHandle, transportRequest)
  }

  public validateControlledSapObjectType(input: ControlledSapObjectTypeShellInput, content: ControlledSapObjectTypeCreationContent) {
    return validateControlledSapObjectType(this.h, input, content)
  }

  public readControlledSapObjectTypeCreationContract() {
    return readControlledSapObjectTypeCreationContract(this.h)
  }

  public createControlledSapObjectType(input: ControlledSapObjectTypeShellInput, content: ControlledSapObjectTypeCreationContent, contentType: string): Promise<ControlledSapObjectTypeCreationResult> {
    return createControlledSapObjectType(this.h, input, content, contentType)
  }

  public readControlledSapObjectTypeContent(contentUrl: string, contentType: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledSapObjectTypeContent(this.h, contentUrl, contentType, version)
  }

  public validateControlledSapObjectNodeType(input: ControlledSapObjectNodeTypeShellInput, content: ControlledSapObjectNodeTypeCreationContent) {
    return validateControlledSapObjectNodeType(this.h, input, content)
  }

  public readControlledSapObjectNodeTypeCreationContract() {
    return readControlledSapObjectNodeTypeCreationContract(this.h)
  }

  public createControlledSapObjectNodeType(input: ControlledSapObjectNodeTypeShellInput, content: ControlledSapObjectNodeTypeCreationContent, contentType: string): Promise<ControlledSapObjectNodeTypeCreationResult> {
    return createControlledSapObjectNodeType(this.h, input, content, contentType)
  }

  public readControlledSapObjectNodeTypeContent(contentUrl: string, contentType: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledSapObjectNodeTypeContent(this.h, contentUrl, contentType, version)
  }

  public validateControlledChangeDocumentObject(input: Pick<ControlledChangeDocumentObjectShellInput, 'name' | 'description' | 'packageName'>) {
    return validateControlledChangeDocumentObject(this.h, input)
  }

  public readControlledChangeDocumentObjectContract() {
    return readControlledChangeDocumentObjectContract(this.h)
  }

  public createControlledChangeDocumentObjectShell(input: ControlledChangeDocumentObjectShellInput, contentType: string): Promise<ControlledChangeDocumentObjectCreationResult> {
    return createControlledChangeDocumentObjectShell(this.h, input, contentType)
  }

  public readControlledChangeDocumentObjectContent(contentUrl: string, contentType: string, version?: 'active' | 'inactive' | 'workingArea') {
    return readControlledChangeDocumentObjectContent(this.h, contentUrl, contentType, version)
  }

  public writeControlledChangeDocumentObjectContent(contentUrl: string, content: ControlledChangeDocumentObjectContent, contentType: string, lockHandle: string, transportRequest: string) {
    return writeControlledChangeDocumentObjectContent(this.h, contentUrl, content, contentType, lockHandle, transportRequest)
  }

  public async featureDetails(title: string) {
    if (!this.discovery) this.discovery = await this.adtDiscovery()
    return this.discovery.find(d => d.title === title)
  }

  public async collectionFeatureDetails(url: string) {
    if (!this.discovery) this.discovery = await this.adtDiscovery()
    return this.discovery.find(f =>
      f.collection.find(c => c.templateLinks.find(l => l.template === url))
    )
  }

  public async findCollectionByUrl(url: string) {
    if (!this.discovery) this.discovery = await this.adtDiscovery()
    for (const discoveryResult of this.discovery) {
      const collection = discoveryResult.collection.find(c => c.href === url)
      if (collection) return { discoveryResult, collection }
    }
  }

  public hasTransportConfig = async () => {
    const collection = await this.findCollectionByUrl(
      "/sap/bc/adt/cts/transportrequests/searchconfiguration/configurations"
    )
    return !!collection
  }

  public createTestInclude(clas: string, lockHandle: string, transport = "") {
    return createTestInclude(this.h, clas, lockHandle, transport)
  }

  public objectRegistrationInfo(objectUrl: string) {
    return objectRegistrationInfo(this.h, objectUrl)
  }

  public deleteObject(
    objectUrl: string,
    lockHandle: string,
    transport?: string
  ) {
    return deleteObject(this.h, objectUrl, lockHandle, transport)
  }

  public loadTypes() {
    return loadTypes(this.h)
  }

  public adtDiscovery() {
    return adtDiscovery(this.h)
  }
  public adtCoreDiscovery() {
    return adtCoreDiscovery(this.h)
  }
  public adtCompatibiliyGraph() {
    return adtCompatibilityGraph(this.h)
  }

  public syntaxCheckTypes() {
    return syntaxCheckTypes(this.h)
  }
  public syntaxCheck(cdsUrl: string): Promise<SyntaxCheckResult[]>
  public syntaxCheck(
    url: string,
    mainUrl: string,
    content: string,
    mainProgram?: string,
    version?: string
  ): Promise<SyntaxCheckResult[]>
  public syntaxCheck(
    url: string,
    mainUrl?: string,
    content?: string,
    mainProgram: string = "",
    version: string = "active"
  ): Promise<SyntaxCheckResult[]> {
    if (url.match(/^\/sap\/bc\/adt\/((ddic\/ddlx?)|(acm\/dcl))\/sources\//))
      return syntaxCheckCDS(this.h, url, mainUrl, content)
    else {
      if (!mainUrl || !content)
        throw adtException("mainUrl and content are required for syntax check")
      return syntaxCheck(this.h, url, mainUrl, content, mainProgram, version)
    }
  }

  public codeCompletion(
    sourceUrl: string,
    source: string,
    line: number,
    column: number
  ) {
    return codeCompletion(this.h, sourceUrl, source, line, column)
  }
  public codeCompletionFull(
    sourceUrl: string,
    source: string,
    line: number,
    column: number,
    patternKey: string
  ) {
    return codeCompletionFull(
      this.h,
      sourceUrl,
      source,
      line,
      column,
      patternKey
    )
  }

  public async runClass(className: string) {
    const response = await this.h.request(
      "/sap/bc/adt/oo/classrun/" + className.toUpperCase(),
      {
        method: "POST"
      }
    )
    return "" + response.body
  }

  /**
   * Read code completion elements
   * Will fail on older systems where this returns HTML fragments rather than XML
   *
   * @param {string} sourceUrl
   * @param {string} source
   * @param {number} line
   * @param {number} column
   * @returns
   * @memberof ADTClient
   */
  public codeCompletionElement(
    sourceUrl: string,
    source: string,
    line: number,
    column: number
  ) {
    return codeCompletionElement(this.h, sourceUrl, source, line, column)
  }

  public findDefinition(
    url: string,
    source: string,
    line: number,
    startCol: number,
    endCol: number,
    implementation = false,
    mainProgram = ""
  ) {
    return findDefinition(
      this.h,
      url,
      source,
      line,
      startCol,
      endCol,
      implementation,
      mainProgram
    )
  }

  public usageReferences(url: string, line?: number, column?: number) {
    return usageReferences(this.h, url, line, column)
  }

  public usageReferenceSnippets(references: UsageReference[]) {
    return usageReferenceSnippets(this.h, references)
  }

  public fixProposals(
    url: string,
    source: string,
    line: number,
    column: number
  ) {
    return fixProposals(this.h, url, source, line, column)
  }
  public fixEdits(proposal: FixProposal, source: string) {
    return fixEdits(this.h, proposal, source)
  }
  public unitTestRun(
    url: string | string[],
    flags: UnitTestRunFlags = DefaultUnitTestRunFlags,
    timeoutMs?: number
  ) {
    return runUnitTest(this.h, url, flags, timeoutMs)
  }

  public unitTestEvaluation(
    clas: UnitTestClass,
    flags: UnitTestRunFlags = DefaultUnitTestRunFlags
  ) {
    return unitTestEvaluation(this.h, clas, flags)
  }

  public unitTestOccurrenceMarkers(url: string, source: string) {
    return unitTestOccurrenceMarkers(this.h, url, source)
  }

  public classComponents(url: string) {
    return classComponents(this.h, url)
  }

  public fragmentMappings(url: string, type: string, name: string) {
    return fragmentMappings(this.h, url, type, name)
  }

  public objectTypes() {
    return objectTypes(this.h)
  }

  public prettyPrinterSetting() {
    return prettyPrinterSetting(this.h)
  }

  public setPrettyPrinterSetting(indent: boolean, style: PrettyPrinterStyle) {
    return setPrettyPrinterSetting(this.h, indent, style)
  }

  public prettyPrinter(source: string) {
    return prettyPrinter(this.h, source)
  }

  public typeHierarchy(
    url: string,
    body: string,
    line: number,
    offset: number,
    superTypes = false
  ) {
    return typeHierarchy(this.h, url, body, line, offset, superTypes)
  }
  public transportConfigurations() {
    return transportConfigurations(this.h)
  }

  public getTransportConfiguration(url: string) {
    return getTransportConfiguration(this.h, url)
  }

  public setTransportsConfig(
    uri: string,
    etag: string,
    config: TransportConfiguration
  ) {
    return setTransportsConfig(this.h, uri, etag, config)
  }

  public createTransportsConfig() {
    return createTransportsConfig(this.h)
  }
  public transportDetails(transportNumber: string) {
    return transportDetails(this.h, transportNumber)
  }

  public userTransports(user: string, targets = true) {
    return userTransports(this.h, user, targets)
  }

  public transportsByConfig(configUri: string, targets = true) {
    return transportsByConfig(this.h, configUri, targets)
  }

  public transportDelete(transportNumber: string) {
    return transportDelete(this.h, transportNumber)
  }

  public transportRelease(
    transportNumber: string,
    ignoreLocks = false,
    IgnoreATC = false
  ) {
    return transportRelease(this.h, transportNumber, ignoreLocks, IgnoreATC)
  }

  public transportSetOwner(transportNumber: string, targetuser: string) {
    return transportSetOwner(this.h, transportNumber, targetuser)
  }

  public transportAddUser(transportNumber: string, user: string) {
    return transportAddUser(this.h, transportNumber, user)
  }

  public systemUsers() {
    return systemUsers(this.h)
  }
  public transportReference(
    pgmid: string,
    obj_wbtype: string,
    obj_name: string,
    tr_number = ""
  ) {
    return transportReference(this.h, pgmid, obj_wbtype, obj_name, tr_number)
  }

  public revisions(
    objectUrl: string | AbapObjectStructure,
    clsInclude?: classIncludes
  ) {
    return revisions(this.h, objectUrl, clsInclude)
  }

  public objectEnhancements(
    sourceMainPath: string,
    contextUri?: string,
    includeSource = false
  ): Promise<ObjectEnhancementsResult> {
    return objectEnhancements(this.h, sourceMainPath, contextUri, includeSource)
  }

  public abapDocumentation(
    objectUri: string,
    body: string,
    line: number,
    column: number,
    language = "EN"
  ) {
    return abapDocumentation(this.h, objectUri, body, line, column, language)
  }
  public packageSearchHelp(type: PackageValueHelpType, name = "*") {
    return packageSearchHelp(this.h, type, name)
  }
  public gitRepos() {
    return gitRepos(this.h)
  }

  public gitExternalRepoInfo(repourl: string, user = "", password = "") {
    return externalRepoInfo(this.h, repourl, user, password)
  }

  public gitCreateRepo(
    packageName: string,
    repourl: string,
    branch = "refs/heads/master",
    transport = "",
    user = "",
    password = ""
  ) {
    return createRepo(
      this.h,
      packageName,
      repourl,
      branch,
      transport,
      user,
      password
    )
  }

  public gitPullRepo(
    repoId: string,
    branch = "refs/heads/master",
    transport = "",
    user = "",
    password = ""
  ) {
    return pullRepo(this.h, repoId, branch, transport, user, password)
  }

  public gitUnlinkRepo(repoId: string) {
    return unlinkRepo(this.h, repoId)
  }

  public stageRepo(repo: GitRepo, user = "", password = "") {
    return stageRepo(this.h, repo, user, password)
  }

  public pushRepo(
    repo: GitRepo,
    staging: GitStaging,
    user = "",
    password = ""
  ) {
    return pushRepo(this.h, repo, staging, user, password)
  }

  public checkRepo(repo: GitRepo, user = "", password = "") {
    return checkRepo(this.h, repo, user, password)
  }

  /**
   * @deprecated since 1.2.1, duplicate of gitExternalRepoInfo
   */
  public remoteRepoInfo(repo: GitRepo, user = "", password = "") {
    return remoteRepoInfo(this.h, repo, user, password)
  }

  public switchRepoBranch(
    repo: GitRepo,
    branch: string,
    create = false,
    user = "",
    password = ""
  ) {
    return switchRepoBranch(this.h, repo, branch, create, user, password)
  }

  public annotationDefinitions() {
    return annotationDefinitions(this.h)
  }

  public ddicElement(
    path: string | string[],
    getTargetForAssociation = false,
    getExtensionViews = true,
    getSecondaryObjects = true
  ) {
    return ddicElement(
      this.h,
      path,
      getTargetForAssociation,
      getExtensionViews,
      getSecondaryObjects
    )
  }

  public ddicRepositoryAccess(path: string | string[]) {
    return ddicRepositoryAccess(this.h, path)
  }

  public publishServiceBinding(name: string, version: string) {
    return publishServiceBinding(this.h, name, version)
  }

  public unPublishServiceBinding(name: string, version: string) {
    return unpublishServiceBinding(this.h, name, version)
  }

  /** Reads table data - usually returns one line more than requested */
  public tableContents(
    ddicEntityName: string,
    rowNumber: number = 100,
    decode = true,
    sqlQuery = ""
  ) {
    return tableContents(this.h, ddicEntityName, rowNumber, decode, sqlQuery)
  }

  /** Runs a given SQL query on the target */
  public runQuery(sqlQuery: string, rowNumber: number = 100, decode = true) {
    return runQuery(this.h, sqlQuery, rowNumber, decode)
  }

  public bindingDetails(binding: ServiceBinding, index = 0) {
    return bindingDetails(this.h, binding, index)
  }

  public feeds() {
    return feeds(this.h)
  }

  public dumps(query?: string) {
    return dumps(this.h, query)
  }

  public debuggerListeners(
    debuggingMode: "user",
    terminalId: string,
    ideId: string,
    user: string,
    checkConflict?: boolean
  ): Promise<DebugListenerError | undefined>
  public debuggerListeners(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string,
    checkConflict?: boolean
  ): Promise<DebugListenerError | undefined>
  public debuggerListeners(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string,
    checkConflict = true
  ) {
    return debuggerListeners(
      this.h,
      debuggingMode,
      terminalId,
      ideId,
      user,
      checkConflict
    )
  }

  /**
   * Listens for debugging events
   * **WARNING** this usually only returns when a breakpoint is hit, a timeout is reached or another client terminated it
   * On timeout/termination it will return undefined, and the client will decide whether to launch it again after prompting the user
   *
   * @param {string} debuggingMode - break on any user activity or just on the current terminal
   * @param {string} terminalId - the terminal ID - a GUID generated the first time any debugger is ran on the current machine
   *        in Windows is stored in registry key Software\SAP\ABAP Debugging
   *        in other systems in file ~/.SAP/ABAPDebugging/terminalId
   * @param {string} ideId - the IDE ID - UI5 hash of the IDE's workspace root
   * @param {string} user - the user to break for. Mandatory in user mode
   *
   * @returns either an error, if another client is listening, or the details of the object being debugged. Can take hours to return
   */
  public debuggerListen(
    debuggingMode: "user",
    terminalId: string,
    ideId: string,
    user: string,
    checkConflict?: boolean,
    isNotifiedOnConflict?: boolean,
    options?: DebuggerListenOptions
  ): Promise<DebugListenerError | Debuggee | undefined>
  public debuggerListen(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string,
    checkConflict?: boolean,
    isNotifiedOnConflict?: boolean,
    options?: DebuggerListenOptions
  ): Promise<DebugListenerError | Debuggee | undefined>
  public debuggerListen(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string,
    checkConflict = true,
    isNotifiedOnConflict = true,
    options?: DebuggerListenOptions
  ) {
    return debuggerListen(
      this.h,
      debuggingMode,
      terminalId,
      ideId,
      user,
      checkConflict,
      isNotifiedOnConflict,
      options
    )
  }

  /**
   * Stop a debug listener (could be this client or another)
   * @param {string} debuggingMode - break on any user activity or just on the current terminal
   * @param {string} terminalId - the terminal ID - a GUID generated the first time any debugger is ran on the current machine
   *        in Windows is stored in registry key Software\SAP\ABAP Debugging
   *        in other systems in file ~/.SAP/ABAPDebugging/terminalId
   * @param {string} ideId - the IDE ID - UI5 hash of the IDE's workspace root
   * @param {string} user - the user to break for. Mandatory in user mode
   */
  public debuggerDeleteListener(
    debuggingMode: "user",
    terminalId: string,
    ideId: string,
    user: string
  ): Promise<void>
  public debuggerDeleteListener(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string
  ): Promise<void>
  public debuggerDeleteListener(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    user?: string
  ) {
    return debuggerDeleteListener(
      this.h,
      debuggingMode,
      terminalId,
      ideId,
      user
    )
  }

  public debuggerSetBreakpoints(
    debuggingMode: "user",
    terminalId: string,
    ideId: string,
    clientId: string,
    breakpoints: (string | DebugBreakpoint)[],
    user: string,
    scope?: DebuggerScope,
    systemDebugging?: boolean,
    deactivated?: boolean,
    syncScupeUrl?: string
  ): Promise<(DebugBreakpoint | DebugBreakpointError)[]>
  public debuggerSetBreakpoints(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    clientId: string,
    breakpoints: (string | DebugBreakpoint)[],
    user?: string,
    scope?: DebuggerScope,
    systemDebugging?: boolean,
    deactivated?: boolean,
    syncScupeUrl?: string
  ): Promise<(DebugBreakpoint | DebugBreakpointError)[]>
  public debuggerSetBreakpoints(
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    clientId: string,
    breakpoints: (string | DebugBreakpoint)[],
    user?: string,
    scope: DebuggerScope = "external",
    systemDebugging = false,
    deactivated = false,
    syncScupeUrl = ""
  ) {
    return debuggerSetBreakpoints(
      this.h,
      debuggingMode,
      terminalId,
      ideId,
      clientId,
      breakpoints,
      user,
      scope,
      systemDebugging,
      deactivated,
      syncScupeUrl
    )
  }

  public debuggerDeleteBreakpoints(
    breakpoint: DebugBreakpoint,
    debuggingMode: "user",
    terminalId: string,
    ideId: string,
    requestUser: string,
    scope?: DebuggerScope
  ): Promise<void>
  public debuggerDeleteBreakpoints(
    breakpoint: DebugBreakpoint,
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    requestUser?: string
  ): Promise<void>
  public debuggerDeleteBreakpoints(
    breakpoint: DebugBreakpoint,
    debuggingMode: DebuggingMode,
    terminalId: string,
    ideId: string,
    requestUser?: string,
    scope: DebuggerScope = "external"
  ) {
    return debuggerDeleteBreakpoints(
      this.h,
      breakpoint,
      debuggingMode,
      terminalId,
      ideId,
      requestUser,
      scope
    )
  }

  public debuggerAttach(
    debuggingMode: "user",
    debuggeeId: string,
    user: string,
    dynproDebugging?: boolean
  ): Promise<DebugAttach>
  public debuggerAttach(
    debuggingMode: DebuggingMode,
    debuggeeId: string,
    user?: string,
    dynproDebugging?: boolean
  ): Promise<DebugAttach>
  public debuggerAttach(
    debuggingMode: DebuggingMode,
    debuggeeId: string,
    user?: string,
    dynproDebugging = false
  ) {
    return debuggerAttach(
      this.h,
      debuggingMode,
      debuggeeId,
      user,
      dynproDebugging
    )
  }

  public debuggerSaveSettings(settings: Partial<DebugSettings>) {
    return debuggerSaveSettings(this.h, settings)
  }

  public async debuggerStackTrace(semanticURIs = true) {
    const stack = await this.collectionFeatureDetails(
      "/sap/bc/adt/debugger/stack"
    )
    if (stack) return debuggerStack(this.h, semanticURIs)
    else return simpleDebuggerStack(this.h, semanticURIs)
  }

  public debuggerVariables(parents: string[]) {
    return debuggerVariables(this.h, parents)
  }

  public debuggerChildVariables(parent: string[] = ["@DATAAGING", "@ROOT"]) {
    return debuggerChildVariables(this.h, parent)
  }

  public debuggerStep(
    steptype: "stepRunToLine" | "stepJumpToLine",
    url: string
  ): Promise<DebugStep>
  public debuggerStep(
    steptype:
      | "stepInto"
      | "stepOver"
      | "stepReturn"
      | "stepContinue"
      | "terminateDebuggee"
  ): Promise<DebugStep>
  public debuggerStep(steptype: DebugStepType, url?: string) {
    return debuggerStep(this.h, steptype, url)
  }

  /**
   * Go to stack entry
   *
   * @param urlOrPosition The stack entry stackUri in newer systems, the stack id in older ones that return a DebugStackSimple
   */
  public debuggerGoToStack(urlOrPosition: number | string) {
    if (isString(urlOrPosition)) return debuggerGoToStack(this.h, urlOrPosition)
    else return debuggerGoToStackOld(this.h, urlOrPosition)
  }

  public debuggerSetVariableValue(
    variableName: string,
    value: string
  ): Promise<string> {
    return debuggerSetVariableValue(this.h, variableName, value)
  }

  public changePackagePreview(
    changePackageRefactoring: ChangePackageRefactoring,
    transport: string = ""
  ): Promise<ChangePackageRefactoring> {
    return changePackagePreview(this.h, changePackageRefactoring, transport)
  }

  public changePackageExecute(
    refactoring: ChangePackageRefactoring
  ): Promise<ChangePackageRefactoring> {
    return changePackageExecute(this.h, refactoring)
  }

  public renameEvaluate(
    uri: string,
    line: number,
    startColumn: number,
    endColumn: number
  ): Promise<RenameRefactoringProposal> {
    return renameEvaluate(this.h, uri, line, startColumn, endColumn)
  }

  public renamePreview(
    renameRefactoring: RenameRefactoringProposal,
    transport: string = ""
  ): Promise<RenameRefactoring> {
    return renamePreview(this.h, renameRefactoring, transport)
  }

  public renameExecute(
    refactoring: RenameRefactoring
  ): Promise<RenameRefactoring> {
    return renameExecute(this.h, refactoring)
  }

  public atcCustomizing() {
    return atcCustomizing(this.h)
  }

  public atcCheckVariant(variant: string) {
    return atcCheckVariant(this.h, variant)
  }

  public createAtcRun(variant: string, mainUrl: string | string[], maxResults = 100, timeoutMs?: number) {
    return createAtcRun(this.h, variant, mainUrl, maxResults, timeoutMs)
  }

  public atcWorklists(runResultId: string): Promise<AtcWorkList>
  public atcWorklists(
    runResultId: string,
    timestamp: number,
    usedObjectSet: string,
    includeExempted?: boolean
  ): Promise<AtcWorkList>
  public atcWorklists(
    runResultId: string,
    timestamp?: number,
    usedObjectSet?: string,
    includeExempted = false
  ): Promise<AtcWorkList> {
    return atcWorklists(
      this.h,
      runResultId,
      timestamp,
      usedObjectSet,
      includeExempted
    )
  }
  public atcUsers() {
    return atcUsers(this.h)
  }

  public atcExemptProposal(markerId: string) {
    return atcExemptProposal(this.h, markerId)
  }

  public atcRequestExemption(proposal: AtcProposal) {
    return atcRequestExemption(this.h, proposal)
  }

  public atcDocumentation(docUri: string) {
    return atcDocumentation(this.h, docUri)
  }

  public isProposalMessage = isProposalMessage

  public atcContactUri(findingUri: string) {
    return atcContactUri(this.h, findingUri)
  }

  public atcChangeContact(itemUri: string, userId: string) {
    return atcChangeContact(this.h, itemUri, userId)
  }
  public tracesList(user?: string) {
    return tracesList(this.h, user || this.username)
  }
  public tracesListRequests(user?: string) {
    return tracesListRequests(this.h, user || this.username)
  }
  public tracesHitList(id: string, withSystemEvents = false) {
    return tracesHitList(this.h, id, withSystemEvents)
  }
  public tracesDbAccess(id: string, withSystemEvents = false) {
    return tracesDbAccess(this.h, id, withSystemEvents)
  }
  public tracesStatements(id: string, options: TraceStatementOptions = {}) {
    return tracesStatements(this.h, id, options)
  }
  public tracesSetParameters(parameters: TraceParameters) {
    return tracesSetParameters(this.h, parameters)
  }

  public tracesCreateConfiguration(config: TracesCreationConfig) {
    return tracesCreateConfiguration(this.h, config)
  }

  public tracesDeleteConfiguration(id: string) {
    return tracesDeleteConfiguration(this.h, id)
  }
  public tracesDelete(id: string) {
    return tracesDelete(this.h, id)
  }

  public extractMethodEvaluate(
    uri: string,
    range: Range
  ): Promise<ExtractMethodProposal> {
    return extractMethodEvaluate(this.h, uri, range)
  }
  public extractMethodPreview(proposal: ExtractMethodProposal) {
    return extractMethodPreview(this.h, proposal)
  }
  public extractMethodExecute(refactoring: GenericRefactoring) {
    return extractMethodExecute(this.h, refactoring)
  }

  /**
   * Builds the text elements base URL for an object.
   * The returned URL is used as the `url` argument for the text element methods.
   *
   * @param objectType ADT type string, e.g. "PROG/P", "CLAS/OC", "FUGR/F"
   * @param objectName Object name
   */
  public static textElementsUrl(
    objectType: string,
    objectName: string
  ): string {
    return textElementsUrl(objectType, objectName)
  }

  /**
   * Retrieves text elements (selection texts) for an ABAP object.
   * Defaults to empty on 404 for write-preview compatibility.
   * Public reads can opt into strict diagnostics with an independent program host GET.
   *
   * @param url Text elements base URL — use {@link ADTClient.textElementsUrl} to build it
   */
  public getTextElements(
    url: string,
    category?: TextElementCategory,
    options?: TextElementsReadOptions
  ): Promise<TextElementsResult> {
    return getTextElements(this.h, url, category, options)
  }

  /**
   * Writes text elements for an ABAP object.
   * The caller is responsible for calling `lock()` before and `unLock()` after.
   *
   * @param url        Text elements base URL
   * @param elements   Text elements to write
   * @param lockHandle Lock handle from `lock()`
   * @param transport  Optional transport/correction number
   */
  public setTextElements(
    url: string,
    category: TextElementCategory,
    elements: TextElement[],
    lockHandle: string,
    transport?: string
  ): Promise<void> {
    return setTextElements(
      this.h,
      url,
      category,
      elements,
      lockHandle,
      transport
    )
  }

  public rapGenValidateInitial(
    genId: RapGeneratorId,
    refObjectUri: string,
    packageName: string,
    checks?: string[]
  ): Promise<RapGeneratorValidationResult> {
    return rapGenValidateInitial(
      this.h,
      genId,
      refObjectUri,
      packageName,
      checks
    )
  }

  public rapGenGetSchema(
    genId: RapGeneratorId,
    refObjectUri: string,
    packageName: string
  ): Promise<string> {
    return rapGenGetSchema(this.h, genId, refObjectUri, packageName)
  }

  public rapGenGetContent(
    genId: RapGeneratorId,
    refObjectUri: string,
    packageName: string
  ): Promise<RapGeneratorContent> {
    return rapGenGetContent(this.h, genId, refObjectUri, packageName)
  }

  public rapGenGetUiConfig(
    genId: RapGeneratorId,
    refObjectUri: string,
    packageName: string
  ): Promise<string> {
    return rapGenGetUiConfig(this.h, genId, refObjectUri, packageName)
  }

  public rapGenValidateContent(
    genId: RapGeneratorId,
    refObjectUri: string,
    content: RapGeneratorContent
  ): Promise<RapGeneratorValidationResult> {
    return rapGenValidateContent(this.h, genId, refObjectUri, content)
  }

  public rapGenPreview(
    genId: RapGeneratorId,
    refObjectUri: string,
    content: RapGeneratorContent
  ): Promise<RapGeneratorPreviewObject[]> {
    return rapGenPreview(this.h, genId, refObjectUri, content)
  }

  public rapGenGenerate(
    genId: RapGeneratorId,
    refObjectUri: string,
    transport: string,
    content: RapGeneratorContent
  ): Promise<RapGeneratorPreviewObject[]> {
    return rapGenGenerate(this.h, genId, refObjectUri, transport, content)
  }

  public rapGenIsAvailable(genId?: RapGeneratorId, options?: { checkRegistry: boolean }): Promise<boolean> {
    return rapGenIsAvailable(this.h, genId, options)
  }

  public rapGenPublishService(
    srvbName: string
  ): Promise<RapGeneratorValidationResult> {
    return rapGenPublishService(this.h, srvbName)
  }

  // ---------- AMDP 原生调试（受控链 SafeDebugClient 扩展的客户端实现） ----------
  // 全部委托 src/adt/api/amdpDebugger.ts；必须运行在同一 stateful 会话上
  // （ADT 资源把调试句柄存在 ABAP class-data 会话内存里，换会话即空）。

  /** 启动 AMDP 调试会话：mainId 取自 Location 头，HANA_SESSION_ID 证明桥接已建立。 */
  public amdpDebuggerStart(options: {
    user: string
    stopExisting?: boolean
  }): Promise<AmdpDebugSession> {
    return amdpDebuggerStart(this.h, options)
  }

  /** 全量替换会话断点集（FULL 模式）；断点裁决在后续 awaitStop 的判定事件里回报。 */
  public amdpDebuggerSyncBreakpoints(
    mainId: string,
    breakpoints: AmdpBreakpointInput[],
    syncMode: 'FULL' | 'PROGRAM' = 'FULL'
  ): Promise<void> {
    return amdpDebuggerSyncBreakpoints(this.h, mainId, breakpoints, syncMode)
  }

  /** 排空响应队列直到停止事件或预算耗尽；stop 事件自带位置/变量/调用栈。 */
  public amdpDebuggerAwaitStop(mainId: string, maxEvents = 12): Promise<AmdpAwaitStopResult> {
    return amdpDebuggerAwaitStop(this.h, mainId, maxEvents)
  }

  /** 结束 AMDP 调试会话（hardStop 默认 true，不等待 debuggee）。 */
  public amdpDebuggerTerminate(mainId: string, hardStop = true): Promise<void> {
    return amdpDebuggerTerminate(this.h, mainId, hardStop)
  }

  /** 步进已停止 debuggee（over/continue）；新位置经响应队列，由调用方 awaitStop 取明细。 */
  public amdpDebuggerStep(
    mainId: string,
    debuggeeId: string,
    kind: 'over' | 'continue'
  ): Promise<void> {
    return amdpDebuggerStep(this.h, mainId, debuggeeId, kind)
  }

  /** 读取已停止 debuggee 的一个标量变量值（异步命令：requestId 排空等应答）。 */
  public amdpDebuggerReadVariable(
    mainId: string,
    debuggeeId: string,
    name: string,
    maxEvents = 12
  ): Promise<AmdpScalar[]> {
    return amdpDebuggerReadVariable(this.h, mainId, debuggeeId, name, maxEvents)
  }
}
