import { isNonEmptyString, isRecord } from '../_guards.js';
import type { AssetHandle } from '../asset-handle.js';
import type { AssetGuid } from '../index.js';
import type { ParamSchemaEntry } from '../material-contracts.js';
import {
  isMaterialPostProcessContract,
  isMaterialProgramBindingContract,
  isPostProcessBinding,
} from '../material-program-abi.js';
import { err, ok, type Result } from '../result.js';
import type { MaterialColorSpace } from './color-space.js';
import { isMaterialDeformationDeclaration } from './deformation.js';
import {
  createMaterialError,
  MATERIAL_ERROR_EXPECTED,
  MATERIAL_ERROR_HINTS,
  type MaterialChildContractInvalidDetail,
  type MaterialError,
  type MaterialLightFunctionContractInvalidDetail,
} from './errors.js';
import {
  isMaterialLightFunctionDeclaration,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  lightFunctionBakePassName,
  type MaterialLightFunctionDeclaration,
} from './light-function-model.js';
import {
  MATERIAL_STATIC_SWITCH_NAMES,
  type MaterialStaticSwitches,
  standardMaterialParameterEnabled,
} from './static-switches.js';
import {
  deriveMaterialDynamicInputLayout,
  isMaterialSurfaceModel,
  type MaterialDynamicInputSchema,
  type MaterialSurfaceDeclaration,
} from './surface-model.js';

export type MaterialParameterType =
  | 'bool'
  | 'f32'
  | 'i32'
  | 'u32'
  | 'vec2'
  | 'vec3'
  | 'vec4'
  | 'color'
  | MaterialTextureParameterType;

/**
 * Texture parameter view dimensions. `texture` is a 2D view; the others name
 * their WGSL view (`texture_2d_array`, `texture_3d`, `texture_cube`).
 * `texture_external` declares a `texture_external` WGSL slot sampled with
 * `textureSampleBaseClampToEdge`; it binds an imported video frame (zero-copy)
 * or a 2D texture view.
 */
const TEXTURE_BINDING_TYPES = {
  texture: 'texture2d',
  texture_2d_array: 'texture2d_array',
  texture_3d: 'texture3d',
  texture_cube: 'texture_cube',
  texture_external: 'texture_external',
} as const;

export type MaterialTextureParameterType = keyof typeof TEXTURE_BINDING_TYPES;

/** Narrow a parameter type to the texture family. */
export function isMaterialTextureParameterType(
  type: unknown,
): type is MaterialTextureParameterType {
  return typeof type === 'string' && Object.hasOwn(TEXTURE_BINDING_TYPES, type);
}

/** The derived binding type of one texture parameter. */
export function materialTextureBindingType(
  type: MaterialTextureParameterType,
): (typeof TEXTURE_BINDING_TYPES)[MaterialTextureParameterType] {
  return TEXTURE_BINDING_TYPES[type];
}

export interface MaterialParameter {
  readonly name: string;
  readonly type: MaterialParameterType;
  /**
   * Asset-side transfer function for an authored color value. `color`
   * parameters default to `srgb`; numeric vectors default to linear unless
   * explicitly tagged. An asset-level `colorSpace` overrides this schema
   * default. Runtime material values are always linear.
   */
  readonly colorSpace?: MaterialColorSpace;
  /** Texture binding contract; load-only float data can omit filtering support. */
  readonly sampleType?: 'float' | 'unfilterable-float';
  readonly default?: MaterialValue;
  readonly optional?: boolean;
}

/**
 * Lower authored MaterialParameter declarations to the generic ParamSchema ABI.
 * `bool` has no uniform ABI and fails at the first offending declaration.
 */
