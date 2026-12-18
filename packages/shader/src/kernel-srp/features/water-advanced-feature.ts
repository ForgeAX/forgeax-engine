// Underwater View, Meniscus & Analytic Wave-Hessian Caustics KernelRenderFeature on KernelRenderGraph.
// Directly consumes single-authority `WATER_UNDERWATER_WGSL` and `WATER_UNDERWATER_MSAA_WGSL`
// from `@forgeax/engine-shader` (zero inline WGSL):
//   - Underwater Beer-Lambert depth absorption, fog & Schlick phase in-scattering (Reverse-Z sky <= 0.0)
//   - Waterline meniscus wet band (`waterlineBandCoverage`) when camera straddles the wave surface
//   - A12 analytic wave-Hessian caustic focusing (`det(I + depth * (1 - 1/1.33) * H)`)
//   - UE 5.8 `WaterSubsystem.cpp:951-965` 3D OBB exclusion volume drydock suppression
// Primary above-water surface optics & foam belong strictly to Single-Layer Water (`single-layer-water.wgsl`).

import { WATER_UNDERWATER_MSAA_WGSL, WATER_UNDERWATER_WGSL } from '../../embedded-wgsl.js';
import type {
  KernelAssetApi,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../pipeline-types.js';

/** Canonical WGSL module path in `@forgeax/engine-shader` serving as underwater post-process authority. */
export const WATER_UNDERWATER_SHADER_AUTHORITY = 'forgeax_material::water_underwater' as const;

/** Bodies one frame can resolve; further bodies are reported by the owner that publishes them. */
export const MAX_WATER_ADVANCED_BODIES = 8;
/** Waves of a body the pass evaluates: the largest of those its surface is drawn with. */
export const MAX_WATER_ADVANCED_WAVES = 4;
/** Numbers per wave in `WaterAdvancedBody.waves`. */
export const WATER_ADVANCED_WAVE_FLOATS = 5;
/** Active 3D OBB exclusion slots evaluated by the underwater post-process pass. */
export const MAX_WATER_ADVANCED_EXCLUSION_OBBS = 4;

// bounds_xz (4) + surface (4) + flow (4) + two vec4 per wave (4 * 8 = 32) = 44 floats (176 B).
const BODY_FLOATS = 12 + MAX_WATER_ADVANCED_WAVES * 8;
// inv_view_proj (16) + 8 vec4 optical header rows (32) = 48 floats (192 B).
const BODIES_OFFSET = 48;
// row0 (4) + row1 (4) + row2 (4) + meta (4) = 16 floats (64 B).
const EXCLUSION_FLOATS = 16;
const EXCLUSIONS_OFFSET = BODIES_OFFSET + MAX_WATER_ADVANCED_BODIES * BODY_FLOATS;
/** Exact uniform block size in floats (464 floats = 1856 bytes, 16-byte aligned). */
export const WATER_ADVANCED_UBO_FLOATS =
  EXCLUSIONS_OFFSET + MAX_WATER_ADVANCED_EXCLUSION_OBBS * EXCLUSION_FLOATS;
export const WATER_ADVANCED_UBO_BYTES = WATER_ADVANCED_UBO_FLOATS * 4;

const DEFAULT_ABSORPTION_PER_M: readonly [number, number, number] = [1 / 3, 1 / 15, 2 / 75];
const DEFAULT_SCATTER_COLOR: readonly [number, number, number] = [0.045, 0.24, 0.36];
const DEFAULT_AMBIENT_COLOR: readonly [number, number, number] = [0.025, 0.1, 0.1875];
const DEFAULT_BAND_COLOR: readonly [number, number, number] = [0.298, 0.506, 0.634];
const DEFAULT_SUN_DIRECTION: readonly [number, number, number] = [0.35, 0.8, 0.45];

const SCENE_EXCLUSIONS_BY_ASSETS = new WeakMap<
  KernelAssetApi,
  readonly WaterAdvancedExclusionVolume[]
>();

export interface WaterAdvancedKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly passName?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface WaterAdvancedBody {
  /** Surface level in world meters. */
  readonly level: number;
  /** Sets the width of the shore foam band. */
  readonly waveAmplitude: number;
  readonly boundsMinXZ: readonly [number, number];
  readonly boundsMaxXZ: readonly [number, number];
  /**
   * The largest waves the body's surface is drawn with, `WATER_ADVANCED_WAVE_FLOATS` numbers
   * each: direction x, z, amplitude m, wavenumber 1/m, angular speed 1/s. They place the
   * waterline and focus the caustics. Absent: a flat surface.
   */
  readonly waves?: ArrayLike<number> | undefined;
  /** Waves held in `waves`, at most `MAX_WATER_ADVANCED_WAVES`. */
  readonly waveCount?: number | undefined;
  /** Mean flow velocity in XZ, m/s; it carries the caustic ripple pattern. */
  readonly flowXZ?: readonly [number, number] | undefined;
  /** Optional camera immersion depth in meters from `WaterViewState`. */
  readonly immersionDepthM?: number | undefined;
}

export interface WaterAdvancedExclusionVolume {
  /** Prepacked 3x4 inverse-affine OBB rows (12 floats: `|row_i · [worldPos, 1]| <= 1` inside OBB). */
  readonly affineRows?: ArrayLike<number> | undefined;
  /** Optional transform + box definition when `affineRows` is not prepacked. */
  readonly worldMatrixM?: ArrayLike<number> | undefined;
  readonly centerM?: readonly [number, number, number] | undefined;
  readonly halfExtentsM?: readonly [number, number, number] | undefined;
  /** Optional world-space AABB `[minX, minY, minZ, maxX, maxY, maxZ]` for fast body overlap culling. */
  readonly worldAabb?: readonly [number, number, number, number, number, number] | undefined;
  /** Bitmask of excluded `params.bodies` indices (bits `0..7`). Defaults to all matching bodies (`0xff`). */
  readonly bodyMask?: number | undefined;
  /** Optional applicability predicate matching ECS body properties when `bodyMask` is not fixed. */
  readonly excludesBody?: ((body: WaterAdvancedBody, bodyIndex: number) => boolean) | undefined;
}

export interface WaterAdvancedRuntimeParams {
  readonly active: boolean;
  /** Overlap order: the first body whose bounds contain a point owns it. */
  readonly bodies: readonly WaterAdvancedBody[];
  /** Optional active 3D OBB exclusion volumes (drydocks, tunnels, hulls). */
  readonly exclusionVolumes?: readonly WaterAdvancedExclusionVolume[] | undefined;
  readonly absorptionRgb?: readonly [number, number, number] | undefined;
  readonly scatterColor?: readonly [number, number, number] | undefined;
  readonly ambientColor?: readonly [number, number, number] | undefined;
  readonly fogPerM?: number | undefined;
  readonly bandColor?: readonly [number, number, number] | undefined;
  readonly blendWeight?: number | undefined;
  readonly wetRadiusM?: number | undefined;
  readonly wetHardness?: number | undefined;
  readonly nearPlaneM?: number | undefined;
  readonly wetAlphaM?: number | undefined;
  readonly causticsIntensity?: number | undefined;
  readonly foamIntensity?: number | undefined;
  readonly meniscusBand?: number | undefined;
  readonly phaseG?: number | undefined;
  readonly maximumDistanceM?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly aboveWaterSurfaceHandled?: boolean | undefined;
}

export interface WaterAdvancedKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: WaterAdvancedRuntimeParams): void;
  dispose(): void;
}

