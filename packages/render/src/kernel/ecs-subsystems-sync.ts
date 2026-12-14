// Automatic ECS -> KernelRenderFeature synchronization for Wave M2B-3 advanced subsystems:
//   - Advanced Water (SLW underwater optics, waterline meniscus, Gerstner caustics, foam)
//   - Volumetric Cloud Layer (`VolumetricCloudLayer`)
//   - Subsurface Scattering (materials with `shadingModel: 'subsurface'` or `subsurfaceOpacity > 0`)
//   - Weighted Blended OIT (`Camera.transparency === TRANSPARENCY_WEIGHTED_BLENDED`)
//   - Stereo Output (`StereoCamera`: off-axis eye projection + side-by-side/top-bottom/anaglyph)
//   - Shadow-Map PCSS state tracking (`DirectionalLight.shadowFilter` pcssMedium / pcssHigh)

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  classifyOitTransparentDraw,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelStandardCameraInput,
  type KernelStandardFogInput,
  type KernelStandardLightInput,
  type KernelStandardSkyboxInput,
  type KernelStandardSkylightInput,
  kernelMat4Invert,
  kernelMat4Multiply,
  type LightShaftsKernelFeatureHandle,
  type LightShaftsKernelFeatureOptions,
  MAX_WATER_ADVANCED_BODIES,
  MAX_WATER_ADVANCED_WAVES,
  OIT_ACCUM_FORMAT,
  type OitCompositeKernelFeatureHandle,
  type OitCompositeKernelFeatureOptions,
  type OitWeightFormat,
  type Result,
  resolveOitWeightFormat,
  type StereoCompositeKernelFeatureHandle,
  type StereoCompositeKernelFeatureOptions,
  type SubsurfaceScatterKernelFeatureHandle,
  type SubsurfaceScatterKernelFeatureOptions,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
  type WaterAdvancedKernelFeatureHandle,
  type WaterAdvancedKernelFeatureOptions,
} from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialRenderState,
  WaterBodyAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { DirectionalShadowFilterValue } from '../components/directional-shadow-filter';
import { LightShafts, resolveLightShafts } from '../components/light-shafts';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { ReflectionProbe } from '../components/reflection-probe';
import { StereoCamera, StereoLayoutValue, stereoFrustumShift } from '../components/stereo-camera';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import type { AtmosphereOptics } from '../environment/ground-solar';
import type { OitDrawEligibility, OitIneligibleReason } from '../oit/eligibility';
import { type CloudSyncHostAdapter, type CloudSyncStatus, EcsCloudSync } from './ecs-cloud-sync';
import type { EcsEnvFrameBinding } from './ecs-env-sync';
import { writePoseMatrixAt } from './ecs-extract';
import type { MaterialUseIndex } from './material-use-index';

const GPU_TEX_USAGE_RENDER_SAMPLE = 0x10 | 0x04 | 0x02 | 0x01;

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision?(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

function getWorldRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  return typeof reg.snapshot === 'function' ? (reg as AssetRegistryLike) : undefined;
}

function readAsset<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const res = snap.value.read<T>(Number(handle));
    return res.ok ? res.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

/** Mean sky radiance of the frame's skylight, as the cloud lighting environment defines it. */
function skylightRadiance(
  sky: KernelStandardSkylightInput | undefined,
): readonly [number, number, number] | undefined {
  if (sky === undefined) return undefined;
  const intensity = sky.intensity ?? 1;
  const ground = sky.groundColor;
  const hemisphere = ground?.some((value) => value !== 0) ?? false;
  const channel = (index: 0 | 1 | 2) =>
    (hemisphere ? (sky.skyColor[index] + (ground?.[index] ?? 0)) * 0.5 : sky.skyColor[index]) *
    intensity;
  return [channel(0), channel(1), channel(2)];
}

interface SyncedWaterBody {
  priority: number;
  ocean: boolean;
  level: number;
  waveAmplitude: number;
  /** Five numbers a wave, as `WaterAdvancedBody.waves`. */
  waves: Float32Array;
  waveCount: number;
  flowX: number;
  flowZ: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

const EMPTY_WATER_BODY: Omit<SyncedWaterBody, 'waves'> = {
  priority: 0,
  ocean: false,
  level: 0,
  waveAmplitude: 0,
  waveCount: 0,
  flowX: 0,
  flowZ: 0,
  minX: 0,
  minZ: 0,
  maxX: 0,
  maxZ: 0,
};

export interface SubsystemsFrameContext {
  readonly atmosphere?: AtmosphereOptics | undefined;
  readonly width: number;
  readonly height: number;
  readonly camera: KernelStandardCameraInput;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly envBinding: EcsEnvFrameBinding;
  /** Materials of the entities the scene source renders this frame. */
  readonly materialUse: MaterialUseIndex;
  /** Entities `collectOitClaimedEntities` marked for weighted blended OIT. */
  readonly oitClaimedEntities?: ReadonlySet<EntityHandle> | undefined;
  /** Whether the active backend can render to `r16float` (`oit-weight` format gate). */
  readonly r16floatRenderable?: boolean | undefined;
  /** Active HDR scene color format paired with WBOIT composite. */
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly renderPath?: 'forward' | 'deferred' | undefined;
  readonly subsurfaceQuality?: 'low' | 'high' | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
}

export interface SubsystemsHostAdapter extends CloudSyncHostAdapter {
  readonly outputFormat: GPUTextureFormat;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  enableWaterAdvanced(
    options?: WaterAdvancedKernelFeatureOptions,
  ): Result<WaterAdvancedKernelFeatureHandle, KernelError>;
  /** The waves a water body entity's surface is drawn with, when the host draws that surface. */
  waterBodyWaves?(entity: number):
    | readonly {
        readonly directionXZ: readonly [number, number];
        readonly amplitudeM: number;
        readonly kPerM: number;
        readonly omegaPerSec: number;
      }[]
    | undefined;
  enableSubsurfaceScatter(
    options?: SubsurfaceScatterKernelFeatureOptions,
  ): Result<SubsurfaceScatterKernelFeatureHandle, KernelError>;
  enableOit(
    options?: OitCompositeKernelFeatureOptions,
  ): Result<OitCompositeKernelFeatureHandle, KernelError>;
  enableStereoComposite(
    options?: StereoCompositeKernelFeatureOptions,
  ): Result<StereoCompositeKernelFeatureHandle, KernelError>;
  enableLightShafts?(
    options?: LightShaftsKernelFeatureOptions,
  ): Result<LightShaftsKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  invalidateFeatureGraph?(): void;
  renderLeftEyeCapture(input: {
    readonly width: number;
    readonly height: number;
    readonly camera: KernelStandardCameraInput;
    readonly lights: readonly KernelStandardLightInput[];
    readonly skylight?: KernelStandardSkylightInput | undefined;
    readonly fog?: KernelStandardFogInput | undefined;
    readonly skybox?: KernelStandardSkyboxInput | undefined;
    readonly envBinding: EcsEnvFrameBinding;
    readonly outputTextureId: TextureId;
    readonly deltaSeconds?: number | undefined;
    readonly elapsedSeconds?: number | undefined;
  }): Result<unknown, KernelError>;
}

export interface CloudLayerMode0Status {
  readonly viewId: string;
  readonly materialIdentity: string;
  readonly historyValid: boolean;
  readonly preparedPhase: number;
  readonly acceptedFrame: number | undefined;
  readonly acceptedPhase: number | undefined;
  readonly resetReasons: readonly string[];
}

export interface SubsystemsSyncStatus {
  readonly waterAdvancedActive: boolean;
  readonly waterUnderwaterActive: boolean;
  readonly waterUnderwaterPostActive: boolean;
  /** Level of the body first in overlap order. */
  readonly waterLevel: number;
  readonly waterBodies: number;
  /** Visible bodies beyond the per-frame limit of the water optics pass. */
  readonly waterBodiesDropped: number;
  readonly volumetricCloudActive: boolean;
  readonly volumetricCloud: CloudSyncStatus;
  readonly cloudMode0?: CloudLayerMode0Status | undefined;
  readonly subsurfaceActive: boolean;
  readonly oitActive: boolean;
  readonly oitTriangleCount: number;
  readonly oitEligibleCount: number;
  readonly oitWeightFormat: OitWeightFormat;
  readonly oitRequestedMode: 'sorted' | 'weighted-blended';
  readonly oitAccumulatedDrawCount: number;
  readonly oitSortedDrawCount: number;
  readonly oitIneligible: Readonly<Record<OitIneligibleReason, number>>;
  readonly stereoActive: boolean;
  readonly stereoLayout: 0 | 1 | 2;
  readonly pcssActive: boolean;
  readonly lightShaftsActive: boolean;
  readonly msaaSampleCount: 1 | 4;
}

/**
 * Populates a 2 m grid-snapped `shadowTarget` anchored around the camera position on directional
 * shadow-casting lights that do not specify an explicit `shadowTarget`, keeping offscreen casters
 * behind the camera inside the cascade frustum regardless of world translation.
 */
export function resolveDirectionalShadowTargets(
  lights: readonly KernelStandardLightInput[],
  cameraPosition: readonly [number, number, number],
): readonly KernelStandardLightInput[] {
  let needsPatch = false;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l?.kind === 'directional' && l.castShadow === true && l.shadowTarget === undefined) {
      needsPatch = true;
      break;
    }
  }
  if (!needsPatch) return lights;
  const target: readonly [number, number, number] = [
    Math.round(cameraPosition[0] * 0.5) * 2,
    Math.round(cameraPosition[1] * 0.5) * 2,
    Math.round(cameraPosition[2] * 0.5) * 2,
  ];
  return lights.map((l) =>
    l.kind === 'directional' && l.castShadow === true && l.shadowTarget === undefined
      ? { ...l, shadowTarget: target }
      : l,
  );
}

