// Runtime is the default. Exceptions name an owning tool or platform entry,
// never an existing violation count. New packages inherit the runtime rules.
export const TOOL_OWNERS = new Map([
  ['devkit', 'Node project build, development and CLI host'],
  ['mesh-io', 'Node-only source-format import and static mesh export workers'],
  ['vfx-compiler', 'Offline VFX program compiler'],
  ['vite-plugin-pack', 'Explicit Vite asset adapter'],
  ['vite-plugin-shader', 'Explicit Vite shader adapter'],
]);

// The program compiler is portable. Only these file/process adapters own Node inputs.
export const NODE_TOOL_ENTRIES = new Map([
  ['packages/shader-compiler/src/index.ts', 'Node authoring and cooker umbrella'],
  ['packages/shader-compiler/src/compiler-fingerprint.ts', 'Node source/compiler fingerprint'],
  ['packages/shader-compiler/src/program-compiler.ts', 'Node bounded program reuse host'],
  ['packages/shader-compiler/src/texture-generator-cooker.ts', 'Node texture-generator producer'],
  ['packages/shader-compiler/src/material/pack-cooker.ts', 'Node material file discovery and cook'],
  ['packages/shader-compiler/src/material/pack-variant-reuse.ts', 'Node cook reuse hashing'],
  ['packages/shader-compiler/src/material/node-program-compiler.ts', 'Node program worker host'],
  ['packages/shader-compiler/src/material/node-material-cooker.ts', 'Node material worker host'],
]);

const PORTABLE_SHADER_PROGRAM_EXPORTS = new Set([
  '@forgeax/engine-shader-compiler/program',
  '@forgeax/engine/shader-compiler/program',
  '@forgeax/engine-shader-compiler/naga',
  '@forgeax/engine/shader-compiler/naga',
]);

export const HOST_ENVIRONMENT_ENTRIES = new Map([
  ['packages/image/src/node-encode-pool.ts', 'Node-only offline image encoder process host'],
  ['packages/pack/src/catalog-builder.ts', 'Node offline catalog producer'],
  ['packages/pack/src/scriptable-pack-node.ts', 'Node scriptable Pack process host'],
  ['packages/pack/src/scriptable-pack-worker.ts', 'Node isolated authoring worker'],
  ['packages/font/src/atlas-generator.ts', 'Node MSDF worker and resource host'],
  ['packages/font/src/font-importer.ts', 'Offline Node font importer hosting the MSDF worker'],
  ['packages/font/src/cli-font.ts', 'Node font authoring CLI entry'],
  ['packages/import/src/build-production.ts', 'Node offline asset build coordinator'],
  ['packages/import/src/scriptable-pack-product-cache.ts', 'Node scriptable Pack product cache'],
  [
    'packages/import/src/scriptable-pack-transport-cache.ts',
    'Node Scriptable Pack transport metadata cache',
  ],
  ['packages/import/src/index.ts', 'Node export branch; the browser branch has a separate entry'],
  ['packages/pack/src/build.ts', 'Node-only Pack build entry'],
  ['packages/pack/src/cli-asset.ts', 'Node-only asset CLI entry'],
  ['packages/pack/src/pack-authoring-node.ts', 'Node authoring process entry'],
  ['packages/pack/src/scanner.ts', 'Filesystem Pack scanner entry'],
]);

export const NODE_SOURCE_SCOPES = new Map([
  ['packages/render-kernel/src/desktop/', 'Explicit opt-in Node native wgpu render thread backend'],
  ['packages/rhi-debug/src/vite/', 'Explicit Vite capture transport export'],
  ['packages/modeling/src/tools/', 'Explicit Node modeling tool entry'],
]);

