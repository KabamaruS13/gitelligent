const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');
const production = process.argv.includes('--production');

const common = { bundle: true, platform: 'node', target: 'node20', format: 'cjs', external: ['vscode', '@vscode/test-electron'], logLevel: 'info' };

async function main() {
  if (tests) {
    const entries = ['unit', 'integration'].flatMap(d =>
      fs.readdirSync(path.join('test', d)).filter(f => f.endsWith('.ts')).map(f => path.join('test', d, f)));
    await esbuild.build({ ...common, entryPoints: entries, outdir: 'out/test', outbase: 'test', sourcemap: 'inline' });
    return;
  }
  const options = { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', minify: production, sourcemap: !production };
  if (watch) await (await esbuild.context(options)).watch();
  else await esbuild.build(options);
}
main().catch(() => process.exit(1));
