import fs from 'fs';
import path from 'path';
import { parse } from 'smol-toml';
import { SafetyPolicy, parseToolProfile } from '../safe/SafetyPolicy.js';
import { normalizeReleaseNumber } from './SapReleaseCapability.js';
import { PUBLIC_GUARDRAIL_FIELDS, RuntimeGuardrails } from './RuntimeGuardrails.js';
import { usesCompactToolCatalog } from './ToolProfiles.js';
import { sm21ConfigFromEnvironment } from '../sm21/config.js';

export interface SapSystemConfig {
  id: string;
  client: string;
  role: string;
  profile: string;
  environment: NodeJS.ProcessEnv;
}

export interface MultiSystemConfig {
  systems: ReadonlyMap<string, SapSystemConfig>;
}

type Environment = NodeJS.ProcessEnv;
type ConfigurationTable = Record<string, unknown>;

const BOOLEAN_FIELDS = {
  session_recovery: 'SAP_MCP_SESSION_RECOVERY',
  stateless_reads: 'SAP_MCP_STATELESS_READS',
  require_external_credential: 'SAP_MCP_REQUIRE_EXTERNAL_CREDENTIAL',
  json_pretty: 'SAP_MCP_JSON_PRETTY',
  emit_structured_content: 'SAP_MCP_EMIT_STRUCTURED_CONTENT',
  allow_text_confirmation: 'SAP_MCP_ALLOW_TEXT_CONFIRMATION'
};
const INTEGER_FIELDS = {
  plan_ttl_seconds: 'SAP_MCP_CHANGE_PLAN_TTL_SECONDS',
  debug_auth_ttl_seconds: 'SAP_MCP_DEBUG_AUTH_TTL_SECONDS',
  sm21_max_window_hours: 'SAP_MCP_SM21_MAX_WINDOW_HOURS',
  sm21_default_page_size: 'SAP_MCP_SM21_DEFAULT_PAGE_SIZE',
  sm21_max_page_size: 'SAP_MCP_SM21_MAX_PAGE_SIZE',
  max_concurrent_tools: 'SAP_MCP_MAX_CONCURRENT_TOOLS',
  max_read_concurrent_tools: 'SAP_MCP_MAX_READ_CONCURRENT_TOOLS',
  max_queued_tools: 'SAP_MCP_MAX_QUEUED_TOOLS',
  source_cache_max_entries: 'SAP_MCP_SOURCE_CACHE_MAX_ENTRIES',
  source_cache_max_item_bytes: 'SAP_MCP_SOURCE_CACHE_MAX_ITEM_BYTES',
  source_cache_max_total_bytes: 'SAP_MCP_SOURCE_CACHE_MAX_TOTAL_BYTES',
  source_cache_ttl_seconds: 'SAP_MCP_SOURCE_CACHE_TTL_SECONDS',
  change_plan_max_entries: 'SAP_MCP_CHANGE_PLAN_MAX_ENTRIES',
  rollback_failed_retention_seconds: 'SAP_MCP_ROLLBACK_FAILED_RETENTION_SECONDS',
  ...Object.fromEntries(Object.keys(PUBLIC_GUARDRAIL_FIELDS).map(key => [key.slice(8).toLowerCase(), key]))
};
const SHARED_FIELDS = new Set([
  'language', 'tool_profile', 'log_level', 'allowed_namespaces', 'basis_release', 'rfc_sysnr',
  'confirmation_provider', 'allowed_debug_users', 'sm21_timezone',
  ...Object.keys(BOOLEAN_FIELDS), ...Object.keys(INTEGER_FIELDS)
]);
const SYSTEM_ONLY_FIELDS = [
  'url', 'user', 'client', 'role', 'allowed_hosts', 'allowed_clients', 'audit_path',
  'password', 'credential_command', 'credential_target', 'confirmation_mode'
];

