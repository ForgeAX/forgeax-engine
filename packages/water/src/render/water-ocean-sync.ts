// Wind-spectrum Ocean FFT ECS bridge aligned with UE 5.8 FFTOceanPatchSubsystem lazy activation.
import { defineResource, type World } from '@forgeax/engine-ecs';
import type {
  KernelError,
  KernelStandardExtraReadback,
  Result,
  TextureId,
} from '@forgeax/engine-render-kernel';
import {
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftConfig,
  type WaterOceanFftExecutionMode,
  type WaterOceanFftInput,
  type WaterOceanFftInspection,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftKernelFeatureOptions,
  type WaterOceanFftOutput,
  type WaterOceanFftRefusal,
} from './ocean-fft-kernel-feature';

interface OceanReadbackPixels {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

export interface WaterOceanSyncHostAdapter {
  readonly supportsCompute?: boolean | undefined;
  enableWaterOceanFft(
    name?: string,
    options?: WaterOceanFftKernelFeatureOptions,
  ): Result<WaterOceanFftKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  waterOceanNoise(world: World, guid: string): TextureId | undefined;
  readbackTicket(ticketId: number): Promise<Result<OceanReadbackPixels, KernelError>>;
}

export type WaterOceanSyncIssue =
  | { readonly kind: 'noise-unavailable'; readonly guid: string }
  | { readonly kind: 'refused'; readonly reason: WaterOceanFftRefusal }
  | { readonly kind: 'feature-failed'; readonly error: KernelError }
  | { readonly kind: 'gerstner-fallback' };

export interface WaterOceanSyncStatus {
  readonly active: boolean;
  readonly mode: WaterOceanFftExecutionMode;
  readonly consumers: number;
  readonly issues: readonly WaterOceanSyncIssue[];
  readonly feature: WaterOceanFftInspection | undefined;
}

export interface WaterOceanFftWorldState {
  readonly enabled?: boolean | undefined;
  readonly config: WaterOceanFftConfig;
  readonly displacementScale?: number | undefined;
  readonly timeSeconds: number;
  readonly revision?: number | undefined;
  readonly noiseTextureGuid?: string | undefined;
  readonly paused?: boolean | undefined;
  readonly outputNames?: readonly string[] | undefined;
}

export interface WaterOceanPublishedField {
  readonly texture: TextureId;
  readonly domainLengthM: number;
  readonly originXZ?: readonly [number, number] | undefined;
}

export const WATER_OCEAN_FFT_RESOURCE = defineResource<WaterOceanFftWorldState>('WaterOceanFft');

const DEFAULT_OUTPUT_NAMES: readonly string[] = Object.freeze([
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  'water-ocean-fft',
]);
const EMPTY_ISSUES: readonly WaterOceanSyncIssue[] = Object.freeze([]);
const EMPTY_READBACKS: readonly KernelStandardExtraReadback[] = Object.freeze([]);

export class EcsWaterOceanSync {
  private handle: WaterOceanFftKernelFeatureHandle | undefined;
  private lastHost: WaterOceanSyncHostAdapter | undefined;
  private activeInput: WaterOceanFftInput | undefined;
  private mode: WaterOceanFftExecutionMode = 'compute';
  private enabled = false;
  private admitted = false;
  private issues: readonly WaterOceanSyncIssue[] = EMPTY_ISSUES;
  private consumers = 0;
  private servedConsumers = 0;
  private outputNames: readonly string[] = DEFAULT_OUTPUT_NAMES;
  private configuredState: WaterOceanFftWorldState | undefined;

  configure(state: WaterOceanFftWorldState | undefined): void {
    this.configuredState = state;
  }

  private deactivate(host: WaterOceanSyncHostAdapter): void {
    this.admitted = false;
    this.activeInput = undefined;
    this.setEnabled(host, false);
  }

  private enterFallback(host: WaterOceanSyncHostAdapter): void {
    this.mode = 'gerstner-fallback';
    this.issues = [{ kind: 'gerstner-fallback' }];
    this.deactivate(host);
  }

