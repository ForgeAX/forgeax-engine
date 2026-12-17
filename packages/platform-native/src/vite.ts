// Node-only Vite build plugin helpers for Zero-Node V8 Native Host bundles.
// Isolated in subpath `@forgeax/engine-platform-native/vite` so runtime core has zero `node:*` imports.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface NativeV8VitePluginContext {
  error(message: string): never;
  emitFile(asset: { type: 'asset'; fileName: string; source: string | Uint8Array }): string;
}

export interface NativeV8ViteBundleItem {
  readonly type: 'asset' | 'chunk';
  readonly fileName: string;
  readonly source?: string | Uint8Array;
}

export interface NativeV8VitePlugin {
  readonly name: string;
  readonly enforce?: 'pre' | 'post';
  resolveId?(
    this: NativeV8VitePluginContext,
    source: string,
    importer?: string,
  ): string | null | undefined;
  load?(id: string): string | null | undefined;
  transform?(code: string, id: string): { code: string; map: null } | null;
  generateBundle?: {
    readonly order?: 'pre' | 'post';
    handler(
      this: NativeV8VitePluginContext,
      options: unknown,
      bundle: Record<string, NativeV8ViteBundleItem>,
    ): void;
  };
}

export const DEFAULT_ZERO_WASM_STUBS: readonly string[] = [
  '../pkg/ui-native.mjs',
  '../pkg/basis_transcoder.mjs',
  '../pkg/render_wasm.js',
  '../pkg/rapier-native.mjs',
  '../pkg/rapier.mjs',
  '../pkg/rapier-simd.mjs',
];

export interface ResolveForgeaxEngineRootOptions {
  readonly candidateRoots?: readonly (string | undefined)[];
  readonly sdkEngineLinkPath?: string;
}

export function resolveForgeaxEngineRoot(options: ResolveForgeaxEngineRootOptions): string {
  for (const candidate of options.candidateRoots ?? []) {
    if (candidate && existsSync(resolve(candidate, 'packages/engine'))) {
      return resolve(candidate);
    }
  }
  if (options.sdkEngineLinkPath && existsSync(options.sdkEngineLinkPath)) {
    return resolve(realpathSync(options.sdkEngineLinkPath), '../..');
  }
  throw new Error('Unable to locate ForgeaX engine checkout.');
}

