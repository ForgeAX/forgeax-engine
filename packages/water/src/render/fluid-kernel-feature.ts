// Pure 1:1 SI-metric (m, m/s, m/s^2, s) & ForgeaX RH Y-up RenderGraph GPU shallow-water solver
// shallow-water fluid simulation feature:
//   (SimStage[3..12]: MovingWindow_ShiftGrids, Rigid SDF & NDC Particle Collisions, FlowVelocityForce,
//    5x5 DistributeOverlapVolume, 3x3 ExtrapolateVelocities, Semi-Lagrangian MAC Bicubic AdvectWater &
//    5-tap FoamSpread, 5x5 ExtrapolateHeight, Staggered MAC UpdateVelocity + Manning Riverbed Friction +
//    0.999 Dissipation, UpdateDepth with DepthLimiter + Thin-Film Dissipation + Radial Absorption,
//    ExtrapolateRenderHeight, ComputeNormals -> NormalRT = (Normal.x, Normal.z, Height_m, Foam) + VelocityRT)
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterSubsystem.cpp (lines 467-667, 1293-1406)
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterRiverActor.cpp (lines 853-960: Bake)

import type * as RK from '@forgeax/engine-render-kernel';
import {
  ok,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
} from '@forgeax/engine-render-kernel';
import { SHALLOW_WATER_BODY_SIM_DEFAULTS } from '../fluid-simulation.js';
import { expandWaterWgslTemplate, WATER_RENDER_WGSL_ASSETS } from '../shaders/embedded.js';
import { WATER_INFO_KERNEL_FEATURE, type WaterInfoPublished } from './water-info-kernel-feature.js';

type BindingSetId = RK.BindingSetId;
type KernelAssetApi = RK.KernelAssetApi;
type KernelError = RK.KernelError;
type KernelGraphFrameResources = RK.KernelGraphFrameResources;
type KernelGraphTextureHandle = RK.KernelGraphTextureHandle;
type KernelRenderFeature<F> = RK.KernelRenderFeature<F>;
type KernelRenderFeatureStage = RK.KernelRenderFeatureStage;
type KernelRenderGraphBuilderLike<F> = RK.KernelRenderGraphBuilderLike<F>;
type KernelStandardPipelineFrame = RK.KernelStandardPipelineFrame;
type Result<T, E> = RK.Result<T, E>;
type ShaderProgramId = RK.ShaderProgramId;
type TextureId = RK.TextureId;

export const WATER_FLUID_KERNEL_FEATURE = 'kernel.water-fluid' as const;
export const WATER_FLUID_FEATURE_IDENTITY = 'water-fluid-simulation' as const;

export const MIN_WATER_FLUID_RESOLUTION_PX = 8;
export const MAX_WATER_FLUID_RESOLUTION_PX = 2048;
export const DEFAULT_MAX_FLUID_INSTANCES = 2;
export const DEFAULT_MAX_FLUID_SUBSTEPS_PER_FRAME = 4;

const COMPUTE_WORKGROUP_SIZE = 8;
const MAX_SHADER_COLLIDERS = 12;
const MAX_SHADER_IMPACTS = 16;
const MAX_SHADER_SOURCES = 8;

// 116 * vec4<f32> = 464 f32 = 1,856 bytes (16-byte aligned)
const SUBSTEP_UNIFORM_FLOATS = 464;

// 88 * vec4<f32> = 352 f32 = 1,408 bytes (16-byte aligned; includes SimStage[11] colliders & impacts)
const FIELD_UNIFORM_FLOATS = 352;

// Standard WebGPU GPUTextureUsage bitmask flags (WebGPU spec §24.1)
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

const COMPUTE_TARGET_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING;
const RASTER_TARGET_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;
const IDLE_BED_USAGE = GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING;

export type WaterFluidExecutionMode = 'compute' | 'raster' | 'disabled';
export type WaterFluidStateFormat = 'rgba32float' | 'rgba16float';
export type WaterFluidBakeFormat = 'rgba16float' | 'rgba32float';

export interface WaterFluidColliderInput {
  readonly shape: 'sphere' | 'capsule' | 'box' | 0 | 1 | 2;
  /** 3D collider center in ForgeaX RH Y-up SI meters (x, y = vertical elevation, z). */
  readonly positionM: readonly [number, number, number];
  /** Unit quaternion (x, y, z, w) in ForgeaX RH Y-up world space. */
  readonly rotationQuat?: readonly [number, number, number, number] | undefined;
  /** 3D linear velocity in ForgeaX RH Y-up m/s (x, y, z). */
  readonly velocityMps?: readonly [number, number, number] | undefined;
  readonly radiusM?: number | undefined;
  readonly halfHeightM?: number | undefined;
  readonly halfExtentsM?: readonly [number, number, number] | undefined;
  readonly weight?: number | undefined;
}

export interface WaterFluidImpactInput {
  /** 3D impact center in ForgeaX RH Y-up SI meters (x, y = vertical elevation, z). */
  readonly positionM: readonly [number, number, number];
  /** 3D impact velocity in ForgeaX RH Y-up m/s (x, y, z). */
  readonly velocityMps?: readonly [number, number, number] | undefined;
  readonly radiusM: number;
  readonly foamBoost?: number | undefined;
}

export interface WaterFluidRiverEndpointInput {
  readonly kind: 'source' | 'sink';
  readonly centerXZ: readonly [number, number];
  readonly halfWidthM: number;
  readonly halfLengthM: number;
  readonly yawRadians?: number | undefined;
  readonly depthOrDrainKeep: number;
  readonly velocityXZ?: readonly [number, number] | undefined;
  readonly velocityMode?: 'none' | 'add' | 'set' | undefined;
}

export interface WaterFluidFrameInput {
  readonly key: string;
  readonly bodyGuid: string;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly resolution: readonly [number, number];
  readonly deltaSeconds: number;
  readonly referenceWaterYM?: number | undefined;
  readonly flatRestDepthM?: number | undefined;
  readonly useWaterInfoTexture?: boolean | undefined;
  readonly outputVelocity?: boolean | undefined;
  readonly bakeRiver?: boolean | undefined;
  readonly bakeFormat?: WaterFluidBakeFormat | undefined;
  readonly resetRevision?: number | undefined;
  readonly paused?: boolean | undefined;
  readonly secondsUntilDestroyed?: number | undefined;
  readonly numSubsteps?: number | undefined;
  readonly maxFrameDeltaSeconds?: number | undefined;
  readonly gravityMps2?: number | undefined;
  readonly manningFriction?: number | undefined;
  readonly velocityDissipation?: number | undefined;
  readonly maxVelocityMps?: number | undefined;
  readonly maxDepthM?: number | undefined;
  readonly foamStrength?: number | undefined;
  readonly foamDamping?: number | undefined;
  readonly smoothingHeightCutoffM?: number | undefined;
  readonly colliders?: readonly WaterFluidColliderInput[] | undefined;
  readonly impacts?: readonly WaterFluidImpactInput[] | undefined;
  readonly riverEndpoints?: readonly WaterFluidRiverEndpointInput[] | undefined;
}

export interface WaterFluidField {
  readonly bodyGuid: string;
  /** NormalRT (rgba16float): (Normal.x, Normal.z, Height_m, Foam) bound to @group(1) @binding(13). */
  readonly texture: TextureId;
  /** Optional VelocityRT (rgba16float): cell-centered (Velocity.x, Velocity.z, 0, 0) in m/s. */
  readonly velocityTexture?: TextureId | undefined;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly resolution: readonly [number, number];
  readonly referenceWaterYM: number;
}

export interface WaterFluidBakedRiverOutput {
  readonly bodyGuid: string;
  /** (heightOffsetM, depthM, vx_mps, vz_mps) matching decodeWaterRiverBakeTexture. */
  readonly gridTexture: TextureId;
  /** Unit Y-up normal (nx, ny, nz, 1.0) matching decodeWaterRiverBake. */
  readonly normalTexture: TextureId;
  readonly format: WaterFluidBakeFormat;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly resolution: readonly [number, number];
  readonly referenceWaterYM: number;
}

export interface WaterFluidInstanceInspection {
  readonly key: string;
  readonly bodyGuid: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly stateFormat: WaterFluidStateFormat;
  readonly hasVelocityRt: boolean;
  readonly hasRiverBake: boolean;
  readonly scheduledSubsteps: number;
  readonly stepCount: number;
  readonly resetRevision: number;
}

export interface WaterFluidKernelFeatureInspection {
  readonly mode: WaterFluidExecutionMode;
  readonly supported: boolean;
  readonly stateFormat: WaterFluidStateFormat;
  readonly activeInstances: number;
  readonly scheduledInstances: number;
  readonly totalSubstepsDispatched: number;
  readonly instances: readonly WaterFluidInstanceInspection[];
}

export interface WaterFluidKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly before?: readonly string[] | undefined;
  readonly after?: readonly string[] | undefined;
  readonly maxInstances?: number | undefined;
  readonly maxSubstepsPerFrame?: number | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
}

export type WaterFluidResolveWaterInfo = (bodyGuid: string) => WaterInfoPublished | undefined;

export interface WaterFluidKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly mode: WaterFluidExecutionMode;
  readonly supported: boolean;
  readonly disposed: boolean;
  setFrames(
    frames: readonly WaterFluidFrameInput[],
    resolveWaterInfo: WaterFluidResolveWaterInfo,
  ): Result<number, KernelError>;
  field(bodyGuid: string): WaterFluidField | undefined;
  bakedRiver(bodyGuid: string): WaterFluidBakedRiverOutput | undefined;
  hasScheduledSteps(): boolean;
  inspect(): WaterFluidKernelFeatureInspection;
  clear(): void;
  resetForDeviceLoss(): void;
  dispose(): void;
}

