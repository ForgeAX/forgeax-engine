// Single-authority Hardware Ray-Traced Lumen GI capability gate, lifecycle controller,
// and structured diagnostics owner for `KernelRenderHost`.

import {
  type CompiledKernelGraphInfo,
  type KernelError,
  kernelErr,
  type LumenHwrtKernelFeatureHandle,
  type LumenHwrtKernelFeatureOptions,
  type LumenHwrtRuntimeParams,
  ok,
  type RenderKernelExecutionTarget,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  type GiDiagnostics,
  type GiFallbackReason,
  LUMEN_HWRT_FEATURE_IDENTITY,
} from '../inspection-types';
import type { StandardGiLumenMode, StandardGiProfile } from '../pipeline/standard-profile';
import type { EcsLumenAutowireConfig } from './ecs-autowire-sync';

export type HardwareRayQueryCapabilityResult =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: Exclude<GiFallbackReason, 'disabled-by-config' | 'feature-init-failed'>;
    };

export type LumenFeatureInstallOptions = Omit<LumenHwrtKernelFeatureOptions, 'historyPool'>;

export interface KernelGiHostAdapter {
  readonly kernel: RenderKernelExecutionTarget;
  installLumenFeature(
    options: LumenFeatureInstallOptions,
  ): Result<LumenHwrtKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  inspectGraph(): CompiledKernelGraphInfo | undefined;
}

const EMPTY_PASSES: readonly string[] = Object.freeze([]);
const LUMEN_PASS_PREFIX = `${LUMEN_HWRT_FEATURE_IDENTITY}.`;

function readSupportsSceneAccel(kernel: RenderKernelExecutionTarget): boolean | undefined {
  const flag = kernel.supportsSceneAccel;
  if (typeof flag === 'function') return flag();
  return flag;
}

/**
 * Evaluates whether `kernel` can execute `LumenHwrt` shaders (`enable wgpu_ray_query;`
 * + `BINDING_KIND_SCENE_TLAS`) before compiling any shader or mutating the graph.
 */
export function resolveKernelHwrtCapability(
  kernel: RenderKernelExecutionTarget,
): HardwareRayQueryCapabilityResult {
  const rayQuery = kernel.caps?.rayQuery;
  const accel = readSupportsSceneAccel(kernel);
  if (rayQuery !== undefined) {
    if (!rayQuery.supported) {
      return { supported: false, reason: rayQuery.reason };
    }
    return accel === true
      ? { supported: true }
      : { supported: false, reason: 'native-tlas-unavailable' };
  }
  if (accel === true) {
    return { supported: true };
  }
  if (accel === false) {
    return {
      supported: false,
      reason:
        kernel.backendKind === 'rust-wgpu-native'
          ? 'adapter-lacks-feature'
          : 'backend-has-no-ray-query',
    };
  }
  if (kernel.backendKind === 'rust-wgpu-native') {
    const withStats = kernel as RenderKernelExecutionTarget & {
      readonly getThreadStats?: () => Result<{ readonly rayQuery?: boolean }, KernelError>;
    };
    const statsRes = withStats.getThreadStats?.();
    if (statsRes !== undefined) {
      return statsRes.ok && statsRes.value.rayQuery === true
        ? { supported: true }
        : { supported: false, reason: 'adapter-lacks-feature' };
    }
    return { supported: true };
  }
  return { supported: false, reason: 'backend-has-no-ray-query' };
}

export function standardGiFromLumenConfig(
  config: EcsLumenAutowireConfig | undefined,
): StandardGiProfile | undefined {
  if (config === undefined) return undefined;
  if (config === false) return { mode: 'off' };
  if (config === true) return { mode: 'lumen-hwrt', gather: 'screen-probe' };
  if (config.enabled === false || config.giEnabled === false || config.mode === 'off') {
    return { mode: 'off' };
  }
  return {
    mode: 'lumen-hwrt',
    gather: config.mode === 'irradiance-field' ? 'irradiance-field' : 'screen-probe',
    ...(config.reflectionsEnabled === undefined
      ? {}
      : { reflectionsEnabled: config.reflectionsEnabled }),
    ...(config.giIntensity === undefined ? {} : { giIntensity: config.giIntensity }),
    ...(config.reflectionsIntensity === undefined
      ? {}
      : { reflectionsIntensity: config.reflectionsIntensity }),
    ...(config.raysPerProbe === undefined ? {} : { raysPerProbe: config.raysPerProbe }),
    ...(config.maxDistance === undefined ? {} : { maxDistance: config.maxDistance }),
    ...(config.maxReflectionRoughness === undefined
      ? {}
      : { maxReflectionRoughness: config.maxReflectionRoughness }),
    ...(config.temporalAlpha === undefined ? {} : { temporalAlpha: config.temporalAlpha }),
    ...(config.bounceFill === undefined ? {} : { bounceFill: config.bounceFill }),
    ...(config.aoRadius === undefined ? {} : { aoRadius: config.aoRadius }),
    ...(config.aoIntensity === undefined ? {} : { aoIntensity: config.aoIntensity }),
    ...(config.skyColor === undefined ? {} : { skyColor: config.skyColor }),
    ...(config.skyIntensity === undefined ? {} : { skyIntensity: config.skyIntensity }),
  };
}