export function loadMultiSystemConfig(filePath: string): MultiSystemConfig {
  const file = path.resolve(filePath);
  const source = readUtf8File(file);
  let document: ConfigurationTable;
  try {
    document = parse(source) as ConfigurationTable;
  } catch {
    throw configError(file, 'document', 'valid TOML syntax is required.');
  }
  validateTopLevelFields(document, file);

  const defaults = document.defaults === undefined
    ? {}
    : validateTable(document.defaults, SHARED_FIELDS, file, 'defaults');
  const defaultsEnvironment = sharedEnvironment(defaults, file, 'defaults');

  const rawSystems = requireTable(document.systems, file, 'systems');
  const systems = new Map<string, SapSystemConfig>();
  for (const [rawId, rawValue] of Object.entries(rawSystems)) {
    const id = normalizeSystemId(rawId, file);
    if (systems.has(id)) {
      throw configError(file, `systems.${rawId}`, 'system aliases differ only by case or spacing.');
    }

    const system = requireTable(rawValue, file, `systems.${rawId}`);
    validateTableFields(system, [...SYSTEM_ONLY_FIELDS, ...SHARED_FIELDS], file, `systems.${id}`);
    const merged = { ...defaults, ...system };
    const environment = systemEnvironment(system, merged, defaultsEnvironment, path.dirname(file), file, id);
    const url = parseSystemUrl(requireString(merged, 'url', file, `systems.${id}.url`), file, id);
    const host = url.hostname.toLowerCase();
    validateOptionalAllowedHosts(merged, host, file, id);

    const client = requireString(merged, 'client', file, `systems.${id}.client`);
    if (!/^\d{3}$/.test(client)) throw configError(file, `systems.${id}.client`, 'must be a three-digit SAP client.');
    validateOptionalAllowedClients(merged, client, file, id);

    const role = requireString(merged, 'role', file, `systems.${id}.role`).toUpperCase();
    if (!['DEV', 'QAS', 'PRD'].includes(role)) {
      throw configError(file, `systems.${id}.role`, 'must be DEV, QAS, or PRD.');
    }
    const profile = configureProfile(merged, environment, file, id);
    try {
      RuntimeGuardrails.fromEnvironment(environment);
      SafetyPolicy.fromEnvironment(environment);
      sm21ConfigFromEnvironment(environment);
    } catch (error) {
      throw configError(file, `systems.${id}`, toErrorMessage(error));
    }
    validateCredential(system, environment, file, id);

    systems.set(id, {
      id,
      client,
      role,
      profile,
      environment
    });
  }
  if (systems.size === 0) throw configError(file, 'systems', 'at least one system is required.');

  return { systems };
}

function readUtf8File(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    throw new Error(`Unable to read SAP MCP configuration ${file}.`);
  }
}

function sharedEnvironment(source: ConfigurationTable, file: string, section: string): Environment {
  const environment: Environment = {};
  for (const [key, envName] of Object.entries(BOOLEAN_FIELDS)) {
    const value = source[key];
    if (value === undefined) continue;
    // Earlier TOML configurations accepted string booleans for this field.
    if (key === 'allow_text_confirmation' && (value === 'true' || value === 'false')) {
      environment[envName] = value;
      continue;
    }
    if (typeof value !== 'boolean') throw configError(file, `${section}.${key}`, 'must be a boolean.');
    environment[envName] = String(value);
  }
  for (const [key, envName] of Object.entries(INTEGER_FIELDS)) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw configError(file, `${section}.${key}`, 'must be an integer.');
    }
    environment[envName] = String(value);
  }
  if (source.language !== undefined) environment.SAP_LANGUAGE = normalizeLanguage(source.language, file, `${section}.language`);
  if (source.log_level !== undefined) environment.SAP_MCP_LOG_LEVEL = normalizeLogLevel(source.log_level, file, `${section}.log_level`);
  if (source.allowed_namespaces !== undefined) environment.SAP_MCP_ALLOWED_NAMESPACES = normalizeNamespaces(source.allowed_namespaces, file, `${section}.allowed_namespaces`).join(',');
  if (source.allowed_debug_users !== undefined) environment.SAP_MCP_ALLOWED_DEBUG_USERS = normalizeStringList(source.allowed_debug_users, file, `${section}.allowed_debug_users`, 'SAP users').join(',');
  if (source.basis_release !== undefined) environment.SAP_MCP_BASIS_RELEASE = normalizeBasisRelease(source.basis_release, file, `${section}.basis_release`);
  if (source.rfc_sysnr !== undefined) environment.RFC_SYSNR = normalizeRfcSysnr(source.rfc_sysnr, file, `${section}.rfc_sysnr`);
  if (source.sm21_timezone !== undefined) environment.SAP_MCP_SM21_TIMEZONE = requiredConfigString(source.sm21_timezone, file, `${section}.sm21_timezone`);
  if (source.confirmation_provider !== undefined) {
    const provider = requiredConfigString(source.confirmation_provider, file, `${section}.confirmation_provider`);
    if (!['auto', 'mcp-app', 'windows-native', 'mcp-form'].includes(provider)) {
      throw configError(file, `${section}.confirmation_provider`, 'must be auto, mcp-app, windows-native, or mcp-form.');
    }
    environment.SAP_MCP_CONFIRMATION_PROVIDER = provider;
  }
  return environment;
}

