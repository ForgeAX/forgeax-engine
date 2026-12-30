import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  addMotionBlurPass,
  MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL,
  MotionBlurResources,
  setMotionBlurComputeSceneVelocityWgsl,
} from '@forgeax/engine-shader/feature-scene-velocity';
import type {} from '../graph/render-plugin-host.js';

export const motionBlurPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.motion-blur',
    displayName: 'Motion Blur',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.motion-blur',
    inject: ['renderSlots'],
    apply(ctx) {
      setMotionBlurComputeSceneVelocityWgsl(MOTION_BLUR_COMPUTE_SCENE_VELOCITY_WGSL);
      ctx.renderSlots.register('motion-blur', {
        enabled: true,
        addPass: addMotionBlurPass,
        createResources: (assets, hdrFormat, options) =>
          new MotionBlurResources(assets, hdrFormat, options),
      });
      ctx.renderSlots.markPluginInstalled('forgeax.render.motion-blur');
    },
  },
);
