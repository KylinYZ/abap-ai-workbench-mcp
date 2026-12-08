import { globSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const outdir = resolve(root, 'dist');
const entryPoints = globSync('src/**/*.ts', {
  cwd: root,
  exclude: ['src/index.ts', '**/__tests__/**', '**/*.test.ts', '**/*.spec.ts', '**/*.d.ts']
}).sort();
const options = { absWorkingDir: root, platform: 'node', target: 'node22', format: 'cjs' };

rmSync(outdir, { recursive: true, force: true });
const [bundle] = await Promise.all([
  build({
    ...options,
    stdin: {
      contents: `#!/usr/bin/env node
import { main, runCli } from './src/cli.js';
module.exports = {
  main: () => main(__filename),
  get AbapAdtServer() { return require('./src/AbapAdtServer.js').AbapAdtServer; }
};
if (require.main === module) runCli(__filename);
`,
      resolveDir: root,
      sourcefile: 'src/index.ts',
      loader: 'ts'
    },
    outfile: resolve(outdir, 'index.js'),
    bundle: true,
    external: ['@abaplint/core', '@kylinyz/open-rfc'],
    metafile: true
  }),
  build({ ...options, entryPoints, outdir, outbase: 'src', bundle: false })
]);

const bundledPackages = Object.keys(bundle.metafile.inputs);
for (const name of ['@abaplint/core', '@kylinyz/open-rfc', 'axios']) {
  if (bundledPackages.some(file => file.includes(`node_modules/${name}/`))) {
    throw new Error(`Unexpected bundled dependency: ${name}`);
  }
}
console.log(`Built dist/index.js and ${entryPoints.length} CJS subpath modules.`);