/** Publishes world `WaterExclusionVolume` OBBs for an asset device context (zero-copy WeakMap). */
export function setWaterAdvancedSceneExclusions(
  assets: KernelAssetApi,
  exclusions: readonly WaterAdvancedExclusionVolume[],
): void {
  if (exclusions.length === 0) {
    SCENE_EXCLUSIONS_BY_ASSETS.delete(assets);
    return;
  }
  SCENE_EXCLUSIONS_BY_ASSETS.set(assets, exclusions);
}

/** Reads published world `WaterExclusionVolume` OBBs for an asset device context. */
export function getWaterAdvancedSceneExclusions(
  assets: KernelAssetApi,
): readonly WaterAdvancedExclusionVolume[] | undefined {
  return SCENE_EXCLUSIONS_BY_ASSETS.get(assets);
}

function packObbAffineRowsInto(
  out: Float32Array,
  matrix: ArrayLike<number>,
  centerM: readonly [number, number, number],
  halfExtentsM: readonly [number, number, number],
): boolean {
  const [halfX, halfY, halfZ] = halfExtentsM;
  if (matrix.length < 16 || !(halfX > 1e-6 && halfY > 1e-6 && halfZ > 1e-6)) return false;
  const a00 = Number(matrix[0]) * halfX;
  const a10 = Number(matrix[1]) * halfX;
  const a20 = Number(matrix[2]) * halfX;
  const a01 = Number(matrix[4]) * halfY;
  const a11 = Number(matrix[5]) * halfY;
  const a21 = Number(matrix[6]) * halfY;
  const a02 = Number(matrix[8]) * halfZ;
  const a12 = Number(matrix[9]) * halfZ;
  const a22 = Number(matrix[10]) * halfZ;
  const c00 = a11 * a22 - a21 * a12;
  const c01 = a21 * a02 - a01 * a22;
  const c02 = a01 * a12 - a11 * a02;
  const det = a00 * c00 + a10 * c01 + a20 * c02;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return false;

  const invDet = 1 / det;
  const c10 = a20 * a12 - a10 * a22;
  const c11 = a00 * a22 - a20 * a02;
  const c12 = a10 * a02 - a00 * a12;
  const c20 = a10 * a21 - a20 * a11;
  const c21 = a20 * a01 - a00 * a21;
  const c22 = a00 * a11 - a10 * a01;
  const ox =
    Number(matrix[0]) * centerM[0] +
    Number(matrix[4]) * centerM[1] +
    Number(matrix[8]) * centerM[2] +
    Number(matrix[12]);
  const oy =
    Number(matrix[1]) * centerM[0] +
    Number(matrix[5]) * centerM[1] +
    Number(matrix[9]) * centerM[2] +
    Number(matrix[13]);
  const oz =
    Number(matrix[2]) * centerM[0] +
    Number(matrix[6]) * centerM[1] +
    Number(matrix[10]) * centerM[2] +
    Number(matrix[14]);
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) return false;

  out[0] = c00 * invDet;
  out[1] = c01 * invDet;
  out[2] = c02 * invDet;
  out[3] = -(c00 * ox + c01 * oy + c02 * oz) * invDet;
  out[4] = c10 * invDet;
  out[5] = c11 * invDet;
  out[6] = c12 * invDet;
  out[7] = -(c10 * ox + c11 * oy + c12 * oz) * invDet;
  out[8] = c20 * invDet;
  out[9] = c21 * invDet;
  out[10] = c22 * invDet;
  out[11] = -(c20 * ox + c21 * oy + c22 * oz) * invDet;
  return true;
}

