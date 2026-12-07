import fs from 'fs';
import path from 'path';
import { parse } from 'smol-toml';
import { parseToolProfile } from '../safe/SafetyPolicy.js';
import { normalizeReleaseNumber } from './SapReleaseCapability.js';
import { PUBLIC_GUARDRAIL_FIELDS, RuntimeGuardrails } from './RuntimeGuardrails.js';
import { usesCompactToolCatalog } from './ToolProfiles.js';

export interface SapSystemConfig {
  id: string;
  client: string;
  role: string;
  profile: string;
  environment: NodeJS.ProcessEnv;
  passwordEnv?: string;
}

export interface MultiSystemConfig {
  systems: ReadonlyMap<string, SapSystemConfig>;
}

type Environment = NodeJS.ProcessEnv;
type ConfigurationTable = Record<string, unknown>;

const PUBLIC_GUARDRAIL_KEYS = Object.keys(PUBLIC_GUARDRAIL_FIELDS);

const ALLOWED_DEFAULT_FIELDS = new Set([
  'language',
  'tool_profile',
  'log_level',
  'allowed_namespaces',
  'basis_release',
  'rfc_sysnr',
  ...PUBLIC_GUARDRAIL_KEYS
]);

const SYSTEM_ONLY_FIELDS = new Set([
  'url',
  'user',
  'client',
  'role',
  'allowed_hosts',
  'allowed_clients',
  'audit_path',
  'password',
  'password_env',
  'credential_command',
  'credential_target',
  'confirmation_mode',
  'allow_text_confirmation'
]);

const SYSTEM_OVERRIDABLE_FIELDS = new Set([
  'language',
  'tool_profile',
  'log_level',
  'allowed_namespaces',
  'basis_release',
  'rfc_sysnr',
  ...PUBLIC_GUARDRAIL_KEYS
]);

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
    : validateTable(document.defaults, ALLOWED_DEFAULT_FIELDS, file, 'defaults');
  const defaultsEnvironment = sharedDefaultsEnvironment(defaults, file);

  const rawSystems = requireTable(document.systems, file, 'systems');
  const systems = new Map<string, SapSystemConfig>();
  for (const [rawId, rawValue] of Object.entries(rawSystems)) {
    const id = normalizeSystemId(rawId, file);
    if (systems.has(id)) {
      throw configError(file, `systems.${rawId}`, 'system aliases differ only by case or spacing.');
    }

    const system = requireTable(rawValue, file, `systems.${rawId}`);
    validateTableFields(system, [...SYSTEM_ONLY_FIELDS, ...SYSTEM_OVERRIDABLE_FIELDS], file, `systems.${id}`);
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
    } catch (error) {
      throw configError(file, `systems.${id}`, toErrorMessage(error));
    }
    validateCredential(system, file, id);

    systems.set(id, {
      id,
      client,
      role,
      profile,
      environment,
      passwordEnv: merged.password_env === undefined
        ? undefined
        : requireString(merged, 'password_env', file, `systems.${id}.password_env`)
    });
  }
  if (systems.size === 0) throw configError(file, 'systems', 'at least one system is required.');

  return { systems };
}

function readUtf8File(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    throw new Error(`Unable to read multi-system SAP MCP configuration ${file}.`);
  }
}

function sharedDefaultsEnvironment(defaults: ConfigurationTable, file: string): Environment {
  const environment: Environment = {};
  if (defaults.language !== undefined) {
    environment.SAP_LANGUAGE = normalizeLanguage(defaults.language, file, 'defaults.language');
  }
  if (defaults.log_level !== undefined) {
    environment.SAP_MCP_LOG_LEVEL = normalizeLogLevel(defaults.log_level, file, 'defaults.log_level');
  }
  if (defaults.allowed_namespaces !== undefined) {
    environment.SAP_MCP_ALLOWED_NAMESPACES = normalizeNamespaces(
      defaults.allowed_namespaces,
      file,
      'defaults.allowed_namespaces'
    ).join(',');
  }
  if (defaults.basis_release !== undefined) {
    environment.SAP_MCP_BASIS_RELEASE = normalizeBasisRelease(defaults.basis_release, file, 'defaults.basis_release');
  }
  if (defaults.rfc_sysnr !== undefined) {
    environment.RFC_SYSNR = normalizeRfcSysnr(defaults.rfc_sysnr, file, 'defaults.rfc_sysnr');
  }
  return { ...environment, ...guardrailEnvironment(defaults, file, 'defaults') };
}

