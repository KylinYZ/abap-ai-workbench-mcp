import { promises as fs } from 'fs';
import path from 'path';
import { tmpdir } from 'node:os';
import {
  assertSourceBounds,
  MAX_ABAP_SOURCE_BYTES,
  readSourceFile,
  replaceSource,
  validateSourceInput
} from '../safe/AbapSourceInput';
import { sourceHash } from '../safe/sourceTools';

describe('ABAP source input', () => {
  describe('filesystem input', () => {
    let directory: string;
    let sourceDirectory: string;
    let file: string;

    beforeEach(async () => {
      directory = await fs.mkdtemp(path.join(tmpdir(), '.source-input-test-'));
      sourceDirectory = path.join(directory, 'source files');
      await fs.mkdir(sourceDirectory);
      file = path.join(sourceDirectory, '中文.prog.abap');
      await fs.writeFile(file, '\ufeffREPORT ztest.\r\n* 中文\r\n');
    });

    afterEach(async () => {
      const absolute = path.resolve(directory);
      if (path.dirname(absolute) !== tmpdir() || !path.basename(absolute).startsWith('.source-input-test-')) {
        throw new Error('Unexpected test cleanup path');
      }
      await fs.rm(absolute, { recursive: true, force: true });
    });

    it('reads strict UTF-8 once, strips BOM and preserves line terminators', async () => {
      await expect(readSourceFile(file)).resolves.toBe('REPORT ztest.\r\n* 中文\r\n');
      await fs.writeFile(file, 'REPORT ztest.\n* no BOM');
      await expect(readSourceFile(file)).resolves.toBe('REPORT ztest.\n* no BOM');
    });

    it('requires an absolute path', async () => {
      await expect(readSourceFile('relative.prog.abap')).rejects.toThrow('absolute');
    });

    it('reads a selected file through a junction to a different local directory', async () => {
      const junction = path.join(directory, 'linked source');
      await fs.symlink(sourceDirectory, junction, 'junction');
      await expect(readSourceFile(path.join(junction, path.basename(file)))).resolves.toBe('REPORT ztest.\r\n* 中文\r\n');
    });

    it('rejects directories, invalid UTF-8, NUL bytes, empty files and oversized files', async () => {
      await expect(readSourceFile(sourceDirectory)).rejects.toThrow('regular file');
      for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from([0xff, 0xfe, 0x41, 0])]) {
        await fs.writeFile(file, bytes);
        await expect(readSourceFile(file)).rejects.toThrow('UTF-8');
      }
      await fs.writeFile(file, 'REPORT ztest.\0');
      await expect(readSourceFile(file)).rejects.toThrow('NUL');
      await fs.writeFile(file, '   ');
      await expect(readSourceFile(file)).rejects.toThrow('nonempty');
      await fs.writeFile(file, Buffer.alloc(MAX_ABAP_SOURCE_BYTES + 1, 65));
      await expect(readSourceFile(file)).rejects.toThrow('8 MiB');
    });

    it('does not echo inaccessible file paths in errors', async () => {
      const missing = path.join(sourceDirectory, 'private-location-secret.abap');
      const error = await readSourceFile(missing).catch(error => error);
      expect(error.message).toContain('Unable to read');
      expect(error.message).not.toContain('private-location');
    });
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

  it.each(['\r\n', '\n'])('aligns mismatched replacement fragments with the source line endings %#', eol => {
    const callerEol = eol === '\n' ? '\r\n' : '\n';
    const original = ['REPORT ztest.', 'WRITE / old.', 'WRITE / tail.'].join(eol);
    const replacement = {
      baselineHash: sourceHash(original),
      oldText: ['REPORT ztest.', 'WRITE / old.'].join(callerEol),
      newText: ['REPORT ztest.', 'WRITE / new.'].join(callerEol)
    };
    expect(() => replaceSource(original, replacement)).toThrow('not found');
    expect(replaceSource(original, replacement, true)).toBe(['REPORT ztest.', 'WRITE / new.', 'WRITE / tail.'].join(eol));
  });

  it.each([
    ['a\r\nb\r\na\r\nb', 'multiple locations'],
    ['a\r\nb\nc', 'not found']
  ])('rejects ambiguous fallback matches and mixed line endings %#', (original, error) => {
    expect(() => replaceSource(original, {
      baselineHash: sourceHash(original), oldText: 'a\nb', newText: 'c\nd'
    }, true)).toThrow(error);
  });

  const windowsTest = process.platform === 'win32' ? it : it.skip;
  windowsTest.each(['NUL', 'CON.txt', 'AUX', 'COM1.abap', 'LPT9', 'COM¹.txt', 'file.abap:stream', 'trailing.'])('rejects Windows device/stream/ambiguous segment %s', name => {
    expect(() => validateSourceInput({ newSourcePath: path.join(tmpdir(), name) })).toThrow('absolute local');
  });
});