function resolveExclusionRows(
  volume: WaterAdvancedExclusionVolume,
  rowScratch: Float32Array,
): ArrayLike<number> | undefined {
  const prepacked = volume.affineRows;
  if (prepacked !== undefined && prepacked.length >= 12) {
    const r0Sq = Number(prepacked[0]) ** 2 + Number(prepacked[1]) ** 2 + Number(prepacked[2]) ** 2;
    return r0Sq > 1e-12 ? prepacked : undefined;
  }
  if (volume.worldMatrixM && volume.centerM && volume.halfExtentsM) {
    return packObbAffineRowsInto(
      rowScratch,
      volume.worldMatrixM,
      volume.centerM,
      volume.halfExtentsM,
    )
      ? rowScratch
      : undefined;
  }
  return undefined;
}

function computeNormalizedObbDistanceMetric(
  rows: ArrayLike<number>,
  camPos: readonly [number, number, number],
): number {
  const [cx, cy, cz] = camPos;
  const q0 = Math.abs(
    Number(rows[0]) * cx + Number(rows[1]) * cy + Number(rows[2]) * cz + Number(rows[3]),
  );
  const q1 = Math.abs(
    Number(rows[4]) * cx + Number(rows[5]) * cy + Number(rows[6]) * cz + Number(rows[7]),
  );
  const q2 = Math.abs(
    Number(rows[8]) * cx + Number(rows[9]) * cy + Number(rows[10]) * cz + Number(rows[11]),
  );
  const maxQ = Math.max(q0, q1, q2);
  if (maxQ <= 1) return maxQ - 1;
  const dx =
    Math.max(0, q0 - 1) / (Math.hypot(Number(rows[0]), Number(rows[1]), Number(rows[2])) || 1);
  const dy =
    Math.max(0, q1 - 1) / (Math.hypot(Number(rows[4]), Number(rows[5]), Number(rows[6])) || 1);
  const dz =
    Math.max(0, q2 - 1) / (Math.hypot(Number(rows[8]), Number(rows[9]), Number(rows[10])) || 1);
  return dx * dx + dy * dy + dz * dz;
}