interface CompiledFluidShaders {
  readonly substepShader: ShaderProgramId;
  readonly fieldShader: ShaderProgramId;
  readonly bakeShader16: ShaderProgramId;
  readonly bakeShader32: ShaderProgramId;
}

interface PersistentFluidInstanceState {
  readonly key: string;
  bodyGuid: string;
  widthPx: number;
  heightPx: number;
  stateFormat: WaterFluidStateFormat;
  stateATexture: TextureId;
  stateBTexture: TextureId;
  normalRtTexture: TextureId;
  velocityRtTexture: TextureId | undefined;
  bakeFormat: WaterFluidBakeFormat | undefined;
  bakeGridTexture: TextureId | undefined;
  bakeNormalTexture: TextureId | undefined;
  centerXZ: readonly [number, number];
  extentXZ: readonly [number, number];
  referenceWaterYM: number;
  resetRevision: number;
  hasCommittedState: boolean;
  committedUseWaterInfo: boolean;
  hasValidField: boolean;
  hasValidBake: boolean;
  stepCount: number;
}

interface SubstepUniformPair {
  readonly pass0F32: Float32Array;
  readonly pass0Bytes: Uint8Array;
  readonly pass1F32: Float32Array;
  readonly pass1Bytes: Uint8Array;
}

interface FluidExecutionSlot {
  boundInstance: PersistentFluidInstanceState | undefined;
  bedTextureId: TextureId | undefined;
  scheduledSubsteps: number;
  needsSubsteps: boolean;
  needsNormalField: boolean;
  needsVelocityField: boolean;
  needsBakeFormat: WaterFluidBakeFormat | undefined;
  readonly substepUniforms: readonly SubstepUniformPair[];
  readonly normalFieldUniformF32: Float32Array;
  readonly normalFieldUniformBytes: Uint8Array;
  readonly velocityFieldUniformF32: Float32Array;
  readonly velocityFieldUniformBytes: Uint8Array;
  readonly bakeUniformF32: Float32Array;
  readonly bakeUniformBytes: Uint8Array;
}

export function resolveWaterFluidExecutionMode(
  options: WaterFluidKernelFeatureOptions,
): WaterFluidExecutionMode {
  if (options.rgba16floatRenderable === false) {
    return 'disabled';
  }
  if (options.supportsCompute === true && options.supportsStorageTexture !== false) {
    return 'compute';
  }
  return 'raster';
}

function toFormatCode(format: 'rgba16float' | 'rgba32float'): TextureFormatCode {
  return format === 'rgba32float' ? TEXTURE_FORMAT_RGBA32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT;
}

function clampFluidResolutionAxis(rawPx: number): number {
  if (!Number.isFinite(rawPx)) {
    return SHALLOW_WATER_BODY_SIM_DEFAULTS.resolutionMaxAxis;
  }
  return Math.max(
    MIN_WATER_FLUID_RESOLUTION_PX,
    Math.min(MAX_WATER_FLUID_RESOLUTION_PX, Math.trunc(rawPx)),
  );
}

function normalizeShapeCode(shape: WaterFluidColliderInput['shape']): number {
  if (shape === 'sphere' || shape === 0) return 0;
  if (shape === 'capsule' || shape === 1) return 1;
  return 2;
}

function createExecutionSlot(maxSubsteps: number): FluidExecutionSlot {
  const substepUniforms: SubstepUniformPair[] = [];
  for (let idx = 0; idx < maxSubsteps; idx++) {
    const pass0F32 = new Float32Array(SUBSTEP_UNIFORM_FLOATS);
    const pass1F32 = new Float32Array(SUBSTEP_UNIFORM_FLOATS);
    substepUniforms.push({
      pass0F32,
      pass0Bytes: new Uint8Array(pass0F32.buffer, 0, pass0F32.byteLength),
      pass1F32,
      pass1Bytes: new Uint8Array(pass1F32.buffer, 0, pass1F32.byteLength),
    });
  }
  const normalFieldUniformF32 = new Float32Array(FIELD_UNIFORM_FLOATS);
  const velocityFieldUniformF32 = new Float32Array(FIELD_UNIFORM_FLOATS);
  const bakeUniformF32 = new Float32Array(FIELD_UNIFORM_FLOATS);
  return {
    boundInstance: undefined,
    bedTextureId: undefined,
    scheduledSubsteps: 0,
    needsSubsteps: false,
    needsNormalField: false,
    needsVelocityField: false,
    needsBakeFormat: undefined,
    substepUniforms,
    normalFieldUniformF32,
    normalFieldUniformBytes: new Uint8Array(
      normalFieldUniformF32.buffer,
      0,
      normalFieldUniformF32.byteLength,
    ),
    velocityFieldUniformF32,
    velocityFieldUniformBytes: new Uint8Array(
      velocityFieldUniformF32.buffer,
      0,
      velocityFieldUniformF32.byteLength,
    ),
    bakeUniformF32,
    bakeUniformBytes: new Uint8Array(bakeUniformF32.buffer, 0, bakeUniformF32.byteLength),
  };
}

function buildFluidShaderSources(stateFormat: WaterFluidStateFormat): {
  readonly computeSubstepWgsl: string;
  readonly rasterSubstepWgsl: string;
  readonly computeFieldWgsl: string;
  readonly rasterFieldWgsl: string;
  readonly computeBake16Wgsl: string;
  readonly computeBake32Wgsl: string;
  readonly rasterBakeWgsl: string;
} {
  const stepUniforms = WATER_RENDER_WGSL_ASSETS['fluid/step-uniforms'];
  const bedSampling = WATER_RENDER_WGSL_ASSETS['fluid/bed-sampling'];
  const shallowCore = expandWaterWgslTemplate(WATER_RENDER_WGSL_ASSETS['fluid/shallow-core'], [
    bedSampling,
  ]);
  const fullscreenVs = WATER_RENDER_WGSL_ASSETS['fluid/fullscreen-vs'];

  const computeSubstepWgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/build-shallow-compute'],
    [stepUniforms, stateFormat, shallowCore],
  );
  const rasterSubstepWgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/shallow-raster'],
    [stepUniforms, fullscreenVs, shallowCore],
  );

  const fieldStruct = WATER_RENDER_WGSL_ASSETS['fluid/field-struct'];
  const fieldUniforms = expandWaterWgslTemplate(WATER_RENDER_WGSL_ASSETS['fluid/field-uniforms'], [
    fieldStruct,
  ]);
  const elevation = expandWaterWgslTemplate(WATER_RENDER_WGSL_ASSETS['fluid/elevation'], [
    bedSampling,
  ]);
  const fieldEval = WATER_RENDER_WGSL_ASSETS['fluid/field-eval'];
  const fieldBody = `${elevation}\n\n${fieldEval}`;

  const computeFieldWgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/field-compute-expand-shader-template'],
    [
      expandWaterWgslTemplate(
        WATER_RENDER_WGSL_ASSETS['fluid/field-compute-fluid-kernel-feature'],
        [fieldUniforms, fieldBody, ''],
      ),
    ],
  );
  const rasterFieldWgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/field-raster-fragment'],
    [
      expandWaterWgslTemplate(
        WATER_RENDER_WGSL_ASSETS['fluid/field-raster-expand-shader-template'],
        [fieldStruct, fullscreenVs, fieldBody],
      ),
      '',
    ],
  );

  const bakeCore = expandWaterWgslTemplate(WATER_RENDER_WGSL_ASSETS['fluid/bake-core'], [
    bedSampling,
  ]);
  const computeBake16Wgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/bake-compute'],
    [fieldStruct, bakeCore, 'rgba16float'],
  );
  const computeBake32Wgsl = expandWaterWgslTemplate(
    WATER_RENDER_WGSL_ASSETS['fluid/bake-compute'],
    [fieldStruct, bakeCore, 'rgba32float'],
  );
  const rasterBakeWgsl = expandWaterWgslTemplate(WATER_RENDER_WGSL_ASSETS['fluid/bake-raster'], [
    fieldStruct,
    fullscreenVs,
    bakeCore,
  ]);

  return {
    computeSubstepWgsl,
    rasterSubstepWgsl,
    computeFieldWgsl,
    rasterFieldWgsl,
    computeBake16Wgsl,
    computeBake32Wgsl,
    rasterBakeWgsl,
  };
}

export { buildFluidShaderSources as buildWaterFluidShaderSources };

function packZoneBedFields(
  waterInfo: WaterInfoPublished | undefined,
  useWaterInfoRequested: boolean,
  flatRestDepthM: number,
): {
  readonly useWaterInfoFlag: number;
  readonly zoneBounds: readonly [number, number, number, number];
  readonly zoneAxes: readonly [number, number, number, number];
  readonly zoneHeights: readonly [number, number, number, number];
} {
  if (!useWaterInfoRequested || waterInfo === undefined) {
    return {
      useWaterInfoFlag: 0.0,
      zoneBounds: [0.0, 0.0, 0.0, 0.0],
      zoneAxes: [1.0, 0.0, 0.0, 1.0],
      zoneHeights: [0.0, 0.0, 0.0, Math.max(0.0, flatRestDepthM)],
    };
  }
  const ctx = waterInfo.context;
  const invSpanX = ctx.extentXZ[0] > 1e-5 ? 1.0 / ctx.extentXZ[0] : 0.0;
  const invSpanZ = ctx.extentXZ[1] > 1e-5 ? 1.0 / ctx.extentXZ[1] : 0.0;
  return {
    useWaterInfoFlag: invSpanX > 0.0 && invSpanZ > 0.0 ? 1.0 : 0.0,
    zoneBounds: [ctx.centerXZ[0], ctx.centerXZ[1], invSpanX, invSpanZ],
    zoneAxes: [1.0, 0.0, 0.0, 1.0],
    zoneHeights: [ctx.groundYMinM, ctx.waterYMinM, ctx.waterYMaxM, Math.max(0.0, flatRestDepthM)],
  };
}

