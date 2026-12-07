import { promises as fs } from 'fs';
import path from 'path';
import {
  assertSourceBounds,
  MAX_ABAP_SOURCE_BYTES,
  parseSourceRoots,
  readSourceFile,
  replaceSource,
  validateSourceInput
} from '../safe/AbapSourceInput';
import { sourceHash } from '../safe/sourceTools';

describe('ABAP source input', () => {
  let directory: string;
  let allowed: string;
  let file: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(process.cwd(), '.source-input-test-'));
    allowed = path.join(directory, 'allowed');
    await fs.mkdir(allowed);
    file = path.join(allowed, '中文.prog.abap');
    await fs.writeFile(file, '\ufeffREPORT ztest.\r\n* 中文\r\n');
  });

  afterEach(async () => {
    const absolute = path.resolve(directory);
    if (path.dirname(absolute) !== process.cwd() || !path.basename(absolute).startsWith('.source-input-test-')) {
      throw new Error('Unexpected test cleanup path');
    }
    await fs.rm(absolute, { recursive: true, force: true });
  });

  it('parses optional deployment roots and preserves absolute paths with spaces', () => {
    expect(parseSourceRoots(undefined)).toEqual([]);
    expect(parseSourceRoots(' ')).toEqual([]);
    expect(parseSourceRoots(JSON.stringify([allowed]))).toEqual([allowed]);
    expect(() => parseSourceRoots(allowed)).toThrow('JSON array');
    expect(() => parseSourceRoots('"relative"')).toThrow('absolute');
    expect(() => parseSourceRoots('["relative"]')).toThrow('absolute');
    expect(() => parseSourceRoots(JSON.stringify(new Array(33).fill(allowed)))).toThrow('32');
  });

  it('reads strict UTF-8 once, strips BOM and preserves line terminators', async () => {
    await expect(readSourceFile(file, { sourceRoots: [allowed] })).resolves.toBe('REPORT ztest.\r\n* 中文\r\n');
    await fs.writeFile(file, 'REPORT ztest.\n* no BOM');
    await expect(readSourceFile(file, { sourceRoots: [allowed] })).resolves.toBe('REPORT ztest.\n* no BOM');
  });

  it('requires deployment-enabled roots and absolute paths', async () => {
    await expect(readSourceFile(file, {})).rejects.toThrow('disabled');
    await expect(readSourceFile('relative.prog.abap', { sourceRoots: [allowed] })).rejects.toThrow('absolute');
  });

  it('rejects traversal and same-prefix sibling paths', async () => {
    const sibling = path.join(directory, 'allowed-other');
    await fs.mkdir(sibling);
    const outside = path.join(sibling, 'secret.abap');
    await fs.writeFile(outside, 'do not echo');
    await expect(readSourceFile(outside, { sourceRoots: [allowed] })).rejects.toThrow('outside');
    await expect(readSourceFile(path.join(allowed, '..', 'allowed-other', 'secret.abap'), { sourceRoots: [allowed] })).rejects.toThrow('outside');
  });

  it('rejects directory junctions escaping the canonical root', async () => {
    const outside = path.join(directory, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret.abap'), 'do not echo');
    await fs.symlink(outside, path.join(allowed, 'link'), 'junction');
    await expect(readSourceFile(path.join(allowed, 'link', 'secret.abap'), { sourceRoots: [allowed] })).rejects.toThrow('resolves outside');
  });

  it('rejects directories, invalid UTF-8, NUL bytes, empty files and oversized files', async () => {
    await expect(readSourceFile(allowed, { sourceRoots: [directory] })).rejects.toThrow('regular file');
    for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from([0xff, 0xfe, 0x41, 0])]) {
      await fs.writeFile(file, bytes);
      await expect(readSourceFile(file, { sourceRoots: [allowed] })).rejects.toThrow('UTF-8');
    }
    await fs.writeFile(file, 'REPORT ztest.\0');
    await expect(readSourceFile(file, { sourceRoots: [allowed] })).rejects.toThrow('NUL');
    await fs.writeFile(file, '   ');
    await expect(readSourceFile(file, { sourceRoots: [allowed] })).rejects.toThrow('nonempty');
    await fs.writeFile(file, Buffer.alloc(MAX_ABAP_SOURCE_BYTES + 1, 65));
    await expect(readSourceFile(file, { sourceRoots: [allowed] })).rejects.toThrow('8 MiB');
  });

  it('does not echo inaccessible file paths in errors', async () => {
    const missing = path.join(allowed, 'private-location-secret.abap');
    const error = await readSourceFile(missing, { sourceRoots: [allowed] }).catch(error => error);
    expect(error.message).toContain('Unable to read');
    expect(error.message).not.toContain('private-location');
  });

  it('bounds inline source and diff line work', () => {
    expect(() => assertSourceBounds('A\n'.repeat(100_000))).toThrow('100000');
    expect(() => assertSourceBounds('A'.repeat(MAX_ABAP_SOURCE_BYTES + 1))).toThrow('8 MiB');
  });

  it.each([
    {},
    { newSource: 'REPORT ztest.', newSourcePath: 'anything' },
    { replacement: null },
    { replacement: { baselineHash: 'x', oldText: 'a', newText: 'b' } },
    { replacement: { baselineHash: 'a'.repeat(64), oldText: '', newText: 'b' } }
  ])('rejects invalid or ambiguous candidate inputs %p', input => {
    expect(() => validateSourceInput(input as never)).toThrow();
  });

  it('performs unique exact replacement with an exact baseline including line endings', () => {
    const original = 'REPORT ztest.\r\nWRITE / old.';
    const replacement = { baselineHash: sourceHash(original), oldText: 'WRITE / old.', newText: 'WRITE / 新值.' };
    expect(replaceSource(original, replacement)).toBe('REPORT ztest.\r\nWRITE / 新值.');
    expect(() => replaceSource(original + '\n', replacement)).toThrow('baselineHash');
    expect(() => replaceSource(original, { ...replacement, oldText: 'missing' })).toThrow('not found');
    expect(() => replaceSource('aaaa', { baselineHash: sourceHash('aaaa'), oldText: 'aaa', newText: 'b' })).toThrow('multiple');
    expect(replaceSource(original, { ...replacement, newText: '' })).toBe('REPORT ztest.\r\n');
  });

  const windowsTest = process.platform === 'win32' ? it : it.skip;
  windowsTest.each(['NUL', 'CON.txt', 'AUX', 'COM1.abap', 'LPT9', 'COM¹.txt', 'file.abap:stream', 'trailing.'])('rejects Windows device/stream/ambiguous segment %s', name => {
    expect(() => validateSourceInput({ newSourcePath: path.join(allowed, name) })).toThrow('absolute local');
  });
});