function systemEnvironment(
  system: ConfigurationTable,
  merged: ConfigurationTable,
  defaultsEnvironment: Environment,
  configurationDirectory: string,
  file: string,
  id: string
): Environment {
  const environment = { ...defaultsEnvironment, ...sharedEnvironment(system, file, `systems.${id}`) };
  environment.SAP_URL = requireString(merged, 'url', file, `systems.${id}.url`);
  environment.SAP_USER = requireString(merged, 'user', file, `systems.${id}.user`);
  environment.SAP_CLIENT = requireString(merged, 'client', file, `systems.${id}.client`);
  environment.SAP_MCP_SYSTEM_ROLE = requireString(merged, 'role', file, `systems.${id}.role`).toUpperCase();
  if (merged.allowed_hosts !== undefined) {
    environment.SAP_MCP_ALLOWED_HOSTS = normalizeStringList(
      merged.allowed_hosts,
      file,
      `systems.${id}.allowed_hosts`,
      'host names'
    ).join(',');
  }
  if (merged.allowed_clients !== undefined) {
    environment.SAP_MCP_ALLOWED_CLIENTS = normalizeStringList(
      merged.allowed_clients,
      file,
      `systems.${id}.allowed_clients`,
      'SAP clients'
    ).join(',');
  }
  if (merged.audit_path !== undefined) {
    environment.SAP_MCP_AUDIT_PATH = path.resolve(configurationDirectory, requiredConfigString(
      merged.audit_path,
      file,
      `systems.${id}.audit_path`
    ));
  }

  for (const [key, value] of Object.entries(credentialEnvironment(system, file, id))) {
    environment[key] = value;
  }
  if (merged.confirmation_mode !== undefined) {
    const mode = requiredConfigString(merged.confirmation_mode, file, `systems.${id}.confirmation_mode`);
    if (!['native', 'auto'].includes(mode)) {
      throw configError(file, `systems.${id}.confirmation_mode`, 'must be native or auto.');
    }
    if (mode === 'auto' && environment.SAP_MCP_SYSTEM_ROLE !== 'DEV') {
      throw configError(file, `systems.${id}.confirmation_mode`, 'auto requires role DEV.');
    }
    environment.SAP_MCP_CONFIRMATION_MODE = mode;
  }
  return environment;
}

function credentialEnvironment(system: ConfigurationTable, file: string, id: string): Environment {
  const environment: Environment = {};
  if (system.password !== undefined) {
    environment.SAP_PASSWORD = requiredConfigString(system.password, file, `systems.${id}.password`);
  }
  if (system.credential_command !== undefined) {
    const command = requiredConfigString(system.credential_command, file, `systems.${id}.credential_command`);
    if (!path.isAbsolute(command)) {
      throw configError(file, `systems.${id}.credential_command`, 'must be an absolute executable path.');
    }
    environment.SAP_MCP_CREDENTIAL_COMMAND = command;
  }
  if (system.credential_target !== undefined) {
    environment.SAP_MCP_CREDENTIAL_TARGET = requiredConfigString(
      system.credential_target,
      file,
      `systems.${id}.credential_target`
    );
  }
  return environment;
}

function validateCredential(system: ConfigurationTable, environment: Environment, file: string, id: string): void {
  const hasPassword = system.password !== undefined;
  const hasCommand = system.credential_command !== undefined;
  const hasTarget = system.credential_target !== undefined;
  if (hasCommand !== hasTarget) {
    throw configError(file, `systems.${id}`, 'credential_command and credential_target must be configured together.');
  }
  if (hasPassword === hasCommand) {
    throw configError(file, `systems.${id}`, 'exactly one credential source is required: password or credential_command with credential_target.');
  }
  if (environment.SAP_MCP_REQUIRE_EXTERNAL_CREDENTIAL === 'true' && !hasCommand) {
    throw configError(file, `systems.${id}`, 'require_external_credential requires credential_command and credential_target.');
  }
}

function validateOptionalAllowedHosts(merged: ConfigurationTable, host: string, file: string, id: string): void {
  if (merged.allowed_hosts === undefined) return;
  const allowedHosts = normalizeStringList(merged.allowed_hosts, file, `systems.${id}.allowed_hosts`, 'host names')
    .map(value => value.toLowerCase());
  if (!allowedHosts.includes(host)) {
    throw configError(file, `systems.${id}.allowed_hosts`, `must include the configured URL host '${host}'.`);
  }
}

function validateOptionalAllowedClients(merged: ConfigurationTable, client: string, file: string, id: string): void {
  if (merged.allowed_clients === undefined) return;
  const allowedClients = normalizeStringList(merged.allowed_clients, file, `systems.${id}.allowed_clients`, 'SAP clients');
  if (!allowedClients.includes(client)) {
    throw configError(file, `systems.${id}.allowed_clients`, `must include client '${client}'.`);
  }
}