export function createDefaultEnginePackageAliases(
  engineRoot: string,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    '@forgeax/engine': resolve(engineRoot, 'packages/engine/dist/index.mjs'),
    '@forgeax/engine/three': resolve(engineRoot, 'packages/three/dist/index.mjs'),
    '@forgeax/engine/three/tsl': resolve(engineRoot, 'packages/three/dist/tsl.mjs'),
    '@forgeax/engine/render': resolve(engineRoot, 'packages/render/dist/index.mjs'),
    '@forgeax/engine/scene': resolve(engineRoot, 'packages/scene/dist/index.mjs'),
    '@forgeax/engine/geometry': resolve(engineRoot, 'packages/geometry/dist/index.mjs'),
    '@forgeax/engine-three': resolve(engineRoot, 'packages/three/dist/index.mjs'),
    '@forgeax/engine-ui-blitz': resolve(engineRoot, 'packages/ui-blitz/dist/index.mjs'),
    '@forgeax/engine-ui': resolve(engineRoot, 'packages/ui/dist/index.mjs'),
    '@forgeax/engine-ui/native-bundle': resolve(engineRoot, 'packages/ui/dist/native-bundle.mjs'),
    '@forgeax/engine-ui/authoring': resolve(engineRoot, 'packages/ui/dist/authoring/index.mjs'),
    '@forgeax/engine-render-kernel': resolve(engineRoot, 'packages/render-kernel/dist/index.mjs'),
    '@forgeax/engine-render-kernel/native-cabi': resolve(
      engineRoot,
      'packages/render-kernel/dist/native-cabi.mjs',
    ),
    '@forgeax/engine-native-runtime': resolve(engineRoot, 'packages/native-runtime/dist/index.mjs'),
    '@forgeax/engine-native-runtime/cabi': resolve(
      engineRoot,
      'packages/native-runtime/dist/cabi.mjs',
    ),
    '@forgeax/engine-native-runtime/batch': resolve(
      engineRoot,
      'packages/native-runtime/dist/batch.mjs',
    ),
    '@forgeax/engine-platform-native': resolve(
      engineRoot,
      'packages/platform-native/dist/index.mjs',
    ),
    '@forgeax/engine-platform-native/web-compat': resolve(
      engineRoot,
      'packages/platform-native/dist/web-compat.mjs',
    ),
    '@forgeax/engine-runtime': resolve(engineRoot, 'packages/runtime/dist/index.mjs'),
    '@forgeax/engine-runtime/internal/backend-selection': resolve(
      engineRoot,
      'packages/runtime/dist/internal-backend-selection.mjs',
    ),
    '@forgeax/engine/physics': resolve(engineRoot, 'packages/physics/dist/index.mjs'),
    '@forgeax/engine/physics-rapier3d': resolve(
      engineRoot,
      'packages/physics-rapier3d/dist/index.mjs',
    ),
    '@forgeax/engine/physics-rapier3d/native': resolve(
      engineRoot,
      'packages/physics-rapier3d/dist/native.mjs',
    ),
    '@forgeax/engine/physics-rapier2d': resolve(
      engineRoot,
      'packages/physics-rapier2d/dist/index.mjs',
    ),
    '@forgeax/engine/physics-rapier2d/native': resolve(
      engineRoot,
      'packages/physics-rapier2d/dist/native.mjs',
    ),
    '@forgeax/engine-physics': resolve(engineRoot, 'packages/physics/dist/index.mjs'),
    '@forgeax/engine-physics/rapier': resolve(engineRoot, 'packages/physics/dist/rapier.mjs'),
    '@forgeax/engine-physics-rapier3d': resolve(
      engineRoot,
      'packages/physics-rapier3d/dist/index.mjs',
    ),
    '@forgeax/engine-physics-rapier3d/native': resolve(
      engineRoot,
      'packages/physics-rapier3d/dist/native.mjs',
    ),
    '@forgeax/engine-physics-rapier3d/wasm-runtime': resolve(
      engineRoot,
      'packages/physics-rapier3d/dist/native.mjs',
    ),
    '@forgeax/engine-physics-rapier2d': resolve(
      engineRoot,
      'packages/physics-rapier2d/dist/index.mjs',
    ),
    '@forgeax/engine-physics-rapier2d/native': resolve(
      engineRoot,
      'packages/physics-rapier2d/dist/native.mjs',
    ),
    '@forgeax/engine-physics-rapier2d/wasm-runtime': resolve(
      engineRoot,
      'packages/physics-rapier2d/dist/native.mjs',
    ),
    '@forgeax/engine-codec': resolve(engineRoot, 'packages/codec/dist/index.mjs'),
    '@forgeax/engine-types': resolve(engineRoot, 'packages/types/dist/index.mjs'),
    '@forgeax/engine-platform': resolve(engineRoot, 'packages/platform/dist/index.mjs'),
    ...overrides,
  };
}

export interface NativeV8ZeroNodePluginOptions {
  readonly engineRoot: string;
  readonly packageAliases?: Readonly<Record<string, string>>;
  readonly extraAliases?: Readonly<Record<string, string>>;
  readonly wasmStubs?: readonly string[];
}