function packRiverSourcesUniforms(
  out: Float32Array,
  sourceBase: number,
  sources: readonly WaterFluidRiverEndpointInput[],
  sourceCount: number,
): void {
  for (let i = 0; i < sourceCount; i++) {
    const src = sources[i];
    if (!src) continue;
    const yaw = src.yawRadians ?? 0.0;
    const velXZ = src.velocityXZ ?? [0.0, 0.0];
    const velMode = src.velocityMode === 'set' ? 2.0 : src.velocityMode === 'add' ? 1.0 : 0.0;
    const offset = sourceBase + i * 12;
    out[offset + 0] = src.centerXZ[0];
    out[offset + 1] = src.centerXZ[1];
    out[offset + 2] = Math.max(1e-4, src.halfWidthM);
    out[offset + 3] = Math.max(1e-4, src.halfLengthM);
    out[offset + 4] = Math.cos(yaw);
    out[offset + 5] = Math.sin(yaw);
    out[offset + 6] = src.kind === 'sink' ? 1.0 : 0.0;
    out[offset + 7] = src.depthOrDrainKeep;
    out[offset + 8] = velXZ[0];
    out[offset + 9] = velXZ[1];
    out[offset + 10] = velMode;
    out[offset + 11] = 0.0;
  }
}

function writeSubstepUniformBuffer(
  out: Float32Array,
  frame: WaterFluidFrameInput,
  prevCenterXZ: readonly [number, number],
  unitShiftXZ: readonly [number, number],
  simDt: number,
  dxM: number,
  passStage: 0 | 1,
  stateValid: boolean,
  referenceWaterYM: number,
  bedPack: ReturnType<typeof packZoneBedFields>,
): void {
  out.fill(0);
  const D = SHALLOW_WATER_BODY_SIM_DEFAULTS;
  const gravity = frame.gravityMps2 ?? D.gravityMps2;
  const dtOverDx = dxM > 1e-6 ? simDt / dxM : 0.0;

  // [0..3] grid
  out[0] = frame.centerXZ[0];
  out[1] = frame.centerXZ[1];
  out[2] = frame.extentXZ[0];
  out[3] = frame.extentXZ[1];
  // [4..7] prevGridAndShift
  out[4] = prevCenterXZ[0];
  out[5] = prevCenterXZ[1];
  out[6] = unitShiftXZ[0];
  out[7] = unitShiftXZ[1];
  // [8..11] simCore
  out[8] = simDt;
  out[9] = dxM;
  out[10] = dtOverDx;
  out[11] = gravity;
  // [12..15] simFlags
  out[12] = passStage;
  out[13] = stateValid ? 1.0 : 0.0;
  out[14] = bedPack.useWaterInfoFlag;
  out[15] = referenceWaterYM;
  // [16..19] zoneBounds
  out[16] = bedPack.zoneBounds[0];
  out[17] = bedPack.zoneBounds[1];
  out[18] = bedPack.zoneBounds[2];
  out[19] = bedPack.zoneBounds[3];
  // [20..23] zoneAxes
  out[20] = bedPack.zoneAxes[0];
  out[21] = bedPack.zoneAxes[1];
  out[22] = bedPack.zoneAxes[2];
  out[23] = bedPack.zoneAxes[3];
  // [24..27] zoneHeights
  out[24] = bedPack.zoneHeights[0];
  out[25] = bedPack.zoneHeights[1];
  out[26] = bedPack.zoneHeights[2];
  out[27] = bedPack.zoneHeights[3];
  // [28..31] physicsParams
  out[28] = frame.manningFriction ?? D.manningFriction;
  out[29] = frame.velocityDissipation ?? D.velocityDissipation;
  out[30] = frame.maxVelocityMps ?? D.maxVelocityMps;
  out[31] = frame.maxDepthM ?? D.maxDepthM;
  // [32..35] depthParams (shallow-water depth update radial sponge UnitSpaceFalloffStart = 0.499)
  out[32] = D.integrationDepthMaxVelocityMps;
  out[33] = D.fadeOutShallowStartDxFactor;
  out[34] = D.fadeOutShallowSpeedMps;
  out[35] = D.unitSpaceRadialFalloffStart;
  // [36..39] foamAndFade
  out[36] = frame.foamStrength ?? D.foamStrength;
  out[37] = frame.foamDamping ?? D.foamDamping;
  out[38] = D.foamHeightOffsetM;
  out[39] = frame.secondsUntilDestroyed ?? 15.0;
  // [40..43] collisionParams
  out[40] = D.sdfSoftCollisionFalloffM;
  out[41] = D.colliderMinRelativeSpeedMps;
  out[42] = D.impactSoftCollisionFalloffRatio;
  out[43] = D.flowVelocityForceGain;

  const colliders = frame.colliders ?? [];
  const impacts = frame.impacts ?? [];
  const sources = frame.riverEndpoints ?? [];
  const colliderCount = Math.min(colliders.length, MAX_SHADER_COLLIDERS);
  const impactCount = Math.min(impacts.length, MAX_SHADER_IMPACTS);
  const sourceCount = Math.min(sources.length, MAX_SHADER_SOURCES);

  // [44..47] counts
  out[44] = colliderCount;
  out[45] = impactCount;
  out[46] = sourceCount;
  out[47] = D.borderWidthCells;

  // [48..239] colliders (12 * 16 floats) and [240..367] impacts (16 * 8 floats)
  packCollidersAndImpactsUniforms(out, 48, 240, colliders, colliderCount, impacts, impactCount);

  // [368..463] river sources/sinks (8 * 12 floats)
  packRiverSourcesUniforms(out, 368, sources, sourceCount);
}

function packCollidersAndImpactsUniforms(
  out: Float32Array,
  colliderBase: number,
  impactBase: number,
  colliders: readonly WaterFluidColliderInput[],
  colliderCount: number,
  impacts: readonly WaterFluidImpactInput[],
  impactCount: number,
): void {
  for (let i = 0; i < colliderCount; i++) {
    const col = colliders[i];
    if (!col) continue;
    const shapeCode = normalizeShapeCode(col.shape);
    const weight = col.weight ?? 1.0;
    const quat = col.rotationQuat ?? [0, 0, 0, 1];
    const vel = col.velocityMps ?? [0, 0, 0];
    const radius = Math.max(1e-4, col.radiusM ?? 0.5);
    const halfHeight = Math.max(0.0, col.halfHeightM ?? 0.5);
    const halfExt = col.halfExtentsM ?? [radius, halfHeight, radius];

    const offset = colliderBase + i * 16;
    out[offset + 0] = col.positionM[0];
    out[offset + 1] = col.positionM[1];
    out[offset + 2] = col.positionM[2];
    out[offset + 3] = shapeCode;
    out[offset + 4] = shapeCode === 2 ? Math.max(1e-4, halfExt[0]) : radius;
    out[offset + 5] =
      shapeCode === 0 ? radius : shapeCode === 1 ? halfHeight : Math.max(1e-4, halfExt[1]);
    out[offset + 6] = shapeCode === 2 ? Math.max(1e-4, halfExt[2]) : radius;
    out[offset + 7] = weight;
    out[offset + 8] = quat[0];
    out[offset + 9] = quat[1];
    out[offset + 10] = quat[2];
    out[offset + 11] = quat[3];
    out[offset + 12] = vel[0];
    out[offset + 13] = vel[1];
    out[offset + 14] = vel[2];
    out[offset + 15] = 0.0;
  }

  for (let i = 0; i < impactCount; i++) {
    const imp = impacts[i];
    if (!imp) continue;
    const vel = imp.velocityMps ?? [0, 0, 0];
    const offset = impactBase + i * 8;
    out[offset + 0] = imp.positionM[0];
    out[offset + 1] = imp.positionM[1];
    out[offset + 2] = imp.positionM[2];
    out[offset + 3] = Math.max(0.0, imp.radiusM);
    out[offset + 4] = vel[0];
    out[offset + 5] = vel[1];
    out[offset + 6] = vel[2];
    out[offset + 7] = Math.max(0.0, imp.foamBoost ?? 0.0);
  }
}

