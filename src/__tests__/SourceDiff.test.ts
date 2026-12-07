import { createUnifiedDiff } from '../safe/sourceTools';
import { DIFF_PAGE_MAX_CHARACTERS, pageSourceDiff } from '../safe/SourceDiff';

describe('bounded source diffs', () => {
  it('shows two distant edits in a 4044-line Chinese program as two precise hunks', () => {
    const lines = Array.from({ length: 4044 }, (_, index) => `* 第 ${index + 1} 行`);
    const original = lines.join('\n');
    lines[2] = '* 前端变更';
    lines[4040] = '* 末尾变更';
    const { diff, summary } = createUnifiedDiff(original, lines.join('\n'));
    expect(diff.match(/^@@ /gm)).toHaveLength(2);
    expect(summary).toMatchObject({ addedLines: 2, removedLines: 2 });
    expect(diff).not.toContain('第 2000 行');
    expect(diff.length).toBeLessThan(600);
    expect(pageSourceDiff(diff)).toMatchObject({ hasMore: false, totalHunks: 2 });
  });

  it('reconstructs a complete large rewrite from stable bounded pages', () => {
    const original = Array.from({ length: 4044 }, (_, index) => `* 原 ${index}`).join('\n');
    const target = Array.from({ length: 4044 }, (_, index) => `* 新 ${index}`).join('\n');
    const { diff } = createUnifiedDiff(original, target);
    let page = pageSourceDiff(diff, { diffMaxLines: 17 });
    let reconstructed = page.diff;
    let pageCount = 1;
    while (page.hasMore) {
      const next = pageSourceDiff(diff, {
        diffStartLine: page.nextStartLine,
        diffStartColumn: page.nextStartColumn,
        diffMaxLines: 17
      });
      expect(next.returnedLines).toBeLessThanOrEqual(17);
      expect(next.diff.length).toBeLessThanOrEqual(DIFF_PAGE_MAX_CHARACTERS);
      reconstructed += next.diff;
      page = next;
      pageCount += 1;
    }
    expect(pageCount).toBeGreaterThan(400);
    expect(reconstructed).toBe(diff);
  });

  it('pages huge single lines without truncating or splitting supplementary Unicode', () => {
    const diff = createUnifiedDiff('A', '中文😀'.repeat(20_000)).diff;
    let page = pageSourceDiff(diff);
    let reconstructed = page.diff;
    while (page.hasMore) {
      expect(page.diff).not.toMatch(/[\ud800-\udbff]$/);
      page = pageSourceDiff(diff, { diffStartLine: page.nextStartLine, diffStartColumn: page.nextStartColumn });
      expect(page.diff.length).toBeLessThanOrEqual(DIFF_PAGE_MAX_CHARACTERS);
      reconstructed += page.diff;
    }
    expect(reconstructed).toBe(diff);
  });

  it.each([
    { diffStartLine: 0 }, { diffStartLine: 20 }, { diffMaxLines: 301 },
    { diffStartColumn: 0 }, { diffStartLine: 1, diffStartColumn: 999 },
    { diffMaxLines: '4' }, { diffMaxLines: 1.5 }
  ])('rejects invalid page input %p', input => {
    expect(() => pageSourceDiff('--- current\n+++ proposed\n', input as never)).toThrow();
  });

  it('produces applicable unified hunks for repeated, inserted and removed lines', () => {
    const cases = [
      ['A\nB\nC', 'A\nX\nC'], ['A\nB', 'X\nA\nB'], ['A\nB', 'B'],
      ['A\nA\nB\nA', 'A\nB\nA\nA'], ['A', 'B'], ['', 'A'], ['A', '']
    ];
    let seed = 73;
    const random = () => { seed = (seed * 16807) % 2147483647; return seed; };
    for (let test = 0; test < 100; test += 1) {
      const original = Array.from({ length: 10 + random() % 20 }, () => String(random() % 5));
      const target = [...original];
      for (let edit = 0; edit < 5; edit += 1) target.splice(random() % (target.length + 1), random() % 3, String(random() % 9));
      cases.push([original.join('\n'), target.join('\n')]);
    }
    for (const [original, target] of cases) {
      const { diff } = createUnifiedDiff(original, target);
      const source = original.split('\n');
      const result: string[] = [];
      let sourceCursor = 0;
      for (const line of diff.split('\n').slice(2)) {
        const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
        if (header) {
          const start = Number(header[1]) - (Number(header[2]) ? 1 : 0);
          result.push(...source.slice(sourceCursor, start));
          sourceCursor = start;
        } else if (line.startsWith(' ')) {
          expect(line.slice(1)).toBe(source[sourceCursor++]);
          result.push(line.slice(1));
        } else if (line.startsWith('-')) {
          expect(line.slice(1)).toBe(source[sourceCursor++]);
        } else if (line.startsWith('+')) result.push(line.slice(1));
      }
      result.push(...source.slice(sourceCursor));
      expect(result.join('\n')).toBe(target);
    }
  });
});
