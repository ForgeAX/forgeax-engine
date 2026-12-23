import { isNonEmptyString, isNonNegInt, isRecord, isUniqueValues } from './_guards.js';
import { MATERIAL_RESOURCE_KINDS, type MaterialResourceKind } from './derive-paramschema.js';
import type { MaterialColorOutput } from './material/asset.js';
import {
  isMaterialDeformationProgramAbi,
  type MaterialDeformationProgramAbi,
} from './material/deformation.js';
import {
  deriveMaterialDynamicInputLayout,
  isMaterialSurfaceAbiVersion,
  isMaterialSurfaceModel,
  type MaterialDynamicInputLayout,
  type MaterialSurfaceModel,
} from './material/surface-model.js';
import {
  type BindGroupLayoutDescriptor,
  isShaderEntryPointReads,
  type ShaderEntryPointReads,
} from './runtime-contracts.js';

export const MATERIAL_SCENE_ADDRESS_UNIT_BYTES = 16 as const;

export type MaterialProgramAddress = 'direct' | 'scene-index';

const BINDING_CONTRACTS = [
  'group-0',
  'group-0-resource',
  'view-only',
  'view-and-scene-depth',
  'render-material-with-scene-depth',
  'render-material-and-scene-depth',
  'render-standard-material-and-scene-depth',
  'render-lit-material-and-scene-depth',
  'post-process',
  'post-process-color',
  'render-material',
] as const;
export type MaterialProgramBindingContract = (typeof BINDING_CONTRACTS)[number];

export type MaterialSceneDepth = 'read-only' | 'before-pass';

/** Group 1 retains the ordinary material schema; group 0 belongs to this pass. */
export const MATERIAL_POST_PROCESS_SCENE_INPUTS = /* @__PURE__ */ Object.freeze({
  view: 0,
  color: 1,
  depth: 2,
  passInputs: 3,
});
export const MATERIAL_POST_PROCESS_SCENE_LAYOUT: BindGroupLayoutDescriptor = /* @__PURE__ */ (() =>
  Object.freeze({
    entries: Object.freeze([
      {
        binding: MATERIAL_POST_PROCESS_SCENE_INPUTS.view,
        visibility: 3,
        buffer: { type: 'uniform' as const },
      },
      {
        binding: MATERIAL_POST_PROCESS_SCENE_INPUTS.color,
        visibility: 2,
        texture: { sampleType: 'float' as const, viewDimension: '2d' as const },
      },
      {
        binding: MATERIAL_POST_PROCESS_SCENE_INPUTS.depth,
        visibility: 2,
        texture: { sampleType: 'depth' as const, viewDimension: '2d' as const },
      },
      {
        binding: MATERIAL_POST_PROCESS_SCENE_INPUTS.passInputs,
        visibility: 2,
        buffer: { type: 'uniform' as const, minBindingSize: 16 },
      },
    ]),
  }))();

export const MATERIAL_POST_PROCESS_COLOR_LAYOUT: BindGroupLayoutDescriptor = /* @__PURE__ */ (() =>
  Object.freeze({
    entries: Object.freeze(
      MATERIAL_POST_PROCESS_SCENE_LAYOUT.entries.filter(
        (entry) => entry.binding !== MATERIAL_POST_PROCESS_SCENE_INPUTS.depth,
      ),
    ),
  }))();

export function isPostProcessBinding(
  value: unknown,
): value is 'post-process' | 'post-process-color' {
  return value === 'post-process' || value === 'post-process-color';
}

export interface MaterialPostProcessContract {
  readonly placement: 'after-transparent' | 'after-tonemap';
  readonly input: 'current-output';
  readonly output: 'current-output';
}

export function isMaterialPostProcessContract(
  value: unknown,
): value is MaterialPostProcessContract {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const contract = value as Record<string, unknown>;
  return (
    Object.keys(contract).length === 3 &&
    (contract.placement === 'after-transparent' || contract.placement === 'after-tonemap') &&
    contract.input === 'current-output' &&
    contract.output === 'current-output'
  );
}

export function isMaterialProgramBindingContract(
  value: unknown,
): value is MaterialProgramBindingContract {
  return typeof value === 'string' && (BINDING_CONTRACTS as readonly string[]).includes(value);
}

export interface MaterialProgramResourceSlot {
  readonly name: string;
  readonly parameter: string;
  readonly kind: MaterialResourceKind;
  readonly group: number;
  readonly binding: number;
}

export interface MaterialProgramVertexInput {
  readonly semantic: string;
  readonly location: number;
  readonly format: string;
}

