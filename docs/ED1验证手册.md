---
title: ED1 现场验证手册
project: abap-ai-workbench-mcp
system: SAP S/4HANA 1610
topic: DEV 源码应用、CTS 和定向激活
doc_type: test
status: current
source_of_truth: mixed
baseline: 2026-12-07
created: 2026-12-07
updated: 2026-12-07
tags: [SAP, ED1, 验收]
---

# ED1 现场验证手册

适用版本 `0.11.1`。目标为 ED1 DEV、client `200`、`SAP_BASIS 751 SP2`、`S4CORE 101`。本手册中的 ED1 步骤待现场执行。测试用例中的名称和路径均为示例，请替换为已获准的专用程序、传输请求和本地文件。现场业务程序仅用于参考源码规模。

## 1. 升级全局依赖包并确认 ED1 会话

### 用 npm 原位升级

完全退出 ZCode，在原有 Node.js/npm 环境中执行以下 PowerShell，原位升级到 `0.11.1`。若工作站通过离线介质接收发布包，可使用校验过的 `.tgz` 绝对路径作为 `npm.cmd install --global` 的包参数。[GitHub Release v0.11.1](https://github.com/KylinYZ/abap-ai-workbench-mcp/releases/tag/v0.11.1)

```powershell
$ErrorActionPreference = 'Stop'
$ed1ReleaseVersion = '0.11.1'
$ed1GlobalRoot = npm.cmd root --global
if ($LASTEXITCODE -ne 0 -or -not $ed1GlobalRoot) { throw '无法获取 npm 全局依赖目录' }
$ed1ManifestPath = Join-Path $ed1GlobalRoot 'abap-ai-workbench-mcp\package.json'
if (-not (Test-Path -LiteralPath $ed1ManifestPath -PathType Leaf)) {
    throw '当前 npm 全局目录找不到已安装的 MCP 包，请切回原有 Node.js/npm 环境'
}
npm.cmd install --global "abap-ai-workbench-mcp@$ed1ReleaseVersion"
if ($LASTEXITCODE -ne 0) { throw 'ED1 全局包升级失败' }

$ed1InstalledVersion = (Get-Content -LiteralPath $ed1ManifestPath -Raw | ConvertFrom-Json).version
if ($ed1InstalledVersion -ne $ed1ReleaseVersion) { throw "全局包版本不符：$ed1InstalledVersion" }
Write-Output "abap-ai-workbench-mcp@$ed1InstalledVersion"
```

### 重启并核对目标

沿用原有 ED1 条目启动 ZCode 并打开新会话。调用 `healthcheck` 核对会话标识、`configuredTarget` 中的客户端、profile 和角色。若有重启前的计划 ID，查询应返回 `PLAN_NOT_FOUND`。用 SAP 系统状态核对 SID 和 SP，用只读 `runQuery` 复核组件版本。

```abap
SELECT component, release FROM cvers WHERE component IN ( 'SAP_BASIS', 'S4CORE' )
```

**通过标准**为 ED1、client `200`、BASIS `751`、S4CORE `101`、SP2 与当前操作授权一致。组件或环境不符时停止写入验收。

## 2. 已有请求和大源码应用（P1、P4、P5、P8）

验证文件源码时，选取 MCP 进程可读的任意本地目录中的 UTF-8 文件，使用其绝对路径。验证 DEV 默认审批时，确认启动环境未显式设置 `SAP_MCP_CONFIRMATION_MODE`，且 `healthcheck` 返回 `codeChangeConfirmationMode=auto`、`codeChangeConfirmationSource=dev-default`。如为该用例调整了配置，重启 ZCode 后再检查。

在 SE09/SE10 确认一个可修改工作台请求及当前 SAP 用户的可修改开发任务。要验证旧版本 CTS 兼容分支，专用程序须已登记于该任务，且有效锁登记可读。准备约 4,044 行 UTF-8 源文件，保留可检查的首尾差异，先记录活动源码哈希。调用 focused 工具 `sap` 预览。

```json
{
  "action": "edit",
  "params": {
    "objectType": "PROGRAM",
    "objectName": "ZED1_MCP_TEST",
    "newSourcePath": "C:/SAP-ED1/source/zed1_mcp_test.abap",
    "transportRequest": "ED1K900001"
  }
}
```

| 步骤 | 预期 | 记录 |
|---|---|---|
| 文件预览与分页 | 返回计划、目标哈希和分页差异。标准 CTS 正常时使用 `ADT`，受支持的兼容分支返回 `CURRENT_USER_TASK` 和任务号。 | 耗时、`changePlanId`、`targetHash`、校验通道和各页差异摘要 |
| 不合格请求负例 | 使用一个不存在、不适用或已释放的请求做只读预览。拒绝生成计划。 | 错误阶段和诊断类别 |
| 同一会话执行 | 审阅后，由获准人员或其当前会话调用 `applyAbapChange`，传原 `changePlanId`。默认 DEV 源码应用无需表单。 | 审批方式、执行阶段和耗时 |
| 独立复查 | `getAbapChangeStatus` 返回 `APPLIED`。通过 ADT 或 `inspectAbapObject` 读回活动源码，确认内容与计划一致，并在 SE09/SE10 核对登记。兼容分支还应提供 `registrationReadback=CURRENT_USER_TASK_PROVEN`。 | 活动源码哈希、请求及任务、CTS 对象登记 |

可另做一次 `previewTransportCreation` 只读核对创建能力。ED1 报 `URI_MAPPING_MISSING` 时记录诊断，现场可通过 SE09/SE10 建请求。已有请求应独立用源码预览核验，兼容通道要求已有对象登记。

## 3. 定向激活（P7）

由获准人员用独立专用程序在 ADT 保存一个非激活版本。用创建该版本的同一 SAP 用户，在同一状态窗口执行以下步骤。

1. 在 ADT 确认程序处于非激活状态。调用 `previewObjectActivation`，传 `{"objectNames":["ZED1_MCP_TEST"],"objectType":"PROG/P"}`。预览应只包含该程序及 SAP 明确关联的合格引用。记录 `activationPlanId` 和对象引用中的类型、URI、`parentUri`、属主是否一致。
2. 如果 ADT 有该目标但 preview 返回 `no_inactive_objects`，保存预览诊断和同一时点的脱敏 `/sap/bc/adt/activation/inactiveobjects` XML。保留命名空间、层级、类型、父引用是否存在、删除标志及属主同异。缺少必要引用、属主未知或已变化的记录应被排除。
3. 获准人员在原会话调用 `applyObjectActivation`，传原 `activationPlanId`，按部署配置审批。`getObjectActivationStatus` 应显示 `SUCCEEDED` 与 `verification=inactive-feed-clear`。另在 ADT 读取活动源码，确认包含本次测试改动。
4. 可用独立测试计划验证漂移。预览后由现场人员先在 ADT 激活目标，再提交旧计划。预期 `STATE_DRIFT`，MCP 激活请求未派发。

## 4. PROG 导入和结果不明处理

先用 `previewRepositoryObjectImport` 检查最小 abapGit PROG 样本。保留原问题 ZIP 的输入形式、大小或 SHA-256、是否含 `.prog.abap`、目标包模式、首个失败阶段和脱敏诊断。对可传输的已有对象更新，核对任务证据和源码基线。需要实际应用时另用获准的专用对象和请求，并独立复查活动源码和 CTS 登记。该步骤用于判定原 `-32603` 是否来自 CTS 或其他阶段。

客户端等待超时后，先查原计划状态。遇到 `OUTCOME_UNKNOWN`、`REQUIRES_INSPECTION`，或重启后状态不可查时，先从 ADT 独立检查活动及非激活版本、对象锁和 CTS 登记。确认当前状态并决定恢复方式后才生成新计划。P6 已有透明表追加字段暂缓。

## 5. 现场记录

| 用例 | 结果（通过、失败或未执行） | 应附证据 |
|---|---|---|
| ED1 身份和新版会话 | 待执行 | 版本、SID、client、BASIS SP、profile、审批模式来源 |
| 已有请求与大源码完整链路 | 待执行 | CTS 通道、任务、阶段耗时、活动源码哈希和登记 |
| 独立新建请求预检 | 待执行 | 阶段、后端错误分类或预览结果 |
| P7 定向激活 | 待执行 | 非激活引用、确认结果、目标离开清单、活动源码读回 |
| PROG ZIP 回归 | 待执行 | 输入摘要、首个失败阶段或预览结果 |

提交现场记录前移除鉴权头、Cookie、凭据、私有地址、源码正文和本地绝对路径。保留脱敏后可关联的对象标识与阶段信息。