function systemEnvironment(
  system: ConfigurationTable,
  merged: ConfigurationTable,
  defaultsEnvironment: Environment,
  configurationDirectory: string,
  file: string,
  id: string
): Environment {
  const environment: Environment = { ...defaultsEnvironment };
  if (merged.language !== undefined) {
    environment.SAP_LANGUAGE = normalizeLanguage(merged.language, file, `systems.${id}.language`);
  }
  if (merged.log_level !== undefined) {
    environment.SAP_MCP_LOG_LEVEL = normalizeLogLevel(merged.log_level, file, `systems.${id}.log_level`);
  }
  if (merged.allowed_namespaces !== undefined) {
    environment.SAP_MCP_ALLOWED_NAMESPACES = normalizeNamespaces(
      merged.allowed_namespaces,
      file,
      `systems.${id}.allowed_namespaces`
    ).join(',');
  }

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
  if (merged.basis_release !== undefined) {
    environment.SAP_MCP_BASIS_RELEASE = normalizeBasisRelease(
      merged.basis_release,
      file,
      `systems.${id}.basis_release`
    );
  }
  if (merged.rfc_sysnr !== undefined) {
    environment.RFC_SYSNR = normalizeRfcSysnr(merged.rfc_sysnr, file, `systems.${id}.rfc_sysnr`);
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
  if (merged.allow_text_confirmation !== undefined) {
    const value = requiredConfigString(
      merged.allow_text_confirmation,
      file,
      `systems.${id}.allow_text_confirmation`
    );
    if (!['true', 'false'].includes(value)) {
      throw configError(file, `systems.${id}.allow_text_confirmation`, 'must be true or false.');
    }
    environment.SAP_MCP_ALLOW_TEXT_CONFIRMATION = value;
  }

  return { ...environment, ...guardrailEnvironment(merged, file, `systems.${id}`) };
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

function validateCredential(system: ConfigurationTable, file: string, id: string): void {
  if (system.password_env !== undefined) {
    const name = requireString(system, 'password_env', file, `systems.${id}.password_env`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw configError(file, `systems.${id}.password_env`, 'must be an environment variable name.');
    }
  }
  const hasPassword = system.password !== undefined;
  const hasPasswordEnv = system.password_env !== undefined;
  const hasCommand = system.credential_command !== undefined;
  const hasTarget = system.credential_target !== undefined;
  if (hasCommand !== hasTarget) {
    throw configError(file, `systems.${id}`, 'credential_command and credential_target must be configured together.');
  }
  const sources = Number(hasPassword) + Number(hasPasswordEnv) + Number(hasCommand);
  if (sources !== 1) {
    throw configError(
      file,
      `systems.${id}`,
      'exactly one credential source is required: password, password_env, or credential_command with credential_target.'
    );
  }
}

function guardrailEnvironment(source: ConfigurationTable, file: string, section: string): Environment {
  const environment: Environment = {};
  for (const [key, { minimum, maximum }] of Object.entries(PUBLIC_GUARDRAIL_FIELDS)) {
    if (source[key] === undefined) continue;
    const raw = source[key];
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw configError(file, `${section}.${key}`, 'must be an integer.');
    }
    if (raw < minimum || raw > maximum) {
      throw configError(file, `${section}.${key}`, `must be an integer from ${minimum} to ${maximum}.`);
    }
    environment[key] = String(raw);
  }
  return environment;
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
      `Invalid multi-system SAP MCP configuration ${file}: systems.${id}.tool_profile: ${toErrorMessage(error)}.`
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
  return new Error(`Invalid multi-system SAP MCP configuration ${file}: ${field}: ${message}.`);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
