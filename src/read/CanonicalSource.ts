import { readCachedSource } from '../lib/sourceCache.js';
import { isAdtNotFound } from '../adt/index.js';

const PATHS: Readonly<Record<string, string>> = {
  CLAS: 'oo/classes', INTF: 'oo/interfaces', PROG: 'programs/programs',
  INCL: 'programs/includes', DDLS: 'ddic/ddl/sources'
};

export async function functionGroupsForModules(
  names: readonly string[],
  runQuery: (sql: string, limit: number, decode?: boolean) => Promise<{ values?: Record<string, unknown>[] }>
): Promise<Map<string, string>> {
  const valid = [...new Set(names.filter(name => /^(?:\/[A-Z0-9_]+\/)?[A-Z0-9_]+$/.test(name) && name.length <= 40))];
  const groups = new Map<string, string>();
  if (!valid.length) return groups;
  const rows = (await runQuery(`SELECT FUNCNAME, PNAME FROM TFDIR WHERE FUNCNAME IN (${valid.map(name => `'${name}'`).join(', ')})`, valid.length, true)).values ?? [];
  for (const row of rows) {
    const name = String(row.FUNCNAME ?? row.funcname ?? '').trim().toUpperCase();
    const group = /^(?:(\/[A-Z0-9_]+\/))?SAPL([A-Z0-9_]+)$/.exec(String(row.PNAME ?? row.pname ?? '').trim().toUpperCase());
    if (group && valid.includes(name)) groups.set(name, `${group[1] ?? ''}${group[2]}`);
  }
  return groups;
}

export function canonicalSourceUrl(kind: string, name: string): string | undefined {
  const parent = PATHS[kind];
  if (!parent || !/^(?:\/[A-Z0-9_]+\/)?[A-Z0-9_]+$/i.test(name)) return undefined;
  return `/sap/bc/adt/${parent}/${encodeURIComponent(name.toLowerCase())}/source/main`;
}

export async function readCanonicalSource(kind: string, name: string,
  load: (url: string) => Promise<string>, fallback: () => Promise<string>): Promise<string> {
  const url = canonicalSourceUrl(kind, name);
  if (url) {
    try {
      return await readCachedSource(url, () => load(url));
    } catch (error) {
      if (!isAdtNotFound(error)) throw error;
    }
  }
  return fallback();
}
