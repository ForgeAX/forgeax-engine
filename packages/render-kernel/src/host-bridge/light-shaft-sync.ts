import type { KernelStandardLightShaftsProfile } from '@forgeax/engine-shader/kernel-frame';
import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  LightShaftBloomLight,
  LightShaftBloomRuntimeParams,
  LightShaftOcclusionRuntimeParams,
} from '../core-index.js';

const MAX_LIGHT_SHAFT_BLOOM_LIGHTS = 4;
const DEFAULT_LIGHT_SHAFTS_PROFILE: KernelStandardLightShaftsProfile = Object.freeze({
  enabled: true,
  downSampleFactor: 2,
  blurPasses: 3,
  numSamples: 12,
  firstPassDistance: 0.1,
});

import type { KernelAutowireHostAdapter } from './autowire-sync.js';
import {
  type LightShaftsInvalidParameterError,
  resolveDirectionalLightShafts,
} from './contracts/index.js';

export interface LightShaftFrameContext {
  readonly camera: KernelStandardCameraInput;
  readonly lights: readonly KernelStandardLightInput[];
  readonly fog?: KernelStandardFogInput | undefined;
  readonly lightShafts?: typeof DEFAULT_LIGHT_SHAFTS_PROFILE | undefined;
  readonly fullAtmosphereActive?: boolean | undefined;
  readonly volumetricFogActive?: boolean | undefined;
  readonly autoExposureActive?: boolean | undefined;
  readonly directOutput?: boolean | undefined;
}

export type ShaftHost = Pick<
  KernelAutowireHostAdapter,
  | 'setInAutowireSync'
  | 'enableLightShaftOcclusion'
  | 'enableLightShaftBloom'
  | 'setFeatureEnabled'
  | 'invalidateFeatureGraph'
>;

interface ShaftSlotHandle<P> {
  readonly feature: { readonly name: string };
  getTopologyKey?(): number;
  setParams(params: P | undefined): void;
}

class ShaftSlot<P> {
  handle: ShaftSlotHandle<P> | undefined;
  enabled = false;
  private graphKey = 0;

  detach(name: string): void {
    if (this.handle?.feature.name !== name) return;
    this.handle = undefined;
    this.enabled = false;
    this.graphKey = 0;
  }

  publish(
    host: ShaftHost,
    _ctx: LightShaftFrameContext,
    params: P | undefined,
    active: boolean,
    created: ShaftSlotHandle<P> | undefined,
  ): void {
    if (created) this.handle = created;
    if (!this.handle) return;
    this.handle.setParams(params);
    const feature = this.handle.feature;
    const nextKey = active ? (this.handle.getTopologyKey?.() ?? 0) : 0;
    if (active !== (!!created || this.enabled)) {
      host.setFeatureEnabled(feature.name, active);
    } else if (!created && nextKey !== this.graphKey) {
      host.invalidateFeatureGraph?.();
    }
    this.enabled = active;
    this.graphKey = nextKey;
  }
}

/** Consume the same extracted lights and camera that the Standard renderer will submit. */
export class LightShaftSync {
  private readonly occlusion = new ShaftSlot<LightShaftOcclusionRuntimeParams>();
  private readonly bloom = new ShaftSlot<LightShaftBloomRuntimeParams>();

  get active(): boolean {
    return this.occlusion.enabled || this.bloom.enabled;
  }

  detach(name: string): void {
    this.occlusion.detach(name);
    this.bloom.detach(name);
  }

  sync(
    host: ShaftHost,
    ctx: LightShaftFrameContext,
    primary: number | undefined,
  ): LightShaftsInvalidParameterError | undefined {
    const profile = ctx.lightShafts ?? DEFAULT_LIGHT_SHAFTS_PROFILE;
    const camera = ctx.camera;
    let occlusion: LightShaftOcclusionRuntimeParams | undefined;
    let lights: LightShaftBloomLight[] | undefined;
    // Validate both effects before publishing either. Invalid edits keep the last good pair.
    if (profile.enabled)
      for (const light of ctx.lights) {
        if (
          light.kind !== 'directional' ||
          !light.direction ||
          !(light.lightShaftOcclusion || light.lightShaftBloom)
        )
          continue;
        const result = resolveDirectionalLightShafts(light);
        if (!result.ok) return result.error;
        const p = result.value;
        if (!p) continue;
        const lightEntityId = light.lightEntityId ?? light.id;
        if (p.lightShaftOcclusion && (!occlusion || lightEntityId === primary)) {
          occlusion = {
            ...profile,
            camera,
            postProcessing: camera.postProcessing !== false,
            directOutput: ctx.directOutput === true,
            active: true,
            lightEntityId,
            direction: light.direction,
            overrideDirection: p.lightShaftOverrideDirection,
            occlusionMaskDarkness: p.occlusionMaskDarkness,
            occlusionDepthRange: p.occlusionDepthRange,
            consumers: {
              atmosphere: ctx.fullAtmosphereActive === true,
              analyticFog: ctx.fog !== undefined && ctx.fog.mode !== 'none',
              volumetricFog: ctx.volumetricFogActive === true,
            },
          };
        }
        if (p.lightShaftBloom && (lights?.length ?? 0) < MAX_LIGHT_SHAFT_BLOOM_LIGHTS) {
          lights ??= [];
          lights.push({
            lightEntityId,
            direction: light.direction,
            overrideDirection: p.lightShaftOverrideDirection,
            occlusionDepthRange: p.occlusionDepthRange,
            bloomScale: p.bloomScale,
            bloomThreshold: p.bloomThreshold,
            bloomMaxBrightness: p.bloomMaxBrightness,
            bloomTint: p.bloomTint,
          });
        }
      }
    this.publishOcclusion(host, ctx, occlusion);
    this.publishBloom(host, ctx, lights);
    return undefined;
  }

  private publishOcclusion(
    host: ShaftHost,
    ctx: LightShaftFrameContext,
    params: LightShaftOcclusionRuntimeParams | undefined,
  ): void {
    const slot = this.occlusion;
    const result = params && !slot.handle ? host.enableLightShaftOcclusion?.() : undefined;
    const c = params?.consumers;
    slot.publish(
      host,
      ctx,
      params,
      !!c && (c.atmosphere || c.analyticFog || c.volumetricFog),
      result?.ok ? result.value : undefined,
    );
  }

  private publishBloom(
    host: ShaftHost,
    ctx: LightShaftFrameContext,
    lights: LightShaftBloomLight[] | undefined,
  ): void {
    const slot = this.bloom;
    const result = lights && !slot.handle ? host.enableLightShaftBloom?.() : undefined;
    if (!slot.handle && !result?.ok) return;
    const camera = ctx.camera;
    const auto = camera.autoExposure !== undefined && camera.autoExposure.mode !== 'manual';
    slot.publish(
      host,
      ctx,
      lights
        ? {
            ...(ctx.lightShafts ?? DEFAULT_LIGHT_SHAFTS_PROFILE),
            camera,
            lights,
            postProcessing: camera.postProcessing !== false,
            directOutput: ctx.directOutput === true,
            autoExposureActive: ctx.autoExposureActive ?? auto,
            manualExposure: auto
              ? (camera.autoExposure?.fallback ?? camera.exposure ?? 1)
              : (camera.exposure ?? camera.autoExposure?.fallback ?? 1),
          }
        : undefined,
      !!lights,
      result?.ok ? result.value : undefined,
    );
  }
}
