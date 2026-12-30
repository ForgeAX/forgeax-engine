import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import {
  buildCustomSurfaceSceneVelocityWgsl,
  createSceneVelocityKernelFeature,
} from '@forgeax/engine-shader/feature-scene-velocity';
import type {} from '../graph/render-plugin-host.js';

import { setCustomSceneVelocityWgslBuilder } from '../host-bridge/custom-surface-sync.js';

export const sceneVelocityPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.scene-velocity',
    displayName: 'Scene Velocity Buffer',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.scene-velocity',
    inject: ['renderSlots'],
    apply(ctx) {
      setCustomSceneVelocityWgslBuilder(buildCustomSurfaceSceneVelocityWgsl);
      ctx.renderSlots.register('scene-velocity', createSceneVelocityKernelFeature);
      ctx.renderSlots.markPluginInstalled('forgeax.render.scene-velocity');
    },
  },
);