function resolveCameraMsaaSampleCount(world: World): 1 | 4 {
  let count: 1 | 4 = 1;
  const q = world.query({ read: [Camera] });
  if (q.ok) {
    let found = false;
    q.value.forEach((row) => {
      if (found) return;
      found = true;
      const aa = row.get(Camera).antialias;
      if (aa === ANTIALIAS_MSAA || aa === ANTIALIAS_MSAA_FXAA) {
        count = 4;
      }
    });
  }
  return count;
}

function extractPrimarySun(world: World): {
  readonly found: boolean;
  readonly towardSun: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly shadowFilter: number;
  readonly sourceAngle: number;
  readonly shadowIntensity: number;
  readonly castShadow: boolean;
} {
  let found = false;
  let castShadow = false;
  let tx = 0.35;
  let ty = 0.8;
  let tz = 0.45;
  let cr = 1;
  let cg = 0.97;
  let cb = 0.92;
  let intensity = 2.2;
  let shadowFilter = 0;
  let sourceAngle = 0.5357;
  let shadowIntensity = 1;

  const q = world.query({ read: [DirectionalLight] });
  if (q.ok) {
    q.value.forEach((row) => {
      const dl = row.get(DirectionalLight);
      if (found && (castShadow || !dl.castShadow)) return;
      const dx = Number(dl.direction[0]);
      const dy = Number(dl.direction[1]);
      const dz = Number(dl.direction[2]);
      const len = Math.hypot(dx, dy, dz) || 1;
      found = true;
      castShadow = dl.castShadow === true;
      tx = -dx / len || 0;
      ty = -dy / len || 0;
      tz = -dz / len || 0;
      cr = Number(dl.color[0]);
      cg = Number(dl.color[1]);
      cb = Number(dl.color[2]);
      intensity = Number.isFinite(dl.intensity) ? Math.max(0, dl.intensity) : 1;
      shadowFilter = dl.shadowFilter;
      sourceAngle = dl.sourceAngle;
      shadowIntensity = Number.isFinite(dl.shadowIntensity) ? dl.shadowIntensity : 1;
    });
  }
  return {
    found,
    towardSun: [tx, ty, tz],
    color: [cr, cg, cb],
    intensity,
    shadowFilter,
    sourceAngle,
    shadowIntensity,
    castShadow,
  };
}

function buildStereoEyeCamera(
  baseCamera: KernelStandardCameraInput,
  camWorld: Float32Array,
  eye: 'left' | 'right',
  eyeSeparation: number,
  convergence: number,
  fov: number,
  aspect: number,
): KernelStandardCameraInput {
  const baseProj = baseCamera.proj;
  if (baseProj === undefined || baseProj.length < 16) return baseCamera;
  const halfOffset = (eye === 'left' ? -0.5 : 0.5) * eyeSeparation;
  const rx = Number(camWorld[0]);
  const ry = Number(camWorld[1]);
  const rz = Number(camWorld[2]);
  const shiftedWorld = new Float32Array(camWorld);
  shiftedWorld[12] = Number(camWorld[12]) + rx * halfOffset;
  shiftedWorld[13] = Number(camWorld[13]) + ry * halfOffset;
  shiftedWorld[14] = Number(camWorld[14]) + rz * halfOffset;
  const view = kernelMat4Invert(shiftedWorld, new Float32Array(16));
  const proj = new Float32Array(baseProj);
  proj[0] = Number(proj[5]) / Math.max(aspect, 1e-6);
  const shift = stereoFrustumShift({ eyeSeparation, convergence }, eye, fov, aspect);
  proj[8] = Number(proj[8]) + shift;
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return {
    ...baseCamera,
    view,
    proj,
    viewProj,
    position: [shiftedWorld[12] as number, shiftedWorld[13] as number, shiftedWorld[14] as number],
  };
}

const IMPLICIT_STRAIGHT_OVER_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const DEFAULT_STANDARD_SURFACE_MODULES = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
  'forgeax_material::default_standard_pbr',
]);

function selectForwardPass(mat: MaterialAsset) {
  const passes = 'passes' in mat ? mat.passes : undefined;
  if (passes === undefined || passes.length === 0) return undefined;
  return (
    passes.find(
      (p) =>
        p.name === 'forward' ||
        (p.renderState?.tags as Record<string, string> | undefined)?.LightMode === 'Forward',
    ) ?? passes[0]
  );
}