export function lumenOptionsFromStandardGi(
  gi: StandardGiProfile | undefined,
): LumenFeatureInstallOptions | undefined {
  if (gi === undefined || gi.mode === 'off') return undefined;
  return {
    name: LUMEN_HWRT_FEATURE_IDENTITY,
    giEnabled: true,
    mode: gi.gather ?? 'screen-probe',
    hardwareRayQuery: true,
    ...(gi.reflectionsEnabled === undefined ? {} : { reflectionsEnabled: gi.reflectionsEnabled }),
    ...(gi.giIntensity === undefined ? {} : { giIntensity: gi.giIntensity }),
    ...(gi.reflectionsIntensity === undefined
      ? {}
      : { reflectionsIntensity: gi.reflectionsIntensity }),
    ...(gi.raysPerProbe === undefined ? {} : { raysPerProbe: gi.raysPerProbe }),
    ...(gi.maxDistance === undefined ? {} : { maxDistance: gi.maxDistance }),
    ...(gi.maxReflectionRoughness === undefined
      ? {}
      : { maxReflectionRoughness: gi.maxReflectionRoughness }),
    ...(gi.temporalAlpha === undefined ? {} : { temporalAlpha: gi.temporalAlpha }),
    ...(gi.bounceFill === undefined ? {} : { bounceFill: gi.bounceFill }),
    ...(gi.aoRadius === undefined ? {} : { aoRadius: gi.aoRadius }),
    ...(gi.aoIntensity === undefined ? {} : { aoIntensity: gi.aoIntensity }),
    ...(gi.skyColor === undefined ? {} : { skyColor: gi.skyColor }),
    ...(gi.skyIntensity === undefined ? {} : { skyIntensity: gi.skyIntensity }),
  };
}

export class KernelGiController {
  private handle: LumenHwrtKernelFeatureHandle | undefined;
  private featureName: string = LUMEN_HWRT_FEATURE_IDENTITY;
  private active = false;
  private requestedMode: 'off' | 'lumen-hwrt' = 'off';
  private effectiveMode: 'off' | 'lumen-hwrt' = 'off';
  private gather: StandardGiLumenMode | null = null;
  private fallbackReason: GiFallbackReason | null = 'disabled-by-config';
  private lastError: string | undefined;

  get isActive(): boolean {
    return this.active;
  }

  get currentHandle(): LumenHwrtKernelFeatureHandle | undefined {
    return this.handle;
  }

  applyConfig(
    gi: StandardGiProfile | undefined,
    host: KernelGiHostAdapter,
  ): Result<LumenHwrtKernelFeatureHandle | undefined, KernelError> {
    if (gi === undefined || gi.mode === 'off') {
      if (this.handle !== undefined && this.active) {
        host.setFeatureEnabled(this.featureName, false);
      }
      this.active = false;
      this.requestedMode = 'off';
      this.effectiveMode = 'off';
      this.gather = null;
      this.fallbackReason = 'disabled-by-config';
      this.lastError = undefined;
      return ok(undefined);
    }

    const gather: StandardGiLumenMode = gi.gather ?? 'screen-probe';
    this.requestedMode = 'lumen-hwrt';
    this.gather = gather;

    const cap = resolveKernelHwrtCapability(host.kernel);
    if (!cap.supported) {
      if (this.handle !== undefined && this.active) {
        host.setFeatureEnabled(this.featureName, false);
      }
      this.active = false;
      this.effectiveMode = 'off';
      this.fallbackReason = cap.reason;
      this.lastError = undefined;
      return ok(undefined);
    }

    const opts = lumenOptionsFromStandardGi(gi) as LumenFeatureInstallOptions;
    return this.enableValidated(opts, gather, host);
  }

  enableDirect(
    options: LumenFeatureInstallOptions | undefined,
    host: KernelGiHostAdapter,
  ): Result<LumenHwrtKernelFeatureHandle, KernelError> {
    if (options?.giEnabled === false || options?.mode === 'off') {
      this.applyConfig({ mode: 'off' }, host);
      if (this.handle !== undefined) return ok(this.handle);
    }
    const gather: StandardGiLumenMode =
      options?.mode === 'irradiance-field' ? 'irradiance-field' : 'screen-probe';
    this.requestedMode = 'lumen-hwrt';
    this.gather = gather;

    const cap = resolveKernelHwrtCapability(host.kernel);
    if (!cap.supported) {
      if (this.handle !== undefined && this.active) {
        host.setFeatureEnabled(this.featureName, false);
      }
      this.active = false;
      this.effectiveMode = 'off';
      this.fallbackReason = cap.reason;
      this.lastError = undefined;
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.enableLumenHwrt',
        'native Rust wgpu backend with EXPERIMENTAL_RAY_QUERY and scene TLAS',
        cap.reason,
      );
    }

