import { McpError } from './McpErrorCompat.js';

export const tabularFormatProperty = {
  type: 'string', enum: ['compact', 'tsv', 'json'],
  description: 'Default json. compact uses columns, rows and optional missing-cell offsets. tsv uses escaped headers and JSON cells; blank cells mark missing values.'
};

export function validateTabularFormat(format: unknown): void {
  if (format !== undefined && format !== 'json' && format !== 'compact' && format !== 'tsv') {
    throw new McpError(400, 'format must be json, compact, or tsv.');
  }
}

const escapeHeader = (column: string) => JSON.stringify(column).slice(1, -1);

export function encodeTable(rows: readonly object[], format: unknown): unknown {
  if (format === undefined || format === 'json') return rows;
  validateTabularFormat(format);
  const records = rows as readonly Record<string, unknown>[];
  const columns = [...new Set(records.flatMap(row => Object.keys(row).filter(key => row[key] !== undefined)))];
  if (format === 'tsv') {
    if (!columns.length) return '\n'.repeat(records.length);
    return [columns.map(escapeHeader).join('\t'), ...records.map(record => columns.map(column =>
      Object.hasOwn(record, column) ? JSON.stringify(record[column], bigintAsString) ?? '' : ''
    ).join('\t'))].join('\n');
  }
  const missing: number[] = [];
  const values = records.map((record, rowIndex) => columns.map((column, columnIndex) => {
    if (Object.hasOwn(record, column) && record[column] !== undefined) return record[column];
    missing.push(rowIndex * columns.length + columnIndex);
    return null;
  }));
  return { columns, rows: values, ...(missing.length ? { missing } : {}) };
}

function bigintAsString(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
