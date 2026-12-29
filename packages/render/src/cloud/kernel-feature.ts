import {
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelErr,
  ok,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  CLOUD_KERNEL_FEATURE,
  type CloudKernelFeatureHandle,
  type CloudKernelFeatureOptions,
  type CloudKernelLayer,
} from './kernel-types';
import { CloudLighting } from './lighting';
import { CloudResources } from './programs';
import { type CloudPlan, CloudViewHistory } from './tracing/history';
import { cloudRasterReason } from './tracing/policy';
import { cloudViewLayout } from './tracing/view';
import { CloudViewGraph } from './view-graph';

export { CLOUD_KERNEL_FEATURE, CLOUD_KERNEL_SHADOW_FEATURE } from './kernel-types';

function viewPlan(
  targets: KernelPipelineTargets,
  options: CloudKernelFeatureOptions,
  layer: CloudKernelLayer,
): Result<CloudPlan, KernelError> {
  const extent = targets.sceneExtent ?? targets.surfaceExtent;
  if (!extent || extent.width < 1 || extent.height < 1) {
    return kernelErr(
      'kernel-surface-unavailable',
      CLOUD_KERNEL_FEATURE,
      'a non-empty scene extent',
      'provide the current internal scene dimensions',
    );
  }
  const { rendering } = layer;
  const layout = cloudViewLayout(
    [extent.width, extent.height],
    rendering,
    targets.extraMeta?.cloudDirect === true,
  );
  const caps = options.capabilities;
  const rasterReason = cloudRasterReason(
    caps,
    rendering.disableCompute,
    targets.msaaColor ? 4 : 1,
    layout.mode === 'direct',
  );
  const minMax = !rasterReason && layout.mode === 0;
  const emptySpace =
    !rasterReason &&
    rendering.emptySpaceSkipping &&
    layer.material.settings.emptySpaceSkipping &&
    caps.r16floatStorageLoad === true;
  if (
    !caps.rgba16floatRenderable ||
    caps.maxColorAttachments <
      (minMax
        ? 3
        : layout.mode === 'direct' && !CloudLighting.needsAerialPass(layer, targets)
          ? 1
          : 2)
  ) {
    return kernelErr(
      'kernel-capability-unsupported',
      CLOUD_KERNEL_FEATURE,
      'enough RGBA16F attachments for the selected cloud view',
      'check the device capability report',
    );
  }
  return ok({
    layout,
    minMax,
    emptySpace,
    rasterReason,
    forward: targets.extraMeta?.cloudForward === true,
  });
}

function sameMaterial(a: CloudKernelLayer, b: CloudKernelLayer): boolean {
  if (
    a.material.programIdentity !== b.material.programIdentity ||
    a.material.materialHandle !== b.material.materialHandle ||
    a.material.materialRevision !== b.material.materialRevision ||
    a.blueNoise !== b.blueNoise ||
    a.blueNoiseAtlas?.revision !== b.blueNoiseAtlas?.revision ||
    a.textures.length !== b.textures.length
  )
    return false;
  for (let i = 0; i < a.textures.length; i++) {
    if (
      a.textures[i] !== b.textures[i] ||
      a.material.textures[i]?.revision !== b.material.textures[i]?.revision
    )
      return false;
  }
  return true;
}

/**
 * VolumetricCloudRendering.cpp + VolumetricRenderTarget.cpp. There is one active
 * volume material and one mutually exclusive trace per view. Standard graph
 * submission owns the shared history pool, including on Worker and batch paths.
 */
