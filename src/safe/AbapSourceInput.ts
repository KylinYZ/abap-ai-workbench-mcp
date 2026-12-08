import { constants, promises as fs } from 'fs';
import path from 'path';
import { TextDecoder } from 'util';
import { SafeAbapError } from './errors.js';
import { sourceHash } from './sourceTools.js';

export const MAX_ABAP_SOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_ABAP_SOURCE_LINES = 100_000;

export interface SourceReplacement {
  baselineHash: string;
  oldText: string;
  newText: string;
}

export interface AbapSourceInput {
  newSource?: string;
  newSourcePath?: string;
  replacement?: SourceReplacement;
}

export function validateSourceInput(input: AbapSourceInput): void {
  const selected = [input.newSource, input.newSourcePath, input.replacement].filter(value => value !== undefined);
  if (selected.length !== 1) {
    throw invalid('Provide exactly one of newSource, newSourcePath, or replacement.');
  }
  if (input.newSource !== undefined) assertSourceBounds(input.newSource);
  if (input.newSourcePath !== undefined && !safeAbsolutePath(input.newSourcePath)) {
    throw invalid('newSourcePath must be an absolute local file path without device names or alternate streams.');
  }
  if (input.replacement !== undefined) {
    const replacement = input.replacement;
    if (!replacement || typeof replacement !== 'object'
      || typeof replacement.baselineHash !== 'string' || !/^[a-f0-9]{64}$/i.test(replacement.baselineHash)
      || typeof replacement.oldText !== 'string' || !replacement.oldText.length
      || typeof replacement.newText !== 'string') {
      throw invalid('replacement requires a SHA-256 baselineHash, nonempty oldText, and string newText.');
    }
    if (Buffer.byteLength(replacement.oldText, 'utf8') > MAX_ABAP_SOURCE_BYTES
      || Buffer.byteLength(replacement.newText, 'utf8') > MAX_ABAP_SOURCE_BYTES) {
      throw invalid('Replacement fragments exceed the 8 MiB source limit.');
    }
  }
}

export function assertSourceBounds(source: string): void {
  if (typeof source !== 'string' || !source.trim()) {
    throw invalid('The proposed ABAP source must be a nonempty string.');
  }
  if (source.includes('\0') || Buffer.byteLength(source, 'utf8') > MAX_ABAP_SOURCE_BYTES) {
    throw invalid('ABAP source must contain no NUL bytes and must be at most 8 MiB.');
  }
  if (Buffer.from(source, 'utf8').toString('utf8') !== source) {
    throw invalid('ABAP source must contain well-formed Unicode representable in UTF-8.');
  }
  // Bound both line-diff work and plan memory, including tiny lines in an otherwise small file.
  let lines = 1;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '\n' || (source[index] === '\r' && source[index + 1] !== '\n')) lines += 1;
    if (lines > MAX_ABAP_SOURCE_LINES) {
      throw invalid(`ABAP source must contain at most ${MAX_ABAP_SOURCE_LINES} lines.`);
    }
  }
}

export function replaceSource(original: string, replacement: SourceReplacement, matchSourceLineEndings = false): string {
  if (sourceHash(original) !== replacement.baselineHash.toLowerCase()) {
    throw new SafeAbapError('SOURCE_DRIFT', 'source-input', 'The replacement baselineHash differs from the current SAP source. Inspect the source again.');
  }
  let { oldText, newText } = replacement;
  let offset = original.indexOf(oldText);
  if (offset < 0 && matchSourceLineEndings && /\r?\n/.test(oldText)) {
    const usesCrlf = original.includes('\r\n');
    const usesLf = /(?<!\r)\n/.test(original);
    if (usesCrlf !== usesLf && !/\r(?!\n)/.test(original)) {
      const lineEnding = usesCrlf ? '\r\n' : '\n';
      oldText = oldText.replace(/\r?\n/g, lineEnding);
      newText = newText.replace(/\r?\n/g, lineEnding);
      offset = original.indexOf(oldText);
    }
  }
  if (offset < 0) throw invalid('replacement.oldText was not found in the selected source resource. Copy the exact fragment, including whitespace, from the current source.');
  // Include overlapping matches, which are also ambiguous.
  if (original.indexOf(oldText, offset + 1) >= 0) {
    throw invalid('replacement.oldText matches multiple locations. Provide a unique exact fragment.');
  }
  const target = original.slice(0, offset) + newText + original.slice(offset + oldText.length);
  assertSourceBounds(target);
  return target;
}

export async function readSourceFile(filePath: string): Promise<string> {
  if (!safeAbsolutePath(filePath)) throw invalid('Source file must be an absolute local path.');
  const requested = path.resolve(filePath);

  try {
    const canonicalFile = await fs.realpath(requested);
    if (!safeAbsolutePath(canonicalFile)) throw invalid('Source file must resolve to an absolute local path.');
    const before = await fs.stat(canonicalFile);
    if (!before.isFile() || before.size > MAX_ABAP_SOURCE_BYTES) {
      throw invalid('Source input must be a regular file of at most 8 MiB.');
    }
    // NONBLOCK avoids blocking on a FIFO substituted between stat and open on POSIX.
    const handle = await fs.open(canonicalFile, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_ABAP_SOURCE_BYTES
        || opened.dev !== before.dev || opened.ino !== before.ino
        || await fs.realpath(requested) !== canonicalFile) {
        throw invalid('Source file changed identity during opening. Retry preview with a stable regular file.');
      }
      const buffer = Buffer.alloc(MAX_ABAP_SOURCE_BYTES + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!result.bytesRead) break;
        bytes += result.bytesRead;
      }
      if (bytes > MAX_ABAP_SOURCE_BYTES) throw invalid('Source input exceeds the 8 MiB limit.');
      const after = await handle.stat();
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
        || await fs.realpath(requested) !== canonicalFile) {
        throw invalid('Source file changed while reading. Save the file and retry preview.');
      }
      let source: string;
      try {
        // TextDecoder strips an optional UTF-8 BOM and rejects malformed byte sequences.
        source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes));
      } catch {
        throw invalid('Source file must be valid UTF-8, optionally with a UTF-8 BOM.');
      }
      assertSourceBounds(source);
      return source;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SafeAbapError) throw error;
    // Filesystem exception strings can include arbitrary paths. Never echo them to MCP stdout.
    throw invalid('Unable to read the source file safely. Check that the file exists and the MCP process has read permission.');
  }
}

function safeAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) return false;
  if (process.platform !== 'win32') return true;
  if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) return false;
  return !value.slice(3).split(/[\\/]/).some(part =>
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part.trim())
    || /[. ]$/.test(part));
}

function invalid(message: string): SafeAbapError {
  return new SafeAbapError('VALIDATION_FAILED', 'source-input', message);
}
