import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(packageRoot, 'pkg/render_wasm.js');
const destination = resolve(packageRoot, 'dist/render_wasm_glue.bytes');

export const VARIANT_GLUE_FILES = [
  ['webgpu/render_wasm.js', 'render_wasm_webgpu_glue.bytes'],
  ['webgl2/render_wasm.js', 'render_wasm_webgl2_glue.bytes'],
  ['composer/render_wasm.js', 'render_wasm_composer_glue.bytes'],
];

const PACKLIST_BLOCKING_GITIGNORE_DIRS = ['', 'webgpu', 'webgl2', 'composer'];

/**
 * wasm-pack emits a `*` `.gitignore` inside each output directory, which makes
 * npm-packlist / `@pnpm/fs.packlist` drop nested split variants (and `pkg/wechat/`)
 * even when `package.json#files` lists them explicitly. The owning package
 * `.gitignore` already ignores `pkg/`, so these nested files are purely redundant.
 */
export async function removePacklistBlockingGitignores(pkgRoot) {
  for (const relativeDir of PACKLIST_BLOCKING_GITIGNORE_DIRS) {
    const dir = relativeDir ? join(pkgRoot, relativeDir) : pkgRoot;
    await rm(join(dir, '.gitignore'), { force: true });
  }
}

export async function prepareBrowserGlueAsset(
  sourcePath = source,
  destinationPath = destination,
  { requireVariants = false } = {},
) {
  await mkdir(dirname(destinationPath), { recursive: true });
  await copyFile(sourcePath, destinationPath);
  const pkgRoot = dirname(sourcePath);
  const distRoot = dirname(destinationPath);
  for (const [relativeSource, glueName] of VARIANT_GLUE_FILES) {
    const variantSource = join(pkgRoot, relativeSource);
    if (requireVariants || existsSync(variantSource)) {
      await copyFile(variantSource, join(distRoot, glueName));
    }
  }
  await removePacklistBlockingGitignores(pkgRoot);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  await prepareBrowserGlueAsset(source, destination, { requireVariants: true });
}
