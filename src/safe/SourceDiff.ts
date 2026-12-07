import { SafeAbapError } from './errors.js';
import type { DiffSummary } from './types.js';

interface LineEdit {
  kind: ' ' | '-' | '+';
  text: string;
}

export interface DiffPageInput {
  diffStartLine?: number;
  diffStartColumn?: number;
  diffMaxLines?: number;
}

export interface DiffPage {
  diff: string;
  startLine: number;
  startColumn: number;
  returnedLines: number;
  totalLines: number;
  totalHunks: number;
  hasMore: boolean;
  nextStartLine?: number;
  nextStartColumn?: number;
}

export const DIFF_PAGE_MAX_CHARACTERS = 16_000;
export const DIFF_PAGE_MAX_LINES = 300;

export function buildSourceDiff(originalSource: string, targetSource: string): { diff: string; summary: DiffSummary } {
  const original = originalSource.replace(/\r\n?/g, '\n').split('\n');
  const target = targetSource.replace(/\r\n?/g, '\n').split('\n');
  let prefix = 0;
  while (prefix < original.length && prefix < target.length && original[prefix] === target[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < original.length - prefix && suffix < target.length - prefix
    && original[original.length - suffix - 1] === target[target.length - suffix - 1]) suffix += 1;
  const edits: LineEdit[] = [
    ...original.slice(0, prefix).map(text => ({ kind: ' ' as const, text })),
    ...diffMiddle(original.slice(prefix, original.length - suffix), target.slice(prefix, target.length - suffix)),
    ...original.slice(original.length - suffix).map(text => ({ kind: ' ' as const, text }))
  ];
  const summary: DiffSummary = {
    addedLines: edits.filter(edit => edit.kind === '+').length,
    removedLines: edits.filter(edit => edit.kind === '-').length,
    unchangedPrefixLines: prefix,
    unchangedSuffixLines: suffix
  };
  return { diff: renderHunks(edits), summary };
}

function diffMiddle(original: string[], target: string[]): LineEdit[] {
  // Myers finds distant small edits without expanding their unchanged middle.
  // Cap its frontier and comparison work for completely rewritten large files.
  const frontier = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];
  let comparisons = 0;
  const maximumDepth = Math.min(original.length + target.length, 512);
  for (let depth = 0; depth <= maximumDepth; depth += 1) {
    trace.push(new Map(frontier));
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      const insertion = diagonal === -depth
        || (diagonal !== depth && (frontier.get(diagonal - 1) ?? 0) < (frontier.get(diagonal + 1) ?? 0));
      let x = insertion ? (frontier.get(diagonal + 1) ?? 0) : (frontier.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < original.length && y < target.length && original[x] === target[y]) {
        x += 1;
        y += 1;
        comparisons += 1;
      }
      if (comparisons > 2_000_000) return replacementEdits(original, target);
      frontier.set(diagonal, x);
      if (x >= original.length && y >= target.length) return backtrack(trace, original, target);
    }
  }
  // A large rewrite remains exact and reviewable, with paging bounding its output.
  return replacementEdits(original, target);
}

function backtrack(trace: Map<number, number>[], original: string[], target: string[]): LineEdit[] {
  const reversed: LineEdit[] = [];
  let x = original.length;
  let y = target.length;
  for (let depth = trace.length - 1; depth >= 0; depth -= 1) {
    const previous = trace[depth];
    const diagonal = x - y;
    const insertion = diagonal === -depth
      || (diagonal !== depth && (previous.get(diagonal - 1) ?? 0) < (previous.get(diagonal + 1) ?? 0));
    const previousDiagonal = insertion ? diagonal + 1 : diagonal - 1;
    const previousX = previous.get(previousDiagonal) ?? 0;
    const previousY = previousX - previousDiagonal;
    while (x > previousX && y > previousY) {
      reversed.push({ kind: ' ', text: original[--x] });
      y -= 1;
    }
    if (depth === 0) break;
    if (x === previousX) reversed.push({ kind: '+', text: target[--y] });
    else reversed.push({ kind: '-', text: original[--x] });
  }
  return reversed.reverse();
}

function replacementEdits(original: string[], target: string[]): LineEdit[] {
  return [
    ...original.map(text => ({ kind: '-' as const, text })),
    ...target.map(text => ({ kind: '+' as const, text }))
  ];
}

function renderHunks(edits: LineEdit[]): string {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < edits.length; index += 1) {
    if (edits[index].kind === ' ') continue;
    const start = Math.max(0, index - 3);
    const end = Math.min(edits.length, index + 4);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous.end) previous.end = end;
    else ranges.push({ start, end });
  }
  const output = ['--- current', '+++ proposed'];
  let cursor = 0;
  let oldLine = 1;
  let newLine = 1;
  for (const range of ranges) {
    while (cursor < range.start) {
      if (edits[cursor].kind !== '+') oldLine += 1;
      if (edits[cursor].kind !== '-') newLine += 1;
      cursor += 1;
    }
    const hunk = edits.slice(range.start, range.end);
    const oldCount = hunk.filter(edit => edit.kind !== '+').length;
    const newCount = hunk.filter(edit => edit.kind !== '-').length;
    output.push(`@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`);
    for (const edit of hunk) output.push(edit.kind + edit.text);
    oldLine += oldCount;
    newLine += newCount;
    cursor = range.end;
  }
  return output.join('\n');
}

export function pageSourceDiff(diff: string, input: DiffPageInput = {}): DiffPage {
  const startLine = pageInteger(input.diffStartLine, 'diffStartLine', 1, 1_000_000);
  const startColumn = pageInteger(input.diffStartColumn, 'diffStartColumn', 1, 20_000_000);
  const maxLines = pageInteger(input.diffMaxLines, 'diffMaxLines', DIFF_PAGE_MAX_LINES, DIFF_PAGE_MAX_LINES);
  const lines = diff.match(/[^\n]*\n|[^\n]+$/g) || [];
  if (startLine > lines.length || startColumn > lines[startLine - 1].length) {
    throw new SafeAbapError('VALIDATION_FAILED', 'diff-page', 'Diff cursor is outside the frozen plan diff.');
  }
  let line = startLine - 1;
  let column = startColumn - 1;
  if (isLowSurrogate(lines[line].charCodeAt(column))) {
    throw new SafeAbapError('VALIDATION_FAILED', 'diff-page', 'diffStartColumn must begin at a complete Unicode character.');
  }
  let result = '';
  let returnedLines = 0;
  while (line < lines.length && returnedLines < maxLines && result.length < DIFF_PAGE_MAX_CHARACTERS) {
    const text = lines[line];
    let count = Math.min(text.length - column, DIFF_PAGE_MAX_CHARACTERS - result.length);
    if (column + count < text.length && isLowSurrogate(text.charCodeAt(column + count))) count -= 1;
    if (!count) break;
    result += text.slice(column, column + count);
    returnedLines += 1;
    column += count;
    if (column < text.length) break;
    line += 1;
    column = 0;
  }
  const hasMore = line < lines.length;
  return {
    diff: result,
    startLine,
    startColumn,
    returnedLines,
    totalLines: lines.length,
    totalHunks: lines.filter(text => text.startsWith('@@ ')).length,
    hasMore,
    ...(hasMore ? { nextStartLine: line + 1, nextStartColumn: column + 1 } : {})
  };
}

function pageInteger(value: number | undefined, field: string, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new SafeAbapError('VALIDATION_FAILED', 'diff-page', `${field} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