function canonicalOitShaderId(
  moduleName: string | undefined,
  surfaceSlot: string | undefined,
): string | undefined {
  if (surfaceSlot !== undefined && !DEFAULT_STANDARD_SURFACE_MODULES.has(surfaceSlot)) {
    return surfaceSlot;
  }
  if (moduleName === undefined) return undefined;
  if (moduleName === 'forgeax_material::unlit') return 'forgeax::default-unlit';
  if (
    moduleName === 'forgeax_material::standard' ||
    moduleName === 'forgeax_material::default_standard_pbr'
  ) {
    return 'forgeax::default-standard-pbr';
  }
  return moduleName;
}

function isMaterialTranslucent(mat: MaterialAsset): boolean {
  const vals = mat.values as Record<string, unknown> | undefined;
  const passes = 'passes' in mat ? mat.passes : undefined;
  const hasBlend = passes?.some((p) => p.renderState?.blend !== undefined) === true;
  const alphaMode = (mat as { readonly alphaMode?: string }).alphaMode ?? vals?.alphaMode;
  const bc = vals?.baseColor as ArrayLike<number> | undefined;
  const opacity = typeof vals?.opacity === 'number' ? vals.opacity : undefined;
  const a = opacity ?? (bc !== undefined && bc.length >= 4 ? Number(bc[3]) : 1);
  if (!hasBlend && alphaMode !== 'blend' && !(a < 0.99)) return false;
  return a > 1e-3;
}

function classifyMaterialAssetForOit(mat: MaterialAsset, skinned: boolean): OitDrawEligibility {
  const pass = selectForwardPass(mat);
  const rawState = pass?.renderState as MaterialRenderState | undefined;
  const effectiveState: MaterialRenderState | undefined =
    rawState?.blend !== undefined ? rawState : { ...rawState, blend: IMPLICIT_STRAIGHT_OVER_BLEND };
  const surfaceSlot = (
    pass?.program as { readonly moduleSlots?: { readonly surface?: string } } | undefined
  )?.moduleSlots?.surface;
  const vals = mat.values as Record<string, unknown> | undefined;
  const transmissionVal = typeof vals?.transmission === 'number' ? vals.transmission : 0;
  const hasTransmissionTex =
    vals?.transmissionTexture !== undefined ||
    (mat as { readonly textures?: Record<string, unknown> }).textures?.transmissionTexture !==
      undefined;
  const domain = (mat as { readonly domain?: string }).domain;
  return classifyOitTransparentDraw({
    materialShaderId: canonicalOitShaderId(pass?.program?.module, surfaceSlot),
    skinned,
    renderState: effectiveState,
    fragmentEntry: pass?.program?.fragmentEntry,
    transmission: Number.isFinite(transmissionVal) ? transmissionVal : 0,
    refraction: vals?.refraction === true || hasTransmissionTex,
    domain,
  });
}

/**
 * Returns the set of visible translucent `MeshRenderer` entities eligible for Weighted Blended OIT
 * for the current frame. Uses canonical `classifyOitTransparentDraw` so additive, multiplicative,
 * transmissive, refractive, decal, depth-writing, skinned, and custom-shader transparent draws
 * remain in the sorted transparent pass without reading or flattening mesh geometry on the CPU.
 */
export function collectOitClaimedEntities(world: World): ReadonlySet<EntityHandle> | undefined {
  let wantOit = false;
  const camQ = world.query({ read: [Camera] });
  if (camQ.ok) {
    camQ.value.forEach((row) => {
      if (row.get(Camera).transparency === TRANSPARENCY_WEIGHTED_BLENDED) {
        wantOit = true;
      }
    });
  }
  if (!wantOit) return undefined;
  const registry = getWorldRegistry(world);
  if (registry === undefined) return undefined;
  const claimed = new Set<EntityHandle>();
  const meshQ = world.query({
    read: [MeshFilter, MeshRenderer, Transform],
    optional: [Visibility, Skin],
  });
  if (meshQ.ok) {
    meshQ.value.forEach((row) => {
      const vis = row.get(Visibility);
      if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
      const matHandle = row.get(MeshRenderer).materials[0];
      if (matHandle === undefined || Number(matHandle) === 0) return;
      const mat = readAsset<MaterialAsset>(registry, matHandle as unknown as AssetHandle);
      if (mat === undefined || !isMaterialTranslucent(mat)) return;
      const eligibility = classifyMaterialAssetForOit(mat, row.get(Skin) !== undefined);
      if (eligibility.eligible) {
        claimed.add(row.entity);
      }
    });
  }
  return claimed.size > 0 ? claimed : undefined;
}

function subsurfaceRadiusByte(radius: number): number {
  return Math.floor(Math.fround(0.5 + Math.fround(255 * Math.fround(Math.fround(radius) / 12))));
}

export interface SubsurfaceProfileEntry {
  readonly id: number;
  readonly key: number;
  readonly radiusPx: number;
  readonly profileRgb: readonly [number, number, number];
  readonly strength: number;
}

export function readSubsurfaceMaterialKey(mat: MaterialAsset):
  | {
      readonly key: number;
      readonly radiusPx: number;
      readonly profileRgb: readonly [number, number, number];
      readonly strength: number;
    }
  | 'invalid-values'
  | undefined {
  const vals = (mat as unknown as { readonly values?: Record<string, unknown> }).values;
  const scatterMask = typeof vals?.scatterMask === 'number' ? vals.scatterMask : 0;
  const shape = vals?.profileShapeMm as ArrayLike<number> | undefined;
  if (shape !== undefined) {
    const r0 = Number(shape[0]);
    const r1 = Number(shape[1]);
    const r2 = Number(shape[2]);
    const validShape =
      shape.length >= 3 &&
      Number.isFinite(r0) &&
      Number.isFinite(r1) &&
      Number.isFinite(r2) &&
      r0 >= 0 &&
      r0 <= 12 &&
      r1 >= 0 &&
      r1 <= 12 &&
      r2 >= 0 &&
      r2 <= 12;
    const validMask = Number.isFinite(scatterMask) && scatterMask >= 0 && scatterMask <= 1;
    if (!validShape || !validMask) {
      return 'invalid-values';
    }
  }
  if (shape === undefined || shape.length < 3) return undefined;
  const sr = Number(shape[0]);
  const sg = Number(shape[1]);
  const sb = Number(shape[2]);
  const maxShape = Math.max(sr, sg, sb);
  const key =
    maxShape > 0
      ? subsurfaceRadiusByte(sr) |
        (subsurfaceRadiusByte(sg) << 8) |
        (subsurfaceRadiusByte(sb) << 16)
      : 0;
  if (!(scatterMask > 0.1 && key !== 0)) {
    return undefined;
  }
  const radiusPx = Math.min(12, Math.max(1, maxShape * 1.5));
  const profileRgb: readonly [number, number, number] = [
    sr / maxShape,
    sg / maxShape,
    sb / maxShape,
  ];
  const strength = Math.min(1, Math.max(0.15, scatterMask));
  return { key, radiusPx, profileRgb, strength };
}

