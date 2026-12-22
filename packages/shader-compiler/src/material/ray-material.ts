import {
  admitRayMaterial,
  type RayMaterialError,
  type RaySurfaceProgram,
  rayMaterialContract,
  rayMaterialFailure,
} from '@forgeax/engine-shader';
import {
  derive,
  type MaterialAsset,
  type MaterialError,
  type MaterialTable,
  ok,
  type Result,
  resolveMaterialAsset,
  type ShaderReflection,
  type ShaderReflectionBoundGlobal,
  type ShaderReflectionTypeDescriptor,
  type ShaderValueMemberReads,
  selectMaterialStaticContract,
  standardPhysicalTextureFields,
  stripWgslComments,
} from '@forgeax/engine-types';
import { compileShader, type PreparedShaderCompiler } from '../compile.js';
import type { ShaderError } from '../errors.js';
import { compareDerivedMaterialInterface } from '../reflection.js';
import {
  composeSurfaceSource,
  digestMaterialSourceClosure,
  SURFACE_INPUT_FIELDS,
} from './compose.js';
import { generateParameterModule, type MaterialCompilation } from './cook.js';
import { lowerStandardContract, lowerStandardPhysicalBindings } from './lower-standard-contract.js';
import type { MaterialSourceCatalog } from './source-catalog.js';

type StructReads = ShaderValueMemberReads['structs'][number];
const RESOURCE_FACTS = [
  'addressSpace',
  'resourceKind',
  'resourceAccess',
  'textureClass',
  'viewDimension',
  'multisampled',
  'storageFormat',
] as const;

function surfaceFieldType(type: ShaderReflectionTypeDescriptor): string | undefined {
  if (type.kind === 'scalar') {
    if (type.scalarKind === 'bool' && type.width === 1) return 'bool';
    if (type.scalarKind === 'uint' && type.width === 4) return 'u32';
    return type.scalarKind === 'float' && type.width === 4 ? 'f32' : undefined;
  }
  if (type.kind === 'vector' && type.scalarKind === 'float' && type.width === 4)
    return `vec${type.components}<f32>`;
  if (type.kind === 'matrix' && type.scalarKind === 'float' && type.width === 4)
    return `mat${type.columns}x${type.rows}<f32>`;
  return undefined;
}

function sameResource(
  left: ShaderReflectionBoundGlobal,
  right: ShaderReflectionBoundGlobal,
): boolean {
  const sample = (t: ShaderReflectionBoundGlobal['sampleType']) =>
    t === 'float' || t === 'unfilterable-float' ? 'f32' : t;
  const sampler = (t: ShaderReflectionBoundGlobal['samplerType']) =>
    t === 'filtering' || t === 'non-filtering' ? 'sampler' : t;
  return (
    RESOURCE_FACTS.every((field) => left[field] === right[field]) &&
    sample(left.sampleType) === sample(right.sampleType) &&
    sampler(left.samplerType) === sampler(right.samplerType)
  );
}

function cardInputFailure(
  input: StructReads,
  reflection: ShaderReflection,
  material: ShaderReflection,
): string | undefined {
  if (input.fields === undefined) return 'whole SurfaceInput aggregate consumption is unavailable';
  for (const [index, [field]] of SURFACE_INPUT_FIELDS.entries()) {
    if (field !== 'viewDirectionWS' && field !== 'frameTime') continue;
    const member = input.typeDescriptor.members[index];
    if (member === undefined || input.fields.includes(member.name))
      return `reads unavailable ${field}`;
  }
  if (input.consumerGlobals === undefined)
    return 'missing typed consumer global facts; recook with the current producer';
  for (const global of input.consumerGlobals) {
    if (global.kind !== 'bound' || global.group !== 1)
      return 'Surface consumer reads an unavailable renderer or private global';
    const actual = reflection.boundGlobals.find(
      (row) => row.group === global.group && row.binding === global.binding,
    );
    const expected = material.boundGlobals.find(
      (row) => row.group === global.group && row.binding === global.binding,
    );
    if (actual === undefined || expected === undefined || !sameResource(actual, expected))
      return 'Surface consumer resource does not match the derived Material interface';
  }
  return undefined;
}

