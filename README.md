[简体中文](README.zh-CN.md) | [Usage guide (中文)](docs/使用指南.md) | [Agent setup](docs/agent-setup-prompt.md)

# ABAP AI Workbench MCP

An ABAP workbench for SAP developers, consultants, and operations teams. Use MCP to find objects, read source and dictionary definitions, diagnose runtime issues, and preview and apply controlled changes in DEV.

## Quick start

1. Use Node.js 22.14+ and an SAP account with ADT access.
2. Copy `sap-mcp.toml.example` to a private TOML file and fill in the SAP URL, three-digit client, username, password or credential command, and actual system role.
3. Build the current checkout with `npm ci` and `npm run build`. Configure the client to run `node <absolute-dist/index.js> --config <absolute-toml-path>`. TOML-only startup is part of the unreleased build. [Codex and ZCode examples](docs/使用指南.md#客户端配置)
4. Restart the client, run `sapDoctor` to check ADT connectivity, then try `sap` with `action=help` or `action=search`.

The default tool profile is `focused`. Use `business` for dictionary and data work or `operations` for runtime diagnostics. The system role governs execution permissions. QAS and PRD allow local and read-only operations. [Profiles and roles](docs/使用指南.md#工具集与系统角色)

## Versions

- DEV operations that use the server approval policy default to automatic approval. To require manual confirmation, set `confirmation_mode = "native"` in the target table.
- The default focused profile loads 18 DEV tools. Use `sapDebug` for debugging, `sap` with `action=develop` for quality checks, activation and transport tasks, and `sapAdvanced` for additional reads. [Configuration differences](docs/使用指南.md#版本与配置差异)
- To connect multiple SAP systems or clients through one MCP entry, use the same `--config` option with multiple `[systems.<alias>]` tables. [Multi-system setup](docs/使用指南.md#多系统连接)

[Migration guide](docs/npm线上版本迁移指南.md) · [ED1 verification](docs/ED1验证手册.md) · [Changelog](CHANGELOG.md)

## Attribution and license

This project is based on `mario-andreschak/mcp-abap-abap-adt-api` and embeds the ADT client in `src/adt/`. It is released under the MIT license with attribution to the upstream authors. [Upstream](https://github.com/mario-andreschak/mcp-abap-abap-adt-api) · [Project license](LICENSE) · [Embedded client license](third-party/abap-adt-api/LICENSE)
