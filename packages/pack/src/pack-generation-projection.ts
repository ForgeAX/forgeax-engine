import ts from 'typescript';
import {
  isDynamicImportCall,
  type PackAuthoringDeclaration,
  packSourceFailure,
  parseSourceAst,
  readPackAuthoringDeclaration,
  staticModuleSpecifier,
  transformSourceAst,
  walkSourceAst,
} from './pack-authoring-literals.js';

// These entry points contain pure authoring vocabulary/factories, with no filesystem or module loader.
const imports = new Set([
  '@forgeax/engine/types',
  '@forgeax/engine/math',
  '@forgeax/engine/geometry',
  '@forgeax/engine/modeling',
  '@forgeax/engine/modeling/bake',
  '@forgeax/engine/modeling/quad',
  '@forgeax/engine/modeling/recipes',
  '@forgeax/engine/modeling/surface',
  '@forgeax/engine/pack/source',
  '@forgeax/engine-types',
  '@forgeax/engine-math',
  '@forgeax/engine-geometry',
  '@forgeax/engine-modeling',
  '@forgeax/engine-modeling/bake',
  '@forgeax/engine-modeling/quad',
  '@forgeax/engine-modeling/recipes',
  '@forgeax/engine-modeling/surface',
  '@forgeax/engine-pack/source',
  '@forgeax/engine/pack/guid',
  '@forgeax/engine-pack/guid',
  // Pure WASM simplification over build outputs; Mesh LOD requests (design X4).
  '@forgeax/engine/import/mesh-lod-generator',
  '@forgeax/engine-import/mesh-lod-generator',
]);
const namedImports = new Map<string, ReadonlySet<string>>();
for (const [entry, names] of Object.entries({
  render: new Set([
    'Materials',
    'Camera',
    'CameraView',
    'DynamicResolution',
    'MeshFilter',
    'MeshRenderer',
    'DirectionalLight',
    'PointLight',
    'SpotLight',
    'ReflectionProbe',
    'REFLECTION_PROBE_UPDATE_ON_CHANGE',
    'perspective',
    'orthographic',
    'ANTIALIAS_FXAA',
    'ANTIALIAS_TAA',
    'Atmosphere',
    'VolumetricCloudLayer',
    'Fog',
    'FogModeValue',
    'SKYBOX_MODE_CUBEMAP',
    'SkyboxBackground',
    'Skylight',
    'TONEMAP_ACES_FILMIC',
    'BLOOM_DISABLED',
    'BLOOM_ENABLED',
    'CAMERA_EXPOSURE_MODE_AUTO',
    'CAMERA_EXPOSURE_MODE_MANUAL',
  ]),
  scene: new Set([
    'Name',
    'Transform',
    'ChildOf',
    'Children',
    'Mobility',
    'WaterZoneInstance',
    'WaterBodyInstance',
    'WaterTerrainProvider',
  ]),
  terrain: new Set(['Terrain']),
  water: new Set([
    'SIMPLE_GERSTNER_WAVE_GENERATOR_ID',
    'WATER_MATERIAL_FAMILY_KEYS',
    'WATER_SURFACE_PARAMETERS',
    'WATER_UNDERWATER_PARAMETERS',
    'buildWaterMaterialFamily',
    'waterMaterialFamilySlots',
  ]),
  physics: new Set([
    'CharacterController',
    'Collider',
    'ColliderShapeValue',
    'RigidBody',
    'RigidBodyTypeValue',
  ]),
  'geometry/skinning': new Set(['Skin']),
  // The pointer-target marker is authored data; its plugin and resource are runtime.
  'runtime/picking': new Set(['Pickable']),
})) {
  namedImports.set(`@forgeax/engine/${entry}`, names);
  namedImports.set(`@forgeax/engine-${entry}`, names);
}
const ambient = new Set([
  'process',
  'global',
  'globalThis',
  'window',
  'self',
  'document',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'Worker',
  'require',
  'eval',
  'Function',
  '__filename',
  '__dirname',
  'module',
  'Bun',
  'Deno',
  'Reflect',
  'Proxy',
]);
const reflection = new Set([
  'constructor',
  '__proto__',
  'prototype',
  'getPrototypeOf',
  'setPrototypeOf',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
]);
const indexGuard = '__forgeaxGenerationIndex';

