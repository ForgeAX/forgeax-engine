import {
  canonicalJson,
  err,
  ok,
  type Result,
  sha256,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  type WaterBrushBodyActor,
  type WaterBrushIslandActor,
} from '@forgeax/engine-types';
import type { WaterBrushRecipeAsset, WaterError } from './contracts.js';
import { WATER_DEFAULT_BRUSH_CURVE_SHA256 } from './default-water-brush-curve.js';
import { requireWaterValue } from './required-value.js';
import { validateWaterAsset } from './validate.js';
import {
  guid,
  isInvertibleAffineMatrix,
  nonnegative,
  sha256Hex,
  trimmedText,
} from './validation-schema.js';

export const WATER_DEFAULT_BRUSH_CURVE_KEY = 'water-default:/elevation-curve/1' as const;
export const WATER_BRUSH_REQUIRED_SHADER_VERSIONS = [
  'capture',
  'detectEdges',
  'blurEdges',
  'jumpFlood',
  'cacheDistanceField',
  'heightComposite',
  'weightComposite',
  'velocityHeightComposite',
  'terrainReadback',
] as const;

export type WaterBrushTextureLayout = Readonly<{
  name: string;
  widthPx: number;
  heightPx: number;
  format:
    | 'r32float'
    | 'rgba8unorm'
    | 'r8unorm'
    | 'rg16float'
    | 'rgba16float'
    | 'rg32float'
    | 'rgba32float'
    | 'r16float';
  origin: 'row-0-is-min-z';
  channels: readonly string[];
  temporary: boolean;
}>;

export type WaterBrushActorPassPlan = Readonly<{
  actorId: string;
  blurPassCount: number;
  jumpFloodPassCount: number;
  jfaStepOffsets: readonly number[];
  jumpFloodExecutedFinalTarget: 'jump-flood-a' | 'jump-flood-b';
  jumpFloodCacheSelectedTarget: 'jump-flood-a' | 'jump-flood-b';
  jumpFloodCachePassIndex: number;
  jumpFloodCacheParity: 0 | 1;
  jumpFloodCacheTarget: 'jump-flood-a' | 'jump-flood-b';
  heightRead: 'height-ping' | 'height-pong';
  heightWrite: 'height-ping' | 'height-pong';
  velocityHeightRead?: 'combined-velocity-height-a' | 'combined-velocity-height-b';
  velocityHeightWrite?: 'combined-velocity-height-a' | 'combined-velocity-height-b';
  bodyComposite?: WaterBrushBodyCompositeSettings;
  weightPasses: readonly Readonly<{ layerName: string; read: string; write: string }>[];
  heightBlend: 'alpha' | 'min' | 'max' | 'additive';
  weightLayerNames: readonly string[];
}>;

export type WaterBrushManifestInitialization = Readonly<{
  heightInput: 'base-combined-result';
  weightInput: 'base-combined-result';
  velocityHeightClearM: readonly [0, 0, -163.84, 1];
  velocityHeightUnits: 'meters';
  jumpFloodClear: readonly [0, 0, 0, 0];
  jumpFloodClearMeaning: 'no edge seed';
}>;

export type WaterBrushShaderConstants = Readonly<{
  falloffAngleClampDegrees: readonly [1, 89];
  falloffWidthMinimumM: 0.001;
  weightFalloffWidthMinimumM: 0.001;
  smoothBlendDistanceMinimumM: 0.0001;
  terracingSmoothnessInput: 'spacingM-blue-channel';
}>;

/** Versioned WaterBrush defaults shared by every recipe. */
export type WaterBrushManagerDefaults = Readonly<{
  version: 'water-brush-defaults/2';
  canvasSegmentSizeM: 10.24;
  splineMeshExtensionM: 0;
}>;

export type WaterBrushBodyCompositeSettings = Readonly<{
  canvasSegmentSizeM: number;
  splineMeshExtensionM: number;
  shapeDilationM: number;
}>;

type WaterBrushSplineSnapshot = Extract<
  WaterBrushRecipeAsset['orderedActors'][number],
  { kind: 'island' }
>['spline'];

