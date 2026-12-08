import type { ADTClient } from '../adt/index.js';
import { mapReadOperations } from '../lib/readOperations.js';
import { readCachedSource } from '../lib/sourceCache.js';
import { McpError } from '../lib/McpErrorCompat.js';
import { normalizeObjectType, type AbapObjectResolver } from '../safe/AbapObjectResolver.js';
import { normalizeObjectName, type SafetyPolicy } from '../safe/SafetyPolicy.js';
import { SafeAbapError } from '../safe/errors.js';
import { sourceHash, splitSourceLines } from '../safe/sourceTools.js';
import { readCanonicalSource } from './CanonicalSource.js';

export interface SourceDescriptor {
  objectType: string;
  objectName: string;
  classInclude?: string;
  startLine?: number;
  maxLines?: number;
}

const CANONICAL_KIND = { CLASS: 'CLAS', PROGRAM: 'PROG', INCLUDE: 'INCL', FUNCTION_MODULE: 'FUNC' };

export class CompoundSourceReader {
  constructor(
    private readonly client: Pick<ADTClient, 'getObjectSource'>,
    private readonly resolver: Pick<AbapObjectResolver, 'resolve'>,
    private readonly policy: Pick<SafetyPolicy, 'assertReadAllowed'>,
    private readonly parallel: boolean
  ) {}

  read(objects: readonly SourceDescriptor[]) {
    return mapReadOperations(objects, async descriptor => {
      const { startLine = 1, maxLines, classInclude } = descriptor;
      const identity = { objectType: descriptor.objectType, objectName: descriptor.objectName, classInclude };
      try {
        this.policy.assertReadAllowed(descriptor.objectName);
        const objectType = normalizeObjectType(descriptor.objectType);
        const objectName = normalizeObjectName(descriptor.objectName);
        const load = (url: string) => this.client.getObjectSource(url);
        const resolve = async () => {
          const object = await this.resolver.resolve(objectType, objectName, classInclude);
          return readCachedSource(object.sourceUrl, () => load(object.sourceUrl));
        };
        const fullSource = classInclude ? await resolve()
          : await readCanonicalSource(CANONICAL_KIND[objectType], objectName, load, resolve);
        const lines = splitSourceLines(fullSource);
        if (startLine > lines.length) throw new McpError(400, `startLine exceeds the ${lines.length}-line source.`);
        const end = maxLines === undefined ? lines.length : Math.min(lines.length, startLine - 1 + maxLines);
        return { ...identity, objectType, objectName, status: 'success', source: lines.slice(startLine - 1, end).join(''),
          sourceHash: sourceHash(fullSource), totalLines: lines.length, startLine, returnedLines: end - startLine + 1,
          hasMore: end < lines.length };
      } catch (error) {
        if (error instanceof McpError) return { ...identity, status: 'error', error: { code: error.code, message: error.message } };
        const code = error instanceof SafeAbapError ? error.code : 'SOURCE_READ_FAILED';
        return { ...identity, status: 'error', error: { code, message: `Unable to read ${descriptor.objectName}.` } };
      }
    }, this.parallel);
  }
}
