import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  buildKernel4BglCustomSurfaceWgsl,
  buildVolumeComposite3dWgsl,
  buildVolumeScatterTemporal3dWgsl,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
  VOLUME_INJECT_3D_WGSL,
  VOLUME_INTEGRATE_3D_WGSL,
  WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS,
  WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS_SKINNED,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT_SKINNED,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL_SKINNED,
  WGSL_KERNEL_UNIFORM_PBR,
} from '@forgeax/engine-shader';
import {
  buildVsmAllocatePagesWgsl,
  buildVsmCullClustersEmitWgsl,
  buildVsmCullRegularCastersWgsl,
  buildVsmCustomMaskedAdapterWgsl,
  buildVsmDirectionalProjectionWgsl,
  buildVsmFinishClustersWindowWgsl,
  buildVsmInitDirtySlotsSeparateWgsl,
  buildVsmMergeStaticSlotsWgsl,
  buildVsmPrepareAndInvalidateWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
  buildVsmVolumeSamplingWgsl,
} from '@forgeax/engine-shader/feature-vsm';
import {
  buildStandardMaterial4BglWgsl,
  type StandardMaterialShaderPass,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { physicalMaterialExtensionsPlugin } from '../plugins/physical-material-extensions.js';

describe('Cutover #2A: Rust naga validation of Wave E StandardMaterial passes & #6008 directOutput WGSL', () => {
  mountRenderPluginsSync(new RenderPluginSlotRegistry(), [physicalMaterialExtensionsPlugin]);
  it('preserves #6008 directOutput toneMapped bypass and non-premul transparent alpha guard across unlit, lit, and uniform fallback WGSL', () => {
    const customUnlit = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      unlit: true,
      fsSurfaceWgsl: 'base = vec3<f32>(1.0);',
    });
    expect(customUnlit).toContain('let unlit_skip_tm = (mat_flags & 262144u) != 0u');
    expect(customUnlit).toContain(
      'let unlit_direct_premul_mask = select(unlit_direct_flags, unlit_direct_flags & ~4u, is_transparent && !is_premul);',
    );
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let skip_direct_tm = (mat_flags & 262144u) != 0u');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let fb_skip_tm = (mat_flags & 262144u) != 0u');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'let fb_eff_direct_params = select(u_scene.direct_output_params, vec4<f32>(1.0, u_scene.direct_output_params.yzw), fb_skip_tm);',
    );
  });

  it('parses and validates all 7 StandardMaterial4Bgl passes and shading-model permutations via Rust naga', async () => {
    const wasm = await ensureReady();
    const passes: readonly StandardMaterialShaderPass[] = [
      'forward',
      'forward-screen-shadow',
      'deferred-gbuffer-full',
      'deferred-gbuffer-compact',
      'depth-prepass',
      'velocity',
      'shadow-caster',
    ];
    const failures: string[] = [];

    const validateWgsl = (label: string, code: string) => {
      expect(code, label).not.toContain('__FX_TPL_');
      try {
        const parsed = wasm.parse(code);
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (err) {
        failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    for (const pass of passes) {
      validateWgsl(`tier0/${pass}`, buildStandardMaterial4BglWgsl({ pass }).wgsl);
      const anchored = buildStandardMaterial4BglWgsl({
        pass,
        alphaMode: 'mask',
        surfaceModuleWgsl: `fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var s = default_surface_data(input);
          s.opacity = fract(surfaceAbsolutePositionWS(input).x / 128.0);
          s.alphaClipThreshold = 0.5;
          return s;
        }`,
      });
      expect(anchored.wgsl).toContain('surfaceAbsolutePositionWS(input)');
      validateWgsl(`anchored/${pass}`, anchored.wgsl);
      validateWgsl(
        `tier1-skinned/${pass}`,
        buildStandardMaterial4BglWgsl({
          pass,
          skinned: true,
          tangentFrame32: true,
          vertexColors: true,
          maxUvChannel: 3,
          clearcoat: 0.8,
          sheen: 0.5,
          anisotropy: 0.4,
          iridescence: 0.6,
          transmission: 0.3,
          alphaMode: 'mask',
          hasLocalClippingPlanes: true,
        }).wgsl,
      );
    }

    for (const shadingModel of [
      'default-lit',
      'clear-coat',
      'cloth',
      'hair',
      'eye',
      'subsurface',
      'preintegrated-skin',
      'thin-translucent',
      'toon',
      'matcap',
      'unlit',
    ] as const) {
      validateWgsl(
        `model/${shadingModel}`,
        buildStandardMaterial4BglWgsl({ pass: 'forward', shadingModel }).wgsl,
      );
    }

    const fwdWaveE = buildStandardMaterial4BglWgsl({ pass: 'forward' }).wgsl;
    validateWgsl('wave-e/strip-forward-extras', stripUnsupportedForwardExtrasWgsl(fwdWaveE));
    for (const alphaMode of ['opaque', 'mask', 'hash', 'blend'] as const) {
      const forward = buildStandardMaterial4BglWgsl({
        pass: 'forward',
        alphaMode: alphaMode === 'hash' ? 'opaque' : alphaMode,
        alphaHash: alphaMode === 'hash',
      }).wgsl;
      expect(forward).toContain('textureDimensions(t_ssao_mask');
      const stripped = stripUnsupportedForwardExtrasWgsl(forward);
      expect(stripped).not.toContain('t_ssao_mask');
      expect(stripUnsupportedForwardExtrasWgsl(stripped)).toBe(stripped);
      validateWgsl(`wave-e/strip-forward-extras/${alphaMode}`, stripped);
    }
    const ownMask = `struct View { ssr_proj_meta: vec4<f32> }
@group(0) @binding(0) var<uniform> u_view: View;
@group(0) @binding(1) var t_ssao_mask: texture_2d<f32>;
@fragment fn fs_main() -> @location(0) f32 {
  var ao = 1.0;
  if (u_view.ssr_proj_meta.w > 0.5) {
    ao = ao * textureLoad(t_ssao_mask, vec2<i32>(0), 0).r;
  }
  return ao;
}`;
    expect(stripUnsupportedForwardExtrasWgsl(ownMask)).toBe(ownMask);
    validateWgsl('wave-e/preserve-independent-mask', ownMask);
    const declaration = '@group(2) @binding(19) var t_ssao_mask: texture_2d<f32>;';
    for (const note of [`// ${declaration}`, `/* /* example */ ${declaration} */`]) {
      const annotated = `${note}\n${ownMask}`;
      expect(stripUnsupportedForwardExtrasWgsl(annotated)).toBe(annotated);
      validateWgsl('wave-e/preserve-documented-mask', annotated);
    }
    validateWgsl('wave-e/strip-point-shadow', stripUnsupportedPointShadowCubeArrayWgsl(fwdWaveE));
    validateWgsl('p0-4/front-layer-prepass', WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS);
    validateWgsl('p0-4/front-layer-prepass-skinned', WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS_SKINNED);
    validateWgsl(
      'p0-9a/deferred-forward-only-gbuffer-compact',
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT,
    );
    validateWgsl(
      'p0-9a/deferred-forward-only-gbuffer-compact-skinned',
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT_SKINNED,
    );
    validateWgsl(
      'p0-9a/deferred-forward-only-gbuffer-full',
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL,
    );
    validateWgsl(
      'p0-9a/deferred-forward-only-gbuffer-full-skinned',
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL_SKINNED,
    );
    validateWgsl('p0-7/volume-inject-3d', VOLUME_INJECT_3D_WGSL);
    validateWgsl('p0-7/volume-scatter-temporal-3d', buildVolumeScatterTemporal3dWgsl());
    validateWgsl(
      'p0-7/volume-scatter-temporal-3d-point-vsm',
      buildVolumeScatterTemporal3dWgsl({
        pointShadow: true,
        virtualSampling: buildVsmVolumeSamplingWgsl(20),
      }),
    );
    validateWgsl('p0-7/volume-integrate-3d', VOLUME_INTEGRATE_3D_WGSL);
    validateWgsl('p0-7/volume-composite-3d', buildVolumeComposite3dWgsl(false, false));
    validateWgsl('p0-7/volume-composite-3d-msaa-occ', buildVolumeComposite3dWgsl(true, true));
    validateWgsl('p0-6/vsm-raster-opaque-skinned', buildVsmRasterOpaqueWgsl(false, true));
    validateWgsl('p0-6/vsm-raster-opaque-skinned-u32', buildVsmRasterOpaqueWgsl(false, true, true));
    validateWgsl('p0-6/vsm-raster-masked-skinned', buildVsmRasterMaskedWgsl(true));
    validateWgsl('p0-6/vsm-raster-masked-skinned-u32', buildVsmRasterMaskedWgsl(true, true));
    validateWgsl(
      'p0-6/vsm-raster-custom-masked',
      buildVsmCustomMaskedAdapterWgsl({ skinned: false, alphaHash: false }),
    );
    validateWgsl(
      'p0-6/vsm-raster-custom-skinned-alphahash',
      buildVsmCustomMaskedAdapterWgsl({ skinned: true, alphaHash: true }),
    );
    validateWgsl(
      'p0-6/vsm-raster-custom-skinned-u32-alphahash',
      buildVsmCustomMaskedAdapterWgsl({ skinned: true, skinJointsU32: true, alphaHash: true }),
    );
    validateWgsl(
      'p0-6/vsm-directional-projection-smrt-deferred',
      buildVsmDirectionalProjectionWgsl(false),
    );
    validateWgsl(
      'p0-6/vsm-directional-projection-smrt-forward',
      buildVsmDirectionalProjectionWgsl(true),
    );
    validateWgsl('p0-6b/vsm-prepare-invalidate', buildVsmPrepareAndInvalidateWgsl());
    validateWgsl('p0-6b/vsm-allocate-pages', buildVsmAllocatePagesWgsl());
    validateWgsl('p0-6b/vsm-cull-regular-casters', buildVsmCullRegularCastersWgsl());
    validateWgsl('p0-6b/vsm-cull-clusters-emit', buildVsmCullClustersEmitWgsl());
    validateWgsl('p0-6b/vsm-finish-clusters-window', buildVsmFinishClustersWindowWgsl());
    validateWgsl('p0-6b/vsm-init-dirty-slots-separate', buildVsmInitDirtySlotsSeparateWgsl());
    validateWgsl('p0-6b/vsm-merge-static-slots', buildVsmMergeStaticSlotsWgsl());
    expect(failures).toEqual([]);
  }, 30_000);

  it('keeps apply_volumetric_fog_3d single-exit to prevent macOS Metal compiler crashes on discard-capable 4-BGL shaders', () => {
    const match = WGSL_KERNEL_4BGL_PBR.match(/fn apply_volumetric_fog_3d\([\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const fnBody = match?.[0] ?? '';
    expect(fnBody).toContain('textureSampleLevel(t_volumetric_fog');
    expect(fnBody.match(/\breturn\b/g)?.length).toBe(1);
    const stripped = stripUnsupportedForwardExtrasWgsl(WGSL_KERNEL_4BGL_PBR);
    expect(stripped).not.toContain('t_volumetric_fog');
  });
});
