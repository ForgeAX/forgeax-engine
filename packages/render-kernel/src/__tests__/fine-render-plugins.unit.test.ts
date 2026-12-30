import {
  Context,
  inspectPluginTree,
  mountPlugins,
  readPluginDescriptor,
  selectFallbackPlugin,
} from '@forgeax/engine-plugin/core';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import {
  DEFAULT_BROWSER_TARGET_CAPABILITIES,
  DEFAULT_DESKTOP_TARGET_CAPABILITIES,
  DEFAULT_WECHAT_TARGET_CAPABILITIES,
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
  renderKernelPlugin,
} from '../graph/render-plugin-host.js';
import type { ShaderProgramId, TextureId } from '../handles.js';
import { KernelRenderFeatureSuite } from '../host-bridge/feature-suite.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { atmosphereSkyPlugin } from '../plugins/atmosphere-sky.js';
import { autoExposurePlugin } from '../plugins/auto-exposure.js';
import { bakedFieldPlugin } from '../plugins/baked-field.js';
import { bloomPlugin } from '../plugins/bloom.js';
import { capsuleShadowPlugin } from '../plugins/capsule-shadow.js';
import { cloudsPlugin } from '../plugins/clouds.js';
import { clusterLodPlugin } from '../plugins/cluster-lod.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';
import { debugDrawPlugin } from '../plugins/debug-draw.js';
import { decalsPlugin } from '../plugins/decals.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { dofPlugin } from '../plugins/dof.js';
import { dynamicGiPlugin } from '../plugins/dynamic-gi.js';
import { hzbPlugin } from '../plugins/hzb.js';
import { iblPmremPlugin } from '../plugins/ibl-pmrem.js';
import { lightShaftsPlugin } from '../plugins/light-shafts.js';
import { morphGeometryPlugin } from '../plugins/morph-geometry.js';
import { motionBlurPlugin } from '../plugins/motion-blur.js';
import { occlusionCullPlugin } from '../plugins/occlusion-cull.js';
import { oitPlugin } from '../plugins/oit.js';
import { outlinePlugin } from '../plugins/outline.js';
import {
  anisotropyMaterialPlugin,
  clearcoatMaterialPlugin,
  hairEyeClothMaterialPlugin,
  iridescenceMaterialPlugin,
  physicalMaterialExtensionsPlugin,
  sheenMaterialPlugin,
  transmissionMaterialPlugin,
} from '../plugins/physical-material-extensions.js';
import { planarReflectionPlugin } from '../plugins/planar-reflection.js';
import { pointsLinesPlugin } from '../plugins/points-lines.js';
import { sceneVelocityPlugin } from '../plugins/scene-velocity.js';
import { smaaPlugin } from '../plugins/smaa.js';
import { ssaoPlugin } from '../plugins/ssao.js';
import { ssgiPlugin } from '../plugins/ssgi.js';
import { ssrPlugin } from '../plugins/ssr.js';
import { sssPlugin } from '../plugins/sss.js';
import { STANDARD_3D_PLUGINS, standard3dPlugin } from '../plugins/standard-3d.js';
import {
  STANDARD_3D_BROWSER_PLUGINS,
  standard3dBrowserPlugin,
} from '../plugins/standard-3d-browser.js';
import { stereoXrPlugin } from '../plugins/stereo-xr.js';
import { taaPlugin } from '../plugins/taa.js';
import { temporalUpscalerPlugin } from '../plugins/temporal-upscaler.js';
import { vfxRenderPlugin } from '../plugins/vfx.js';
import { visBufferPlugin } from '../plugins/vis-buffer.js';
import { volumetricFogPlugin } from '../plugins/volumetric-fog.js';
import { vsmPlugin } from '../plugins/vsm.js';
import { waterSlwPlugin } from '../plugins/water-slw.js';