export function createCloudKernelFeature(
  assets: KernelAssetApi,
  options: CloudKernelFeatureOptions,
): Result<CloudKernelFeatureHandle, KernelError> {
  const gpu = new CloudResources(assets);
  const history = new CloudViewHistory(options.historyPool);
  const lighting = new CloudLighting(assets, gpu, options);
  let disposed = false;
  let lastError: KernelError | undefined;

  function prepare(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    backdrop?: KernelGraphTextureHandle,
  ): Result<() => Result<void, KernelError>, KernelError> {
    if (!gpu.layer) return ok(() => ok(undefined));
    const plan = viewPlan(targets, options, gpu.layer);
    if (!plan.ok) {
      lastError = plan.error;
      return plan;
    }
    const graph = new CloudViewGraph(
      builder,
      targets,
      gpu,
      lighting,
      history,
      plan.value,
      options.hdrFormat ?? 'rgba16float',
    );
    const prepared = graph.prepare(backdrop);
    if (!prepared.ok) {
      lastError = prepared.error;
      return prepared;
    }
    return ok(() => {
      const result = prepared.value();
      lastError = result.ok ? undefined : result.error;
      return result;
    });
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: CLOUD_KERNEL_FEATURE,
    stage: 'after-opaque',
    after: [
      'kernel.subsurface-scatter',
      'kernel.ssr',
      'kernel.atmosphere-sky.aerial',
      'kernel.opaque-fog',
    ],
    before: ['kernel.points-lines', 'kernel.water-advanced'],
    enabled: false,
    needsResolvedDepth: true,
    requiresLightGridTexture: () => lighting.requiresLightGridTexture(),
    topologyKey(topology) {
      const layer = gpu.layer;
      if (!layer) return '';
      const r = layer.rendering;
      return [
        topology.surfaceWidth,
        topology.surfaceHeight,
        layer.material.programIdentity,
        +layer.holdout,
        +r.volumetricRenderTarget,
        r.mode,
        r.upsamplingMode,
        r.mode === 2 ? r.scale : 1,
        +r.disableCompute,
        +r.emptySpaceSkipping,
        lighting.topologyKey(),
      ].join(':');
    },
    installBeforeWater: prepare,
    install(builder, targets) {
      const prepared = prepare(builder, targets);
      return prepared.ok ? prepared.value() : prepared;
    },
    onFrameSubmitted() {
      lighting.commit();
    },
    onFrameDiscarded() {
      lighting.discard();
    },
  };

  return ok({
    feature,
    shadowFeature: lighting.shadowFeature,
    surfaceShadow: lighting.surfaceShadow,
    atmosphereShadow: lighting.atmosphereShadow,
    skyCapture: lighting.skyCapture,
    requiresShadowPass: () => lighting.requiresShadowPass(),
    setLayer(next) {
      if (disposed)
        return kernelErr(
          'kernel-disposed',
          CLOUD_KERNEL_FEATURE,
          'a live cloud feature',
          'register the feature on the recovered device',
        );
      const old = gpu.layer;
      if (!old && !next) return ok(undefined);
      if (!next) {
        const cleared = lighting.setLayer(undefined);
        lastError = cleared.ok ? undefined : cleared.error;
        history.reset();
        gpu.release();
        options.onGraphInvalidate?.();
        return cleared;
      }
      if (
        old &&
        (old.owner !== next.owner ||
          !sameMaterial(old, next) ||
          old.renderInMainPass !== next.renderInMainPass ||
          old.holdout !== next.holdout ||
          old.rendering.volumetricRenderTarget !== next.rendering.volumetricRenderTarget ||
          old.rendering.mode !== next.rendering.mode ||
          old.rendering.disableCompute !== next.rendering.disableCompute)
      ) {
        history.reset();
      }
      const ready = gpu.activate(next);
      if (!ready.ok) {
        lastError = ready.error;
        return ready;
      }
      const lit = lighting.setLayer(next);
      if (!lit.ok) {
        lastError = lit.error;
        return lit;
      }
      if (old?.material.programIdentity !== next.material.programIdentity)
        options.onGraphInvalidate?.();
      return ok(undefined);
    },
    resetHistory: () => history.reset(),
    inspect() {
      return {
        active: !!gpu.layer,
        owner: gpu.layer?.owner,
        capabilities: options.capabilities,
        lighting: lighting.inspect(),
        programCount: gpu.programCount,
        lastError: history.lastError ?? lastError,
        ...history.inspect(),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      history.dispose();
      lighting.dispose();
      gpu.release();
    },
  });
}