export type MaterialSurfacePassKind =
  | 'nearest-layer'
  | 'color'
  | 'depth'
  | 'visibility'
  | 'coverage'
  | 'depth-velocity'
  | 'forward-color'
  | 'forward-color-temporal'
  | 'forward-color-velocity'
  | 'deferred-compact'
  | 'deferred-compact-velocity'
  | 'deferred-compact-temporal'
  | 'deferred-full'
  | 'deferred-full-velocity'
  | 'deferred-full-temporal'
  | 'shadow'
  | 'velocity';

const WATER_DIRECT_SCENE_BLEND: GPUBlendState = /* @__PURE__ */ Object.freeze({
  color: /* @__PURE__ */ Object.freeze({
    operation: 'add' as const,
    srcFactor: 'src-alpha' as const,
    dstFactor: 'one-minus-src-alpha' as const,
  }),
  alpha: /* @__PURE__ */ Object.freeze({
    operation: 'add' as const,
    srcFactor: 'zero' as const,
    dstFactor: 'one' as const,
  }),
});

/** The versioned Water template owns these outputs in WGSL location order. */
export const SINGLE_LAYER_WATER_PASS_OUTPUTS: Readonly<
  Record<Exclude<MaterialSurfacePassKind, 'nearest-layer'>, readonly MaterialColorOutput[]>
> = /* @__PURE__ */ Object.freeze({
  depth: /* @__PURE__ */ Object.freeze([
    { name: 'normalRoughness', format: 'r32uint' as const },
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  visibility: /* @__PURE__ */ Object.freeze([
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  coverage: /* @__PURE__ */ Object.freeze([{ name: 'coverage', format: 'rgba16float' as const }]),
  'depth-velocity': /* @__PURE__ */ Object.freeze([
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  'forward-color': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
  ]),
  'forward-color-temporal': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  'forward-color-velocity': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  'deferred-compact': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'r32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
  ]),
  'deferred-compact-velocity': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'r32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  'deferred-compact-temporal': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'r32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  'deferred-full': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'rg32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
  ]),
  'deferred-full-velocity': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'rg32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  'deferred-full-temporal': /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const, blend: WATER_DIRECT_SCENE_BLEND },
    { name: 'gbufferA', format: 'rg32uint' as const },
    { name: 'gbufferB', format: 'r32uint' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  color: /* @__PURE__ */ Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'captureSky', format: 'rgba16float' as const },
    { name: 'reflectionWeight', format: 'rgba16float' as const },
  ]),
  shadow: /* @__PURE__ */ Object.freeze([]),
  velocity: /* @__PURE__ */ Object.freeze([{ name: 'temporal', format: 'rgba16float' as const }]),
});

/** Compiler-certified engine resources, independent of Surface deformation. */
export interface MaterialProgramSystemInputs {
  readonly water: 'water-frame/3';
}

export function isMaterialProgramSystemInputs(
  value: unknown,
): value is MaterialProgramSystemInputs {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const inputs = value as Record<string, unknown>;
  return Object.keys(inputs).length === 1 && inputs.water === 'water-frame/3';
}

/** Ordered Surface passes each model's program publishes. */
export const MATERIAL_SURFACE_MODEL_PASSES: Readonly<
  Record<MaterialSurfaceModel, readonly MaterialSurfacePassKind[]>
> = /* @__PURE__ */ Object.freeze({
  standard: /* @__PURE__ */ Object.freeze(['color'] as const),
  'single-layer-medium': /* @__PURE__ */ Object.freeze(['nearest-layer', 'color'] as const),
  'single-layer-water': /* @__PURE__ */ Object.freeze([
    'depth',
    'visibility',
    'color',
    'forward-color',
    'shadow',
    'velocity',
  ] as const),
});

/** Producer-owned model facts shared by the direct and scene-index entries. */
export interface MaterialSurfaceProgramAbi {
  readonly abiVersion?: 1 | 2;
  readonly model: MaterialSurfaceModel;
  readonly module: string;
  readonly inputAbi: string;
  readonly outputAbi: string;
  readonly passes: readonly MaterialSurfacePassKind[];
  readonly deformation?: MaterialDeformationProgramAbi;
  readonly dynamicInput?: {
    readonly layout: MaterialDynamicInputLayout;
    readonly group: number;
    readonly binding: number;
    readonly readOnly: true;
    readonly accessor: string;
  };
}

/** Complete immutable ABI projection for one material program family. */
export const STANDARD_GBUFFER_V2_LAYOUT = 'standard-gbuffer/2' as const;
export const STANDARD_GBUFFER_COMPACT_LAYOUT = 'standard-gbuffer/4' as const;
export type MaterialGBufferLayout = typeof STANDARD_GBUFFER_V2_LAYOUT;
export type CompactGBufferLayout = typeof STANDARD_GBUFFER_COMPACT_LAYOUT;

