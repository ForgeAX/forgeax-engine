import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { PHYSICAL_ANISOTROPY_WGSL } from '@forgeax/engine-shader/feature-physical-anisotropy';
import { PHYSICAL_CLEARCOAT_WGSL } from '@forgeax/engine-shader/feature-physical-clearcoat';
import {
  EYE_SHADING_WGSL,
  HAIR_SHADING_WGSL,
  PHYSICAL_CLOTH_WGSL,
  PREINTEGRATED_SKIN_WGSL,
  SUBSURFACE_SHADING_WGSL,
} from '@forgeax/engine-shader/feature-physical-hair-eye-cloth';
import { PHYSICAL_IRIDESCENCE_WGSL } from '@forgeax/engine-shader/feature-physical-iridescence';
import { PHYSICAL_SHEEN_WGSL } from '@forgeax/engine-shader/feature-physical-sheen';
import {
  STANDARD_TRANSMISSION_WGSL,
  THIN_TRANSLUCENT_WGSL,
} from '@forgeax/engine-shader/feature-physical-transmission';
import { registerPhysicalMaterialWgsl } from '@forgeax/engine-shader/physical-material-registry';
import type {} from '../graph/render-plugin-host.js';

export const clearcoatMaterialPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.material-clearcoat',
    displayName: 'Physical Material Clearcoat Lobe',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.material-clearcoat',
    inject: ['renderSlots'],
    apply(ctx) {
      registerPhysicalMaterialWgsl({ clearcoat: PHYSICAL_CLEARCOAT_WGSL });
      ctx.renderSlots.register('material-clearcoat', { wgsl: PHYSICAL_CLEARCOAT_WGSL });
      ctx.renderSlots.markPluginInstalled('forgeax.render.material-clearcoat');
    },
  },
);

export const sheenMaterialPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.material-sheen',
    displayName: 'Physical Material Sheen Lobe',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.material-sheen',
    inject: ['renderSlots'],
    apply(ctx) {
      registerPhysicalMaterialWgsl({ sheen: PHYSICAL_SHEEN_WGSL });
      ctx.renderSlots.register('material-sheen', { wgsl: PHYSICAL_SHEEN_WGSL });
      ctx.renderSlots.markPluginInstalled('forgeax.render.material-sheen');
    },
  },
);

export const anisotropyMaterialPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.material-anisotropy',
    displayName: 'Physical Material Anisotropy Lobe',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.material-anisotropy',
    inject: ['renderSlots'],
    apply(ctx) {
      registerPhysicalMaterialWgsl({ anisotropy: PHYSICAL_ANISOTROPY_WGSL });
      ctx.renderSlots.register('material-anisotropy', { wgsl: PHYSICAL_ANISOTROPY_WGSL });
      ctx.renderSlots.markPluginInstalled('forgeax.render.material-anisotropy');
    },
  },
);

export const iridescenceMaterialPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.render.material-iridescence',
    displayName: 'Physical Material Iridescence Lobe',
    realm: 'render',
    tier: 'domain',
    origin: 'engine',
    capabilities: ['webgpu'],
  },
  {
    name: 'forgeax.render.material-iridescence',
    inject: ['renderSlots'],
    apply(ctx) {
      registerPhysicalMaterialWgsl({ iridescence: PHYSICAL_IRIDESCENCE_WGSL });
      ctx.renderSlots.register('material-iridescence', { wgsl: PHYSICAL_IRIDESCENCE_WGSL });
      ctx.renderSlots.markPluginInstalled('forgeax.render.material-iridescence');
    },
  },
);

export const transmissionMaterialPlugin: DescribedPlugin<Plugin.Object> =
  /*#__PURE__*/ definePlugin(
    {
      id: 'forgeax.render.material-transmission',
      displayName: 'Physical Material Transmission & Thin Translucent',
      realm: 'render',
      tier: 'domain',
      origin: 'engine',
      capabilities: ['webgpu'],
    },
    {
      name: 'forgeax.render.material-transmission',
      inject: ['renderSlots'],
      apply(ctx) {
        registerPhysicalMaterialWgsl({
          thinTranslucent: THIN_TRANSLUCENT_WGSL,
          transmission: STANDARD_TRANSMISSION_WGSL,
        });
        ctx.renderSlots.register('material-transmission', {
          thinTranslucentWgsl: THIN_TRANSLUCENT_WGSL,
          transmissionWgsl: STANDARD_TRANSMISSION_WGSL,
        });
        ctx.renderSlots.markPluginInstalled('forgeax.render.material-transmission');
      },
    },
  );

export const hairEyeClothMaterialPlugin: DescribedPlugin<Plugin.Object> =
  /*#__PURE__*/ definePlugin(
    {
      id: 'forgeax.render.material-hair-eye-cloth',
      displayName: 'Physical Material Hair, Eye, Cloth & Skin Shading Models',
      realm: 'render',
      tier: 'domain',
      origin: 'engine',
      capabilities: ['webgpu'],
    },
    {
      name: 'forgeax.render.material-hair-eye-cloth',
      inject: ['renderSlots'],
      apply(ctx) {
        registerPhysicalMaterialWgsl({
          hair: HAIR_SHADING_WGSL,
          eye: EYE_SHADING_WGSL,
          cloth: PHYSICAL_CLOTH_WGSL,
          subsurface: SUBSURFACE_SHADING_WGSL,
          preintegratedSkin: PREINTEGRATED_SKIN_WGSL,
        });
        ctx.renderSlots.register('material-hair-eye-cloth', {
          hairWgsl: HAIR_SHADING_WGSL,
          eyeWgsl: EYE_SHADING_WGSL,
          clothWgsl: PHYSICAL_CLOTH_WGSL,
          subsurfaceWgsl: SUBSURFACE_SHADING_WGSL,
          preintegratedSkinWgsl: PREINTEGRATED_SKIN_WGSL,
        });
        ctx.renderSlots.markPluginInstalled('forgeax.render.material-hair-eye-cloth');
      },
    },
  );

const ALL_MATERIAL_EXTENSION_PLUGINS: readonly DescribedPlugin<Plugin.Object>[] =
  /*#__PURE__*/ Object.freeze([
    clearcoatMaterialPlugin,
    sheenMaterialPlugin,
    anisotropyMaterialPlugin,
    iridescenceMaterialPlugin,
    transmissionMaterialPlugin,
    hairEyeClothMaterialPlugin,
  ]);

/** Composite Cordis plugin installing all Wave E physical material WGSL extensions. */
export const physicalMaterialExtensionsPlugin: DescribedPlugin<Plugin.Object> =
  /*#__PURE__*/ definePlugin(
    {
      id: 'forgeax.render.physical-material-extensions',
      displayName: 'Physical Material Extensions Bundle',
      realm: 'render',
      tier: 'domain',
      origin: 'engine',
      capabilities: ['webgpu'],
      children: ALL_MATERIAL_EXTENSION_PLUGINS.map((plugin) => plugin.name ?? ''),
    },
    {
      name: 'forgeax.render.physical-material-extensions',
      inject: ['renderSlots'],
      apply(ctx) {
        const pending = ALL_MATERIAL_EXTENSION_PLUGINS.map((plugin) => ctx.plugin(plugin));
        ctx.renderSlots.register('physical-material-extensions', { enabled: true });
        ctx.renderSlots.markPluginInstalled('forgeax.render.physical-material-extensions');
        return Promise.all(pending).then(() => undefined);
      },
    },
  );
