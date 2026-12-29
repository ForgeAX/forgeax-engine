import type { World } from '@forgeax/engine-ecs';
import {
  CLOUD_SCALABILITY_TIERS,
  type CloudLayerError,
  type CloudLayerInspection,
  type KernelError,
  type KernelStandardLightInput,
  type RenderQualityBudgets,
  type Result,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import { releaseVolumeMaterial } from '../authoring/extract';
import { type ExtractedCloudLayer, extractStandardCloudLayer } from '../extract';
import type { CloudKernelFeatureHandle, CloudKernelLayer } from '../kernel-types';
import { extractCloudLighting } from '../lighting';
import { resolveCloudQuality } from '../tracing/policy';

export interface CloudSyncHostAdapter {
  enableLayer(): Result<CloudKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  resolveTexture(
    world: World,
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): TextureId | undefined;
}

export type CloudSyncIssue =
  | { readonly kind: 'invalid-layer'; readonly error: CloudLayerError }
  | { readonly kind: 'texture-pending'; readonly role: string }
  | { readonly kind: 'feature-failed'; readonly error: KernelError };

export interface CloudSyncStatus {
  readonly active: boolean;
  readonly issue: CloudSyncIssue | undefined;
  readonly feature: CloudLayerInspection | undefined;
}

/** The same accepted ECS and asset records feed local and replicated worlds. */
export class EcsCloudSync {
  private handle: CloudKernelFeatureHandle | undefined;
  private enabled = false;
  private mainEnabled = false;
  private shadowEnabled = false;
  private issue: CloudSyncIssue | undefined;

  sync(
    world: World,
    host: CloudSyncHostAdapter,
    lights: readonly KernelStandardLightInput[],
    skyRadiance: readonly [number, number, number] | undefined,
    quality?: RenderQualityBudgets,
  ): void {
    this.issue = undefined;
    if (!CLOUD_SCALABILITY_TIERS[quality?.cloudTier ?? 3].enabled) {
      releaseVolumeMaterial(world);
      this.publish(host, undefined);
      return;
    }

    const extracted = extractStandardCloudLayer(world);
    if (!extracted.ok) this.issue = { kind: 'invalid-layer', error: extracted.error };
    const layer =
      extracted.ok && extracted.value !== undefined
        ? this.resolve(world, host, extracted.value, lights, skyRadiance, quality)
        : undefined;
    this.publish(host, layer);
  }

  private resolve(
    world: World,
    host: CloudSyncHostAdapter,
    source: ExtractedCloudLayer,
    lights: readonly KernelStandardLightInput[],
    skyRadiance: readonly [number, number, number] | undefined,
    quality: RenderQualityBudgets | undefined,
  ): CloudKernelLayer | undefined {
    const rendering = resolveCloudQuality(source.rendering, quality);
    const textures: TextureId[] = [];
    // Request the whole dependency set on the first cold frame. Do not defer the next
    // texture until the previous one has finished uploading.
    for (const texture of source.material.textures) {
      const id = host.resolveTexture(world, texture.handle);
      if (id === undefined) this.issue ??= { kind: 'texture-pending', role: texture.name };
      else textures.push(id);
    }
    const blueNoise = rendering.blueNoise
      ? host.resolveTexture(world, rendering.blueNoise)
      : undefined;
    if (rendering.blueNoise && blueNoise === undefined)
      this.issue ??= { kind: 'texture-pending', role: 'blueNoise' };
    if (this.issue) return undefined;
    return {
      ...source,
      viewSampleCountScale: Math.fround(
        source.viewSampleCountScale * (quality?.cloudSampleScale ?? 1),
      ),
      rendering,
      textures,
      blueNoise,
      lighting: extractCloudLighting(world, lights, skyRadiance),
    };
  }

  private publish(host: CloudSyncHostAdapter, next: CloudKernelLayer | undefined): void {
    if (!this.handle && next) {
      const created = host.enableLayer();
      if (!created.ok) {
        this.issue = { kind: 'feature-failed', error: created.error };
        return;
      }
      this.handle = created.value;
    }
    const handle = this.handle;
    if (!handle || (!next && !this.enabled)) return;
    const result = handle.setLayer(next);
    if (!result.ok) {
      this.issue = { kind: 'feature-failed', error: result.error };
      handle.setLayer(undefined);
    }
    this.enabled = !!next && result.ok;
    const main = this.enabled && next?.renderInMainPass === true;
    const shadow = this.enabled && handle.requiresShadowPass();
    if (main !== this.mainEnabled) {
      host.setFeatureEnabled(handle.feature.name, main);
      this.mainEnabled = main;
    }
    if (shadow !== this.shadowEnabled) {
      host.setFeatureEnabled(handle.shadowFeature.name, shadow);
      this.shadowEnabled = shadow;
    }
  }

  status(): CloudSyncStatus {
    const feature = this.handle?.inspect();
    const issue =
      this.issue ??
      (this.enabled && feature?.lastError
        ? { kind: 'feature-failed' as const, error: feature.lastError }
        : undefined);
    return { active: this.enabled && !issue, issue, feature };
  }

  dispose(): void {
    this.enabled = this.mainEnabled = this.shadowEnabled = false;
    this.issue = undefined;
    this.handle = undefined;
  }
}
