import { describe, expect, it } from 'vitest';
import {
  emit_reflection,
  parse,
  parseReflectionWire,
  validate,
} from '../../../shader-compiler/src/naga/index';
import * as shaders from '../index.js';
import {
  ANALYTIC_FOG_1X_OCCLUSION_WGSL,
  ANALYTIC_FOG_1X_WGSL,
  ANALYTIC_FOG_MSAA_OCCLUSION_WGSL,
  ANALYTIC_FOG_MSAA_WGSL,
  PIPELINE_WGSL_ASSETS,
} from '../kernel/index.js';

async function bindings(source: string) {
  expect(source).not.toMatch(/#if|__FX_TPL_|@compute/);
  const module = (await validate((await parse(source)).unwrap())).unwrap();
  try {
    return parseReflectionWire((await emit_reflection(module, '{}')).unwrap()).boundGlobals;
  } finally {
    module.free();
  }
}

describe('Light shaft raster programs', () => {
  const stages = {
    LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL: shaders.LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL,
    LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL:
      shaders.LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL,
    LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL: shaders.LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL,
    LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL: shaders.LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL,
    LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL: shaders.LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL,
    LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL: shaders.LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL,
    LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL: shaders.LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL,
    LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL:
      shaders.LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL,
    LIGHT_SHAFTS_BLUR_BLOOM_WGSL: shaders.LIGHT_SHAFTS_BLUR_BLOOM_WGSL,
    LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL: shaders.LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL,
    LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL: shaders.LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL,
    LIGHT_SHAFTS_BLOOM_APPLY_WGSL: shaders.LIGHT_SHAFTS_BLOOM_APPLY_WGSL,
  };

  it('removes all 8 private TAA variants and 5 separate-scatter variants', () => {
    expect(Object.keys(stages)).toHaveLength(12);
    const exportedLightShaftKeys = Object.keys(shaders)
      .filter((key) => key.startsWith('LIGHT_SHAFTS_'))
      .sort();
    expect(exportedLightShaftKeys).toEqual(Object.keys(stages).sort());

    const removedExports = [
      'LIGHT_SHAFTS_TAA_OCCLUSION_WGSL',
      'LIGHT_SHAFTS_TAA_OCCLUSION_MSAA_WGSL',
      'LIGHT_SHAFTS_TAA_OCCLUSION_VELOCITY_WGSL',
      'LIGHT_SHAFTS_TAA_OCCLUSION_VELOCITY_MSAA_WGSL',
      'LIGHT_SHAFTS_TAA_BLOOM_WGSL',
      'LIGHT_SHAFTS_TAA_BLOOM_MSAA_WGSL',
      'LIGHT_SHAFTS_TAA_BLOOM_VELOCITY_WGSL',
      'LIGHT_SHAFTS_TAA_BLOOM_VELOCITY_MSAA_WGSL',
      'LIGHT_SHAFTS_OCCLUSION_APPLY_WGSL',
      'LIGHT_SHAFTS_BLOOM_WITH_OCCLUSION_WGSL',
      'LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WITH_OCCLUSION_WGSL',
      'ANALYTIC_FOG_SEPARATE_WGSL',
      'ATMOSPHERE_COMPOSE_SEPARATE_WGSL',
    ] as const;
    expect(removedExports).toHaveLength(13);
    const shaderBag = shaders as Record<string, unknown>;
    for (const removed of removedExports) {
      expect(shaderBag[removed]).toBeUndefined();
    }
    const assetBag = PIPELINE_WGSL_ASSETS as Record<string, unknown>;
    expect(assetBag['atmosphere/analytic-fog/view-and-math-separate']).toBeUndefined();
  });

  for (const [stage, source] of Object.entries(stages)) {
    const downsample = stage.includes('_DOWNSAMPLE_');
    const msaa = stage.includes('_MSAA_');
    const fixed12 = stage.includes('_FIXED_12_');
    const fusedFinish = stage.includes('BLUR_OCCLUSION_FINISH');
    const hasExposure = stage.includes('BLOOM_DOWNSAMPLE') || stage.includes('BLOOM_APPLY');
    it(`validates ${stage} and its host layout`, async () => {
      const globals = await bindings(source);
      expect(globals.find((g) => g.binding === 0)?.span).toBe(96);
      expect(source).not.toContain('fn taaRoundingNoise(');
      expect(source).not.toContain('LightShaftTaaParams');
      expect(source).not.toContain('scatterDelta');
      expect(source).not.toContain('restoreOcclusion');
      expect(source).not.toContain('currentScatter');
      expect(source).not.toContain('stableScatter');
      expect(source).not.toContain('shaftMask');
      if (hasExposure) {
        expect(source).toContain('fn effectiveExposure() -> f32');
        expect(source).toContain('return rawExposure * max(params.lightShaftParams.w, 1e-6);');
      } else {
        expect(source).not.toContain('fn effectiveExposure(');
      }
      if (stage.includes('_BLUR_')) {
        expect(source).toContain('for (var i = 0u; i < count; i++)');
        expect(source.includes('round(params.blurAndExposure.y)')).toBe(!fixed12);
      }
      if (fixed12) {
        expect(source).toContain('const count = 12u;');
      }
      if (fusedFinish || stage === 'LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL') {
        expect(source).toContain('let finalOcc = saturate(mix(o1, 1.0, distMask));');
      }
      if (stage.includes('BLOOM_DOWNSAMPLE')) {
        const earlyIdx = source.indexOf('if (distSq >= 0.25)');
        expect(earlyIdx).toBeGreaterThan(0);
        expect(earlyIdx).toBeLessThan(source.indexOf('let mask = pixelMask(pixel);'));
        expect(earlyIdx).toBeLessThan(source.indexOf('textureLoad(sceneColor, pixel, 0)'));
        expect(source).toContain('let color = max(scene, vec3<f32>(0.0)) * effectiveExposure();');
        expect(source).toContain(
          'let luminance = max(dot(color, vec3<f32>(0.3, 0.59, 0.11)), 6.10352e-5);',
        );
        expect(source).toContain(
          'let bloomColor = (2.0 * params.lightShaftParams.y) * (color / luminance) * adjusted;',
        );
      }
      if (stage === 'LIGHT_SHAFTS_BLOOM_APPLY_WGSL') {
        expect(source).toContain(
          'let contribution = min((shaftExposed * params.bloomTintAndThreshold.rgb) / effectiveExposure(), vec3<f32>(65504.0));',
        );
        expect(source).not.toContain('resolvedScene');
      }
      const names = downsample
        ? stage.includes('OCCLUSION_DOWNSAMPLE')
          ? ['params', 'sceneDepth']
          : ['params', 'sceneColor', 'sceneDepth', 'autoExposure']
        : ['params', 'sourceTex', 'linearSampler'];
      if (stage.includes('BLOOM_APPLY')) names.push('autoExposure');
      expect(globals.map((g) => [g.group, g.binding, g.name])).toEqual(
        names.map((name, index) => [0, index, name]),
      );
      expect(source.includes('texture_depth_multisampled_2d')).toBe(msaa);
      if (downsample) {
        if (stage.includes('BLOOM_DOWNSAMPLE')) {
          expect(source).not.toContain('filteredMask');
          expect(source.match(/pixelMask\(/g)).toHaveLength(2);
        } else {
          expect(source).toContain('size.x >= targetSize.x * 2 || size.y >= targetSize.y * 2');
          expect(source.match(/pixelMask\(/g)).toHaveLength(6);
        }
        expect(source.match(/depthMask\(textureLoad/g)).toHaveLength(msaa ? 4 : 1);
      }
    });
  }

  it.each([
    false,
    true,
  ])('isolates fullscreen sun scatter from vertex fog (MSAA=%s)', async (msaa) => {
    const plainFog = msaa ? ANALYTIC_FOG_MSAA_WGSL : ANALYTIC_FOG_1X_WGSL;
    for (const source of [
      plainFog,
      msaa ? ANALYTIC_FOG_MSAA_OCCLUSION_WGSL : ANALYTIC_FOG_1X_OCCLUSION_WGSL,
      msaa ? shaders.ATMOSPHERE_COMPOSE_MSAA_WGSL : shaders.ATMOSPHERE_COMPOSE_WGSL,
      msaa
        ? shaders.ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL
        : shaders.ATMOSPHERE_COMPOSE_OCCLUSION_WGSL,
    ]) {
      expect((await bindings(source)).find((g) => g.binding === 0)?.span).toBe(1408);
      expect(source.includes('texture_depth_multisampled_2d')).toBe(msaa);
      expect(source).not.toMatch(/max\(v\.fogSky\.y/);
      expect(source).toContain('pow(max(dot(ray, normalize(-v.lightDir)), 0.0), 8.0)');
      expect(source).not.toContain('AerialResult');
      expect(source).not.toContain('AnalyticResult');
      expect(source).not.toContain('@location(1)');
      if (source.includes('atmosphere_compose_vs')) {
        expect(source).toContain('let strength = atmosphere_fog_sun_scatter_strength();');
        expect(source).toMatch(
          /if abs\(projected\.w\) < [^{]+\{[^}]*return AtmosphereSurface\([^}]+\}\s*return AtmosphereSurface\(projected.xyz\/projected.w/,
        );
        expect(source).toMatch(
          /if \(v\.fogHeightOpacity\.y < 0\.0 \|\| v\.fogColorDensity\.w < 0\.0\) && atmosphere_fog_sun_scatter_strength\(\)>0\.0 \{[^}]+if view_atmosphere_affects_height_fog\(v\) \{[^}]+solar=atmosphere_solar_transmittance/,
        );
        expect(source.match(/depth>0\.0 && v\.fogSky\.y>0\.5/g)).toHaveLength(1);
        expect(source.match(/atmosphere_fog_sun_scatter\([^)]*,solar\)/g)).toHaveLength(1);
        expect(source).toContain('atmosphere_combine(surface.world,surface.depth,air)');
        expect(source).toContain(
          'height_fog_from_eye(v,surface.world,atmosphere_fog_source(),atmosphere_fog_lights())',
        );
      } else {
        expect(source).toContain('max(v.fogScatterExposure.x, 0.0)');
        expect(source).not.toContain('ssrQuality');
        expect(source).not.toContain('v.fogSky.y');
      }
    }
  });

  it('scales pre-exposed scattered RGB by occlusion before main TAA without separate MRT outputs', async () => {
    for (const msaa of [false, true]) {
      const atmosphere = msaa
        ? shaders.ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL
        : shaders.ATMOSPHERE_COMPOSE_OCCLUSION_WGSL;
      const fog = msaa ? ANALYTIC_FOG_MSAA_OCCLUSION_WGSL : ANALYTIC_FOG_1X_OCCLUSION_WGSL;
      const plainFog = msaa ? ANALYTIC_FOG_MSAA_WGSL : ANALYTIC_FOG_1X_WGSL;
      expect(atmosphere).toContain('let exposed = radiance * atmosphere_pre_exposure();');
      expect(atmosphere).toContain(
        'return clampLinearHdr(exposed * saturate(atmosphere_shaft_mask(uv)));',
      );
      expect(atmosphere).toContain('result.transmittance.r');
      expect(atmosphere).not.toContain('AerialResult');
      expect(atmosphere).not.toContain('@location(1)');

      expect(fog).toContain('fog.inscatter * preExposure * occ, 1.0 - fog.transmittance');
      expect(fog).not.toContain('AnalyticResult');
      expect(fog).not.toContain('@location(1)');
      expect(plainFog).not.toContain('light_shaft_occlusion');

      for (const [source, slot] of [
        [atmosphere, 9],
        [fog, 3],
      ] as const) {
        expect(
          (await bindings(source)).find((g) => g.name === 'light_shaft_occlusion')?.binding,
        ).toBe(slot);
      }
      const volumes = msaa
        ? [
            shaders.VOLUME_COMPOSITE_KERNEL_2_MSAA_OCCLUSION_WGSL,
            shaders.VOLUME_COMPOSITE_KERNEL_4_MSAA_OCCLUSION_WGSL,
            shaders.VOLUME_COMPOSITE_KERNEL_8_MSAA_OCCLUSION_WGSL,
          ]
        : [
            shaders.VOLUME_COMPOSITE_KERNEL_2_OCCLUSION_WGSL,
            shaders.VOLUME_COMPOSITE_KERNEL_4_OCCLUSION_WGSL,
            shaders.VOLUME_COMPOSITE_KERNEL_8_OCCLUSION_WGSL,
          ];
      for (const volume of volumes) {
        expect(volume).toContain('sample.rgb * pre_exposure * occ, 1.0 - transmittance');
        expect(volume).not.toContain('AerialResult');
        expect(volume).not.toContain('AnalyticResult');
        expect(volume).not.toContain('@location(1)');
        expect(
          (await bindings(volume)).find((g) => g.name === 'light_shaft_occlusion')?.binding,
        ).toBe(4);
      }
    }
  });

  it('keeps bloom downsample aligned to UE 5.9 pre-temporal scene depth without post-temporal depth hacks', async () => {
    expect(
      (await bindings(shaders.LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL)).find((g) => g.binding === 0)
        ?.span,
    ).toBe(96);
    for (const variant of [
      shaders.LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL,
      shaders.LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL,
      shaders.LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL,
      shaders.LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL,
      shaders.LIGHT_SHAFTS_BLUR_BLOOM_WGSL,
      shaders.LIGHT_SHAFTS_BLOOM_APPLY_WGSL,
    ]) {
      expect(variant).not.toContain('postTemporalFarDepthMask');
    }
  });
});