function resolveExclusionBodyMask(
  volume: WaterAdvancedExclusionVolume,
  bodies: readonly WaterAdvancedBody[],
  bodyCount: number,
): number {
  const baseMask = volume.bodyMask ?? 0xff;
  let mask = 0;
  for (let i = 0; i < bodyCount; i++) {
    if ((baseMask & (1 << i)) === 0) continue;
    const body = bodies[i] as WaterAdvancedBody;
    const aabb = volume.worldAabb;
    if (aabb !== undefined) {
      const maxSurfaceY = body.level + Math.max(body.waveAmplitude * 4, 2);
      if (
        aabb[3] < body.boundsMinXZ[0] ||
        aabb[0] > body.boundsMaxXZ[0] ||
        aabb[5] < body.boundsMinXZ[1] ||
        aabb[2] > body.boundsMaxXZ[1] ||
        aabb[1] > maxSurfaceY
      ) {
        continue;
      }
    }
    if (volume.excludesBody !== undefined && !volume.excludesBody(body, i)) continue;
    mask |= 1 << i;
  }
  return mask;
}

/**
 * Selects up to 4 (`MAX_WATER_ADVANCED_EXCLUSION_OBBS`) 3D OBB exclusion volumes ranked by camera
 * distance and writes them directly into the UBO exclusion slots (UE 5.8 `WaterSubsystem.cpp:951-965`),
 * with zero per-frame allocations and zero intermediate staging buffers.
 */
function writeWaterAdvancedExclusions(
  uboF32: Float32Array,
  uboU32: Uint32Array,
  bodies: readonly WaterAdvancedBody[],
  bodyCount: number,
  camPos: readonly [number, number, number],
  exclusions: readonly WaterAdvancedExclusionVolume[] | undefined,
  rowScratch: Float32Array,
  topDistances: Float64Array,
): void {
  uboF32.fill(0, EXCLUSIONS_OFFSET, WATER_ADVANCED_UBO_FLOATS);
  if (!exclusions || exclusions.length === 0 || bodyCount === 0) return;

  let selectedCount = 0;
  for (let idx = 0; idx < exclusions.length; idx++) {
    const volume = exclusions[idx] as WaterAdvancedExclusionVolume;
    const mask = resolveExclusionBodyMask(volume, bodies, bodyCount);
    if (mask === 0) continue;
    const rows = resolveExclusionRows(volume, rowScratch);
    if (rows === undefined) continue;
    const dist = computeNormalizedObbDistanceMetric(rows, camPos);

    let insertAt = selectedCount;
    if (selectedCount === MAX_WATER_ADVANCED_EXCLUSION_OBBS) {
      if (dist >= Number(topDistances[MAX_WATER_ADVANCED_EXCLUSION_OBBS - 1])) continue;
      insertAt = MAX_WATER_ADVANCED_EXCLUSION_OBBS - 1;
    } else {
      selectedCount++;
    }
    while (insertAt > 0 && dist < Number(topDistances[insertAt - 1])) {
      topDistances[insertAt] = Number(topDistances[insertAt - 1]);
      const srcBase = EXCLUSIONS_OFFSET + (insertAt - 1) * EXCLUSION_FLOATS;
      const dstBase = EXCLUSIONS_OFFSET + insertAt * EXCLUSION_FLOATS;
      uboU32.copyWithin(dstBase, srcBase, srcBase + EXCLUSION_FLOATS);
      insertAt--;
    }
    topDistances[insertAt] = dist;
    const slotBase = EXCLUSIONS_OFFSET + insertAt * EXCLUSION_FLOATS;
    for (let k = 0; k < 12; k++) {
      uboF32[slotBase + k] = Number(rows[k]);
    }
    uboU32[slotBase + 12] = mask >>> 0;
  }
}