export type WaterBrushActorCacheManifest = Readonly<{
  actorId: string;
  actorCapture:
    | Readonly<{
        kind: 'body';
        bodyGuid: string;
        bodyType: 'ocean' | 'lake' | 'river' | 'custom';
        spline: WaterBrushSplineSnapshot;
      }>
    | Readonly<{
        kind: 'island';
        sourceKey: string;
        heightOffsetM: number;
        spline: WaterBrushSplineSnapshot;
      }>;
  inputDigest: string;
  sourceInputDigest: string;
  captureProvenance: WaterBrushCaptureProvenance;
  cacheKey: string;
  textures: readonly string[];
}>;

export type WaterBrushBodySegmentMesh = Readonly<{
  segmentIndex: number;
  meshGuid: string;
  meshDigest: string;
}>;
type WaterBrushBodyCaptureBase = Readonly<{
  source: 'pack-mesh';
  sourcePayloadDigest: string;
  worldMatrixM: readonly number[];
  depthVelocityDigest: string;
}>;
export type WaterBrushBodyCaptureProvenance = WaterBrushBodyCaptureBase &
  (
    | Readonly<{ meshGuid: string; meshDigest: string; riverSegmentMeshes?: never }>
    | Readonly<{
        meshGuid?: never;
        meshDigest?: never;
        riverSegmentMeshes: readonly WaterBrushBodySegmentMesh[];
      }>
  );
export type WaterBrushIslandCaptureProvenance = Readonly<{
  source: 'island-spline';
  splineDigest: string;
  shapeMeshDigest: string;
  shapeGeneratorVersion: string;
  worldMatrixM: readonly number[];
  depthVelocityDigest: string;
}>;
export type WaterBrushCaptureProvenance =
  | WaterBrushBodyCaptureProvenance
  | WaterBrushIslandCaptureProvenance;

export type WaterBrushTerrainManifest = Readonly<{
  version: 2;
  recipeDigest: string;
  baseTerrainDigest: string;
  terrainCapture: WaterBrushRecipeAsset['terrainCapture'];
  pixelCenterMapping: Readonly<{
    originLocalXZ: readonly [number, number];
    stepLocalXZ: readonly [number, number];
    originWorldM: readonly [number, number, number];
    stepWorldXM: readonly [number, number, number];
    stepWorldZM: readonly [number, number, number];
  }>;
  textures: readonly WaterBrushTextureLayout[];
  shaderVersions: WaterBrushManifestInputs['shaderVersions'];
  actorCaches: readonly WaterBrushActorCacheManifest[];
  actorPassPlan: readonly WaterBrushActorPassPlan[];
  terrainReadbackLayout: Readonly<{
    heightTexture: string;
    weightTexturesByLayer: Readonly<Record<string, string>>;
  }>;
  initialization: WaterBrushManifestInitialization;
  shaderConstants: WaterBrushShaderConstants;
  managerDefaults: WaterBrushManagerDefaults;
  cacheKey: string;
}>;

export type WaterBrushManifestInputs = Readonly<{
  /** Content digest of the immutable base Terrain source payload. */
  baseTerrainDigest: string;
  /** Frozen Brush capture projection digest keyed by actor id. Body projection omits shapeDilationM and its derived dilatedWaterInfoMeshGuid. */
  actorInputDigests: Readonly<Record<string, string>>;
  /** Runtime-resolved identities checked against authored labels before body ordering. */
  actorIdentities: Readonly<Record<string, WaterBrushResolvedActorIdentity>>;
  /** Digests of referenced curve and texture payloads, keyed by GUID. */
  dependencyDigests: Readonly<Record<string, string>>;
  shaderVersions: Readonly<Record<string, string>>;
}>;

export type WaterBrushResolvedActorIdentity =
  | Readonly<{
      kind: 'body';
      bodyGuid: string;
      bodyType: 'ocean' | 'lake' | 'river' | 'custom';
      fullName: string;
      shapeDilationM: number;
      spline: WaterBrushSplineSnapshot;
      captureProvenance: WaterBrushBodyCaptureProvenance;
    }>
  | Readonly<{
      kind: 'island';
      sourceKey: string;
      fullName: string;
      captureProvenance: WaterBrushIslandCaptureProvenance;
    }>;