export function createNativeV8ZeroNodePlugin(
  options: NativeV8ZeroNodePluginOptions,
): NativeV8VitePlugin {
  const aliases = createDefaultEnginePackageAliases(options.engineRoot, {
    ...options.packageAliases,
    ...options.extraAliases,
  });
  const stubSet = new Set(options.wasmStubs ?? DEFAULT_ZERO_WASM_STUBS);
  const dracoPath = resolve(
    options.engineRoot,
    'packages/three/dist/addons/loaders/DRACOLoader.mjs',
  );
  const meshoptPath = resolve(
    options.engineRoot,
    'packages/three/dist/addons/libs/meshopt_decoder.module.mjs',
  );

  return {
    name: 'forgeax-native-v8-zero-node',
    enforce: 'pre',
    resolveId(source: string, importer?: string) {
      if (source.startsWith('node:')) {
        this.error(
          `[v8-native] Forbidden node:* import detected during zero-Node V8 Host bundling: "${source}" (imported by ${importer ?? 'unknown'})`,
        );
      }
      if (
        source === 'three/addons/loaders/DRACOLoader.js' ||
        source === 'three/examples/jsm/loaders/DRACOLoader.js'
      ) {
        return dracoPath;
      }
      if (
        source === 'three/addons/libs/meshopt_decoder.module.js' ||
        source === 'three/examples/jsm/libs/meshopt_decoder.module.js' ||
        source === 'meshoptimizer/decoder' ||
        source === 'meshoptimizer/meshopt_decoder.mjs' ||
        source === 'meshoptimizer/meshopt_decoder.module.js'
      ) {
        return meshoptPath;
      }
      if (stubSet.has(source)) return `\0zero-wasm-stub:${source}`;
      const mapped = aliases[source];
      if (mapped) return mapped;
      if (source.startsWith('@forgeax/engine/three/addons/')) {
        const sub = source.slice('@forgeax/engine/three/'.length).replace(/\.js$/, '');
        return resolve(options.engineRoot, 'packages/three/dist', `${sub}.mjs`);
      }
      return null;
    },
    load(id: string) {
      if (id.startsWith('\0zero-wasm-stub:')) {
        return 'export const artifact = Object.freeze({ bytes: 0, sha256: "" }); export async function instantiate() { throw new Error("WASM fallback disabled in Zero-Node V8 Host"); } export default function() { throw new Error("WASM fallback disabled in Zero-Node V8 Host"); }';
      }
      return null;
    },
  };
}

export function createNativeV8UnicodeRegexPlugin(): NativeV8VitePlugin {
  return {
    name: 'forgeax-native-v8-non-icu-unicode-regex',
    transform(code: string, id: string) {
      if (!code.includes('\\p{')) return null;
      if (/\.(?:css|json|svg|html)(?:\?|$)/.test(id)) return null;
      const next = code
        .replaceAll('\\p{Cc}', '\\u0000-\\u001f\\u007f-\\u009f')
        .replaceAll('\\p{Cf}', '\\u00ad\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff')
        .replace(/\\p\{Script=Han\}/g, '[\\u4e00-\\u9fff]')
        .replace(/\\p\{L\}/g, '[A-Za-z\\u00c0-\\u024f\\u0400-\\u04ff\\u4e00-\\u9fff]');
      return next === code ? null : { code: next, map: null };
    },
  };
}

export interface NativeV8DynamicAssetRoot {
  readonly dir: string;
  readonly prefix: string;
  readonly exts?: RegExp;
}

export interface NativeV8UiIndexGroup {
  readonly source: string;
  readonly paths: readonly string[];
}

export interface NativeV8UiBundlePluginOptions {
  readonly engineRoot: string;
  readonly assetRoot: string;
  readonly uiRoots?: readonly string[];
  readonly dynamicAssetRoots?: readonly NativeV8DynamicAssetRoot[];
  readonly indexGroups?: readonly NativeV8UiIndexGroup[];
  readonly dedupeAssetRoots?: boolean;
  readonly pluginName?: string;
}

function collectDirectoryFiles(rootDir: string, baseDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  return readdirSync(rootDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => {
      const parent =
        (entry as unknown as { parentPath?: string; path?: string }).parentPath ??
        entry.path ??
        rootDir;
      return `/${relative(baseDir, resolve(parent, entry.name)).replaceAll('\\', '/')}`;
    });
}