/** Packs the bodies and their wave trains into the uniform block; returns the body count. */
function writeWaterAdvancedBodies(
  uboF32: Float32Array,
  bodies: readonly WaterAdvancedBody[],
): number {
  const bodyCount = Math.min(bodies.length, MAX_WATER_ADVANCED_BODIES);
  for (let index = 0; index < bodyCount; index++) {
    const body = bodies[index] as WaterAdvancedBody;
    const at = BODIES_OFFSET + index * BODY_FLOATS;
    const waveCount =
      body.waves === undefined
        ? 0
        : Math.max(0, Math.min(MAX_WATER_ADVANCED_WAVES, Math.trunc(body.waveCount ?? 0)));
    uboF32[at] = body.boundsMinXZ[0];
    uboF32[at + 1] = body.boundsMinXZ[1];
    uboF32[at + 2] = body.boundsMaxXZ[0];
    uboF32[at + 3] = body.boundsMaxXZ[1];
    uboF32[at + 4] = body.level;
    uboF32[at + 5] = body.waveAmplitude;
    uboF32[at + 6] = waveCount;
    uboF32[at + 7] = body.immersionDepthM ?? 0;
    uboF32.fill(0, at + 8, at + BODY_FLOATS);
    uboF32[at + 8] = body.flowXZ?.[0] ?? 0;
    uboF32[at + 9] = body.flowXZ?.[1] ?? 0;
    if (body.waves !== undefined) {
      for (let wave = 0; wave < waveCount; wave++) {
        const from = wave * WATER_ADVANCED_WAVE_FLOATS;
        const to = at + 12 + wave * 8;
        for (let k = 0; k < WATER_ADVANCED_WAVE_FLOATS; k++) {
          uboF32[to + k] = body.waves[from + k] ?? 0;
        }
      }
    }
  }
  return bodyCount;
}

function writeVec3W(
  out: Float32Array,
  offset: number,
  rgb: readonly [number, number, number],
  w: number,
): void {
  out[offset] = rgb[0];
  out[offset + 1] = rgb[1];
  out[offset + 2] = rgb[2];
  out[offset + 3] = w;
}