// Undefined when every binding is a named import on the allowed list.
function namedImportRejection(
  node: ts.ImportDeclaration | ts.ExportDeclaration,
  specifier: string,
  allowed: ReadonlySet<string>,
): string | undefined {
  const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
  const bindings = clause?.namedBindings;
  const list = `allowed: ${[...allowed].join(', ')}`;
  if (!bindings || !ts.isNamedImports(bindings) || clause?.name)
    return `import named bindings from ${specifier}; ${list}`;
  const rejected = bindings.elements
    .map((item) => item.propertyName?.text ?? item.name.text)
    .filter((name) => !allowed.has(name));
  return rejected.length > 0
    ? `${rejected.join(', ')} from ${specifier}: not on the live generation list; ${list}`
    : undefined;
}

/** Opt-in source closure contract; old Packs retain their existing executable module surface. */
export function projectPackGenerationModules(
  entry: string,
  sources: Readonly<Record<string, string>>,
  declaration: PackAuthoringDeclaration,
): Readonly<Record<string, string>> {
  const projected: Record<string, string> = {};
  for (const [path, source] of Object.entries(sources)) {
    const parsed = readPackAuthoringDeclaration(path, source);
    const metadata = path === entry ? declaration : parsed.ok ? parsed.value : undefined;
    const executable = metadata?.generationSource ?? source;
    const file = parseSourceAst(path, executable);
    // The reason leads the hint, so a clipped one-line summary still names it.
    const reject = (reason: string): never => {
      throw {
        ...packSourceFailure(path, `live generation isolation: ${reason}`),
        expected: 'live generation imports',
        hint: `${reason}; Packs declaring parameters run in live generation isolation — remove parameters or move runtime-only imports into a separate Pack without parameters`,
      };
    };
    walkSourceAst(file, (node) => {
      const specifier = staticModuleSpecifier(node);
      if (
        specifier !== undefined &&
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      ) {
        const allowed = namedImports.get(specifier);
        if (allowed) {
          const reason = namedImportRejection(node, specifier, allowed);
          if (reason) reject(reason);
        } else if (
          specifier.includes('?') ||
          (!specifier.startsWith('.') && !imports.has(specifier))
        )
          reject(`import ${specifier} is not a pure generation dependency`);
      }
      if (ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node))
        reject('module self-reading is unavailable');
      if (isDynamicImportCall(node))
        reject('declare dependencies with static imports or readByGuid');
      if (ts.isIdentifier(node) && ambient.has(node.text))
        reject(`ambient ${node.text} is unavailable`);
      if (ts.isIdentifier(node) && (reflection.has(node.text) || node.text === indexGuard))
        reject('reflection and reserved generation helpers are unavailable');
      if (ts.isStringLiteral(node) && reflection.has(node.text))
        reject('dynamic code construction is unavailable');
    });
    // Dynamic indexing remains useful for generated arrays. A runtime number
    // guard closes computed-property escapes without attempting JS type inference.
    // Named object fields use explicit static keys in the opt-in generation surface.
    let guarded = false;
    const printed = transformSourceAst(
      file,
      (context) => (root) => {
        const rewrite: ts.Visitor = (node) => {
          const child = ts.visitEachChild(node, rewrite, context);
          if (
            !ts.isElementAccessExpression(child) ||
            ts.isStringLiteral(child.argumentExpression) ||
            ts.isNumericLiteral(child.argumentExpression)
          )
            return child;
          guarded = true;
          return context.factory.updateElementAccessExpression(
            child,
            child.expression,
            context.factory.createCallExpression(
              context.factory.createIdentifier(indexGuard),
              undefined,
              [child.argumentExpression],
            ),
          );
        };
        return ts.visitNode(root, rewrite) as ts.SourceFile;
      },
      undefined,
      'Missing generation source projection',
    );
    projected[path] = guarded
      ? `function ${indexGuard}(value) { if (typeof value !== 'number') throw new TypeError('Live Pack generation permits numeric dynamic indices only; use static keys for objects'); return value; }\n${printed}`
      : executable;
  }
  return projected;
}
