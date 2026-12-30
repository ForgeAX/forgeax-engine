import {
  type DescribedPlugin,
  definePlugin,
  type Plugin,
  selectFallbackPlugin,
  type TargetCapability,
} from '@forgeax/engine-plugin/core';
import { DEFAULT_DESKTOP_TARGET_CAPABILITIES } from '../graph/render-plugin-host.js';
import { atmosphereSkyPlugin } from './atmosphere-sky.js';
import { autoExposurePlugin } from './auto-exposure.js';
import { bakedFieldPlugin } from './baked-field.js';
import { bloomPlugin } from './bloom.js';
import { capsuleShadowPlugin } from './capsule-shadow.js';
import { cloudsPlugin } from './clouds.js';
import { clusterLodPlugin } from './cluster-lod.js';
import { csmShadowPlugin } from './csm-shadow.js';
import { debugDrawPlugin } from './debug-draw.js';
import { decalsPlugin } from './decals.js';
import { deferredPipelinePlugin } from './deferred-pipeline.js';
import { dofPlugin } from './dof.js';
import { dynamicGiPlugin } from './dynamic-gi.js';
import { hzbPlugin } from './hzb.js';
import { iblPmremPlugin } from './ibl-pmrem.js';
import { lightShaftsPlugin } from './light-shafts.js';
import { morphGeometryPlugin } from './morph-geometry.js';
import { motionBlurPlugin } from './motion-blur.js';
import { occlusionCullPlugin } from './occlusion-cull.js';
import { oitPlugin } from './oit.js';
import { outlinePlugin } from './outline.js';
import { physicalMaterialExtensionsPlugin } from './physical-material-extensions.js';
import { planarReflectionPlugin } from './planar-reflection.js';
import { pointsLinesPlugin } from './points-lines.js';
import { sceneVelocityPlugin } from './scene-velocity.js';
import { smaaPlugin } from './smaa.js';
import { ssaoPlugin } from './ssao.js';
import { ssgiPlugin } from './ssgi.js';
import { ssrPlugin } from './ssr.js';
import { sssPlugin } from './sss.js';
import { stereoXrPlugin } from './stereo-xr.js';
import { taaPlugin } from './taa.js';
import { temporalUpscalerPlugin } from './temporal-upscaler.js';
import { vfxRenderPlugin } from './vfx.js';
import { visBufferPlugin } from './vis-buffer.js';
import { volumetricFogPlugin } from './volumetric-fog.js';
import { vsmPlugin } from './vsm.js';
import { waterSlwPlugin } from './water-slw.js';

export const STANDARD_3D_PLUGINS: readonly DescribedPlugin<Plugin.Object>[] =
  /*#__PURE__*/ Object.freeze([
    deferredPipelinePlugin,
    csmShadowPlugin,
    iblPmremPlugin,
    physicalMaterialExtensionsPlugin,
    hzbPlugin,
    ssaoPlugin,
    dynamicGiPlugin,
    ssgiPlugin,
    temporalUpscalerPlugin,
    taaPlugin,
    smaaPlugin,
    vsmPlugin,
    clusterLodPlugin,
    visBufferPlugin,
    occlusionCullPlugin,
    ssrPlugin,
    bloomPlugin,
    volumetricFogPlugin,
    cloudsPlugin,
    waterSlwPlugin,
    dofPlugin,
    motionBlurPlugin,
    outlinePlugin,
    planarReflectionPlugin,
    decalsPlugin,
    capsuleShadowPlugin,
    sssPlugin,
    lightShaftsPlugin,
    oitPlugin,
    stereoXrPlugin,
    atmosphereSkyPlugin,
    autoExposurePlugin,
    bakedFieldPlugin,
    vfxRenderPlugin,
    debugDrawPlugin,
    morphGeometryPlugin,
    pointsLinesPlugin,
    sceneVelocityPlugin,
  ]);

/** Full Standard 3D plugin bundle using `selectFallbackPlugin` to drop unsupported backends (e.g. DynamicGi HWRT without 'ray-query'). */
export function standard3dPlugin(
  capabilities:
    | ReadonlySet<TargetCapability>
    | readonly TargetCapability[] = DEFAULT_DESKTOP_TARGET_CAPABILITIES,
): DescribedPlugin<Plugin.Object> {
  const selected = selectFallbackPlugin(STANDARD_3D_PLUGINS, capabilities);
  return definePlugin(
    {
      id: 'forgeax.render.standard-3d',
      displayName: 'Standard 3D Render Bundle',
      realm: 'render',
      tier: 'domain',
      origin: 'engine',
      capabilities: ['webgpu'],
      children: selected.map((plugin) => plugin.name ?? ''),
    },
    {
      name: 'forgeax.render.standard-3d',
      inject: ['renderSlots'],
      apply(ctx) {
        const pending = selected.map((plugin) => ctx.plugin(plugin));
        ctx.renderSlots.markPluginInstalled('forgeax.render.standard-3d');
        return Promise.all(pending).then(() => undefined);
      },
    },
  );
}
