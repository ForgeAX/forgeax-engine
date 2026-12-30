import { describe, expect, it } from 'vitest';
import {
  buildKernel4BglCustomSurfaceWgsl,
  buildKernel4BglPbrWgsl,
  buildKernelUniformPbrWgsl,
  stripUnsupportedForwardExtrasWgsl,
} from '../kernel/core-pipeline-wgsl.js';
import {
  FORWARD_PASS_ALLOWS_SSR_WGSL,
  FORWARD_PASS_SIMPLE_VIEW_WGSL,
  linkForwardPass,
} from '../kernel/forward-pass-variant.js';
import { WGSL_FORWARD_SCREEN_SHADOW_RECEIVER } from '../kernel/forward-screen-shadow-wgsl.js';
import { buildKernelUniformPbrOitWgsl } from '../kernel/oit-pbr-wgsl.js';
import { PIPELINE_WGSL_ASSETS } from '../kernel/pipeline-wgsl-assets.js';
import { KERNEL_VIEW_FLAG_IS_ORTHO } from '../kernel/shared-pbr-wgsl.js';
import { SubmittedSkyIrradiance } from '../kernel-frame/features/atmosphere-sky-feature.js';
import type { KernelGraphTextureHandle } from '../kernel-frame/kernel-interfaces.js';
import type { BufferId, TextureId } from '../kernel-frame/kernel-primitives.js';

import { KernelViewUniform, writeKernelMaterialUniform } from '../kernel-frame/shared-shaders.js';
import {
  FALLBACK_SCENE_PCSS_OFFSET,
  FALLBACK_SCENE_UBO_FLOATS,
  fallbackUsesPrefilteredPerspective,
  packFallbackSceneUniform,
} from '../kernel-frame/standard-fallback-uniforms.js';
import { resolveUniformPbrFeatureFlags } from '../kernel-frame/standard-graph-passes.js';
import { buildStandardMaterial4BglWgsl } from '../kernel-frame/standard-material-shader.js';
import {
  encodeStandardViewRenderFlags,
  isSimpleMobileView,
  mobileCsmInvTransition,
  packAtmosphereAerialUniform,
  packMaterialParams,
} from '../kernel-frame/standard-renderer-helpers.js';
import { getCachedUniformPbrBgl } from '../kernel-frame/standard-renderer-resources.js';
import type {
  KernelStandardCameraInput,
  KernelStandardPipelineFrame,
} from '../kernel-frame/types.js';

const opaque = { noDiscard: true, standardPbrOnly: true, passShadowFilter: true, textureMask: 1 };
const code = buildKernel4BglPbrWgsl(opaque);
const body = (wgsl: string) => wgsl.slice(wgsl.indexOf('@fragment'));

