import { materialProgramContextForPass } from '@forgeax/engine-pack/material-cook';
import {
  createMaterialProgramArtifactReceipt,
  GPU_DRIVEN_MATERIAL_ROW_BYTES,
  STANDARD_SHARED_TRANSMISSION_SLOTS,
  standardParallaxSelectable,
  standardProjectionMask,
} from '@forgeax/engine-shader';
import type {
  LightFunctionAtlasFormat,
  MaterialParameter,
  MaterialPass,
  MaterialProgramAbi,
  MaterialProgramAddress,
  MaterialStaticSwitches,
  MaterialSurfaceProgramAbi,
  ParamSchemaEntry,
  ResolvedMaterial,
  Result,
  StandardLayerPlan,
} from '@forgeax/engine-types';
import {
  createMaterialError,
  type DerivedMaterialInterface,
  derive,
  deriveMaterialDynamicInputLayout,
  err,
  inferMaterialParameterKind,
  isPostProcessBinding,
  isStandardRootModule,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  MATERIAL_NUMERIC_LAYOUT,
  MATERIAL_SURFACE_MODEL_PASSES,
  MATERIAL_TEXTURE_LAYOUT,
  type MaterialError,
  type MaterialParameterProjection,
  type MaterialTable,
  materialPassLightMode,
  ok,
  projectMaterialParameterSchema,
  resolveMaterialAsset,
  SINGLE_LAYER_WATER_PASS_OUTPUTS,
  selectMaterialStaticContract,
  sha256,
  standardPhysicalTextureFields,
  validateMaterialOutputs,
  waterDeformationInputLayout,
  waterDeformationInputLayoutHash,
} from '@forgeax/engine-types';
import { compareMaterialBindings } from '../compare-param-schema.js';
import {
  type CompileOptions,
  type CompileResult,
  compileShader,
  type PreparedShaderCompiler,
} from '../compile.js';
import { ShaderError } from '../errors.js';
import { compareDerivedMaterialInterface, validateSceneIndexStorage } from '../reflection.js';
import {
  composeLightFunctionSource,
  composeSurfaceSource,
  digestMaterialSourceClosure,
  hasAuthoredMaterialInterface,
  importedModules,
  type SurfaceComposition,
  type SurfaceCompositionRequest,
} from './compose.js';
import {
  ENGINE_MODULE_ALIASES,
  engineMaterialForwardFog,
  engineMaterialGBuffer,
} from './engine-material-contract.js';
import {
  LIGHT_FUNCTION_BAKE_FORMAT_DEFINES,
  LIGHT_FUNCTION_FRAGMENT_ENTRY,
  LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
  LIGHT_FUNCTION_VERTEX_ENTRY,
  reflectLightFunctionDynamic,
} from './light-function-contract.js';
import { materialLightingResources, materialLightingSources } from './lighting-inputs.js';
import {
  lowerStandardContract,
  lowerStandardPhysicalBindings,
  standardMaterialResourceBindings,
  standardStaticSwitchDefines,
  standardTextureAvailabilityDefine,
} from './lower-standard-contract.js';
import { materialSystemInputs, validateMaterialProgramBindings } from './resource-contract.js';
import { lowerSceneMaterialAddresses } from './scene-material-address.js';
import type { MaterialSourceCatalog, MaterialSourceRecord } from './source-catalog.js';
import { deriveSurfaceShadowPasses } from './surface-shadow';
import { terrainProgramSource } from './terrain-program.js';
import {
  DEFAULT_MATERIAL_VARIANT_CONTEXT,
  lowerMaterialProgramVariantContext,
  type MaterialVariantContext,
} from './variant-context.js';
import { findWgslStructBody, findWgslVertexEntryOpenParen } from './wgsl-tokens.js';

// Compiler-owned template contracts. Runtime never infers this fact from names
// or vertex inputs. Unknown entry points and project vertex templates get no proof.
// Legacy aliases publish the same Engine source and therefore the same proof.
const CANONICAL_POSITION_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  'forgeax_material::standard': ['vs_main', 'vs_temporal'],
  'forgeax_material::pbr-skin': ['vs_main', 'vs_temporal'],
  'forgeax_material::unlit': ['vs_main', 'vs_shadow', 'vs_temporal'],
  'forgeax::default-shadow-caster': ['vs_main'],
};
const STANDARD_POSITION_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  ...CANONICAL_POSITION_ENTRIES,
  ...Object.fromEntries(
    Object.entries(ENGINE_MODULE_ALIASES).flatMap(([canonical, alias]) => {
      const entries = CANONICAL_POSITION_ENTRIES[canonical];
      return entries === undefined ? [] : [[alias, entries]];
    }),
  ),
};

export interface MaterialCookRequest {
  readonly material: string;
  readonly table: MaterialTable;
  readonly sources: MaterialSourceCatalog;
  readonly context?: MaterialVariantContext;
  /** Geometry-owned COLOR_0 fact used when publishing the Standard ABI. */
  readonly vertexColorAvailable?: boolean;
}

export interface MaterialCookedPass {
  readonly pass: string;
  readonly module: string;
  readonly context: MaterialVariantContext;
  /** Exact compiler override, independent of what vertex inputs survive reflection. */
  readonly vertexColorAvailable?: boolean;
  readonly parameters: readonly MaterialParameter[];
  readonly paramSchema: readonly ParamSchemaEntry[];
  readonly generatedModule: string;
  readonly sourceClosure: readonly string[];
  /** Digest of the exact template/Surface/ABI/parameter/transitive closure. */
  readonly sourceClosureDigest: string;
  readonly compile: CompileResult;
  /** Compiler-produced scene-index artifact paired with the direct artifact. */
  readonly sceneCompile?: CompileResult;
  readonly layoutIdentity: string;
  /** Reflected direct ABI; a scene-index entry exists only when separately compiled. */
  readonly abi: MaterialProgramAbi;
  /**
   * Whether the composed Surface reads `SurfaceInput.vertexColor`. Omitted
   * for programs without a Surface slot, whose consumption is unknown.
   */
  readonly readsVertexColor?: boolean;
}

export function selectionAbi(
  abi: MaterialCookedPass['abi'],
  compile: MaterialCookedPass['compile'],
): MaterialCookedPass['abi'] {
  const entryPoints = compile.reflection.entryPoints;
  return { ...abi, ...(entryPoints === undefined ? {} : { entryPoints }) };
}

export type GeneratedMaterialParameterProjection = MaterialParameterProjection;

export interface MaterialCookedAsset {
  readonly resolved: ResolvedMaterial;
  readonly passes: readonly MaterialCookedPass[];
  readonly layerPlan: StandardLayerPlan;
}

export type MaterialCookError = MaterialError | ShaderError;

/** The shared pass preparation can drive either the Node Worker or the prepared WASM compiler. */
export type MaterialCompilation<T, E = MaterialCookError> = Generator<
  [source: string, options: CompileOptions],
  Result<T, E>,
  Result<CompileResult, ShaderError>
>;

function surfaceProgramAbi(
  asset: ResolvedMaterial['asset'],
  standardSurface?: string,
): MaterialSurfaceProgramAbi | undefined {
  const declaration =
    asset.surface ??
    (standardSurface === undefined
      ? undefined
      : { model: 'standard' as const, module: standardSurface });
  if (declaration === undefined) return undefined;
  const dynamic =
    declaration.dynamicInput === undefined
      ? undefined
      : deriveMaterialDynamicInputLayout(declaration.dynamicInput);
  if (dynamic !== undefined && !dynamic.ok) return undefined;
  const layout = dynamic?.value;
  return {
    model: declaration.model,
    ...(declaration.abiVersion === undefined ? {} : { abiVersion: declaration.abiVersion }),
    module: declaration.module,
    inputAbi:
      declaration.model === 'single-layer-water'
        ? 'SingleLayerWaterSurfaceInput'
        : declaration.model === 'single-layer-medium'
          ? 'SingleLayerMediumSurfaceInput'
          : 'SurfaceInput',
    outputAbi:
      declaration.model === 'single-layer-water'
        ? 'SingleLayerWaterSurfaceData'
        : declaration.model === 'single-layer-medium'
          ? 'SingleLayerMediumSurfaceData'
          : 'SurfaceData',
    passes: MATERIAL_SURFACE_MODEL_PASSES[declaration.model],
    ...(declaration.deformation === undefined
      ? {}
      : {
          deformation: {
            ...declaration.deformation,
            inputLayout: waterDeformationInputLayout(),
            inputLayoutHash: waterDeformationInputLayoutHash(),
            outputAbi: 'WaterDeformationOutput' as const,
            variants: ['color', 'depth', 'shadow', 'velocity'] as const,
          },
        }),
    ...(layout === undefined
      ? {}
      : {
          dynamicInput: {
            layout,
            // Group 3 is the existing instance/scene group. Binding 3 is a
            // generic read-only page slot; it keeps the four-group WebGPU
            // limit intact and does not reuse skin's customDataStart.
            group: 3,
            binding: 3,
            readOnly: true as const,
            accessor: `read_${layout.name}`,
          },
        }),
  };
}

function newlineCount(source: string): number {
  return source.match(/\n/g)?.length ?? 0;
}