export interface MaterialProgramAbi {
  /** Complete surface layout certified by this exact producer. */
  readonly gbuffer?: MaterialGBufferLayout;
  /** Independently certified output of the compact fragment entry. */
  readonly compactGbuffer?: CompactGBufferLayout;
  /** Producer-owned color-stage fog semantics; independent of the binding layout. */
  readonly forwardFog?: 'height-vertex/1';
  /** `standard-input`: certified template position = input + bounded Standard
   * displacement, followed by the stock linear Skin transform when Skin inputs
   * are present. `standard-surface`: the same path behind the Surface's own
   * `deform_vertex`; every entry of the program still agrees on the position,
   * so depth written by one covers another, but the mesh no longer bounds it.
   * Omission makes the position unknown; vertex inputs alone grant no proof.
   */
  readonly positionBounds?: 'standard-input' | 'standard-surface';
  readonly entryPoints?: readonly ShaderEntryPointReads[];
  /** Omitted selects the ordinary Render material interface. Never inferred from WGSL text. */
  readonly bindings?: MaterialProgramBindingContract;
  readonly systemInputs?: MaterialProgramSystemInputs;
  /** Explicit attachment read or independent snapshot of depth before this pass. */
  readonly sceneDepth?: MaterialSceneDepth;
  /** Compiler-validated physical entry inputs for compressed tangent frames.
   * Binding/resource facts are shared with the ordinary entry family. */
  readonly tangentFrame32?: {
    readonly directEntry: string;
    readonly sceneIndexEntry?: string;
    readonly vertexInputs: readonly MaterialProgramVertexInput[];
  };
  readonly postProcess?: MaterialPostProcessContract;
  readonly directEntry: string;
  /** Absent for a program that only has a direct entry. */
  readonly sceneIndexEntry?: string;
  readonly materialRow: {
    /** Zero only for a direct program with no parameter region. */
    readonly byteLength: number;
    /** Scene selectors carry an aligned address in these units, never a fixed-row ordinal. */
    readonly addressUnitBytes?: typeof MATERIAL_SCENE_ADDRESS_UNIT_BYTES;
    readonly fields: readonly string[];
  };
  readonly resourceSlots: readonly MaterialProgramResourceSlot[];
  readonly uvSets: readonly { readonly parameter: string; readonly set: number }[];
  readonly vertexInputs: readonly MaterialProgramVertexInput[];
  readonly alphaMask: { readonly cutoff: string; readonly source: string };
  readonly reflection: {
    readonly layoutIdentity: string;
    readonly resourceSlots: readonly MaterialProgramResourceSlot[];
    readonly vertexInputs: readonly MaterialProgramVertexInput[];
  };
  readonly receiptIdentity: string;
  readonly generation: number;
  /** Optional imported Surface model projection. Standard keeps this absent. */
  readonly surface?: MaterialSurfaceProgramAbi;
}

export function isCurrentOutputPostProcessAbi(
  abi: MaterialProgramAbi | undefined,
): abi is MaterialProgramAbi {
  return (
    abi !== undefined &&
    isPostProcessBinding(abi.bindings) &&
    abi.vertexInputs.length === 0 &&
    (abi.bindings === 'post-process'
      ? abi.sceneDepth === 'before-pass'
      : abi.sceneDepth === undefined) &&
    isMaterialPostProcessContract(abi.postProcess)
  );
}

const DYNAMIC_LIMIT_KEYS = [
  'maxRecords',
  'maxDomains',
  'maxPageBytes',
  'maxBindings',
  'maxEventsPerSample',
] as const;