function writeFieldUniformBuffer(
  out: Float32Array,
  frame: WaterFluidFrameInput,
  widthPx: number,
  heightPx: number,
  stateValid: boolean,
  referenceWaterYM: number,
  bedPack: ReturnType<typeof packZoneBedFields>,
  outputMode: 0 | 1,
): void {
  out.fill(0);
  const D = SHALLOW_WATER_BODY_SIM_DEFAULTS;
  const dxX = frame.extentXZ[0] / Math.max(1, widthPx);
  const dxZ = frame.extentXZ[1] / Math.max(1, heightPx);

  out[0] = stateValid ? 1.0 : 0.0;
  out[1] = dxX;
  out[2] = dxZ;
  out[3] = bedPack.useWaterInfoFlag;

  out[4] = frame.centerXZ[0];
  out[5] = frame.centerXZ[1];
  out[6] = frame.extentXZ[0];
  out[7] = frame.extentXZ[1];

  out[8] = bedPack.zoneBounds[0];
  out[9] = bedPack.zoneBounds[1];
  out[10] = bedPack.zoneBounds[2];
  out[11] = bedPack.zoneBounds[3];

  out[12] = bedPack.zoneAxes[0];
  out[13] = bedPack.zoneAxes[1];
  out[14] = bedPack.zoneAxes[2];
  out[15] = bedPack.zoneAxes[3];

  out[16] = bedPack.zoneHeights[0];
  out[17] = bedPack.zoneHeights[1];
  out[18] = bedPack.zoneHeights[2];
  out[19] = bedPack.zoneHeights[3];

  out[20] = referenceWaterYM;
  out[21] = frame.smoothingHeightCutoffM ?? D.renderSmoothingHeightCutoffM;
  out[22] = D.maxFluidDisplacementM;
  out[23] = outputMode;

  out[24] = D.sdfSoftCollisionFalloffM;
  out[25] = D.colliderMinRelativeSpeedMps;
  out[26] = D.impactSoftCollisionFalloffRatio;
  out[27] = frame.maxVelocityMps ?? D.maxVelocityMps;

  const colliders = frame.colliders ?? [];
  const impacts = frame.impacts ?? [];
  const colliderCount = Math.min(colliders.length, MAX_SHADER_COLLIDERS);
  const impactCount = Math.min(impacts.length, MAX_SHADER_IMPACTS);

  out[28] = colliderCount;
  out[29] = impactCount;
  out[30] = 0.0;
  out[31] = D.borderWidthCells;

  packCollidersAndImpactsUniforms(out, 32, 224, colliders, colliderCount, impacts, impactCount);
}

function isCubeFaceCaptureSubView(
  frame: KernelStandardPipelineFrame | undefined,
  cam:
    | {
        readonly tonemap?: string;
        readonly fxaa?: boolean;
        readonly viewHistoryKey?: string;
      }
    | undefined,
): boolean {
  if ((frame?.outputColorLayer ?? 0) > 0) {
    return true;
  }
  return (
    frame?.outputTextureId !== undefined &&
    cam?.tonemap === 'none' &&
    cam?.fxaa === false &&
    cam?.viewHistoryKey === undefined
  );
}

function isReflectionCaptureSubView(frame: KernelStandardPipelineFrame | undefined): boolean {
  const cam = frame?.camera as
    | {
        readonly fogStartsAtMirror?: boolean;
        readonly planarPrefilter?: unknown;
        readonly tonemap?: string;
        readonly fxaa?: boolean;
        readonly viewHistoryKey?: string;
      }
    | undefined;
  if (cam?.fogStartsAtMirror === true || cam?.planarPrefilter !== undefined) {
    return true;
  }
  return isCubeFaceCaptureSubView(frame, cam);
}