export const SOURCE_ASSET_PRODUCERS = new Map([
  ['packages/terrain/src/render.ts', 'Terrain tsup text loader owns Terrain WGSL inlining'],
  [
    'packages/shader/src/scene-velocity-source.ts',
    'Shader tsup text loader owns velocity WGSL inlining',
  ],
  [
    'packages/shader/src/embedded-wgsl.ts',
    'Shader tsup text loader embeds standalone runtime WGSL',
  ],
  [
    'packages/shader/src/hzb-ssr-ssao-wgsl.ts',
    'Shader tsup text loader owns HZB, SSR and SSAO WGSL inlining',
  ],
  [
    'packages/shader/src/hzb-ssr-common-wgsl.ts',
    'Shader tsup text loader owns shared HZB/SSR/SSAO WGSL helpers',
  ],
  ['packages/shader/src/hzb-wgsl.ts', 'Shader tsup text loader owns HZB WGSL inlining'],
  ['packages/shader/src/ssr-wgsl.ts', 'Shader tsup text loader owns SSR WGSL inlining'],
  ['packages/shader/src/ssao-gtao-wgsl.ts', 'Shader tsup text loader owns SSAO/GTAO WGSL inlining'],
  [
    'packages/shader/src/atmosphere-source.ts',
    'Shader tsup text loader owns atmosphere WGSL inlining',
  ],
  [
    'packages/shader/src/standard-output-source.ts',
    'Shader tsup text loader owns standard-output WGSL inlining',
  ],
  [
    'packages/shader/src/subsurface-source.ts',
    'Shader tsup text loader owns subsurface WGSL inlining',
  ],
  ['packages/shader/src/tsr-source.ts', 'Shader tsup text loader owns TSR WGSL inlining'],
  [
    'packages/shader/src/surface-host-source.ts',
    'Shader tsup text loader owns canonical surface-host WGSL inlining',
  ],
  [
    'packages/shader/src/kernel/pipeline-wgsl-assets.ts',
    'Shader tsup text loader owns render-kernel pipeline WGSL asset inlining',
  ],
  [
    'packages/shader/src/render-wgsl-assets.ts',
    'Shader tsup text loader owns render package WGSL asset inlining',
  ],
  [
    'packages/water/src/shaders/embedded.ts',
    'Water tsup text loader embeds Water plugin runtime WGSL',
  ],
]);

export const TOOL_SOURCE_SCOPES = new Map([
  ['packages/rhi-debug/src/vite/', 'Explicit Vite capture transport export'],
  ['packages/three/src/build/', 'Explicit offline Three material cooker export'],
]);

export const TOOL_SOURCE_ENTRIES = new Map([
  ['packages/image/src/node-encode-pool.ts', 'Node-only offline image encoder process host'],
  ['packages/pack/src/author-closure.ts', 'Offline Pack source closure analyzer'],
  ['packages/pack/src/build.ts', 'Node-only Pack authoring and build entry'],
  ['packages/pack/src/catalog-builder.ts', 'Node offline catalog producer'],
  ['packages/pack/src/cli-asset.ts', 'Node-only asset CLI entry'],
  ['packages/pack/src/evidence/source-inventory.ts', 'Node Pack source inventory helper'],
  ['packages/pack/src/pack-authoring-document.ts', 'Pack authoring source AST reader'],
  ['packages/pack/src/pack-authoring-drafts-node.ts', 'Node Pack authoring draft manager'],
  ['packages/pack/src/pack-authoring-literals.ts', 'Pack authoring declaration AST reader'],
  ['packages/pack/src/pack-authoring-node.ts', 'Node Pack authoring process entry'],
  ['packages/pack/src/pack-generation-projection.ts', 'Pack authoring AST projection'],
  ['packages/pack/src/pack-source-index.ts', 'Node Pack source index and static parent resolver'],
  ['packages/pack/src/scanner.ts', 'Filesystem Pack scanner entry'],
  ['packages/pack/src/scriptable-pack-node.ts', 'Node scriptable Pack process host'],
  ['packages/pack/src/scriptable-pack-source-snapshot.ts', 'Scriptable Pack source AST snapshot'],
  ['packages/pack/src/scriptable-pack-worker.ts', 'Node isolated authoring worker'],
  ['packages/fbx/src/cli-fbx.ts', 'Node FBX import CLI'],
  ['packages/gltf/src/cli-gltf.ts', 'Node glTF import CLI'],
  ['packages/import/src/build-production.ts', 'Node offline asset build coordinator'],
  ['packages/import/src/catalog-inventory.ts', 'Node catalog inventory producer'],
  ['packages/import/src/index.ts', 'Node-conditioned import entry'],
  ['packages/import/src/pack-projection.ts', 'Node Pack build projection'],
  ['packages/import/src/scriptable-pack-build.ts', 'Node scriptable Pack producer'],
  ['packages/import/src/scriptable-pack-host.ts', 'Node scriptable Pack host'],
  ['packages/import/src/source-package-publication.ts', 'Node source package publication'],
  ['packages/import/src/source-package.ts', 'Node source package producer'],
  ['packages/import/src/source-path.ts', 'Node Pack source path resolver'],
  [
    'packages/import/src/scriptable-pack-transport-cache.ts',
    'Node Scriptable Pack transport cache helper',
  ],
  ['packages/modeling/src/tools/capture-worker.ts', 'Node modeling capture tool'],
]);