export function projectMaterialParameterSchema(
  parameters: readonly MaterialParameter[],
  material: string,
  stage: 'cook' | 'runtime',
  staticSwitches?: MaterialStaticSwitches,
): Result<readonly ParamSchemaEntry[], MaterialError> {
  const schema: ParamSchemaEntry[] = [];
  for (const parameter of parameters) {
    if (!standardMaterialParameterEnabled(parameter, staticSwitches)) continue;
    if (parameter.type === 'bool') {
      return err(
        createMaterialError('material-parameter-type-unsupported', {
          code: 'material-parameter-type-unsupported',
          stage,
          material,
          parameter: parameter.name,
          type: parameter.type,
          action: 'use-supported-type',
        }),
      );
    }
    if (isMaterialTextureParameterType(parameter.type)) {
      schema.push({
        name: parameter.name,
        type: materialTextureBindingType(parameter.type),
        ...(parameter.sampleType === undefined ? {} : { sampleType: parameter.sampleType }),
      });
      continue;
    }
    const value = parameter.default;
    schema.push({
      name: parameter.name,
      type: parameter.type,
      ...(parameter.colorSpace === undefined ? {} : { colorSpace: parameter.colorSpace }),
      ...(typeof value === 'number' ||
      (Array.isArray(value) && value.every((item) => typeof item === 'number'))
        ? { default: value }
        : {}),
    });
  }
  return ok(schema);
}

export interface MaterialTextureCoordinates {
  readonly set?: number;
  /** Producer-owned logical-to-physical texture extent correction. */
  readonly physicalUvScale?: readonly [number, number];
  /** KHR_texture_transform: `uv' = rotate(uv * scale) + offset + scroll * time`. */
  readonly transform?: {
    readonly offset?: readonly [number, number];
    readonly scale?: readonly [number, number];
    readonly rotation?: number;
    /**
     * Constant offset velocity in transformed UV units per second (constant UV
     * panning). The GPU adds `fract(scroll * t)`
     * for the View's render elapsed seconds `t`, so a scrolling material costs
     * no per-frame CPU work. Use a repeating sampler.
     */
    readonly scroll?: readonly [number, number];
  };
}

export interface ResolvedMaterialTextureCoordinates {
  readonly set: number;
  readonly transform: {
    readonly offset: readonly [number, number];
    readonly scale: readonly [number, number];
    readonly rotation: number;
    /** Absent for producers that never scroll (Three.js texture matrices). */
    readonly scroll?: readonly [number, number];
  };
}

export function resolveMaterialTextureCoordinates(
  coordinates?: MaterialTextureCoordinates,
): ResolvedMaterialTextureCoordinates {
  return {
    set: coordinates?.set ?? 0,
    transform: {
      offset: coordinates?.transform?.offset ?? [0, 0],
      scale: coordinates?.transform?.scale ?? [1, 1],
      rotation: coordinates?.transform?.rotation ?? 0,
      scroll: coordinates?.transform?.scroll ?? [0, 0],
    },
  };
}

export type MaterialTextureReference =
  | AssetGuid
  | AssetHandle<'texture' | 'gpu-texture' | 'video'>
  | string;

/** Copyable reference to one native texture producer; its owner retains native lifetime. */
export interface RenderTextureSourceToken {
  readonly kind: 'render-texture-source';
  readonly owner: string;
  readonly id: number;
  readonly source: 'target' | 'canvas' | 'external' | 'feature';
  /** Named generation-owned texture when source is feature. */
  readonly name?: string;
}

export type MaterialTextureValue = {
  readonly sampler?: AssetGuid | AssetHandle<'sampler'> | string;
  readonly coordinates?: MaterialTextureCoordinates;
  readonly occlusionStrength?: number;
} & (
  | { readonly texture: MaterialTextureReference; readonly source?: never }
  | { readonly source: RenderTextureSourceToken; readonly texture?: never }
);

export type MaterialValue = boolean | number | readonly number[] | string | MaterialTextureValue;

export interface MaterialProgram {
  /** The program writes the complete versioned Standard GBuffer. */
  readonly gbuffer?: import('../material-program-abi.js').MaterialGBufferLayout;
  /** The program evaluates height fog at vertices and applies it before color blending. */
  readonly forwardFog?: 'height-vertex/1';
  /** Defaults to the ordinary Render material interface. Cook checks reflected resources. */
  readonly bindings?: import('../material-program-abi.js').MaterialProgramBindingContract;
  readonly sceneDepth?: import('../material-program-abi.js').MaterialSceneDepth;
  readonly postProcess?: import('../material-program-abi.js').MaterialPostProcessContract;
  readonly module: string;
  readonly vertexEntry?: string;
  readonly fragmentEntry?: string;
  readonly moduleSlots?: Readonly<Record<string, string>>;
}

