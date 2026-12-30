import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import { COLOR_DOMAIN_DISPLAY_ENCODED, COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { err, type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
import {
  RENDER_PATH_ORDER,
  RENDER_PATH_STAGE_ORDER,
  type RenderPathFeature,
  type RenderPathFrameContext,
  type RenderPathGraphSink,
  type RenderPathKernelFrameContext,
  type RenderPathKernelGraphSink,
} from './index.js';

export interface CustomFullscreenPassOptions<
  TGraph extends RenderPathGraphSink = RenderPathGraphSink,
> {
  readonly id: string;
  readonly order?: number | undefined;
  readonly wgsl: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly isEnabled?: ((ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean) | undefined;
  readonly onExecute?: ((ctx: RenderPathFrameContext<TGraph>, wgsl: string) => void) | undefined;
}

/**
 * Creates a standard pluggable fullscreen WGSL RenderPath RenderFeature.
 * Consumed identically by built-in post-processing and Three.js `PostFeatureAdapter`.
 */
export function createCustomFullscreenFeature<
  TGraph extends RenderPathGraphSink = RenderPathGraphSink,
>(options: CustomFullscreenPassOptions<TGraph>): RenderPathFeature<TGraph> {
  return {
    id: options.id,
    order: options.order ?? RENDER_PATH_ORDER.POST,
    isEnabled: options.isEnabled,
    setup(ctx) {
      ctx.graph.addPass({
        id: options.id,
        featureId: options.id,
        reads: options.reads,
        writes: options.writes,
        execute: options.onExecute ? () => options.onExecute?.(ctx, options.wgsl) : undefined,
      });
    },
  };
}

/**
 * Helper for opt-in built-in features (Sky, GTAO, SSR, Fog, TemporalUpscaler, Bloom, Water, Cloud).
 * When `isActive(ctx)` returns false, `setup` is never invoked (0 per-frame work).
 */
export function createOptInFeature<TGraph extends RenderPathGraphSink = RenderPathGraphSink>(
  id: string,
  order: number,
  isActive: (ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean,
  setup: (ctx: RenderPathFrameContext<TGraph>) => void,
  dispose?: () => void,
): RenderPathFeature<TGraph> {
  return {
    id,
    order,
    isEnabled: isActive,
    setup,
    dispose,
  };
}

/**
 * Adapts any `KernelRenderFeature<KernelStandardPipelineFrame>` (Sky, GTAO, SSR, Fog, TemporalUpscaler, TAA,
 * DynamicGiHWRT, SSGI, CapsuleShadow, ProjectedDecal, VFX, Water, Cloud, DoF, AutoExposure,
 * SMAA, OIT, Morph, OcclusionCull, PlanarReflection, SubsurfaceScatter, Custom Post) into a
 * first-class `RenderPathFeature<RenderPathKernelGraphSink>`.
 *
 * When `feature.enabled === false`, `isEnabled` returns `false` -> 0 passes, 0 resources, 0 branches.
 */
export function adaptKernelFeatureToRenderPath(
  feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  orderOverride?: number,
): RenderPathFeature<RenderPathKernelGraphSink> {
  return {
    id: feature.name,
    order: orderOverride ?? RENDER_PATH_STAGE_ORDER[feature.stage],
    consumesUnblittedSceneColor: feature.consumesUnblittedSceneColor,
    isEnabled: () => feature.enabled !== false,
    setup(ctx) {
      if (ctx.graph.firstError !== undefined) return;
      const res = feature.install(ctx.graph.builder, ctx.graph.pipelineTargets);
      if (!res.ok) {
        ctx.graph.fail(res.error);
        return;
      }
      ctx.graph.addPass({
        id: feature.name,
        featureId: feature.name,
        reads: [],
        writes: [],
      });
    },
  };
}

/**
 * Adapts a GPU `RenderPathFeature<RenderPathKernelGraphSink>` into a `KernelRenderFeature` so callers
 * passing features into `KernelStandardSceneRenderer` or `compileKernelRenderPipeline` interoperate
 * seamlessly with `RenderPathComposer`.
 */
export function adaptRenderPathFeatureToKernel(
  feature: RenderPathFeature<RenderPathKernelGraphSink>,
  stage: KernelRenderFeatureStage = 'post',
  enabled = true,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name: feature.id,
    stage,
    enabled,
    consumesUnblittedSceneColor: feature.consumesUnblittedSceneColor,
    install(builder, targets) {
      let errOut: KernelError | undefined;
      const curColor = targets.currentColor ?? targets.sceneColor;
      const mainDepth = targets.sceneDepth ?? curColor;
      const dummySink: RenderPathKernelGraphSink = {
        builder,
        topology: {
          hdrFormat: targets.hdrFormat ?? curColor.format,
          outputFormat: targets.outputTarget?.format ?? curColor.format,
          headless: false,
          hasShadowLight: targets.shadowMap !== undefined,
          shadowAtlasDim: targets.shadowMap !== undefined ? 1024 : 0,
          hasSkybox: false,
          hasTransparent: targets.hasTransparent ?? false,
          bloomEnabled: false,
          fxaaEnabled: false,
          hasDebugLines: false,
          hasUiOverlay: false,
          hasReadback: false,
          supportsScene4Bgl: true,
        },
        allocated: {
          hdrColor: targets.sceneColor,
          msaaColor: undefined,
          sceneColorTargets: [curColor],
          resolveColorTargets: undefined,
          mainDepth,
          externalDepth: undefined,
          shadowDepth: targets.shadowMap,
          csmShadowDepth: targets.shadowMap,
          spotShadowDepth: undefined,
          pointShadowDepth: undefined,
          staticShadowDepth: undefined,
          primaryShadowDepth: undefined,
          primaryShadowDummy: undefined,
          opaqueDepthSnapshot: undefined,
          opaqueColorSnapshot: undefined,
          contactMask: undefined,
          prepassCenterDepth: undefined,
          msaaTemporal: undefined,
          resolvedScreenDepth: targets.resolvedDepth,
          resolvedScreenTemporal: undefined,
          forwardHzb: undefined,
          forwardSsaoMask: undefined,
          ssrHistoryRead: undefined,
          ssrHistoryWrite: undefined,
          forwardShadowMask: undefined,
          ldrColor: targets.ldrColor,
          gbuffer: undefined,
          deferredGbuffer: undefined,
          outputTarget: targets.outputTarget ?? curColor,
          directUsesTransientSceneColor: false,
          targets: targets as MutableKernelPipelineTargets,
        },
        pipelineTargets: targets,
        requestedFeatures: [],
        recordedPasses: [],
        get firstError() {
          return errOut;
        },
        addPass() {},
        fail(e) {
          if (errOut === undefined) errOut = e;
        },
      };
      const ctx: RenderPathKernelFrameContext = {
        pipelineKind: 'desktop-forward',
        width: targets.sceneExtent?.width ?? 1,
        height: targets.sceneExtent?.height ?? 1,
        frameIndex: 0,
        elapsedSeconds: 0,
        resources: {
          sceneColor: curColor.id,
          sceneDepth: mainDepth.id,
        },
        graph: dummySink,
      };
      if (feature.isEnabled && !feature.isEnabled(ctx)) return ok(undefined);
      feature.setup(ctx);
      return errOut !== undefined ? err(errOut) : ok(undefined);
    },
  };
}

export interface CustomFullscreenKernelFeatureOptions {
  readonly id: string;
  readonly stage?: KernelRenderFeatureStage;
  readonly enabled?: boolean;
  readonly shaderId?: ShaderProgramId;
  readonly wgsl?: string;
  readonly assets?: Pick<KernelAssetApi, 'registerShaderProgram' | 'destroyShaderProgram'>;
  readonly outputFormat?: GPUTextureFormat;
  readonly bind?: (
    frame: KernelStandardPipelineFrame,
    resources: KernelGraphFrameResources,
    inputColor: KernelGraphTextureHandle,
    targets: KernelPipelineTargets,
  ) => BindingSetId | undefined;
  readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
}

/**
 * Real GPU `KernelRenderFeature` & `RenderPathFeature` bridge for custom WGSL fullscreen passes
 * (used by Three.js `PostFeatureAdapter` and custom RenderPath post-processing effects).
 * When `enabled === false`, installs 0 passes and allocates 0 transient textures.
 */
export function createCustomFullscreenKernelFeature(
  options: CustomFullscreenKernelFeatureOptions,
): KernelRenderFeature<KernelStandardPipelineFrame> & { readonly dispose: () => void } {
  let ownedShaderId: ShaderProgramId | undefined;
  const resolveShader = (): Result<ShaderProgramId, KernelError> | undefined => {
    if (options.shaderId !== undefined) return ok(options.shaderId);
    if (ownedShaderId !== undefined) return ok(ownedShaderId);
    if (options.wgsl === undefined || options.assets === undefined) return undefined;
    const res = options.assets.registerShaderProgram({
      code: options.wgsl,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorTargets: [{ format: options.outputFormat ?? 'rgba16float' }],
      label: `render-path.custom-fullscreen.${options.id}`,
    });
    if (res.ok) ownedShaderId = res.value;
    return res;
  };

  return {
    name: options.id,
    stage: options.stage ?? 'post',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (options.enabled === false) return ok(undefined);
      const shaderRes = resolveShader();
      if (shaderRes !== undefined && !shaderRes.ok) return shaderRes;
      const shaderId = shaderRes?.value ?? (0 as ShaderProgramId);
      const inputColor = targets.currentColor ?? targets.sceneColor;
      const outFmt = options.outputFormat ?? inputColor.format;
      const colorDomain =
        outFmt === 'rgba16float' || outFmt === 'rg11b10ufloat' || outFmt === 'rgba32float'
          ? COLOR_DOMAIN_LINEAR_HDR
          : COLOR_DOMAIN_DISPLAY_ENCODED;
      const dstRes = builder.createTexture(`${options.id}-out`, {
        format: outFmt,
        colorDomain,
        ...(targets.sceneScale !== undefined && (options.stage ?? 'post') === 'before-post'
          ? { scale: targets.sceneScale }
          : {}),
      });
      if (!dstRes.ok) return dstRes;
      const passRes = builder.addRasterPass(options.id, {
        reads: [inputColor],
        colorAttachments: [
          {
            target: dstRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        ...(options.when !== undefined ? { when: options.when } : {}),
        encode(enc, frame, res) {
          if (shaderId === 0) return;
          const b0 = options.bind?.(frame, res, inputColor, targets);
          enc.drawFullscreen(shaderId, b0);
        },
      });
      if (!passRes.ok) return passRes;
      targets.setCurrentColor?.(dstRes.value);
      return ok(undefined);
    },
    dispose() {
      if (ownedShaderId !== undefined && options.assets !== undefined) {
        options.assets.destroyShaderProgram(ownedShaderId);
        ownedShaderId = undefined;
      }
    },
  };
}

export interface FusedNativeUiKernelFeatureOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly uiOutputFormat?: GPUTextureFormat;
  readonly resolveUiTexture: (
    frame: KernelStandardPipelineFrame,
  ) => import('../handles.js').TextureOrTempId;
  readonly when?: () => boolean;
}

/**
 * Vello TBDR on-chip fused Native UI feature (`consumesUnblittedSceneColor: true`).
 * Eliminates `standard-present-copy` in `Mobile1PassForward` by fusing scene color background
 * composition and Vello UI rasterization in a single swapchain pass (`CMD_RASTER_NATIVE_UI`).
 */
export function createFusedNativeUiKernelFeature(
  options: FusedNativeUiKernelFeatureOptions,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  const passName = options.id ?? 'vello-native-ui-fused';
  return {
    name: passName,
    stage: 'before-present',
    enabled: options.enabled ?? true,
    consumesUnblittedSceneColor: true,
    install(builder, targets) {
      if (options.enabled === false) return ok(undefined);
      const curColor = targets.currentColor ?? targets.sceneColor;
      const outTarget = targets.outputTarget ?? curColor;
      const uiTexRes = builder.importTexture(
        `${passName}-ui-doc`,
        { format: options.uiOutputFormat ?? outTarget.format },
        options.resolveUiTexture,
      );
      if (!uiTexRes.ok) return uiTexRes;
      const unblittedBg = curColor.id !== outTarget.id ? curColor : undefined;
      const res = builder.addNativeUiPass(passName, {
        backdrop: outTarget,
        output: uiTexRes.value,
        ...(unblittedBg !== undefined ? { background: unblittedBg } : {}),
        ...(options.when !== undefined ? { when: options.when } : {}),
      });
      if (!res.ok) return res;
      if (unblittedBg !== undefined) {
        targets.setCurrentColor?.(outTarget);
      }
      return ok(undefined);
    },
  };
}

export function runRenderPathStageFeatures(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: KernelPipelineTargets,
  stages: readonly KernelRenderFeatureStage[],
): Result<void, KernelError> {
  for (const stage of stages) {
    for (const feature of features) {
      if (feature.enabled === false || feature.stage !== stage) continue;
      const res = feature.install(builder, targets);
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}
