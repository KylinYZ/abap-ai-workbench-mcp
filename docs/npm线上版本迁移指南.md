# 迁移 SAP MCP 连接配置到 TOML

从 `0.14.0` 或 `0.15.0` 升级到 `0.16.0` 时，保留现有 TOML 和启动方式，更新软件包后完整重启客户端即可。以下迁移步骤适用于从 `0.13.5` 或更早版本升级的用户。[0.13.5 源码和文档](https://github.com/KylinYZ/abap-ai-workbench-mcp/tree/v0.13.5)

1. 备份 MCP 客户端条目和当前连接文件。将模板复制到仓库外的私有目录。每个现有 SAP 系统和 Client 写入一个 `[systems.<别名>]`。可把共同参数放在 `[defaults]`，每个目标可覆盖适用的默认值。[TOML 模板](../sap-mcp.toml.example)
2. 按下表迁移现有参数。三位 Client 保留引号，布尔值和整数按 TOML 类型填写，白名单用字符串数组。Windows 路径用单引号时，反斜杠直接写一次。相对 `audit_path` 以 TOML 文件所在目录为基准。
3. 保留原启动入口，追加 `--config <TOML绝对路径>`。使用 npx 时示例为 `npx -y abap-ai-workbench-mcp@0.16.0 --config <TOML绝对路径>`。删除旧客户端条目的 SAP 环境变量设置，完整退出并重启客户端。[Codex 和 ZCode 示例](使用指南.md#客户端配置)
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
