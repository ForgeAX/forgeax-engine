import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripWgslComments } from '@forgeax/engine-types';
import { defineConfig, type Options } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

const ACTIVE_TSBUILDINFO = new Set([
  '.tsbuildinfo',
  '.scene.tsbuildinfo',
  '.render.tsbuildinfo',
  '.app.tsbuildinfo',
]);

async function pruneObsoleteWaterArtifacts(
  outDir: string,
  writtenFiles: readonly { name: string }[],
): Promise<void> {
  const packageRoot = process.cwd();
  const outputRoot = resolve(packageRoot, outDir);
  const outputPath = relative(packageRoot, outputRoot);
  if (!outputPath || isAbsolute(outputPath) || outputPath.split(sep).includes('..')) {
    throw new Error(`tsup artifact cleanup requires an output directory inside ${packageRoot}`);
  }
  let checkedPath = packageRoot;
  for (const segment of outputPath.split(sep)) {
    checkedPath = join(checkedPath, segment);
    if ((await lstat(checkedPath)).isSymbolicLink()) {
      throw new Error(`tsup artifact cleanup refuses linked output directory ${checkedPath}`);
    }
  }
  const sourceRoot = resolve(packageRoot, 'src');
  const currentFiles = new Set(writtenFiles.map(({ name }) => resolve(packageRoot, name)));

  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
        if ((await readdir(file)).length === 0) {
          await rmdir(file);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.ts.map')) {
        const rel = relative(outputRoot, file);
        const stem = rel.endsWith('.d.ts.map') ? rel.slice(0, -9) : rel.slice(0, -5);
        if (
          !existsSync(resolve(sourceRoot, `${stem}.ts`)) &&
          !existsSync(resolve(sourceRoot, `${stem}.mts`))
        ) {
          await unlink(file);
        }
      } else if (
        (entry.name.endsWith('.mjs') || entry.name.endsWith('.mjs.map')) &&
        !currentFiles.has(file)
      ) {
        await unlink(file);
      } else if (entry.name.endsWith('.tsbuildinfo') && !ACTIVE_TSBUILDINFO.has(entry.name)) {
        await unlink(file);
      }
    }
  }

  await visit(outputRoot);
}

function waterDistCleanup(): NonNullable<Options['plugins']> {
  return [
    {
      name: 'prune-obsolete-water-dist',
      async buildEnd({ writtenFiles }) {
        if (this.format === 'esm') {
          await pruneObsoleteWaterArtifacts(this.options.outDir, writtenFiles);
        }
      },
    },
  ];
}

export default defineConfig([
  {
    ...baseTsupConfig,
    clean: false,
    entry: {
      index: 'src/index.ts',
      internal: 'src/internal.ts',
      content: 'src/content.ts',
      scene: 'src/scene.ts',
      render: 'src/render.ts',
      app: 'src/app.ts',
    },
    splitting: true,
    plugins: [...(baseTsupConfig.plugins ?? []), ...waterDistCleanup()],
    esbuildPlugins: [
      {
        name: 'wgsl-source',
        setup(build) {
          build.onLoad({ filter: /\.wgsl\?raw$/ }, async ({ path }) => {
            const source = await readFile(path.slice(0, -4), 'utf8');
            return { contents: stripWgslComments(source), loader: 'text' };
          });
          build.onResolve({ filter: /\.wgsl\?raw$/ }, ({ path, resolveDir }) => ({
            path: resolve(resolveDir, path),
          }));
        },
      },
    ],
    // Native ESM browser hosts may disable Vite dependency discovery.
    noExternal: ['cdt2d'],
  },
]);