function writeWaterUnderwaterMediumColors(
  uboF32: Float32Array,
  elapsedSeconds: number,
  params: WaterAdvancedRuntimeParams,
  preExposure = 1.0,
): void {
  const safePreExp = Number.isFinite(preExposure) && preExposure > 0 ? preExposure : 1.0;
  const scatter = params.scatterColor;
  const bandColor: readonly [number, number, number] =
    params.bandColor ??
    (scatter === undefined
      ? DEFAULT_BAND_COLOR
      : [scatter[0] * 1.6 + 0.25, scatter[1] * 1.6 + 0.25, scatter[2] * 1.6 + 0.25]);
  const scat = scatter ?? DEFAULT_SCATTER_COLOR;
  const amb = params.ambientColor ?? scatter ?? DEFAULT_AMBIENT_COLOR;

  writeVec3W(uboF32, 20, params.absorptionRgb ?? DEFAULT_ABSORPTION_PER_M, elapsedSeconds);
  writeVec3W(
    uboF32,
    24,
    [scat[0] * safePreExp, scat[1] * safePreExp, scat[2] * safePreExp],
    (params.causticsIntensity ?? 0.65) * safePreExp,
  );
  writeVec3W(
    uboF32,
    28,
    [amb[0] * safePreExp, amb[1] * safePreExp, amb[2] * safePreExp],
    params.fogPerM ?? 0.0,
  );
  writeVec3W(
    uboF32,
    32,
    [bandColor[0] * safePreExp, bandColor[1] * safePreExp, bandColor[2] * safePreExp],
    params.blendWeight ?? 1.0,
  );
}

function writeWaterUnderwaterOpticsHeader(
  uboF32: Float32Array,
  elapsedSeconds: number,
  bodyCount: number,
  params: WaterAdvancedRuntimeParams,
  preExposure = 1.0,
): void {
  writeWaterUnderwaterMediumColors(uboF32, elapsedSeconds, params, preExposure);
  uboF32[36] = params.foamIntensity ?? 0.55;
  uboF32[37] = params.phaseG ?? 0.2;
  uboF32[38] = params.maximumDistanceM ?? 80.0;
  uboF32[39] = params.meniscusBand ?? 0.12;
  uboF32[40] = params.wetRadiusM ?? 0.022;
  uboF32[41] = params.wetHardness ?? 0.35;
  uboF32[42] = params.nearPlaneM ?? 0.1;
  uboF32[43] = params.wetAlphaM ?? 0.002;

  const sun = params.sunDirection ?? DEFAULT_SUN_DIRECTION;
  const sunLength = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  const activeMode = params.aboveWaterSurfaceHandled === true ? 2.0 : 1.0;
  uboF32[44] = sun[0] / sunLength;
  uboF32[45] = sun[1] / sunLength;
  uboF32[46] = sun[2] / sunLength;
  uboF32[47] = !params.active || bodyCount === 0 ? 0.0 : activeMode;
}

/**
 * Creates the Underwater View, Meniscus & Analytic Wave-Hessian Caustics `KernelRenderFeature`
 * on `KernelRenderGraph`, compiling `WATER_UNDERWATER_WGSL` directly from `@forgeax/engine-shader`.
 * Lazily compiles `WATER_UNDERWATER_MSAA_WGSL` so WebGL2/GLES init never compiles `texture_depth_multisampled_2d`.
 */