function collectDynamicSrcMap(roots: readonly NativeV8DynamicAssetRoot[]): Map<string, string> {
  const out = new Map<string, string>();
  const defaultExts = /\.(?:svg|png|webp|jpe?g)$/i;
  for (const { dir, prefix, exts = defaultExts } of roots) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.') || !exts.test(entry.name)) continue;
      const parent =
        (entry as unknown as { parentPath?: string; path?: string }).parentPath ??
        entry.path ??
        dir;
      const full = resolve(parent, entry.name);
      const rel = relative(dir, full).replaceAll('\\', '/');
      out.set(`/${prefix.replace(/^\/+|\/+$/g, '')}/${rel}`, full);
    }
  }
  return out;
}

export async function createNativeV8UiBundlePlugin(
  options: NativeV8UiBundlePluginOptions,
): Promise<NativeV8VitePlugin> {
  const { createNativeUiBundle, nativeUiBundleFile } = (await import(
    pathToFileURL(resolve(options.engineRoot, 'packages/ui/dist/native-bundle.mjs')).href
  )) as {
    createNativeUiBundle: (input: Record<string, unknown>) => unknown;
    nativeUiBundleFile: string;
  };
  const uiRoots = options.uiRoots ?? ['/ui/'];
  const dynamic = uiRoots.flatMap((root) =>
    collectDirectoryFiles(resolve(options.assetRoot, root.replace(/^\/+/, '')), options.assetRoot),
  );
  const dynamicSrcAssets = collectDynamicSrcMap(options.dynamicAssetRoots ?? []);
  const dedupe = options.dedupeAssetRoots === true;

  return {
    name: options.pluginName ?? 'forgeax-native-v8-ui-bundle',
    generateBundle: {
      order: 'post',
      handler(_opts, bundle) {
        const emitted = Object.values(bundle).filter((file) => file.type === 'asset');
        const stylesheets = emitted.filter((file) => file.fileName.endsWith('.css'));
        if (stylesheets.length !== 1) {
          this.error('Expected one Vite stylesheet in the native UI output');
        }
        const stylesheet = stylesheets[0];
        if (!stylesheet || stylesheet.source === undefined) {
          this.error('Missing stylesheet source in native UI output');
        }
        const manifest = createNativeUiBundle({
          stylesheet: `/${stylesheet.fileName}`,
          css: stylesheet.source.toString(),
          emitted: emitted.map((file) => `/${file.fileName}`),
          dynamic: [
            ...(options.indexGroups ?? []),
            { source: 'native UI asset roots', paths: dynamic },
            { source: 'dynamic src UI assets', paths: [...dynamicSrcAssets.keys()] },
          ],
          stage: (path: string) => {
            const srcFile = dynamicSrcAssets.get(path);
            if (srcFile && existsSync(srcFile)) {
              this.emitFile({
                type: 'asset',
                fileName: path.slice(1),
                source: readFileSync(srcFile),
              });
              return true;
            }
            if (!uiRoots.some((root) => path.startsWith(root))) return false;
            const local = resolve(options.assetRoot, path.slice(1));
            if (!existsSync(local)) return false;
            if (!dedupe) {
              this.emitFile({
                type: 'asset',
                fileName: path.slice(1),
                source: readFileSync(local),
              });
            }
            return true;
          },
        });
        this.emitFile({
          type: 'asset',
          fileName: nativeUiBundleFile,
          source: JSON.stringify(manifest),
        });
      },
    },
  };
}

export function createNativeV8WorkerPlugins(
  options: NativeV8ZeroNodePluginOptions,
): NativeV8VitePlugin[] {
  return [createNativeV8ZeroNodePlugin(options), createNativeV8UnicodeRegexPlugin()];
}

export interface NativeV8BuildDefaultsOptions {
  readonly outDir: string;
  readonly input: string;
  readonly entryFileNames?: string;
}

export function createNativeV8BuildDefaults(options: NativeV8BuildDefaultsOptions) {
  return {
    cssCodeSplit: false,
    modulePreload: false,
    reportCompressedSize: false,
    outDir: options.outDir,
    emptyOutDir: true,
    minify: false,
    cssMinify: false,
    target: 'es2022',
    rollupOptions: {
      input: options.input,
      output: {
        entryFileNames: options.entryFileNames ?? 'v8-native.mjs',
        format: 'es' as const,
        codeSplitting: false,
      },
    },
  };
}
