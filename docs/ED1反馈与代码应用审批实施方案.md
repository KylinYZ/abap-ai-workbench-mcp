# ED1 反馈与代码应用审批实施方案

2026-12-06 · 源码已实施并进入验收 · 基线 `abap-ai-workbench-mcp@0.10.1`

## 1. 交付目标与顺序

开发人员已经在本地准备好一份 4,044 行的 ABAP 程序。期望他在 ZCode 中指定文件、目标程序和已有传输请求，便能看到差异并应用代码。DEV 默认自动审批代码应用，后台 Agent 也能完成。成功以目标系统激活后读回的源码匹配计划为准。若失败，开发人员能看出停在哪一步、SAP 是否已经收到写入，以及接下来可以做什么。

本次依据为 ED1 的 `SAP_BASIS 751 SP2`、client `200`、`focused` 开发画像，以及 2026-12-06 的现场反馈。以下批次表示实施顺序，不代表已经发布。反馈中的 P1～P9 是原文编号。

2026-12-07 确认本轮优先完成 P5 已有传输请求兼容与 P7 定向激活。P6 已有透明表追加字段暂缓，保留现有只读预检。

| 批次 | 交付 | 合入或放行依据 |
|---|---|---|
| 第一批 A | DEV 代码应用默认 auto（P4），源码文件输入、分段差异与执行状态（P1、P8） | 同一个 4,044 行样例从 `sap(edit)` 和直接工具入口均能预览。后台客户端凭计划 ID 应用一次，配置为人工审批时能拒绝 |
| 第一批 B，与 A 并行 | ED1 已有传输请求校验、新建请求诊断（P5），PROG 导入分段定位（P2），AUnit 未执行识别（P3）及非激活候选漏检定位（P7） | 离线回归能区分各失败阶段。ED1 端点支持情况有单独证据；涉及写入的真机验收使用专用 DEV 对象 |
| 第二批 | 局部替换（P1），已有自建透明表追加非键字段（P6），人工确认模式的无 UI 反馈（P4） | 歧义替换被拒；既有表有数据的场景独立验收；人工拒绝、通道不可用和执行结果可以区分 |
| 各批随附 | 7.5x 能力矩阵（P9）、客户端与服务端超时说明（P8）、ZCode 协作问题 | 每条注明系统/SP、工具动作、证据和可行下一步 |

## 2. 审批决策：DEV 代码应用默认 auto

**适用动作定为 `applyAbapChange`。** 它应用 `previewAbapChange` 冻结的源码计划，覆盖程序、include、类及函数模块的现有受控源码修改。`sap(action="edit")` 仍用于预览。文件输入和后续局部替换都进入同一审批链。批量仓库导入可同时创建对象；DDIC、对象清理、传输释放和调试也各有独立操作，因此按各自原有配置执行。

现有 `SafetyPolicy` 将全局确认模式解析成一个布尔值，`index.ts` 把它注入多条确认链。直接把全局解析器的默认值改为 `auto` 会同时影响传输释放等操作。方案只在服务器侧为**源码应用**解析有效模式，并保留显式配置优先级。[策略解析](../src/safe/SafetyPolicy.ts) · [工具接线](../src/index.ts) · [源码确认链](../src/safe/AbapChangeConfirmation.ts)

| 系统角色 | 部署配置 `SAP_MCP_CONFIRMATION_MODE` | 源码应用 | 其他受控操作 |
|---|---|---|---|
| 明确 DEV | 省略 | **auto**，审计来源记为 DEV 代码应用默认策略 | 使用现有 native 默认 |
| 明确 DEV | 显式 `native` | 人工审批 | 按现有 native 策略 |
| 明确 DEV | 显式 `auto` | auto | 保留部署者已有的全局 auto 行为 |
| QAS、PRD、缺失或未知角色 | 省略或显式 `native` | 只读，写工具在目录与调用入口均受限 | 遵循现有角色策略 |
| 非 DEV | 显式 `auto` | 启动配置错误 | 报出角色及冲突配置 |

