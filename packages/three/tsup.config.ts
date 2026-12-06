import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';
import { upstreamThreeAddon } from './scripts/addon-source.mjs';

const core = fileURLToPath(new URL('./src/addon-core.ts', import.meta.url));
const manifest = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { exports: Record<string, unknown> };
const resolveAddon = createRequire(import.meta.url).resolve;
const upstreamDeclarations = new Map<string, string>();
const addons = Object.fromEntries(
  Object.keys(manifest.exports).flatMap((path) => {
    const upstream = upstreamThreeAddon(path);
    if (upstream === undefined) return [];
    const entry = path.slice(2, -3);
    const local = `src/${entry}.ts`;
    if (existsSync(new URL(local, import.meta.url))) return [[entry, local]];
    upstreamDeclarations.set(entry, upstream);
    return [[entry, resolveAddon(upstream)]];
  }),
);

export default defineConfig([
  {
    ...baseTsupConfig,
    entry: {
      index: 'src/index.ts',
      tsl: 'src/tsl.ts',
      ...addons,
    },
    splitting: true,
    async onSuccess() {
      // Custom entries get declarations from tsc. Passthrough entries retain the pinned addon types.
      await Promise.all(
        Array.from(upstreamDeclarations, ([entry, upstream]) =>
          writeFile(
            new URL(`./dist/${entry}.d.ts`, import.meta.url),
            `export * from '${upstream}';\n`,
          ),
        ),
      );
      // Emit upstream Draco Web WASM/JS decoder assets referenced by DRACOLoader's import.meta.url fallback.
      const dracoAssets = [
        'draco_decoder.wasm',
        'draco_wasm_wrapper.js',
        'draco_decoder.js',
        'gltf/draco_wasm_wrapper.js',
        'gltf/draco_decoder.wasm',
      ];
      for (const rel of dracoAssets) {
        const src = resolveAddon(`three/examples/jsm/libs/draco/${rel}`);
        const dst = fileURLToPath(new URL(`./dist/addons/libs/draco/${rel}`, import.meta.url));
        mkdirSync(dirname(dst), { recursive: true });
        cpSync(src, dst);
      }
    },
    external: [/^@forgeax\/engine-/],
    noExternal: [/^three(?:\/|$)/],
    esbuildPlugins: [
      {
        name: 'three-cpu-identity',
        setup(build) {
          // Addons and the facade must share source constructors, never the facade runtime or a separate upstream bundle.
          build.onResolve({ filter: /^three$/ }, () => ({ path: core }));
        },
      },
    ],
  },
  {
    ...baseTsupConfig,
    clean: false,
    splitting: false,
    entry: {
      'host/index': 'src/host/index.ts',
      'host/three': 'src/host/three.ts',
    },
  },
]);