export function extractWorldSubsurfaceProfiles(world: World): readonly SubsurfaceProfileEntry[] {
  const registry = getWorldRegistry(world);
  if (registry === undefined) return [];
  const q = world.query({ read: [MeshRenderer], optional: [Visibility] });
  if (!q.ok) return [];
  const entries: SubsurfaceProfileEntry[] = [];
  const byKey = new Set<number>();
  q.value.forEach((row) => {
    if (row.get(Visibility)?.state === VisibilityStateValue.hidden) return;
    const mats = row.get(MeshRenderer).materials;
    for (let i = 0; i < mats.length; i++) {
      const h = mats[i];
      if (h === undefined || Number(h) <= 0) continue;
      const mat = readAsset<MaterialAsset>(registry, h as unknown as AssetHandle);
      if (mat === undefined) continue;
      const parsed = readSubsurfaceMaterialKey(mat);
      if (parsed === undefined || parsed === 'invalid-values') continue;
      if (!byKey.has(parsed.key)) {
        byKey.add(parsed.key);
        if (entries.length < 16) {
          entries.push({ id: entries.length + 1, ...parsed });
        }
      }
    }
  });
  return entries;
}

type WaterBodyWaves = NonNullable<ReturnType<NonNullable<SubsystemsHostAdapter['waterBodyWaves']>>>;

/** The largest waves of those the surface is drawn with, largest first. */
function writeLargestWaves(body: SyncedWaterBody, waves: WaterBodyWaves): void {
  body.waveCount = Math.min(MAX_WATER_ADVANCED_WAVES, waves.length);
  let below = Number.POSITIVE_INFINITY;
  let belowIndex = -1;
  for (let slot = 0; slot < body.waveCount; slot++) {
    let pick = -1;
    for (let index = 0; index < waves.length; index++) {
      const amplitude = (waves[index] as (typeof waves)[number]).amplitudeM;
      // Equal amplitudes are taken in list order.
      if (amplitude > below || (amplitude === below && index <= belowIndex)) continue;
      if (pick < 0 || amplitude > (waves[pick] as (typeof waves)[number]).amplitudeM) pick = index;
    }
    const wave = waves[pick] as (typeof waves)[number];
    below = wave.amplitudeM;
    belowIndex = pick;
    body.waves[slot * 5] = wave.directionXZ[0];
    body.waves[slot * 5 + 1] = wave.directionXZ[1];
    body.waves[slot * 5 + 2] = wave.amplitudeM;
    body.waves[slot * 5 + 3] = wave.kPerM;
    body.waves[slot * 5 + 4] = wave.omegaPerSec;
  }
}

function writeWaterBodyFlow(body: SyncedWaterBody, asset: WaterBodyAsset): void {
  // A river flows along its course at the mean of its authored speeds.
  body.flowX = 0;
  body.flowZ = 0;
  const points = asset.spline.points;
  const first = points[0];
  const last = points[points.length - 1];
  if (asset.type === 'river' && first !== undefined && last !== undefined) {
    const dx = last.positionM[0] - first.positionM[0];
    const dz = last.positionM[2] - first.positionM[2];
    const length = Math.hypot(dx, dz);
    let speed = 0;
    for (const point of points) speed += point.velocityMPerSec;
    if (length > 0) {
      body.flowX = (dx / length) * (speed / points.length);
      body.flowZ = (dz / length) * (speed / points.length);
    }
  }
}

/** World-space XZ bounds: the body's own footprint, or its ocean square around (x, z). */
function writeWaterBodyBounds(
  body: SyncedWaterBody,
  asset: WaterBodyAsset,
  x: number,
  z: number,
): void {
  const extent = asset.oceanExtentM;
  if (extent === undefined && asset.queryFootprint.length > 0) {
    // A lake or river covers its own footprint, not a default ocean square.
    let minX = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    for (const point of asset.queryFootprint) {
      minX = Math.min(minX, point[0]);
      maxX = Math.max(maxX, point[0]);
      minZ = Math.min(minZ, point[1]);
      maxZ = Math.max(maxZ, point[1]);
    }
    body.minX = minX + x;
    body.maxX = maxX + x;
    body.minZ = minZ + z;
    body.maxZ = maxZ + z;
  } else {
    const halfX = (extent?.[0] ?? 512) * 0.5;
    const halfZ = (extent?.[1] ?? 512) * 0.5;
    const cx = (asset.oceanCenterM?.[0] ?? 0) + x;
    const cz = (asset.oceanCenterM?.[1] ?? 0) + z;
    body.minX = cx - halfX;
    body.maxX = cx + halfX;
    body.minZ = cz - halfZ;
    body.maxZ = cz + halfZ;
  }
}

/**
 * Coordinates Wave M2B-3 advanced render subsystems on `KernelRenderHost`:
 * WaterAdvanced, VolumetricCloud, SubsurfaceScatter, OIT, StereoComposite, and PCSS.
 */
export class EcsSubsystemsSync {
  private waterHandle: WaterAdvancedKernelFeatureHandle | undefined;
  private waterEnabled = false;
  private waterUnderwater = false;
  private waterUnderwaterPost = false;
  private waterLevel = 0;
  private waterCameraUnderwater = false;
  private waterBodyCount = 0;
  private waterBodiesDropped = 0;
  private readonly waterBodies: SyncedWaterBody[] = [];
  private readonly publishedWaterBodies: Array<{
    level: number;
    waveAmplitude: number;
    waves: Float32Array;
    waveCount: number;
    flowXZ: [number, number];
    boundsMinXZ: [number, number];
    boundsMaxXZ: [number, number];
  }> = [];

  get isCameraUnderwater(): boolean {
    return this.waterCameraUnderwater;
  }

  get isOitActive(): boolean {
    return this.oitEnabled;
  }

  private cloudSync = new EcsCloudSync();

  private sssHandle: SubsurfaceScatterKernelFeatureHandle | undefined;
  private sssEnabled = false;

  private oitHandle: OitCompositeKernelFeatureHandle | undefined;
  private oitEnabled = false;
  private oitTriangleCount = 0;
  private oitWeightFormat: OitWeightFormat = 'r16float';
  private oitRequestedMode: 'sorted' | 'weighted-blended' = 'sorted';
  private oitAccumulatedDrawCount = 0;
  private oitSortedDrawCount = 0;
  private oitIneligible: Record<OitIneligibleReason, number> = {
    'blend-not-eligible': 0,
    'depth-write-enabled': 0,
    'program-without-oit-output': 0,
  };

  private stereoHandle: StereoCompositeKernelFeatureHandle | undefined;
  private stereoEnabled = false;
  private stereoLayout: 0 | 1 | 2 = 0;
  private stereoLeftTexId: TextureId | undefined;
  private stereoRightTexId: TextureId | undefined;
  private stereoLeftW = 0;
  private stereoLeftH = 0;

  private pcssEnabled = false;

  private lightShaftsHandle: LightShaftsKernelFeatureHandle | undefined;
  private lightShaftsEnabled = false;

  private msaaSampleCount: 1 | 4 = 1;