**迁移细节。** 当前 `.env.example` 含有效赋值 `SAP_MCP_CONFIRMATION_MODE=native`。新版示例及安装提示应将它改为注释示例并列明上述矩阵，使新安装能获得默认行为。存量环境若已显式写了 `native`，升级后继续人工审批；想采用“仅代码默认 auto”时，由管理员移除该显式配置并重启。显式全局 `auto` 的存量 DEV 继续沿用原值。配置解析先区分“未设置”和“显式值”，非法非空值启动失败；空白值依现有解析约定处理并补测试。

**实现与可见性。** `healthcheck` 保留现有全局 `confirmationMode`，新增源码有效模式及来源，例如 `codeChangeConfirmationMode=auto`、`codeChangeConfirmationSource=dev-default`。preview、直接工具描述和 focused 帮助按有效模式给出下一步，auto 时提示“调用 apply 将直接执行此计划”。沿用既有自动审批审计分类，另记策略来源，区分默认策略与显式部署授权。apply 仍需有效计划、权限、传输校验、源码漂移检查、锁、语法检查、激活及读回；重放同一计划不得触发第二次写入。

**人工模式。** 显式 `native` 时，用户拒绝或取消即结束本次确认。能辨认的“客户端无法呈现表单”和等待超时应返回不同原因；客户端只返回 `decline` 时如实转述。已有无表单文本挑战沿用部署配置。对没有 UI 的子代理，默认 DEV 源码应用可直接走 auto；其他要求人工确认的计划可在原服务会话内交回有 UI 的主客户端。

## 3. 大源码文件、差异与状态（P1、P8）

1. **预览输入。** 在 `SafeAbapHandlers` 扩展 `previewAbapChange`。`newSource` 与拟新增的 `newSourcePath` 恰选一项，保留 `objectType`、`objectName`、`classInclude`、`transportRequest`。`sap(edit)` 透传参数并更新范例。路径指向 **MCP 进程可见**的工作区。建议由部署端配置源码根目录；显式校验真实路径、目录边界、常规文件、大小及严格 UTF-8，覆盖 Windows 链接/目录联接、同名前缀目录、BOM 和中文源码。错误指出哪一项需要修正；审计只记录来源类别、字节数和哈希。
2. **一次读取并冻结。** 文件读取放在预览阶段。解析为候选源码后复用现有语法检查和 `ChangePlanStore`。apply 继续使用计划内的 `targetSource`，不接收路径，也不再读取磁盘。以源对象标识和传输请求为准，文件名只用于展示。对程序与函数模块分别遵循现有语法检查时点。[预览处理器](../src/handlers/SafeAbapHandlers.ts) · [源码变更工作流](../src/safe/AbapChangeWorkflow.ts)
3. **控制返回大小。** 现有 diff 仅剥离公共前后缀，两处相距很远的编辑会把中间未改行一并列入。改为带行号和上下文的多段差异；小变更沿用完整显示，大变更返回总增删数、区块数、首段和截断标志。按同一计划分页只读查看其余区块。对比直接工具、focused 包装返回、文本及结构化输出，避免任一路径再次附上完整 diff 或源码。[差异计算](../src/safe/sourceTools.ts) · [focused 工具入口](../src/handlers/FocusedTaskHandlers.ts)
4. **执行状态。** 在既有状态、阶段和审计之上返回可读说明。计划存在且未开始执行、已进入 apply、已完成读回、已执行恢复、结果待核实应能区分。客户端断开时用原计划查询；写请求已发出但应答丢失时记录结果待核实，禁止自动重放。计划过期、服务重启或会话切换导致状态不可用时明确说明，结合审计与独立只读源码核对。把 MCP 客户端等待时间、`SAP_MCP_ADT_TIMEOUT_MS` 和 `SAP_MCP_CHANGE_PLAN_TTL_SECONDS` 分别说明。现场截断发生在 apply 前，120 秒是否足够须另测。
5. **后续局部替换。** 新增片段输入与前两种输入互斥。调用方传读取时的哈希、原片段和替换片段；服务端须在指定源码资源中唯一命中。零命中、多命中和基线变化分别返回原因。候选结果进入相同的 preview/apply 流程。首版只做精确匹配，避免把多处相似逻辑一起修改。