export function createWaterAdvancedKernelFeature(
  assets: KernelAssetApi,
  options: WaterAdvancedKernelFeatureOptions = {},
): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
  const defaultHdrFormat = options.hdrFormat ?? 'rgba16float';
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const featureName = options.name ?? 'kernel.water-advanced';
  const passName = options.passName ?? `${featureName}.optics`;

  const shaders = new Map<string, ShaderProgramId>();
  const msaaAttempted = new Set<string>();

  const registerVariant = (
    colorFormat: GPUTextureFormat,
    msaaDepth: boolean,
  ): Result<ShaderProgramId, KernelError> => {
    const key = `${colorFormat}:${msaaDepth ? '4x' : '1x'}`;
    const cached = shaders.get(key);
    if (cached !== undefined) return ok(cached);
    const registered = assets.registerShaderProgram({
      code: msaaDepth ? WATER_UNDERWATER_MSAA_WGSL : WATER_UNDERWATER_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      label: `${featureName}.pass${msaaDepth ? '.msaa' : ''}.${colorFormat}`,
    });
    if (registered.ok) {
      shaders.set(key, registered.value);
    }
    return registered;
  };

  const baseShaderRes = registerVariant(defaultHdrFormat, false);
  if (!baseShaderRes.ok) return baseShaderRes;
  const fallbackShader = baseShaderRes.value;

  const resolvePassShader = (
    colorFormat: GPUTextureFormat,
    depthIsMsaa: boolean,
    supportsScene4Bgl: boolean,
  ): ShaderProgramId => {
    const singleShader = shaders.get(`${colorFormat}:1x`) ?? fallbackShader;
    if (!depthIsMsaa || !allowMsaaDepth || !supportsScene4Bgl) return singleShader;
    const msaaKey = `${colorFormat}:4x`;
    const cachedMsaa = shaders.get(msaaKey);
    if (cachedMsaa !== undefined) return cachedMsaa;
    if (!msaaAttempted.has(msaaKey)) {
      msaaAttempted.add(msaaKey);
      const registered = registerVariant(colorFormat, true);
      if (registered.ok) return registered.value;
    }
    return singleShader;
  };

  const uboF32 = new Float32Array(WATER_ADVANCED_UBO_FLOATS);
  const uboU32 = new Uint32Array(uboF32.buffer);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const rowScratch = new Float32Array(12);
  const topDistances = new Float64Array(MAX_WATER_ADVANCED_EXCLUSION_OBBS);

  let params: WaterAdvancedRuntimeParams = { active: false, bodies: [] };

  const effectiveStage = options.stage ?? 'after-transparent';
  const isPostStage = effectiveStage === 'post' || effectiveStage === 'after-tonemap';
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: effectiveStage,
    ...(isPostStage
      ? {}
      : {
          after: ['kernel.oit', 'kernel.vfx'],
          before: [
            'kernel.volumetric-fog',
            'kernel.depth-of-field',
            'standard-light-shafts',
            'kernel.debug-draw',
          ],
        }),
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const depthSource = resolved1x ?? targets.sceneDepth;
      if (depthSource === undefined) return ok(undefined);
      const depthIsResolved1x = resolved1x !== undefined;
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const targetHdrFormat: GPUTextureFormat = isPostStage
        ? (srcColor.format ?? options.hdrFormat ?? 'rgba8unorm')
        : ((targets as { readonly hdrFormat?: GPUTextureFormat | undefined }).hdrFormat ??
          srcColor.format ??
          options.hdrFormat ??
          'rgba16float');
      const ensure1x = registerVariant(targetHdrFormat, false);
      if (!ensure1x.ok) return ensure1x;

      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: targetHdrFormat });
      if (!outRes.ok) return outRes;

      const effectivePassName =
        options.passName ??
        (targets.extras?.['water-underwater'] !== undefined
          ? 'underwater-cooked-post-process'
          : passName);

      let bgId: BindingSetId | 0 = 0;
      const passRes = builder.addRasterPass(effectivePassName, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          uboF32.set(invVpScratch, 0);
          const bodyCount = writeWaterAdvancedBodies(uboF32, params.bodies);
          writeVec3W(uboF32, 16, frame.camera.position, bodyCount);
          writeWaterUnderwaterOpticsHeader(
            uboF32,
            frame.elapsedSeconds ?? 0,
            bodyCount,
            params,
            isPostStage ? 1.0 : (frame.preExposure ?? 1.0),
          );
          writeWaterAdvancedExclusions(
            uboF32,
            uboU32,
            params.bodies,
            bodyCount,
            frame.camera.position,
            params.exclusionVolumes ?? getWaterAdvancedSceneExclusions(assets),
            rowScratch,
            topDistances,
          );
          const slice = res.writeUniform(uboBytes);
          const bindingSet = res.beginBindingSet();
          bindingSet.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(bindingSet, 1, srcColor);
          res.bindTexture(bindingSet, 2, depthView);
          bgId = bindingSet.finish();
        },
        encode: (pass, frame) => {
          const depthIsMsaa = !depthIsResolved1x && frame.sampleCount === 4;
          const shaderId = resolvePassShader(targetHdrFormat, depthIsMsaa, frame.supportsScene4Bgl);
          pass.drawFullscreen(shaderId, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false, bodies: [] };
      for (const shaderId of shaders.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shaders.clear();
      msaaAttempted.clear();
    },
  });
}