  private readonly matScratch = new Float32Array(16);
  /**
   * Materials read by this sync, kept across frames while their asset revision holds: reading a
   * MaterialAsset copies it, so a frame reads only materials that changed or newly came into use.
   * Entries a frame did not read are dropped at its end.
   */
  private readonly materialReads = new Map<
    number,
    { revision: number | undefined; value: MaterialAsset | undefined; frame: number }
  >();
  private materialFrame = 0;

  private readFrameMaterial(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): MaterialAsset | undefined {
    const key = Number(handle);
    const cached = this.materialReads.get(key);
    if (cached?.frame === this.materialFrame) return cached.value;
    const current = registry.revision?.(handle);
    const revision = current?.ok === true ? current.value : undefined;
    if (cached !== undefined && revision !== undefined && cached.revision === revision) {
      cached.frame = this.materialFrame;
      return cached.value;
    }
    const value = readAsset<MaterialAsset>(registry, handle);
    this.materialReads.set(key, { revision, value, frame: this.materialFrame });
    return value;
  }

  /**
   * Synchronizes all Wave M2B-3/M2B-4 subsystems for the current frame.
   * Returns an optionally adjusted main-display camera (4x MSAA sampleCount and/or StereoCamera right-eye offset).
   */
  sync(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: SubsystemsHostAdapter,
    ctx: SubsystemsFrameContext,
  ): KernelStandardCameraInput {
    this.materialFrame++;
    try {
      const registry = getWorldRegistry(world);
      const sun = extractPrimarySun(world);
      this.syncWaterAdvanced(world, registry, host, sun.towardSun, ctx.camera.position);
      this.cloudSync.sync(world, host, sun, skylightRadiance(ctx.skylight), ctx.atmosphere);
      this.syncSubsurface(
        world,
        registry,
        host,
        ctx.materialUse,
        ctx.renderPath,
        ctx.subsurfaceQuality,
      );
      this.syncOit(world, registry, host, ctx);
      this.syncPcss(sun);
      this.syncLightShafts(world, host, sun);
      this.msaaSampleCount = resolveCameraMsaaSampleCount(world);
      const camWithMsaa =
        this.msaaSampleCount === 4 && ctx.camera.sampleCount === undefined
          ? { ...ctx.camera, sampleCount: 4 as const }
          : ctx.camera;
      return this.syncStereo(world, assets, host, { ...ctx, camera: camWithMsaa });
    } finally {
      for (const [key, read] of this.materialReads)
        if (read.frame !== this.materialFrame) this.materialReads.delete(key);
    }
  }

  private syncWaterAdvanced(
    world: World,
    registry: AssetRegistryLike | undefined,
    host: SubsystemsHostAdapter,
    towardSun: readonly [number, number, number],
    camPos: readonly [number, number, number],
  ): void {
    const bodies = this.waterBodies;
    let count = 0;
    let visible = 0;
    const q = world.query({ read: [WaterBodyInstance], optional: [Transform, GlobalTransform] });
    if (q.ok && registry !== undefined) {
      q.value.forEach((row) => {
        const asset = readAsset<WaterBodyAsset>(registry, row.get(WaterBodyInstance).body);
        if (asset === undefined || asset.renderOptions?.visible === false) return;
        visible++;
        if (count === MAX_WATER_ADVANCED_BODIES) return;
        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
        const x = Number(this.matScratch[12]);
        const z = Number(this.matScratch[14]);
        const body = bodies[count] ?? {
          ...EMPTY_WATER_BODY,
          waves: new Float32Array(MAX_WATER_ADVANCED_WAVES * 5),
        };
        bodies[count] = body;
        count++;
        body.priority = asset.overlapPriority;
        body.ocean = asset.type === 'ocean';
        body.level = asset.baseHeightM + (asset.heightOffsetM ?? 0) + Number(this.matScratch[13]);
        body.waveAmplitude = Math.max(0.02, Math.min(1.5, asset.maxWaveHeightM ?? 0.2)) * 0.35;
        const waves = host.waterBodyWaves?.(Number(row.entity)) ?? [];
        writeLargestWaves(body, waves);
        writeWaterBodyFlow(body, asset);
        writeWaterBodyBounds(body, asset, x, z);
      });
    }
    const found = count > 0;

    if (found && registry !== undefined) {
      // An ocean fills its water zone, and so does a body that is alone in the scene.
      const zq = world.query({ read: [WaterZoneInstance] });
      if (zq.ok) {
        zq.value.forEach((row) => {
          const z = readAsset<WaterZoneAsset>(registry, row.get(WaterZoneInstance).zone);
          if (z === undefined) return;
          for (let index = 0; index < count; index++) {
            const body = bodies[index] as SyncedWaterBody;
            if (!body.ocean && count > 1) continue;
            body.minX = Math.min(body.minX, -z.extentM.spanXM * 0.5);
            body.maxX = Math.max(body.maxX, z.extentM.spanXM * 0.5);
            body.minZ = Math.min(body.minZ, -z.extentM.spanZM * 0.5);
            body.maxZ = Math.max(body.maxZ, z.extentM.spanZM * 0.5);
          }
        });
      }
    }
    // Overlap order: higher priority first, then the higher surface, so a lake above sea level
    // wins inside an ocean's bounds. Insertion sort over at most eight rows.
    for (let index = 1; index < count; index++) {
      const body = bodies[index] as SyncedWaterBody;
      let at = index;
      while (at > 0) {
        const before = bodies[at - 1] as SyncedWaterBody;
        if (
          before.priority > body.priority ||
          (before.priority === body.priority && before.level >= body.level)
        )
          break;
        bodies[at] = before;
        at--;
      }
      bodies[at] = body;
    }
    const published = this.publishedWaterBodies;
    published.length = count;
    for (let index = 0; index < count; index++) {
      const body = bodies[index] as SyncedWaterBody;
      const row = published[index] ?? {
        level: 0,
        waveAmplitude: 0,
        waves: body.waves,
        waveCount: 0,
        flowXZ: [0, 0],
        boundsMinXZ: [0, 0],
        boundsMaxXZ: [0, 0],
      };
      published[index] = row;
      row.level = body.level;
      row.waveAmplitude = body.waveAmplitude;
      row.waves = body.waves;
      row.waveCount = body.waveCount;
      row.flowXZ[0] = body.flowX;
      row.flowXZ[1] = body.flowZ;
      row.boundsMinXZ[0] = body.minX;
      row.boundsMinXZ[1] = body.minZ;
      row.boundsMaxXZ[0] = body.maxX;
      row.boundsMaxXZ[1] = body.maxZ;
    }

    this.waterLevel = found ? (bodies[0] as SyncedWaterBody).level : 0;
    this.waterBodyCount = count;
    this.waterBodiesDropped = visible - count;
    let postProcessingEnabled = true;
    const camQ = world.query({ read: [Camera] });
    if (camQ.ok) {
      let seenCam = false;
      camQ.value.forEach((row) => {
        if (seenCam) return;
        seenCam = true;
        if (row.get(Camera).postProcessing === false) postProcessingEnabled = false;
      });
    }
    let underwater = false;
    for (let index = 0; index < count; index++) {
      const body = bodies[index] as SyncedWaterBody;
      if (
        camPos[0] >= body.minX &&
        camPos[0] <= body.maxX &&
        camPos[2] >= body.minZ &&
        camPos[2] <= body.maxZ
      ) {
        underwater = camPos[1] < body.level;
        break;
      }
    }
    this.waterUnderwater = underwater;
    this.waterCameraUnderwater = underwater;
    this.waterUnderwaterPost = underwater && postProcessingEnabled;
    const shouldEnable = found && postProcessingEnabled;
    if (shouldEnable && this.waterHandle === undefined) {
      const created = host.enableWaterAdvanced({ enabled: true, stage: 'post' });
      if (created.ok) {
        this.waterHandle = created.value;
        this.waterEnabled = true;
      }
    }
    if (this.waterHandle === undefined) return;
    this.waterHandle.setParams({
      active: shouldEnable,
      bodies: published,
      sunDirection: towardSun,
      aboveWaterSurfaceHandled: true,
    });
    if (this.waterEnabled !== shouldEnable) {
      host.setFeatureEnabled(this.waterHandle.featureName, shouldEnable);
      this.waterEnabled = shouldEnable;
    }
  }

