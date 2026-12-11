# 迁移 SAP MCP 连接配置到 TOML

以下步骤适用于 `0.14.0`。继续运行 `0.13.5` 或更早的版本时，请沿用对应版本的配置方式。[0.13.5 源码和文档](https://github.com/KylinYZ/abap-ai-workbench-mcp/tree/v0.13.5)

1. 备份 MCP 客户端条目和当前连接文件。将模板复制到仓库外的私有目录。每个现有 SAP 系统和 Client 写入一个 `[systems.<别名>]`。可把共同参数放在 `[defaults]`，每个目标可覆盖适用的默认值。[TOML 模板](../sap-mcp.toml.example)
2. 按下表迁移现有参数。三位 Client 保留引号，布尔值和整数按 TOML 类型填写，白名单用字符串数组。Windows 路径用单引号时，反斜杠直接写一次。相对 `audit_path` 以 TOML 文件所在目录为基准。
3. 把客户端启动命令改为 `npx -y abap-ai-workbench-mcp@0.14.0 --config <TOML绝对路径>`。删除旧客户端条目的 SAP 环境变量设置，完整退出并重启客户端。[Codex 和 ZCode 示例](使用指南.md#客户端配置)
4. 用 `healthcheck` 核对目标、角色、Client、工具集、审批和会话。多系统先调用 `listSapSystems`，再把目标别名作为 `system` 传给健康检查及后续工具。最后用 `sapDoctor` 检查连通性。切换失败时，恢复已备份的启动条目并重新启动旧版本。

| 原参数 | TOML 写法 |
| --- | --- |
| `SAP_URL` / `SAP_USER` / `SAP_CLIENT` / `SAP_MCP_SYSTEM_ROLE` | `url` / `user` / `client` / `role` |
| `SAP_PASSWORD` 或旧 TOML 的 `password_env` | 将密码存入私有 `password`，或使用凭据工具 |
| `SAP_MCP_CREDENTIAL_COMMAND` / `SAP_MCP_CREDENTIAL_TARGET` | `credential_command` / `credential_target` |
| `SAP_LANGUAGE` / `RFC_SYSNR` | `language` / `rfc_sysnr` |
| `SAP_MCP_ALLOWED_HOSTS` / `SAP_MCP_ALLOWED_CLIENTS` / `SAP_MCP_ALLOWED_NAMESPACES` / `SAP_MCP_ALLOWED_DEBUG_USERS` | `allowed_hosts` / `allowed_clients` / `allowed_namespaces` / `allowed_debug_users` |
| `SAP_MCP_CHANGE_PLAN_TTL_SECONDS` | `plan_ttl_seconds` |
| 其他实时设置，如 `SAP_MCP_TOOL_PROFILE`、`SAP_MCP_CONFIRMATION_MODE`、`SAP_MCP_BASIS_RELEASE`、`SAP_MCP_ADT_TIMEOUT_MS` 等 | 去掉 `SAP_MCP_` 前缀并改用小写，例如 `tool_profile`、`confirmation_mode`、`basis_release`、`adt_timeout_ms`。旧 TOML 的大写限额键也按此转换 |

## 历史步骤（迁移到 `0.13.2`）

目标版本为 `0.13.2`。保留现有连接配置。DEV 未显式设置 `SAP_MCP_CONFIRMATION_MODE` 时，采用服务端审批策略的受控操作默认 auto。需要继续手工审批时，在原私有环境文件中显式设为 `native`。[npm 版本列表](https://www.npmjs.com/package/abap-ai-workbench-mcp?activeTab=versions)

## 迁移原则

1. 使用固定版本的 `abap-ai-workbench-mcp`。
2. 保留现有别名、`SAP_MCP_ENV_FILE`、Profile、System Role、白名单、审计目录和资源限制。
3. 验证新版本前保留旧本地安装，不执行 SAP 写入、调试控制、质量检查或发布。
4. 不在命令输出、聊天或截图中暴露环境文件、密码或令牌。

新安装推荐使用角色入口 `focused`/`developer`、`business`、`operations`、`expert`。需要完整独立开发工具目录的旧脚本可沿用 `development-workbench`。旧 profile 名称继续兼容。角色入口的完整说明见 [`产品定位`](产品定位.md)。

## 配置替换

先识别实际生效的 MCP 配置和旧启动方式（本地 `dist/index.js`、`.tgz`、`npm link` 或旧包）。只替换 `command` 与 `args`。

Codex TOML：

```toml
[mcp_servers.sap-dev]
enabled = true
startup_timeout_sec = 120
command = 'C:\Program Files\nodejs\npx.cmd'
args = ['-y', 'abap-ai-workbench-mcp@0.13.2']

[mcp_servers.sap-dev.env]
SAP_MCP_ENV_FILE = 'D:\sap-mcp-config\sap-dev.env'
```

JSON/JSONC：

```json
{
  "mcpServers": {
    "sap-dev": {
      "command": "npx",
      "args": ["-y", "abap-ai-workbench-mcp@0.13.2"],
      "env": { "SAP_MCP_ENV_FILE": "D:\\sap-mcp-config\\sap-dev.env" }
    }
  }
}
```

多环境或多 Profile 别名可逐个替换启动参数，也可按[多系统连接](使用指南.md#多系统连接)迁移到一个 MCP 入口。保留实际环境角色。

使用本地 `.tgz` 时，在 `args` 中用下载文件的绝对路径替换包名和版本。ED1 已安装全局包的工作站按 [ED1 验证手册](ED1验证手册.md) 原位升级。

## 只读验证

联网前可确认本机工具路径：

```powershell
where.exe node
where.exe npm
where.exe npx
```

需要访问 npm 时验证目标包：

```powershell
npm view abap-ai-workbench-mcp@0.13.2 version
npm view abap-ai-workbench-mcp@0.13.2 bin
```

预期版本为 `0.13.2`，bin 为 `abap-ai-workbench-mcp`。若解析失败，可使用同版 `.tgz` 并保留旧配置备份。

修改后完整退出并重启 MCP 客户端，然后按顺序确认：进程启动、工具列表加载、Profile 工具数、`healthcheck` 身份（如可用）和一次最小只读调用。

当前工具数基线与 `ToolCatalogIntegrity.test.ts` 对齐：

| Profile | 工具数 |
| --- | ---: |
| `focused`（DEV） | 18 |
| `safe` | 7 |
| `development` | 211 |
| `diagnostic-readonly` | 149 |
| `legacy-full` | 220 |
| `development-workbench` | 188 |
| `business-readonly` | 18 |
| `operations-readonly` | 58 |

## 回退与清理

如果包无法解析、进程不能启动、工具数或身份不一致，完整退出客户端，恢复备份配置并重启。只有新版本验证成功后，才可处理旧全局安装；本地目录和 `.tgz` 不自动删除，先报告路径并等待用户决定。

迁移完成的最低条件：固定包可解析、环境文件仍被引用、别名/Profile/Role 不变、重启后工具数正确、只读调用成功，且未执行未授权 SAP 写操作。配置迁移不等于生产部署或真实 SAP 写入验证。