const MANAGER_DEFAULTS: WaterBrushManagerDefaults = Object.freeze({
  version: 'water-brush-defaults/2',
  canvasSegmentSizeM: 10.24,
  splineMeshExtensionM: 0,
});
const MANIFEST_INITIALIZATION: WaterBrushManifestInitialization = Object.freeze({
  heightInput: 'base-combined-result',
  weightInput: 'base-combined-result',
  velocityHeightClearM: Object.freeze([0, 0, -163.84, 1] as const),
  velocityHeightUnits: 'meters',
  jumpFloodClear: Object.freeze([0, 0, 0, 0] as const),
  jumpFloodClearMeaning: 'no edge seed',
});
const SHADER_CONSTANTS: WaterBrushShaderConstants = Object.freeze({
  falloffAngleClampDegrees: Object.freeze([1, 89] as const),
  falloffWidthMinimumM: 0.001,
  weightFalloffWidthMinimumM: 0.001,
  smoothBlendDistanceMinimumM: 0.0001,
  terracingSmoothnessInput: 'spacingM-blue-channel',
});
const CACHE_SHADER_KEYS = new Set([
  'capture',
  'detectEdges',
  'blurEdges',
  'jumpFlood',
  'cacheDistanceField',
]);
const BODY_ORDER = { ocean: 0, lake: 1, river: 2, custom: 3 } as const;
const VELOCITY_HEIGHT_CHANNELS = ['velocity-x', 'velocity-y', 'velocity-z', 'height'] as const;
const PACKED_HEIGHT_CHANNELS = [
  'packed height R',
  'packed height G',
  'packed height B',
  'packed height A',
] as const;
const JFA_CHANNELS = [
  'nearest seed U',
  'nearest seed V',
  'nearest seed Z/height',
  'current-pixel sign mask from source alpha',
] as const;

/** Exclude composite-only dilation and its derived dilated WaterInfo mesh reference. */
export function waterBrushBodyCaptureInputDigest(
  body: import('./contracts.js').WaterBodyAsset,
): string {
  const {
    shapeDilationM: _shapeDilationM,
    dilatedWaterInfoMeshGuid: _dilatedWaterInfoMeshGuid,
    ...captureBody
  } = body;
  return sha256(canonicalJson(captureBody));
}

export function waterBrushDepthVelocityDigest(spline: WaterBrushSplineSnapshot): string {
  return sha256(
    canonicalJson(
      spline.points.map(
        ({ inputKey, positionM, arriveTangentM, leaveTangentM, depthM, velocityMPerSec }) => ({
          inputKey,
          positionM,
          arriveTangentM,
          leaveTangentM,
          depthM,
          velocityMPerSec,
        }),
      ),
    ),
  );
}

export function waterBrushIslandSplineDigest(spline: WaterBrushSplineSnapshot): string {
  return sha256(canonicalJson(spline));
}

const invalid = (expected: string, detail?: unknown): WaterError => ({
  code: 'invalid-source',
  expected,
  hint: 'repair the frozen Brush recipe inputs and build the manifest again',
  ...(detail === undefined ? {} : { detail }),
});

type PublishedBrushActor = WaterBrushBodyActor | WaterBrushIslandActor;
const actorId = (actor: WaterBrushRecipeAsset['orderedActors'][number]): string =>
  typeof actor === 'string'
    ? actor
    : (actor.actorId ?? ('sourceKey' in actor ? actor.sourceKey : actor.bodyGuid));
const cacheCurveKey = (actor: PublishedBrushActor): string =>
  actor.rules?.curves.elevationCurveGuid ?? WATER_DEFAULT_BRUSH_CURVE_KEY;
const isBodyActor = (actor: PublishedBrushActor): actor is WaterBrushBodyActor =>
  actor.kind === 'body';
const isPublishedBrushActor = (
  actor: WaterBrushRecipeAsset['orderedActors'][number],
): actor is PublishedBrushActor =>
  typeof actor !== 'string' &&
  (actor.kind === 'body' ||
    (actor.rules !== undefined &&
      actor.fullName !== undefined &&
      actor.heightOffsetM !== undefined));