  private syncSubsurface(
    world: World,
    registry: AssetRegistryLike | undefined,
    host: SubsystemsHostAdapter,
    materialUse: MaterialUseIndex,
    renderPath?: 'forward' | 'deferred',
    subsurfaceQuality?: 'low' | 'high',
  ): void {
    let first:
      | {
          readonly key: number;
          readonly radiusPx: number;
          readonly profileRgb: readonly [number, number, number];
          readonly strength: number;
        }
      | undefined;
    const distinctKeys: number[] = [];
    const seenKeys = new Set<number>();
    if (registry !== undefined && renderPath !== 'forward') {
      for (const key of materialUse.materials()) {
        const mat = this.readFrameMaterial(registry, key as unknown as AssetHandle);
        if (mat === undefined) continue;
        const parsed = readSubsurfaceMaterialKey(mat);
        if (parsed === 'invalid-values') {
          throw RhiError.invalidDescriptor(
            'profileShapeMm RGB in [0,12] millimetres and mask in [0,1]',
            'repair the ordinary MaterialAsset values and re-cook the same GUID',
          );
        }
        if (parsed !== undefined) {
          first ??= parsed;
          if (!seenKeys.has(parsed.key)) {
            seenKeys.add(parsed.key);
            distinctKeys.push(parsed.key);
          }
        }
      }
    }

    if (distinctKeys.length > 16) {
      throw RhiError.invalidDescriptor(
        'at most 16 active subsurface RGB profiles per view',
        'reduce the distinct radius tuples in the ordinary material roster',
      );
    }

    const active = first !== undefined;
    if (active && renderPath === 'deferred') {
      const probeQ = world.query({ read: [ReflectionProbe] });
      let hasProbe = false;
      if (probeQ.ok) {
        probeQ.value.forEach(() => {
          hasProbe = true;
        });
      }
      if (hasProbe) {
        throw RhiError.invalidDescriptor(
          'single-sample Deferred subsurface display/target view (GI requires the Default GBuffer)',
          'select the supported Standard profile and remove the unsupported combination',
        );
      }
    }

    if (active && this.sssHandle === undefined) {
      const created = host.enableSubsurfaceScatter({ enabled: true });
      if (created.ok) {
        this.sssHandle = created.value;
        this.sssEnabled = true;
      }
    }
    if (this.sssHandle === undefined) return;
    this.sssHandle.setParams(
      first !== undefined
        ? {
            active: true,
            quality: subsurfaceQuality ?? 'high',
            compactProfiles: distinctKeys,
            radiusPx: first.radiusPx,
            profileRgb: first.profileRgb,
            strength: first.strength,
          }
        : { active: false },
    );
    if (this.sssEnabled !== active) {
      host.setFeatureEnabled(this.sssHandle.featureName, active);
      this.sssEnabled = active;
    }
  }

  /**
   * Classifies translucent entities tracked in `materialUse` without reading mesh vertex data or
   * mutating scene meshes. Under `sorted`, all translucent draws stay sorted; under
   * `weighted-blended`, eligible draws count toward GPU `standard-oit-accumulate` while
   * ineligible draws (additive/multiplicative/custom blend, depthWrite, transmission, refraction,
   * decals, skinned, custom shader) stay in `standard-transparent`.
   */
  private tallyMaterialUseTranslucent(
    world: World,
    registry: AssetRegistryLike,
    materialUse: MaterialUseIndex,
    claimed: ReadonlySet<EntityHandle> | undefined,
    wantOit: boolean,
    ineligible: Record<OitIneligibleReason, number>,
  ): { readonly eligibleDraws: number; readonly sortedDraws: number } {
    let eligibleDraws = 0;
    let sortedDraws = 0;
    for (const key of materialUse.materials()) {
      const users = materialUse.usersOfFirstSlot(key);
      if (users.size === 0) continue;
      const mat = this.readFrameMaterial(registry, key as unknown as AssetHandle);
      if (mat === undefined || !isMaterialTranslucent(mat)) continue;
      if (!wantOit) {
        sortedDraws += users.size;
        continue;
      }
      const rigid = classifyMaterialAssetForOit(mat, false);
      if (!rigid.eligible) {
        sortedDraws += users.size;
        ineligible[rigid.reason] += users.size;
        continue;
      }
      for (const entity of users) {
        if (claimed?.has(entity) === true) continue;
        if (world.hasComponent(entity, Skin)) {
          sortedDraws += 1;
          ineligible['program-without-oit-output'] += 1;
        } else {
          eligibleDraws += 1;
        }
      }
    }
    return { eligibleDraws, sortedDraws };
  }

  /** Counts eligible WBOIT draws among claimed entities using material metadata only (zero CPU mesh reads). */
  private countClaimedEligibleDraws(
    world: World,
    registry: AssetRegistryLike,
    claimed: ReadonlySet<EntityHandle> | undefined,
    wantOit: boolean,
  ): number {
    if (!wantOit || claimed === undefined || claimed.size === 0) return 0;
    let eligibleDraws = 0;
    for (const entity of claimed) {
      const renderer = world.get(entity, MeshRenderer);
      if (!renderer.ok) continue;
      const matHandle = renderer.value.materials[0];
      if (matHandle === undefined) continue;
      const mat = this.readFrameMaterial(registry, matHandle as unknown as AssetHandle);
      if (mat === undefined || !isMaterialTranslucent(mat)) continue;
      if (classifyMaterialAssetForOit(mat, world.hasComponent(entity, Skin)).eligible) {
        eligibleDraws += 1;
      }
    }
    return eligibleDraws;
  }