export const MIXED_TOOL_DEPENDENCIES = new Map([
  [
    'rhi-debug',
    {
      dependencies: new Set(['vite']),
      reason:
        'Only the explicit ./vite subpath serves Vite dev-server capture uploads; runtime and browser entries remain Vite-free.',
    },
  ],
  [
    'runtime',
    {
      dependencies: new Set(['@forgeax/engine-shader-compiler']),
      reason:
        'The host lazily imports only the portable /program service for source-template publications; Node cooker entries remain forbidden.',
    },
  ],
  [
    'pack',
    {
      dependencies: new Set(['typescript']),
      reason:
        'Only explicit Node authoring and scanning entries use TypeScript; public runtime entries remain compiler-free.',
    },
  ],
  [
    'three',
    {
      dependencies: new Set(['@forgeax/engine-shader-compiler']),
      reason:
        'Only the explicit build subpath imports the offline cooker; player entries remain runtime.',
    },
  ],
]);

const PACK_NODE_EXPORTS = new Set([
  'build',
  'cli-asset',
  'native-cooker',
  'scanner',
  'source-node',
]);

export function isPackToolSpecifier(specifier) {
  const subpath =
    /^@forgeax\/engine-pack\/([^/]+)$/.exec(specifier)?.[1] ??
    /^@forgeax\/engine\/pack\/([^/]+)$/.exec(specifier)?.[1];
  return subpath !== undefined && PACK_NODE_EXPORTS.has(subpath);
}

export function sourceAuthority(file) {
  const owner = file.split('/')[1];
  const sourceFile = file.replace('/dist/', '/src/').replace(/\.[cm]?js$/, '.ts');
  const engineFacade = /^packages\/engine\/dist\/facades\/(.+)\.mjs$/.exec(file)?.[1];
  const engineCliEntry = file === 'packages/engine/dist/bin/forgeax.mjs';
  const engineToolEntry =
    engineCliEntry || (engineFacade && isBuildTool(`@forgeax/engine/${engineFacade}`));
  const tool = TOOL_OWNERS.has(owner) || NODE_TOOL_ENTRIES.has(sourceFile);
  return {
    tools:
      tool ||
      Boolean(engineToolEntry) ||
      TOOL_SOURCE_ENTRIES.has(sourceFile) ||
      [...TOOL_SOURCE_SCOPES.keys()].some((prefix) => sourceFile.startsWith(prefix)),
    environment:
      tool ||
      engineCliEntry ||
      HOST_ENVIRONMENT_ENTRIES.has(sourceFile) ||
      [...NODE_SOURCE_SCOPES.keys()].some((prefix) => sourceFile.startsWith(prefix)),
    metadata: owner?.startsWith('vite-plugin-') === true,
    assets:
      SOURCE_ASSET_PRODUCERS.has(file) ||
      file.startsWith('packages/shader/src/kernel/wgsl-slices/') ||
      file.startsWith('packages/shader/src/embedded/') ||
      /^packages\/shader\/src\/render-assets-[a-z-]+\.ts$/.test(file),
  };
}

export function isBuildTool(specifier) {
  const engineOwner = /^@forgeax\/engine(?:-|\/)([^/]+)(?:\/|$)/.exec(specifier)?.[1];
  return (
    /^(?:vite|vitest|esbuild|rollup|rolldown|webpack|parcel|tsup|typescript)(?:\/|$)/.test(
      specifier,
    ) ||
    /^@(?:vitejs|vitest|esbuild|rollup|rolldown|webpack|parcel)\//.test(specifier) ||
    /^@(?:babel|swc|rspack|rsbuild)\/core(?:\/|$)/.test(specifier) ||
    isPackToolSpecifier(specifier) ||
    /^@forgeax\/engine(?:-|\/)image\/encode-pool(?:\/|$)/.test(specifier) ||
    /^@forgeax\/engine-vite-plugin-/.test(specifier) ||
    TOOL_OWNERS.has(engineOwner) ||
    (engineOwner === 'shader-compiler' && !PORTABLE_SHADER_PROGRAM_EXPORTS.has(specifier)) ||
    /^@forgeax\/engine(?:-|\/)rhi-debug\/vite(?:\/|$)/.test(specifier) ||
    /^@forgeax\/engine(?:-|\/)three\/build(?:\/|$)/.test(specifier) ||
    specifier.startsWith('virtual:')
  );
}