function validBodyCaptureProvenance(
  value: WaterBrushCaptureProvenance,
  actor: WaterBrushBodyActor,
  identity?: WaterBrushResolvedActorIdentity,
): boolean {
  if (
    value.source !== 'pack-mesh' ||
    !sha256Hex(value.sourcePayloadDigest) ||
    identity?.kind !== 'body' ||
    value.depthVelocityDigest !== waterBrushDepthVelocityDigest(identity.spline)
  )
    return false;
  if (actor.bodyType !== 'river')
    return (
      value.riverSegmentMeshes === undefined && guid(value.meshGuid) && sha256Hex(value.meshDigest)
    );
  const segmentCount = identity.spline.closed
    ? identity.spline.points.length
    : identity.spline.points.length - 1;
  return (
    value.meshGuid === undefined &&
    value.meshDigest === undefined &&
    Array.isArray(value.riverSegmentMeshes) &&
    value.riverSegmentMeshes.length === segmentCount &&
    value.riverSegmentMeshes.every(
      (mesh, index) =>
        mesh.segmentIndex === index && guid(mesh.meshGuid) && sha256Hex(mesh.meshDigest),
    ) &&
    new Set(value.riverSegmentMeshes.map((mesh) => mesh.meshGuid.toLowerCase())).size ===
      segmentCount
  );
}

function validCaptureProvenance(
  value: WaterBrushCaptureProvenance | undefined,
  actor: PublishedBrushActor,
  identity?: WaterBrushResolvedActorIdentity,
): boolean {
  if (
    value === undefined ||
    !sha256Hex(value.depthVelocityDigest) ||
    !isInvertibleAffineMatrix(value.worldMatrixM, 1e-7)
  )
    return false;
  if (actor.kind === 'body') return validBodyCaptureProvenance(value, actor, identity);
  return (
    value.source === 'island-spline' &&
    value.splineDigest === sha256(canonicalJson(actor.spline)) &&
    value.depthVelocityDigest === waterBrushDepthVelocityDigest(actor.spline) &&
    sha256Hex(value.shapeMeshDigest) &&
    trimmedText(value.shapeGeneratorVersion)
  );
}