const ALL_FINE_PLUGINS = [
  deferredPipelinePlugin,
  csmShadowPlugin,
  iblPmremPlugin,
  physicalMaterialExtensionsPlugin,
  clearcoatMaterialPlugin,
  sheenMaterialPlugin,
  anisotropyMaterialPlugin,
  iridescenceMaterialPlugin,
  transmissionMaterialPlugin,
  hairEyeClothMaterialPlugin,
  hzbPlugin,
  ssaoPlugin,
  dynamicGiPlugin,
  ssgiPlugin,
  temporalUpscalerPlugin,
  taaPlugin,
  smaaPlugin,
  vsmPlugin,
  waterSlwPlugin,
  clusterLodPlugin,
  visBufferPlugin,
  occlusionCullPlugin,
  ssrPlugin,
  bloomPlugin,
  volumetricFogPlugin,
  cloudsPlugin,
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
];

function createMockAssets() {
  let nextTex = 1;
  let nextSh = 1;
  const destroyedTextures: number[] = [];
  const api = {
    createTexture: vi.fn(() => ok(nextTex++ as TextureId)),
    destroyTexture: vi.fn((id: TextureId) => {
      destroyedTextures.push(Number(id));
      return ok(undefined);
    }),
    createBuffer: vi.fn(() => ok(1)),
    destroyBuffer: vi.fn(() => ok(undefined)),
    writeBuffer: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(1)),
    destroySampler: vi.fn(() => ok(undefined)),
    registerShaderProgram: vi.fn(() => ok(nextSh++ as ShaderProgramId)),
    destroyShaderProgram: vi.fn(() => ok(undefined)),
  };
  return { api, destroyedTextures };
}

function createMinimalRendererMock(slots: RenderPluginSlotRegistry) {
  const registered = new Map<string, { name: string; enabled?: boolean }>();
  return {
    slots,
    supportsScene4Bgl: true,
    supportsCompute: true,
    supportsForwardExtras: true,
    supportsExtendedLighting: true,
    r16floatRenderable: true,
    registerFeature: vi.fn((feature: { name: string; enabled?: boolean }) => {
      registered.set(feature.name, feature);
      return ok(undefined);
    }),
    unregisterFeature: vi.fn((name: string) => registered.delete(name)),
    setFeatureEnabled: vi.fn((name: string, enabled: boolean) => {
      const entry = registered.get(name);
      if (!entry) return false;
      entry.enabled = enabled;
      return true;
    }),
    listFeatures: () => [...registered.values()],
    invalidateFeatureGraph: vi.fn(),
    setMotionBlurVelocityViewProvider: vi.fn(),
    registered,
  };
}

