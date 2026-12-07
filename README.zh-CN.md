[English](README.md) | [使用指南](docs/使用指南.md) | [交给 Agent 安装](docs/agent-setup-prompt.md)

# ABAP AI Workbench MCP

面向 SAP 开发、业务和运维的 ABAP 工作台。通过 MCP 搜索对象、读取源码和字典、排查运行问题，以及在 DEV 中预览和应用受控变更。

## 快速上手

1. 准备 Node.js 22.14+ 和已开通 ADT 权限的 SAP 账号。
2. 在本机私有 `.env` 文件中填 SAP 地址、三位 Client、账号、密码和实际环境角色。
3. 在 MCP 客户端添加启动命令 `npx -y abap-ai-workbench-mcp@0.12.0`，将 `SAP_MCP_ENV_FILE` 指向该文件的绝对路径。完整示例见 [Codex 和 ZCode 配置](docs/使用指南.md#客户端配置)。
4. 重启客户端，调用 `sapDoctor` 检查 ADT 连通，再用 `sap` 的 `help` 或 `search` 动作开始使用。

工具集默认 `focused`。日常查表可选 `business`，运行排查可选 `operations`。系统角色决定执行范围，QAS 和 PRD 只开放本地及只读操作。[工具集与系统角色](docs/使用指南.md#工具集与系统角色)

## 选择版本

- `0.12.0` 中采用服务端审批策略的 DEV 受控操作默认自动审批。需要人工确认时设置 `SAP_MCP_CONFIRMATION_MODE=native`。[GitHub Release](https://github.com/KylinYZ/abap-ai-workbench-mcp/releases/tag/v0.12.0)
- 默认加载 18 个开发工具。调试使用 `sapDebug`，质量检查、激活及传输通过 `sap` 的 `develop` 按需调用，其他常用分析使用 `sapAdvanced`。[配置差异](docs/使用指南.md#版本与配置差异)
- 一个入口连接多个 SAP 系统或 Client，使用 `SAP_MCP_CONFIG_FILE` 指向私有 TOML 文件。[多系统配置](docs/使用指南.md#多系统连接)

[旧版本迁移](docs/npm线上版本迁移指南.md) · [ED1 验证](docs/ED1验证手册.md) · [更新记录](CHANGELOG.md)

## 来源与许可

本项目基于 `mario-andreschak/mcp-abap-abap-adt-api` 二次开发，ADT 客户端内置于 `src/adt/`。项目使用 MIT 许可证并保留原作者署名。[上游仓库](https://github.com/mario-andreschak/mcp-abap-abap-adt-api) · [许可证](LICENSE) · [内置客户端许可](third-party/abap-adt-api/LICENSE)