function isDynamicInputLayout(value: unknown): value is MaterialDynamicInputLayout {
  if (!isRecord(value)) return false;
  if (
    typeof value.name !== 'string' ||
    !isNonNegInt(value.stride) ||
    value.stride <= 0 ||
    value.stride % 16 !== 0 ||
    !Array.isArray(value.fields) ||
    !isNonEmptyString(value.identity) ||
    DYNAMIC_LIMIT_KEYS.some((field) => !Number.isSafeInteger(value[field]))
  )
    return false;
  const fields: MaterialDynamicInputLayout['fields'][number][] = [];
  for (const field of value.fields) {
    if (
      !isRecord(field) ||
      typeof field.name !== 'string' ||
      typeof field.type !== 'string' ||
      !isNonNegInt(field.offset) ||
      !isNonNegInt(field.size) ||
      field.size <= 0 ||
      !isNonNegInt(field.alignment) ||
      field.alignment <= 0
    )
      return false;
    fields.push(field as unknown as MaterialDynamicInputLayout['fields'][number]);
  }
  const derived = deriveMaterialDynamicInputLayout({
    name: value.name,
    fields: fields.map(({ name, type }) => ({ name, type })),
    maxRecords: value.maxRecords as number,
    maxDomains: value.maxDomains as number,
    maxPageBytes: value.maxPageBytes as number,
    maxBindings: value.maxBindings as number,
    maxEventsPerSample: value.maxEventsPerSample as number,
  });
  if (
    !derived.ok ||
    derived.value.stride !== value.stride ||
    derived.value.identity !== value.identity ||
    derived.value.fields.length !== fields.length
  )
    return false;
  return derived.value.fields.every((field, index) => {
    const candidate = fields[index];
    return (
      candidate !== undefined &&
      field.name === candidate.name &&
      field.type === candidate.type &&
      field.offset === candidate.offset &&
      field.size === candidate.size &&
      field.alignment === candidate.alignment
    );
  });
}

const SURFACE_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.-]*(?:::[A-Za-z_][A-Za-z0-9_.-]*)*$/;

function isValidSurfaceDynamicInput(dynamicInput: unknown): boolean {
  if (dynamicInput === undefined) return true;
  if (!isRecord(dynamicInput)) return false;
  return (
    isDynamicInputLayout(dynamicInput.layout) &&
    dynamicInput.group === 3 &&
    dynamicInput.binding === 3 &&
    dynamicInput.readOnly === true &&
    dynamicInput.accessor === `read_${dynamicInput.layout.name}`
  );
}

/** Validate the Surface model portion of a published material ABI. */
export function isMaterialSurfaceProgramAbi(value: unknown): value is MaterialSurfaceProgramAbi {
  if (!isRecord(value)) return false;
  if (
    !isMaterialSurfaceModel(value.model) ||
    !isMaterialSurfaceAbiVersion(value.model, value.abiVersion) ||
    typeof value.module !== 'string' ||
    !SURFACE_MODULE_RE.test(value.module) ||
    typeof value.inputAbi !== 'string' ||
    typeof value.outputAbi !== 'string' ||
    !Array.isArray(value.passes)
  )
    return false;
  if (
    value.model === 'single-layer-water' &&
    (value.inputAbi !== 'SingleLayerWaterSurfaceInput' ||
      value.outputAbi !== 'SingleLayerWaterSurfaceData')
  )
    return false;
  if (value.deformation !== undefined && !isMaterialDeformationProgramAbi(value.deformation))
    return false;
  const expectedPasses = MATERIAL_SURFACE_MODEL_PASSES[value.model];
  if (
    value.passes.length !== expectedPasses.length ||
    value.passes.some((pass, index) => pass !== expectedPasses[index])
  )
    return false;
  return isValidSurfaceDynamicInput(value.dynamicInput);
}

const validInputs = (inputs: unknown): boolean =>
  Array.isArray(inputs) &&
  inputs.every(
    (input) =>
      isRecord(input) &&
      typeof input.semantic === 'string' &&
      isNonNegInt(input.location) &&
      typeof input.format === 'string',
  ) &&
  isUniqueValues(inputs.map((input) => (input as { location: number }).location));

function validGeometryInputs(inputs: unknown, frame: unknown): boolean {
  const validPacked =
    frame === undefined ||
    (isRecord(frame) &&
      isNonEmptyString(frame.directEntry) &&
      (frame.sceneIndexEntry === undefined || isNonEmptyString(frame.sceneIndexEntry)) &&
      validInputs(frame.vertexInputs));
  return validInputs(inputs) && validPacked;
}

function validProgramContracts(value: Record<string, unknown>): boolean {
  return (
    (value.gbuffer === undefined || value.gbuffer === STANDARD_GBUFFER_V2_LAYOUT) &&
    (value.compactGbuffer === undefined ||
      value.compactGbuffer === STANDARD_GBUFFER_COMPACT_LAYOUT) &&
    (value.forwardFog === undefined || value.forwardFog === 'height-vertex/1') &&
    (value.positionBounds === undefined ||
      value.positionBounds === 'standard-input' ||
      value.positionBounds === 'standard-surface') &&
    (value.entryPoints === undefined || isShaderEntryPointReads(value.entryPoints)) &&
    (value.bindings === undefined || isMaterialProgramBindingContract(value.bindings)) &&
    (value.systemInputs === undefined || isMaterialProgramSystemInputs(value.systemInputs)) &&
    (value.sceneDepth === undefined ||
      value.sceneDepth === 'read-only' ||
      value.sceneDepth === 'before-pass') &&
    (value.postProcess === undefined || isMaterialPostProcessContract(value.postProcess))
  );
}