const ENGINE_DEPENDENCY_SPECIFIER = /^@forgeax\/engine(?:-|\/|$)/;
const GEOMETRY_WASM_FORBIDDEN_PATTERN =
  /modeling_kernel(?:_[a-z0-9]+)?\.wasm|@forgeax\/modeling-kernel\/wasm|@forgeax\/modeling-kernel-wasm/;
const GEOMETRY_KERNEL_FORBIDDEN_IMPORT =
  /^@forgeax\/modeling-kernel(?:\/(?:poly|core|offline|solid))?$|^@forgeax\/engine(?:-|\/)modeling(?:\/|$)/;
const POLY_FULL_WASM_FORBIDDEN_PATTERN =
  /(?:^|[^_A-Za-z0-9])modeling_kernel\.wasm(?:\.gz)?(?![_A-Za-z0-9])|@forgeax\/modeling-kernel\/wasm(?!\/poly)/;
const CORE_OTHER_WASM_FORBIDDEN_PATTERN =
  /(?:^|[^_A-Za-z0-9])modeling_kernel(?:_(?:poly|offline|full))?\.wasm(?:\.gz)?(?![_A-Za-z0-9])|@forgeax\/modeling-kernel\/wasm(?!\/solid(?![_A-Za-z0-9/-]))/;

export function checkModelingKernelManifestBoundary(name, manifest) {
  if (name !== 'modeling-kernel' && manifest.name !== '@forgeax/modeling-kernel') return [];
  const violations = [];
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
  ]) {
    const raw = manifest[field];
    const entries = Array.isArray(raw)
      ? raw
      : raw !== null && typeof raw === 'object'
        ? Object.keys(raw)
        : [];
    for (const dependency of entries) {
      if (ENGINE_DEPENDENCY_SPECIFIER.test(dependency)) {
        violations.push({
          file: `packages/${name}/package.json`,
          line: 1,
          code: 'modeling-kernel-engine-dependency',
          message: `${dependency} must not be declared in @forgeax/modeling-kernel (${field}); modeling-kernel must stay engine-agnostic.`,
        });
      }
    }
  }
  return violations;
}

export function isModelingKernelFile(file) {
  return file.startsWith('packages/modeling-kernel/');
}

export function isGeometryPackageFile(file) {
  return file.startsWith('packages/geometry/');
}

export function isGeometryWasmIsolatedFile(file) {
  return (
    isGeometryPackageFile(file) ||
    file === 'packages/modeling-kernel/src/geometry.ts' ||
    /^packages\/modeling-kernel\/dist\/geometry(?:\.|\/)/.test(file)
  );
}

export function isForbiddenModelingKernelImport(specifier) {
  return ENGINE_DEPENDENCY_SPECIFIER.test(specifier);
}

export function isForbiddenGeometryRootKernelImport(specifier) {
  return GEOMETRY_KERNEL_FORBIDDEN_IMPORT.test(specifier);
}

export function findGeometryWasmReferenceLine(source) {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (GEOMETRY_WASM_FORBIDDEN_PATTERN.test(lines[index])) return index + 1;
  }
  return undefined;
}

export function isPolyWasmIsolatedFile(file) {
  return (
    file === 'packages/modeling-kernel/src/wasm-poly.ts' ||
    file === 'packages/modeling-kernel/wasm-poly-node.mjs' ||
    /^packages\/modeling-kernel\/dist\/wasm-poly(?:\.|\/)/.test(file)
  );
}

export function findPolyFullWasmReferenceLine(source) {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (POLY_FULL_WASM_FORBIDDEN_PATTERN.test(lines[index])) return index + 1;
  }
  return undefined;
}

export function isCoreWasmIsolatedFile(file) {
  return (
    file === 'packages/modeling-kernel/src/wasm-solid.ts' ||
    file === 'packages/modeling-kernel/wasm-solid-node.mjs' ||
    /^packages\/modeling-kernel\/dist\/wasm-solid(?:\.|\/)/.test(file)
  );
}

export function findCoreOtherWasmReferenceLine(source) {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (CORE_OTHER_WASM_FORBIDDEN_PATTERN.test(lines[index])) return index + 1;
  }
  return undefined;
}