function mapCookErrorToAuthoredSource(
  error: ShaderError,
  authoredSource: string,
  composedSource: string,
): ShaderError {
  if (error.lineNum === undefined) return error;
  const header = /^(\s*#define_import_path[^\n]*(?:\r?\n|$))/m.exec(authoredSource);
  if (header === null) return error;
  const authoredRemainder = authoredSource.slice(header[0].length);
  const composedRemainder = composedSource.lastIndexOf(authoredRemainder);
  if (composedRemainder < 0) return error;
  const composedPrefix = composedSource.slice(0, composedRemainder);
  const offset = newlineCount(composedPrefix) - newlineCount(header[0]);
  if (offset <= 0 || error.lineNum <= newlineCount(composedPrefix)) return error;
  return new ShaderError({
    code: error.code,
    expected: error.expected,
    message: error.message,
    hint: error.hint,
    lineNum: error.lineNum - offset,
    ...(error.linePos === undefined ? {} : { linePos: error.linePos }),
    ...(error.detail === undefined ? {} : { detail: error.detail }),
  });
}

function cookCompileError(
  expected: string,
  message: string,
  hint: string,
): Result<never, ShaderError> {
  return err(new ShaderError({ code: 'shader-compile-failed', expected, message, hint }));
}

function wgslType(parameter: ParamSchemaEntry): string {
  const numeric = MATERIAL_NUMERIC_LAYOUT[parameter.type as keyof typeof MATERIAL_NUMERIC_LAYOUT];
  if (numeric !== undefined) return numeric.wgslType;
  const texture = MATERIAL_TEXTURE_LAYOUT[parameter.type as keyof typeof MATERIAL_TEXTURE_LAYOUT];
  if (texture !== undefined) return texture.wgslType;
  return parameter.type === 'storage_buffer' ? 'array<u32>' : parameter.type;
}

export interface GenerateParameterModuleOptions {
  /** Keep the generated struct/coordinate ABI but omit resource declarations. */
  readonly includeResources?: boolean;
  /** Resource names already owned by the selected template. */
  readonly excludeResources?: ReadonlySet<string>;
  /** Standard's device profiles may disable or reuse a declared 2D map slot. */
  readonly standardTextureDefines?: boolean;
  /**
   * Publish the engine-owned scene-index storage declaration.  This is only
   * used for compiler-controlled custom programs that expose `vs_scene_index`;
   * direct-only programs retain the ordinary uniform declaration.
   */
  readonly sceneIndex?: boolean;
  /** Keep the generated row/uniform but let a template own scene storage declarations. */
  readonly sceneIndexDeclarations?: boolean;
  /**
   * Use a private per-invocation material provider for a scene-index fragment.
   * The fixed uniform binding remains declared for the shared pipeline layout,
   * while Surface helpers that close over `material` observe the selected row.
   */
  readonly sceneMaterialPrivate?: boolean;
  /** Storage-array stride for the generated scene-index row. */
  readonly sceneRowStride?: number;
  /**
   * Optional GPU Scene visible-item stream used by a scene-index vertex entry.
   * Main passes consume binding 2; shadow passes consume binding 1.  The
   * declaration is generated only when the authored closure does not already
   * own it, so a full-custom module can retain an explicitly reflected alias.
   */
  readonly visibleItemsBinding?: 2;
}

type MaterialResourceBinding = NonNullable<ReturnType<typeof derive>['resourceBindings']>[number];

function declareMaterialResource(
  resource: MaterialResourceBinding,
  parameter: ParamSchemaEntry,
  binding: number,
): string {
  if (resource.kind === 'sampler') {
    const type = parameter.type === 'sampler_comparison' ? wgslType(parameter) : 'sampler';
    return `@group(1) @binding(${binding}) var ${resource.name} : ${type};`;
  }
  if (resource.kind === 'texture') {
    return `@group(1) @binding(${binding}) var ${resource.name} : ${wgslType(parameter)};`;
  }
  return `@group(1) @binding(${binding}) var<storage, read> ${resource.name} : array<vec4<u32>>;`;
}

function guardStandardMaterialResource(
  resource: MaterialResourceBinding,
  parameter: ParamSchemaEntry,
  declaration: string,
  derived: ReturnType<typeof derive>,
  options: GenerateParameterModuleOptions,
  filteringWitnesses: string[],
): string {
  if (options.standardTextureDefines !== true || parameter.type !== 'texture2d') return declaration;
  const availability = standardTextureAvailabilityDefine(parameter.name);
  declaration = `#ifdef ${availability}\n${declaration}\n#endif`;
  const sampler = derived.samplerForTexture.get(parameter.name);
  const transmission = STANDARD_SHARED_TRANSMISSION_SLOTS.some(
    (slot) => slot.resource === parameter.name,
  );
  if (transmission) declaration = `#ifdef TRANSMISSION_AVAILABLE\n${declaration}\n#endif`;
  if (
    resource.kind === 'texture' &&
    parameter.sampleType !== 'unfilterable-float' &&
    sampler !== undefined &&
    !options.excludeResources?.has(sampler)
  ) {
    const witness = `#ifdef ${availability}\n  _ = textureSample(${resource.name}, ${sampler}, vec2<f32>(0.0));\n#endif`;
    filteringWitnesses.push(
      transmission ? `#ifdef TRANSMISSION_AVAILABLE\n${witness}\n#endif` : witness,
    );
  }
  return declaration;
}

function materialParameterResources(
  schema: readonly ParamSchemaEntry[],
  derived: ReturnType<typeof derive>,
  options: GenerateParameterModuleOptions,
) {
  const resourceBindings = derived.resourceBindings ?? [];
  const parameterByName = new Map(schema.map((parameter) => [parameter.name, parameter]));
  const uniformBinding = derived.bglEntries.find(
    (entry) => entry.buffer?.type === 'uniform',
  )?.binding;
  const declarations: { binding: number; source: string }[] = [];
  const filteringWitnesses: string[] = [];
  const standardBindings =
    options.standardTextureDefines === true
      ? standardMaterialResourceBindings(schema).bindingByName
      : undefined;
  if (uniformBinding !== undefined) {
    const materialBindingName =
      options.sceneMaterialPrivate === true ? '_uniformMaterial' : 'material';
    declarations.push({
      binding: uniformBinding,
      source: `@group(1) @binding(${uniformBinding}) var<uniform> ${materialBindingName} : MaterialParameters;`,
    });
  }
  if (options.includeResources !== false) {
    for (const resource of resourceBindings) {
      if (
        options.excludeResources?.has(resource.name) ||
        (resource.parameter !== undefined && options.excludeResources?.has(resource.parameter))
      )
        continue;
      const parameter = parameterByName.get(resource.parameter ?? resource.name);
      if (parameter === undefined) continue;
      const binding = standardBindings?.get(resource.name) ?? resource.binding;
      const declaration = guardStandardMaterialResource(
        resource,
        parameter,
        declareMaterialResource(resource, parameter, binding),
        derived,
        options,
        filteringWitnesses,
      );
      declarations.push({ binding, source: declaration });
    }
  }
  return { declarations, filteringWitnesses };
}

function materialParameterFields(
  schema: readonly ParamSchemaEntry[],
  derived: ReturnType<typeof derive>,
): string {
  const coordinateRecords = derived.coordinateRecords ?? [];
  return schema
    .flatMap((parameter) => {
      if (inferMaterialParameterKind(parameter) === 'numeric') {
        return [`  ${parameter.name} : ${wgslType(parameter)},`];
      }
      if (inferMaterialParameterKind(parameter) === 'texture') {
        const coordinates = coordinateRecords.find((record) => record.parameter === parameter.name);
        if (coordinates === undefined) return [];
        return [
          `  ${coordinates.transformMember} : vec4<f32>,`,
          `  ${coordinates.metadataMember} : vec4<f32>,`,
          `  ${coordinates.rotationMember} : vec4<f32>,`,
        ];
      }
      return [];
    })
    .join('\n');
}

export function generateParameterModule(
  schema: readonly ParamSchemaEntry[],
  options: GenerateParameterModuleOptions = {},
): string {
  const derived = derive(schema);
  const fields = materialParameterFields(schema, derived);
  const sceneRowStride = options.sceneRowStride ?? Math.max(16, derived.totalBytes);
  if (
    options.sceneIndex === true &&
    (!Number.isSafeInteger(sceneRowStride) || sceneRowStride <= 0 || sceneRowStride % 16 !== 0)
  ) {
    throw new RangeError('scene row stride must be a positive 16-byte multiple');
  }
  const scenePaddingBytes = sceneRowStride - derived.totalBytes;
  if (options.sceneIndex === true && scenePaddingBytes < 0) {
    throw new RangeError(
      `material schema requires ${derived.totalBytes} bytes, larger than scene row ${sceneRowStride}`,
    );
  }
  const paddedFields =
    options.sceneIndex === true && scenePaddingBytes > 0
      ? `${fields}${fields.length > 0 ? '\n' : ''}  _gpuDrivenPadding : array<vec4<f32>, ${scenePaddingBytes / 16}>,`
      : fields;
  const lines = ['#define_import_path forgeax_material::parameters'];
  if (options.sceneIndex === true) {
    lines.push(`const MATERIAL_SCENE_ROW_VEC4_COUNT: u32 = ${sceneRowStride / 16}u;`);
  }
  if (paddedFields.length > 0) {
    lines.push(`struct MaterialParameters {\n${paddedFields}\n}`);
  }

  const { declarations, filteringWitnesses } = materialParameterResources(schema, derived, options);
  for (const declaration of declarations.sort((left, right) => left.binding - right.binding)) {
    lines.push(declaration.source);
  }
  // Naga reflection needs a direct sample to classify generic helper arguments.
  if (filteringWitnesses.length > 0) {
    lines.push(`fn materialParameterFilteringWitness() {\n${filteringWitnesses.join('\n')}\n}`);
  }
  if (options.sceneMaterialPrivate === true) {
    lines.push('var<private> material : MaterialParameters;');
  }
  if (options.sceneIndex === true && options.sceneIndexDeclarations !== false) {
    lines.push(
      `@group(1) @binding(46) var<storage, read> sceneMaterials : array<MaterialParameters>;`,
    );
    if (options.visibleItemsBinding !== undefined) {
      if (options.visibleItemsBinding !== 2) {
        throw new RangeError('visible-items binding must be group(3) binding 2');
      }
      lines.push(
        `@group(3) @binding(${options.visibleItemsBinding}) var<storage, read> visibleItems : array<vec4<u32>>;`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

const VERTEX_INPUT_FORMATS: Readonly<Record<string, string>> = {
  f32: 'float32',
  u32: 'uint32',
  'vec2<f32>': 'float32x2',
  'vec3<f32>': 'float32x3',
  'vec4<f32>': 'float32x4',
  'vec2<u32>': 'uint32x2',
  'vec3<u32>': 'uint32x3',
  'vec4<u32>': 'uint32x4',
  'vec2<i32>': 'sint32x2',
  'vec3<i32>': 'sint32x3',
  'vec4<i32>': 'sint32x4',
};

function vertexInputFormat(type: string): string | undefined {
  return VERTEX_INPUT_FORMATS[type.replace(/\s+/g, '')];
}

function canonicalVertexInputFormat(semantic: string, type: string): string | undefined {
  // WGSL exposes skin joints as vec4<u32>, while the canonical mesh producer
  // stores them as packed uint16x4. The semantic, not the shader scalar width,
  // owns this transport fact.
  if (semantic === 'skinIndex' && type.replace(/\s+/g, '') === 'vec4<u32>') {
    return 'uint16x4';
  }
  return vertexInputFormat(type);
}

const CANONICAL_VERTEX_SEMANTICS: Readonly<Record<number, string>> = Object.freeze({
  14: 'tangentFrame',
  0: 'position',
  1: 'normal',
  2: 'uv',
  3: 'tangent',
  4: 'skinIndex',
  5: 'skinWeight',
  6: 'uv1',
  7: 'uv2',
  8: 'uv3',
  9: 'uv4',
  10: 'uv5',
  11: 'uv6',
  12: 'uv7',
  13: 'color',
});

function firstVertexParameter(parameters: string): string | undefined {
  let depth = 0;
  let start = 0;
  for (let index = 0; index <= parameters.length; index += 1) {
    const character = parameters[index];
    if (character === '<' || character === '(' || character === '[') depth += 1;
    if (character === '>' || character === ')' || character === ']') depth -= 1;
    if ((character === ',' && depth === 0) || index === parameters.length) {
      const parameter = parameters.slice(start, index).trim();
      start = index + 1;
      if (parameter.length === 0 || /@builtin\s*\(/.test(parameter)) continue;
      return parameter;
    }
  }
  return undefined;
}

function selectedVertexInputBody(source: string, entry: string): string | undefined {
  const open = findWgslVertexEntryOpenParen(source, entry);
  if (open < 0) return undefined;
  let depth = 0;
  let close = -1;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(') depth += 1;
    if (character === ')') {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close < 0) return undefined;
  const parameters = source.slice(open + 1, close);
  const firstParameter = firstVertexParameter(parameters);
  if (firstParameter === undefined) return undefined;
  const type = /:\s*([A-Za-z_]\w*)\s*$/.exec(firstParameter)?.[1];
  // Engine mesh entries normally take one struct parameter. For a custom
  // entry with individual location parameters, keep the whole parameter
  // list so every geometry attribute contributes to the published ABI.
  if (type === undefined) return parameters;
  return findWgslStructBody(source, type) ?? parameters;
}

function canonicalVertexSemantic(location: number, authoredSemantic: string): string {
  return CANONICAL_VERTEX_SEMANTICS[location] ?? authoredSemantic;
}

/** Project geometry input facts from one selected, compiler-validated entry. */
export function materialVertexInputs(
  source: string,
  entry: string,
  canonicalMesh = true,
): readonly {
  readonly semantic: string;
  readonly location: number;
  readonly format: string;
}[] {
  const inputs = new Map<number, { semantic: string; location: number; format: string }>();
  // Restrict extraction to the first parameter of the selected vertex entry.
  // A compiled module also contains fragment inputs/outputs and other vertex
  // structs; scanning those would publish a false geometry ABI (the source of
  // the historical vertex-color receipt mismatch).
  const scopedSource = selectedVertexInputBody(source, entry);
  if (scopedSource === undefined) return [];
  const inputPattern =
    /@location\(\s*(\d+)\s*\)(?:\s*@(?:interpolate|invariant|blend_src)\b(?:\([^)]*\))?)*\s*([A-Za-z_]\w*)\s*:\s*([^,}\n]+)/g;
  for (const match of scopedSource.matchAll(inputPattern)) {
    const location = Number(match[1]);
    const authoredSemantic = match[2];
    const semantic =
      Number.isSafeInteger(location) && authoredSemantic !== undefined
        ? canonicalMesh
          ? canonicalVertexSemantic(location, authoredSemantic)
          : authoredSemantic
        : undefined;
    const format =
      semantic === undefined || match[3] === undefined
        ? undefined
        : canonicalVertexInputFormat(semantic, match[3].trim());
    if (!Number.isSafeInteger(location) || semantic === undefined || format === undefined) {
      throw new Error(`unsupported vertex input at location ${String(match[1])}`);
    }
    const existing = inputs.get(location);
    if (existing !== undefined) {
      throw new Error(`duplicate vertex input location ${location}`);
    }
    inputs.set(location, { semantic, location, format });
  }
  return [...inputs.values()].sort((left, right) => left.location - right.location);
}

function sameVertexInputs(
  left: readonly {
    readonly semantic: string;
    readonly location: number;
    readonly format: string;
  }[],
  right: readonly {
    readonly semantic: string;
    readonly location: number;
    readonly format: string;
  }[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (input, index) =>
        input.semantic === right[index]?.semantic &&
        input.location === right[index]?.location &&
        input.format === right[index]?.format,
    )
  );
}

function declaresSceneIndexEntry(source: string): boolean {
  return /@vertex\s+fn\s+vs_scene_index\s*\(/.test(source);
}

function hasSceneIndexMaterialAccess(source: string): boolean {
  return /\bvisibleItems\s*\[[^\]]+\]/.test(source) && /\bsceneMaterials\s*\[[^\]]+\]/.test(source);
}

function hasVisibleItemsDeclaration(source: string): boolean {
  return /@group\s*\(\s*3\s*\)\s*@binding\s*\(\s*[12]\s*\)\s+var(?:<[^>]+>)?\s+visibleItems\b/.test(
    source,
  );
}

function invalidSceneIndexBinding(source: string, visibleItemsBinding: number): string | undefined {
  const pattern =
    /@group\s*\(\s*(\d+)\s*\)\s*@binding\s*\(\s*(\d+)\s*\)\s+var(?:<[^>]+>)?\s+(sceneMaterials|visibleItems)\b/g;
  for (const match of source.matchAll(pattern)) {
    const group = Number(match[1]),
      binding = Number(match[2]),
      name = match[3];
    if (!Number.isSafeInteger(group) || !Number.isSafeInteger(binding)) continue;
    const expectedGroup = name === 'sceneMaterials' ? 1 : 3;
    const expectedBinding = name === 'sceneMaterials' ? 46 : visibleItemsBinding;
    if (group !== expectedGroup || binding !== expectedBinding)
      return `${name} is declared at @group(${group}) @binding(${binding}); expected @group(${expectedGroup}) @binding(${expectedBinding})`;
  }
  return undefined;
}

function checkSceneIndexBindings(composed: ComposedPassSource): Result<boolean, ShaderError> {
  // A custom scene entry can declare its own visible-items buffer in any import.
  let visibleItems = hasVisibleItemsDeclaration(composed.source);
  const rootError = invalidSceneIndexBinding(composed.source, SCENE_VISIBLE_ITEMS_BINDING);
  if (rootError !== undefined) return err(sceneIndexAbiError(rootError));
  for (const source of Object.values(composed.imports)) {
    const invalid = invalidSceneIndexBinding(source, SCENE_VISIBLE_ITEMS_BINDING);
    if (invalid !== undefined) return err(sceneIndexAbiError(invalid));
    visibleItems ||= hasVisibleItemsDeclaration(source);
  }
  return ok(!visibleItems);
}

function sceneIndexAbiError(
  message: string,
  requiredBytes?: number,
  availableBytes = GPU_DRIVEN_MATERIAL_ROW_BYTES,
  mismatchKind: 'type-mismatch' | 'bg-overflow' = 'type-mismatch',
  materialShaderPath = 'material scene-index ABI',
): ShaderError {
  return new ShaderError({
    code: 'material-schema-mismatch',
    expected: `custom scene-index material matches the ${availableBytes}-byte GPU Scene row ABI`,
    message,
    hint: 'repair the producer-owned sceneMaterials/visibleItems declarations or keep this material on the direct/specialized lane',
    detail: {
      code: 'material-schema-mismatch',
      mismatchKind,
      materialShaderPath,
      ...(requiredBytes === undefined ? {} : { expectedBytes: requiredBytes }),
      availableBytes,
      owner: 'shader-compiler scene-index publication',
    },
  });
}

/**
 * Give an imported Surface the selected GPU material row without changing the
 * public SurfaceInput ABI. The direct adapter keeps the existing uniform path;
 * the scene adapter is called by the Standard template with sceneMaterials[i].
 */
function adaptCustomSurfaceForSceneIndex(source: string): string {
  if (/\bfn\s+evaluate_standard_surface\s*\(/.test(source)) return source;
  const surfaceEntry =
    /fn\s+evaluate_surface\s*\(\s*input\s*:\s*SurfaceInput\s*\)\s*->\s*SurfaceData\s*\{/;
  if (!surfaceEntry.test(source)) return source;
  const rewritten = source.replace(
    surfaceEntry,
    'fn evaluate_surface_with_material(input : SurfaceInput, material : MaterialParameters) -> SurfaceData {',
  );
  return `${rewritten}
fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  return evaluate_surface_with_material(input, material);
}
fn evaluate_standard_surface(input : SurfaceInput, materialValue : MaterialParameters) -> SurfaceData {
  return evaluate_surface_with_material(input, materialValue);
}
`;
}

function sceneMaterialPayloadExpression(
  offset: number,
  type: 'f32' | 'i32' | 'u32' | 'vec2' | 'vec3' | 'vec4' | 'color',
): string {
  const row = Math.floor(offset / 16);
  const lane = Math.floor((offset % 16) / 4);
  const payload = `sceneMaterials[input.materialIndex].payload[${row}u]`;
  if (type === 'vec4' || type === 'color') return payload;
  if (type === 'vec3') return `${payload}.xyz`;
  if (type === 'vec2') return `${payload}.${lane === 0 ? 'xy' : 'zw'}`;
  const scalar = `${payload}.${'xyzw'[lane] ?? 'x'}`;
  return type === 'f32' ? scalar : `bitcast<${type}>(${scalar})`;
}

/** Select the GPU Scene row before an authored medium Surface reads `material`. */
function lowerSingleLayerMediumSceneMaterial(
  source: string,
  schema: readonly ParamSchemaEntry[],
): string {
  const derived = derive(schema);
  const assignments = [
    ...derived.numericMembers.map(
      (member) =>
        `  material.${member.name} = ${sceneMaterialPayloadExpression(member.offset, member.type)};`,
    ),
    ...derived.coordinateRecords.flatMap((record) => [
      `  material.${record.transformMember} = sceneMaterials[input.materialIndex].payload[${record.offset / 16}u];`,
      `  material.${record.metadataMember} = sceneMaterials[input.materialIndex].payload[${record.offset / 16 + 1}u];`,
      `  material.${record.rotationMember} = sceneMaterials[input.materialIndex].payload[${record.offset / 16 + 2}u];`,
    ]),
  ];
  if (assignments.length === 0) return source;
  return source.replace(
    /(^\s*)let surface = evaluate_surface\(surfaceInput\);/gm,
    (_line, indent: string) =>
      `${assignments.join('\n')}\n${indent}let surface = evaluate_surface(surfaceInput);`,
  );
}

/**
 * The generated scene-index module is an ordinary naga_oil import. Keep the
 * engine-owned storage symbols visible to a custom entry even when the author
 * only imported the historical `{material}` symbol. Custom sources that own
 * their own scene bindings are left untouched by the caller.
 */
function augmentSceneIndexParameterImports(source: string, includeVisibleItems: boolean): string {
  return source.replace(
    /(^\s*#import\s+forgeax_material::parameters::\{)([^}]*)(\})/gm,
    (_line, prefix: string, body: string, suffix: string) => {
      const symbols = body
        .split(',')
        .map((symbol) => symbol.trim())
        .filter((symbol) => symbol.length > 0);
      if (!symbols.includes('sceneMaterials')) symbols.push('sceneMaterials');
      if (includeVisibleItems && !symbols.includes('visibleItems')) symbols.push('visibleItems');
      return `${prefix}${symbols.join(', ')}${suffix}`;
    },
  );
}

function collectSourceClosure(
  source: string,
  sources: MaterialSourceCatalog,
  generated: string,
): Result<Readonly<Record<string, string>>, MaterialError> {
  const result: Record<string, string> = { 'forgeax_material::parameters': generated };
  const pending = new Set(importedModules(source));
  for (const moduleId of pending) {
    if (moduleId === 'forgeax_material::parameters') continue;
    const record = sources.get(moduleId);
    if (!record.ok) return err(record.error);
    result[moduleId] = record.value.source;
    for (const dependency of importedModules(record.value.source)) pending.add(dependency);
  }
  return ok(result);
}

function applyModuleSlots(
  source: string,
  sourceModuleId: string,
  moduleSlots: Readonly<Record<string, string>> | undefined,
  sources: MaterialSourceCatalog,
): Result<string, MaterialError> {
  let selectedSource = source;
  for (const [slotName, moduleId] of Object.entries(moduleSlots ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const selected = sources.resolveSlot(sourceModuleId, slotName, moduleId);
    if (!selected.ok) return err(selected.error);
    const slotPrefix = `forgeax_material::slot::${slotName}`;
    const slotToken = `${slotPrefix}::{`;
    let replacedAny = false;
    const lines = selectedSource.split('\n');
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      if (line === undefined) continue;
      const importPos = line.indexOf('#import');
      if (importPos < 0) continue;
      const afterImport = line.slice(importPos + '#import'.length);
      const trimmedAfterImport = afterImport.trimStart();
      if (
        trimmedAfterImport.length === afterImport.length ||
        !trimmedAfterImport.startsWith(slotToken) ||
        !trimmedAfterImport.includes('}')
      ) {
        continue;
      }
      replacedAny = true;
      lines[lineIndex] = line.replace(slotPrefix, selected.value.moduleId);
    }
    if (!replacedAny) {
      return err(
        createMaterialError('shader-module-not-found', {
          code: 'shader-module-not-found',
          module: `${sourceModuleId}::${slotName}=${moduleId}`,
          source: sourceModuleId,
        }),
      );
    }
    selectedSource = lines.join('\n');
  }
  return ok(selectedSource);
}

const SCENE_VISIBLE_ITEMS_BINDING = 2;
const DEFAULT_SHADOW_CASTER = 'forgeax::default-shadow-caster';
const SINGLE_LAYER_WATER_ROOT_MODULE = 'forgeax::single-layer-water';
const SINGLE_LAYER_WATER_COOK_TEMPLATE_MODULE =
  'forgeax_material::single_layer_water_cook_template';
const WATER_INFO_RASTER_WATER_MODULE = 'forgeax_material::water_info_raster_water';
const WATER_UNDERWATER_POST_PROCESS_MODULE = 'forgeax_material::water_underwater';
const SINGLE_LAYER_WATER_USER_BINDING_OFFSET = 23;

// Single-source authoritative projection of packages/water/src/shaders/water-info/stream-raster.wgsl.
// Kept without a physical #define_import_path header on disk so WaterInfoKernelFeature can pass the
// raw WGSL file directly to GPUDevice.createShaderModule without Naga-Oil directive errors.
const WATER_INFO_STREAM_RASTER_SOURCE = `#define_import_path ${WATER_INFO_RASTER_WATER_MODULE}

struct Raster {
  a: vec4<f32>, // x = height of the capture plane, m
};
@group(0) @binding(0) var<uniform> u: Raster;

struct VertexInput {
  @location(0) position: vec4<f32>,
  @location(1) flow: vec2<f32>,
};

struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) captureDepth: f32,
  @location(1) flow: vec2<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VsOut {
  var out: VsOut;
  out.position = vec4<f32>(input.position.xyz, 1.0);
  out.captureDepth = input.position.w;
  out.flow = input.flow;
  return out;
}

// R height in meters (capture plane minus captureDepth), GB flow (x, z) in m/s, A covered.
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(u.a.x - in.captureDepth, in.flow, 1.0);
}
`;

function findWaterShaderRootPath(roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized.endsWith('/water/src/shaders')) {
      return `${root.replace(/[\\/]+$/, '')}/water-info/stream-raster.wgsl`;
    }
  }
  return undefined;
}

/** Register single-source WaterInfo raster projection when absent from a raw directory scan. */
export function withEngineWaterCatalogSources(
  sources: MaterialSourceCatalog,
): MaterialSourceCatalog {
  if (sources.get(WATER_INFO_RASTER_WATER_MODULE).ok) return sources;
  const physicalPath = findWaterShaderRootPath(sources.roots);
  return (
    sources.withGeneratedSource(WATER_INFO_RASTER_WATER_MODULE, () => ({
      source: WATER_INFO_STREAM_RASTER_SOURCE,
      path: physicalPath ?? WATER_INFO_RASTER_WATER_MODULE,
      ...(physicalPath === undefined ? { virtual: true as const } : {}),
      provenance: 'engine',
      slots: [],
    })) ?? sources
  );
}

function isSingleLayerWaterPassCook(cook: Pick<MaterialPassCook, 'unit' | 'pass'>): boolean {
  return (
    cook.unit.asset.surface?.model === 'single-layer-water' &&
    cook.pass.program.module === SINGLE_LAYER_WATER_ROOT_MODULE
  );
}

function relocateSingleLayerWaterParameterBindings(source: string): string {
  return source.replace(
    /(@group\(1\)\s*@binding\()(\d+)(\))/g,
    (full, prefix: string, rawBinding: string, suffix: string) => {
      const binding = Number(rawBinding);
      if (binding >= 1 && binding < 46) {
        return `${prefix}${binding + SINGLE_LAYER_WATER_USER_BINDING_OFFSET}${suffix}`;
      }
      return full;
    },
  );
}

function buildSingleLayerWaterCookTemplateSource(helperSource: string): string {
  const strippedHelpers = helperSource.replace(/^\s*#define_import_path\s+[^\n]+\n?/m, '');
  return `#define_import_path ${SINGLE_LAYER_WATER_COOK_TEMPLATE_MODULE}
#pragma material_slot surface
#pragma material_slot deformation
#import forgeax_material::slot::surface::{evaluate_surface}
#if MATERIAL_WATER_DEFORMATION_AVAILABLE == true
#import forgeax_material::slot::deformation::{deform_water_vertex}
#import forgeax_material::water_deformation_input::{waterDeformationInput, waterVertexFlowMPerSec, waterVertexFlowXZ}
#else
fn waterVertexFlowXZ(color: vec4<f32>, localToWorld: mat4x4<f32>) -> vec2<f32> {
  let angle = color.g * 6.28318530718;
  let worldFlow = (localToWorld * vec4<f32>(cos(angle), 0.0, sin(angle), 0.0)).xz;
  return worldFlow / max(length(worldFlow), 0.000001) * clamp(color.r, 0.0, 1.0);
}
#endif
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::water_waves::{waterMeshTileVertex, waterMeshCoverageContains, waterDynamicBoundsContains, waterFarMeshOutsideBounds, waterMeshTileIsFar, waterBodyData, waterMaterialDrawData, waterMeshWavePhaseAt, waterMeshInstanceTransformIndex, waterBodyHeightDepth}
#import forgeax_view::common::{view, transformNormal}
#ifdef VIEW_CLIPPING_PLANES_AVAILABLE
#import forgeax_clipping::planes::{applyViewClipping}
#endif
#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
#import forgeax_view::common::{sceneIndexDraw}
#import forgeax_material::parameters::{MATERIAL_SCENE_ROW_VEC4_COUNT}
struct WaterSceneMaterialRow { payload: array<vec4<f32>, MATERIAL_SCENE_ROW_VEC4_COUNT> };
@group(1) @binding(46) var<storage, read> sceneMaterials: array<WaterSceneMaterialRow>;
@group(3) @binding(2) var<storage, read> visibleItems: array<vec4<u32>>;
#else
#import forgeax_view::common::{meshes, instances}
#endif

@group(1) @binding(10) var surfaceBackdropTexture: texture_2d<f32>;
@group(1) @binding(11) var surfaceRawDepthTexture: texture_2d<f32>;
#if WATER_DYNAMIC_FOAM_AVAILABLE == true
@group(1) @binding(12) var surfaceFoamSimulationSampler: sampler;
@group(1) @binding(14) var surfaceFoamSimulationTexture: texture_2d<f32>;
@group(1) @binding(15) var surfaceFoamHeightSampler: sampler;
#endif

${strippedHelpers}

struct WaterVertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
#ifdef VERTEX_COLOR_AVAILABLE
  @location(13) color: vec4<f32>,
#endif
};

struct WaterVertexOutput {
  @builtin(position) clip: vec4<f32>,
  @location(0) positionOS: vec3<f32>,
  @location(1) positionWS: vec3<f32>,
  @location(2) normalWS: vec3<f32>,
  @location(3) uv: vec2<f32>,
  @location(4) tangentWS: vec4<f32>,
  @location(5) originalPositionWS: vec3<f32>,
  @location(6) originalNormalWS: vec3<f32>,
  @location(7) coverageXZ: vec2<f32>,
  @location(8) vertexFlowXZ: vec2<f32>,
  @location(9) @interpolate(flat) instanceIndex: u32,
  @location(10) @interpolate(flat) materialIndex: u32,
  @location(11) @interpolate(flat) bodyIndex: u32,
#ifdef VERTEX_COLOR_AVAILABLE
  @location(12) color: vec4<f32>,
#endif
};

struct WaterFragmentOutput {
  @location(0) color: vec4<f32>,
  @location(1) captureSky: vec4<f32>,
  @location(2) reflectionWeight: vec4<f32>,
};

fn buildWaterVertexOutput(
  vertex: WaterVertexInput,
  localToWorld: mat4x4<f32>,
  prevLocalToWorld: mat4x4<f32>,
  instanceIndex: u32,
  materialIndex: u32,
) -> WaterVertexOutput {
  let tile = waterMeshTileVertex(vertex.position, instanceIndex);
  let origWorld = (localToWorld * vec4<f32>(tile.position, 1.0)).xyz;
  let prevOrigWorld = (prevLocalToWorld * vec4<f32>(tile.position, 1.0)).xyz;
  let origNormal = normalize(transformNormal(localToWorld, vertex.normal));
  let worldTangent = normalize((localToWorld * vec4<f32>(vertex.tangent.xyz, 0.0)).xyz);
#ifdef VERTEX_COLOR_AVAILABLE
  let vColor = vertex.color;
#else
  let vColor = vec4<f32>(1.0);
#endif
  let flowXZ = waterVertexFlowXZ(vColor, localToWorld);
  var worldPos = origWorld;
  var worldNormal = origNormal;
  var bodyIndex = tile.bodyIndex;
#if MATERIAL_WATER_DEFORMATION_AVAILABLE == true
  if (!tile.far) {
    let deformIn = waterDeformationInput(
      tile.bodyIndex,
      tile.waveBodyIndex,
      origWorld,
      prevOrigWorld,
      origNormal,
      view.cameraPos,
      tile.waveRelativeXZ,
      0u,
      waterVertexFlowMPerSec(flowXZ),
    );
    let deformed = deform_water_vertex(deformIn);
    worldPos = deformed.currentPositionM;
    worldNormal = deformed.currentNormalYUp;
    bodyIndex = deformed.bodyRenderIndex;
  }
#else
  _ = prevOrigWorld;
#endif
  var out: WaterVertexOutput;
  out.clip = view.worldViewProj * vec4<f32>(worldPos, 1.0);
  out.positionOS = vertex.position;
  out.positionWS = worldPos;
  out.normalWS = worldNormal;
  out.uv = vertex.uv;
  out.tangentWS = vec4<f32>(worldTangent, vertex.tangent.w);
  out.originalPositionWS = origWorld;
  out.originalNormalWS = origNormal;
  out.coverageXZ = tile.coverageXZ;
  out.vertexFlowXZ = flowXZ;
  out.instanceIndex = instanceIndex;
  out.materialIndex = materialIndex;
  out.bodyIndex = bodyIndex;
#ifdef VERTEX_COLOR_AVAILABLE
  out.color = vertex.color;
#endif
  return out;
}

#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
fn sceneIndexWaterVertex(vertex: WaterVertexInput, drawIndex: u32) -> WaterVertexOutput {
  let visibleItem = visibleItems[drawIndex];
  let draw = sceneIndexDraw(visibleItem.x);
  return buildWaterVertexOutput(vertex, draw.world, draw.previousWorld, visibleItem.z, visibleItem.y);
}

@vertex
fn vs_scene_index(vertex: WaterVertexInput, @builtin(instance_index) drawIndex: u32) -> WaterVertexOutput {
  return sceneIndexWaterVertex(vertex, drawIndex);
}
#endif

@vertex
fn vs_main(vertex: WaterVertexInput, @builtin(instance_index) instanceIndex: u32) -> WaterVertexOutput {
#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
  return sceneIndexWaterVertex(vertex, instanceIndex);
#else
  let transformIndex = waterMeshInstanceTransformIndex(instanceIndex);
  let localToWorld = meshes[0u].worldFromLocal * instances[transformIndex].localFromInstance;
  let prevLocalToWorld = meshes[0u].previousWorldFromLocal * instances[transformIndex].previousLocalFromInstance;
  return buildWaterVertexOutput(vertex, localToWorld, prevLocalToWorld, instanceIndex, 0u);
#endif
}

@fragment
fn fs_main(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterFragmentOutput {
#ifdef VIEW_CLIPPING_PLANES_AVAILABLE
  applyViewClipping(input.positionWS, false);
#endif
  let drawBody = waterMaterialDrawData.bodyIndex;
  let activeBody = select(drawBody, input.bodyIndex, input.bodyIndex != 0u);
  if (waterMeshTileIsFar(input.instanceIndex)) {
    if (!waterFarMeshOutsideBounds(activeBody, input.positionWS)) {
      discard;
    }
  } else if (
    !waterMeshCoverageContains(input.instanceIndex, input.coverageXZ) ||
    !waterDynamicBoundsContains(activeBody, input.positionWS)
  ) {
    discard;
  }
  let baseScene = waterSceneSample(input.clip.xy);
  let sceneDepthM = waterConvertFromDeviceZ(baseScene.rawDepth, view.temporalProjection);
  let pixelDepthM = waterConvertFromDeviceZ(input.clip.z, view.temporalProjection);
  let bodyClock = waterBodyData[activeBody].timeAndMask.x;
  let heightDepth = waterBodyHeightDepth(activeBody, input.originalPositionWS.xz, vec3<f32>(0.0));
  let wavePhaseXZ = waterMeshWavePhaseAt(input.instanceIndex, input.coverageXZ, input.originalPositionWS.xz);
#ifdef VERTEX_COLOR_AVAILABLE
  let vColor = input.color;
#else
  let vColor = vec4<f32>(1.0);
#endif
  var surfaceInput: SingleLayerWaterSurfaceInput;
  surfaceInput.positionOS = input.positionOS;
  surfaceInput.positionWS = input.positionWS;
  surfaceInput.geometricNormalWS = normalize(input.normalWS);
  surfaceInput.tangentWS = input.tangentWS;
  surfaceInput.viewDirectionWS = view.cameraPos - input.positionWS;
  surfaceInput.uv0 = input.uv;
  surfaceInput.uv1 = vec2<f32>(0.0);
  surfaceInput.uv2 = vec2<f32>(0.0);
  surfaceInput.uv3 = vec2<f32>(0.0);
  surfaceInput.uv4 = vec2<f32>(0.0);
  surfaceInput.uv5 = vec2<f32>(0.0);
  surfaceInput.uv6 = vec2<f32>(0.0);
  surfaceInput.uv7 = vec2<f32>(0.0);
  surfaceInput.vertexColor = vColor;
  surfaceInput.frontFacing = frontFacing;
  surfaceInput.frameTime = bodyClock;
  surfaceInput.instanceIndex = input.instanceIndex;
  surfaceInput.eventRangeStart = 0u;
  surfaceInput.eventRangeCount = 0u;
  surfaceInput.pixelDepthM = max(pixelDepthM, 0.0) + heightDepth.y * 0.0;
  surfaceInput.originalNormalWS = normalize(input.originalNormalWS);
  surfaceInput.originalPositionWS = input.originalPositionWS;
  surfaceInput.sceneDepthWithoutWaterM = sceneDepthM;
  surfaceInput.vertexFlowXZ = input.vertexFlowXZ;
  surfaceInput.wavePhaseXZ = wavePhaseXZ;
  let surface = evaluate_surface(surfaceInput);
  let refrOffset = surface.normalWS.xz * (surface.refractionPixelNormalStrength * 8.0);
  let refracted = waterRefractedSceneSampleBilateralInRect(
    baseScene,
    input.clip.xy,
    max(pixelDepthM, 0.0),
    max(surface.refractionDepthBias, 0.0),
    refrOffset,
    view.temporalProjection,
    vec2<f32>(0.0),
    vec2<f32>(max(view.viewportWidth, 1.0), max(view.viewportHeight, 1.0)),
  );
  let waterDepthM = max(waterConvertFromDeviceZ(refracted.rawDepth, view.temporalProjection) - pixelDepthM, 0.0);
  let extinction = max(surface.absorption + surface.scattering, vec3<f32>(1e-5));
  let transmittance = exp(-extinction * waterDepthM);
  let scatter = surface.scattering * (vec3<f32>(1.0) - transmittance) / extinction;
  let behind = refracted.color * surface.colorScaleBehindWater * transmittance + scatter;
  let coverage = clamp(surface.opacity, 0.0, 1.0);
  let lit = mix(behind, surface.baseColor, coverage) + surface.emissive;
  return WaterFragmentOutput(
    vec4<f32>(lit, clamp(surface.coverage, 0.0, 1.0)),
    vec4<f32>(0.0),
    vec4<f32>(surface.roughness, surface.physicalIor, surface.phaseG, surface.foam),
  );
}
`;
}

function validateWaterInfoGroup0Bindings(
  program: MaterialPass['program'],
  groups: CompileResult['bindings'],
): Result<true, MaterialCookError> {
  const group0 = groups[0]?.entries ?? [];
  const validGroup0 =
    group0.length <= 1 &&
    group0.every((entry) => entry.binding === 0 && entry.buffer?.type === 'uniform') &&
    groups.slice(1).every((group) => group.entries.length === 0);
  if (!validGroup0) {
    return cookCompileError(
      'Engine WaterInfo capture uniform at group(0) binding(0) with zero group(1..3) bindings',
      `material ${program.module} uses resources outside its WaterInfo group-0 contract`,
      'keep WaterInfo stream-raster bindings limited to @group(0) @binding(0)',
    );
  }
  return ok(true);
}

function validateWaterUnderwaterPostProcessBindings(
  program: MaterialPass['program'],
  compiled: CompileResult,
  directEntry: string,
  fragmentEntry: string | undefined,
  vertexInputCount: number,
): Result<true, MaterialCookError> {
  const groups = compiled.bindings;
  const entries = groups[0]?.entries ?? [];
  const vertex = compiled.reflection.entryPoints?.find(
    (ep) => ep.stage === 'vertex' && ep.name === directEntry,
  );
  const fragment = compiled.reflection.entryPoints?.find(
    (ep) => ep.stage === 'fragment' && ep.name === fragmentEntry,
  );
  const byBinding = new Map(entries.map((entry) => [entry.binding, entry]));
  const validUnderwater =
    program.sceneDepth === 'before-pass' &&
    vertexInputCount === 0 &&
    vertex !== undefined &&
    fragment !== undefined &&
    byBinding.get(0)?.buffer?.type === 'uniform' &&
    byBinding.get(1)?.texture?.viewDimension === '2d' &&
    byBinding.get(2)?.texture?.sampleType === 'depth' &&
    byBinding.get(3)?.texture?.viewDimension === '2d' &&
    byBinding.get(4)?.buffer?.type === 'uniform' &&
    byBinding.get(5)?.buffer?.type === 'read-only-storage' &&
    byBinding.get(6)?.buffer?.type === 'read-only-storage' &&
    groups.slice(2).every((group) => group.entries.length === 0);
  if (!validUnderwater) {
    return cookCompileError(
      'Engine Water underwater post-process fullscreen ABI at group(0) bindings 0..6',
      `material ${program.module} has an incompatible Water underwater fullscreen ABI`,
      'preserve the authoritative Water underwater kernel bindings and fullscreen entry points',
    );
  }
  return ok(true);
}

function validateEngineWaterSpecialPassBindings(
  cook: MaterialPassCook,
  compiled: CompileResult,
  directEntry: string,
  fragmentEntry: string | undefined,
  vertexInputCount: number,
): Result<true | false, MaterialCookError> {
  if (cook.sourceRecord.provenance !== 'engine') return ok(false);
  const { program } = cook.pass;
  if (program.module === WATER_INFO_RASTER_WATER_MODULE && program.bindings === 'group-0') {
    return validateWaterInfoGroup0Bindings(program, compiled.bindings);
  }
  if (
    program.module === WATER_UNDERWATER_POST_PROCESS_MODULE &&
    isPostProcessBinding(program.bindings)
  ) {
    return validateWaterUnderwaterPostProcessBindings(
      program,
      compiled,
      directEntry,
      fragmentEntry,
      vertexInputCount,
    );
  }
  return ok(false);
}

type MaterialVertexInputs = ReturnType<typeof materialVertexInputs>;
type MaterialDynamicInputLayout = NonNullable<SurfaceCompositionRequest['dynamicInput']>;
type MaterialAbiKind = 'medium' | 'standard' | 'custom-scene' | 'direct';

/** Source-only Surface preparation within one Pack material publication. */
export interface MaterialSurfacePreparation {
  readonly sources: MaterialSourceCatalog;
  readonly entries: Map<string, SurfaceComposition>;
}

/** Material-level facts shared by every pass of one cook. */
interface MaterialCookUnit {
  readonly request: MaterialCookRequest;
  readonly preparedSurfaces: MaterialSurfacePreparation | undefined;
  /** Inheritance-resolved authored asset; its Surface declaration applies to every pass. */
  readonly asset: ResolvedMaterial['asset'];
  /** Compiler-expanded passes (Terrain identities resolved to their templates). */
  readonly passes: readonly MaterialPass[];
  readonly parameters: readonly MaterialParameter[];
  readonly schema: readonly ParamSchemaEntry[];
  readonly derived: DerivedMaterialInterface;
  readonly sceneRowStride: number;
  readonly generatedModule: string;
  readonly contractDefines: Readonly<Record<string, boolean>>;
  readonly materialHasSceneIndex: boolean;
  readonly mediumSurface: boolean;
}

/** Projection bits selected by the cooked material's effective values, defaults included. */
function cookedProjection(unit: MaterialCookUnit): number {
  const values: Readonly<Record<string, unknown>> = unit.asset.values ?? {};
  return standardProjectionMask(
    (name) => values[name] ?? unit.parameters.find((parameter) => parameter.name === name)?.default,
  );
}

/** One pass under cook: its program source, variant context, and template family. */
interface MaterialPassCook {
  readonly unit: MaterialCookUnit;
  readonly pass: MaterialPass;
  readonly context: MaterialVariantContext;
  readonly sourceRecord: MaterialSourceRecord;
  readonly standardTemplate: boolean;
  readonly mediumSurfaceTemplate: boolean;
  readonly shadowTemplate: boolean;
  readonly standardSurfaceTemplate: boolean;
  readonly sceneSurfaceTemplate: boolean;
}

/** The pass entry after template slot or Surface composition. */
interface ComposedPassSource {
  readonly source: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
  readonly surfaceModule: string | undefined;
  readonly readsVertexColor: boolean | undefined;
  readonly engineTemplateInputs: boolean;
}

/** The direct entry with its parameter interface and template lowering applied. */
interface PassEntrySource {
  readonly authoredInterface: boolean;
  readonly importedAuthoredInterface: boolean;
  readonly customSceneProgram: boolean;
  readonly loweredSource: string;
  readonly compileImports: Readonly<Record<string, string>>;
  readonly effectiveClosureImports: Readonly<Record<string, string>>;
}

interface SceneEntrySource {
  readonly source: string;
  readonly imports: Readonly<Record<string, string>>;
}

// Fixed Engine Terrain identities survive publication and runtime admission.
// Only compilation expands their Standard template and Surface composition.
function expandTerrainPass(pass: MaterialPass): MaterialPass {
  const terrain = terrainProgramSource(pass.program.module);
  if (terrain === undefined) return pass;
  return {
    ...pass,
    program: {
      ...pass.program,
      module: terrain.module,
      moduleSlots: { surface: terrain.surface, ...pass.program.moduleSlots },
    },
  };
}

function materialDeclaresSceneIndex(
  passes: readonly MaterialPass[],
  sources: MaterialSourceCatalog,
  surfaceModel?: ResolvedMaterial['asset']['surface'],
): boolean {
  return passes.some((pass) => {
    if (pass.program.module === DEFAULT_SHADOW_CASTER) return false;
    if (
      surfaceModel?.model === 'single-layer-water' &&
      pass.program.module === SINGLE_LAYER_WATER_ROOT_MODULE
    ) {
      return true;
    }
    const source = sources.get(pass.program.module);
    return source.ok && declaresSceneIndexEntry(source.value.source);
  });
}

function prepareMaterialCookUnit(
  request: MaterialCookRequest,
  preparedSurfaces?: MaterialSurfacePreparation,
): Result<
  {
    readonly unit: MaterialCookUnit;
    readonly resolved: ResolvedMaterial;
    readonly layerPlan: StandardLayerPlan;
  },
  MaterialCookError
> {
  const resolved = resolveMaterialAsset(request.material, request.table);
  if (!resolved.ok) return err(resolved.error);
  const resolvedAsset = deriveSurfaceShadowPasses(
    selectMaterialStaticContract(resolved.value.asset),
  );
  const passes = resolvedAsset.passes?.map(expandTerrainPass);
  for (const pass of passes ?? []) {
    const outputs = validateMaterialOutputs(pass.outputs, request.material, pass.name);
    if (!outputs.ok) return outputs;
  }
  const parameters = resolvedAsset.parameters ?? [];
  const loweredContract = lowerStandardContract(parameters, passes, request.material);
  if (!loweredContract.ok) return loweredContract;
  const schema = loweredContract.value.paramSchema;
  const derived: DerivedMaterialInterface = derive(schema);
  const baseSources = withEngineWaterCatalogSources(request.sources);
  const lightingSources = passes?.some(
    (pass) => pass.program.bindings === 'render-lit-material-and-scene-depth',
  )
    ? materialLightingSources(baseSources, derived)
    : ok(baseSources);
  if (!lightingSources.ok) return lightingSources;
  const isSingleLayerWaterUnit =
    resolved.value.asset.surface?.model === 'single-layer-water' &&
    (passes ?? []).some((pass) => pass.program.module === SINGLE_LAYER_WATER_ROOT_MODULE);
  const rawGeneratedModule = generateParameterModule(schema);
  const unit: MaterialCookUnit = {
    request: { ...request, sources: lightingSources.value },
    preparedSurfaces,
    asset: resolved.value.asset,
    passes: passes ?? [],
    parameters,
    schema,
    derived,
    sceneRowStride: Math.max(16, derived.totalBytes),
    generatedModule: isSingleLayerWaterUnit
      ? relocateSingleLayerWaterParameterBindings(rawGeneratedModule)
      : rawGeneratedModule,
    contractDefines: {
      ...loweredContract.value.defines,
      ...standardStaticSwitchDefines(resolvedAsset.staticSwitches, passes),
    },
    materialHasSceneIndex: materialDeclaresSceneIndex(
      passes ?? [],
      lightingSources.value,
      resolved.value.asset.surface,
    ),
    mediumSurface:
      resolved.value.asset.surface?.model === 'single-layer-medium' ||
      resolved.value.asset.surface?.model === 'single-layer-water',
  };
  return ok({
    unit,
    resolved: { ...resolved.value, asset: resolvedAsset },
    layerPlan: loweredContract.value.layerPlan,
  });
}

export async function cookMaterialAsset(
  request: MaterialCookRequest,
  compile: typeof compileShader = compileShader,
  selectedPasses?: readonly string[],
  preparedSurfaces?: MaterialSurfacePreparation,
): Promise<Result<MaterialCookedAsset, MaterialCookError>> {
  const work = materialCompilation(request, selectedPasses, preparedSurfaces);
  let next = work.next();
  while (!next.done) next = work.next(await compile(...next.value));
  return next.value;
}

interface PreparedMaterialCookItem {
  readonly resolved: ResolvedMaterial;
  readonly layerPlan: StandardLayerPlan;
  readonly passes: readonly PreparedMaterialPass[];
}

interface MaterialBatchCompileJob {
  readonly itemIndex: number;
  readonly passIndex: number;
  readonly address: 'direct' | 'scene';
  readonly chunkKey: string;
  readonly sortKey: string;
  readonly source: string;
  readonly options: CompileOptions;
}

interface MaterialBatchChunk {
  readonly key: string;
  readonly jobs: MaterialBatchCompileJob[];
  next: number;
  tail: number;
  claimed: boolean;
}

type BatchOutcome = PromiseSettledResult<Result<CompileResult, ShaderError>>;

function prepareMaterialCookItem(
  request: MaterialCookRequest,
  selectedPasses: readonly string[] | undefined,
  preparedSurfaces: MaterialSurfacePreparation | undefined,
): Result<PreparedMaterialCookItem, MaterialCookError> {
  const prepared = prepareMaterialCookUnit(request, preparedSurfaces);
  if (!prepared.ok) return prepared;
  const { unit, resolved, layerPlan } = prepared.value;
  const selected = selectedPasses === undefined ? undefined : new Set(selectedPasses);
  if (
    selected !== undefined &&
    [...selected].some((name) => !unit.passes.some((pass) => pass.name === name))
  )
    return cookCompileError(
      'selected material passes declared by the resolved material',
      'material derivative selection contains an undeclared pass',
      'select derivative passes from the material producer roster',
    );
  const preparedPasses: PreparedMaterialPass[] = [];
  for (const pass of unit.passes) {
    if (selected !== undefined && !selected.has(pass.name)) continue;
    const preparedPass = prepareMaterialPass(unit, pass, true);
    if (!preparedPass.ok) return preparedPass;
    preparedPasses.push(preparedPass.value);
  }
  return ok({ resolved, layerPlan, passes: preparedPasses });
}

function batchJobSortKey(pass: PreparedMaterialPass): string {
  const { backend, visibleSurface, inlineReflection, viewClipping, lodCoverage } =
    pass.cook.context;
  const vertexColor = pass.cook.unit.request.vertexColorAvailable === true ? '1' : '0';
  return `${visibleSurface === true ? '1' : '0'}\0${inlineReflection === true ? '1' : '0'}\0${viewClipping === true ? '1' : '0'}\0${lodCoverage === true ? '1' : '0'}\0${vertexColor}\0${backend}`;
}

function buildBatchCompilePlan(
  prepared: readonly Result<PreparedMaterialCookItem, MaterialCookError>[],
) {
  const chunkMap = new Map<string, MaterialBatchCompileJob[]>();
  const directOutcomes = new Map<number, BatchOutcome[]>();
  const sceneOutcomes = new Map<number, BatchOutcome[]>();
  const pendingCounts = new Int32Array(prepared.length);
  let totalJobs = 0;
  const pushJob = (job: MaterialBatchCompileJob): void => {
    let list = chunkMap.get(job.chunkKey);
    if (list === undefined) {
      list = [];
      chunkMap.set(job.chunkKey, list);
    }
    list.push(job);
    pendingCounts[job.itemIndex] = (pendingCounts[job.itemIndex] ?? 0) + 1;
    totalJobs++;
  };
  for (const [itemIndex, entry] of prepared.entries()) {
    if (!entry.ok) continue;
    directOutcomes.set(itemIndex, new Array(entry.value.passes.length));
    sceneOutcomes.set(itemIndex, new Array(entry.value.passes.length));
    for (const [passIndex, pass] of entry.value.passes.entries()) {
      const { capability, geometry } = pass.cook.context;
      const family = pass.cook.shadowTemplate ? '1' : '0';
      const sortKey = batchJobSortKey(pass);
      pushJob({
        itemIndex,
        passIndex,
        address: 'direct',
        chunkKey: `${family}\0direct\0${capability}\0${geometry}`,
        sortKey,
        source: pass.direct.source,
        options: pass.direct.options,
      });
      if (pass.scene !== undefined) {
        pushJob({
          itemIndex,
          passIndex,
          address: 'scene',
          chunkKey: `${family}\0scene\0${capability}\0${geometry}`,
          sortKey,
          source: pass.scene.program.source,
          options: pass.scene.program.options,
        });
      }
    }
  }
  const chunks: MaterialBatchChunk[] = [];
  for (const [key, jobs] of chunkMap) {
    jobs.sort((left, right) => left.sortKey.localeCompare(right.sortKey));
    chunks.push({ key, jobs, next: 0, tail: jobs.length, claimed: false });
  }
  chunks.sort(
    (left, right) => right.jobs.length - left.jobs.length || left.key.localeCompare(right.key),
  );
  return { chunks, directOutcomes, sceneOutcomes, pendingCounts, totalJobs };
}

function claimBatchChunk(chunks: readonly MaterialBatchChunk[]): MaterialBatchChunk | undefined {
  for (const chunk of chunks) {
    if (!chunk.claimed && chunk.next < chunk.tail) {
      chunk.claimed = true;
      return chunk;
    }
  }
  return undefined;
}

// Steal from the tail only when enough jobs remain to amortize a cold composer switch.
function stealBatchJob(chunks: readonly MaterialBatchChunk[]): MaterialBatchCompileJob | undefined {
  let best: MaterialBatchChunk | undefined;
  let bestRemaining = 2;
  for (const chunk of chunks) {
    const remaining = chunk.tail - chunk.next;
    if (remaining > bestRemaining) {
      bestRemaining = remaining;
      best = chunk;
    }
  }
  if (best === undefined) return undefined;
  return best.jobs[--best.tail];
}

async function runAffinityBatchChunks(
  chunks: readonly MaterialBatchChunk[],
  totalJobs: number,
  concurrency: number,
  compile: typeof compileShader,
  onResult: (job: MaterialBatchCompileJob, outcome: BatchOutcome) => void,
): Promise<void> {
  if (totalJobs === 0) return;
  const width = Math.max(1, Math.min(totalJobs, concurrency));
  await Promise.all(
    Array.from({ length: width }, async () => {
      let owned: MaterialBatchChunk | undefined;
      for (;;) {
        let job: MaterialBatchCompileJob | undefined;
        if (owned !== undefined && owned.next < owned.tail) {
          job = owned.jobs[owned.next++];
        } else {
          owned = claimBatchChunk(chunks);
          job = owned !== undefined ? owned.jobs[owned.next++] : stealBatchJob(chunks);
        }
        if (job === undefined) break;
        let outcome: BatchOutcome;
        try {
          outcome = { status: 'fulfilled', value: await compile(job.source, job.options) };
        } catch (reason) {
          outcome = { status: 'rejected', reason };
        }
        onResult(job, outcome);
      }
    }),
  );
}

function hasBatchItemRejection(
  passCount: number,
  directs: readonly (BatchOutcome | undefined)[],
  scenes: readonly (BatchOutcome | undefined)[],
): boolean {
  for (let passIndex = 0; passIndex < passCount; passIndex++) {
    if (directs[passIndex]?.status === 'rejected' || scenes[passIndex]?.status === 'rejected')
      return true;
  }
  return false;
}

function unwrapBatchCompileOutcome(
  outcome: BatchOutcome | undefined,
  missingMessage: string,
  authoredSource: string,
  diagnosticSource: string,
): Result<CompileResult, ShaderError> {
  if (outcome === undefined) throw new Error(missingMessage);
  if (outcome.status === 'rejected') throw outcome.reason;
  const compiled = outcome.value;
  return compiled.ok
    ? compiled
    : err(mapCookErrorToAuthoredSource(compiled.error, authoredSource, diagnosticSource));
}

function finalizeBatchItem(
  item: PreparedMaterialCookItem,
  directs: readonly (BatchOutcome | undefined)[],
  scenes: readonly (BatchOutcome | undefined)[],
): Result<MaterialCookedAsset, MaterialCookError> {
  const cooked: MaterialCookedPass[] = [];
  for (const [passIndex, pass] of item.passes.entries()) {
    const direct = unwrapBatchCompileOutcome(
      directs[passIndex],
      'material batch omitted direct compilation',
      pass.cook.sourceRecord.source,
      pass.direct.source,
    );
    if (!direct.ok) return direct;
    let sceneCompiled: CompileResult | undefined;
    if (pass.scene !== undefined) {
      const scene = unwrapBatchCompileOutcome(
        scenes[passIndex],
        'material batch omitted scene-index compilation',
        pass.cook.sourceRecord.source,
        pass.scene.diagnosticSource,
      );
      if (!scene.ok) return scene;
      sceneCompiled = scene.value;
    }
    const published = publishCompiledMaterialPass(pass, direct.value, sceneCompiled, 'direct');
    if (!published.ok) return published;
    cooked.push(published.value);
  }
  return ok({ resolved: item.resolved, passes: cooked, layerPlan: item.layerPlan });
}

/**
 * Cook a wave of material variant requests while partitioning compilations into
 * homogeneous template/address/capability chunks so each compiler Worker retains
 * its warm Naga Oil import prefix across variants instead of thrashing.
 */
export async function cookMaterialAssetBatch(
  requests: readonly {
    readonly request: MaterialCookRequest;
    readonly selectedPasses?: readonly string[];
  }[],
  compile: typeof compileShader,
  concurrency: number,
  preparedSurfaces?: MaterialSurfacePreparation,
  onItemComplete?: (index: number, result: Result<MaterialCookedAsset, MaterialCookError>) => void,
): Promise<Result<MaterialCookedAsset, MaterialCookError>[]> {
  if (requests.length === 0) return [];
  const prepared = requests.map((entry) =>
    prepareMaterialCookItem(entry.request, entry.selectedPasses, preparedSurfaces),
  );
  const { chunks, directOutcomes, sceneOutcomes, pendingCounts, totalJobs } =
    buildBatchCompilePlan(prepared);
  const results = new Array<Result<MaterialCookedAsset, MaterialCookError> | undefined>(
    prepared.length,
  );
  await runAffinityBatchChunks(chunks, totalJobs, concurrency, compile, (job, outcome) => {
    const target = job.address === 'direct' ? directOutcomes : sceneOutcomes;
    const row = target.get(job.itemIndex);
    if (row !== undefined) row[job.passIndex] = outcome;
    const remaining = (pendingCounts[job.itemIndex] ?? 1) - 1;
    pendingCounts[job.itemIndex] = remaining;
    if (remaining !== 0) return;
    const entry = prepared[job.itemIndex];
    if (entry === undefined || !entry.ok) return;
    const directs = directOutcomes.get(job.itemIndex) ?? [];
    const scenes = sceneOutcomes.get(job.itemIndex) ?? [];
    if (hasBatchItemRejection(entry.value.passes.length, directs, scenes)) return;
    const finalized = finalizeBatchItem(entry.value, directs, scenes);
    results[job.itemIndex] = finalized;
    onItemComplete?.(job.itemIndex, finalized);
  });
  for (const [itemIndex, entry] of prepared.entries()) {
    if (results[itemIndex] !== undefined) continue;
    if (!entry.ok) {
      results[itemIndex] = entry;
      continue;
    }
    const finalized = finalizeBatchItem(
      entry.value,
      directOutcomes.get(itemIndex) ?? [],
      sceneOutcomes.get(itemIndex) ?? [],
    );
    results[itemIndex] = finalized;
    onItemComplete?.(itemIndex, finalized);
  }
  return results as Result<MaterialCookedAsset, MaterialCookError>[];
}

/** Compile only the requested passes under an initialized, portable compiler. */
export function compileMaterialSelection(
  request: MaterialCookRequest,
  compiler: PreparedShaderCompiler,
  selectedPasses: readonly string[],
): Result<MaterialCookedAsset, MaterialCookError> {
  const work = materialCompilation(request, selectedPasses, undefined);
  let next = work.next();
  while (!next.done) next = work.next(compiler.compile(...next.value));
  return next.value;
}

/** Runtime templates compile the address requested by the receiving renderer. */
export function compileMaterialAddressSelection(
  request: MaterialCookRequest,
  compiler: PreparedShaderCompiler,
  selection: { readonly pass: string; readonly address: MaterialProgramAddress },
): Result<MaterialCookedPass | undefined, MaterialCookError> {
  const prepared = prepareMaterialCookUnit(request, undefined);
  if (!prepared.ok) return prepared;
  const { unit } = prepared.value;
  const pass = unit.passes.find(({ name }) => name === selection.pass);
  if (pass === undefined) return ok(undefined);
  const lowered = prepareMaterialPass(unit, pass, selection.address === 'scene-index');
  if (!lowered.ok) return lowered;
  const { cook, scene, direct } = lowered.value;
  const program = selection.address === 'scene-index' ? scene?.program : direct;
  if (program === undefined) return ok(undefined);
  const compiled = compiler.compile(program.source, program.options);
  if (!compiled.ok)
    return err(
      mapCookErrorToAuthoredSource(compiled.error, cook.sourceRecord.source, program.source),
    );
  return publishCompiledMaterialPass(lowered.value, compiled.value, undefined, selection.address);
}

function* materialCompilation(
  request: MaterialCookRequest,
  selectedPasses: readonly string[] | undefined,
  preparedSurfaces: MaterialSurfacePreparation | undefined,
): MaterialCompilation<MaterialCookedAsset> {
  const prepared = prepareMaterialCookUnit(request, preparedSurfaces);
  if (!prepared.ok) return prepared;
  const { unit, resolved, layerPlan } = prepared.value;
  const cooked: MaterialCookedPass[] = [];
  // Derive schema, physical layers and scene addressing from the complete
  // material above. A derivative producer may compile only its published
  // passes without changing that shared ABI or compiling discarded outputs.
  const selected = selectedPasses === undefined ? undefined : new Set(selectedPasses);
  if (
    selected !== undefined &&
    [...selected].some((name) => !unit.passes.some((pass) => pass.name === name))
  )
    return cookCompileError(
      'selected material passes declared by the resolved material',
      'material derivative selection contains an undeclared pass',
      'select derivative passes from the material producer roster',
    );
  for (const pass of unit.passes) {
    if (selected !== undefined && !selected.has(pass.name)) continue;
    const cookedPass = yield* cookMaterialPass(unit, pass);
    if (!cookedPass.ok) return cookedPass;
    cooked.push(cookedPass.value);
  }
  return ok({ resolved, passes: cooked, layerPlan });
}

function passVariantContext(
  request: MaterialCookRequest,
  pass: MaterialPass,
): MaterialVariantContext {
  const lightMode = materialPassLightMode(pass) ?? pass.name;
  return materialProgramContextForPass(
    request.context ?? DEFAULT_MATERIAL_VARIANT_CONTEXT,
    String(lightMode),
  );
}

function classifyPassTemplate(
  unit: MaterialCookUnit,
  pass: MaterialPass,
  context: MaterialVariantContext,
  sourceRecord: MaterialSourceRecord,
): MaterialPassCook {
  const standardTemplate = isStandardRootModule(pass.program.module);
  const mediumSurfaceTemplate =
    pass.program.module === 'forgeax::single-layer-medium' ||
    pass.program.module === 'forgeax::single-layer-water';
  const shadowTemplate = pass.program.module === DEFAULT_SHADOW_CASTER;
  const standardSurfaceTemplate =
    standardTemplate ||
    (shadowTemplate &&
      (pass.program.moduleSlots?.surface !== undefined ||
        unit.passes.some((entry) => isStandardRootModule(entry.program.module))));
  return {
    unit,
    pass,
    context,
    sourceRecord,
    standardTemplate,
    mediumSurfaceTemplate,
    shadowTemplate,
    standardSurfaceTemplate,
    sceneSurfaceTemplate:
      standardSurfaceTemplate ||
      mediumSurfaceTemplate ||
      (shadowTemplate && unit.materialHasSceneIndex),
  };
}

export function templateResourceNames(source: string): ReadonlySet<string> {
  return new Set(
    Array.from(
      source.matchAll(/@group\(1\)\s*@binding\(\d+\)\s+var(?:<[^>]+>)?\s+([A-Za-z_]\w*)\s*:/g),
      (match) => match[1] as string,
    ),
  );
}

function surfaceDynamicInputLayout(
  asset: ResolvedMaterial['asset'],
): Result<MaterialDynamicInputLayout | undefined, MaterialCookError> {
  if (asset.surface?.dynamicInput === undefined) return ok(undefined);
  const dynamicInput = deriveMaterialDynamicInputLayout(asset.surface.dynamicInput);
  return dynamicInput.ok
    ? ok(dynamicInput.value)
    : cookCompileError(
        'a valid producer-derived Surface dynamic input layout',
        dynamicInput.error.expected,
        dynamicInput.error.hint,
      );
}

interface MaterialRasterProgramInput {
  readonly source: string;
  readonly options: CompileOptions;
}

/**
 * Rebuild the exact raster program selected from an admitted material
 * publication. The producer digest fences byte identity before PSO admission.
 */
export function rebuildMaterialRasterProgram(
  compiler: Pick<PreparedShaderCompiler, 'compile'>,
  request: MaterialCookRequest,
  selection: {
    readonly pass: string;
    readonly address: MaterialProgramAddress;
    readonly artifactDigest: string;
  },
  preparedSurfaces?: MaterialSurfacePreparation,
): Result<CompileResult, MaterialCookError> {
  const lowered = prepareMaterialRasterProgram(request, selection, preparedSurfaces);
  if (!lowered.ok) return lowered;
  const compiled = compiler.compile(lowered.value.source, lowered.value.options);
  if (!compiled.ok) return compiled;
  if (`sha256:${sha256(compiled.value.wgsl)}` !== selection.artifactDigest)
    return cookCompileError(
      'WGSL matching the selected material program artifact digest',
      `material ${request.material} pass ${selection.pass} source does not match its cooked artifact`,
      're-cook the Material Pack and Engine shader library together',
    );
  return compiled;
}

/** Lower only the requested pass and address using the Pack producer's material rules. */
function prepareMaterialRasterProgram(
  request: MaterialCookRequest,
  selection: { readonly pass: string; readonly address: MaterialProgramAddress },
  preparedSurfaces: MaterialSurfacePreparation | undefined,
): Result<MaterialRasterProgramInput, MaterialCookError> {
  const prepared = prepareMaterialCookUnit(request, preparedSurfaces);
  if (!prepared.ok) return prepared;
  const { unit } = prepared.value;
  const pass = unit.passes.find((candidate) => candidate.name === selection.pass);
  if (pass === undefined)
    return cookCompileError(
      'a declared pass of the resolved material',
      `material ${request.material} does not declare pass ${selection.pass}`,
      'select an existing pass from the material publication',
    );
  const lowered = prepareMaterialPass(unit, pass, selection.address === 'scene-index');
  if (!lowered.ok) return lowered;
  if (selection.address === 'direct') return ok(lowered.value.direct);
  const scene = lowered.value.scene;
  return scene === undefined
    ? cookCompileError(
        'scene-index admission for the selected raster pass',
        `material ${request.material} pass ${pass.name} does not publish scene-index`,
        'select a published address for this material pass and device context',
      )
    : ok(scene.program);
}

interface PreparedMaterialPass {
  readonly cook: MaterialPassCook;
  readonly composed: ComposedPassSource;
  readonly entry: PassEntrySource;
  readonly fragmentEntry: string | undefined;
  readonly direct: MaterialRasterProgramInput;
  readonly sceneIndexDeclared: boolean;
  readonly scene?: {
    readonly program: MaterialRasterProgramInput;
    readonly diagnosticSource: string;
  };
}

function prepareMaterialPass(
  unit: MaterialCookUnit,
  pass: MaterialPass,
  includeSceneIndex: boolean,
): Result<PreparedMaterialPass, MaterialCookError> {
  const context = passVariantContext(unit.request, pass);
  const validatePassSelection = () => {
    if (
      unit.asset.surface?.deformation !== undefined &&
      context.geometry === 'skinned' &&
      (pass.program.module === 'forgeax::single-layer-water' ||
        pass.program.module === 'forgeax::single-layer-medium')
    )
      return cookCompileError(
        'rigid or instanced geometry for the selected Water deformation template',
        `material ${unit.request.material} pass ${pass.name} selects a Water template without Skin inputs`,
        'use the Standard Skin template with the shared deformation slot or author a Skin-aware vertex template',
      );
    if (
      (materialPassLightMode(pass) === 'PostProcess') !==
        isPostProcessBinding(pass.program.bindings) ||
      (isPostProcessBinding(pass.program.bindings) &&
        (unit.asset.surface !== undefined ||
          pass.outputs?.length !== 1 ||
          pass.outputs[0]?.format !== 'rgba16float'))
    )
      return cookCompileError(
        'an explicit PostProcess tag with the post-process binding contract and one current-output RGBA16float output',
        `material ${unit.request.material} pass ${pass.name} has incompatible post-process declarations`,
        'author the fullscreen material as an independent root and use a child for value/static overrides',
      );

    return undefined;
  };
  const validatePassSelectionFailure = validatePassSelection();
  if (validatePassSelectionFailure !== undefined) return validatePassSelectionFailure;

  const sourceRecord = unit.request.sources.get(pass.program.module);
  if (!sourceRecord.ok) return err(sourceRecord.error);
  const templateResources = templateResourceNames(sourceRecord.value.source);
  const cook = classifyPassTemplate(unit, pass, context, sourceRecord.value);
  const dynamicInput = surfaceDynamicInputLayout(unit.asset);
  if (!dynamicInput.ok) return dynamicInput;
  const usesSurfaceSlot =
    sourceRecord.value.slots.includes('surface') || isSingleLayerWaterPassCook(cook);
  const composed = usesSurfaceSlot
    ? composeSurfaceSlotPass(cook, templateResources, dynamicInput.value)
    : composeModuleSlotPass(cook);
  if (!composed.ok) return composed;
  const entry = prepareDirectEntry(cook, composed.value);
  if (!entry.ok) return entry;
  const fragmentEntry = pass.program.fragmentEntry ?? defaultFragmentEntry(context);
  if (pass.outputs !== undefined && fragmentEntry === undefined) {
    return err(
      createMaterialError('material-output-contract-invalid', {
        code: 'material-output-contract-invalid',
        material: unit.request.material,
        pass: pass.name,
        location: 0,
        reason: 'declared color outputs require a selected fragment entry',
      }),
    );
  }
  const compileDefines = passCompileDefines(cook, composed.value);

  const direct: MaterialRasterProgramInput = {
    source: entry.value.loweredSource,
    options: {
      id: `${pass.program.module}::${pass.name}`,
      renderEntries: passRenderEntries(cook, pass.program.vertexEntry ?? 'vs_main', fragmentEntry),
      imports: entry.value.compileImports,
      defines: compileDefines,
    },
  };
  const sceneSurface = canCompileSceneSurface(cook, entry.value);
  const sceneIndexDeclared = sceneSurface || entry.value.customSceneProgram;
  const prepared = {
    cook,
    composed: composed.value,
    entry: entry.value,
    fragmentEntry,
    direct,
    sceneIndexDeclared,
  };
  if (!includeSceneIndex || !sceneIndexDeclared) return ok(prepared);
  const sceneEntry = prepareSceneIndexEntry(
    cook,
    entry.value,
    sceneSurface && usesSurfaceSlot,
    templateResources,
    dynamicInput.value,
  );
  if (!sceneEntry.ok) return sceneEntry;
  return ok({
    ...prepared,
    scene: {
      program: sceneIndexProgramInput(cook, sceneEntry.value, fragmentEntry, compileDefines),
      diagnosticSource: sceneEntry.value.source,
    },
  });
}

function* cookMaterialPass(
  unit: MaterialCookUnit,
  pass: MaterialPass,
): MaterialCompilation<MaterialCookedPass> {
  const prepared = prepareMaterialPass(unit, pass, true);
  if (!prepared.ok) return prepared;
  const { cook, direct, scene } = prepared.value;
  const source = cook.sourceRecord.source;
  const compiled = yield [direct.source, direct.options];
  if (!compiled.ok) return err(mapCookErrorToAuthoredSource(compiled.error, source, direct.source));
  // Direct and scene-index have separate declarations and cannot coexist in
  // one module. Each published address must pass native interface validation.
  let sceneCompiled: CompileResult | undefined;
  if (scene !== undefined) {
    const result = yield [scene.program.source, scene.program.options];
    if (!result.ok)
      return err(mapCookErrorToAuthoredSource(result.error, source, scene.diagnosticSource));
    sceneCompiled = result.value;
  }
  return publishCompiledMaterialPass(prepared.value, compiled.value, sceneCompiled, 'direct');
}

function publishCompiledMaterialPass(
  prepared: PreparedMaterialPass,
  compiled: CompileResult,
  sceneCompiled: CompileResult | undefined,
  address: MaterialProgramAddress,
): Result<MaterialCookedPass, MaterialCookError> {
  const { cook, composed, entry, fragmentEntry, sceneIndexDeclared } = prepared;
  const { unit, pass } = cook;
  if (address === 'direct') {
    const checked = checkPassInterface(cook, entry, compiled, sceneIndexDeclared);
    if (!checked.ok) return checked;
  }
  const abi = publishPassAbi(
    cook,
    composed,
    entry,
    compiled,
    sceneCompiled,
    address,
    sceneIndexDeclared,
  );
  if (!abi.ok) return abi;
  const systemInputs = materialSystemInputs(
    unit.request.sources,
    composed.sourceClosure,
    compiled.bindings,
  );
  if (!systemInputs.ok) return systemInputs;
  const specialWaterValidation = validateEngineWaterSpecialPassBindings(
    cook,
    compiled,
    abi.value.directEntry,
    fragmentEntry,
    abi.value.vertexInputs.length,
  );
  if (!specialWaterValidation.ok) return specialWaterValidation;
  if (!specialWaterValidation.value) {
    const bindingFailure = validateMaterialProgramBindings(
      pass.program,
      compiled.bindings,
      systemInputs.value,
    );
    if (bindingFailure !== undefined) return err(bindingFailure);
    const validatePostProcessEntry = () => {
      if (isPostProcessBinding(pass.program.bindings)) {
        const vertex = compiled.reflection.entryPoints?.find(
          (entry) => entry.stage === 'vertex' && entry.name === abi.value.directEntry,
        );
        const fragment = compiled.reflection.entryPoints?.find(
          (entry) => entry.stage === 'fragment' && entry.name === fragmentEntry,
        );
        if (
          abi.value.vertexInputs.length !== 0 ||
          vertex === undefined ||
          fragment === undefined ||
          !(pass.program.bindings === 'post-process' ? [1, 2, 3] : [1, 3]).every((binding) =>
            fragment.bindings.some((read) => read.group === 0 && read.binding === binding),
          )
        ) {
          return cookCompileError(
            'a reflected fullscreen vertex entry and fragment reads of scene color, depth and pass inputs',
            `material ${unit.request.material} pass ${pass.name} does not consume its fullscreen ABI`,
            'remove vertex attributes and consume the declared post-process input resources, then re-cook',
          );
        }
      }

      return undefined;
    };
    const validatePostProcessEntryFailure = validatePostProcessEntry();
    if (validatePostProcessEntryFailure !== undefined) return validatePostProcessEntryFailure;
  }

  return ok(
    cookedPassRecord(cook, composed, entry, compiled, sceneCompiled, {
      ...abi.value,
      ...(systemInputs.value === undefined ? {} : { systemInputs: systemInputs.value }),
    }),
  );
}

function cookedPassRecord(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
  entry: PassEntrySource,
  compiled: CompileResult,
  sceneCompiled: CompileResult | undefined,
  abi: MaterialProgramAbi,
): MaterialCookedPass {
  const { unit, pass } = cook;
  const file = {
    reservedIdentifier:
      cook.sourceRecord.provenance === 'engine'
        ? (ENGINE_MODULE_ALIASES[pass.program.module] ?? pass.program.module)
        : undefined,
    program: pass.program,
  };
  const gbuffer = engineMaterialGBuffer(file);
  const compactGbuffer =
    gbuffer !== undefined &&
    compiled.reflection.entryPoints?.some(({ name }) => name === 'fs_gbuffer_compact')
      ? ('standard-gbuffer/4' as const)
      : undefined;
  const forwardFog = engineMaterialForwardFog(file);
  return {
    pass: pass.name,
    context: cook.context,
    ...(unit.request.vertexColorAvailable === undefined
      ? {}
      : { vertexColorAvailable: unit.request.vertexColorAvailable }),
    module: pass.program.module,
    parameters: unit.parameters,
    paramSchema: unit.schema,
    generatedModule: unit.generatedModule,
    sourceClosure: composed.sourceClosure,
    sourceClosureDigest: passSourceClosureDigest(cook, composed, entry),
    compile: compiled,
    ...(sceneCompiled === undefined ? {} : { sceneCompile: sceneCompiled }),
    layoutIdentity: unit.derived.layoutIdentity,
    abi: {
      ...abi,
      ...(gbuffer === undefined
        ? {}
        : {
            gbuffer,
            ...(compactGbuffer === undefined ? {} : { compactGbuffer }),
            receiptIdentity: `${abi.receiptIdentity}/${gbuffer}${compactGbuffer === undefined ? '' : `/${compactGbuffer}`}`,
            generation: abi.generation + 1,
          }),
      ...(forwardFog === undefined ? {} : { forwardFog }),
      ...(compiled.reflection.entryPoints === undefined
        ? {}
        : { entryPoints: compiled.reflection.entryPoints }),
      ...(pass.program.bindings === undefined ? {} : { bindings: pass.program.bindings }),
      ...(pass.program.sceneDepth === undefined ? {} : { sceneDepth: pass.program.sceneDepth }),
      ...(pass.program.postProcess === undefined ? {} : { postProcess: pass.program.postProcess }),
    },
    ...(composed.readsVertexColor === undefined
      ? {}
      : { readsVertexColor: composed.readsVertexColor }),
  };
}

/**
 * Select the scene-index entry source, or undefined when the pass publishes only
 * a direct entry. A Surface template recomposes its Surface over the scene row.
 */
function canCompileSceneSurface(cook: MaterialPassCook, entry: PassEntrySource): boolean {
  const { context } = cook;
  return (
    context.geometry !== 'terrain' &&
    context.capability !== 'uniform-fallback' &&
    cook.sceneSurfaceTemplate &&
    declaresSceneIndexEntry(entry.loweredSource) &&
    cook.unit.derived.totalBytes <= GPU_DRIVEN_MATERIAL_ROW_BYTES
  );
}

function prepareSceneIndexEntry(
  cook: MaterialPassCook,
  entry: PassEntrySource,
  recomposeSurface: boolean,
  templateResources: ReadonlySet<string>,
  dynamicInput: MaterialDynamicInputLayout | undefined,
): Result<SceneEntrySource, MaterialCookError> {
  if (recomposeSurface) return composeSceneSurfaceEntry(cook, templateResources, dynamicInput);
  return ok({ source: entry.loweredSource, imports: entry.compileImports });
}

/** Surface-selection inputs shared by the direct and scene-index Surface compositions. */
function surfaceCompositionSelection(
  cook: MaterialPassCook,
  dynamicInput: MaterialDynamicInputLayout | undefined,
): Pick<
  SurfaceCompositionRequest,
  'surfaceModule' | 'surfaceModel' | 'dynamicInput' | 'deformation' | 'surfaceAbiVersion'
> {
  const surface = cook.unit.asset.surface;
  const selectedSurfaceModule = cook.pass.program.moduleSlots?.surface ?? surface?.module;
  return {
    ...(selectedSurfaceModule === undefined ? {} : { surfaceModule: selectedSurfaceModule }),
    ...(surface?.model === undefined ? {} : { surfaceModel: surface.model }),
    ...(surface?.abiVersion === undefined ? {} : { surfaceAbiVersion: surface.abiVersion }),
    ...(dynamicInput === undefined ? {} : { dynamicInput }),
    ...(surface?.deformation === undefined ? {} : { deformation: surface.deformation }),
  };
}

function prepareCookSurface(
  cook: MaterialPassCook,
  generatedParameters: string,
  dynamicInput: MaterialDynamicInputLayout | undefined,
): ReturnType<typeof composeSurfaceSource> {
  const { material, sources } = cook.unit.request;
  const { name: pass, program } = cook.pass;
  const isSlw = isSingleLayerWaterPassCook(cook);
  const effectiveGeneratedParameters = isSlw
    ? relocateSingleLayerWaterParameterBindings(generatedParameters)
    : generatedParameters;
  const effectiveSources = isSlw
    ? (sources.withGeneratedSource(SINGLE_LAYER_WATER_COOK_TEMPLATE_MODULE, () => ({
        source: buildSingleLayerWaterCookTemplateSource(cook.sourceRecord.source),
        path: cook.sourceRecord.path,
        virtual: true,
        provenance: 'engine',
        slots: ['deformation', 'surface'],
      })) ?? sources)
    : sources;
  const templateModule = isSlw ? SINGLE_LAYER_WATER_COOK_TEMPLATE_MODULE : program.module;
  const selection = {
    ...surfaceCompositionSelection(cook, dynamicInput),
    ...(program.sceneDepth === 'before-pass' ? { sceneDepth: 'before-pass' as const } : {}),
  };
  const preparation = cook.unit.preparedSurfaces;
  const cache = !isSlw && preparation?.sources === sources ? preparation.entries : undefined;
  const key =
    cache === undefined
      ? undefined
      : JSON.stringify([pass, templateModule, effectiveGeneratedParameters, selection]);
  if (key !== undefined) {
    const prepared = cache?.get(key);
    if (prepared !== undefined) return ok(prepared);
  }
  const prepared = composeSurfaceSource({
    material,
    pass,
    templateModule,
    sources: effectiveSources,
    generatedParameters: effectiveGeneratedParameters,
    ...selection,
  });
  if (!prepared.ok) return prepared;
  const normalizedValue: SurfaceComposition = isSlw
    ? {
        ...prepared.value,
        templateModule: SINGLE_LAYER_WATER_ROOT_MODULE,
        sourceClosure: [
          ...new Set(
            prepared.value.sourceClosure.map((mod) =>
              mod === SINGLE_LAYER_WATER_COOK_TEMPLATE_MODULE
                ? SINGLE_LAYER_WATER_ROOT_MODULE
                : mod,
            ),
          ),
        ].sort(),
      }
    : prepared.value;
  if (key !== undefined) cache?.set(key, normalizedValue);
  return ok(normalizedValue);
}

function composeSurfaceSlotPass(
  cook: MaterialPassCook,
  templateResources: ReadonlySet<string>,
  dynamicInput: MaterialDynamicInputLayout | undefined,
): Result<ComposedPassSource, MaterialCookError> {
  const generatedParameters = generateParameterModule(cook.unit.schema, {
    excludeResources: templateResources,
    standardTextureDefines: cook.standardTemplate,
  });
  const surface = prepareCookSurface(cook, generatedParameters, dynamicInput);
  if (!surface.ok) return surface;
  return ok({
    source: surface.value.source,
    imports: surface.value.imports,
    sourceClosure: surface.value.sourceClosure,
    sourceClosureDigest: surface.value.sourceClosureDigest,
    surfaceModule: surface.value.surfaceModule,
    readsVertexColor: surface.value.readsVertexColor,
    engineTemplateInputs: surface.value.engineTemplateInputs,
  });
}

function composeModuleSlotPass(
  cook: MaterialPassCook,
): Result<ComposedPassSource, MaterialCookError> {
  const { sources } = cook.unit.request;
  const { moduleId, source } = cook.sourceRecord;
  const composedSource = applyModuleSlots(
    source,
    cook.pass.program.module,
    cook.pass.program.moduleSlots,
    sources,
  );
  if (!composedSource.ok) return composedSource;
  const imports = collectSourceClosure(composedSource.value, sources, cook.unit.generatedModule);
  if (!imports.ok) return imports;
  const sourceClosure = [moduleId, ...Object.keys(imports.value).sort()];
  return ok({
    source: composedSource.value,
    imports: imports.value,
    sourceClosure,
    sourceClosureDigest: digestMaterialSourceClosure({ [moduleId]: source, ...imports.value }),
    surfaceModule: undefined,
    readsVertexColor: undefined,
    engineTemplateInputs: sourceClosure.every((module) => {
      if (module === 'forgeax_material::parameters') return true;
      const dependency = sources.get(module);
      return dependency.ok && dependency.value.provenance === 'engine';
    }),
  });
}

function prepareDirectEntry(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
): Result<PassEntrySource, MaterialCookError> {
  // A shared surface can own the material interface behind an import. The
  // generated parameter module remains in the closure for dependency
  // tracking, but must not be inserted into the entry when an imported
  // owner already declares `Material` at @group(1) @binding(0).
  const authoredRootInterface = hasAuthoredMaterialInterface(composed.source);
  const importedAuthoredInterface = Object.entries(composed.imports).some(
    ([module, importedSource]) =>
      module !== 'forgeax_material::parameters' && hasAuthoredMaterialInterface(importedSource),
  );
  const authoredInterface = authoredRootInterface || importedAuthoredInterface;
  const customSceneProgram =
    !cook.standardTemplate &&
    !cook.shadowTemplate &&
    cook.context.capability !== 'uniform-fallback' &&
    declaresSceneIndexEntry(composed.source);
  let needsGeneratedVisibleItems = false;
  if (customSceneProgram) {
    const bindings = checkSceneIndexBindings(composed);
    if (!bindings.ok) return bindings;
    needsGeneratedVisibleItems = bindings.value;
  }
  const generatedModuleForEntry = customSceneProgram
    ? sceneIndexParameterModule(cook, needsGeneratedVisibleItems)
    : ok(cook.unit.generatedModule);
  if (!generatedModuleForEntry.ok) return generatedModuleForEntry;
  const usesInlineGeneratedModule =
    !composed.source.includes('forgeax_material::parameters') &&
    !composed.source.includes('struct MaterialParameters') &&
    !authoredInterface;
  const sourceWithInterface = usesInlineGeneratedModule
    ? composed.source.replace(
        /^(\s*#define_import_path\s+[^\n]+\n?)/,
        `$1${generatedModuleForEntry.value.replace(/^#define_import_path[^\n]+\n?/, '')}\n`,
      )
    : composed.source;
  const importsForEntry = customSceneProgram
    ? lowerImportSources(composed.imports, (importedSource) =>
        augmentSceneIndexParameterImports(importedSource, needsGeneratedVisibleItems),
      )
    : composed.imports;
  const sourceForEntry = customSceneProgram
    ? augmentSceneIndexParameterImports(sourceWithInterface, needsGeneratedVisibleItems)
    : sourceWithInterface;
  const loweredSource = lowerTemplateEntryBindings(cook, sourceForEntry);
  return ok({
    authoredInterface,
    importedAuthoredInterface,
    customSceneProgram,
    loweredSource,
    ...entryImports(
      cook.unit.generatedModule,
      generatedModuleForEntry.value,
      loweredSource,
      cook.unit.mediumSurface && !isSingleLayerWaterPassCook(cook)
        ? lowerImportSources(importsForEntry, (source) =>
            lowerMediumPhysicalBindings(source, cook.unit.derived.userRegionBindingEnd),
          )
        : importsForEntry,
      usesInlineGeneratedModule,
    ),
  });
}

function sceneIndexParameterModule(
  cook: MaterialPassCook,
  needsGeneratedVisibleItems: boolean,
): Result<string, MaterialCookError> {
  const { derived, sceneRowStride, schema } = cook.unit;
  try {
    if (sceneRowStride > GPU_DRIVEN_MATERIAL_ROW_BYTES)
      throw sceneIndexAbiError(
        'material schema exceeds the scene-index capacity',
        derived.totalBytes,
        GPU_DRIVEN_MATERIAL_ROW_BYTES,
        'bg-overflow',
        cook.pass.program.module,
      );
    return ok(
      generateParameterModule(schema, {
        sceneIndex: true,
        ...(cook.mediumSurfaceTemplate ? { sceneIndexDeclarations: false } : {}),
        sceneRowStride,
        ...(needsGeneratedVisibleItems ? { visibleItemsBinding: SCENE_VISIBLE_ITEMS_BINDING } : {}),
      }),
    );
  } catch (error) {
    return err(
      sceneIndexAbiError(
        error instanceof Error ? error.message : String(error),
        derived.totalBytes,
        GPU_DRIVEN_MATERIAL_ROW_BYTES,
        'bg-overflow',
        cook.pass.program.module,
      ),
    );
  }
}

/** Relocate Engine template resources after the effective authored parameter region. */
function lowerTemplateEntryBindings(cook: MaterialPassCook, source: string): string {
  if (isSingleLayerWaterPassCook(cook)) return source;
  if (cook.unit.mediumSurface)
    return lowerMediumPhysicalBindings(source, cook.unit.derived.userRegionBindingEnd);

  const module = cook.pass.program.module;
  const standardFamily =
    cook.standardTemplate ||
    module === 'forgeax_material::standard' ||
    module === 'forgeax_material::pbr-skin' ||
    module === DEFAULT_SHADOW_CASTER;
  if (!standardFamily) return source;
  return lowerStandardPhysicalBindings(
    source,
    cook.unit.schema,
    false,
    {},
    cookedProjection(cook.unit),
  );
}

/** Relocate only renderer-owned resources; authored texture slots retain derive(schema). */
const MEDIUM_BINDING_NAMES = [
  'mediumSkySh',
  'mediumIrradianceSampler',
  'mediumPrefilterMap',
  'mediumPrefilterSampler',
  'mediumBrdfLut',
  'mediumSkylight',
  'surfaceBackdropSampler',
  'surfaceBackdropTexture',
  'surfaceRawDepthSampler',
  'surfaceRawDepthTexture',
  'surfaceNearestLayerSampler',
  'surfaceNearestLayerTexture',
  'surfaceNearestDepthSampler',
  'surfaceNearestDepthTexture',
  'planarReflectionTexture',
  'planarReflection',
  'surfaceFoamSimulationSampler',
  'surfaceFoamSimulationTexture',
  'surfaceFoamHeightSampler',
  'waterFluidFields',
  'waterFluidDescriptors',
];

function lowerMediumPhysicalBindings(source: string, start: number): string {
  // @group(1) @binding(0) is reserved for the material UBO even when paramSchema is empty
  // (matching single-layer-medium.wgsl, which places mediumSkySh at @binding(1)).
  const base = Math.max(1, start);
  return source.replace(
    /(@group\(1\)\s*@binding\()\d+(\)\s+var(?:<[^>]+>)?\s+([A-Za-z_]\w*)\b)/g,
    (declaration, prefix: string, suffix: string, name: string) => {
      const index = MEDIUM_BINDING_NAMES.indexOf(name);
      return index < 0 ? declaration : `${prefix}${base + index}${suffix}`;
    },
  );
}

function lowerImportSources(
  imports: Readonly<Record<string, string>>,
  lower: (source: string) => string,
): Readonly<Record<string, string>> {
  let changed: Record<string, string> | undefined;
  for (const module of Object.keys(imports)) {
    const source = imports[module] as string;
    const lowered = lower(source);
    if (lowered !== source) {
      changed ??= { ...imports };
      changed[module] = lowered;
    }
  }
  return changed ?? imports;
}

function entryImports(
  generatedModule: string,
  generatedModuleForEntry: string,
  loweredSource: string,
  importsForEntry: Readonly<Record<string, string>>,
  usesInlineGeneratedModule: boolean,
): Pick<PassEntrySource, 'compileImports' | 'effectiveClosureImports'> {
  if (generatedModuleForEntry === generatedModule)
    return { compileImports: importsForEntry, effectiveClosureImports: importsForEntry };
  const withSceneModule = {
    ...importsForEntry,
    'forgeax_material::parameters': generatedModuleForEntry,
  };
  return {
    compileImports:
      loweredSource.includes('forgeax_material::parameters') &&
      !/@group\s*\(\s*1\s*\)\s*@binding\s*\(\s*46\s*\)/.test(loweredSource)
        ? withSceneModule
        : importsForEntry,
    effectiveClosureImports: usesInlineGeneratedModule ? withSceneModule : importsForEntry,
  };
}

function defaultFragmentEntry(context: MaterialVariantContext): string | undefined {
  if (context.pass === 'depth') return undefined;
  if (context.pass === 'shadow') return 'fs_shadow';
  return context.pipeline !== 'forward' ? 'fs_gbuffer' : 'fs_main';
}

const WATER_FRAGMENT_OUTPUTS: Readonly<
  Record<string, keyof typeof SINGLE_LAYER_WATER_PASS_OUTPUTS>
> = {
  fs_main: 'color',
};

function passRenderEntries(
  cook: MaterialPassCook,
  vertex: string,
  fragment: string | undefined,
): NonNullable<CompileOptions['renderEntries']> {
  const { pass } = cook;
  const waterOutputPass =
    cook.unit.asset.surface?.model === 'single-layer-water' && fragment !== undefined
      ? WATER_FRAGMENT_OUTPUTS[fragment]
      : undefined;
  const outputs =
    waterOutputPass === undefined ? pass.outputs : SINGLE_LAYER_WATER_PASS_OUTPUTS[waterOutputPass];
  return {
    vertex,
    ...(fragment === undefined ? {} : { fragment }),
    ...(outputs === undefined ? {} : { colorFormats: outputs.map((output) => output.format) }),
  };
}

/** Stock Standard Surface inputs that the parameter schema proves unused. */
function stockSurfaceInputDefines(
  stockSurface: boolean,
  switches: MaterialStaticSwitches | undefined,
  schema: readonly ParamSchemaEntry[],
): Readonly<Record<string, boolean>> {
  const parameterNames = new Set(schema.map((entry) => entry.name));
  const parallaxSelectable = standardParallaxSelectable((name) => parameterNames.has(name));
  return {
    STANDARD_VIEW_DIRECTION_UNUSED: stockSurface && !switches?.eye,
    STANDARD_UV_INPUT_UNUSED:
      stockSurface &&
      !switches?.hair &&
      !switches?.eye &&
      !schema.some((entry) => entry.type === 'texture2d'),
    STANDARD_TANGENT_INPUT_UNUSED:
      stockSurface &&
      !switches?.hair &&
      !parameterNames.has('normalTexture') &&
      !parameterNames.has('clearcoatNormalTexture') &&
      !parameterNames.has('anisotropyStrength') &&
      !parallaxSelectable,
    STANDARD_OBJECT_BASIS_UNUSED:
      stockSurface &&
      !switches?.eye &&
      !parameterNames.has('triplanarSpace') &&
      !parameterNames.has('normalMapSpace') &&
      !parameterNames.has('transmission') &&
      !parallaxSelectable,
    STANDARD_OBJECT_POSITION_UNUSED:
      stockSurface && !parameterNames.has('alphaHash') && !parameterNames.has('triplanarSpace'),
  };
}

const WATER_SWITCH_DEFINES: readonly (readonly [string, keyof MaterialStaticSwitches, boolean])[] =
  [
    ['WATER_USE_BAKED_SIMULATION', 'waterBakedSimulation', false],
    ['WATER_FLUID_SIMULATION', 'waterFluidSimulation', false],
    ['WATER_OCEAN_PATCH', 'waterOceanPatch', false],
  ];

function waterPassDefines(
  cook: MaterialPassCook,
  parameterNames: ReadonlySet<string>,
): Record<string, boolean> {
  const { unit, context } = cook;
  const switches = unit.asset.staticSwitches;
  const defines: Record<string, boolean> = {
    MATERIAL_WATER_DEFORMATION_AVAILABLE: unit.asset.surface?.deformation !== undefined,
    WATER_DEFAULT_DEFORMATION_AVAILABLE:
      unit.asset.surface?.deformation?.module === 'forgeax_material::water_deformation_default',
    WATER_SHADOW_PASS: context.pass === 'shadow',
    WATER_USE_NORMAL_TEXTURE: parameterNames.has('waterNormalTexture'),
    WATER_FOAM_TEXTURE_AVAILABLE: parameterNames.has('waterFoamTexture'),
    WATER_DYNAMIC_FOAM_AVAILABLE:
      switches?.waterFluidSimulation === true && parameterNames.has('waterFoamTexture'),
  };
  for (const [define, key, fallback] of WATER_SWITCH_DEFINES) {
    defines[define] = switches?.[key] ?? fallback;
  }
  return defines;
}

function passCompileDefines(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
): Readonly<Record<string, boolean>> {
  const { unit, context } = cook;
  const { surfaceModule } = composed;
  const parameterNames = new Set(unit.schema.map((entry) => entry.name));
  const stockSurface = surfaceModule === 'forgeax_material::default_standard_surface';
  const customSurface = surfaceModule !== undefined && !stockSurface;
  const switches = unit.asset.staticSwitches;
  const sheet = (cook.pass.renderState?.tags as Record<string, string> | undefined)
    ?.ThinTranslucent;
  return {
    ...(sheet === 'filter' || sheet === 'radiance'
      ? { THIN_TRANSLUCENT: true, ...(sheet === 'filter' ? { THIN_FILTER: true } : {}) }
      : {}),
    ALPHA_HASH_DISABLED: !parameterNames.has('alphaHash'),
    ALPHA_CLIPPING_DISABLED: !parameterNames.has('alphaCutoff'),
    // A custom Surface owns its output threshold; it need not use the stock
    // parameter names. Explicit authored coverage governs every pass. Missing
    // choices retain the conservative schema rule for raw material contracts.
    ALPHA_MASK:
      surfaceModule !== 'forgeax_material::opaque_surface' &&
      (customSurface
        ? (switches?.alphaClipping ?? parameterNames.has('alphaCutoff')) ||
          (switches?.alphaHash ?? parameterNames.has('alphaHash'))
        : parameterNames.has('alphaCutoff') || parameterNames.has('alphaHash')),
    ...stockSurfaceInputDefines(stockSurface, switches, unit.schema),
    // A custom Surface owns fragment evaluation, not the Engine vertex entry.
    // Drop the scene material copy only when that entry has no material-driven
    // displacement or authored deformation. Unknown templates remain conservative.
    STANDARD_VERTEX_MATERIAL_UNUSED:
      !parameterNames.has('displacementTexture') &&
      standardPositionProof(cook, composed, cook.pass.program.vertexEntry ?? 'vs_main') ===
        'standard-input',
    STANDARD_STOCK_SURFACE_AVAILABLE: stockSurface,
    ...waterPassDefines(cook, parameterNames),
    ...lowerMaterialProgramVariantContext(context, cook.pass.program.bindings),
    ...unit.contractDefines,
    // The uniform fallback has the portable sampled-texture budget. Its
    // Standard layout drops the dedicated transmission resources, so the
    // cooked source must drop the matching branch as well.
    ...(cook.standardTemplate && context.capability === 'uniform-fallback'
      ? { TRANSMISSION_AVAILABLE: false }
      : {}),
    ...(cook.shadowTemplate && surfaceModule === 'forgeax_material::opaque_surface'
      ? { OPAQUE_SHADOW_COVERAGE_AVAILABLE: true }
      : {}),
    ...(unit.request.vertexColorAvailable === undefined
      ? {}
      : { VERTEX_COLOR_AVAILABLE: unit.request.vertexColorAvailable }),
  };
}

function composeSceneSurfaceEntry(
  cook: MaterialPassCook,
  templateResources: ReadonlySet<string>,
  dynamicInput: MaterialDynamicInputLayout | undefined,
): Result<SceneEntrySource, MaterialCookError> {
  const { derived, schema } = cook.unit;
  let sceneGeneratedInterface: string;
  try {
    sceneGeneratedInterface = generateParameterModule(schema, {
      excludeResources: templateResources,
      standardTextureDefines: cook.standardTemplate,
      sceneIndex: true,
      sceneIndexDeclarations: false,
      sceneMaterialPrivate: true,
    });
  } catch (error) {
    return err(
      sceneIndexAbiError(
        error instanceof Error ? error.message : String(error),
        derived.totalBytes,
        GPU_DRIVEN_MATERIAL_ROW_BYTES,
        'bg-overflow',
        cook.pass.program.module,
      ),
    );
  }
  const sceneComposed = prepareCookSurface(cook, sceneGeneratedInterface, dynamicInput);
  if (!sceneComposed.ok) return sceneComposed;
  // The scene composition owns a different parameter provider: its
  // private `material` must be the same module imported by any composable
  // Surface helper. Reusing the direct imports here silently swaps back
  // to the uniform provider and leaves MaterialParameters/private symbols
  // unresolved in the scene entry.
  const isSlw = isSingleLayerWaterPassCook(cook);
  return ok({
    source: lowerSceneSurfaceSource(cook.unit, sceneComposed.value, isSlw),
    imports:
      cook.unit.mediumSurface && !isSlw
        ? lowerImportSources(sceneComposed.value.imports, (source) =>
            lowerMediumPhysicalBindings(source, derived.userRegionBindingEnd),
          )
        : sceneComposed.value.imports,
  });
}

function lowerSceneSurfaceSource(
  unit: MaterialCookUnit,
  composed: SurfaceComposition,
  isSingleLayerWater = false,
): string {
  if (isSingleLayerWater) {
    return lowerSingleLayerMediumSceneMaterial(composed.source, unit.schema);
  }
  if (unit.mediumSurface)
    return lowerMediumPhysicalBindings(
      lowerSingleLayerMediumSceneMaterial(composed.source, unit.schema),
      unit.derived.userRegionBindingEnd,
    );
  let source = lowerStandardPhysicalBindings(
    composed.source,
    unit.schema,
    false,
    {},
    cookedProjection(unit),
  );
  if (composed.surfaceModule !== 'forgeax_material::default_standard_surface') {
    source = adaptCustomSurfaceForSceneIndex(source);
  }
  if (!/\bfn\s+evaluate_standard_surface\s*\(/.test(source)) {
    source += `\nfn evaluate_standard_surface(input : SurfaceInput, _material : MaterialParameters) -> SurfaceData {\n  return evaluate_surface(input);\n}\n`;
  }
  return source;
}

function sceneIndexProgramInput(
  cook: MaterialPassCook,
  sceneEntry: SceneEntrySource,
  fragmentEntry: string | undefined,
  compileDefines: Readonly<Record<string, boolean>>,
): MaterialRasterProgramInput {
  const { sceneRowStride } = cook.unit;
  return {
    source: lowerSceneMaterialAddresses(sceneEntry.source, sceneRowStride),
    options: {
      id: `${cook.pass.program.module}::${cook.pass.name}::scene-index`,
      renderEntries: passRenderEntries(cook, 'vs_scene_index', fragmentEntry),
      imports: lowerImportSources(sceneEntry.imports, (source) =>
        lowerSceneMaterialAddresses(source, sceneRowStride),
      ),
      defines: { ...compileDefines, GPU_DRIVEN_SCENE_INDEX_AVAILABLE: true },
    },
  };
}

/** Check the reflected program interface against the material's derived parameter contract. */
function checkPassInterface(
  cook: MaterialPassCook,
  entry: PassEntrySource,
  compiled: CompileResult,
  hasSceneIndexEntry: boolean,
): Result<void, MaterialCookError> {
  const { unit, pass, context } = cook;
  const standardFamily = cook.standardTemplate || cook.shadowTemplate;
  const isSlw = isSingleLayerWaterPassCook(cook);
  const relocatedTextures = new Set(
    standardFamily
      ? standardPhysicalTextureFields(unit.schema)
      : isSlw
        ? unit.schema
            .filter((parameter) => inferMaterialParameterKind(parameter) === 'texture')
            .map((parameter) => parameter.name)
        : [],
  );
  if (!entry.authoredInterface) {
    const checked = compareMaterialBindings(
      unit.schema,
      compiled.bindings,
      pass.program.module,
      relocatedTextures,
    );
    if (!checked.ok) return checked;
  }
  // An imported surface may intentionally own a fixed Material ABI that is
  // different from the root material's projected parameter schema. Its
  // declaration is the authoritative contract for this pass; comparing it
  // to the root-derived interface would reject valid shared surfaces (for
  // example particle mesh Standard Surface variants) before they can publish.
  const lit = pass.program.bindings === 'render-lit-material-and-scene-depth';
  const lighting = lit
    ? materialLightingResources(unit.derived, entry.effectiveClosureImports, compiled)
    : ok<ReadonlySet<number>>(new Set());
  if (!lighting.ok) return lighting;
  if (entry.importedAuthoredInterface && !hasSceneIndexEntry && !lit) return ok(undefined);
  const reflectionChecked = compareDerivedMaterialInterface(
    unit.derived,
    compiled.reflection,
    relocatedTextures,
    !lit && (standardFamily || hasSceneIndexEntry),
    hasSceneIndexEntry && !cook.standardTemplate,
    lighting.value,
  );
  if (reflectionChecked.ok) return reflectionChecked;
  return err({
    ...reflectionChecked.error,
    detail: {
      ...reflectionChecked.error.detail,
      material: unit.request.material,
      pass: pass.name,
      module: pass.program.module,
      source: cook.sourceRecord.path,
      context: Object.fromEntries(
        Object.entries(context).map(([field, value]) => [field, String(value)]),
      ),
    },
  });
}

function passAbiKind(cook: MaterialPassCook, hasSceneIndexEntry: boolean): MaterialAbiKind {
  const { mediumSurface } = cook.unit;
  if (cook.sceneSurfaceTemplate && hasSceneIndexEntry && mediumSurface) return 'medium';
  if (cook.standardSurfaceTemplate && !mediumSurface) return 'standard';
  return hasSceneIndexEntry ? 'custom-scene' : 'direct';
}

function withPackedTangentFrameAbi(
  receipt: MaterialProgramAbi,
  directEntry: string,
  compiled: CompileResult,
  sceneCompiled: CompileResult | undefined,
  address: MaterialProgramAddress,
): MaterialProgramAbi {
  const packedDirect = `${directEntry}_packed`;
  const packedScene = 'vs_scene_index_packed';
  const isScene = address === 'scene-index';
  const packedInputs = materialVertexInputs(compiled.wgsl, isScene ? packedScene : packedDirect);
  if (packedInputs.some((input) => input.semantic === 'tangentFrame')) {
    if (
      sceneCompiled !== undefined &&
      !sameVertexInputs(packedInputs, materialVertexInputs(sceneCompiled.wgsl, packedScene))
    )
      throw new Error('packed direct and scene-index vertex inputs differ');
    return {
      ...receipt,
      tangentFrame32: {
        directEntry: packedDirect,
        ...(isScene || sceneCompiled !== undefined ? { sceneIndexEntry: packedScene } : {}),
        vertexInputs: packedInputs,
      },
    };
  }
  return receipt;
}

function publishPassAbi(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
  entry: PassEntrySource,
  compiled: CompileResult,
  sceneCompiled: CompileResult | undefined,
  address: MaterialProgramAddress,
  sceneIndexDeclared: boolean,
): Result<MaterialProgramAbi, MaterialCookError> {
  const isScene = address === 'scene-index';
  const hasSceneProgram = isScene || sceneCompiled !== undefined;
  const abiKind = passAbiKind(cook, sceneIndexDeclared);
  try {
    if (
      abiKind === 'custom-scene' &&
      !hasSceneIndexMaterialAccess(
        `${entry.loweredSource}\n${Object.values(entry.compileImports).join('\n')}`,
      )
    ) {
      throw new Error(
        'scene-index entry must read visibleItems and sceneMaterials through the published GPU Scene indices',
      );
    }
    const directEntry = cook.pass.program.vertexEntry ?? 'vs_main';
    const vertexInputs = reflectPassVertexInputs(
      cook,
      abiKind,
      isScene ? 'vs_scene_index' : directEntry,
      compiled,
      sceneCompiled,
      address,
    );
    if (!vertexInputs.ok) return vertexInputs;
    const publishedSurface =
      abiKind === 'direct'
        ? undefined
        : surfaceProgramAbi(
            cook.unit.asset,
            abiKind === 'standard' ? composed.surfaceModule : undefined,
          );
    if (abiKind === 'medium' && publishedSurface === undefined)
      throw new Error('single-layer medium material must publish a Surface ABI');
    const skin = validateSkinVertexResources(vertexInputs.value, compiled, cook.context);
    if (!skin.ok) return skin;
    const positionBounds = standardPositionProof(cook, composed, directEntry);
    const receipt = createMaterialProgramArtifactReceipt({
      ...(positionBounds === undefined ? {} : { positionBounds }),
      schema: cook.unit.schema,
      directEntry,
      vertexInputs: vertexInputs.value,
      ...(!hasSceneProgram
        ? {}
        : { sceneIndexEntry: 'vs_scene_index', rowStride: cook.unit.sceneRowStride }),
      ...(abiKind === 'standard' &&
      cook.unit.schema.some((parameter) => parameter.name === 'alphaCutoff') &&
      composed.surfaceModule === 'forgeax_material::default_standard_surface'
        ? { alphaMask: { cutoff: 'alphaCutoff', source: 'baseColor.a' } }
        : {}),
      ...(publishedSurface === undefined ? {} : { surface: publishedSurface }),
    });
    return ok(withPackedTangentFrameAbi(receipt, directEntry, compiled, sceneCompiled, address));
  } catch (error) {
    return sceneAbiFailure(abiKind, error);
  }
}

/** Scene-index families report ABI construction failures; other families rethrow them. */
function sceneAbiFailure(abiKind: MaterialAbiKind, error: unknown): Result<never, ShaderError> {
  if (abiKind !== 'medium' && abiKind !== 'custom-scene') throw error;
  if (error instanceof ShaderError) return err(error);
  const medium = abiKind === 'medium';
  return cookCompileError(
    medium
      ? `single-layer medium scene-index material with a ${GPU_DRIVEN_MATERIAL_ROW_BYTES}-byte opaque GPU Scene row`
      : `custom scene-index material schema that fits the ${GPU_DRIVEN_MATERIAL_ROW_BYTES}-byte GPU Scene row`,
    error instanceof Error ? error.message : String(error),
    medium
      ? 'keep the medium template scene-index declarations and both nearest-layer/color Surface passes intact'
      : 'reduce the published parameter schema or keep this material on its direct/specialized lane',
  );
}

/** Compiler-owned proof that an Engine template entry reads the canonical position input. */
function standardPositionProof(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
  directEntry: string,
): MaterialProgramAbi['positionBounds'] {
  const { sourceRecord, context } = cook;
  if (
    !composed.engineTemplateInputs ||
    sourceRecord.provenance !== 'engine' ||
    cook.unit.asset.surface?.deformation !== undefined ||
    !sourceRecord.slots.every((slot) => slot === 'surface' || slot === 'deformation') ||
    (context.geometry !== 'mesh' && context.geometry !== 'skinned') ||
    STANDARD_POSITION_ENTRIES[sourceRecord.moduleId]?.includes(directEntry) !== true
  )
    return undefined;
  // A Surface with its own vertex hook moves vertices out of the mesh bounds;
  // the entries of its program still share that one position.
  return composed.source.includes('#define SURFACE_VERTEX_AVAILABLE')
    ? 'standard-surface'
    : 'standard-input';
}

function reflectPassVertexInputs(
  cook: MaterialPassCook,
  abiKind: MaterialAbiKind,
  directEntry: string,
  compiled: CompileResult,
  sceneCompiled: CompileResult | undefined,
  address: MaterialProgramAddress,
): Result<MaterialVertexInputs, MaterialCookError> {
  // Generic direct programs retain reflected stream names. Every other
  // family uses the same paired-entry geometry and storage admission.
  let vertexInputs =
    abiKind === 'standard' ? materialVertexInputs(compiled.wgsl, directEntry) : undefined;
  const scene = address === 'scene-index' ? compiled : sceneCompiled;
  if (scene !== undefined) {
    const storageFailure = validateSceneIndexStorage(
      abiKind === 'medium' ? undefined : cook.unit.derived,
      { boundGlobals: scene.reflection.boundGlobals, bindings: scene.bindings },
      cook.unit.sceneRowStride,
      SCENE_VISIBLE_ITEMS_BINDING,
    );
    if (storageFailure !== undefined) return err(sceneIndexAbiError(storageFailure));
  }
  vertexInputs ??= materialVertexInputs(compiled.wgsl, directEntry, abiKind !== 'direct');
  if (
    sceneCompiled !== undefined &&
    !sameVertexInputs(vertexInputs, materialVertexInputs(sceneCompiled.wgsl, 'vs_scene_index'))
  ) {
    if (abiKind === 'standard')
      return cookCompileError(
        'matching direct and scene-index vertex inputs',
        'Standard direct and scene-index vertex inputs differ',
        'keep the selected Surface geometry contract identical across address modes',
      );
    throw new Error('direct and scene-index vertex inputs differ');
  }
  return ok(vertexInputs);
}

function validateSkinVertexResources(
  vertexInputs: MaterialVertexInputs,
  compiled: CompileResult,
  context: MaterialVariantContext,
): Result<void, ShaderError> {
  const skinIndex = vertexInputs.some((input) => input.semantic === 'skinIndex');
  const skinWeight = vertexInputs.some((input) => input.semantic === 'skinWeight');
  if (skinIndex !== skinWeight)
    return cookCompileError(
      'paired skinIndex and skinWeight vertex semantics',
      'incomplete reflected Skin vertex inputs',
      'declare both Skin inputs on the actual vertex entry or neither',
    );
  if (!skinIndex) return ok(undefined);
  const current = compiled.reflection.boundGlobals.find(
    (global) => global.group === 2 && global.binding === 1,
  );
  const auxiliary = compiled.reflection.boundGlobals.find(
    (global) => global.group === 2 && global.binding === 2,
  );
  const uniform = context.capability === 'uniform-fallback';
  const valid =
    auxiliary?.addressSpace === 'uniform' &&
    (uniform
      ? current?.addressSpace === 'uniform' && current.span === 16336 && auxiliary.span === 16336
      : current?.addressSpace === 'storage' &&
        current.elementStride === 16 &&
        auxiliary.span === 16);
  if (valid) return ok(undefined);
  return cookCompileError(
    'the reflected Skin task output/address or bounded current/previous uniform pair',
    `invalid reflected Skin task resources (${context.capability}): current=${current?.addressSpace}/${current?.span}/${current?.elementStride}, auxiliary=${auxiliary?.addressSpace}/${auxiliary?.span}/${auxiliary?.elementStride}`,
    'use the shared Skin task ABI before publishing a skinned vertex program',
  );
}

function passSourceClosureDigest(
  cook: MaterialPassCook,
  composed: ComposedPassSource,
  entry: PassEntrySource,
): string {
  const directImports = entry.compileImports === composed.imports;
  if (directImports && entry.effectiveClosureImports === composed.imports)
    return composed.sourceClosureDigest;
  return digestMaterialSourceClosure({
    [cook.sourceRecord.moduleId]: cook.sourceRecord.source,
    ...(directImports ? entry.effectiveClosureImports : entry.compileImports),
  });
}

export interface LightFunctionCookRequest {
  readonly material: string;
  readonly table: MaterialTable;
  readonly sources: MaterialSourceCatalog;
  readonly templateModule?: string;
}

export interface LightFunctionBakeVariant {
  readonly format: LightFunctionAtlasFormat;
  readonly vertexEntry: typeof LIGHT_FUNCTION_VERTEX_ENTRY;
  readonly fragmentEntry: typeof LIGHT_FUNCTION_FRAGMENT_ENTRY;
  readonly compile: CompileResult;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
}

export interface LightFunctionScreenVariant {
  readonly vertexEntry: typeof LIGHT_FUNCTION_VERTEX_ENTRY;
  readonly fragmentEntry: typeof LIGHT_FUNCTION_FRAGMENT_ENTRY;
  readonly compile: CompileResult;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
}

export interface CookedLightFunctionMaterial {
  readonly resolved: ResolvedMaterial;
  readonly lightFunctionModule: string;
  readonly parameters: readonly MaterialParameter[];
  readonly paramSchema: readonly ParamSchemaEntry[];
  readonly generatedModule: string;
  readonly layoutIdentity: string;
  readonly sourceClosure: readonly string[];
  readonly sourceClosureDigest: string;
  readonly isDynamic: boolean;
  readonly readsFrameTime: boolean;
  readonly usesExternalTexture: boolean;
  readonly variants: Readonly<Record<LightFunctionAtlasFormat, LightFunctionBakeVariant>>;
  readonly screenVariant?: LightFunctionScreenVariant | undefined;
}

function lightFunctionBakeFormatDefines(
  format: LightFunctionAtlasFormat,
): Readonly<Record<string, boolean>> {
  switch (format) {
    case 'r8unorm':
      return LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.r8unorm;
    case 'rgba8unorm':
      return LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.rgba8unorm;
    case 'rgba16float':
      return LIGHT_FUNCTION_BAKE_FORMAT_DEFINES.rgba16float;
  }
}

function* compileLightFunctionScreenVariant(
  request: LightFunctionCookRequest,
  lightFunctionModule: string,
  schema: Parameters<typeof compareMaterialBindings>[0],
  derived: ReturnType<typeof derive>,
  generatedModule: string,
  authorSource: string,
  authorPath: string | undefined,
): MaterialCompilation<LightFunctionScreenVariant | undefined> {
  if (!request.sources.get(LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE).ok) {
    return ok(undefined);
  }
  const screenComposed = composeLightFunctionSource({
    material: request.material,
    templateModule: LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
    lightFunctionModule,
    sources: request.sources,
    generatedParameters: generatedModule,
  });
  if (!screenComposed.ok) return screenComposed;
  const screenCompiled = yield [
    screenComposed.value.source,
    {
      id: `${screenComposed.value.templateModule}::${screenComposed.value.lightFunctionModule}`,
      imports: { ...screenComposed.value.imports },
      valueMemberReads: 'shader-value-member-reads/1',
      renderEntries: {
        vertex: LIGHT_FUNCTION_VERTEX_ENTRY,
        fragment: LIGHT_FUNCTION_FRAGMENT_ENTRY,
        colorFormats: ['rgba16float'],
      },
    },
  ];
  if (!screenCompiled.ok) {
    return err(
      mapCookErrorToAuthoredSource(screenCompiled.error, authorSource, screenComposed.value.source),
    );
  }
  const screenBindingCheck = compareMaterialBindings(
    schema,
    screenCompiled.value.bindings,
    screenComposed.value.lightFunctionModule,
  );
  if (!screenBindingCheck.ok) return screenBindingCheck;
  const screenInterfaceCheck = compareDerivedMaterialInterface(
    derived,
    screenCompiled.value.reflection,
  );
  if (!screenInterfaceCheck.ok) {
    return err({
      ...screenInterfaceCheck.error,
      detail: {
        ...screenInterfaceCheck.error.detail,
        material: request.material,
        pass: 'LightFunctionScreen',
        module: screenComposed.value.lightFunctionModule,
        ...(authorPath === undefined ? {} : { source: authorPath }),
      },
    });
  }
  return ok({
    vertexEntry: LIGHT_FUNCTION_VERTEX_ENTRY,
    fragmentEntry: LIGHT_FUNCTION_FRAGMENT_ENTRY,
    compile: screenCompiled.value,
    sourceClosure: screenComposed.value.sourceClosure,
    sourceClosureDigest: screenComposed.value.sourceClosureDigest,
  });
}

function* lightFunctionCompilation(
  request: LightFunctionCookRequest,
): MaterialCompilation<CookedLightFunctionMaterial> {
  const resolved = resolveMaterialAsset(request.material, request.table);
  if (!resolved.ok) return err(resolved.error);
  const asset = selectMaterialStaticContract(resolved.value.asset);
  if (asset.domain !== 'light-function') {
    return err(
      createMaterialError('material-light-function-contract-invalid', {
        code: 'material-light-function-contract-invalid',
        material: request.material,
        reason: 'unsupported-domain',
        action: 'repair-light-function-contract',
      }),
    );
  }
  if (asset.lightFunction === undefined) {
    return err(
      createMaterialError('material-light-function-contract-invalid', {
        code: 'material-light-function-contract-invalid',
        material: request.material,
        reason: 'invalid-declaration',
        action: 'repair-light-function-contract',
      }),
    );
  }
  const parameters = asset.parameters ?? [];
  const projected = projectMaterialParameterSchema(
    parameters,
    request.material,
    'cook',
    asset.staticSwitches,
  );
  if (!projected.ok) return projected;
  const schema = projected.value;
  const derived = derive(schema);
  const generatedModule = generateParameterModule(schema);
  const composed = composeLightFunctionSource({
    material: request.material,
    ...(request.templateModule === undefined ? {} : { templateModule: request.templateModule }),
    lightFunctionModule: asset.lightFunction.module,
    sources: request.sources,
    generatedParameters: generatedModule,
  });
  if (!composed.ok) return composed;

  const authorRecord = request.sources.get(asset.lightFunction.module);
  const authorSource = authorRecord.ok ? authorRecord.value.source : composed.value.source;
  const variantEntries = new Map<LightFunctionAtlasFormat, LightFunctionBakeVariant>();
  let readsFrameTime = false;
  let usesExternalTexture = false;

  for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
    const compiled = yield [
      composed.value.source,
      {
        id: `${composed.value.templateModule}::${composed.value.lightFunctionModule}::${format}`,
        imports: { ...composed.value.imports },
        defines: { ...lightFunctionBakeFormatDefines(format) },
        valueMemberReads: 'shader-value-member-reads/1',
        renderEntries: {
          vertex: LIGHT_FUNCTION_VERTEX_ENTRY,
          fragment: LIGHT_FUNCTION_FRAGMENT_ENTRY,
          colorFormats: [format],
        },
      },
    ];
    if (!compiled.ok) {
      return err(mapCookErrorToAuthoredSource(compiled.error, authorSource, composed.value.source));
    }
    const bindingCheck = compareMaterialBindings(
      schema,
      compiled.value.bindings,
      composed.value.lightFunctionModule,
    );
    if (!bindingCheck.ok) return bindingCheck;
    const interfaceCheck = compareDerivedMaterialInterface(derived, compiled.value.reflection);
    if (!interfaceCheck.ok) {
      return err({
        ...interfaceCheck.error,
        detail: {
          ...interfaceCheck.error.detail,
          material: request.material,
          pass: `LightFunctionBake:${format}`,
          module: composed.value.lightFunctionModule,
          ...(authorRecord.ok ? { source: authorRecord.value.path } : {}),
        },
      });
    }
    const dynamic = reflectLightFunctionDynamic(compiled.value.reflection, {
      fragmentEntry: LIGHT_FUNCTION_FRAGMENT_ENTRY,
      sourceReadsFrameTime: composed.value.readsFrameTime,
    });
    readsFrameTime ||= dynamic.readsFrameTime;
    usesExternalTexture ||= dynamic.usesExternalTexture;
    variantEntries.set(format, {
      format,
      vertexEntry: LIGHT_FUNCTION_VERTEX_ENTRY,
      fragmentEntry: LIGHT_FUNCTION_FRAGMENT_ENTRY,
      compile: compiled.value,
      sourceClosure: composed.value.sourceClosure,
      sourceClosureDigest: composed.value.sourceClosureDigest,
    });
  }
  const variants = Object.fromEntries(variantEntries) as Record<
    LightFunctionAtlasFormat,
    LightFunctionBakeVariant
  >;

  const screenVariantRes = yield* compileLightFunctionScreenVariant(
    request,
    asset.lightFunction.module,
    schema,
    derived,
    generatedModule,
    authorSource,
    authorRecord.ok ? authorRecord.value.path : undefined,
  );
  if (!screenVariantRes.ok) return screenVariantRes;
  const screenVariant = screenVariantRes.value;

  return ok({
    resolved: { ...resolved.value, asset },
    lightFunctionModule: composed.value.lightFunctionModule,
    parameters,
    paramSchema: schema,
    generatedModule,
    layoutIdentity: derived.layoutIdentity,
    sourceClosure: composed.value.sourceClosure,
    sourceClosureDigest: composed.value.sourceClosureDigest,
    isDynamic: readsFrameTime || usesExternalTexture,
    readsFrameTime,
    usesExternalTexture,
    variants,
    ...(screenVariant === undefined ? {} : { screenVariant }),
  });
}

/** Cook a Light Function material into all 3 Atlas bake variants (rgba8unorm, r8unorm, rgba16float). */
export async function cookLightFunctionMaterial(
  request: LightFunctionCookRequest,
  compile: typeof compileShader = compileShader,
): Promise<Result<CookedLightFunctionMaterial, MaterialCookError>> {
  const work = lightFunctionCompilation(request);
  let next = work.next();
  while (!next.done) next = work.next(await compile(...next.value));
  return next.value;
}

/** Synchronously compile a Light Function material using a prepared portable compiler. */
export function compileLightFunctionMaterial(
  request: LightFunctionCookRequest,
  compiler: PreparedShaderCompiler,
): Result<CookedLightFunctionMaterial, MaterialCookError> {
  const work = lightFunctionCompilation(request);
  let next = work.next();
  while (!next.done) next = work.next(compiler.compile(...next.value));
  return next.value;
}
