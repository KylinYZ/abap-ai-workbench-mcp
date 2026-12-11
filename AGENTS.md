# 项目协作规则

## 项目定位

本项目是带内置 ADT 客户端的 SAP ABAP MCP 服务。生产运行不依赖外部
`abap-adt-api` 包；上游来源和许可证见 `third-party/abap-adt-api/`。
默认 `focused` profile（别名 `developer`）面向开发人员，提供开发工作台能力；`business` 与 `operations` 分别是业务顾问和运维只读入口；`expert` 保留 DEV 专家兼容面。`safe`、`development` 等旧 profile 继续兼容。
新用户入口与能力分层见 `docs/产品定位.md`；不要把兼容 profile 名称重新写成产品入口。

## 当前发布与事实基线

- 版本号见 `package.json`，发布记录见 `CHANGELOG.md`。
- 远程仓库（维护主仓库）：[`KylinYZ/abap-ai-workbench-mcp`](https://github.com/KylinYZ/abap-ai-workbench-mcp)，git remote 名 `origin`；原仓库 `KylinYZ/mcp-abap-adt` 已停更仅留档。上游：`mario-andreschak/mcp-abap-abap-adt-api`（git remote 名 `upstream`）——本项目基于其二次开发，本仓库为后续维护与完善版本；MIT 署名保留，upstream 仅用于对照上游，不作为推送目标。GitHub 访问需走本机代理（`git -c http.proxy=http://127.0.0.1:7890 ...`）。
- 工具集与数量以 `src/config/ToolProfiles.ts` 和 `src/__tests__/ToolCatalogIntegrity.test.ts` 为准。
- 对象创建能力以 `src/safe/repositoryCreationCapabilities.ts` 和 `docs/evidence/repository-creation-maturity-evidence.json` 为准。
- 对象创建和导入后激活必须使用带 `adtcore:type` 和 `parentUri` 的 typed objectReference。字符串简写会导致激活器无法定位非活动版本。
- 真实 SAP smoke 使用显式指定的私有单目标 DEV TOML。适用专用 sap-demo 环境的用例传入该环境的 TOML（sap-dev 上 S4HK900009 已不可用）。
- 运行时要求：Node.js >=22.14.0（`.nvmrc` 为 22；Node 18/20 已 EOL，自 0.7.0 起不再支持——为 RFC 基座 open-rfc 的支持合同对齐）。

## 开发与验证

```powershell
npm install
npm run verify
git diff --check
```

真实 SAP smoke 仅在明确授权且使用专用 DEV 配置时运行：

```powershell
npm run test:repository-productionization-runtime -- "D:\sap-mcp\sap-dev.toml"
npm run test:repository-verified-domain-preview -- "D:\sap-mcp\sap-dev.toml" ZVPV001
```

MCP 启动参数统一使用 `--config <TOML绝对路径>`。修改源码、TOML 或 `dist` 后必须硬重启 MCP 客户端，并确认新 healthcheck session 与旧 plan `PLAN_NOT_FOUND`。

## 目录约定

- `src/adt/`：内置 ADT 客户端；`src/adt/index.ts` 是稳定内部入口。
- `src/safe/`：安全策略、计划、确认、成熟度证据和受控工作流。
- `src/config/`、`src/lib/`：配置、profile、执行门控、限流、缓存和日志。
- `src/handlers/`：MCP 工具处理器；低层写入不得绕过 profile 边界。
- `docs/使用指南.md`：中文安装、接入、工具和运维权威指南；`docs/agent-setup-prompt.md` 是发给 agent 的自动安装配置提示词。
- `docs/evidence/` 仅保留运行、校验和部署脚本读取的清单与矩阵。新增长期文档时同步检查 `.gitignore` 的例外规则。
- `sap-mcp.toml.example`：连接和运行参数模板。真实 TOML 和凭据保存在仓库外。

## 安全边界

- 先用 CodeGraph 定位，再用 `rg` 做完整性确认。
- 写入、锁链和受控 apply 走写槽串行（`max_concurrent_tools = 1`）。只读工具在 `stateless_reads = true` 时走独立读域，并发由 `max_read_concurrent_tools` 控制。需要主会话的受控预览挂写槽。
- QAS、PRD、缺失或未知系统角色只允许本地/只读工具；隐藏和 dispatch 拒绝必须同时保留。
- 受控写入使用服务器生成的 preview plan 和 apply，审批由服务器策略决定。DEV 未设置 `confirmation_mode` 时，采用该策略的受控操作默认 auto。显式 `native` 使用人工确认；显式 `auto` 对 DEV 中可用的受控操作提供部署预授权，配置在非 DEV 时启动报错。工具参数不能跳过审批或提供任意 URL、XML、JSON、媒体类型及 lock handle。自动审批记录 `confirmationMode=auto-config`，源码应用另记审批策略来源。始终执行计划状态和漂移校验。
- `REAL_DEV_VERIFIED` 只能由完整 create/readback/transport/cleanup/absence 证据启用；未知结果不得重放或自动删除。
- 传输请求：**仅创建**、**仅删空请求**与**仅受控释放**三个动作对 AI 放开——创建走受控创建链（`previewTransportCreation` → 原生确认 → `applyTransportCreation`，创建后必须读回验证）；删除走受控清理链（`previewTransportCleanup` → 原生确认 → `applyTransportCleanup`），preview 强制核验三条红线：未释放（状态 D）+ 零对象 + 本人属主，任一不满足即拒；释放走受控释放链（`previewTransportRelease` → 原生确认 → `applyTransportRelease`，2026-10-21 所有者放开），preview 强制核验两条红线：状态 D + 本人属主，仅走 ADT `newreleasejobs` 标准动作（ignoreLocks/IgnoreATC 强制变体不进受控面），apply 后轮询只读读回 status=R 才算成功，子任务未释放数仅透出不拦截。三链均仅 DEV + development/development-workbench；**apply/status 两工具必须在 usesSapExecutionGate 豁免**（确认层自持 executionGate，外层占写槽即自我死锁——释放链真机实证）。STMS 导入、改属主、加用户、删非空/他人请求、释放他人请求与直改 E071/E071K 一律禁止；sap-demo 真机已验证（创建 SMOKE OK、4 个残留空请求受控删除+缺席复核，证据见 `docs/evidence/transport-creation-real-dev-verified.md`）；受控释放 SMOKE OK（2026-10-21，全链创建→释放→读回 R→红线拒绝，证据 `docs/evidence/transport-release-real-dev-verified.md`；newreleasejobs 实测 ~34s）。不连接生产，不执行数据库写操作。
- 报告时明确区分自动化、真实 SAP 已验证、部署状态和仍待环境确认的内容。

## 证据与历史

验收记录、计划、反馈和交接材料仅在本地保留。历史文档可从 `v0.14.0` 标签查看。清单里的 `v0.14.0:路径#片段` 是归档引用，使用 `git show v0.14.0:路径` 读取对应文件。安全边界和源码注释中已归档的文档路径也可按此方式查阅。
