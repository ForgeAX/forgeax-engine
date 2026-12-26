import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (name: string) => readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8');

describe('Standard ambient occlusion consumer contract', () => {
  it.each([
    'default-standard-pbr',
    'standard-surface',
  ])('%s consumes the shared projected AO', (name) => {
    const code = source(name).replace(/\/\/[^\n]*/g, '');
    expect(code).toMatch(
      /sampleStandardAmbientOcclusion\((?:in\.worldPos|standardPositionWS), view\.worldViewProj,/,
    );
    expect(code).toContain('forwardScreenSurface, viewLinearSampler');
    expect(code).not.toMatch(/ssaoFactor\s*\*\s*ao/);
  });
  it('treats zero strength as disabled and never reapplies the producer exponent', () => {
    const code = source('standard-cluster');
    expect(code).toContain('if (get_ssao_intensity() <= 0.0) { return 1.0; }');
    expect(code).toContain('return saturate(textureSampleLevel(aoTexture, aoSampler, uv, 0.0).r);');
    for (const name of ['standard-cluster', 'standard-deferred-lighting', 'single-layer-medium'])
      expect(source(name).replace(/\/\/[^\n]*/g, '')).not.toMatch(
        /pow\([^;]*(ssao|screenOcclusion|aoTexture)/,
      );
  });
});

it('applies screen AO with UE5 AOMultiBounce to diffuse IBL while preserving specular AO and direct radiance', () => {
  const code = source('standard-deferred-lighting');
  expect(code).toContain('lanes : vec4<f32>');
  expect(code).toContain('occlusion : vec4<f32>');
  expect(code).toContain('let ao = min(response.a, screenAo);');
  expect(code).toContain('let specularAo = standardSpecularOcclusion(nDotV, ao, roughness);');
  expect(code).toContain('let diffuseAo = standardAoMultiBounce(ao, albedo.rgb);');
  expect(code).toContain('let diffuse = environment.diffuse * diffuseAo;');
  expect(code).toContain(
    'let sceneDiffuse = select(diffuse, vec3<f32>(0.0), diffuseToSubsurface);',
  );
  expect(code).toContain('let specular = environment.specular * specularAo;');
  expect(code).toContain(
    'let bakedSpecular = select(specular, vec3f(0.0), standardDeferredComposeReflection);',
  );
  expect(code).toContain('sceneDiffuse + bakedSpecular + direct.radiance');
  expect(code).toContain('diffuse + direct.diffuse, diffuseToSubsurface');

  const fwd = source('default-standard-pbr');
  expect(fwd).toContain('let combinedAo = min(ao, screenAo);');
  expect(fwd).toContain('let diffuseAo = standardAoMultiBounce(combinedAo, diffuseAlbedo);');
  expect(fwd).toContain('let envDiffuse = environment.diffuse * diffuseAo;');

  const shared = source('ibl-shared');
  expect(shared).toContain('fn standardAoMultiBounce(ao: f32, albedo: vec3<f32>) -> vec3<f32>');
});

it('keeps Deferred kernel subsurface direct transmission parity with Forward (material AO only, sunlit atten floor)', () => {
  const deferredKernel = readFileSync(
    new URL(
      '../kernel/pipeline-assets/lighting/deferred/point-shadow-binding.wgsl',
      import.meta.url,
    ),
    'utf8',
  );
  expect(deferredKernel).toContain(
    'setSubsurfaceMaterial(colored_sss_color, colored_sss_opacity, mat_ao, colored_sss_preintegrated);',
  );
  expect(deferredKernel).toContain(
    'let use_trans = !colored_sss_preintegrated && kind == 0u && sss_trans_vis > atten;',
  );
  expect(deferredKernel).toContain(
    'subsurfaceTransmission(dot(n, l), dot(v, l), sss_optical) * unshadowed_radiance * sss_atten;',
  );
});

it('combines Forward Route A screen-surface AO with material AO using min rather than multiplication', () => {
  const perLight = readFileSync(
    new URL('../kernel/pipeline-assets/material/standard/per-light.wgsl', import.meta.url),
    'utf8',
  );
  expect(perLight).toContain('ao = min(ao, screen_vis.a);');
  expect(perLight).not.toContain('ao = ao * screen_vis.a;');
});
