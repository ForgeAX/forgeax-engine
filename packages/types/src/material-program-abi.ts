import {
  type BindGroupLayoutDescriptor,
  isShaderEntryPointReads,
  type ShaderEntryPointReads,
} from './runtime-contracts.js';
/**
 * Producer-published material program facts shared by Pack and runtime
 * rendering.  This is deliberately a data-only contract: it describes the
 * interface selected by a program, but does not grant GPU-driven admission by
 * itself.  Render prepare still validates the facts against the current mesh,
 * resources and device generation.
 */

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
  type MaterialDynamicFieldType,
  type MaterialDynamicInputLayout,
  type MaterialDynamicInputSchema,
  type MaterialSurfaceModel,
} from './material/surface-model.js';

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
  'render-material',
] as const;
export type MaterialProgramBindingContract = (typeof BINDING_CONTRACTS)[number];

export type MaterialSceneDepth = 'read-only' | 'before-pass';

/** Group 1 retains the ordinary material schema; group 0 belongs to this pass. */
export const MATERIAL_POST_PROCESS_SCENE_INPUTS = Object.freeze({
  view: 0,
  color: 1,
  depth: 2,
  passInputs: 3,
});
export const MATERIAL_POST_PROCESS_SCENE_LAYOUT = Object.freeze({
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
}) satisfies BindGroupLayoutDescriptor;