function configureProfile(merged: ConfigurationTable, environment: Environment, file: string, id: string): string {
  const raw = merged.tool_profile === undefined
    ? 'focused'
    : requiredConfigString(merged.tool_profile, file, `systems.${id}.tool_profile`);
  try {
    const profile = parseToolProfile(raw);
    environment.SAP_MCP_TOOL_PROFILE = usesCompactToolCatalog(raw) ? 'focused' : profile;
    return profile;
  } catch (error) {
    throw new Error(
      `Invalid SAP MCP configuration ${file}: systems.${id}.tool_profile: ${toErrorMessage(error)}.`
    );
  }
}

function validateTopLevelFields(document: ConfigurationTable, file: string): void {
  for (const key of Object.keys(document)) {
    if (key !== 'defaults' && key !== 'systems') {
      throw configError(file, key, 'only defaults and systems tables are allowed.');
    }
  }
  if (document.systems === undefined) throw configError(file, 'systems', 'a systems table is required.');
}

function validateTable(value: unknown, allowed: ReadonlySet<string>, file: string, section: string): ConfigurationTable {
  const table = requireTable(value, file, section);
  validateTableFields(table, allowed, file, section);
  return table;
}

function validateTableFields(source: ConfigurationTable, allowed: Iterable<string>, file: string, section: string): void {
  const allowedFields = new Set(allowed);
  for (const key of Object.keys(source)) {
    if (!allowedFields.has(key)) throw configError(file, `${section}.${key}`, 'unsupported field.');
  }
}

function requireTable(value: unknown, file: string, section: string): ConfigurationTable {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw configError(file, section, 'must be a TOML table.');
  }
  return value as ConfigurationTable;
}

function requireString(source: ConfigurationTable, key: string, file: string, field: string): string {
  if (source[key] === undefined) throw configError(file, field, 'is required.');
  return requiredConfigString(source[key], file, field);
}

function requiredConfigString(value: unknown, file: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw configError(file, field, 'must be a non-empty string.');
  }
  return value;
}

function normalizeLanguage(value: unknown, file: string, field: string): string {
  const language = requiredConfigString(value, file, field);
  if (!/^[A-Za-z]{2}$/.test(language)) throw configError(file, field, 'must be a two-letter SAP language.');
  return language.toUpperCase();
}

function normalizeLogLevel(value: unknown, file: string, field: string): string {
  const logLevel = requiredConfigString(value, file, field);
  if (!['error', 'warn', 'info', 'debug'].includes(logLevel)) {
    throw configError(file, field, 'must be error, warn, info, or debug.');
  }
  return logLevel;
}

function normalizeNamespaces(value: unknown, file: string, field: string): string[] {
  const namespaces = normalizeStringList(value, file, field, 'namespaces').map(namespace => namespace.toUpperCase());
  if (namespaces.length === 0) throw configError(file, field, 'must contain at least one namespace.');
  return namespaces;
}

function normalizeBasisRelease(value: unknown, file: string, field: string): string {
  const release = typeof value === 'number' ? String(value) : requiredConfigString(value, file, field);
  const normalized = normalizeReleaseNumber(release);
  if (normalized === undefined) {
    throw configError(file, field, 'must be a BASIS release such as 750, 751, or 7.50.');
  }
  return String(normalized);
}

function normalizeRfcSysnr(value: unknown, file: string, field: string): string {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 99) {
      throw configError(file, field, 'must be an integer from 0 to 99.');
    }
    return String(value).padStart(2, '0');
  }
  const sysnr = requiredConfigString(value, file, field);
  if (!/^\d{1,2}$/.test(sysnr)) throw configError(file, field, 'must be one or two digits.');
  return sysnr.padStart(2, '0');
}

function normalizeStringList(value: unknown, file: string, field: string, itemNames: string): string[] {
  if (!Array.isArray(value)) throw configError(file, field, `must be an array of ${itemNames}.`);
  const items = value.map(item => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw configError(file, field, `must contain non-empty ${itemNames}.`);
    }
    return item.trim();
  });
  return [...new Set(items)];
}

function normalizeSystemId(value: string, file: string): string {
  const normalized = value.trim();
  if (!normalized || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw configError(file, `systems.${value}`, 'id must contain only letters, numbers, hyphens, and underscores.');
  }
  return normalized.toLowerCase();
}

function parseSystemUrl(value: string, file: string, id: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw configError(file, `systems.${id}.url`, 'must be a valid HTTP(S) URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw configError(file, `systems.${id}.url`, 'must use HTTP or HTTPS.');
  }
  if (url.username || url.password || url.search || url.hash || !url.hostname) {
    throw configError(file, `systems.${id}.url`, 'must not contain user credentials, query parameters, fragments, or an empty host.');
  }
  return url;
}

function configError(file: string, field: string, message: string): Error {
  return new Error(`Invalid SAP MCP configuration ${file}: ${field}: ${message}.`);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