  private syncOit(
    world: World,
    registry: AssetRegistryLike | undefined,
    host: SubsystemsHostAdapter,
    ctx: SubsystemsFrameContext,
  ): void {
    let wantOit = false;
    const camQ = world.query({ read: [Camera] });
    if (camQ.ok) {
      camQ.value.forEach((row) => {
        if (row.get(Camera).transparency === TRANSPARENCY_WEIGHTED_BLENDED) {
          wantOit = true;
        }
      });
    }
    this.oitRequestedMode = wantOit ? 'weighted-blended' : 'sorted';

    const r16floatRenderable = ctx.r16floatRenderable ?? host.r16floatRenderable ?? true;
    const hdrFormat = ctx.hdrFormat ?? host.hdrFormat ?? OIT_ACCUM_FORMAT;
    this.oitWeightFormat = resolveOitWeightFormat(r16floatRenderable);

    const ineligible: Record<OitIneligibleReason, number> = {
      'blend-not-eligible': 0,
      'depth-write-enabled': 0,
      'program-without-oit-output': 0,
    };
    let eligibleCount = 0;
    let sortedDraws = 0;
    if (registry !== undefined) {
      const tallied = this.tallyMaterialUseTranslucent(
        world,
        registry,
        ctx.materialUse,
        ctx.oitClaimedEntities,
        wantOit,
        ineligible,
      );
      sortedDraws = tallied.sortedDraws;
      eligibleCount =
        tallied.eligibleDraws +
        this.countClaimedEligibleDraws(world, registry, ctx.oitClaimedEntities, wantOit);
    }

    this.oitAccumulatedDrawCount = eligibleCount;
    this.oitSortedDrawCount = sortedDraws;
    this.oitIneligible = ineligible;
    // Retired CPU 65k-triangle flattening: GPU `standard-oit-accumulate` renders ECS meshes directly.
    this.oitTriangleCount = 0;

    const active = wantOit && eligibleCount > 0;
    if (active && this.oitHandle === undefined) {
      const created = host.enableOit({ enabled: true, hdrFormat, r16floatRenderable });
      if (created.ok) {
        this.oitHandle = created.value;
        this.oitEnabled = true;
      }
    }
    if (this.oitHandle === undefined) return;
    if (active) {
      this.oitHandle.setState({
        enabled: true,
        eligibleCount,
        r16floatRenderable,
        hdrFormat,
      });
    } else {
      this.oitHandle.clear();
    }
    if (this.oitEnabled !== active) {
      host.setFeatureEnabled(this.oitHandle.featureName, active);
      this.oitEnabled = active;
    }
  }

  private syncPcss(sun: ReturnType<typeof extractPrimarySun>): void {
    const isMedium = sun.shadowFilter === DirectionalShadowFilterValue.pcssMedium;
    const isHigh = sun.shadowFilter === DirectionalShadowFilterValue.pcssHigh;
    // Shadow-map PCSS executes natively inside `shared-shaders.ts` (`shadow_dir_pcss`).
    this.pcssEnabled = sun.found && sun.castShadow && (isMedium || isHigh);
  }

  private ensureStereoEyeTextures(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    width: number,
    height: number,
  ): { readonly leftTexId: TextureId; readonly rightTexId: TextureId } | undefined {
    if (
      this.stereoLeftTexId !== undefined &&
      this.stereoRightTexId !== undefined &&
      this.stereoLeftW === width &&
      this.stereoLeftH === height
    ) {
      return { leftTexId: this.stereoLeftTexId, rightTexId: this.stereoRightTexId };
    }
    if (this.stereoLeftTexId !== undefined) {
      assets.destroyTexture(this.stereoLeftTexId);
      this.stereoLeftTexId = undefined;
    }
    if (this.stereoRightTexId !== undefined) {
      assets.destroyTexture(this.stereoRightTexId);
      this.stereoRightTexId = undefined;
    }
    const createdLeft = assets.createTexture({
      width,
      height,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: GPU_TEX_USAGE_RENDER_SAMPLE,
      label: 'ecs.stereo.left-eye',
    });
    if (!createdLeft.ok) return undefined;
    const createdRight = assets.createTexture({
      width,
      height,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: GPU_TEX_USAGE_RENDER_SAMPLE,
      label: 'ecs.stereo.right-eye',
    });
    if (!createdRight.ok) {
      assets.destroyTexture(createdLeft.value);
      return undefined;
    }
    this.stereoLeftTexId = createdLeft.value;
    this.stereoRightTexId = createdRight.value;
    this.stereoLeftW = width;
    this.stereoLeftH = height;
    return { leftTexId: createdLeft.value, rightTexId: createdRight.value };
  }

  private syncStereo(
    world: World,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: SubsystemsHostAdapter,
    ctx: SubsystemsFrameContext,
  ): KernelStandardCameraInput {
    let found = false;
    let outCamera = ctx.camera;

    const q = world.query({
      read: [Camera, StereoCamera],
      optional: [Transform, GlobalTransform],
    });
    if (q.ok) {
      q.value.forEach((row) => {
        if (found) return;
        const cam = row.get(Camera);
        const stereo = row.get(StereoCamera);
        if (cam.projection !== CAMERA_PROJECTION_PERSPECTIVE) return;
        if (!(stereo.eyeSeparation >= 0) || !(stereo.convergence > cam.near)) return;
        found = true;

        const layout: 0 | 1 | 2 =
          stereo.layout === StereoLayoutValue['top-bottom']
            ? 1
            : stereo.layout === StereoLayoutValue.anaglyph
              ? 2
              : 0;
        this.stereoLayout = layout;
        const eyeW = layout === 0 ? Math.max(1, ctx.width >>> 1) : ctx.width;
        const eyeH = layout === 1 ? Math.max(1, ctx.height >>> 1) : ctx.height;
        const eyeTextures = this.ensureStereoEyeTextures(assets, eyeW, eyeH);
        if (eyeTextures === undefined) return;
        const { leftTexId, rightTexId } = eyeTextures;

        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
        const fov = cam.fov > 0 ? cam.fov : Math.PI / 3;
        const aspect = eyeW / Math.max(eyeH, 1);
        const leftCam = buildStereoEyeCamera(
          ctx.camera,
          this.matScratch,
          'left',
          stereo.eyeSeparation,
          stereo.convergence,
          fov,
          aspect,
        );
        const rightCam = buildStereoEyeCamera(
          ctx.camera,
          this.matScratch,
          'right',
          stereo.eyeSeparation,
          stereo.convergence,
          fov,
          aspect,
        );

        if (this.stereoHandle !== undefined && this.stereoEnabled) {
          host.setFeatureEnabled(this.stereoHandle.featureName, false);
          this.stereoEnabled = false;
        }
        host.renderLeftEyeCapture({
          width: eyeW,
          height: eyeH,
          camera: leftCam,
          lights: ctx.lights,
          skylight: ctx.skylight,
          fog: ctx.fog,
          skybox: ctx.skybox,
          envBinding: ctx.envBinding,
          outputTextureId: leftTexId,
          deltaSeconds: ctx.deltaSeconds,
          elapsedSeconds: ctx.elapsedSeconds,
        });
        const separateRightCapture = eyeW !== ctx.width || eyeH !== ctx.height;
        if (separateRightCapture) {
          host.renderLeftEyeCapture({
            width: eyeW,
            height: eyeH,
            camera: rightCam,
            lights: ctx.lights,
            skylight: ctx.skylight,
            fog: ctx.fog,
            skybox: ctx.skybox,
            envBinding: ctx.envBinding,
            outputTextureId: rightTexId,
            deltaSeconds: ctx.deltaSeconds,
            elapsedSeconds: ctx.elapsedSeconds,
          });
        }

        if (this.stereoHandle === undefined) {
          const created = host.enableStereoComposite({
            outputFormat: host.outputFormat,
            enabled: true,
          });
          if (created.ok) {
            this.stereoHandle = created.value;
            this.stereoEnabled = true;
          }
        }
        if (this.stereoHandle !== undefined) {
          this.stereoHandle.setParams({
            active: true,
            leftEyeTextureId: leftTexId,
            rightEyeTextureId: separateRightCapture ? rightTexId : undefined,
            layout,
            swapEyes: stereo.swapEyes === true,
          });
          if (!this.stereoEnabled) {
            host.setFeatureEnabled(this.stereoHandle.featureName, true);
            this.stereoEnabled = true;
          }
        }
        outCamera = separateRightCapture ? { ...rightCam, cullMask: 0 } : rightCam;
      });
    }

    if (!found && this.stereoHandle !== undefined && this.stereoEnabled) {
      this.stereoHandle.setParams({
        active: false,
        leftEyeTextureId: undefined,
        layout: 0,
        swapEyes: false,
      });
      host.setFeatureEnabled(this.stereoHandle.featureName, false);
      this.stereoEnabled = false;
    }
    return outCamera;
  }