function staticCardContextFailure(
  reflection: ShaderReflection,
  material: ShaderReflection,
): string | undefined {
  for (const [name, stage] of [
    ['vs_card', 'vertex'],
    ['fs_card', 'fragment'],
  ] as const) {
    const facts = reflection.entryPoints?.find(
      (entry) => entry.name === name && entry.stage === stage,
    )?.valueReads;
    if (facts?.schemaVersion !== 'shader-value-member-reads/1')
      return `${name}: missing typed member facts; recook with the current producer`;
    const candidates = facts.structs.filter(
      (row) =>
        row.typeDescriptor.members.length === SURFACE_INPUT_FIELDS.length &&
        SURFACE_INPUT_FIELDS.every(([, type], i) => {
          const m = row.typeDescriptor.members[i];
          return m !== undefined && surfaceFieldType(m.typeDescriptor) === type;
        }),
    );
    if (candidates.length === 0 && stage === 'vertex') continue;
    if (candidates.length !== 1)
      return `${name}: ${candidates.length === 0 ? 'missing' : 'ambiguous'} authoritative SurfaceInput shape`;
    const input = candidates[0];
    if (input === undefined) return `${name}: missing authoritative SurfaceInput shape`;
    const failure = cardInputFailure(input, reflection, material);
    if (failure !== undefined) return `${name}: ${failure}`;
  }
  return undefined;
}

