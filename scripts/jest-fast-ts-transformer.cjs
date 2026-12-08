const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const ts = require('typescript');

const version = readFileSync(__filename);
const compilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.CommonJS,
  esModuleInterop: true,
  inlineSourceMap: true,
  inlineSources: true
};

module.exports = {
  process(source, fileName) {
    return { code: ts.transpileModule(source, { fileName, compilerOptions }).outputText };
  },
  getCacheKey(source, fileName, options) {
    return createHash('sha256').update(version).update(JSON.stringify([
      ts.version, compilerOptions, options.configString, options.instrument, fileName, source
    ])).digest('hex');
  }
};