## 4. 传输兼容与 PROG 导入（P5、P2）

**先验已有请求，再验创建新请求。** 在 `TransportCreationWorkflow`、源码变更与导入工作流中分别标记失败阶段。已有请求要能证明请求状态、适用包/对象和当前用户可用性；新建请求还要核实创建动作及读回。ED1 返回 `No URI-Mapping defined for URI` 时记录端点与动作，权限拒绝、请求已释放、不可用包分别提示。对已证实缺失的预检端点，只在替代只读元数据足以支持同等校验时启用兼容路径；证据不足时提示管理员核对。新建不受支持时提示 SE09/SE10，同时显示“使用已有请求”的能力状态。[传输预检](../src/safe/TransportCreationWorkflow.ts) · [ADT 传输接口](../src/adt/api/transports.ts)

**导入按实际失败阶段修复。** 已有合成样本 `4,044` 行、`145,564` 字节，当前构建的解包、PROG 识别、部署计划构建均成功；另有其他 DEV 的 `zipPath` 和 `zipBase64` 成功记录。ED1 的 `-32603` 仍缺少原始阶段信息。顺序核对 ZIP 读取 → 条目识别 → 计划构建 → 包搜索 → 传输校验 → 对象搜索 → 已有源码基线读取。错误至少含阶段、对象或相对条目名及脱敏后端原因。测试时区分仅元数据 ZIP、含源码 ZIP、已有程序、新程序、`$` 本地包及可传输包。保留首个后端错误，验证两种输入对同一内容产生一致结果。[导入工作流](../src/safe/RepositoryObjectImportWorkflow.ts) · [历史真机证据](evidence/repository-import-real-dev-verified.md)

## 5. 执行、激活与字典变更（P3、P7、P6）

| 问题 | 实施与失败处理 | 验收 |
|---|---|---|
| P3 AUnit 风险上限 | 在 `ExecuteAbapApi` 保留已有编译失败、异常和输出识别，增加“列出测试类、零测试方法、无完成标记且无更具体执行异常”的 `notRun` 分支，带回 SAP 风险提示。手册说明系统风险上限；无法可靠读取上限时报告未知。通用报表执行另立需求，DDIC 字段需求走专用操作 | 覆盖零类、零方法有风险告警、已进入方法后提前返回、实际异常、正常输出。风险阻止的调用必须能读到“未执行”及 SAP 原因。[执行结果解析](../src/adt/ExecuteAbapApi.ts) |
| P7 非激活对象漏检 | 当前已读全量 `inactiveobjects`。取得同用户、同时点的脱敏 XML，保留对象与 transport 两种记录、子对象、删除标志及缺 `parentUri` 的样例。逐层对照 XML、解析结构、候选过滤与精确名称匹配。返回可激活候选、被排除的目标及原因；引用信息不足时仅在可证明归属的情况下补全 | 比较同一 XML 的原始目标数、可见目标数与可执行目标数。其他用户的对象、已删除的对象、未能确认归属的对象均不得因展示而被纳入 apply。[全量端点](../src/adt/api/activate.ts) · [候选处理](../src/safe/ObjectActivationWorkflow.ts) |
| P6 已有透明表追加字段 | 首期只覆盖已有自建透明表追加非键字段。先区分直接追加与独立 Append Structure，按 ED1 可用端点分别验证。预览读活动定义、字段顺序/键、技术设置及传输归属，检查字段名冲突、数据元素、币种/数量参考及激活是否涉及表转换。apply 前核对基线；保留原字段与技术设置，只追加已确认字段。涉及未验证的数据库转换时转人工处理 | 专用 DEV 测试表预置样例行。核对字段、技术设置、原有记录及新增字段初值、传输记录、活动定义和重复执行。如果字段已被应用写入数据，回退前先保全数据。P6 使用独立 DDIC 审批策略。[现有 DDIC 工作流](../src/safe/DdicPropertyChangeWorkflow.ts) |

## 6. 官方设计与 VSP 取舍