    return this.enableValidated(
      { ...options, name: options?.name ?? LUMEN_HWRT_FEATURE_IDENTITY, hardwareRayQuery: true },
      gather,
      host,
    );
  }

  private enableValidated(
    options: LumenFeatureInstallOptions,
    gather: StandardGiLumenMode,
    host: KernelGiHostAdapter,
  ): Result<LumenHwrtKernelFeatureHandle, KernelError> {
    if (this.handle !== undefined) {
      const params: LumenHwrtRuntimeParams = {
        giEnabled: true,
        mode: gather,
        hardwareRayQuery: true,
        ...(options.reflectionsEnabled === undefined
          ? {}
          : { reflectionsEnabled: options.reflectionsEnabled }),
        ...(options.giIntensity === undefined ? {} : { giIntensity: options.giIntensity }),
        ...(options.reflectionsIntensity === undefined
          ? {}
          : { reflectionsIntensity: options.reflectionsIntensity }),
        ...(options.raysPerProbe === undefined ? {} : { raysPerProbe: options.raysPerProbe }),
        ...(options.maxDistance === undefined ? {} : { maxDistance: options.maxDistance }),
        ...(options.maxReflectionRoughness === undefined
          ? {}
          : { maxReflectionRoughness: options.maxReflectionRoughness }),
        ...(options.temporalAlpha === undefined ? {} : { temporalAlpha: options.temporalAlpha }),
        ...(options.bounceFill === undefined ? {} : { bounceFill: options.bounceFill }),
        ...(options.aoRadius === undefined ? {} : { aoRadius: options.aoRadius }),
        ...(options.aoIntensity === undefined ? {} : { aoIntensity: options.aoIntensity }),
        ...(options.skyColor === undefined ? {} : { skyColor: options.skyColor }),
        ...(options.skyIntensity === undefined ? {} : { skyIntensity: options.skyIntensity }),
      };
      this.handle.setParams(params);
      if (!this.active) {
        this.handle.resetHistory();
        host.setFeatureEnabled(this.featureName, true);
      }
      this.active = true;
      this.effectiveMode = 'lumen-hwrt';
      this.fallbackReason = null;
      this.lastError = undefined;
      return ok(this.handle);
    }

    const created = host.installLumenFeature(options);
    if (!created.ok) {
      this.active = false;
      this.effectiveMode = 'off';
      this.fallbackReason = 'feature-init-failed';
      this.lastError = created.error.message;
      return created;
    }

    this.handle = created.value;
    this.featureName = created.value.feature.name;
    this.active = true;
    this.effectiveMode = 'lumen-hwrt';
    this.fallbackReason = null;
    this.lastError = undefined;
    return created;
  }

  onFeatureEnabledChanged(name: string, enabled: boolean): void {
    if (name !== this.featureName) return;
    this.active = enabled && this.handle !== undefined;
    if (this.active) {
      this.effectiveMode = 'lumen-hwrt';
      this.fallbackReason = null;
    } else {
      this.effectiveMode = 'off';
      if (this.requestedMode === 'off') {
        this.fallbackReason = 'disabled-by-config';
      }
    }
  }

  onFeatureUninstalled(name: string): void {
    if (name !== this.featureName) return;
    this.handle = undefined;
    this.active = false;
    this.effectiveMode = 'off';
    if (this.requestedMode === 'off') {
      this.fallbackReason = 'disabled-by-config';
    }
  }

  getDiagnostics(host: Pick<KernelGiHostAdapter, 'inspectGraph'>): GiDiagnostics {
    let activePasses: readonly string[] = EMPTY_PASSES;
    if (this.active) {
      const prefix = `${this.featureName}.`;
      const graphPasses = host.inspectGraph()?.passes;
      if (graphPasses !== undefined && graphPasses.length > 0) {
        const matched = graphPasses
          .map((p) => p.name)
          .filter((name) => name.startsWith(prefix) || name.startsWith(LUMEN_PASS_PREFIX));
        activePasses = matched.length > 0 ? Object.freeze(matched) : EMPTY_PASSES;
      }
    }
    return Object.freeze({
      requestedMode: this.requestedMode,
      effectiveMode: this.effectiveMode,
      gather: this.gather,
      fallbackReason: this.fallbackReason,
      active: this.active,
      activePasses,
      ...(this.lastError === undefined ? {} : { error: this.lastError }),
    });
  }

  reset(): void {
    this.handle = undefined;
    this.featureName = LUMEN_HWRT_FEATURE_IDENTITY;
    this.active = false;
    this.requestedMode = 'off';
    this.effectiveMode = 'off';
    this.gather = null;
    this.fallbackReason = 'disabled-by-config';
    this.lastError = undefined;
  }
}
