import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadMultiSystemConfig } from '../config/MultiSystemConfig';

const validConfiguration = `
[defaults]
language = "EN"
tool_profile = "focused"
log_level = "warn"
basis_release = 751
rfc_sysnr = "01"
adt_timeout_ms = 60000

[systems.ED1]
url = "https://ed1.example.internal:44300"
user = "DEV_USER"
client = "200"
role = "DEV"
password = "dev-secret"
allowed_hosts = ["ED1.example.internal"]
allowed_clients = ["200"]
audit_path = 'C:\\sap-mcp-audit\\ed1'
confirmation_mode = "auto"

[systems.qas]
url = "https://qas.example.internal:44300/"
user = "QAS_USER"
client = "300"
role = "QAS"
password = "qas-secret"
allowed_namespaces = ["Z"]
`;

function temporaryConfig(contents: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sap-multi-system-')), 'sap-mcp.toml');
  fs.writeFileSync(file, contents);
  return file;
}

function systemById(id: string) {
  const config = loadMultiSystemConfig(temporaryConfig(validConfiguration));
  const system = config.systems.get(id);
  expect(system).toBeDefined();
  return system!;
}

describe('multi-system SAP MCP configuration', () => {
  it('merges defaults with per-system overrides and creates isolated environments', () => {
    const ed1 = systemById('ed1');
    expect(ed1.id).toBe('ed1');
    expect(ed1.client).toBe('200');
    expect(ed1.role).toBe('DEV');
    expect(ed1.profile).toBe('development-workbench');
    expect(ed1.environment.SAP_URL).toBe('https://ed1.example.internal:44300');
    expect(ed1.environment.SAP_LANGUAGE).toBe('EN');
    expect(ed1.environment.SAP_CLIENT).toBe('200');
    expect(ed1.environment.SAP_MCP_SYSTEM_ROLE).toBe('DEV');
    expect(ed1.environment.SAP_MCP_TOOL_PROFILE).toBe('focused');
    expect(ed1.environment.SAP_MCP_ALLOWED_NAMESPACES).toBeUndefined();
    expect(ed1.environment.SAP_MCP_ADT_TIMEOUT_MS).toBe('60000');
    expect(ed1.environment.SAP_MCP_CONFIRMATION_MODE).toBe('auto');
    expect(ed1.environment.SAP_PASSWORD).toBe('dev-secret');
    expect(ed1.environment.SAP_MCP_BASIS_RELEASE).toBe('751');
    expect(ed1.environment.RFC_SYSNR).toBe('01');
    expect(ed1.environment.SAP_MCP_AUDIT_PATH).toBe(path.resolve('C:\\sap-mcp-audit\\ed1'));

    const qas = systemById('qas');
    expect(qas.profile).toBe('development-workbench');
    expect(qas.environment.SAP_CLIENT).toBe('300');
    expect(qas.environment.SAP_PASSWORD).toBe('qas-secret');
    expect(qas.environment.SAP_MCP_CREDENTIAL_COMMAND).toBeUndefined();
    expect(qas.environment.SAP_MCP_ALLOWED_NAMESPACES).toBe('Z');
    expect(qas.environment.SAP_MCP_AUDIT_PATH).toBeUndefined();
    expect(qas.environment.SAP_MCP_ALLOWED_HOSTS).toBeUndefined();
    expect(qas.environment.SAP_MCP_ALLOWED_CLIENTS).toBeUndefined();
  });

  it('passes the selected profile to the worker environment', () => {
    const config = loadMultiSystemConfig(temporaryConfig(`
[systems.business]
url = "https://business.example.internal:44300"
user = "BUSINESS_USER"
client = "100"
role = "QAS"
tool_profile = "business"
password = "qas-secret"
`));
    const system = config.systems.get('business')!;
    expect(system.environment.SAP_MCP_TOOL_PROFILE).toBe('business-readonly');
  });

  it('normalizes system aliases and rejects case-only duplicates', () => {
    const config = loadMultiSystemConfig(temporaryConfig(validConfiguration));
    expect([...config.systems.keys()]).toEqual(['ed1', 'qas']);

    const duplicated = `
[defaults]
allowed_namespaces = ["Z"]

[systems.ed1]
url = "https://ed1.example.internal"
user = "U1"
client = "100"
role = "DEV"
password = "one"
allowed_hosts = ["ed1.example.internal"]
allowed_clients = ["100"]
audit_path = "./audit-ed1"

[systems.Ed1]
url = "https://ed1.example.internal"
user = "U2"
client = "100"
role = "DEV"
password = "two"
allowed_hosts = ["ed1.example.internal"]
allowed_clients = ["100"]
audit_path = "./audit-ed2"
`;
    expect(() => loadMultiSystemConfig(temporaryConfig(duplicated)))
      .toThrow('system aliases differ only by case or spacing');
  });

  it('rejects unknown fields, malformed values, and credential conflicts without exposing secrets', () => {
    const unknownField = validConfiguration.replace('audit_path', 'unknown_field = "x"\naudit_path');
    expect(() => loadMultiSystemConfig(temporaryConfig(unknownField)))
      .toThrow('systems.ed1.unknown_field: unsupported field');

    const invalidClient = validConfiguration.replace('client = "300"', 'client = "30"');
    expect(() => loadMultiSystemConfig(temporaryConfig(invalidClient)))
      .toThrow('systems.qas.client: must be a three-digit SAP client');

    const conflictingCredential = validConfiguration
      .replace('password = "qas-secret"', 'password = "qas-secret"\ncredential_command = "C:\\\\Program Files\\\\secrets.exe"\ncredential_target = "qas"');
    try {
      loadMultiSystemConfig(temporaryConfig(conflictingCredential));
      throw new Error('expected configuration validation to fail');
    } catch (error) {
      expect(error instanceof Error && error.message).toContain('exactly one credential source');
      expect(error instanceof Error && error.message).not.toContain('another-secret');
      expect(error instanceof Error && error.message).not.toContain('dev-secret');
    }

    const missingCredential = validConfiguration.replace('password = "dev-secret"\n', '');
    expect(() => loadMultiSystemConfig(temporaryConfig(missingCredential)))
      .toThrow('exactly one credential source is required');
  });

  it('rejects invalid confirmation modes and cross-role auto approval', () => {
    const qasAuto = validConfiguration.replace(
      'password = "qas-secret"',
      'password = "qas-secret"\nconfirmation_mode = "auto"'
    );
    expect(() => loadMultiSystemConfig(temporaryConfig(qasAuto)))
      .toThrow('systems.qas.confirmation_mode: auto requires role DEV');

    const invalidMode = validConfiguration.replace(
      'confirmation_mode = "auto"',
      'confirmation_mode = "yes"'
    );
    expect(() => loadMultiSystemConfig(temporaryConfig(invalidMode)))
      .toThrow('systems.ed1.confirmation_mode: must be native or auto');
  });

  it('supports a configuration without defaults and optional namespaces', () => {
    const noDefaults = validConfiguration.replace(/\[defaults\][\s\S]*?(?=\n\[systems\.)/, '');
    const config = loadMultiSystemConfig(temporaryConfig(noDefaults));
    expect(config.systems.get('ed1')?.environment.SAP_MCP_ADT_TIMEOUT_MS).toBeUndefined();
    expect(config.systems.get('qas')?.environment.SAP_MCP_ALLOWED_NAMESPACES).toBe('Z');

    const noCredentialSource = noDefaults.replace('password = "dev-secret"\n', '');
    expect(() => loadMultiSystemConfig(temporaryConfig(noCredentialSource)))
      .toThrow('exactly one credential source is required');
  });

  it('supports UTF-8 BOM and reports unreadable files safely', () => {
    const file = temporaryConfig(validConfiguration);
    fs.writeFileSync(file, `\ufeff${validConfiguration}`);
    const config = loadMultiSystemConfig(file);
    expect(config.systems.size).toBe(2);

    expect(() => loadMultiSystemConfig(path.join(file, 'missing.toml')))
      .toThrow(/Unable to read SAP MCP configuration/);
  });

  it('maps typed settings to the selected system and validates resulting limits', () => {
    const file = temporaryConfig(validConfiguration.replace('adt_timeout_ms = 60000', `adt_timeout_ms = 60000
stateless_reads = true
allowed_debug_users = ["DEV_USER", "SECOND_USER"]
plan_ttl_seconds = 1200
json_pretty = true`).replace('confirmation_mode = "auto"', `confirmation_mode = "auto"
stateless_reads = false
emit_structured_content = false`));
    const { systems } = loadMultiSystemConfig(file);
    expect(systems.get('ed1')?.environment).toMatchObject({
      SAP_MCP_STATELESS_READS: 'false', SAP_MCP_ALLOWED_DEBUG_USERS: 'DEV_USER,SECOND_USER',
      SAP_MCP_CHANGE_PLAN_TTL_SECONDS: '1200', SAP_MCP_JSON_PRETTY: 'true',
      SAP_MCP_EMIT_STRUCTURED_CONTENT: 'false'
    });
    expect(systems.get('qas')?.environment.SAP_MCP_STATELESS_READS).toBe('true');
    expect(() => loadMultiSystemConfig(temporaryConfig(validConfiguration.replace('60000', '4000'))))
      .toThrow(/expected an integer from 5000 to 600000/);
  });

  it('accepts a credential helper pair and rejects legacy password environment references', () => {
    const withHelper = validConfiguration.replace('password = "dev-secret"', [
      `credential_command = ${JSON.stringify(process.execPath)}`,
      'credential_target = "dev-target"',
      'require_external_credential = true'
    ].join('\n'));
    expect(loadMultiSystemConfig(temporaryConfig(withHelper)).systems.get('ed1')?.environment).toMatchObject({
      SAP_MCP_CREDENTIAL_COMMAND: process.execPath, SAP_MCP_CREDENTIAL_TARGET: 'dev-target',
      SAP_MCP_REQUIRE_EXTERNAL_CREDENTIAL: 'true'
    });
    expect(() => loadMultiSystemConfig(temporaryConfig(validConfiguration.replace('password = "dev-secret"',
      'password_env = "OLD_DEV_PASSWORD"')))).toThrow('password_env: unsupported field');
  });
});