/**
 * Runtime-safe boundary check for ABI facts carried by a cooked publication.
 * Pack and Catalog use this instead of trusting JSON shape or rebuilding an
 * ABI from a shader identifier.  The check intentionally validates the
 * structural contract only; Render prepare still compares the facts with the
 * resident geometry, resources and device generation.
 */
export function isMaterialProgramAbi(value: unknown): value is MaterialProgramAbi {
  if (!isRecord(value)) return false;
  const validRow = (candidate: unknown): boolean => {
    if (!isRecord(candidate)) return false;
    const { byteLength, fields, addressUnitBytes } = candidate;
    if (
      value.sceneIndexEntry !== undefined &&
      addressUnitBytes !== MATERIAL_SCENE_ADDRESS_UNIT_BYTES
    )
      return false;
    if (
      !isNonNegInt(byteLength) ||
      byteLength % 16 !== 0 ||
      !Array.isArray(fields) ||
      !fields.every((field) => typeof field === 'string')
    )
      return false;
    if (byteLength === 0 && (value.sceneIndexEntry !== undefined || fields.length !== 0))
      return false;
    return isUniqueValues(fields);
  };
  const validResources = (resources: unknown): boolean =>
    Array.isArray(resources) &&
    resources.every(
      (resource) =>
        isRecord(resource) &&
        isNonEmptyString(resource.name) &&
        isNonEmptyString(resource.parameter) &&
        (MATERIAL_RESOURCE_KINDS as readonly unknown[]).includes(resource.kind) &&
        isNonNegInt(resource.group) &&
        isNonNegInt(resource.binding),
    ) &&
    isUniqueValues(
      resources.map((resource) => {
        const candidate = resource as { group: number; binding: number };
        return `${candidate.group}:${candidate.binding}`;
      }),
    );
  const validResourcesAndGeometry = () =>
    validResources(value.resourceSlots) &&
    Array.isArray(value.uvSets) &&
    value.uvSets.every(
      (uv) => isRecord(uv) && typeof uv.parameter === 'string' && isNonNegInt(uv.set),
    ) &&
    validGeometryInputs(value.vertexInputs, value.tangentFrame32) &&
    isRecord(value.alphaMask) &&
    typeof value.alphaMask.cutoff === 'string' &&
    typeof value.alphaMask.source === 'string';
  if (
    !validProgramContracts(value) ||
    isPostProcessBinding(value.bindings) !== (value.postProcess !== undefined) ||
    !isNonEmptyString(value.directEntry) ||
    (value.sceneIndexEntry !== undefined && !isNonEmptyString(value.sceneIndexEntry)) ||
    !validRow(value.materialRow) ||
    !validResourcesAndGeometry() ||
    !isRecord(value.reflection) ||
    !isNonEmptyString(value.reflection.layoutIdentity) ||
    !isNonEmptyString(value.receiptIdentity) ||
    !isNonNegInt(value.generation) ||
    value.generation < 1 ||
    (value.surface !== undefined && !isMaterialSurfaceProgramAbi(value.surface))
  )
    return false;
  return (
    JSON.stringify(value.resourceSlots) === JSON.stringify(value.reflection.resourceSlots) &&
    JSON.stringify(value.vertexInputs) === JSON.stringify(value.reflection.vertexInputs)
  );
}

/** Skin capability derives from the admitted vertex contract, not a second flag. */
export function materialProgramUsesSkin(
  abi: Pick<MaterialProgramAbi, 'vertexInputs'> | undefined,
): boolean {
  return (
    abi?.vertexInputs.some((input) => input.semantic === 'skinIndex') === true &&
    abi.vertexInputs.some((input) => input.semantic === 'skinWeight')
  );
}

/** Engine lighting follows the complete author-owned material binding region. */
export const MATERIAL_LIGHTING_INPUT_MODULE = 'forgeax_material::lighting_inputs';

export function materialLightingInputBindings(userRegionBindingEnd: number) {
  return {
    skySh: userRegionBindingEnd,
    irradianceSampler: userRegionBindingEnd + 1,
    prefilterMap: userRegionBindingEnd + 2,
    prefilterSampler: userRegionBindingEnd + 3,
    brdfLut: userRegionBindingEnd + 4,
    skylight: userRegionBindingEnd + 5,
  } as const;
}
