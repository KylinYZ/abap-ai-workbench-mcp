# 交给 Agent 安装 ABAP AI Workbench MCP

解压安装资料，或准备好本仓库检出目录。替换下面的路径，把提示词和执行清单一起发给本地 Agent。[使用指南](使用指南.md)

```text
安装资料目录为 D:/SAP-AI/安装资料。请按执行清单安装 MCP 和 sap-abap-workbench、sap-ai-delivery 两套 Skill。优先复用现有 MCP 条目和私有连接文件。缺少 SAP 连接信息时一次列齐，真实密码由我在本机填写。先完成本地安装，连接准备好后仅做只读验证。
使用指南位于本机仓库的 docs/使用指南.md。没有仓库时，请参考 https://github.com/KylinYZ/abap-ai-workbench-mcp/blob/main/docs/使用指南.md 。
```

## Agent 执行清单

1. 核对 Node.js 至少为 `22.14.0`，识别当前客户端和现有 MCP 条目。按指南安装 `abap-ai-workbench-mcp@0.16.0`，已有安装保留原启动方式，使用 `--config` 指定 TOML 文件。
2. 备份并合并客户端配置。单系统和多系统都使用私有 TOML，并在 MCP 启动参数中传 `--config` 和 TOML 绝对路径。所有 SAP、审批、白名单、超时和会话参数写入同一份 TOML。保留用户现有的角色、审批、白名单和超时设置。两套 Skill 复制到客户端可发现的位置，Codex 默认用 `~/.agents/skills/`，若用户指定项目范围则用项目下的 `.agents/skills/`。已有同名且内容不同的 Skill 时，保留现有版本并报告冲突。用户需要 `abap-docs` 时，使用获准的地址单独接入。
3. 复用用户指定的私有连接文件。新建时一次收集 SAP 地址、三位 Client、账号和实际环境角色，请用户在本机填密码或复用已批准的凭据提供器。只读安装可按工作内容选 `business` 或 `operations`。需保留 DEV 人工确认时显式设置 `native`。有缺项时报告文件位置和待填字段，终端、聊天和 Git 中不显示密码。
4. 核对配置可解析，确认条目和两套 Skill 已登记。重启客户端后，调用 `healthcheck` 核对目标与审批。多系统先用 `listSapSystems` 确认别名，后续调用传同一个 `system`。等用户提供获准目标并准备好凭据，再调用 `sapDoctor`，并搜索一个用户批准的对象。分别汇报安装版本、配置与 Skill 位置、重启状态及只读连通结果。