function compareBodyActors(left: WaterBrushBodyActor, right: WaterBrushBodyActor): number {
  const groupDiff = BODY_ORDER[left.bodyType] - BODY_ORDER[right.bodyType];
  if (groupDiff !== 0) return groupDiff;
  if (left.fullName !== right.fullName) return left.fullName < right.fullName ? -1 : 1;
  const leftId = actorId(left),
    rightId = actorId(right);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function worldVector(
  matrix: readonly number[],
  x: number,
  z: number,
  translate: boolean,
): [number, number, number] {
  const w = translate ? 1 : 0;
  return [
    requireWaterValue(matrix[0]) * x +
      requireWaterValue(matrix[8]) * z +
      requireWaterValue(matrix[12]) * w,
    requireWaterValue(matrix[1]) * x +
      requireWaterValue(matrix[9]) * z +
      requireWaterValue(matrix[13]) * w,
    requireWaterValue(matrix[2]) * x +
      requireWaterValue(matrix[10]) * z +
      requireWaterValue(matrix[14]) * w,
  ];
}

function validateManifestInputs(
  recipe: WaterBrushRecipeAsset,
  inputs: WaterBrushManifestInputs,
): Result<readonly PublishedBrushActor[], WaterError> {
  for (const name of WATER_BRUSH_REQUIRED_SHADER_VERSIONS) {
    if (!trimmedText(inputs.shaderVersions[name]))
      return err(
        invalid(
          'stable non-empty versions for every Brush capture, JFA, cache, composition and readback shader',
          name,
        ),
      );
  }
  const actorIds = new Set<string>();
  const published: PublishedBrushActor[] = [];
  for (const actor of recipe.orderedActors) {
    if (!isPublishedBrushActor(actor))
      return err(invalid('typed v1 actor records before constructing Brush pass order', actor));
    const id = actorId(actor);
    if (actorIds.has(id))
      return err(invalid('globally unique stable actor identifiers before body sorting', id));
    actorIds.add(id);
    const identity = inputs.actorIdentities[id];
    const matches =
      identity !== undefined &&
      identity.kind === actor.kind &&
      identity.fullName === actor.fullName &&
      (actor.kind === 'body'
        ? identity.kind === 'body' &&
          identity.bodyGuid === actor.bodyGuid &&
          identity.bodyType === actor.bodyType &&
          nonnegative(identity.shapeDilationM)
        : identity.kind === 'island' && identity.sourceKey === actor.sourceKey) &&
      validCaptureProvenance(identity.captureProvenance, actor, identity);
    if (!matches)
      return err(
        invalid(
          'resolved actor identity and capture provenance (mesh GUID/digest, invertible pose, depth/velocity digest) match the frozen actor before body sorting',
          { actorId: id, authored: actor, resolved: identity },
        ),
      );
    published.push(actor);
  }
  for (const dependencyGuid of [...recipe.curves, ...recipe.textures]) {
    if (!sha256Hex(inputs.dependencyDigests[dependencyGuid]))
      return err(
        invalid('sha256 digest for every referenced curve/texture payload', dependencyGuid),
      );
  }
  return ok(published);
}

/** Build deterministic, RHI-independent cache/layout inputs for the Render executor. */
export function buildWaterBrushTerrainManifest(
  recipe: WaterBrushRecipeAsset,
  inputs: WaterBrushManifestInputs,
): Result<WaterBrushTerrainManifest, WaterError> {
  const checked = validateWaterAsset(recipe);
  if (!checked.ok || checked.value.kind !== 'water-brush-recipe')
    return err(
      invalid(
        'validated WaterBrushRecipe asset with frozen Terrain capture',
        checked.ok ? checked.value.kind : checked.error,
      ),
    );
  if (recipe.actorVersion !== 1 || recipe.orderedActors.some((actor) => typeof actor === 'string'))
    return err(
      invalid(
        'migrate WaterBrushRecipe v0 actors to typed v1 records before building the manifest',
      ),
    );
  const admitted = validateManifestInputs(recipe, inputs);
  if (!admitted.ok) return admitted;
  const orderedActors: readonly PublishedBrushActor[] = [
    ...admitted.value.filter(isBodyActor).sort(compareBodyActors),
    // Islands retain registration order independently of the WaterBody priority sort.
    ...admitted.value.filter((actor): actor is WaterBrushIslandActor => actor.kind === 'island'),
  ];
  const capture = recipe.terrainCapture;
  const [widthPx, heightPx] = capture.resolutionPx;
  const [minX, minZ] = capture.boundsXZ.minM;
  const [maxX, maxZ] = capture.boundsXZ.maxM;
  const stepX = (maxX - minX) / widthPx;
  const stepZ = (maxZ - minZ) / heightPx;
  const centerOriginX = minX + stepX * 0.5;
  const centerOriginZ = minZ + stepZ * 0.5;
  const mapping = {
    originLocalXZ: [centerOriginX, centerOriginZ] as const,
    stepLocalXZ: [stepX, stepZ] as const,
    originWorldM: worldVector(capture.worldMatrixM, centerOriginX, centerOriginZ, true),
    stepWorldXM: worldVector(capture.worldMatrixM, stepX, 0, false),
    stepWorldZM: worldVector(capture.worldMatrixM, 0, stepZ, false),
  };
  const jumpFloodPassCount = Math.ceil(Math.log2(Math.max(widthPx, heightPx)));
  const jfaStepOffsets = Array.from(
    { length: jumpFloodPassCount },
    (_, pass) => 2 ** (jumpFloodPassCount - pass - 1),
  );
  const tex = (
    name: string,
    format: WaterBrushTextureLayout['format'],
    channels: readonly string[],
    temporary = true,
    w = widthPx,
    h = heightPx,
  ): WaterBrushTextureLayout => ({
    name,
    widthPx: w,
    heightPx: h,
    format,
    origin: 'row-0-is-min-z',
    channels,
    temporary,
  });
  const textures: WaterBrushTextureLayout[] = [
    ...(orderedActors.some(isBodyActor)
      ? [
          tex('combined-velocity-height-a', 'rgba16float', VELOCITY_HEIGHT_CHANNELS),
          tex('combined-velocity-height-b', 'rgba16float', VELOCITY_HEIGHT_CHANNELS),
        ]
      : []),
    tex('height-ping', 'rgba8unorm', PACKED_HEIGHT_CHANNELS),
    tex('height-pong', 'rgba8unorm', PACKED_HEIGHT_CHANNELS),
    tex('terrain-output-height-m', 'r32float', ['decoded composite Terrain height in meters']),
  ];
  for (const layerName of Object.keys(capture.layerNameToIndex).sort((a, b) => a.localeCompare(b)))
    textures.push(
      tex(`weight:${layerName}:ping`, 'r8unorm', [`${layerName} weight`]),
      tex(`weight:${layerName}:pong`, 'r8unorm', [`${layerName} weight`]),
    );
  const addCurveLut = (curveKey: string) => {
    const name = `curve-lut:${curveKey}`;
    if (!textures.some((texture) => texture.name === name))
      textures.push(tex(name, 'r16float', [`CurveFloat(${curveKey}) at i/255`], false, 256, 1));
  };
  for (const curveGuid of [...recipe.curves].sort()) addCurveLut(curveGuid);

  const { actorPassPlan, weightIndices } = buildActorPassPlan(
    orderedActors,
    inputs,
    textures,
    tex,
    addCurveLut,
    jumpFloodPassCount,
    jfaStepOffsets,
  );

  const terrainReadbackLayout = Object.freeze({
    heightTexture: 'terrain-output-height-m',
    weightTexturesByLayer: Object.freeze(
      Object.fromEntries(
        Object.keys(capture.layerNameToIndex)
          .sort()
          .map((layerName) => [
            layerName,
            `weight:${layerName}:${(weightIndices.get(layerName) ?? 0) % 2 === 1 ? 'pong' : 'ping'}`,
          ]),
      ),
    ),
  });
  if (
    orderedActors.some((actor) => cacheCurveKey(actor) === WATER_DEFAULT_BRUSH_CURVE_KEY) &&
    inputs.dependencyDigests[WATER_DEFAULT_BRUSH_CURVE_KEY] !== WATER_DEFAULT_BRUSH_CURVE_SHA256
  )
    return err(
      invalid('SHA-256 digest of the built-in default elevation curve R16F samples', {
        expected: WATER_DEFAULT_BRUSH_CURVE_SHA256,
        actual: inputs.dependencyDigests[WATER_DEFAULT_BRUSH_CURVE_KEY],
      }),
    );
  const cacheShaderVersions = Object.fromEntries(
    Object.entries(inputs.shaderVersions)
      .filter(([name]) => CACHE_SHADER_KEYS.has(name))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const actorCaches = buildActorCaches(
    orderedActors,
    actorPassPlan,
    capture,
    inputs,
    cacheShaderVersions,
  );
  if (!actorCaches.ok) return actorCaches;
  if (!sha256Hex(inputs.baseTerrainDigest))
    return err(
      invalid('sha256 digest of the frozen base Terrain source', inputs.baseTerrainDigest),
    );
  const recipeDigest = sha256(canonicalJson({ ...recipe, orderedActors }));
  const cacheKey = sha256(
    canonicalJson({
      version: 2,
      recipeDigest,
      baseTerrainDigest: inputs.baseTerrainDigest,
      capture,
      actorCaches: actorCaches.value.map(({ actorId: id, cacheKey: key }) => [id, key]),
      actorPassPlan,
      terrainReadbackLayout,
      dependencyDigests: Object.fromEntries(
        [...recipe.curves, ...recipe.textures]
          .sort()
          .map((dependencyGuid) => [dependencyGuid, inputs.dependencyDigests[dependencyGuid]]),
      ),
      textures,
      initialization: MANIFEST_INITIALIZATION,
      shaderConstants: SHADER_CONSTANTS,
      managerDefaults: MANAGER_DEFAULTS,
      shaderVersions: inputs.shaderVersions,
    }),
  );
  return ok(
    Object.freeze({
      version: 2,
      recipeDigest,
      baseTerrainDigest: inputs.baseTerrainDigest,
      terrainCapture: capture,
      pixelCenterMapping: mapping,
      textures: Object.freeze(textures),
      shaderVersions: inputs.shaderVersions,
      actorCaches: Object.freeze(actorCaches.value),
      actorPassPlan: Object.freeze(actorPassPlan),
      terrainReadbackLayout,
      initialization: MANIFEST_INITIALIZATION,
      shaderConstants: SHADER_CONSTANTS,
      managerDefaults: MANAGER_DEFAULTS,
      cacheKey,
    }),
  );
}

function buildActorPassPlan(
  orderedActors: readonly PublishedBrushActor[],
  inputs: WaterBrushManifestInputs,
  textures: WaterBrushTextureLayout[],
  tex: (
    name: string,
    format: WaterBrushTextureLayout['format'],
    channels: readonly string[],
    temporary?: boolean,
  ) => WaterBrushTextureLayout,
  addCurveLut: (curveKey: string) => void,
  jumpFloodPassCount: number,
  jfaStepOffsets: readonly number[],
) {
  const actorPassPlan: WaterBrushActorPassPlan[] = [];
  const weightIndices = new Map<string, number>();
  let heightIndex = 0;
  let velocityHeightIndex = 0;
  for (const actor of orderedActors) {
    const id = actorId(actor);
    const bodyActor = isBodyActor(actor);
    const blurPassCount = actor.rules.blurring.enabled
      ? Math.min(actor.rules.blurring.radiusPx, 9)
      : 0;
    const executedPassCount = jumpFloodPassCount + blurPassCount;
    const cachePassIndex = jumpFloodPassCount + actor.rules.blurring.radiusPx;
    const executedFinalTarget = executedPassCount % 2 === 0 ? 'jump-flood-a' : 'jump-flood-b';
    const cacheSelectedTarget = cachePassIndex % 2 === 0 ? 'jump-flood-a' : 'jump-flood-b';
    const weightPasses = actor.rules.weightSettings.map(({ layerName }) => {
      const index = weightIndices.get(layerName) ?? 0;
      weightIndices.set(layerName, index + 1);
      return {
        layerName,
        read: `weight:${layerName}:${index % 2 === 0 ? 'ping' : 'pong'}`,
        write: `weight:${layerName}:${index % 2 === 0 ? 'pong' : 'ping'}`,
      };
    });
    textures.push(
      tex(`actor:${id}:depth-and-shape`, 'rg32float', ['depth and shape R', 'depth and shape G']),
      tex(`actor:${id}:water-depth-and-velocity`, 'rgba32float', [
        'water depth and velocity R',
        'water depth and velocity G',
        'water depth and velocity B',
        'water depth and velocity A',
      ]),
      tex(`actor:${id}:jump-flood-a`, 'rgba32float', JFA_CHANNELS),
      tex(`actor:${id}:jump-flood-b`, 'rgba32float', JFA_CHANNELS),
      tex(
        `actor:${id}:distance-height-depth-velocity`,
        bodyActor ? (actor.bodyType === 'river' ? 'rgba32float' : 'rgba16float') : 'rg16float',
        bodyActor ? ['RGBA body brush cache'] : ['RG island brush cache'],
        false,
      ),
    );
    addCurveLut(cacheCurveKey(actor));
    actorPassPlan.push({
      actorId: id,
      blurPassCount,
      jumpFloodPassCount,
      jfaStepOffsets,
      jumpFloodExecutedFinalTarget: executedFinalTarget,
      jumpFloodCacheSelectedTarget: cacheSelectedTarget,
      jumpFloodCachePassIndex: cachePassIndex,
      jumpFloodCacheParity: (cachePassIndex % 2) as 0 | 1,
      jumpFloodCacheTarget: cacheSelectedTarget,
      heightRead: heightIndex % 2 === 0 ? 'height-ping' : 'height-pong',
      heightWrite: heightIndex % 2 === 0 ? 'height-pong' : 'height-ping',
      ...(bodyActor
        ? {
            velocityHeightRead:
              velocityHeightIndex % 2 === 0
                ? ('combined-velocity-height-a' as const)
                : ('combined-velocity-height-b' as const),
            velocityHeightWrite:
              velocityHeightIndex % 2 === 0
                ? ('combined-velocity-height-b' as const)
                : ('combined-velocity-height-a' as const),
            bodyComposite: {
              canvasSegmentSizeM: MANAGER_DEFAULTS.canvasSegmentSizeM,
              splineMeshExtensionM: MANAGER_DEFAULTS.splineMeshExtensionM,
              shapeDilationM:
                inputs.actorIdentities[id]?.kind === 'body'
                  ? requireWaterValue(inputs.actorIdentities[id]).shapeDilationM
                  : WATER_BODY_DEFAULT_SHAPE_DILATION_M,
            },
          }
        : {}),
      weightPasses,
      heightBlend: actor.rules.blend.type,
      weightLayerNames: actor.rules.weightSettings.map((setting) => setting.layerName),
    });
    heightIndex++;
    if (bodyActor) velocityHeightIndex++;
  }
  return { actorPassPlan, weightIndices };
}

function buildActorCaches(
  orderedActors: readonly PublishedBrushActor[],
  actorPassPlan: readonly WaterBrushActorPassPlan[],
  capture: WaterBrushRecipeAsset['terrainCapture'],
  inputs: WaterBrushManifestInputs,
  cacheShaderVersions: Readonly<Record<string, string>>,
): Result<readonly WaterBrushActorCacheManifest[], WaterError> {
  const actorCaches: WaterBrushActorCacheManifest[] = [];
  for (const actor of orderedActors) {
    const id = actorId(actor);
    const digest = inputs.actorInputDigests[id];
    if (!sha256Hex(digest)) return err(invalid('sha256 digest for every frozen actor input', id));
    const curveKey = cacheCurveKey(actor);
    const curveDigest = inputs.dependencyDigests[curveKey];
    if (!sha256Hex(curveDigest))
      return err(
        invalid('sha256 digest for the curve LUT bound to CacheDistanceField', {
          actorId: id,
          curveKey,
        }),
      );
    const identity = requireWaterValue(inputs.actorIdentities[id]);
    const actorCapture: WaterBrushActorCacheManifest['actorCapture'] =
      actor.kind === 'body'
        ? {
            kind: 'body',
            bodyGuid: actor.bodyGuid,
            bodyType: actor.bodyType,
            spline: requireWaterValue(identity.kind === 'body' ? identity : undefined).spline,
          }
        : {
            kind: 'island',
            sourceKey: actor.sourceKey,
            heightOffsetM: actor.heightOffsetM,
            spline: actor.spline,
          };
    const resolvedIdentity =
      identity.kind === 'body'
        ? {
            kind: identity.kind,
            bodyGuid: identity.bodyGuid,
            bodyType: identity.bodyType,
            fullName: identity.fullName,
          }
        : { kind: identity.kind, sourceKey: identity.sourceKey, fullName: identity.fullName };
    const { captureProvenance } = identity;
    const cacheCaptureProvenance =
      captureProvenance.source === 'pack-mesh'
        ? (({ sourcePayloadDigest: _ignored, ...rest }) => rest)(captureProvenance)
        : captureProvenance;
    const actorInputDigest = sha256(
      canonicalJson({
        sourceInputDigest: digest,
        actorCapture,
        resolvedIdentity,
        captureProvenance: cacheCaptureProvenance,
      }),
    );
    const input = {
      actorId: id,
      actorCapture,
      resolvedIdentity,
      captureProvenance: cacheCaptureProvenance,
      inputDigest: actorInputDigest,
      terrainCapture: capture,
      managerDefaults: MANAGER_DEFAULTS,
      cacheMaterialInputs: {
        jumpFloodCacheSelectedTarget: actorPassPlan.find((pass) => pass.actorId === id)
          ?.jumpFloodCacheSelectedTarget,
        useBlur: actor.rules.blurring.enabled,
        blurRadiusPx: actor.rules.blurring.radiusPx,
        invert: actor.kind === 'body' && actor.bodyType === 'ocean',
        useMeshDepth: actor.kind === 'body' && actor.bodyType === 'river',
        curlNoise: actor.rules.curlNoise,
        zOffsetM: actor.rules.falloff.zOffsetM,
        curves: actor.rules.curves,
        curveKey,
        curveDigest,
      },
      shaderVersions: cacheShaderVersions,
      layoutVersion: 1,
    };
    actorCaches.push({
      actorId: id,
      actorCapture,
      inputDigest: actorInputDigest,
      sourceInputDigest: digest,
      captureProvenance,
      cacheKey: sha256(canonicalJson(input)),
      textures: [
        `actor:${id}:depth-and-shape`,
        `actor:${id}:water-depth-and-velocity`,
        `actor:${id}:jump-flood-a`,
        `actor:${id}:jump-flood-b`,
        `actor:${id}:distance-height-depth-velocity`,
      ],
    });
  }
  return ok(actorCaches);
}
