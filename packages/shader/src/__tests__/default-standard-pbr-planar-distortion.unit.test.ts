import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const standard = readFileSync(
  fileURLToPath(new URL('../default-standard-pbr.wgsl', import.meta.url)),
  'utf8',
);
const medium = readFileSync(
  fileURLToPath(new URL('../single-layer-medium.wgsl', import.meta.url)),
  'utf8',
);
const sample = readFileSync(
  fileURLToPath(new URL('../planar-reflection.wgsl', import.meta.url)),
  'utf8',
);

describe('Shared planar reflection sampling', () => {
  it('projects the shading-normal reflection ray at the uniform radius (Unreal virtual sphere)', () => {
    // A flat normal's reflected ray runs along the mirror eye's line, so it lands on uv.
    expect(sample).toContain('position + reflect(-toEye, normal) * planar.capture.y');
    expect(sample).toContain('let probe = planar.viewProjection *');
    expect(standard).toMatch(
      /samplePlanarReflection\(standardPlanarReflection, standardPlanarReflectionTexture,\s*viewLinearSampler, standardPositionWS, n, v, iblRoughness\)/,
    );
    expect(medium).toMatch(
      /samplePlanarReflection\(planarReflection, planarReflectionTexture,\s*surfaceBackdropSampler, input\.positionWS, orientedNormal, viewDirection, roughness\)/,
    );
  });

  it('attenuates by plane distance and shading-normal angle before sampling the capture', () => {
    expect(sample).toContain('abs(dot(planar.plane, vec4<f32>(position, 1.0)))');
    expect(sample).toContain('dot(normal, planar.plane.xyz) * planar.receiverFade.z');
    expect(sample).toContain('distanceFade * angleFade * roughnessFade');
    expect(sample).not.toMatch(
      /if \(any\(uv < vec2<f32>\(0\.0\)\) \|\| any\(uv > vec2<f32>\(1\.0\)\)\) \{ return vec4<f32>\(0\.0\); \}/,
    );
    expect(sample).toContain('saturate(lookup)');
  });

  it('filters a mipped capture along the GGX lobe and keeps the single-level fade', () => {
    expect(sample).toContain('let mipped = planar.capture.z > 1.0;');
    expect(sample).toContain('let mippedFade = 1.0 - smoothstep(0.55, 0.92, roughness);');
    expect(sample).toContain(
      'select(1.0 - saturate((roughness - 0.2) * 10.0), mippedFade, mipped)',
    );
    // A single-level capture keeps the mirror tap; a mipped one filters the lobe
    // while capping mip selection above degenerate 4x2..1x1 mip tails.
    expect(sample).toContain('if (alpha <= 0.0 || planar.capture.z <= 1.0) {');
    expect(sample).toContain('clamp(dot(normal, toEye), 1e-3, 1.0)');
    expect(sample).toContain('let weight = pow(1.0 + x * x, -1.5);');
    expect(sample).toContain('let lod = min(log2(footprint), maxGlossyLod);');
    expect(sample).toMatch(/textureSampleLevel\(reflection, linearSampler, .*, lod\)/);
    expect(sample).toContain('vec4<f32>(reflected.rgb, saturate(reflected.a)) * weight');
    expect(standard).toContain('environment.specular * (1.0 - planar.a)');
    // Water fills the capture's uncovered part with its traced (SSR, else sky) reflection.
    expect(medium).toContain('planar.rgb + tracedReflection * (1.0 - planar.a)');
  });
});