/** Ordered fragment outputs: array index is WGSL @location(index). */
export interface MaterialColorOutput {
  readonly name: string;
  readonly format: GPUTextureFormat;
  /** Omitted means replacement, independently of the pass-wide blend. */
  readonly blend?: GPUBlendState;
  readonly writeMask?: GPUColorWriteFlags;
}

export interface MaterialPass {
  readonly name: string;
  readonly program: MaterialProgram;
  readonly outputs?: readonly MaterialColorOutput[];
  readonly renderState?: Readonly<Record<string, unknown>>;
}

export type MaterialPassList = readonly [MaterialPass, ...MaterialPass[]];

/**
 * Root-owned material contract. A root owns the pass and parameter schema;
 * descendants select it through `parent` and may only author runtime values.
 */
export type MaterialDomain = 'surface' | 'decal' | 'light-function' | 'volume' | 'post-process';
export type MaterialRootDomain = Exclude<MaterialDomain, 'volume'>;

export function isMaterialRootDomain(value: unknown): value is MaterialRootDomain {
  return (
    value === 'surface' ||
    value === 'decal' ||
    value === 'light-function' ||
    value === 'post-process'
  );
}

export interface MaterialRootAsset {
  readonly domain?: MaterialRootDomain;
  readonly subsurfaceProfile?: string;
  readonly kind: 'material';
  /**
   * Transfer function override for all authored color parameters. Omitted
   * parameters ultimately default to sRGB.
   * Explicit `linear` is reserved for physical/imported data such as glTF
   * factors. Numeric values are never rewritten when this metadata changes.
   */
  readonly colorSpace?: MaterialColorSpace;
  readonly parent?: never;
  readonly passes?: MaterialPassList;
  readonly parameters?: readonly MaterialParameter[];
  readonly staticSwitches?: MaterialStaticSwitches;
  readonly values?: Readonly<Record<string, MaterialValue | null>>;
  /** Typed values exposed by a VFX material to the particle instance stream. */
  readonly particleInputs?: readonly MaterialParticleInput[];
  /** Engine-owned Surface model and imported implementation. */
  readonly surface?: MaterialSurfaceDeclaration;
  /** Engine-owned Light Function Atlas shader declaration. Requires `domain: 'light-function'` and is mutually exclusive with `surface`. */
  readonly lightFunction?: MaterialLightFunctionDeclaration;
}

/**
 * Parent-bearing material instance contract. The ancestor root supplies domain,
 * color space, passes, shader declarations, and parameter schemas during
 * resolution; a child overrides values and/or static switches without breaking
 * shared shader authority.
 */
export interface MaterialChildAsset {
  readonly domain?: never;
  readonly subsurfaceProfile?: string;
  readonly kind: 'material';
  /** Source GUID of the parent MaterialAsset; resolved at cook/load boundaries. */
  readonly parent: AssetGuid | string;
  readonly colorSpace?: never;
  readonly passes?: never;
  readonly parameters?: never;
  readonly staticSwitches?: MaterialStaticSwitches;
  readonly values?: Readonly<Record<string, MaterialValue | null>>;
  readonly particleInputs?: readonly MaterialParticleInput[];
  readonly surface?: never;
  readonly lightFunction?: never;
}

/**
 * One authored material subject (master root or derived child instance).
 * Pack publishes the resolved contract; runtime and render consume read-only
 * projections. Values and module slots are runtime data with a closed compiler
 * context. Static switches select compiled features; compiler macros are
 * derived from that selection.
 */
export type MaterialAsset = MaterialRootAsset | MaterialChildAsset;

/** Maximum parent hops allowed in one material inheritance chain (root + 8 derived levels). */
export const MAX_MATERIAL_INHERITANCE_DEPTH = 8;

export const MATERIAL_CHILD_FORBIDDEN_FIELDS = [
  'domain',
  'colorSpace',
  'passes',
  'parameters',
  'surface',
  'lightFunction',
] as const;
export type MaterialChildForbiddenField = (typeof MATERIAL_CHILD_FORBIDDEN_FIELDS)[number];

/** Return the root-owned fields that make a parent-bearing child invalid. */
export function materialChildForbiddenFields(
  asset: MaterialAsset,
): readonly MaterialChildForbiddenField[] {
  if (asset.parent === undefined) return [];
  const raw = asset as unknown as Readonly<Record<string, unknown>>;
  return MATERIAL_CHILD_FORBIDDEN_FIELDS.filter(
    (field) => Object.hasOwn(raw, field) && raw[field] !== undefined,
  );
}

function materialParentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) {
    const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0'));
    return hex.length === 16
      ? `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
          .slice(6, 8)
          .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
      : hex.join('');
  }
  return String(value);
}

export interface MaterialAuthoringErrorDetail {
  readonly code: 'material-authoring-field-forbidden';
  readonly owner: 'material-runtime' | 'material-authoring';
  readonly field: string;
  readonly actual: unknown;
  readonly action: 'remove-field';
}

export class MaterialAssetContractError extends Error {
  readonly code = 'material-authoring-field-forbidden' as const;
  readonly expected =
    'material authoring contains only runtime values and source-owned module selection';
  readonly hint =
    'remove the compiler macro field and use a runtime value, module slot, or compiler context';
  readonly detail: MaterialAuthoringErrorDetail;

  constructor(detail: Omit<MaterialAuthoringErrorDetail, 'code'>) {
    super(`${detail.field}: material compiler macro fields are not supported`);
    this.name = 'MaterialAssetContractError';
    this.detail = { code: 'material-authoring-field-forbidden', ...detail };
  }
}

/** Structured loading-boundary failure for a child material carrying root-owned fields. */
export class MaterialChildContractError extends Error {
  readonly code = 'material-child-contract-invalid' as const;
  readonly expected = MATERIAL_ERROR_EXPECTED['material-child-contract-invalid'];
  readonly hint = MATERIAL_ERROR_HINTS['material-child-contract-invalid'];
  readonly detail: MaterialChildContractInvalidDetail;

  constructor(detail: Omit<MaterialChildContractInvalidDetail, 'code'>) {
    super(`${detail.material}: parent-bearing material contains forbidden fields`);
    this.name = 'MaterialChildContractError';
    this.detail = { code: 'material-child-contract-invalid', ...detail };
  }
}

/** Structured loading-boundary failure for an invalid Light Function root material. */
export class MaterialLightFunctionContractError extends Error {
  readonly code = 'material-light-function-contract-invalid' as const;
  readonly expected = MATERIAL_ERROR_EXPECTED['material-light-function-contract-invalid'];
  readonly hint = MATERIAL_ERROR_HINTS['material-light-function-contract-invalid'];
  readonly detail: MaterialLightFunctionContractInvalidDetail;

  constructor(detail: Omit<MaterialLightFunctionContractInvalidDetail, 'code'>) {
    super(`${detail.material}: invalid lightFunction contract (${detail.reason})`);
    this.name = 'MaterialLightFunctionContractError';
    this.detail = { code: 'material-light-function-contract-invalid', ...detail };
  }
}

function throwForbiddenField(
  owner: MaterialAuthoringErrorDetail['owner'],
  field: string,
  actual: unknown,
): never {
  throw new MaterialAssetContractError({ owner, field, actual, action: 'remove-field' });
}

const MATERIAL_ASSET_FIELDS = [
  'domain',
  'subsurfaceProfile',
  'kind',
  'colorSpace',
  'parent',
  'passes',
  'parameters',
  'staticSwitches',
  'values',
  'particleInputs',
  'surface',
  'lightFunction',
];

function assertKnownMaterialFields(value: Record<string, unknown>): void {
  for (const field of Object.keys(value)) {
    if (!MATERIAL_ASSET_FIELDS.includes(field))
      throwForbiddenField(
        field === 'features' || field === 'defines' ? 'material-authoring' : 'material-runtime',
        field,
        value[field],
      );
  }
}

function assertMaterialStaticSwitches(staticSwitches: unknown): void {
  if (staticSwitches === undefined) return;
  if (!isRecord(staticSwitches))
    throwForbiddenField('material-authoring', 'staticSwitches', staticSwitches);
  for (const [name, enabled] of Object.entries(staticSwitches)) {
    if (
      !(MATERIAL_STATIC_SWITCH_NAMES as readonly string[]).includes(name) ||
      typeof enabled !== 'boolean'
    )
      throwForbiddenField('material-authoring', `staticSwitches.${name}`, enabled);
  }
}

function assertMaterialModuleSlots(moduleSlots: unknown, context: string, index: number): void {
  if (moduleSlots === undefined) return;
  if (!isRecord(moduleSlots)) {
    throw new Error(`${context}: pass ${index} has malformed module slots`);
  }
  for (const [name, slot] of Object.entries(moduleSlots)) {
    if (typeof slot !== 'string')
      throw new Error(`${context}: module slot ${name} is not a string`);
  }
}

function assertMaterialProgram(
  program: Record<string, unknown>,
  context: string,
  index: number,
): void {
  if (program.gbuffer !== undefined && program.gbuffer !== 'standard-gbuffer/2')
    throw new Error(`${context}: pass ${index} has an unsupported Standard GBuffer contract`);
  if (program.forwardFog !== undefined && program.forwardFog !== 'height-vertex/1')
    throw new Error(`${context}: pass ${index} has an unsupported Forward fog contract`);
  if (!isNonEmptyString(program.module)) {
    throw new Error(`${context}: pass ${index} has no module identity`);
  }
  if (program.bindings !== undefined && !isMaterialProgramBindingContract(program.bindings))
    throw new Error(`${context}: pass ${index} has an invalid binding contract`);
  if (
    isPostProcessBinding(program.bindings) !== (program.postProcess !== undefined) ||
    (program.postProcess !== undefined && !isMaterialPostProcessContract(program.postProcess))
  )
    throw new Error(
      `${context}: pass ${index} requires a supported explicit post-process stage and color contract`,
    );
  if (
    program.sceneDepth !== undefined &&
    program.sceneDepth !== 'read-only' &&
    program.sceneDepth !== 'before-pass'
  )
    throw new Error(`${context}: pass ${index} has an invalid scene-depth version`);
  if (
    (program.vertexEntry !== undefined && typeof program.vertexEntry !== 'string') ||
    (program.fragmentEntry !== undefined && typeof program.fragmentEntry !== 'string')
  ) {
    throw new Error(`${context}: pass ${index} has malformed entry points`);
  }
  assertMaterialModuleSlots(program.moduleSlots, context, index);
}

function assertMaterialPasses(passes: unknown, context: string): void {
  if (passes === undefined) return;
  if (!Array.isArray(passes) || passes.length === 0) {
    throw new Error(`${context}: passes must be a non-empty array`);
  }
  for (const [index, pass] of passes.entries()) {
    if (!isRecord(pass) || typeof pass.name !== 'string' || !isRecord(pass.program)) {
      throw new Error(`${context}: pass ${index} is malformed`);
    }
    const outputs = validateMaterialOutputs(pass.outputs, context, pass.name);
    if (!outputs.ok) throw Object.assign(new Error(outputs.error.expected), outputs.error);
    assertMaterialProgram(pass.program, context, index);
    materialPassTags(pass);
  }
}

function assertMaterialParameter(parameter: unknown, context: string, index: number): void {
  if (
    !isRecord(parameter) ||
    typeof parameter.name !== 'string' ||
    typeof parameter.type !== 'string'
  ) {
    throw new Error(`${context}: parameter ${index} is malformed`);
  }
  if (
    parameter.colorSpace !== undefined &&
    parameter.colorSpace !== 'srgb' &&
    parameter.colorSpace !== 'linear'
  ) {
    throw new Error(`${context}: parameter ${index} has invalid colorSpace`);
  }
  if (
    parameter.sampleType !== undefined &&
    (!isMaterialTextureParameterType(parameter.type) ||
      (parameter.sampleType !== 'float' && parameter.sampleType !== 'unfilterable-float') ||
      (parameter.type === 'texture_external' && parameter.sampleType !== 'float'))
  ) {
    throw new Error(`${context}: parameter ${index} has invalid sampleType`);
  }
  if ('static' in parameter)
    throwForbiddenField('material-authoring', 'parameters.static', parameter.static);
}

function assertMaterialParameters(parameters: unknown, context: string): void {
  if (parameters === undefined) return;
  if (!Array.isArray(parameters)) throw new Error(`${context}: parameters must be an array`);
  for (const [index, parameter] of parameters.entries()) {
    assertMaterialParameter(parameter, context, index);
  }
}

function isMaterialParticleInputShape(input: unknown): input is Record<string, unknown> & {
  readonly name: string;
} {
  return (
    isRecord(input) &&
    typeof input.name === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(input.name) &&
    ['f32', 'vec2<f32>', 'vec3<f32>', 'vec4<f32>'].includes(String(input.type)) &&
    ['vertex', 'fragment', 'vertex-fragment'].includes(String(input.visibility)) &&
    Number.isInteger(input.lane) &&
    (input.lane as number) >= 0 &&
    (input.lane as number) < 4
  );
}

function assertMaterialParticleInputs(particleInputs: unknown, context: string): void {
  if (particleInputs === undefined) return;
  if (!Array.isArray(particleInputs) || particleInputs.length > 4) {
    throw new Error(`${context}: particleInputs must contain at most four entries`);
  }
  const names = new Set<string>();
  const lanes = new Set<number>();
  for (const [index, input] of particleInputs.entries()) {
    if (!isMaterialParticleInputShape(input)) {
      throw new Error(`${context}: particle input ${index} is malformed`);
    }
    if (names.has(input.name) || lanes.has(input.lane as number)) {
      throw new Error(`${context}: duplicate particle input ${input.name}`);
    }
    names.add(input.name);
    lanes.add(input.lane as number);
  }
}

const LIGHT_FUNCTION_BAKE_PASS_NAMES = /* @__PURE__ */ new Set<string>(
  /* @__PURE__ */ LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => lightFunctionBakePassName(format)),
);

function isCookedLightFunctionBakePass(pass: unknown): boolean {
  if (!isRecord(pass) || typeof pass.name !== 'string') return false;
  try {
    const mode = materialPassLightMode(pass as unknown as Pick<MaterialPass, 'renderState'>);
    if (LIGHT_FUNCTION_BAKE_PASS_NAMES.has(pass.name)) {
      return mode === 'LightFunctionBake';
    }
    if (pass.name === LIGHT_FUNCTION_SCREEN_PASS_NAME) {
      return mode === 'LightFunctionScreen';
    }
    return false;
  } catch {
    return false;
  }
}

function hasOnlyCookedLightFunctionBakePasses(passes: unknown): boolean {
  if (passes === undefined) return true;
  return Array.isArray(passes) && passes.length > 0 && passes.every(isCookedLightFunctionBakePass);
}

/** Validate bidirectional `domain: 'light-function'` and `lightFunction` contract rules. */
export function lightFunctionContractViolation(
  value: Record<string, unknown>,
): MaterialLightFunctionContractInvalidDetail['reason'] | undefined {
  const isLightFunctionDomain = value.domain === 'light-function';
  const hasLightFunction = value.lightFunction !== undefined;
  if (!isLightFunctionDomain && !hasLightFunction) return undefined;

  if (value.surface !== undefined) {
    return 'surface-conflict';
  }
  if (!isLightFunctionDomain) {
    return 'unsupported-domain';
  }
  if (!isMaterialLightFunctionDeclaration(value.lightFunction)) {
    return 'invalid-declaration';
  }
  if (
    value.staticSwitches !== undefined ||
    value.particleInputs !== undefined ||
    value.subsurfaceProfile !== undefined
  ) {
    return 'invalid-declaration';
  }
  if (!hasOnlyCookedLightFunctionBakePasses(value.passes)) {
    return 'invalid-declaration';
  }
  return undefined;
}

function assertMaterialLightFunction(value: Record<string, unknown>, context: string): void {
  const reason = lightFunctionContractViolation(value);
  if (reason === undefined) return;
  throw new MaterialLightFunctionContractError({
    material: context,
    reason,
    action: 'repair-light-function-contract',
  });
}

function assertMaterialSurface(surface: unknown, context: string): void {
  if (surface === undefined) return;
  if (!isRecord(surface)) throw new Error(`${context}: surface must be an object`);
  if (!isMaterialSurfaceModel(surface.model)) {
    throw new Error(`${context}: invalid Surface model`);
  }
  if (!isNonEmptyString(surface.module)) {
    throw new Error(`${context}: Surface module must be a non-empty string`);
  }
  if (surface.deformation !== undefined && !isMaterialDeformationDeclaration(surface.deformation)) {
    throw new Error(`${context}: invalid root deformation version, module or input layout`);
  }
  if (surface.dynamicInput === undefined) return;
  const dynamic = surface.dynamicInput;
  if (!isRecord(dynamic)) {
    throw new Error(`${context}: dynamicInput must be an object`);
  }
  const layout = deriveMaterialDynamicInputLayout(dynamic as unknown as MaterialDynamicInputSchema);
  if (!layout.ok) {
    throw new Error(`${context}: dynamicInput ${layout.error.code}: ${layout.error.expected}`);
  }
}

const decalParameterTypes: Readonly<Record<string, MaterialParameterType>> =
  /* @__PURE__ */ Object.freeze({
    baseColor: 'color',
    baseColorTexture: 'texture',
    normalTexture: 'texture',
    normalScale: 'vec2',
    roughness: 'f32',
    roughnessTexture: 'texture',
    roughnessChannel: 'f32',
    alphaCutoff: 'f32',
  });
const decalOutputs = new Set([
  'baseColor',
  'baseColorTexture',
  'normalTexture',
  'roughness',
  'roughnessTexture',
]);

function assertDecalValue(name: string, value: unknown, context: string): void {
  if (value === undefined || value === null) return;
  const invalid = () => {
    throw new Error(`${context}: invalid decal value for ${name}`);
  };
  switch (name) {
    case 'baseColor':
    case 'normalScale':
      if (
        !Array.isArray(value) ||
        value.length !== (name === 'baseColor' ? 4 : 2) ||
        !value.every(Number.isFinite)
      )
        invalid();
      break;
    case 'roughnessChannel':
      if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 3) invalid();
      break;
    case 'roughness':
    case 'alphaCutoff':
      if (!Number.isFinite(value) || Number(value) < 0 || Number(value) > 1) invalid();
      break;
  }
}

function assertDecalDomain(value: Record<string, unknown>, context: string): void {
  const parameters = (value.parameters ?? []) as MaterialParameter[];
  if (value.passes !== undefined || !parameters.some((p) => decalOutputs.has(p.name)))
    throw new Error(`${context}: decal requires a projected output and no mesh passes`);
  for (const field of ['staticSwitches', 'particleInputs', 'subsurfaceProfile'] as const)
    if (value[field] !== undefined) throw new Error(`${context}: unsupported decal field ${field}`);
  const declared = new Set<string>();
  for (const p of parameters) {
    if (
      !Object.hasOwn(decalParameterTypes, p.name) ||
      decalParameterTypes[p.name] !== p.type ||
      declared.has(p.name)
    )
      throw new Error(`${context}: invalid decal parameter ${p.name}`);
    declared.add(p.name);
    assertDecalValue(p.name, p.default, context);
  }
  for (const [field, raw] of Object.entries(value.values ?? {})) {
    if (!declared.has(field)) throw new Error(`${context}: undeclared decal field ${field}`);
    assertDecalValue(field, raw, context);
  }
}

function assertMaterialDomain(value: Record<string, unknown>, context: string): void {
  if (value.domain === undefined) return;
  if (!isMaterialRootDomain(value.domain)) throw new Error(`${context}: invalid material domain`);
  if (value.surface !== undefined && value.domain !== 'surface')
    throw new Error(`${context}: only surface materials may select a Surface shader`);
  if (value.domain === 'decal') assertDecalDomain(value, context);
  if (value.domain === 'post-process') {
    const passes = value.passes as MaterialPass[] | undefined;
    const program = passes?.[0]?.program;
    if (passes?.length !== 1 || !isPostProcessBinding(program?.bindings) || !program?.postProcess)
      throw new Error(
        `${context}: post-process material requires one current-output fullscreen pass`,
      );
  }
}

/** Validate JSON-authored material descriptors at their loading boundary. */
export function assertMaterialAsset(
  value: unknown,
  context = 'material',
): asserts value is MaterialAsset {
  if (!isRecord(value) || value.kind !== 'material') {
    throw new Error(`${context}: expected a material asset`);
  }
  assertKnownMaterialFields(value);
  assertMaterialStaticSwitches(value.staticSwitches);
  if (Object.hasOwn(value, 'parent') && value.parent !== undefined) {
    const validParent =
      (typeof value.parent === 'string' && value.parent.trim().length > 0) ||
      (value.parent instanceof Uint8Array && value.parent.byteLength === 16);
    if (!validParent) {
      throw new Error(`${context}: invalid material parent GUID`);
    }
    const forbidden = materialChildForbiddenFields(value as unknown as MaterialAsset);
    if (forbidden.length > 0) {
      throw new MaterialChildContractError({
        material: context,
        parent: materialParentText(value.parent),
        forbidden,
        action: 'remove-forbidden-fields',
      });
    }
    if (value.values !== undefined && !isRecord(value.values)) {
      throw new Error(`${context}: material values must be an object`);
    }
    if (value.subsurfaceProfile !== undefined && typeof value.subsurfaceProfile !== 'string') {
      throw new Error(`${context}: invalid subsurfaceProfile`);
    }
    assertMaterialParticleInputs(value.particleInputs, context);
    return;
  }
  if (
    value.colorSpace !== undefined &&
    value.colorSpace !== 'srgb' &&
    value.colorSpace !== 'linear'
  ) {
    throw new Error(`${context}: invalid colorSpace`);
  }
  assertMaterialParameters(value.parameters, context);
  assertMaterialLightFunction(value, context);
  assertMaterialPasses(value.passes, context);
  assertMaterialDomain(value, context);
  assertMaterialParticleInputs(value.particleInputs, context);
  assertMaterialSurface(value.surface, context);
}

/** Validate the asset declaration before shader publication or GPU allocation. */
export function validateMaterialOutputs(
  outputs: unknown,
  material: string,
  pass: string,
): Result<void, MaterialError> {
  const fail = (location: number, reason: string) =>
    err(
      createMaterialError('material-output-contract-invalid', {
        code: 'material-output-contract-invalid',
        material,
        pass,
        location,
        reason,
      }),
    );
  if (outputs === undefined) return ok(undefined);
  if (!Array.isArray(outputs) || outputs.length === 0) return fail(-1, 'outputs must be non-empty');
  const names = new Set<string>();
  for (const [location, output] of outputs.entries()) {
    if (
      !isRecord(output) ||
      typeof output.name !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(output.name)
    )
      return fail(location, 'output name must be an identifier');
    if (names.has(output.name)) return fail(location, 'output names must be unique');
    names.add(output.name);
    if (
      typeof output.format !== 'string' ||
      !/^(?:(?:r|rg|rgba)(?:8(?:unorm|snorm|uint|sint)|16(?:uint|sint|float)|32(?:uint|sint|float))|rgba8unorm-srgb|bgra8unorm(?:-srgb)?|rgb10a2(?:uint|unorm)|rg11b10ufloat)$/.test(
        output.format,
      )
    )
      return fail(location, 'output format must be a color attachment format');
    if (output.blend !== undefined && /(?:uint|sint)$/.test(output.format))
      return fail(location, 'integer outputs cannot blend');
    if (
      output.writeMask !== undefined &&
      (!Number.isInteger(output.writeMask) ||
        Number(output.writeMask) < 0 ||
        Number(output.writeMask) > 15)
    )
      return fail(location, 'writeMask must contain only RGBA bits');
  }
  return ok(undefined);
}

export type MaterialParticleInputType = 'f32' | 'vec2<f32>' | 'vec3<f32>' | 'vec4<f32>';
export type MaterialParticleInputVisibility = 'vertex' | 'fragment' | 'vertex-fragment';

export interface MaterialParticleInput {
  readonly name: string;
  readonly type: MaterialParticleInputType;
  readonly visibility: MaterialParticleInputVisibility;
  /** One vec4-equivalent lane in the renderer/material bridge. */
  readonly lane: number;
}

const EMPTY_TAGS: Readonly<Record<string, string>> = /* @__PURE__ */ Object.freeze({});

/** Pass tags are the explicit domain authority. Names never imply a domain. */
export function materialPassTags(
  pass: Pick<MaterialPass, 'renderState'>,
): Readonly<Record<string, string>> {
  const tags = pass.renderState?.tags;
  if (tags === undefined) return EMPTY_TAGS;
  if (!isRecord(tags) || !Object.values(tags).every((value) => typeof value === 'string')) {
    throw new TypeError('Material pass renderState.tags must contain only string values');
  }
  return tags as Readonly<Record<string, string>>;
}

export function materialPassLightMode(pass: Pick<MaterialPass, 'renderState'>): string | undefined {
  return materialPassTags(pass).LightMode;
}