// Ray compute cannot use screen derivatives. Project Surface closures without
// an explicit ray-context path remain raster-only; the native compiler still
// validates every claimed context path before any ray program is published.
const SCREEN_DERIVATIVE_RE =
  /\b(?:dpdx|dpdy|fwidth)(?:Coarse|Fine)?\s*\(|\btextureSample(?:Bias)?\s*\(/;

function surfaceUsesScreenDerivatives(source: string): boolean {
  const code = stripWgslComments(source);
  return SCREEN_DERIVATIVE_RE.test(code) && !/\bRAY_SURFACE_CONTEXT\b/.test(code);
}

export interface RayMaterialCookRequest {
  readonly material: string;
  readonly table: MaterialTable;
  readonly sources: MaterialSourceCatalog;
  /** The diagnostic raster adapter evaluates the exact same Surface at matched points. */
  readonly context?: RaySurfaceProgram['context'];
}
export interface CookedRayMaterial {
  readonly asset: MaterialAsset;
  readonly program: RaySurfaceProgram;
  readonly sourceClosure: readonly string[];
}
type RayCookError = MaterialError | RayMaterialError | ShaderError;

/** Build-time derivative of the same resolved MaterialAsset. */
export async function cookRayMaterial(
  request: RayMaterialCookRequest,
  compile: typeof compileShader = compileShader,
): Promise<Result<CookedRayMaterial, RayCookError>> {
  const work = rayMaterialCompilation(request);
  let next = work.next();
  while (!next.done) next = work.next(await compile(...next.value));
  return next.value;
}

/** Compile the selected Ray or Card context using the same MaterialAsset contract. */
export function compileRayMaterialSelection(
  request: RayMaterialCookRequest,
  compiler: PreparedShaderCompiler,
): Result<CookedRayMaterial, RayCookError> {
  const work = rayMaterialCompilation(request);
  let next = work.next();
  while (!next.done) next = work.next(compiler.compile(...next.value));
  return next.value;
}

function* rayMaterialCompilation(
  request: RayMaterialCookRequest,
): MaterialCompilation<CookedRayMaterial, RayCookError> {
  const resolved = resolveMaterialAsset(request.material, request.table);
  if (!resolved.ok) return resolved;
  const asset = selectMaterialStaticContract(resolved.value.asset);
  const context = request.context ?? 'ray-hit';
  const admitted = admitRayMaterial(asset, request.material, context);
  if (!admitted.ok) return admitted;
  const lowered = lowerStandardContract(asset.parameters ?? [], asset.passes, request.material);
  if (!lowered.ok) return lowered;
  const forward = asset.passes?.find((p) => p.name.toLowerCase() === 'forward');
  const surfaceModule =
    forward?.program.moduleSlots?.surface ??
    asset.surface?.module ??
    'forgeax_material::default_standard_surface';
  const composed = composeSurfaceSource({
    material: request.material,
    pass: context,
    templateModule: 'forgeax_material::ray_surface',
    sources: request.sources,
    generatedParameters: generateParameterModule(lowered.value.paramSchema),
    surfaceModule,
  });
  if (!composed.ok) return composed;
  if (
    context === 'ray-hit' &&
    [composed.value.surfaceModule, ...composed.value.sourceClosure].some((moduleId) => {
      const record = request.sources.get(moduleId);
      return (
        record.ok &&
        (moduleId === composed.value.surfaceModule || record.value.provenance === 'project') &&
        surfaceUsesScreenDerivatives(record.value.source)
      );
    })
  )
    return rayMaterialFailure(
      request.material,
      composed.value.surfaceModule,
      'explicit filtering: the Surface uses screen-space derivatives, which ray hits lack',
    );
  const source = lowerStandardPhysicalBindings(composed.value.source, lowered.value.paramSchema);
  const defines = {
    ...lowered.value.defines,
    ALPHA_HASH_AVAILABLE: false,
    // Ray hits report rejected coverage; Card captures decide whether their
    // geometry proxy should keep it. Neither path discards inside the Surface.
    SURFACE_COVERAGE_DEFERRED: true,
    RAY_SURFACE_CONTEXT: context === 'ray-hit',
    CARD_SURFACE_CONTEXT: context === 'card-capture',
  };
  const options = {
    // The template/context owns compiler identity; material identity stays in publication.
    id: `forgeax_material::ray_surface::${context}`,
    imports: { ...composed.value.imports },
    defines,
    ...(context === 'card-capture'
      ? {
          valueMemberReads: 'shader-value-member-reads/1' as const,
          renderEntries: {
            vertex: 'vs_card',
            fragment: 'fs_card',
            colorFormats: ['rgba16float', 'rgba16float', 'rgba16float', 'rgba16float'] as const,
          },
        }
      : {}),
  };
  const compiled = yield [source, options];
  if (!compiled.ok) return compiled;
  if (context === 'card-capture') {
    const schema = lowered.value.paramSchema;
    const checked = compareDerivedMaterialInterface(
      derive(schema),
      compiled.value.reflection,
      new Set(standardPhysicalTextureFields(schema)),
      true,
    );
    if (!checked.ok) return checked;
    const material = yield [
      lowerStandardPhysicalBindings(generateParameterModule(schema), schema),
      { id: 'forgeax_material::card_parameter_contract' },
    ];
    if (!material.ok) return material;
    const failure = staticCardContextFailure(compiled.value.reflection, material.value.reflection);
    if (failure !== undefined)
      return rayMaterialFailure(
        request.material,
        composed.value.surfaceModule,
        `static Card inputs: ${failure}`,
      );
  }
  return ok({
    asset,
    sourceClosure: composed.value.sourceClosure,
    program: {
      context,
      wgsl: compiled.value.wgsl,
      paramSchema: lowered.value.paramSchema,
      contract: rayMaterialContract(asset, context),
      sourceClosureDigest: digestMaterialSourceClosure({
        ...composed.value.imports,
        source,
        context: JSON.stringify({
          defines,
          valueMemberReads: options.valueMemberReads,
          staticCardPolicy: 'reachable-surface-context/2',
        }),
      }),
    },
  });
}