describe('fine-grained pure-ESM Cordis render plugins', () => {
  it('exposes valid PluginDescriptor metadata on every fine render plugin without vendor prefixes', () => {
    expect(ALL_FINE_PLUGINS).toHaveLength(44);
    expect(STANDARD_3D_PLUGINS).toHaveLength(38);
    expect(STANDARD_3D_BROWSER_PLUGINS).toHaveLength(37);

    const ids = new Set<string>();
    for (const plugin of ALL_FINE_PLUGINS) {
      const desc = readPluginDescriptor(plugin);
      expect(desc).toBeDefined();
      expect(desc?.realm).toBe('render');
      expect(desc?.id.startsWith('forgeax.render.')).toBe(true);
      expect(desc?.displayName.length).toBeGreaterThan(0);
      const id = desc?.id ?? '';
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }
    expect(readPluginDescriptor(ssaoPlugin)?.dependsOn).toContain('forgeax.render.hzb');
  });

  it('prunes dynamicGiPlugin when ray-query capability is absent and selects ssgiPlugin fallback', () => {
    const browserGi = selectFallbackPlugin(
      [dynamicGiPlugin, ssgiPlugin],
      DEFAULT_BROWSER_TARGET_CAPABILITIES,
    );
    expect(browserGi.map((p) => readPluginDescriptor(p)?.id)).toEqual(['forgeax.render.ssgi']);

    const wechatGi = selectFallbackPlugin(
      [dynamicGiPlugin, ssgiPlugin],
      DEFAULT_WECHAT_TARGET_CAPABILITIES,
    );
    expect(wechatGi.map((p) => readPluginDescriptor(p)?.id)).toEqual(['forgeax.render.ssgi']);

    const desktopGi = selectFallbackPlugin(
      [dynamicGiPlugin, ssgiPlugin],
      DEFAULT_DESKTOP_TARGET_CAPABILITIES,
    );
    expect(desktopGi.map((p) => readPluginDescriptor(p)?.id)).toEqual([
      'forgeax.render.dynamic-gi',
    ]);

    const browserBundle = readPluginDescriptor(
      standard3dBrowserPlugin(DEFAULT_DESKTOP_TARGET_CAPABILITIES),
    );
    expect(browserBundle?.children).not.toContain('forgeax.render.dynamic-gi');
    expect(browserBundle?.children).toContain('forgeax.render.temporal-upscaler');
    expect(browserBundle?.children).toContain('forgeax.render.taa');
    expect(browserBundle?.children).toContain('forgeax.render.smaa');

    const desktopBundle = readPluginDescriptor(
      standard3dPlugin(DEFAULT_DESKTOP_TARGET_CAPABILITIES),
    );
    expect(desktopBundle?.children).toContain('forgeax.render.dynamic-gi');
    expect(desktopBundle?.children).toContain('forgeax.render.deferred');
    expect(desktopBundle?.children).toContain('forgeax.render.csm-shadow');
    expect(desktopBundle?.children).toContain('forgeax.render.ibl-pmrem');
    expect(desktopBundle?.children).toContain('forgeax.render.physical-material-extensions');
    expect(desktopBundle?.children).not.toContain('forgeax.render.ssgi');

    const fallbackBundle = readPluginDescriptor(
      standard3dPlugin(DEFAULT_BROWSER_TARGET_CAPABILITIES),
    );
    expect(fallbackBundle?.children).not.toContain('forgeax.render.dynamic-gi');
    expect(fallbackBundle?.children).toContain('forgeax.render.ssgi');
  });

  it('runs Thin RenderGraph Slot Host with 0 optional plugins and mounts ssaoPlugin cleanly on demand', () => {
    const slots = new RenderPluginSlotRegistry();
    const { api, destroyedTextures } = createMockAssets();
    const renderer = createMinimalRendererMock(slots);
    const suite = new KernelRenderFeatureSuite(
      renderer as never,
      { supportsCompute: true, supportsScene4Bgl: true } as never,
      api as never,
      'rgba16float',
      'rgba8unorm',
    );

    // Zero optional plugins installed => structured unsupported errors, zero features registered.
    expect(slots.listSlots()).toEqual([]);
    const aoErr = suite.enableGtao();
    expect(aoErr.ok).toBe(false);
    if (!aoErr.ok) expect(aoErr.error.code).toBe('kernel-capability-unsupported');
    expect(suite.enableDynamicGi().ok).toBe(false);
    expect(suite.enableSsr().ok).toBe(false);
    expect(suite.enableVolumetricFog().ok).toBe(false);
    expect(suite.enableTemporalUpscaler().ok).toBe(false);
    expect(suite.enableTaa().ok).toBe(false);
    expect(renderer.registered.size).toBe(0);

    // Fallback 1x1 textures allocate lazily and cache per kind.
    const whiteAo = slots.ensureFallbackTexture(api as never, 'white-r8');
    const whiteAoAgain = slots.ensureFallbackTexture(api as never, 'white-r8');
    const blackRgba = slots.ensureFallbackTexture(api as never, 'black-rgba8');
    expect(whiteAo).toBeDefined();
    expect(whiteAoAgain).toBe(whiteAo);
    expect(blackRgba).toBeDefined();
    expect(api.createTexture).toHaveBeenCalledTimes(2);

    // Mount hzbPlugin + ssaoPlugin => slots populate and enableGtao succeeds cleanly.
    const installed = mountRenderPluginsSync(
      slots,
      [hzbPlugin, ssaoPlugin, dynamicGiPlugin],
      DEFAULT_BROWSER_TARGET_CAPABILITIES,
    );
    expect(installed.map((p) => readPluginDescriptor(p)?.id)).toEqual([
      'forgeax.render.hzb',
      'forgeax.render.ssao',
    ]);
    expect(slots.has('hzb')).toBe(true);
    expect(slots.has('ssao')).toBe(true);
    expect(slots.has('dynamic-gi')).toBe(false);

    const aoOk = suite.enableGtao({ radius: 1.5, intensity: 0.8 });
    expect(aoOk.ok).toBe(true);
    expect(renderer.registered.has('kernel.gtao')).toBe(true);

    suite.dispose();
    slots.dispose();
    expect(destroyedTextures.length).toBeGreaterThanOrEqual(2);
    expect(slots.listSlots()).toEqual([]);
  });

  it('mounts renderKernelPlugin and standard3dBrowserPlugin asynchronously via Cordis mountPlugins and exposes live Fibers', async () => {
    const slots = new RenderPluginSlotRegistry();
    const ctx = new Context();
    slots.attachPluginContext(ctx);
    const kernelPlugin = renderKernelPlugin(slots);
    expect(readPluginDescriptor(kernelPlugin)?.tier).toBe('kernel');
    await ctx.plugin(kernelPlugin);
    const mounted = await mountPlugins(
      ctx,
      [standard3dBrowserPlugin()],
      DEFAULT_BROWSER_TARGET_CAPABILITIES,
    );
    expect(mounted).toHaveLength(1);
    expect(slots.has('deferred')).toBe(true);
    expect(slots.has('csm-shadow')).toBe(true);
    expect(slots.has('ibl-pmrem')).toBe(true);
    expect(slots.has('material-clearcoat')).toBe(true);
    expect(slots.has('material-iridescence')).toBe(true);
    expect(slots.has('material-transmission')).toBe(true);
    expect(slots.has('material-hair-eye-cloth')).toBe(true);
    expect(slots.has('hzb')).toBe(true);
    expect(slots.has('ssao')).toBe(true);
    expect(slots.has('dynamic-gi')).toBe(false);

    const tree = inspectPluginTree(ctx);
    const ids = tree.flat.map((node) => node.descriptor?.id).filter(Boolean);
    expect(ids).toContain('forgeax.kernel.render-kernel');
    expect(ids).toContain('forgeax.render.standard-3d-browser');
    expect(ids).toContain('forgeax.render.deferred');
    expect(ids).toContain('forgeax.render.material-iridescence');

    await ctx.fiber.dispose();
    slots.dispose();
  });

  it('compiles a minimal core standard pipeline with zero SSAO, HZB, or dynamic-gi passes when 0 optional plugins are installed', () => {
    const pipeline = createKernelStandardPipeline(
      {
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: false,
        supportsScene4Bgl: true,
        supportsCompute: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        hasSkybox: false,
        hasTransparent: false,
        bloomEnabled: false,
        fxaaEnabled: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        surfaceWidth: 960,
        surfaceHeight: 540,
      },
      [],
    );
    const compiled = compileKernelRenderPipeline(pipeline, [], {
      surfaceSize: { width: 960, height: 540 },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const passNames = compiled.value.inspect().passes.map((p) => p.name);
    for (const forbidden of ['ssao', 'gtao', 'hzb', 'hwrt', 'dynamic-gi', 'ssr', 'volumetric']) {
      expect(passNames.filter((name) => name.includes(forbidden))).toEqual([]);
    }
    expect(passNames.length).toBeGreaterThanOrEqual(2);
    expect(passNames.length).toBeLessThanOrEqual(5);
  });
});