| 来源 | 用于本项目的具体决策 |
|---|---|
| SAP 官方 ADT MCP | 源码文件编辑进入既有变更计划。P5 将指定对象的已有请求校验与新建请求预检分开。P7 按明确的对象标识检查和激活，保留服务端生成的计划。DEV 代码默认 auto 是本项目的产品决定。[SAP 官方工具清单](https://help.sap.com/docs/abap-cloud/abap-development-tools-user-guide/model-context-protocol-tools) |
| VSP 上游 `c10a25ca` | 文件输入参考 `UpdateFromFileWithOptions`；局部替换参考原片段唯一匹配；AUnit 参考零方法未执行识别。三者都能配合本项目已有工作流实施。[文件更新](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/workflows_deploy.go#L264) · [片段编辑](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/workflows_edit.go#L302) · [AUnit 结果](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/workflows_execute.go#L319) |
| VSP 兼容性线索 | 非激活对象解析和 Append Structure 可用作样例，传输检查与创建可以分开核查。上游实现与本地 ED1 笔记分别注明来源；既有建表测试无法代替对有数据的既有表追加字段验收。[非激活解析](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/devtools.go#L440) · [DDIC 结构](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/ddic_structure.go#L112) · [传输](https://github.com/oisee/vibing-steampunk/blob/c10a25ca/pkg/adt/transport.go) |

## 7. 测试、发布与回退

| 验收项 | 操作与通过标准 |
|---|---|
| 审批及角色隔离 | 对第 2 节矩阵逐行验证策略、工具目录、直接 dispatch 和审计。DEV 默认调用 `applyAbapChange` 时即使客户端声明表单能力也不发起表单；传输释放仍走自身审批。显式 native 下拒绝后无写入调用。并发 apply、重复 apply、过期计划、基线漂移均验证写入次数 |
| 大源码与文件边界 | 在 4,044 行中文测试程序首尾各改一处，记录请求及响应字节数。分别验证文本与路径入口、差异分页可重建、错误编码、越界路径、文件过大。preview 后改本地文件，apply 应应用已冻结内容；preview 后改 SAP 端基线，apply 应拒绝 |
| ED1 首批验收 | 经专用 DEV 环境授权后，由 `healthcheck` 核对目标身份及审批模式；优先用已有可用请求和测试程序跑“预览 → 自动审批 → 激活 → 独立读回”。随后单独记录新建请求及 PROG 导入的每步结果。使用约 4,044 行的文件验证大源码场景 |
| 老版本证据与客户端 | 扩充仓库既有低版本规划矩阵，分别记录端点缺失、权限、系统风险配置、客户端呈现及未测项。单列 ZCode 的进程重启、已有会话的工具目录刷新和子代理继承问题，向客户端提供复现条件。[低版本规划](S4低版本适配规划.md) |

**开发验证。** 优先扩展 `ConfirmationAutoApprove`、`SafeAbapHandlers`、`AbapChangeWorkflow`、`sourceTools`、`TransportCreation`、`RepositoryObjectImportWorkflow`、`ExecuteAbapApi` 和 `ObjectActivationWorkflow` 现有测试。涉及工具 schema、目录或状态时补对应契约测试。发布前执行 Jest 全量回归、构建、工具目录与角色约束检查，分别报告离线结果和实际 DEV 结果。

**上线与回退。** 更新配置示例、安装提示、使用指南、变更记录及项目审批规则。保留运维已有显式配置，先升级专用 DEV。硬重启 MCP 客户端后核对新 healthcheck 会话与有效审批模式，确认旧计划返回 `PLAN_NOT_FOUND`。若仅需恢复人工审批，显式设置全局 `native` 并重启；若需要撤回版本，恢复先前程序包及部署配置。已成功应用到 SAP 的源码应另建反向预览计划，核对当前基线后恢复；MCP 版本回退本身不会撤销 SAP 对象变化。

**待取证事项。** ED1 的 PROG 导入首个后端异常、漏检时的 inactive XML、已有传输请求的独立校验能力、源文件部署各阶段耗时，以及有数据透明表追加字段的激活行为，均需保留实测记录后再标记支持。

## 8. 实施与验收记录

四条并行工作分别交付源码应用、CTS 和导入、AUnit 和激活、DDIC 预检。集成时复核了真实工具入口、审批模式、锁内源码漂移检查、未知结果的处理和角色门控。测试使用本地进程、合成文件和 mock。基线版本已发布的行为仍见本仓库证据记录。

离线验收通过 `npm test -- --runInBand --silent`，共 209 个套件、2,440 项测试，包含仓库覆盖率门槛。新增 CTS 响应回归覆盖省略 `VARIABLES` 的告警及错误、缺失严重度、原始错误分类和请求详情诊断端点。`npm run check:repository-creation-coverage` 内置构建通过，31 类受控创建的成熟度统计一致，28 份已登记证据无缺项。`git diff --check` 通过。本地 stdio 使用回环占位目标和固定 BASIS 版本，验证了工具与审批策略的实际接线。

| 反馈 | 工作区交付 | ED1 验收证据 |
|---|---|---|
| P1、P8 | `newSourcePath`、精确 `replacement`、分段差异和按原计划分页。状态显示是否开始、是否发起源码写入和最后完成阶段。写请求应答不确定时停止重放 | 专用程序从文件预览到锁内校验、激活、独立读回，记录各步骤耗时 |
| P4 | DEV 源码应用默认 auto。显式配置继续生效，人工模式区分拒绝、取消、超时和可识别的确认通道不可用。本地 stdio 已验证 DEV 两种配置及 QAS 写入拒绝 | ZCode 后台原会话应用和状态查询的实测记录 |
| P2 | 导入返回首个失败阶段及脱敏原因，ZIP 解码能报告可安全显示的相对条目。纯更新无需读取新建对象的身份元数据 | ED1 原始 `-32603` 的首个异常及最小可复现 ZIP |
| P3 | ABAP Unit 返回有类、零方法且无实际完成输出时，标记未执行并保留系统风险原因。通用执行仍由后端风险策略约束 | ED1 原始响应或专用 DEV 实测记录 |
| P5 | CTS 区分包预检、请求详情、状态验证和角色相关拒绝。URI 映射缺失可定位，返回 SE09/SE10 检查指引 | 证明已有请求适用于目标对象和当前用户，以及生成计划后的传输登记。新建请求端点另验 |
| P6 | `previewDdicPropertyChange` 的 `APPEND_DATABASE_TABLE_FIELDS` 提供只读预检，返回字段、传输、活动定义和技术设置证据。未证实写契约时返回 `unsupported`，不生成 apply 计划 | ED1 已有表的写契约、独立 Append Structure 的支持面，以及对有数据专用表的激活和原记录保留证据 |
| P7 | 定向激活预览展示从全量响应中找到的对象及排除原因。使用有缺失父引用、删除标记和其他用户记录的合成 XML 验收 | 同一目标、同一用户、同一时点的脱敏 inactive XML |
| P9 | 低版本规划新增现场动作、结果、验证方式与未知项；使用指南包含审批迁移、文件根目录、差异分页与计划恢复 | 其余 SP 和发行版按实测增补。[低版本适配记录](S4低版本适配规划.md) |

### 2026-12-07 P5 与 P7 实施补记

本节记录首批实现。最新的根对象激活兼容规则和现场验收以 [低版本兼容记录](S4低版本适配规划.md#2026-12-07-ed1-兼容修复)及 [ED1 验证手册](ED1验证手册.md)为准。

- **P5**。单对象源码和可传输 ZIP 共用已有请求校验。标准 ADT 正常返回时以其可用请求结果为准。只有明确的 URI 映射缺失或接口未实现才进入兼容校验。兼容范围限于已存在、归属确认包且已登记在当前 SAP 用户可修改开发任务中的完整仓库对象。E070 验证请求和任务，TADIR 验证对象所属包，E071 验证有效对象登记。执行前复核原任务，写后复查登记。新建对象无法用已登记对象的证据替代校验。新建请求依旧走自己的预检和确认。[已有请求校验](../src/safe/ExistingTransportValidation.ts)
- **P7**。定向预览先精确解析对象名、ADT 类型和 URI，再以 `inactiveobjects` 提供的非激活证据和父子关系选择对象范围。显式选择按整组核验，对象或子项不完整时返回诊断。XML 保留 SAP 用户前导零，识别受支持命名空间的别名，异常响应会报告解析失败。apply 重新核验冻结范围和归属，激活后复查目标离开清单。用独立活动源码读回确认预计内容。首批实现曾排除缺少 `parentUri` 的程序引用，当前按根对象规则核验。 [定向激活](../src/safe/ObjectActivationWorkflow.ts)
- 本地集成验收通过 210 个 Jest 套件、2,569 项测试、TypeScript 构建、仓库创建覆盖检查及 `git diff --check`。构建产物用回环 HTTP 复查了 ADT 非激活清单请求、命名空间别名解析和用户前导零保留。
- 本轮只读复核的 `sap-dev` 为 `SAP_BASIS 816 / S4CORE 109`。该连接验证了数据预览可能省略 `STRKORR`、`OBJFUNC` 的初始值，ED1 的传输兼容校验与激活结果仍需目标会话核验。

ED1 阶段收集脱敏的失败响应与系统版本信息。涉及专用测试程序或有样例数据的测试表，由获得目标环境授权的人员执行，保留激活、对象或字段读回和 CTS 登记记录。

### ED1 现场验收步骤

1. 在目标会话执行 `healthcheck`，记录 client、角色、`sapRelease.basisRelease`、`codeChangeConfirmationMode` 和来源。用只读组件查询复核 `SAP_BASIS=751`、`S4CORE=101`，并在系统状态确认 ED1、client 200 和 SP2。2026-12-06 本机连接核对中，`sap-dev` 虽同为 client 200，但 `CVERS` 返回 `SAP_BASIS=816` 和 `S4CORE=109`。`sap-demo` 指向 client 300，本次 ADT 探测未成功。这两条连接的结果无法用于 ED1 验收。
2. 选择获授权的专用程序、已获准使用的可修改传输请求和约 4,044 行的 UTF-8 文件。先用 `inspectAbapObject` 记录活动源码哈希，再经 focused `sap` 的 `edit` 动作传入 `objectType=PROGRAM`、程序名、`newSourcePath` 和 `transportRequest`。记录预览耗时、计划 ID、`targetHash`、差异段数和续读结果。预览失败时保留阶段、诊断分类、端点、HTTP 状态和脱敏后的 SAP 消息。
3. 审阅差异后，由现场获授权人员在同一 MCP 会话调用 `applyAbapChange`。以 `getAbapChangeStatus` 保存阶段、耗时、`unlockSucceeded`、`verifiedSourceHash` 和最终状态，再独立读回活动源码及 CTS 对象登记。预期为 `APPLIED`，只消费一次计划。等待超时先读状态，对 `REQUIRES_INSPECTION` 使用 ADT 独立核对活动及非激活版本、锁和传输后再决定恢复动作。
4. 使用原失败 ZIP 或最小同形态包做导入预览。记录输入方式、ZIP 字节数或 SHA-256、是否含源码、目标包模式、收到的首个错误阶段与诊断。若阶段仍不可见，附上该次脱敏请求 ID 和服务端首个异常；保留相对 ZIP 条目名，移除认证头、Cookie、源码正文及绝对路径。
5. 漏检出现时，在同一 SAP 用户及同一对象非激活状态下，保存 `/sap/bc/adt/activation/inactiveobjects` 的最小脱敏 XML 和 `previewObjectActivation` 的精确对象名与诊断结果。保留命名空间、元素结构、类型、`parentUri` 是否缺失、删除标志及属主是否与当前用户相同。记录 AUnit 被风险策略阻止时的类数、方法数、严重度和脱敏告警原文，用于对照 `notRun`。
6. P6 恢复后再执行。对有既有数据的专用测试表记录字段顺序、键、技术设置、样本行的键及受影响列。用 `APPEND_DATABASE_TABLE_FIELDS` 记录只读预检。由现场人员按获准的 ADT 或 SE11 路线验证直接追加与 Append Structure，记录写入契约、传输登记、激活、样本行保持和新增字段初值。只有这些记录齐备，才能评审可执行追加和回退方案。