export interface MaterialPostProcessContract {
  readonly placement: 'after-tonemap';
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
    contract.placement === 'after-tonemap' &&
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
  | 'shadow'
  | 'velocity';

/** The versioned Water template owns these outputs in WGSL location order. */
export const SINGLE_LAYER_WATER_PASS_OUTPUTS: Readonly<
  Record<Exclude<MaterialSurfacePassKind, 'nearest-layer'>, readonly MaterialColorOutput[]>
> = Object.freeze({
  depth: Object.freeze([
    { name: 'normalRoughness', format: 'r32uint' as const },
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  visibility: Object.freeze([
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  coverage: Object.freeze([{ name: 'coverage', format: 'rgba16float' as const }]),
  'depth-velocity': Object.freeze([
    { name: 'coverage', format: 'rgba16float' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  'forward-color': Object.freeze([{ name: 'color', format: 'rgba16float' as const }]),
  'forward-color-temporal': Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'temporal', format: 'rgba16float' as const },
  ]),
  'forward-color-velocity': Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'velocity', format: 'r32uint' as const },
  ]),
  color: Object.freeze([
    { name: 'color', format: 'rgba16float' as const },
    { name: 'captureSky', format: 'rgba16float' as const },
    { name: 'reflectionWeight', format: 'rgba16float' as const },
  ]),
  shadow: Object.freeze([]),
  velocity: Object.freeze([{ name: 'temporal', format: 'rgba16float' as const }]),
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
> = Object.freeze({
  standard: Object.freeze(['color'] as const),
  'single-layer-medium': Object.freeze(['nearest-layer', 'color'] as const),
  'single-layer-water': Object.freeze([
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
    abi?.bindings === 'post-process' &&
    abi.vertexInputs.length === 0 &&
    abi.sceneDepth === 'before-pass' &&
    isMaterialPostProcessContract(abi.postProcess)
  );
}

function isDynamicInputLayout(value: unknown): value is MaterialDynamicInputLayout {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const layout = value as Record<string, unknown>;
  if (
    typeof layout.name !== 'string' ||
    typeof layout.stride !== 'number' ||
    !Number.isSafeInteger(layout.stride) ||
    layout.stride <= 0 ||
    layout.stride % 16 !== 0 ||
    !Array.isArray(layout.fields) ||
    typeof layout.identity !== 'string' ||
    layout.identity.length === 0
  )
    return false;
  const limits = [
    'maxRecords',
    'maxDomains',
    'maxPageBytes',
    'maxBindings',
    'maxEventsPerSample',
  ] as const;
  if (limits.some((field) => !Number.isSafeInteger(layout[field]))) return false;
  const fields = layout.fields.map((field) => {
    if (field === null || typeof field !== 'object' || Array.isArray(field)) return undefined;
    const candidate = field as Record<string, unknown>;
    if (
      typeof candidate.name === 'string' &&
      typeof candidate.type === 'string' &&
      Number.isSafeInteger(candidate.offset) &&
      (candidate.offset as number) >= 0 &&
      Number.isSafeInteger(candidate.size) &&
      (candidate.size as number) > 0 &&
      Number.isSafeInteger(candidate.alignment) &&
      (candidate.alignment as number) > 0
    ) {
      return {
        name: candidate.name,
        type: candidate.type,
        offset: candidate.offset as number,
        size: candidate.size as number,
        alignment: candidate.alignment as number,
      };
    }
    return undefined;
  });
  if (fields.some((field) => field === undefined)) return false;
  const fieldTypes = new Set<MaterialDynamicFieldType>([
    'f32',
    'u32',
    'vec2<f32>',
    'vec3<f32>',
    'vec4<f32>',
  ]);
  if (
    fields.some(
      (field) => field !== undefined && !fieldTypes.has(field.type as MaterialDynamicFieldType),
    )
  ) {
    return false;
  }
  const schema: MaterialDynamicInputSchema = {
    name: layout.name,
    fields: fields.map((field) => ({
      name: field?.name ?? '',
      type: field?.type as MaterialDynamicFieldType,
    })),
    maxRecords: layout.maxRecords as number,
    maxDomains: layout.maxDomains as number,
    maxPageBytes: layout.maxPageBytes as number,
    maxBindings: layout.maxBindings as number,
    maxEventsPerSample: layout.maxEventsPerSample as number,
  };
  const derived = deriveMaterialDynamicInputLayout(schema);
  if (!derived.ok || derived.value.stride !== layout.stride) return false;
  if (
    derived.value.maxRecords !== schema.maxRecords ||
    derived.value.maxDomains !== schema.maxDomains ||
    derived.value.maxPageBytes !== schema.maxPageBytes ||
    derived.value.maxBindings !== schema.maxBindings ||
    derived.value.maxEventsPerSample !== schema.maxEventsPerSample ||
    derived.value.identity !== layout.identity ||
    derived.value.fields.length !== fields.length
  ) {
    return false;
  }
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

/** Validate the Surface model portion of a published material ABI. */
export function isMaterialSurfaceProgramAbi(value: unknown): value is MaterialSurfaceProgramAbi {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const surface = value as Record<string, unknown>;
  if (
    !isMaterialSurfaceModel(surface.model) ||
    !isMaterialSurfaceAbiVersion(surface.model, surface.abiVersion) ||
    typeof surface.module !== 'string' ||
    !SURFACE_MODULE_RE.test(surface.module) ||
    typeof surface.inputAbi !== 'string' ||
    typeof surface.outputAbi !== 'string' ||
    !Array.isArray(surface.passes)
  )
    return false;
  const passes = surface.passes as unknown[];
  if (
    surface.model === 'single-layer-water' &&
    (surface.inputAbi !== 'SingleLayerWaterSurfaceInput' ||
      surface.outputAbi !== 'SingleLayerWaterSurfaceData')
  )
    return false;
  if (surface.deformation !== undefined && !isMaterialDeformationProgramAbi(surface.deformation))
    return false;
  const expectedPasses = MATERIAL_SURFACE_MODEL_PASSES[surface.model];
  if (
    passes.length !== expectedPasses.length ||
    passes.some((pass, index) => pass !== expectedPasses[index])
  )
    return false;
  const validDynamicInput = () => {
    if (surface.dynamicInput === undefined) return true;
    if (surface.dynamicInput === null || typeof surface.dynamicInput !== 'object') return false;
    const dynamic = surface.dynamicInput as Record<string, unknown>;
    if (
      isDynamicInputLayout(dynamic.layout) &&
      dynamic.group === 3 &&
      dynamic.binding === 3 &&
      dynamic.readOnly === true &&
      typeof dynamic.accessor === 'string' &&
      dynamic.accessor === `read_${(dynamic.layout as { name: string }).name}`
    ) {
      return true;
    }
    return false;
  };
  return validDynamicInput();
}

const validIndex = (candidate: unknown): candidate is number =>
  typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0;
const validInputs = (inputs: unknown): boolean =>
  Array.isArray(inputs) &&
  inputs.every(
    (input) =>
      input !== null &&
      typeof input === 'object' &&
      typeof (input as { semantic?: unknown }).semantic === 'string' &&
      validIndex((input as { location?: unknown }).location) &&
      typeof (input as { format?: unknown }).format === 'string',
  ) &&
  new Set(inputs.map((input) => (input as { location: number }).location)).size === inputs.length;

function validGeometryInputs(inputs: unknown, frame: unknown): boolean {
  const packed = frame as Record<string, unknown> | undefined;
  const validPacked =
    packed === undefined ||
    (packed !== null &&
      typeof packed === 'object' &&
      typeof packed.directEntry === 'string' &&
      packed.directEntry.length > 0 &&
      (packed.sceneIndexEntry === undefined ||
        (typeof packed.sceneIndexEntry === 'string' && packed.sceneIndexEntry.length > 0)) &&
      validInputs(packed.vertexInputs));
  return validInputs(inputs) && validPacked;
}

/**
 * Runtime-safe boundary check for ABI facts carried by a cooked publication.
 * Pack and Catalog use this instead of trusting JSON shape or rebuilding an
 * ABI from a shader identifier.  The check intentionally validates the
 * structural contract only; Render prepare still compares the facts with the
 * resident geometry, resources and device generation.
 */
export function isMaterialProgramAbi(value: unknown): value is MaterialProgramAbi {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const abi = value as Record<string, unknown>;
  const row = abi.materialRow;
  const reflection = abi.reflection;
  const generation = abi.generation;
  const validRow = (candidate: unknown): boolean => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate))
      return false;
    const materialRow = candidate as {
      byteLength?: unknown;
      fields?: unknown;
      addressUnitBytes?: unknown;
    };
    const byteLength = materialRow.byteLength;
    if (
      abi.sceneIndexEntry !== undefined &&
      materialRow.addressUnitBytes !== MATERIAL_SCENE_ADDRESS_UNIT_BYTES
    )
      return false;
    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength % 16 !== 0 ||
      !Array.isArray(materialRow.fields) ||
      !materialRow.fields.every((field) => typeof field === 'string')
    ) {
      return false;
    }
    if (byteLength === 0 && (abi.sceneIndexEntry !== undefined || materialRow.fields.length !== 0))
      return false;
    return new Set(materialRow.fields).size === materialRow.fields.length;
  };
  const validResources = (resources: unknown): boolean =>
    Array.isArray(resources) &&
    resources.every(
      (resource) =>
        resource !== null &&
        typeof resource === 'object' &&
        typeof (resource as { name?: unknown }).name === 'string' &&
        (resource as { name: string }).name.length > 0 &&
        typeof (resource as { parameter?: unknown }).parameter === 'string' &&
        (resource as { parameter: string }).parameter.length > 0 &&
        (MATERIAL_RESOURCE_KINDS as readonly unknown[]).includes(
          (resource as { kind?: unknown }).kind,
        ) &&
        validIndex((resource as { group?: unknown }).group) &&
        validIndex((resource as { binding?: unknown }).binding),
    ) &&
    new Set(
      resources.map((resource) => {
        const candidate = resource as { group: number; binding: number };
        return `${candidate.group}:${candidate.binding}`;
      }),
    ).size === resources.length;
  const validSurface = abi.surface === undefined || isMaterialSurfaceProgramAbi(abi.surface);
  const validProgramContracts = () =>
    (abi.gbuffer === undefined || abi.gbuffer === STANDARD_GBUFFER_V2_LAYOUT) &&
    (abi.compactGbuffer === undefined || abi.compactGbuffer === STANDARD_GBUFFER_COMPACT_LAYOUT) &&
    (abi.forwardFog === undefined || abi.forwardFog === 'height-vertex/1') &&
    (abi.positionBounds === undefined ||
      abi.positionBounds === 'standard-input' ||
      abi.positionBounds === 'standard-surface') &&
    (abi.entryPoints === undefined || isShaderEntryPointReads(abi.entryPoints)) &&
    (abi.bindings === undefined || isMaterialProgramBindingContract(abi.bindings)) &&
    (abi.systemInputs === undefined || isMaterialProgramSystemInputs(abi.systemInputs)) &&
    (abi.sceneDepth === undefined ||
      abi.sceneDepth === 'read-only' ||
      abi.sceneDepth === 'before-pass') &&
    (abi.postProcess === undefined || isMaterialPostProcessContract(abi.postProcess));
  const validProgramIdentity = () =>
    validProgramContracts() &&
    (abi.bindings === 'post-process') === (abi.postProcess !== undefined) &&
    typeof abi.directEntry === 'string' &&
    abi.directEntry.length > 0 &&
    (abi.sceneIndexEntry === undefined ||
      (typeof abi.sceneIndexEntry === 'string' && abi.sceneIndexEntry.length > 0)) &&
    validRow(row);
  const validProgramResources = () =>
    validResources(abi.resourceSlots) &&
    Array.isArray(abi.uvSets) &&
    (abi.uvSets as unknown[]).every(
      (uv) =>
        uv !== null &&
        typeof uv === 'object' &&
        typeof (uv as { parameter?: unknown }).parameter === 'string' &&
        Number.isSafeInteger((uv as { set?: unknown }).set) &&
        ((uv as { set: number }).set ?? -1) >= 0,
    ) &&
    validGeometryInputs(abi.vertexInputs, abi.tangentFrame32) &&
    abi.alphaMask !== null &&
    typeof abi.alphaMask === 'object' &&
    typeof (abi.alphaMask as { cutoff?: unknown }).cutoff === 'string' &&
    typeof (abi.alphaMask as { source?: unknown }).source === 'string';
  const validProgramReflection = () =>
    reflection !== null &&
    typeof reflection === 'object' &&
    typeof (reflection as { layoutIdentity?: unknown }).layoutIdentity === 'string' &&
    (reflection as { layoutIdentity: string }).layoutIdentity.length > 0 &&
    validResources((reflection as { resourceSlots?: unknown }).resourceSlots) &&
    validInputs((reflection as { vertexInputs?: unknown }).vertexInputs) &&
    typeof abi.receiptIdentity === 'string' &&
    abi.receiptIdentity.length > 0 &&
    Number.isSafeInteger(generation) &&
    typeof generation === 'number' &&
    generation >= 1 &&
    validSurface;
  const validShape = validProgramIdentity() && validProgramResources() && validProgramReflection();
  if (!validShape) return false;
  const topResources = JSON.stringify(abi.resourceSlots);
  const reflectionResources = JSON.stringify(
    (reflection as { resourceSlots: unknown }).resourceSlots,
  );
  const topInputs = JSON.stringify(abi.vertexInputs);
  const reflectionInputs = JSON.stringify((reflection as { vertexInputs: unknown }).vertexInputs);
  return topResources === reflectionResources && topInputs === reflectionInputs;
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