export function createWaterFluidKernelFeature(
  assets: KernelAssetApi,
  options: WaterFluidKernelFeatureOptions = {},
): Result<WaterFluidKernelFeatureHandle, KernelError> {
  const featureName = options.name ?? WATER_FLUID_KERNEL_FEATURE;
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-shadow';
  const afterPeers = options.after ?? [WATER_INFO_KERNEL_FEATURE];
  const mode = resolveWaterFluidExecutionMode(options);
  const supported = mode !== 'disabled';
  const isComputeMode = mode === 'compute';
  const rgba32Renderable = options.rgba32floatRenderable === true;
  const stateFormat: WaterFluidStateFormat =
    isComputeMode || rgba32Renderable ? 'rgba32float' : 'rgba16float';
  const supportsBake32 = isComputeMode || rgba32Renderable;
  const targetUsage = isComputeMode ? COMPUTE_TARGET_USAGE : RASTER_TARGET_USAGE;

  const maxInstances = Math.max(
    1,
    Math.min(8, Math.trunc(options.maxInstances ?? DEFAULT_MAX_FLUID_INSTANCES)),
  );
  const maxSubsteps = Math.max(
    1,
    Math.min(8, Math.trunc(options.maxSubstepsPerFrame ?? DEFAULT_MAX_FLUID_SUBSTEPS_PER_FRAME)),
  );

  let boundNativeDevice: unknown = assets.nativeGpuDevice?.();
  let compiledShaders: CompiledFluidShaders | undefined;
  let idleBedTextureId: TextureId | undefined;
  let scheduledSlotCount = 0;
  let totalSubstepsDispatched = 0;

  const instancesByKey = new Map<string, PersistentFluidInstanceState>();
  const instancesByBodyGuid = new Map<string, PersistentFluidInstanceState>();
  const executionSlots = Array.from({ length: maxInstances }, () =>
    createExecutionSlot(maxSubsteps),
  );

  const clearSlotBindings = (): void => {
    for (const slot of executionSlots) {
      slot.boundInstance = undefined;
      slot.bedTextureId = undefined;
      slot.scheduledSubsteps = 0;
      slot.needsSubsteps = false;
      slot.needsNormalField = false;
      slot.needsVelocityField = false;
      slot.needsBakeFormat = undefined;
    }
    scheduledSlotCount = 0;
  };

  const destroyInstanceTextures = (
    inst: PersistentFluidInstanceState,
    onLiveDevice: boolean,
  ): void => {
    if (!onLiveDevice) return;
    assets.destroyTexture(inst.stateATexture);
    assets.destroyTexture(inst.stateBTexture);
    assets.destroyTexture(inst.normalRtTexture);
    if (inst.velocityRtTexture !== undefined) {
      assets.destroyTexture(inst.velocityRtTexture);
    }
    if (inst.bakeGridTexture !== undefined) {
      assets.destroyTexture(inst.bakeGridTexture);
    }
    if (inst.bakeNormalTexture !== undefined) {
      assets.destroyTexture(inst.bakeNormalTexture);
    }
  };

  const destroyDynamicInstancesAndIdleBed = (onLiveDevice: boolean): void => {
    clearSlotBindings();
    for (const inst of instancesByKey.values()) {
      destroyInstanceTextures(inst, onLiveDevice);
    }
    instancesByKey.clear();
    instancesByBodyGuid.clear();
    if (idleBedTextureId !== undefined) {
      if (onLiveDevice) {
        assets.destroyTexture(idleBedTextureId);
      }
      idleBedTextureId = undefined;
    }
  };

  const destroyCompiledShaders = (onLiveDevice: boolean): void => {
    if (compiledShaders === undefined) return;
    if (onLiveDevice) {
      assets.destroyShaderProgram?.(compiledShaders.substepShader);
      assets.destroyShaderProgram?.(compiledShaders.fieldShader);
      assets.destroyShaderProgram?.(compiledShaders.bakeShader16);
      if (compiledShaders.bakeShader32 !== compiledShaders.bakeShader16) {
        assets.destroyShaderProgram?.(compiledShaders.bakeShader32);
      }
    }
    compiledShaders = undefined;
  };

  const syncDeviceIdentity = (): void => {
    const currentDevice = assets.nativeGpuDevice?.();
    if (currentDevice === boundNativeDevice) return;
    boundNativeDevice = currentDevice;
    // Previous GPU handles belong to the lost device; drop references without double-destroying
    destroyDynamicInstancesAndIdleBed(false);
    destroyCompiledShaders(false);
  };

  const ensureCompiledShaders = (): Result<CompiledFluidShaders, KernelError> => {
    if (compiledShaders !== undefined) return ok(compiledShaders);
    const sources = buildFluidShaderSources(stateFormat);
    const createdIds: ShaderProgramId[] = [];
    const rollback = () => {
      for (const id of createdIds) assets.destroyShaderProgram?.(id);
    };

    const substepRes = isComputeMode
      ? assets.registerShaderProgram({
          code: sources.computeSubstepWgsl,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: `${featureName}.substep.compute.${stateFormat}`,
        })
      : assets.registerShaderProgram({
          code: sources.rasterSubstepWgsl,
          vertexEntryPoint: 'vs_fullscreen',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: [stateFormat],
          sampleCount: 1,
          cullMode: 'none',
          primitiveTopology: 'triangle-list',
          label: `${featureName}.substep.raster.${stateFormat}`,
        });
    if (!substepRes.ok) return substepRes;
    createdIds.push(substepRes.value);

    const fieldRes = isComputeMode
      ? assets.registerShaderProgram({
          code: sources.computeFieldWgsl,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: `${featureName}.field.compute.rgba16float`,
        })
      : assets.registerShaderProgram({
          code: sources.rasterFieldWgsl,
          vertexEntryPoint: 'vs_fullscreen',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: ['rgba16float'],
          sampleCount: 1,
          cullMode: 'none',
          primitiveTopology: 'triangle-list',
          label: `${featureName}.field.raster.rgba16float`,
        });
    if (!fieldRes.ok) {
      rollback();
      return fieldRes;
    }
    createdIds.push(fieldRes.value);

    const bake16Res = isComputeMode
      ? assets.registerShaderProgram({
          code: sources.computeBake16Wgsl,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: `${featureName}.bake.compute.rgba16float`,
        })
      : assets.registerShaderProgram({
          code: sources.rasterBakeWgsl,
          vertexEntryPoint: 'vs_fullscreen',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: ['rgba16float', 'rgba16float'],
          sampleCount: 1,
          cullMode: 'none',
          primitiveTopology: 'triangle-list',
          label: `${featureName}.bake.raster.rgba16float`,
        });
    if (!bake16Res.ok) {
      rollback();
      return bake16Res;
    }
    createdIds.push(bake16Res.value);

    let bakeShader32 = bake16Res.value;
    if (supportsBake32) {
      const bake32Res = isComputeMode
        ? assets.registerShaderProgram({
            code: sources.computeBake32Wgsl,
            computeEntryPoint: 'cs_main',
            layoutFamilyId: 0,
            label: `${featureName}.bake.compute.rgba32float`,
          })
        : assets.registerShaderProgram({
            code: sources.rasterBakeWgsl,
            vertexEntryPoint: 'vs_fullscreen',
            fragmentEntryPoint: 'fs_main',
            layoutFamilyId: 0,
            colorFormats: ['rgba32float', 'rgba32float'],
            sampleCount: 1,
            cullMode: 'none',
            primitiveTopology: 'triangle-list',
            label: `${featureName}.bake.raster.rgba32float`,
          });
      if (!bake32Res.ok) {
        rollback();
        return bake32Res;
      }
      createdIds.push(bake32Res.value);
      bakeShader32 = bake32Res.value;
    }

    compiledShaders = {
      substepShader: substepRes.value,
      fieldShader: fieldRes.value,
      bakeShader16: bake16Res.value,
      bakeShader32,
    };
    return ok(compiledShaders);
  };

  const ensureIdleBedTexture = (): Result<TextureId, KernelError> => {
    if (idleBedTextureId !== undefined) return ok(idleBedTextureId);
    const created = assets.createTexture({
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: IDLE_BED_USAGE,
      label: `${featureName}.idle-bed`,
    });
    if (!created.ok) return created;
    idleBedTextureId = created.value;
    return ok(idleBedTextureId);
  };

  const createBakeTexturePair = (
    key: string,
    widthPx: number,
    heightPx: number,
    bakeFormat: WaterFluidBakeFormat,
  ): Result<
    { readonly bakeGridTexture: TextureId; readonly bakeNormalTexture: TextureId },
    KernelError
  > => {
    const fmtCode = toFormatCode(bakeFormat);
    const gRes = assets.createTexture({
      width: widthPx,
      height: heightPx,
      format: fmtCode,
      usage: targetUsage,
      label: `${featureName}.bake-grid.${key}`,
    });
    if (!gRes.ok) return gRes;
    const nRes = assets.createTexture({
      width: widthPx,
      height: heightPx,
      format: fmtCode,
      usage: targetUsage,
      label: `${featureName}.bake-normal.${key}`,
    });
    if (!nRes.ok) {
      assets.destroyTexture(gRes.value);
      return nRes;
    }
    return ok({ bakeGridTexture: gRes.value, bakeNormalTexture: nRes.value });
  };

  const syncExistingInstanceVelocityRt = (
    existing: PersistentFluidInstanceState,
    key: string,
    widthPx: number,
    heightPx: number,
    wantVelocityRt: boolean,
  ): Result<void, KernelError> => {
    if (wantVelocityRt && existing.velocityRtTexture === undefined) {
      const velRes = assets.createTexture({
        width: widthPx,
        height: heightPx,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: targetUsage,
        label: `${featureName}.velocity-rt.${key}`,
      });
      if (!velRes.ok) return velRes;
      existing.velocityRtTexture = velRes.value;
    } else if (!wantVelocityRt && existing.velocityRtTexture !== undefined) {
      assets.destroyTexture(existing.velocityRtTexture);
      existing.velocityRtTexture = undefined;
    }
    return ok(undefined);
  };

  const syncExistingInstanceBakeTextures = (
    existing: PersistentFluidInstanceState,
    key: string,
    widthPx: number,
    heightPx: number,
    wantBakeFormat: WaterFluidBakeFormat | undefined,
  ): Result<void, KernelError> => {
    if (wantBakeFormat === undefined) return ok(undefined);
    if (
      existing.bakeGridTexture !== undefined &&
      existing.bakeNormalTexture !== undefined &&
      existing.bakeFormat === wantBakeFormat
    ) {
      return ok(undefined);
    }
    if (existing.bakeGridTexture !== undefined) assets.destroyTexture(existing.bakeGridTexture);
    if (existing.bakeNormalTexture !== undefined) assets.destroyTexture(existing.bakeNormalTexture);
    existing.bakeGridTexture = undefined;
    existing.bakeNormalTexture = undefined;

    const bakeRes = createBakeTexturePair(key, widthPx, heightPx, wantBakeFormat);
    if (!bakeRes.ok) return bakeRes;
    existing.bakeFormat = wantBakeFormat;
    existing.bakeGridTexture = bakeRes.value.bakeGridTexture;
    existing.bakeNormalTexture = bakeRes.value.bakeNormalTexture;
    return ok(undefined);
  };

  const createFreshInstanceState = (
    frame: WaterFluidFrameInput,
    widthPx: number,
    heightPx: number,
    resetRev: number,
    wantVelocityRt: boolean,
    wantBakeFormat: WaterFluidBakeFormat | undefined,
  ): Result<PersistentFluidInstanceState, KernelError> => {
    const createdTextures: TextureId[] = [];
    const rollback = (): void => {
      for (const id of createdTextures) assets.destroyTexture(id);
    };

    const stateFmtCode = toFormatCode(stateFormat);
    const stateARes = assets.createTexture({
      width: widthPx,
      height: heightPx,
      format: stateFmtCode,
      usage: targetUsage,
      label: `${featureName}.state-a.${frame.key}`,
    });
    if (!stateARes.ok) return stateARes;
    createdTextures.push(stateARes.value);

    const stateBRes = assets.createTexture({
      width: widthPx,
      height: heightPx,
      format: stateFmtCode,
      usage: targetUsage,
      label: `${featureName}.state-b.${frame.key}`,
    });
    if (!stateBRes.ok) {
      rollback();
      return stateBRes;
    }
    createdTextures.push(stateBRes.value);

    const normalRtRes = assets.createTexture({
      width: widthPx,
      height: heightPx,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: targetUsage,
      label: `${featureName}.normal-rt.${frame.key}`,
    });
    if (!normalRtRes.ok) {
      rollback();
      return normalRtRes;
    }
    createdTextures.push(normalRtRes.value);

    let velocityRtTexture: TextureId | undefined;
    if (wantVelocityRt) {
      const velRes = assets.createTexture({
        width: widthPx,
        height: heightPx,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: targetUsage,
        label: `${featureName}.velocity-rt.${frame.key}`,
      });
      if (!velRes.ok) {
        rollback();
        return velRes;
      }
      velocityRtTexture = velRes.value;
      createdTextures.push(velocityRtTexture);
    }

    let bakeGridTexture: TextureId | undefined;
    let bakeNormalTexture: TextureId | undefined;
    if (wantBakeFormat !== undefined) {
      const bakeRes = createBakeTexturePair(frame.key, widthPx, heightPx, wantBakeFormat);
      if (!bakeRes.ok) {
        rollback();
        return bakeRes;
      }
      bakeGridTexture = bakeRes.value.bakeGridTexture;
      bakeNormalTexture = bakeRes.value.bakeNormalTexture;
    }

    const created: PersistentFluidInstanceState = {
      key: frame.key,
      bodyGuid: frame.bodyGuid,
      widthPx,
      heightPx,
      stateFormat,
      stateATexture: stateARes.value,
      stateBTexture: stateBRes.value,
      normalRtTexture: normalRtRes.value,
      velocityRtTexture,
      bakeFormat: wantBakeFormat,
      bakeGridTexture,
      bakeNormalTexture,
      centerXZ: [frame.centerXZ[0], frame.centerXZ[1]],
      extentXZ: [frame.extentXZ[0], frame.extentXZ[1]],
      referenceWaterYM: frame.referenceWaterYM ?? 0.0,
      resetRevision: resetRev,
      hasCommittedState: false,
      committedUseWaterInfo: false,
      hasValidField: false,
      hasValidBake: false,
      stepCount: 0,
    };
    instancesByKey.set(frame.key, created);
    return ok(created);
  };

  const ensureInstanceState = (
    frame: WaterFluidFrameInput,
    widthPx: number,
    heightPx: number,
    wantVelocityRt: boolean,
    wantBakeFormat: WaterFluidBakeFormat | undefined,
  ): Result<PersistentFluidInstanceState, KernelError> => {
    const existing = instancesByKey.get(frame.key);
    const resetRev = (frame.resetRevision ?? 0) >>> 0;

    if (
      existing !== undefined &&
      existing.widthPx === widthPx &&
      existing.heightPx === heightPx &&
      existing.stateFormat === stateFormat
    ) {
      if (existing.resetRevision !== resetRev) {
        existing.resetRevision = resetRev;
        existing.hasCommittedState = false;
      }
      const velRes = syncExistingInstanceVelocityRt(
        existing,
        frame.key,
        widthPx,
        heightPx,
        wantVelocityRt,
      );
      if (!velRes.ok) return velRes;
      const bakeRes = syncExistingInstanceBakeTextures(
        existing,
        frame.key,
        widthPx,
        heightPx,
        wantBakeFormat,
      );
      if (!bakeRes.ok) return bakeRes;
      return ok(existing);
    }

    if (existing !== undefined) {
      destroyInstanceTextures(existing, true);
      instancesByKey.delete(frame.key);
    }

    return createFreshInstanceState(
      frame,
      widthPx,
      heightPx,
      resetRev,
      wantVelocityRt,
      wantBakeFormat,
    );
  };

  const installSlotGraphPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    slotIndex: number,
  ): Result<void, KernelError> => {
    const slot = executionSlots[slotIndex];
    if (!slot) return ok(undefined);
    const prefix = `${featureName}.slot${slotIndex}`;
    const clearColor: readonly [number, number, number, number] = [0, 0, 0, 0];

    const stateARes = builder.importTexture(
      `${prefix}.state-a`,
      { format: stateFormat },
      () => slot.boundInstance?.stateATexture ?? (0 as TextureId),
    );
    if (!stateARes.ok) return stateARes;

    const stateBRes = builder.importTexture(
      `${prefix}.state-b`,
      { format: stateFormat },
      () => slot.boundInstance?.stateBTexture ?? (0 as TextureId),
    );
    if (!stateBRes.ok) return stateBRes;

    const bedRes = builder.importTexture(
      `${prefix}.bed`,
      { format: 'rgba16float' },
      () => slot.bedTextureId ?? idleBedTextureId ?? (0 as TextureId),
    );
    if (!bedRes.ok) return bedRes;

    const normalRtRes = builder.importTexture(
      `${prefix}.normal-rt`,
      { format: 'rgba16float' },
      () => slot.boundInstance?.normalRtTexture ?? (0 as TextureId),
    );
    if (!normalRtRes.ok) return normalRtRes;

    const velocityRtRes = builder.importTexture(
      `${prefix}.velocity-rt`,
      { format: 'rgba16float' },
      () =>
        slot.boundInstance?.velocityRtTexture ??
        slot.boundInstance?.normalRtTexture ??
        (0 as TextureId),
    );
    if (!velocityRtRes.ok) return velocityRtRes;

    const stateATex = stateARes.value;
    const stateBTex = stateBRes.value;
    const bedTex = bedRes.value;
    const normalRtTex = normalRtRes.value;
    const velocityRtTex = velocityRtRes.value;

    const addSingleSubstepStagePass = (
      passName: string,
      readState: KernelGraphTextureHandle,
      writeState: KernelGraphTextureHandle,
      getUniformBytes: () => Uint8Array,
      isActive: (frame?: KernelStandardPipelineFrame) => boolean,
      onComplete?: () => void,
    ): Result<void, KernelError> => {
      let bindingSet: BindingSetId = 0 as BindingSetId;
      let slice = { offset: 0, length: 0 };

      if (isComputeMode) {
        return builder.addComputePass(passName, {
          textureReads: [readState, bedTex],
          textureWrites: [writeState],
          when: isActive,
          prepare: (frame, res: KernelGraphFrameResources) => {
            bindingSet = 0 as BindingSetId;
            if (!isActive(frame) || compiledShaders === undefined) return;
            slice = res.writeUniform(getUniformBytes());
            const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(sb, 1, readState);
            res.bindTexture(sb, 2, writeState);
            res.bindTexture(sb, 3, bedTex);
            bindingSet = sb.finish();
          },
          encode: (pass, frame) => {
            const inst = slot.boundInstance;
            if (!isActive(frame) || !inst || !bindingSet || !compiledShaders) return;
            const gx = Math.ceil(inst.widthPx / COMPUTE_WORKGROUP_SIZE);
            const gy = Math.ceil(inst.heightPx / COMPUTE_WORKGROUP_SIZE);
            pass.dispatch(
              compiledShaders.substepShader,
              bindingSet,
              slice.offset,
              slice.length,
              gx,
              gy,
              1,
            );
            onComplete?.();
          },
        });
      }

      return builder.addRasterPass(passName, {
        reads: [readState, bedTex],
        colorAttachments: [{ target: writeState, loadOp: 'clear', storeOp: 'store', clearColor }],
        when: isActive,
        prepare: (frame, res: KernelGraphFrameResources) => {
          bindingSet = 0 as BindingSetId;
          if (!isActive(frame) || compiledShaders === undefined) return;
          slice = res.writeUniform(getUniformBytes());
          const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(sb, 1, readState);
          res.bindTexture(sb, 2, bedTex);
          bindingSet = sb.finish();
        },
        encode: (pass, frame) => {
          const inst = slot.boundInstance;
          if (!isActive(frame) || !inst || !bindingSet || !compiledShaders) return;
          pass.setViewport(0, 0, inst.widthPx, inst.heightPx, 0, 1);
          pass.setScissor(0, 0, inst.widthPx, inst.heightPx);
          pass.drawFullscreen(
            compiledShaders.substepShader,
            bindingSet,
            slice.offset,
            slice.length,
          );
          onComplete?.();
        },
      });
    };

    for (let subIdx = 0; subIdx < maxSubsteps; subIdx++) {
      const pair = slot.substepUniforms[subIdx];
      if (!pair) continue;
      const isSubstepActive = (frame?: KernelStandardPipelineFrame) =>
        !isReflectionCaptureSubView(frame) &&
        !handle.disposed &&
        slot.boundInstance !== undefined &&
        slot.needsSubsteps &&
        subIdx < slot.scheduledSubsteps &&
        compiledShaders !== undefined;

      // Pass A: stateA -> stateB (SimStage[3..7] PreSim + OverlapDistribute + Bicubic Advect + FoamSpread)
      const passARes = addSingleSubstepStagePass(
        `${prefix}.sub${subIdx}.presim-advect`,
        stateATex,
        stateBTex,
        () => pair.pass0Bytes,
        isSubstepActive,
      );
      if (!passARes.ok) return passARes;

      // Pass B: stateB -> stateA (SimStage[8..10] ExtrapolateHeight + MAC UpdateVelocity + UpdateDepth)
      const passBRes = addSingleSubstepStagePass(
        `${prefix}.sub${subIdx}.momentum-depth`,
        stateBTex,
        stateATex,
        () => pair.pass1Bytes,
        isSubstepActive,
        () => {
          if (slot.boundInstance) {
            slot.boundInstance.hasCommittedState = true;
            slot.boundInstance.stepCount += 1;
          }
          totalSubstepsDispatched += 1;
          if (subIdx + 1 >= slot.scheduledSubsteps) {
            slot.needsSubsteps = false;
          }
        },
      );
      if (!passBRes.ok) return passBRes;
    }

    const addFieldOutputPass = (
      passName: string,
      target: KernelGraphTextureHandle,
      getUniformBytes: () => Uint8Array,
      isActive: (frame?: KernelStandardPipelineFrame) => boolean,
      onComplete?: () => void,
    ): Result<void, KernelError> => {
      let bindingSet: BindingSetId = 0 as BindingSetId;
      let slice = { offset: 0, length: 0 };

      if (isComputeMode) {
        return builder.addComputePass(passName, {
          textureReads: [stateATex, bedTex],
          textureWrites: [target],
          when: isActive,
          prepare: (frame, res: KernelGraphFrameResources) => {
            bindingSet = 0 as BindingSetId;
            if (!isActive(frame) || compiledShaders === undefined) return;
            slice = res.writeUniform(getUniformBytes());
            const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(sb, 1, stateATex);
            res.bindTexture(sb, 2, target);
            res.bindTexture(sb, 3, bedTex);
            bindingSet = sb.finish();
          },
          encode: (pass, frame) => {
            const inst = slot.boundInstance;
            if (!isActive(frame) || !inst || !bindingSet || !compiledShaders) return;
            const gx = Math.ceil(inst.widthPx / COMPUTE_WORKGROUP_SIZE);
            const gy = Math.ceil(inst.heightPx / COMPUTE_WORKGROUP_SIZE);
            pass.dispatch(
              compiledShaders.fieldShader,
              bindingSet,
              slice.offset,
              slice.length,
              gx,
              gy,
              1,
            );
            onComplete?.();
          },
        });
      }

      return builder.addRasterPass(passName, {
        reads: [stateATex, bedTex],
        colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store', clearColor }],
        when: isActive,
        prepare: (frame, res: KernelGraphFrameResources) => {
          bindingSet = 0 as BindingSetId;
          if (!isActive(frame) || compiledShaders === undefined) return;
          slice = res.writeUniform(getUniformBytes());
          const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(sb, 1, stateATex);
          res.bindTexture(sb, 2, bedTex);
          bindingSet = sb.finish();
        },
        encode: (pass, frame) => {
          const inst = slot.boundInstance;
          if (!isActive(frame) || !inst || !bindingSet || !compiledShaders) return;
          pass.setViewport(0, 0, inst.widthPx, inst.heightPx, 0, 1);
          pass.setScissor(0, 0, inst.widthPx, inst.heightPx);
          pass.drawFullscreen(compiledShaders.fieldShader, bindingSet, slice.offset, slice.length);
          onComplete?.();
        },
      });
    };

    const normalPassRes = addFieldOutputPass(
      `${prefix}.normal-field`,
      normalRtTex,
      () => slot.normalFieldUniformBytes,
      (frame) =>
        !isReflectionCaptureSubView(frame) &&
        !handle.disposed &&
        slot.boundInstance !== undefined &&
        slot.needsNormalField &&
        compiledShaders !== undefined,
      () => {
        if (slot.boundInstance) {
          slot.boundInstance.hasValidField = true;
        }
        slot.needsNormalField = false;
      },
    );
    if (!normalPassRes.ok) return normalPassRes;

    const velocityPassRes = addFieldOutputPass(
      `${prefix}.velocity-field`,
      velocityRtTex,
      () => slot.velocityFieldUniformBytes,
      (frame) =>
        !isReflectionCaptureSubView(frame) &&
        !handle.disposed &&
        slot.boundInstance !== undefined &&
        slot.boundInstance.velocityRtTexture !== undefined &&
        slot.needsVelocityField &&
        compiledShaders !== undefined,
      () => {
        slot.needsVelocityField = false;
      },
    );
    if (!velocityPassRes.ok) return velocityPassRes;

    const installBakeForFormat = (bakeFmt: WaterFluidBakeFormat): Result<void, KernelError> => {
      const suffix = bakeFmt === 'rgba32float' ? 'f32' : 'f16';
      const bakeGridRes = builder.importTexture(
        `${prefix}.bake-grid.${suffix}`,
        { format: bakeFmt },
        () =>
          slot.boundInstance?.bakeFormat === bakeFmt &&
          slot.boundInstance.bakeGridTexture !== undefined
            ? slot.boundInstance.bakeGridTexture
            : (0 as TextureId),
      );
      if (!bakeGridRes.ok) return bakeGridRes;

      const bakeNormalRes = builder.importTexture(
        `${prefix}.bake-normal.${suffix}`,
        { format: bakeFmt },
        () =>
          slot.boundInstance?.bakeFormat === bakeFmt &&
          slot.boundInstance.bakeNormalTexture !== undefined
            ? slot.boundInstance.bakeNormalTexture
            : (0 as TextureId),
      );
      if (!bakeNormalRes.ok) return bakeNormalRes;

      const isBakeActive = (frame?: KernelStandardPipelineFrame) =>
        !isReflectionCaptureSubView(frame) &&
        !handle.disposed &&
        slot.boundInstance !== undefined &&
        slot.needsBakeFormat === bakeFmt &&
        slot.boundInstance.bakeFormat === bakeFmt &&
        slot.boundInstance.bakeGridTexture !== undefined &&
        slot.boundInstance.bakeNormalTexture !== undefined &&
        compiledShaders !== undefined;

      let bindingSet: BindingSetId = 0 as BindingSetId;
      let slice = { offset: 0, length: 0 };

      if (isComputeMode) {
        return builder.addComputePass(`${prefix}.river-bake.${suffix}`, {
          textureReads: [stateATex, bedTex],
          textureWrites: [bakeGridRes.value, bakeNormalRes.value],
          when: isBakeActive,
          prepare: (frame, res: KernelGraphFrameResources) => {
            bindingSet = 0 as BindingSetId;
            if (!isBakeActive(frame) || compiledShaders === undefined) return;
            slice = res.writeUniform(slot.bakeUniformBytes);
            const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(sb, 1, stateATex);
            res.bindTexture(sb, 2, bakeGridRes.value);
            res.bindTexture(sb, 3, bedTex);
            res.bindTexture(sb, 4, bakeNormalRes.value);
            bindingSet = sb.finish();
          },
          encode: (pass, frame) => {
            const inst = slot.boundInstance;
            if (!isBakeActive(frame) || !inst || !bindingSet || !compiledShaders) return;
            const shader =
              bakeFmt === 'rgba32float'
                ? compiledShaders.bakeShader32
                : compiledShaders.bakeShader16;
            const gx = Math.ceil(inst.widthPx / COMPUTE_WORKGROUP_SIZE);
            const gy = Math.ceil(inst.heightPx / COMPUTE_WORKGROUP_SIZE);
            pass.dispatch(shader, bindingSet, slice.offset, slice.length, gx, gy, 1);
            inst.hasValidBake = true;
            slot.needsBakeFormat = undefined;
          },
        });
      }

      return builder.addRasterPass(`${prefix}.river-bake.${suffix}`, {
        reads: [stateATex, bedTex],
        colorAttachments: [
          { target: bakeGridRes.value, loadOp: 'clear', storeOp: 'store', clearColor },
          { target: bakeNormalRes.value, loadOp: 'clear', storeOp: 'store', clearColor },
        ],
        when: isBakeActive,
        prepare: (frame, res: KernelGraphFrameResources) => {
          bindingSet = 0 as BindingSetId;
          if (!isBakeActive(frame) || compiledShaders === undefined) return;
          slice = res.writeUniform(slot.bakeUniformBytes);
          const sb = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(sb, 1, stateATex);
          res.bindTexture(sb, 2, bedTex);
          bindingSet = sb.finish();
        },
        encode: (pass, frame) => {
          const inst = slot.boundInstance;
          if (!isBakeActive(frame) || !inst || !bindingSet || !compiledShaders) return;
          const shader =
            bakeFmt === 'rgba32float' ? compiledShaders.bakeShader32 : compiledShaders.bakeShader16;
          pass.setViewport(0, 0, inst.widthPx, inst.heightPx, 0, 1);
          pass.setScissor(0, 0, inst.widthPx, inst.heightPx);
          pass.drawFullscreen(shader, bindingSet, slice.offset, slice.length);
          inst.hasValidBake = true;
          slot.needsBakeFormat = undefined;
        },
      });
    };

    const bake16PassRes = installBakeForFormat('rgba16float');
    if (!bake16PassRes.ok) return bake16PassRes;
    if (supportsBake32) {
      const bake32PassRes = installBakeForFormat('rgba32float');
      if (!bake32PassRes.ok) return bake32PassRes;
    }
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage,
    enabled: false,
    ...(options.before !== undefined ? { before: options.before } : {}),
    after: afterPeers,
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    ): Result<void, KernelError> {
      if (!supported) return ok(undefined);
      for (let slotIndex = 0; slotIndex < maxInstances; slotIndex++) {
        const res = installSlotGraphPasses(builder, slotIndex);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  };

  const scheduleFluidSlotSubsteps = (
    slot: FluidExecutionSlot,
    inst: PersistentFluidInstanceState,
    frame: WaterFluidFrameInput,
    widthPx: number,
    heightPx: number,
    prevCenterXZ: readonly [number, number],
    unitShiftXZ: readonly [number, number],
    referenceWaterYM: number,
    bedPack: ReturnType<typeof packZoneBedFields>,
  ): number => {
    const D = SHALLOW_WATER_BODY_SIM_DEFAULTS;
    const rawDt =
      Number.isFinite(frame.deltaSeconds) && frame.deltaSeconds > 0
        ? frame.deltaSeconds
        : D.defaultFrameDeltaSeconds;
    const maxFrameDt = frame.maxFrameDeltaSeconds ?? D.maxFrameDeltaSeconds;
    const clampedFrameDt = Math.min(rawDt, Math.max(1e-4, maxFrameDt));
    const requestedSubsteps = Math.max(
      1,
      Math.min(maxSubsteps, Math.trunc(frame.numSubsteps ?? D.numSubsteps)),
    );
    const activeSubsteps = frame.paused === true && inst.hasCommittedState ? 0 : requestedSubsteps;
    const simDt = clampedFrameDt / Math.max(1, activeSubsteps);
    const dxM = Math.max(
      frame.extentXZ[0] / Math.max(1, widthPx),
      frame.extentXZ[1] / Math.max(1, heightPx),
    );

    for (let subIdx = 0; subIdx < activeSubsteps; subIdx++) {
      const pair = slot.substepUniforms[subIdx];
      if (!pair) continue;
      const isFirstSubstep = subIdx === 0;
      const stateValidBeforeSubstep = inst.hasCommittedState || subIdx > 0;
      const subPrevCenter = isFirstSubstep ? prevCenterXZ : frame.centerXZ;
      const subShift = isFirstSubstep ? unitShiftXZ : ([0.0, 0.0] as const);

      writeSubstepUniformBuffer(
        pair.pass0F32,
        frame,
        subPrevCenter,
        subShift,
        simDt,
        dxM,
        0,
        stateValidBeforeSubstep,
        referenceWaterYM,
        bedPack,
      );
      writeSubstepUniformBuffer(
        pair.pass1F32,
        frame,
        frame.centerXZ,
        [0.0, 0.0],
        simDt,
        dxM,
        1,
        true,
        referenceWaterYM,
        bedPack,
      );
    }

    return activeSubsteps;
  };

  const scheduleFluidSlotOutputs = (
    slot: FluidExecutionSlot,
    inst: PersistentFluidInstanceState,
    frame: WaterFluidFrameInput,
    widthPx: number,
    heightPx: number,
    activeSubsteps: number,
    wantVelocityRt: boolean,
    requestedBakeFmt: WaterFluidBakeFormat | undefined,
    referenceWaterYM: number,
    bedPack: ReturnType<typeof packZoneBedFields>,
  ): void => {
    const willHaveValidState = inst.hasCommittedState || activeSubsteps > 0;
    slot.scheduledSubsteps = activeSubsteps;
    slot.needsSubsteps = activeSubsteps > 0;
    slot.needsNormalField = activeSubsteps > 0 || !inst.hasValidField;
    slot.needsVelocityField =
      wantVelocityRt && inst.velocityRtTexture !== undefined && slot.needsNormalField;
    slot.needsBakeFormat = requestedBakeFmt;

    if (slot.needsNormalField) {
      writeFieldUniformBuffer(
        slot.normalFieldUniformF32,
        frame,
        widthPx,
        heightPx,
        willHaveValidState,
        referenceWaterYM,
        bedPack,
        0,
      );
    }
    if (slot.needsVelocityField) {
      writeFieldUniformBuffer(
        slot.velocityFieldUniformF32,
        frame,
        widthPx,
        heightPx,
        willHaveValidState,
        referenceWaterYM,
        bedPack,
        1,
      );
    }
    if (slot.needsBakeFormat !== undefined) {
      writeFieldUniformBuffer(
        slot.bakeUniformF32,
        frame,
        widthPx,
        heightPx,
        willHaveValidState,
        referenceWaterYM,
        bedPack,
        0,
      );
      inst.hasValidBake = true;
    }

    // Expose same-frame NormalRT immediately so SLW draws bind @group(1) @binding(13) without 1-frame lag
    inst.hasValidField = true;
  };

  const configureFluidFrameSlot = (
    slot: FluidExecutionSlot,
    frame: WaterFluidFrameInput,
    resolveWaterInfo: WaterFluidResolveWaterInfo,
    idleBedTexId: TextureId,
    liveKeys: Set<string>,
  ): Result<void, KernelError> => {
    const widthPx = clampFluidResolutionAxis(frame.resolution[0]);
    const heightPx = clampFluidResolutionAxis(frame.resolution[1]);
    const wantVelocityRt = frame.outputVelocity === true;
    const requestedBakeFmt: WaterFluidBakeFormat | undefined =
      frame.bakeRiver === true
        ? frame.bakeFormat === 'rgba32float' && supportsBake32
          ? 'rgba32float'
          : 'rgba16float'
        : undefined;

    const instRes = ensureInstanceState(frame, widthPx, heightPx, wantVelocityRt, requestedBakeFmt);
    if (!instRes.ok) return instRes;
    const inst = instRes.value;
    liveKeys.add(inst.key);
    inst.bodyGuid = frame.bodyGuid;
    instancesByBodyGuid.set(frame.bodyGuid, inst);

    const waterInfo =
      frame.useWaterInfoTexture !== false ? resolveWaterInfo(frame.bodyGuid) : undefined;
    const referenceWaterYM =
      frame.referenceWaterYM ??
      (waterInfo !== undefined
        ? 0.5 * (waterInfo.context.waterYMinM + waterInfo.context.waterYMaxM)
        : 0.0);
    const flatRestDepthM =
      frame.flatRestDepthM ?? SHALLOW_WATER_BODY_SIM_DEFAULTS.defaultFlatRestDepthM;
    const bedPack = packZoneBedFields(
      waterInfo,
      frame.useWaterInfoTexture !== false,
      flatRestDepthM,
    );
    const useWaterInfoNow = bedPack.useWaterInfoFlag > 0.5;
    if (inst.hasCommittedState && inst.committedUseWaterInfo !== useWaterInfoNow) {
      inst.hasCommittedState = false;
    }
    inst.committedUseWaterInfo = useWaterInfoNow;

    const prevCenterXZ: readonly [number, number] = inst.hasCommittedState
      ? inst.centerXZ
      : [frame.centerXZ[0], frame.centerXZ[1]];
    const unitShiftXZ: readonly [number, number] = inst.hasCommittedState
      ? [
          (frame.centerXZ[0] - prevCenterXZ[0]) / Math.max(frame.extentXZ[0], 1e-5),
          (frame.centerXZ[1] - prevCenterXZ[1]) / Math.max(frame.extentXZ[1], 1e-5),
        ]
      : [0.0, 0.0];

    inst.centerXZ = [frame.centerXZ[0], frame.centerXZ[1]];
    inst.extentXZ = [frame.extentXZ[0], frame.extentXZ[1]];
    inst.referenceWaterYM = referenceWaterYM;

    slot.boundInstance = inst;
    slot.bedTextureId = waterInfo?.texture ?? idleBedTexId;

    const activeSubsteps = scheduleFluidSlotSubsteps(
      slot,
      inst,
      frame,
      widthPx,
      heightPx,
      prevCenterXZ,
      unitShiftXZ,
      referenceWaterYM,
      bedPack,
    );
    scheduleFluidSlotOutputs(
      slot,
      inst,
      frame,
      widthPx,
      heightPx,
      activeSubsteps,
      wantVelocityRt,
      requestedBakeFmt,
      referenceWaterYM,
      bedPack,
    );
    return ok(undefined);
  };

  const setFrames = (
    frames: readonly WaterFluidFrameInput[],
    resolveWaterInfo: WaterFluidResolveWaterInfo,
  ): Result<number, KernelError> => {
    if (handle.disposed || !supported) return ok(0);
    syncDeviceIdentity();
    clearSlotBindings();

    if (frames.length === 0) {
      // V8-202: Release 100% of dynamic solver RTs & idle bed texture when 0 fluid instances remain active
      destroyDynamicInstancesAndIdleBed(true);
      return ok(0);
    }

    const shadersRes = ensureCompiledShaders();
    if (!shadersRes.ok) return shadersRes;
    const idleBedRes = ensureIdleBedTexture();
    if (!idleBedRes.ok) return idleBedRes;

    const liveKeys = new Set<string>();
    instancesByBodyGuid.clear();

    let scheduled = 0;
    for (const frame of frames) {
      if (scheduled >= maxInstances) break;
      if (!(frame.extentXZ[0] > 0 && frame.extentXZ[1] > 0)) continue;
      const slot = executionSlots[scheduled];
      if (!slot) break;
      const slotRes = configureFluidFrameSlot(
        slot,
        frame,
        resolveWaterInfo,
        idleBedRes.value,
        liveKeys,
      );
      if (!slotRes.ok) return slotRes;
      scheduled += 1;
    }

    for (const [key, stale] of instancesByKey) {
      if (!liveKeys.has(key)) {
        destroyInstanceTextures(stale, true);
        instancesByKey.delete(key);
      }
    }

    scheduledSlotCount = scheduled;
    return ok(scheduled);
  };

  const field = (bodyGuid: string): WaterFluidField | undefined => {
    if (handle.disposed || !supported) return undefined;
    const inst = instancesByBodyGuid.get(bodyGuid);
    if (!inst?.hasValidField) return undefined;
    return {
      bodyGuid: inst.bodyGuid,
      texture: inst.normalRtTexture,
      ...(inst.velocityRtTexture !== undefined ? { velocityTexture: inst.velocityRtTexture } : {}),
      centerXZ: inst.centerXZ,
      extentXZ: inst.extentXZ,
      resolution: [inst.widthPx, inst.heightPx],
      referenceWaterYM: inst.referenceWaterYM,
    };
  };

  const bakedRiver = (bodyGuid: string): WaterFluidBakedRiverOutput | undefined => {
    if (handle.disposed || !supported) return undefined;
    const inst = instancesByBodyGuid.get(bodyGuid);
    if (
      !inst?.hasValidBake ||
      inst.bakeFormat === undefined ||
      inst.bakeGridTexture === undefined ||
      inst.bakeNormalTexture === undefined
    ) {
      return undefined;
    }
    return {
      bodyGuid: inst.bodyGuid,
      gridTexture: inst.bakeGridTexture,
      normalTexture: inst.bakeNormalTexture,
      format: inst.bakeFormat,
      centerXZ: inst.centerXZ,
      extentXZ: inst.extentXZ,
      resolution: [inst.widthPx, inst.heightPx],
      referenceWaterYM: inst.referenceWaterYM,
    };
  };

  const inspect = (): WaterFluidKernelFeatureInspection => ({
    mode,
    supported,
    stateFormat,
    activeInstances: instancesByKey.size,
    scheduledInstances: scheduledSlotCount,
    totalSubstepsDispatched,
    instances: Array.from(instancesByKey.values(), (inst) => {
      const boundSlot = executionSlots.find((s) => s.boundInstance === inst);
      return {
        key: inst.key,
        bodyGuid: inst.bodyGuid,
        widthPx: inst.widthPx,
        heightPx: inst.heightPx,
        centerXZ: inst.centerXZ,
        extentXZ: inst.extentXZ,
        stateFormat: inst.stateFormat,
        hasVelocityRt: inst.velocityRtTexture !== undefined,
        hasRiverBake: inst.bakeGridTexture !== undefined && inst.bakeNormalTexture !== undefined,
        scheduledSubsteps: boundSlot?.scheduledSubsteps ?? 0,
        stepCount: inst.stepCount,
        resetRevision: inst.resetRevision,
      };
    }),
  });

  const clear = (): void => {
    if (handle.disposed) return;
    syncDeviceIdentity();
    destroyDynamicInstancesAndIdleBed(true);
  };

  const resetForDeviceLoss = (): void => {
    if (handle.disposed) return;
    boundNativeDevice = assets.nativeGpuDevice?.();
    destroyDynamicInstancesAndIdleBed(false);
    destroyCompiledShaders(false);
  };

  const dispose = (): void => {
    if (handle.disposed) return;
    handle.disposed = true;
    const currentDevice = assets.nativeGpuDevice?.();
    const onLiveDevice = currentDevice === boundNativeDevice;
    destroyDynamicInstancesAndIdleBed(onLiveDevice);
    destroyCompiledShaders(onLiveDevice);
  };

  const handle: {
    feature: KernelRenderFeature<KernelStandardPipelineFrame>;
    mode: WaterFluidExecutionMode;
    supported: boolean;
    disposed: boolean;
    setFrames: typeof setFrames;
    field: typeof field;
    bakedRiver: typeof bakedRiver;
    hasScheduledSteps: () => boolean;
    inspect: typeof inspect;
    clear: typeof clear;
    resetForDeviceLoss: typeof resetForDeviceLoss;
    dispose: typeof dispose;
  } = {
    feature,
    mode,
    supported,
    disposed: false,
    setFrames,
    field,
    bakedRiver,
    hasScheduledSteps: () =>
      !handle.disposed &&
      executionSlots.some(
        (slot) =>
          slot.boundInstance !== undefined &&
          ((slot.needsSubsteps && slot.scheduledSubsteps > 0) ||
            slot.needsNormalField ||
            slot.needsVelocityField ||
            slot.needsBakeFormat !== undefined),
      ),
    inspect,
    clear,
    resetForDeviceLoss,
    dispose,
  };

  return ok(handle);
}
