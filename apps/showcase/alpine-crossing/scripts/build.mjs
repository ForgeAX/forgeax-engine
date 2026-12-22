import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const here = createRequire(import.meta.url);
const { build } = createRequire(here.resolve('tsup'))('esbuild');
const dir = resolve(process.argv[2] ?? 'dist');
mkdirSync(dir, { recursive: true });
const gitId = (ref) => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
const digest = (file) =>
  createHash('sha256')
    .update(readFileSync(resolve('../../..', file)))
    .digest('hex');
const ssrIdentity = {
  sourceHead: gitId('HEAD'),
  sourceTree: gitId('HEAD^{tree}'),
  lockSha256: digest('pnpm-lock.yaml'),
  buildSha256: digest('packages/render/dist/index.mjs'),
};
const commonBuildOpts = {
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  logLimit: 6,
  treeShaking: true,
  loader: { '.wgsl': 'text', '.wasm': 'binary' },
  define: { ALPINE_SSR_BUILD: JSON.stringify(ssrIdentity), 'process.env.NODE_ENV': '"production"' },
};
await build({
  ...commonBuildOpts,
  entryPoints: ['src/main.ts'],
  outfile: `${dir}/main.js`,
});
await build({
  ...commonBuildOpts,
  entryPoints: ['src/worker.ts'],
  outfile: `${dir}/worker.js`,
});
for (const file of ['index.html', 'scene.css'])
  if (existsSync(file)) copyFileSync(file, `${dir}/${file}`);
for (const part of [
  'pkg/provenance.json',
  'pkg/render_wasm_bg.wasm',
  'dist/render_wasm_glue.bytes',
]) {
  mkdirSync(resolve(dir, part.split('/')[0]), { recursive: true });
  copyFileSync(resolve('../../../packages/render-wasm', part), resolve(dir, part));
}