describe('Forward surface inputs', () => {
  it('reads the mirrored view texture bias only once per material sample', () => {
    for (const source of [
      code,
      WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
      buildStandardMaterial4BglWgsl({ pass: 'forward' }).wgsl,
    ]) {
      expect(source).toContain('let surface_mip_bias = bitcast<f32>(u_view.view_flags.z);');
    }
    expect(buildStandardMaterial4BglWgsl({ pass: 'shadow-caster' }).wgsl).not.toContain(
      'bitcast<f32>(u_view.view_flags.z)',
    );
  });
  it('uses the replayable light channel predicate for both light spans', () => {
    const fragment = body(code);
    expect(
      fragment.match(/lightingChannelsMatch\(light\.flags_meta\.w, in\.obj_meta\.y\)/g),
    ).toHaveLength(2);
    expect(fragment).not.toMatch(/in\.obj_meta\.y\s*&\s*light\.flags_meta\.w/);
  });
  it('uses the uploaded directional vector for both extended Forward receivers', () => {
    for (const source of [
      PIPELINE_WGSL_ASSETS['material/standard/forward-directional'],
      PIPELINE_WGSL_ASSETS['material/standard/per-light'],
    ]) {
      expect(source).toContain('l = -light.direction_intensity.xyz;');
      expect(source).not.toContain('let d_len = length(light.direction_intensity.xyz);');
    }
  });
  it('normalizes the sky direction once and preserves the +Y fallback', () => {
    const view = new KernelViewUniform();
    for (const [direction, expected] of [
      [
        [0, 3, 4],
        [0, 0.6, 0.8],
      ],
      [
        [0, 0, 0],
        [0, 1, 0],
      ],
    ] as const) {
      view.skylight([1, 1, 1], 1, [0, 0, 0], 0, direction);
      expect(view.f32.slice(129, 132)).toEqual(new Float32Array(expected));
    }
  });
  it('uses the packed first cascade and the layer resolution for mobile 3x3', () => {
    const f = new Float32Array(80);
    f[16] = 3;
    f[20] = 4;
    f[26] = 2;
    expect(mobileCsmInvTransition(f, 16, 1024)).toBeCloseTo(512, 4);
    f[26] = 1;
    expect(mobileCsmInvTransition(f, 16, 512)).toBeCloseTo(512, 4);
    f[26] = 0;
    expect(mobileCsmInvTransition(f, 16, 512)).toBeCloseTo(1e5, 4);
  });
  it('selects a custom surface layout from its compiled program, including blended Standard nodes', () => {
    const out = new Float32Array(80);
    const common = {
      key: 'surface',
      baseColor: [1, 1, 1, 1],
      customShaderKey: 'node',
      transparent: true,
    } as const;
    const stock = new Float32Array(80);
    packMaterialParams({ key: 'stock', baseColor: common.baseColor }, stock);
    packMaterialParams({ ...common, customStandardPbrOnly: true }, out);
    expect(out.slice(68, 72)).toEqual(stock.slice(68, 72));
    packMaterialParams(common, out);
    expect(out.slice(68, 72)).toEqual(new Float32Array([0, 0, 1, 0]));
    packMaterialParams({ ...common, transmission: 0.9, dispersion: 0.08 }, out);
    expect(out[71]).toBeCloseTo(0.08, 6);
    packMaterialParams({ ...common, transmission: 0.9, dispersion: -0.5 }, out);
    expect(out[71]).toBe(0);
  });
  it('prepares the dielectric endpoints without overwriting layered surface data', () => {
    const out = new Float32Array(80);
    const common = { key: 'dielectric', baseColor: [0.6, 0.7, 0.8, 1] } as const;
    packMaterialParams(common, out);
    expect(out[68]).toBeCloseTo(0.04, 7);
    expect(out[71]).toBe(1);
    packMaterialParams(
      { ...common, ior: 2, specularIntensity: 0.7, specularColor: [0, 2, 20] },
      out,
    );
    expect(out[68]).toBe(0);
    expect(out[69]).toBeCloseTo((0.7 * 2) / 9, 6);
    expect(out[70]).toBeCloseTo(0.7, 6);
    expect(out[71]).toBeCloseTo(0.7, 6);
    packMaterialParams({ ...common, specularIntensity: 3 }, out);
    expect(out[68]).toBeCloseTo(0.08, 7);
    expect(out[71]).toBe(1);
    packMaterialParams(
      {
        ...common,
        shadingModel: 'subsurface',
        subsurfaceColor: [1, 0.25, 0],
        subsurfaceOpacity: 0.5,
      },
      out,
    );
    expect(Array.from(out.slice(76))).toEqual([1, 0.25, 0, 0.5]);
  });
  it('shares the ambient integral after direct traversal, including diffuse-only pixels', () => {
    const fs = body(buildKernel4BglPbrWgsl({ ...opaque, defaultOpaque: true, flatShading: false }));
    expect(fs.match(/directDfgTerms\(roughness, ndotv\)/g)).toHaveLength(1);
    expect(fs).toContain('dfgFromTerms(shared_dfg)');
    expect(fs.indexOf('let shared_dfg =')).toBeLessThan(fs.indexOf('if (u_view.light_meta.x'));
    expect(fs).toContain('pbr_comp_from_energy(f0, shared_dfg.energy)');
    expect(fs.indexOf('let surface_dfg =')).toBeGreaterThan(fs.lastIndexOf('direct = direct +'));
    expect(buildKernel4BglPbrWgsl(opaque)).toContain('directDfgTerms(roughness, ndotv).energy');
    expect(fs).toContain('u_mat.dielectric_f0_f90.rgb');
    expect(fs).not.toMatch(
      /ior_r|specular_intensity|hemi_len|length\(light.direction_intensity.xyz\)/,
    );
    expect(fs).toContain('unitNormalSpread(geom_n)');
    expect(fs).toContain('eval_ibl_multiscatter_dfg(');
    expect(fs).toContain('eval_dielectric_diffuse_kd_dfg(');
    expect(fs).toContain('sky_diffuse_input(');
    expect(body(buildKernel4BglPbrWgsl({ ...opaque, standardPbrOnly: false }))).toContain('ior_r');
  });
  it('specializes inline SSR independently of AO, reflection probes and translucency', () => {
    const guard = `${FORWARD_PASS_ALLOWS_SSR_WGSL} && u_view.ssr_params.x`;
    for (const noDiscard of [true, false]) {
      const source = buildKernel4BglPbrWgsl({ ...opaque, noDiscard });
      expect(source).toContain(guard);
      expect(source.match(/if \(skip_scene_captures\(\)\)/g)).toHaveLength(2);
      expect(source).toMatch(/fn skip_scene_captures\(\) -> bool \{ return .*fx_pass_variant/);
      expect(source).toContain('u_view.ssr_proj_meta.w > 0.5');
      expect(source).toContain('eval_scene_reflection_probes(in.world_pos');
      expect(source).toContain('let planar_refl = samplePlanarReflection(');
      if (!noDiscard) expect(source).toContain('|| (_dynamic_gi_tr_ssr &&');
      const dynamic = buildKernel4BglPbrWgsl({ ...opaque, noDiscard, passShadowFilter: false });
      expect(dynamic).not.toContain('fx_pass_variant');
      expect(dynamic).toContain('u_view.ssr_params.x > 0.5');
    }
  });

  it('bounds material uniforms once in the producer and leaves authored values alone', () => {
    const input = {
      key: 'bounded',
      baseColor: [1, 1, 1, 1],
      ior: 0.4,
      specularIntensity: -2,
      specularColor: [-1, 0, 2],
      envMapIntensity: -1,
      occlusionStrength: 1.3,
      clearcoat: 0.25,
      anisotropyStrength: -0.3,
      thickness: 4,
      attenuationDistance: 7,
      sheenColor: [0.5, 0.4, 0.3],
    } as const;
    const out = new Float32Array(80);
    const shared = new Float32Array(80);
    writeKernelMaterialUniform(shared, input, false, false);
    packMaterialParams(input, out);
    for (const data of [out, shared]) {
      expect([data[11], data[14], data[15], data[24], data[27], data[34]]).toEqual([
        1, 0, 1, 0.25, 1, 0,
      ]);
      expect(data.slice(36, 39)).toEqual(new Float32Array([0, 0, 2]));
      expect(data[32]).toBeCloseTo(-0.3);
      expect(data.slice(68, 70)).toEqual(new Float32Array([4, 7]));
    }
    expect(input.specularColor[0]).toBe(-1);
    expect(input.ior).toBe(0.4);
    packMaterialParams(
      { ...input, ior: 1.65, specularIntensity: 3, occlusionStrength: -1, envMapIntensity: 2 },
      out,
    );
    expect(out[27]).toBeCloseTo(1.65);
    expect([out[11], out[14], out[34]]).toEqual([0, 2, 3]);
  });
  it('specializes only proven intermediate opaque draws without changing their bindings', () => {
    const frame = {} as KernelStandardPipelineFrame;
    const direct = resolveUniformPbrFeatureFlags(frame, false);
    const intermediate = { ...frame, uniformSceneColorOnly: true };
    const scene = resolveUniformPbrFeatureFlags(intermediate, false);
    expect(scene).not.toBe(direct);
    expect(resolveUniformPbrFeatureFlags(intermediate, true)).toBe(direct);
    for (const mode of ['standard', 'skinned', 'instanced'] as const) {
      expect(getCachedUniformPbrBgl(mode, true, scene)).toBe(
        getCachedUniformPbrBgl(mode, true, direct),
      );
      for (const defaultOpaque of [false, true]) {
        const source = (featureFlags: number) =>
          buildKernelUniformPbrWgsl({
            ...opaque,
            defaultOpaque,
            skinned: mode === 'skinned',
            instanced: mode === 'instanced',
            featureFlags,
            flatShading: false,
          });
        const linear = source(scene);
        expect(linear).not.toMatch(
          /kernel_encode_direct_output|fn mapTone|u_scene\.direct_output_params|fb_skip_tm/,
        );
        expect(linear).toContain('kernel_sanitize_hdr(hdr)');
        expect(linear).toContain('fb_apply_fog(');
        if (!defaultOpaque) {
          expect(linear).toContain('kernel_sanitize_signed_hdr(hdr)');
          expect(linear).toContain('is_premul');
        }
        expect(source(direct)).toContain('kernel_encode_direct_output_rgba(');
      }
    }
  });

  it('normalizes only directional rows in the private uniform table', () => {
    const out = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    const light = { color: [1, 1, 1], intensity: 2 } as const;
    const dir = [0, 3, 4] as const;
    packFallbackSceneUniform(
      out,
      {
        width: 1280,
        height: 720,
        camera: { position: [0, 0, 0], viewProj: new Float32Array(16) },
        lights: [
          { ...light, id: 0, kind: 'spot', direction: dir },
          { ...light, id: 1, kind: 'directional', direction: dir },
          { ...light, id: 2, kind: 'directional', direction: [0, 0, 0] },
          { ...light, id: 3, kind: 'directional', direction: [0.000001, 0, 0] },
        ],
      },
      undefined,
    );
    const row = (n: number) => out.slice(140 + n * 16, 144 + n * 16);
    expect(row(0)).toEqual(new Float32Array([0, 0.6, 0.8, 2]));
    expect(row(1)).toEqual(new Float32Array([0, -1, 0, 2]));
    expect(row(2)).toEqual(row(1));
    expect(row(3)).toEqual(new Float32Array([0, 3, 4, 2]));
    expect(dir).toEqual([0, 3, 4]);
  });

  it('specializes only a proven perspective view with prefiltered reflections', () => {
    const out = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    const viewProj = new Float32Array(16);
    const frame = {} as KernelStandardPipelineFrame;
    const pack = (prefiltered: boolean, hasCube = true) => {
      packFallbackSceneUniform(
        out,
        {
          width: 1280,
          height: 720,
          camera: { position: [0, 0, 0], viewProj },
          lights: [],
          envCubeTextureId: hasCube ? (1 as TextureId) : undefined,
          envCubePrefiltered: prefiltered,
        },
        undefined,
      );
      return fallbackUsesPrefilteredPerspective(out);
    };
    viewProj[15] = 1;
    expect(pack(true)).toBe(false);
    viewProj[11] = -1;
    viewProj[15] = 0;
    expect(pack(false)).toBe(false);
    expect(pack(true, false)).toBe(false);
    expect(pack(true)).toBe(true);
    const fast = { ...frame, uniformPrefilteredPerspective: true };
    const common = resolveUniformPbrFeatureFlags(frame, false);
    const special = resolveUniformPbrFeatureFlags(fast, false);
    expect(common).not.toBe(special);
    expect(resolveUniformPbrFeatureFlags(fast, true)).toBe(
      resolveUniformPbrFeatureFlags(frame, true),
    );
    expect(getCachedUniformPbrBgl('standard', true, common)).toBe(
      getCachedUniformPbrBgl('standard', true, special),
    );
    viewProj[11] = 0.0001;
    expect(pack(true)).toBe(false);
    viewProj[11] = 0;
    viewProj[7] = 1;
    expect(pack(true)).toBe(true);
  });

  it('uses the opaque fog owner for the program only and keeps transparent fog local', () => {
    const scene = { uniformSceneColorOnly: true } as KernelStandardPipelineFrame;
    const flags = (externalOpaqueFog?: boolean, transparent = false) =>
      resolveUniformPbrFeatureFlags({ ...scene, externalOpaqueFog }, transparent);
    const inline = flags(false);
    const external = flags(true);
    expect(external).not.toBe(inline);
    expect(flags()).toBe(inline);
    expect(flags(true, true)).toBe(flags(false, true));
    for (const mode of ['standard', 'skinned', 'instanced'] as const) {
      const layout = (features: number) => getCachedUniformPbrBgl(mode, true, features);
      expect(layout(external)).toBe(layout(inline));
      const source = (featureFlags: number, defaultOpaque = true) =>
        buildKernelUniformPbrWgsl({
          ...opaque,
          skinned: mode === 'skinned',
          instanced: mode === 'instanced',
          flatShading: false,
          defaultOpaque,
          featureFlags,
        });
      expect(source(inline)).toContain('fb_apply_fog(lit_raw,');
      expect(source(external)).not.toMatch(/fb_apply_fog|external_opaque_fog/);
      expect(source(external)).toContain('kernel_sanitize_hdr(');
      expect(source(external, false)).toContain('fb_apply_fog(lit_air,');
      expect(source(flags(true, true), false)).toBe(source(flags(false, true), false));
    }
  });

  it('omits only missing screen masks and restores the shared layout when either is produced', () => {
    const frame = {
      getUniformPbrShader: () => 1,
      getFallbackBiasedShader: () => 1,
    } as unknown as KernelStandardPipelineFrame;
    const mask = { id: 0 } as KernelGraphTextureHandle;
    const flags = (contact?: KernelGraphTextureHandle, ao?: KernelGraphTextureHandle) =>
      resolveUniformPbrFeatureFlags(frame, false, undefined, undefined, contact, ao);
    const off = flags();
    const on = flags(mask, mask);
    expect(flags(mask)).toBe(on);
    expect(flags(undefined, mask)).toBe(on);
    expect(resolveUniformPbrFeatureFlags({ ...frame, forwardScreenRoute: 'route-b' }, false)).toBe(
      on,
    );
    expect(resolveUniformPbrFeatureFlags({} as KernelStandardPipelineFrame, false)).toBe(on);
    expect(resolveUniformPbrFeatureFlags(frame, true)).toBe(on);
    for (const mode of ['standard', 'skinned', 'instanced'] as const) {
      const layout = (features: number) => getCachedUniformPbrBgl(mode, true, features);
      const slots = (features: number) =>
        layout(features)
          .flat()
          .map((entry) => entry.binding);
      expect(slots(on)).toEqual(expect.arrayContaining([10, 15]));
      expect(slots(off)).toEqual(slots(on).filter((slot) => slot !== 10 && slot !== 15));
      expect(layout(flags(mask))).toBe(layout(on));
      const source = (featureFlags: number) =>
        buildKernelUniformPbrWgsl({
          featureFlags,
          skinned: mode === 'skinned',
          instanced: mode === 'instanced',
        });
      const disabled = source(off);
      const enabled = source(on);
      expect(disabled).not.toMatch(/t_contact_mask|t_ssao_mask|fb_contact_vis/);
      expect(disabled).toMatch(/\(\s*t_occlusion\s*,/);
      expect(enabled).toContain('textureLoad(t_ssao_mask');
      expect(enabled).toContain('textureLoad(t_contact_mask');
    }
  });

  it('only includes optical integration for a per-pixel sun and shares the uniform layout', () => {
    for (const transparent of [false, true]) {
      const flags = (uniformPerPixelSun: boolean) =>
        resolveUniformPbrFeatureFlags(
          { uniformPerPixelSun } as KernelStandardPipelineFrame,
          transparent,
        );
      const ground = flags(false);
      const pixel = flags(true);
      expect(getCachedUniformPbrBgl('standard', true, pixel)).toBe(
        getCachedUniformPbrBgl('standard', true, ground),
      );
      const generators = transparent
        ? [buildKernelUniformPbrWgsl, buildKernelUniformPbrOitWgsl]
        : [buildKernelUniformPbrWgsl];
      for (const generate of generators) {
        expect(generate({ featureFlags: ground })).not.toContain('fb_eval_solar_transmittance');
        expect(generate({ featureFlags: pixel })).toContain(
          'fb_eval_solar_transmittance(in.world_pos',
        );
      }
    }
  });

  it('bounds aerial inputs in their stored units and resets disabled aerial data', () => {
    const f = new Float32Array(28);
    const aerial = {
      sunDirection: [0, 1, 0],
      sunColor: [1, 1, 1],
      sunIntensity: -1,
      mieAnisotropy: 2,
      planetRadius: 1,
      atmosphereHeight: 1,
      rayleighScattering: [0, 0, 0],
      rayleighScaleHeight: 0,
      mieScattering: 0,
      mieAbsorption: 0,
      mieScaleHeight: -4,
      absorption: [0, 0, 0],
      absorptionPeakHeight: 0,
      absorptionHalfWidth: 0,
      multipleScattering: -1,
      exposureScale: 1,
      aerialPerspectiveDistanceScale: 1,
    } as const;
    const sun = { id: 7, kind: 'directional', color: [1, 1, 1], intensity: 1 } as const;
    const other = { ...sun, id: 9, castShadow: true, perPixelAtmosphereTransmittance: true };
    const ground = { ...aerial, groundSolarTransmittance: [0, 0.5, 1] as const };
    expect(packAtmosphereAerialUniform(f, 0, ground, [sun, other])).toBe(1);
    expect(Array.from(f.slice(25, 28))).toEqual([-1, 0, 0]);
    expect(packAtmosphereAerialUniform(f, 0, { ...ground, sunLightIndex: 0 }, [sun, other])).toBe(
      0,
    );
    expect(Array.from(f.slice(25, 28))).toEqual([0, 0.5, 1]);
    expect(Array.from(f.slice(4, 7))).toEqual([1, 1, 1]);
    expect(packAtmosphereAerialUniform(f, 0, ground, [sun, other])).toBe(1);
    expect(Array.from(f.slice(25, 28))).toEqual([-1, 0, 0]);
    expect(new Float32Array([3, 7, 8, 9, 10, 11, 15, 18, 24].map((i) => f[i] ?? -1))).toEqual(
      new Float32Array([0, 0.95, 1, 0.1, 1, 0, 0.001, 0.001, 0.001]),
    );
    expect(code).not.toMatch(
      /(?:max|clamp)\(u_view\.(?:atmo_aerial|sky_color_intensity|cascade_splits)/,
    );
    packAtmosphereAerialUniform(f, 0, undefined);
    expect(f).toEqual(new Float32Array(28));
  });

  it('resolves fog and bias before the scene and uniform paths read them', () => {
    const fog = {
      mode: 'linear',
      color: [1, 1, 1],
      density: -1,
      heightFalloff: -1,
      maxOpacity: 3,
      near: 18,
      far: 10,
    } as const;
    const view = new KernelViewUniform();
    view.fog(fog);
    const fallback = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    packFallbackSceneUniform(
      fallback,
      {
        fog,
        width: 1280,
        height: 720,
        camera: { position: [0, 0, 0], viewProj: new Float32Array(16) },
        surfaceMipBias: 100,
        lights: [],
      },
      undefined,
    );
    expect(view.f32.slice(124, 129)).toEqual(new Float32Array([0, 0, 18, 18.001, 1]));
    expect(fallback.slice(32, 37)).toEqual(view.f32.slice(124, 129));
    expect(fallback[FALLBACK_SCENE_PCSS_OFFSET + 3]).toBeCloseTo(15.99);
    view.fog({ ...fog, near: 65536 });
    expect(view.f32[127]).toBeGreaterThan(65536);
    view.fog({ ...fog, mode: 'exp', density: 0.25, heightFalloff: 0.5 }, [1, 2, 3]);
    expect(view.f32[124]).toBeCloseTo(0.25 * Math.E);
  });
  it('keeps sky lighting and emissive output outside the direct-light work', () => {
    const fragment = body(
      buildKernel4BglPbrWgsl({ ...opaque, defaultOpaque: true, flatShading: false }),
    );
    const guard = 'if (u_view.light_meta.x > 0u && in.obj_meta.y != 0u) {';
    const start = fragment.indexOf(guard);
    expect(start).toBeGreaterThan(fragment.indexOf('let f0_dielectric ='));
    expect(fragment.indexOf('var direct = vec3<f32>(0.0);')).toBeLessThan(start);
    let level = 1;
    let end = start + guard.length;
    while (level && end < fragment.length) {
      if (fragment[end] === '{') level++;
      if (fragment[end] === '}') level--;
      end++;
    }
    const direct = fragment.slice(start, end);
    expect(direct).toContain('let ms_comp =');
    expect(direct).toContain('let _dir_count =');
    expect(direct).toContain('var local_range =');
    expect(fragment.slice(end)).toContain('eval_ibl_multiscatter_dfg(');
    expect(fragment.slice(end)).toContain('ambient + direct + emissive');
    expect(body(code)).not.toContain(guard);
  });

  it('drops unused feature tests only for proven default opaque inputs', () => {
    for (const build of [buildKernel4BglPbrWgsl, buildKernelUniformPbrWgsl]) {
      for (const textureMask of [0, 1, 6, 257]) {
        const opts = { ...opaque, skinned: false, flatShading: false, textureMask };
        const specialized = body(build({ ...opts, defaultOpaque: true }));
        expect(specialized).not.toMatch(
          /mat_flags|is_unlit|is_premul|skip_direct_tm|fb_skip_tm|alphaHashThreshold|is_additive|skip_fog|is_no_blending/,
        );
        expect(specialized).not.toMatch(
          /max\(u_(mat|draw)\.(physical0.w|physical2.z|physical3.rgb|normal_extra.z)|saturate\(u_(mat|draw).emissive_occ.w\)/,
        );
        expect(specialized).toContain('kernel_encode_direct_output_rgba(');
        expect(specialized).toContain(
          build === buildKernel4BglPbrWgsl ? 'apply_view_fog(' : 'fb_apply_fog(',
        );
        expect(specialized).toContain('select(-raw_n, raw_n, eff_front)');
        expect(body(build(opts))).toContain('mat_flags & 32u');
      }
    }
  });
  it('preserves the actual dielectric lobe before the metallic mix', () => {
    for (const standardPbrOnly of [false, true]) {
      const fragment = body(buildKernel4BglPbrWgsl({ ...opaque, standardPbrOnly }));
      const input = standardPbrOnly ? 'f0_dielectric' : 'f0_irid_d';
      expect(fragment).toContain(`mix(${input}, base, metallic)`);
      expect(fragment).toContain(`saturate(${input})`);
      expect(fragment).toContain('kd_one_minus_m > 1e-3');
      expect(fragment).not.toContain('(f0 - base * metallic)');
    }
  });
  it('still honors custom materials overriding only the mixed F0', () => {
    const fragment = body(
      buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 0,
        fsSurfaceWgsl: '',
        fsSpecularOverrideWgsl: '  f0 = vec3<f32>(0.23);',
      }),
    );
    expect(fragment).toContain('f0 = vec3<f32>(0.23);');
    expect(fragment.indexOf('(f0 - base * metallic)')).toBeGreaterThan(
      fragment.indexOf('f0 = vec3<f32>(0.23);'),
    );
  });
  it('specializes both Forward layouts without dropping tangent or mirror handling', () => {
    for (const build of [buildKernel4BglPbrWgsl, buildKernelUniformPbrWgsl]) {
      for (const skinned of [false, true]) {
        const opts = { ...opaque, textureMask: 2, skinned };
        const smooth = body(build({ ...opts, flatShading: false }));
        const flat = body(build({ ...opts, flatShading: true }));
        for (const source of [smooth, flat]) {
          expect(source).not.toMatch(/use_flat|mat_flags & 128u/);
          expect(source).toContain('is_front != ((mat_flags & 4096u) != 0u)');
          expect(source).toContain('decode_tangent_normal(n_sample_raw');
        }
        expect(smooth).not.toContain('cross(dpos_dy, dpos_dx)');
        expect(smooth).toContain('inverseSqrt(max(in_n_len2, 1e-12))');
        expect(smooth).toContain('select(-raw_n, raw_n, eff_front)');
        expect(flat).toContain('flat_cross / max(flat_len, 1e-8)');
        expect(flat).toContain('let geom_n = flat_n;');
        expect(flat).not.toMatch(
          /geometricNormalSpread\(geom_n\)|shadingNormalSpread\(n\)|in_n_len2/,
        );
      }
    }
  });
  it('keeps the projection flag and degeneracy guard for a shared Forward program', () => {
    const fragment = body(code);
    expect(fragment).toContain(`u_view.view_flags.x & ${KERNEL_VIEW_FLAG_IS_ORTHO}u`);
    expect(fragment).not.toContain('vp_row3');
    expect(fragment.match(/dot\(in\.world_n, in\.world_n\)/g)).toHaveLength(1);
    expect(fragment).toContain('flat_cross / max(flat_len, 1e-8)');
    expect(fragment).toContain('unitNormalSpread(geom_n)');
    expect(fragment).toContain('is_front != ((mat_flags & 4096u) != 0u)');
  });
  it('classifies VP-only callers once, including a rotated perspective camera', () => {
    const ortho = new Float32Array([0, 0, 0.1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 2, 3, 4, 1]);
    const perspective = ortho.slice();
    perspective[3] = -1;
    const flag = (camera: KernelStandardCameraInput) =>
      (encodeStandardViewRenderFlags({ width: 8, height: 8, camera, lights: [] }, undefined) &
        KERNEL_VIEW_FLAG_IS_ORTHO) !==
      0;
    const position = [0, 0, 4] as const;
    expect(flag({ position, viewProj: ortho })).toBe(true);
    expect(flag({ position, viewProj: perspective })).toBe(false);
    expect(flag({ position, viewProj: ortho, projection: 'perspective' })).toBe(false);
    expect(flag({ position, viewProj: perspective, projection: 'orthographic' })).toBe(true);
  });
  it('omits translucent lighting only when the entry declares an opaque surface', () => {
    expect(code).not.toContain('kernel_sample_dynamic_gi_translucency_gi');
    expect(code).not.toContain('_dynamic_gi_tr_ssr');
    expect(code).toContain('ao = min(ao, textureLoad(t_ssao_mask');
    expect(code).toContain('let raw_ssr = kernel_trace_inline_ssr(');
    const stripped = stripUnsupportedForwardExtrasWgsl(code);
    expect(stripped).not.toContain('kernel_trace_inline_ssr(');
    expect(stripped).not.toContain('t_ssao_mask');
    const mixed = buildKernel4BglPbrWgsl({ ...opaque, noDiscard: false });
    expect(mixed).toContain('_dynamic_gi_tr_gi = kernel_sample_dynamic_gi_translucency_gi(');
    expect(mixed).toContain('let _dynamic_gi_tr_ssr = (is_transparent || _curr_frame_ssr)');
    expect(mixed).toContain(
      'let _curr_frame_ssr = (u_view.subsurface_profile_meta.w & 32u) != 0u;',
    );
    expect(mixed).not.toContain('let _curr_frame_ssr = (u_view.subsurface_profile_meta.w & 16u)');
  });
  it('rejects out-of-bounds cascades before reading depth but keeps the next cascade fallback', () => {
    const start = code.indexOf('fn sample_cascade_pcf(');
    const end = code.indexOf('\n}', start);
    const receiver = code.slice(start, end);
    const reject = receiver.indexOf('if (!in_bounds)');
    expect(reject).toBeGreaterThan(0);
    expect(reject).toBeLessThan(receiver.indexOf('textureDimensions(t_shadow_csm'));
    expect(receiver).toContain('return vec2<f32>(1.0, 0.0);');
    expect(receiver.match(/u_view\.cascade_vp\[cascade_idx\]/g)).toHaveLength(1);
    expect(receiver).toContain('if (use_plane_grad)');
    expect(receiver).not.toContain('calc_receiver_plane_gradient(cascade_idx, n)');
    expect(receiver).toContain('if (filter_profile == 7u)');
    expect(receiver).toContain('shadow_dir_pcss(');
  });
});

it('specializes by final view inputs and restores the dynamic path on the same view', () => {
  const { f32: f, u32: u } = new KernelViewUniform();
  u[180] = 0x76546008;
  f[375] = 1;
  for (const i of [132, 172, 183, 367, 372, 374, 445, 448, 475, 478, 480, 494, 511]) {
    expect(isSimpleMobileView(f, u)).toBe(true);
    f[i] = i === 445 ? -1 : 1;
    expect(isSimpleMobileView(f, u), String(i)).toBe(false);
    f[i] = 0;
  }
  for (const bit of [16, 64, 1024, 8192, 32768]) {
    u[180] = 0x6008 ^ bit;
    expect(isSimpleMobileView(f, u)).toBe(false);
  }
  u[180] = 0x2008;
  expect(isSimpleMobileView(f, u)).toBe(true);
  expect(code.match(/textureGather\(t_shadow_csm,/g)).toHaveLength(4);
  expect(code).toContain('fx_pass_variant & 64u');
  expect(code).toContain(`!${FORWARD_PASS_SIMPLE_VIEW_WGSL} && (u_view.view_flags.x & 1024u)`);
  const generic = buildKernel4BglPbrWgsl({ ...opaque, passShadowFilter: false });
  expect(generic.match(/textureGather\(t_shadow_csm,/g)).toHaveLength(4);
  expect(generic).toContain('@group(2) @binding(28) var s_shadow_raw: sampler;');
  expect(generic).not.toContain('fx_pass_variant & 64u');
});

it('binds the forward output to the packed transparency bit without changing cutout companions', () => {
  const opaque = buildStandardMaterial4BglWgsl({ transparent: false, clearcoat: 1 });
  const mixed = buildStandardMaterial4BglWgsl({ clearcoat: 1 });
  const dynamic = 'let is_transparent = (mat_flags & 1u) != 0u;';
  expect(mixed.wgsl).toContain(dynamic);
  expect(mixed.programKey).not.toEqual(opaque.programKey);
  for (const flags of [
    { transparent: false },
    { transparent: false, alphaMode: 'mask' },
    { transparent: false, alphaHash: true },
    { transparent: true },
    { transparent: false, alphaMode: 'blend' },
    { transparent: false, additive: true, alphaMode: 'mask' },
  ] as const) {
    const material = { ...flags, clearcoat: 1 };
    const program = buildStandardMaterial4BglWgsl(material);
    const packed = new Float32Array(80);
    packMaterialParams({ key: 'coat', baseColor: [1, 1, 1, 1], ...material }, packed);
    const transparent = ((packed[7] ?? 0) & 1) !== 0;
    expect(program.wgsl).toContain(transparent ? dynamic : 'let is_transparent = false;');
    if ('additive' in flags) {
      const mask = buildStandardMaterial4BglWgsl({ ...material, additive: false });
      expect(program.programKey.alphaMode).toBe('mask');
      expect(program.programKey).not.toEqual(mask.programKey);
      expect(program.companionPasses).toEqual(mask.companionPasses);
    }
  }
});

it('derives opaque vertex inputs from the same material reads as the pixel program', () => {
  const stock = { ...opaque, defaultOpaque: true, flatShading: false };
  const ground = buildKernel4BglPbrWgsl(stock);
  expect(ground).not.toMatch(
    /@location\(3\) tangent:|out\.(world_t|world_b|local_pos|v_alpha|v_color) =/,
  );
  expect(ground).toContain('out.uv = uv;');
  expect(ground).toContain('out.obj_meta =');
  const blank = buildKernel4BglPbrWgsl({ ...stock, textureMask: 0 });
  expect(blank).not.toContain('out.uv = uv;');
  const skin = buildKernel4BglPbrWgsl({ ...stock, skinned: true, textureMask: 6 });
  expect(skin).toContain('out.world_b =');
  expect(skin).not.toContain('out.v_color =');
  expect(buildKernel4BglPbrWgsl(opaque)).toContain('out.v_color =');
});

it('selects curvature AA and mobile lighting independently without changing an authored LUT', () => {
  for (const build of [
    buildKernel4BglPbrWgsl,
    (options: Parameters<typeof buildStandardMaterial4BglWgsl>[0]) =>
      buildStandardMaterial4BglWgsl(options).wgsl,
  ]) {
    const smooth = build({ ...opaque, flatShading: false });
    const ground = build({ ...opaque, flatShading: false, specularAa: false });
    const mobile = build({ ...opaque, flatShading: false, mobileBrdf: true });
    expect(body(ground)).toContain('let normal_spread = 0.0;');
    expect(body(ground)).not.toContain('unitNormalSpread(geom_n)');
    expect(smooth).not.toContain('fn mobile_env_dfg');
    expect(body(mobile)).toContain('unitNormalSpread(geom_n)');
    expect(body(mobile)).toContain('mobile_env_dfg(roughness, ndotv)');
    expect(mobile).toMatch(/fn v_ggx_smith_correlated[^{]*\{\s*if \(true\)/);
    expect(mobile).toMatch(/fn pbr_comp_from_energy[^{]*\{\s*if \(true\)/);
    expect(mobile).toContain('if (true) { return vec3<f32>(1.0 - metallic); }');
    expect(smooth).toContain('/*__FX_MOBILE_BRDF__*/false');
    expect(mobile).not.toContain('/*__FX_MOBILE_BRDF__*/false');
  }
  expect(
    buildStandardMaterial4BglWgsl({ mobileBrdf: true, environmentBrdfApprox: false }).wgsl,
  ).not.toContain('fn mobile_env_dfg');
});

it('links half precision only for the fitted mobile term on an enabled device', () => {
  const program = buildStandardMaterial4BglWgsl({ mobileBrdf: true, clearcoat: 1 }).source;
  const linked = linkForwardPass(program, true, true).code;
  expect(linked.startsWith('enable f16;')).toBe(true);
  expect(linked).toContain('alias MobileDfgScalar = f16;');
  expect(linked).toContain('ndotv: f32, ndotl: f32');
  expect(linkForwardPass(program, true, false).code).toContain('alias MobileDfgScalar = f32;');
  expect(
    linkForwardPass(buildStandardMaterial4BglWgsl({ clearcoat: 1 }).source, true, true).code,
  ).not.toContain('enable f16;');
});

it('keeps a single submitted sky read, rejects late or malformed data and reuses matching coefficients', () => {
  const capture = new SubmittedSkyIrradiance();
  let result: Uint8Array | undefined;
  let reads = 0;
  const assets = {
    beginReadBuffer: (_id: BufferId, size: number) => {
      expect(size).toBe(112);
      return ++reads;
    },
    pollReadBuffer: () => result,
  };
  const sample = (signature?: string) => capture.resolve(assets, 1 as BufferId, signature);
  expect(sample()).toBeUndefined();
  expect(reads).toBe(0);
  expect(sample('a')).toBeUndefined();
  expect(sample('b')).toBeUndefined();
  expect(reads).toBe(1);
  result = new Uint8Array(new Float32Array(28).fill(0.25).buffer);
  expect(sample('b')).toBeUndefined();
  expect(reads).toBe(2);
  const b = sample('b');
  expect(b?.[0]).toBe(0.25);
  expect(sample('b')).toBe(b);
  expect(sample()).toBeUndefined();
  result = new Uint8Array(new Float32Array(28).fill(NaN).buffer);
  expect(sample('c')).toBeUndefined();
  expect(sample('c')).toBeUndefined();
  expect(reads).toBe(3);
});

it('retries a rejected SH copy and malformed results without changing the submitted sky', () => {
  const capture = new SubmittedSkyIrradiance();
  let attempts = 0;
  const values = new Float32Array(28).fill(0.625);
  const invalid = values.slice();
  invalid[27] = Number.POSITIVE_INFINITY;
  let result: Uint8Array | undefined;
  const polled: number[] = [];
  const assets = {
    beginReadBuffer: (_id: BufferId, size: number) => {
      expect(size).toBe(values.byteLength);
      attempts++;
      return attempts === 1 ? undefined : attempts;
    },
    pollReadBuffer: (ticket: number) => {
      polled.push(ticket);
      return result;
    },
  };
  const sample = () => capture.resolve(assets, 1 as BufferId, 'still');
  expect(sample()).toBeUndefined(); // rejected by the device
  expect(sample()).toBeUndefined(); // same signature, new ticket
  expect(sample()).toBeUndefined(); // pending; no duplicate request
  expect(attempts).toBe(2);
  for (const bytes of [new Uint8Array(108), new Uint8Array(invalid.buffer)]) {
    result = bytes;
    expect(sample()).toBeUndefined();
    expect(capture.getCached('still')).toBeUndefined();
    result = undefined;
    expect(sample()).toBeUndefined();
  }
  expect(attempts).toBe(4);
  result = new Uint8Array(values.buffer);
  const accepted = sample();
  expect(accepted).toEqual(values);
  expect(sample()).toBe(accepted);
  expect(polled).toEqual([2, 2, 3, 4]);
  expect(attempts).toBe(4);
});
