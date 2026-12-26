import type { World } from '@forgeax/engine-ecs';
import {
  CLOUD_SCALABILITY_TIERS,
  type KernelError,
  type RenderQualityBudgets,
  type Result,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import { VolumetricCloudLayer } from '../component';
import type { CloudLayerError } from '../errors';
import {
  type CloudLayerExtractionCache,
  type ExtractedCloudLayer,
  extractStandardCloudLayer,
} from '../extract';
import {
  CLOUD_KERNEL_FEATURE,
  CLOUD_KERNEL_SHADOW_FEATURE,
  type CloudKernelAtmosphereSources,
  type CloudKernelFeatureHandle,
  type CloudKernelInspection,
  type CloudKernelLayer,
  type CloudKernelProgramTexture,
  type CloudKernelShadowMap,
} from '../kernel-feature';
import { CloudAtmosphereLighting } from '../lighting/distant-sky';
import type { AtmosphereOptics } from '../lighting/ground-solar';
import { invalidCloudView } from '../tracing/view';
export interface CloudSyncHostAdapter {
  enableCloudLayer(): Result<CloudKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  resolveCloudTexture(
    world: World,
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): TextureId | undefined;
  readonly quality?:
    | Pick<RenderQualityBudgets, 'cloudTier' | 'cloudSampleScale' | 'cloudShadowSamples'>
    | undefined;
  readonly surfaceCloudShadow: boolean;
}
export interface CloudSyncSun {
  readonly towardSun: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
}
export type CloudSyncAtmosphereSources = CloudKernelAtmosphereSources;
export type CloudSyncIssue =
  | { readonly kind: 'invalid-layer'; readonly error: CloudLayerError }
  | { readonly kind: 'texture-pending'; readonly role: string }
  | { readonly kind: 'feature-failed'; readonly error: KernelError }
  | { readonly kind: 'surface-shadow-unsupported' };
export interface CloudSyncStatus {
  readonly active: boolean;
  readonly issue: CloudSyncIssue | undefined;
  readonly feature: CloudKernelInspection | undefined;
}
type LayerFields = Pick<
  CloudKernelLayer,
  | 'bottomMeters'
  | 'thicknessMeters'
  | 'entryLimitMeters'
  | 'traceLimitMeters'
  | 'viewSampleCountScale'
  | 'viewMinSamples'
  | 'viewDistanceToMaxSamplesMeters'
  | 'viewTraceDownsample'
  | 'phase'
  | 'multipleScattering'
  | 'selfShadow'
  | 'shadowSamples'
  | 'shadowDistanceMeters'
  | 'shadowMap'
>;
function fallbackSkyRadiance(intensity: number): readonly [number, number, number] {
  const scale = Math.max(intensity * 0.22, 0.15);
  return [0.32 * scale, 0.42 * scale, 0.58 * scale];
}
type SceneLighting = Pick<CloudKernelLayer, 'directionToLight' | 'sunIlluminance' | 'skyRadiance'>;
function programLayer(
  value: Extract<ExtractedCloudLayer, { status: 'program' }>,
  lit: SceneLighting,
  fields: LayerFields,
  textures?: readonly CloudKernelProgramTexture[],
): CloudKernelLayer {
  return {
    medium: 'program',
    program: {
      identity: value.programIdentity,
      wgsl: value.rendererSource,
      parameters: value.materialParameters,
      ...(textures !== undefined && textures.length > 0 ? { textures } : {}),
      ...(value.programSamplerName === undefined ? {} : { samplerName: value.programSamplerName }),
    },
    ...fields,
    layoutScaleMeters: 1,
    coverageBias: 0,
    extinctionPerMeter: value.extinctionOverridePerMeter ?? -1,
    albedo: [1, 1, 1, 1],
    weights: [1, 1, 1, 1, 1],
    emissivePerMeter: [0, 0, 0],
    windOffsetMeters: value.windOffsetMeters,
    useDetail: false,
    skipEmpty: false,
    viewBlueNoise: value.viewBlueNoise ?? true,
    stopTransmittance: value.stopTransmittance,
    ...lit,
    skyLight: value.lighting?.enableDistantSkyLightSampling ?? true,
    diagnosticMode: value.diagnostic[0],
    diagnosticPixel: [value.diagnostic[1], value.diagnostic[2]],
    historyEpoch: value.initializationRevision ?? 0,
  };
}
function cappedShadowSamples(samples: number, quality: CloudSyncHostAdapter['quality']): number {
  const cap = quality?.cloudShadowSamples;
  return cap ? Math.min(samples, cap) : samples;
}

function cookedFields(
  extracted: ExtractedCloudLayer,
  host: CloudSyncHostAdapter,
  distance: number,
): LayerFields {
  const lighting = extracted.lighting;
  const settings = extracted.shadowSettings;
  const shadowMap: CloudKernelShadowMap | undefined =
    settings === undefined
      ? undefined
      : {
          lighting: settings.mode === 1,
          cast: settings.cast,
          extentMeters: settings.extentMeters,
          lightDistanceMeters: settings.lightDistanceMeters ?? 300000,
          depthMeters: settings.depthMeters,
          resolution: settings.resolution,
          mapSamples: settings.mapSamples,
          spatialPasses: settings.spatialPasses ?? 1,
          biasMeters: settings.biasMeters,
          strength: settings.strength,
          surfaceStrength: settings.surfaceStrength,
          atmosphereStrength: settings.atmosphereStrength,
        };
  return {
    bottomMeters: extracted.bottomMeters,
    thicknessMeters: extracted.thicknessMeters,
    entryLimitMeters: extracted.entryLimitMeters,
    traceLimitMeters: extracted.traceLimitMeters,
    viewMinSamples: extracted.viewMinSamples,
    viewDistanceToMaxSamplesMeters: extracted.viewDistanceToMaxSamplesMeters || distance,
    viewSampleCountScale:
      (extracted.status === 'analytic' ? 1 : extracted.viewSampleCountScale) *
      (host.quality?.cloudSampleScale ?? 1),
    viewTraceDownsample: extracted.viewTraceDownsample,
    phase: lighting?.phase ?? [0.15, -0.2, 0],
    multipleScattering: lighting?.multipleScattering ?? [0.5, 0.5, 0.5, 2],
    selfShadow: (lighting?.shadow[0] ?? 1) !== 0,
    shadowSamples: cappedShadowSamples(lighting?.shadow[1] ?? 10, host.quality),
    shadowDistanceMeters: lighting?.shadow[2] ?? 15000,
    shadowMap,
  };
}
function resolveInitialSkyRadiance(
  skyRadiance: readonly [number, number, number] | undefined,
  intensity: number,
): readonly [number, number, number] {
  return skyRadiance ?? fallbackSkyRadiance(intensity);
}

function proceduralCloudScalars(c: { coverageBias: number; extinctionOverridePerMeter: number }) {
  return {
    coverageBias: c.coverageBias >= -1 && c.coverageBias <= 1 ? c.coverageBias : 0.15,
    extinctionPerMeter: c.extinctionOverridePerMeter > 0 ? c.extinctionOverridePerMeter : 0.0012,
  };
}

export class EcsCloudSync {
  private readonly lighting = new CloudAtmosphereLighting();
  private readonly extraction: CloudLayerExtractionCache = {};
  private handle: CloudKernelFeatureHandle | undefined;
  private enabled = false;
  private shadowEnabled = false;
  private issue: CloudSyncIssue | undefined;
  private lastWarnedIssueKey: string | undefined;
  sync(
    world: World,
    host: CloudSyncHostAdapter,
    sun: CloudSyncSun,
    skyRadiance: readonly [number, number, number] | undefined,
    atmosphere?: AtmosphereOptics,
    atmosphereSources?: CloudSyncAtmosphereSources | undefined,
  ): void {
    const tier = CLOUD_SCALABILITY_TIERS[host.quality?.cloudTier ?? 3];
    this.issue = undefined;
    if (!tier.enabled) {
      this.extraction.entry = undefined;
      if (!this.enabled) return;
    }
    const resolved = tier.enabled
      ? this.resolveLayer(
          world,
          host,
          sun,
          skyRadiance,
          tier.distanceToMaxSamplesMeters,
          atmosphere,
        )
      : undefined;
    const layer =
      resolved !== undefined && atmosphereSources !== undefined
        ? { ...resolved, atmosphereSources }
        : resolved;
    this.publishLayer(host, layer);
  }
  private publishLayer(host: CloudSyncHostAdapter, layer: CloudKernelLayer | undefined): void {
    if (layer !== undefined && this.handle === undefined) {
      const created = host.enableCloudLayer();
      if (created.ok) this.handle = created.value;
      else this.issue = { kind: 'feature-failed', error: created.error };
    }
    const handle = this.handle;
    if (handle === undefined) return;
    const set = handle.setLayer(layer);
    const active = layer !== undefined && set.ok;
    if (!set.ok) {
      this.issue = { kind: 'feature-failed', error: set.error };
      handle.setLayer(undefined);
    }
    if (this.enabled !== active) {
      host.setFeatureEnabled(CLOUD_KERNEL_FEATURE, active);
      this.enabled = active;
    }
    const map = active ? layer.shadowMap : undefined;
    if (map?.cast === true && map.surfaceStrength > 0 && !host.surfaceCloudShadow)
      this.issue ??= { kind: 'surface-shadow-unsupported' };
    const shadow =
      active &&
      (handle.requiresShadowPass !== undefined
        ? handle.requiresShadowPass()
        : map !== undefined && (map.lighting || map.cast));
    if (this.shadowEnabled !== shadow) {
      host.setFeatureEnabled(CLOUD_KERNEL_SHADOW_FEATURE, shadow);
      this.shadowEnabled = shadow;
    }
  }
  dispose(): void {
    this.extraction.entry = undefined;
    this.handle = undefined;
    this.enabled = false;
    this.shadowEnabled = false;
    this.issue = undefined;
    this.lastWarnedIssueKey = undefined;
  }
  status(): CloudSyncStatus {
    return { active: this.enabled, issue: this.issue, feature: this.handle?.inspect() };
  }
  private recordInvalidLayer(
    error: Extract<CloudSyncIssue, { readonly kind: 'invalid-layer' }>['error'],
  ): void {
    this.issue = { kind: 'invalid-layer', error };
    const detail = error.detail as {
      readonly field?: string;
      readonly value?: unknown;
    };
    const key = `${error.code}:${detail.field ?? ''}:${String(detail.value ?? '')}`;
    if (this.lastWarnedIssueKey !== key) {
      this.lastWarnedIssueKey = key;
      console.warn(
        `[forgeax/cloud] VolumetricCloudLayer skipped (${error.code}): ${detail.field ?? 'input'}=${JSON.stringify(detail.value)} — expected ${error.expected}`,
      );
    }
  }
  private resolveLayer(
    world: World,
    host: CloudSyncHostAdapter,
    sun: CloudSyncSun,
    skyRadiance: readonly [number, number, number] | undefined,
    distance: number,
    atmosphere?: AtmosphereOptics,
  ): CloudKernelLayer | undefined {
    const query = world.query({ read: [VolumetricCloudLayer] });
    if (!query.ok) return undefined;
    let layers = 0;
    let cooked = false;
    let procedural: CloudKernelLayer | undefined;
    const lit = {
      directionToLight: sun.towardSun,
      sunIlluminance: [
        sun.color[0] * sun.intensity,
        sun.color[1] * sun.intensity,
        sun.color[2] * sun.intensity,
      ] as const,
      skyRadiance: resolveInitialSkyRadiance(skyRadiance, sun.intensity),
    };
    query.value.forEach((row) => {
      layers++;
      const c = row.get(VolumetricCloudLayer);
      if (layers === 1 && c.enabled && atmosphere !== undefined) {
        const physical = this.lighting.sample(atmosphere, sun);
        lit.sunIlluminance = physical.sunIlluminance;
        lit.skyRadiance = physical.skyRadiance;
      }
      if (Number(c.material) > 0) {
        cooked = true;
        return;
      }
      if (!c.enabled || procedural !== undefined) return;
      const error = invalidCloudView(c);
      if (error !== undefined) {
        this.recordInvalidLayer(error);
        return;
      }
      procedural = {
        medium: 'procedural',
        bottomMeters: c.bottomMeters,
        thicknessMeters: c.thicknessMeters,
        entryLimitMeters: c.entryLimitMeters,
        traceLimitMeters: c.traceLimitMeters,
        layoutScaleMeters: 1,
        ...proceduralCloudScalars(c),
        albedo: [1, 1, 1, 1],
        weights: [1, 1, 1, 1, 1],
        emissivePerMeter: [0, 0, 0],
        windOffsetMeters: [
          Number(c.windOffsetMeters[0]),
          Number(c.windOffsetMeters[1]),
          Number(c.windOffsetMeters[2]),
        ],
        useDetail: c.useDetail !== 0,
        skipEmpty: c.skipEmpty,
        viewSampleCountScale: c.viewSampleCountScale * (host.quality?.cloudSampleScale ?? 1),
        viewMinSamples: c.viewMinSamples,
        viewDistanceToMaxSamplesMeters: c.viewDistanceToMaxSamplesMeters || distance,
        viewTraceDownsample: c.viewTraceDownsample,
        viewBlueNoise: c.viewBlueNoise,
        stopTransmittance: c.stopTransmittance,
        phase: [c.phaseG, c.phaseG2, c.phaseBlend],
        multipleScattering: [
          c.msContribution,
          c.msOcclusion,
          c.msEccentricity,
          c.multiScatteringOctaves,
        ],
        selfShadow: c.selfShadow,
        shadowSamples: cappedShadowSamples(c.shadowSamples, host.quality),
        shadowDistanceMeters: c.shadowDistanceMeters,
        ...lit,
        skyLight: c.enableDistantSkyLightSampling,
        shadowMap: {
          lighting: c.shadowMode === 1,
          cast: c.castCloudShadows,
          extentMeters: c.shadowExtentMeters,
          lightDistanceMeters: c.shadowLightDistanceMeters,
          depthMeters: c.shadowFarDepthMeters,
          resolution: c.shadowResolution,
          mapSamples: c.shadowMapSamples,
          spatialPasses: c.shadowMapSpatialPasses,
          biasMeters: c.shadowDepthBiasMeters,
          strength: c.shadowStrength,
          surfaceStrength: c.surfaceShadowStrength,
          atmosphereStrength: c.atmosphereShadowStrength,
        },
        diagnosticMode: c.diagnosticMode,
        diagnosticPixel: [c.diagnosticPixelX, c.diagnosticPixelY],
        historyEpoch: c.initializationRevision,
      };
    });
    if (layers === 0) {
      this.extraction.entry = undefined;
      return undefined;
    }
    if (!cooked && layers === 1) {
      this.extraction.entry = undefined;
      return procedural;
    }
    const extracted = extractStandardCloudLayer(world, this.extraction);
    if (!extracted.ok) {
      this.recordInvalidLayer(extracted.error);
      return undefined;
    }
    this.lastWarnedIssueKey = undefined;
    const value = extracted.value;
    if (value === undefined) return undefined;
    const fields = cookedFields(value, host, distance);
    if (value.status === 'program') {
      let programTextures: CloudKernelProgramTexture[] | undefined;
      if (value.programTextures !== undefined && value.programTextures.length > 0) {
        programTextures = [];
        for (const fact of value.programTextures) {
          const textureId = host.resolveCloudTexture(world, fact.handle);
          if (textureId === undefined) {
            this.issue = { kind: 'texture-pending', role: fact.name };
            return undefined;
          }
          programTextures.push({
            name: fact.name,
            dimension: fact.dimension,
            textureId,
          });
        }
      }
      return programLayer(value, lit, fields, programTextures);
    }
    if (value.status === 'analytic') {
      return {
        medium: 'analytic',
        ...fields,
        layoutScaleMeters: 1,
        coverageBias: 0,
        extinctionPerMeter: value.sample.extinctionPerMeter,
        albedo: [...value.sample.albedo, value.sample.materialAO],
        weights: [1, 1, 1, 1, 1],
        emissivePerMeter: value.sample.emissivePerMeter,
        windOffsetMeters: [0, 0, 0],
        useDetail: false,
        skipEmpty: true,
        viewBlueNoise: false,
        stopTransmittance: 0.005,
        ...lit,
        skyLight: value.lighting?.enableDistantSkyLightSampling ?? true,
        diagnosticMode: 0,
        historyEpoch: value.initializationRevision ?? 0,
      };
    }
    const textures: Partial<Record<(typeof value.textures)[number]['role'], TextureId>> = {};
    for (const fact of value.textures) {
      const texture = host.resolveCloudTexture(world, fact.handle);
      if (texture === undefined) {
        this.issue = { kind: 'texture-pending', role: fact.role };
        return undefined;
      }
      textures[fact.role] = texture;
    }
    return {
      medium: 'sampled',
      textures: {
        pattern: textures.layoutPattern as TextureId,
        mask: textures.layoutMask as TextureId,
        profile: textures.heightProfile as TextureId,
        body: textures.bodyNoise as TextureId,
      },
      ...fields,
      layoutScaleMeters: value.layoutScaleMeters,
      coverageBias: value.coverageBias,
      extinctionPerMeter: value.extinctionPerMeter,
      albedo: value.albedo,
      weights: value.weights,
      emissivePerMeter: [0, 0, 0],
      windOffsetMeters: value.windOffsetMeters,
      useDetail: value.useDetail,
      skipEmpty: value.skipEmpty,
      viewBlueNoise: value.viewBlueNoise ?? true,
      stopTransmittance: value.stopTransmittance,
      ...lit,
      skyLight: value.lighting?.enableDistantSkyLightSampling ?? true,
      diagnosticMode: value.diagnostic[0],
      diagnosticPixel: [value.diagnostic[1], value.diagnostic[2]],
      historyEpoch: value.initializationRevision ?? 0,
    };
  }
}

export function createBuiltinCloudFeatureSyncer<TWorld>(
  hasCloudComponents: (world: TWorld) => boolean,
  syncCloud: (ctx: import('../../bridge/ecs-scene-bridge').EcsFeatureSyncContext<TWorld>) => void,
): import('../../bridge/ecs-scene-bridge').EcsFeatureSyncer<TWorld> {
  return { id: 'builtin-cloud', order: 200, hasComponents: hasCloudComponents, sync: syncCloud };
}