  private setEnabled(host: WaterOceanSyncHostAdapter, enabled: boolean): void {
    if (this.enabled !== enabled) {
      host.setFeatureEnabled(WATER_OCEAN_FFT_KERNEL_FEATURE, enabled);
      this.enabled = enabled;
    }
  }

  sync(world: World, host: WaterOceanSyncHostAdapter, _sourceFrame: number): void {
    this.lastHost = host;
    this.issues = EMPTY_ISSUES;
    this.servedConsumers = this.consumers;
    this.consumers = 0;

    const state = world.hasResource(WATER_OCEAN_FFT_RESOURCE)
      ? world.getResource<WaterOceanFftWorldState>(WATER_OCEAN_FFT_RESOURCE)
      : this.configuredState;
    if (!state || state.enabled === false) {
      this.handle?.set(undefined);
      this.deactivate(host);
      return;
    }
    if (host.supportsCompute === false) {
      this.enterFallback(host);
      return;
    }

    this.outputNames = state.outputNames ?? DEFAULT_OUTPUT_NAMES;
    const collectedIssues: WaterOceanSyncIssue[] = [];
    const noiseGuid = state.noiseTextureGuid;
    const noiseTexture =
      noiseGuid === undefined ? undefined : host.waterOceanNoise(world, noiseGuid);
    if (noiseGuid !== undefined && noiseTexture === undefined) {
      collectedIssues.push({ kind: 'noise-unavailable', guid: noiseGuid });
    }

    if (!this.handle) {
      const enabled = host.enableWaterOceanFft(undefined, {
        supportsCompute: host.supportsCompute,
      });
      if (!enabled.ok) {
        collectedIssues.push({ kind: 'feature-failed', error: enabled.error });
        this.issues = collectedIssues;
        this.deactivate(host);
        return;
      }
      this.handle = enabled.value;
    }
    if (this.handle.mode === 'gerstner-fallback') {
      this.enterFallback(host);
      return;
    }
    this.mode = 'compute';

    const input: WaterOceanFftInput = {
      config: state.config,
      displacementScale: state.displacementScale ?? 0,
      timeSeconds: state.timeSeconds,
      revision: state.revision ?? 1,
      noise: noiseTexture,
      paused: state.paused === true,
    };
    const autoIdleSleep = this.servedConsumers === 0 && (this.handle.output()?.valid ?? false);
    const admitted = this.handle.set(autoIdleSleep ? { ...input, paused: true } : input);
    if (admitted.ok) {
      this.admitted = true;
      this.activeInput = input;
      this.issues = collectedIssues.length > 0 ? collectedIssues : EMPTY_ISSUES;
      this.setEnabled(host, !autoIdleSleep);
      return;
    }
    if (admitted.error === 'gerstner-fallback') {
      this.enterFallback(host);
      return;
    }
    collectedIssues.push({ kind: 'refused', reason: admitted.error });
    this.issues = collectedIssues;
    this.deactivate(host);
  }

  readbacks(): readonly KernelStandardExtraReadback[] {
    return EMPTY_READBACKS;
  }

  submitted(): void {}

  output(): WaterOceanFftOutput | undefined {
    const current = this.handle?.output();
    return current?.valid ? current : undefined;
  }

  published(name: string): WaterOceanPublishedField | undefined {
    if (!this.admitted || !this.outputNames.includes(name)) return undefined;
    this.consumers++;
    if (
      !this.enabled &&
      this.lastHost &&
      this.activeInput &&
      this.handle?.set(this.activeInput).ok
    ) {
      this.setEnabled(this.lastHost, true);
    }
    const current = this.output();
    return current
      ? { texture: current.normalHeight, domainLengthM: current.domainLengthM }
      : undefined;
  }

  status(): WaterOceanSyncStatus {
    return {
      active: this.enabled,
      mode: this.handle?.mode ?? this.mode,
      consumers: Math.max(this.consumers, this.servedConsumers),
      issues: this.issues,
      feature: this.handle?.inspect(),
    };
  }
}