  private syncLightShafts(
    world: World,
    host: SubsystemsHostAdapter,
    sun: ReturnType<typeof extractPrimarySun>,
  ): void {
    let resolved:
      | {
          readonly intensity: number;
          readonly threshold: number;
          readonly maxBrightness: number;
          readonly falloffRadius: number;
          readonly occlusionDepthRange: number;
          readonly samples: number;
          readonly tint: readonly [number, number, number];
        }
      | undefined;
    let camNear: number | undefined;
    let camFar: number | undefined;

    if (sun.found) {
      const q = world.query({ read: [Camera, LightShafts] });
      if (q.ok) {
        q.value.forEach((row) => {
          if (resolved !== undefined) return;
          const cam = row.get(Camera);
          if (cam.postProcessing === false) return;
          const res = resolveLightShafts(row.get(LightShafts));
          if (res.ok && res.value !== undefined) {
            resolved = res.value;
            camNear = cam.near;
            camFar = cam.far;
          }
        });
      }
    }

    const active = resolved !== undefined;
    if (active && this.lightShaftsHandle === undefined && host.enableLightShafts !== undefined) {
      const created = host.enableLightShafts({ enabled: true });
      if (created.ok) {
        this.lightShaftsHandle = created.value;
        this.lightShaftsEnabled = true;
      }
    }
    if (this.lightShaftsHandle === undefined) return;
    this.lightShaftsHandle.setParams(
      resolved !== undefined
        ? {
            active: true,
            towardSun: sun.towardSun,
            lightIntensity: sun.intensity,
            intensity: resolved.intensity,
            threshold: resolved.threshold,
            maxBrightness: resolved.maxBrightness,
            falloffRadius: resolved.falloffRadius,
            occlusionDepthRange: resolved.occlusionDepthRange,
            samples: resolved.samples,
            tint: resolved.tint,
            near: camNear,
            far: camFar,
          }
        : { active: false },
    );
    if (this.lightShaftsEnabled !== active) {
      host.setFeatureEnabled(this.lightShaftsHandle.featureName, active);
      this.lightShaftsEnabled = active;
    }
  }

  getStatus(): SubsystemsSyncStatus {
    const cloudStatus = this.cloudSync.status();
    const cloudFeature = cloudStatus.feature;
    const cloudMode0: CloudLayerMode0Status | undefined = cloudFeature?.active
      ? {
          viewId: 'cloud:kernel',
          materialIdentity: cloudFeature.medium ?? 'procedural',
          historyValid: cloudFeature.historyUsed,
          preparedPhase: cloudFeature.phase ?? cloudFeature.frames & 3,
          acceptedFrame: cloudFeature.frames,
          acceptedPhase: cloudFeature.phase ?? cloudFeature.frames & 3,
          resetReasons:
            cloudFeature.lastResetReasons ??
            (cloudFeature.historyResets > 0 ? ['history-reset'] : []),
        }
      : undefined;
    return {
      waterAdvancedActive: this.waterEnabled,
      waterUnderwaterActive: this.waterUnderwater,
      waterUnderwaterPostActive: this.waterUnderwaterPost,
      waterLevel: this.waterLevel,
      waterBodies: this.waterBodyCount,
      waterBodiesDropped: this.waterBodiesDropped,
      volumetricCloudActive: cloudStatus.active,
      volumetricCloud: cloudStatus,
      ...(cloudMode0 === undefined ? {} : { cloudMode0 }),
      subsurfaceActive: this.sssEnabled,
      oitActive: this.oitEnabled,
      oitTriangleCount: this.oitTriangleCount,
      oitEligibleCount: this.oitAccumulatedDrawCount,
      oitWeightFormat: this.oitWeightFormat,
      oitRequestedMode: this.oitRequestedMode,
      oitAccumulatedDrawCount: this.oitAccumulatedDrawCount,
      oitSortedDrawCount: this.oitSortedDrawCount,
      oitIneligible: Object.freeze({ ...this.oitIneligible }),
      stereoActive: this.stereoEnabled,
      stereoLayout: this.stereoLayout,
      pcssActive: this.pcssEnabled,
      lightShaftsActive: this.lightShaftsEnabled,
      msaaSampleCount: this.msaaSampleCount,
    };
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi): void {
    if (this.stereoLeftTexId !== undefined) {
      assets.destroyTexture(this.stereoLeftTexId);
      this.stereoLeftTexId = undefined;
    }
    if (this.stereoRightTexId !== undefined) {
      assets.destroyTexture(this.stereoRightTexId);
      this.stereoRightTexId = undefined;
    }
    this.stereoLeftW = 0;
    this.stereoLeftH = 0;
    this.waterHandle = undefined;
    this.waterEnabled = false;
    this.waterUnderwater = false;
    this.waterUnderwaterPost = false;
    this.waterCameraUnderwater = false;
    this.cloudSync = new EcsCloudSync();
    this.sssHandle = undefined;
    this.sssEnabled = false;
    this.oitHandle = undefined;
    this.oitEnabled = false;
    this.oitTriangleCount = 0;
    this.oitWeightFormat = 'r16float';
    this.oitRequestedMode = 'sorted';
    this.oitAccumulatedDrawCount = 0;
    this.oitSortedDrawCount = 0;
    this.oitIneligible = {
      'blend-not-eligible': 0,
      'depth-write-enabled': 0,
      'program-without-oit-output': 0,
    };
    this.stereoHandle = undefined;
    this.stereoEnabled = false;
    this.pcssEnabled = false;
    this.lightShaftsHandle = undefined;
    this.lightShaftsEnabled = false;
    this.msaaSampleCount = 1;
  }
}
