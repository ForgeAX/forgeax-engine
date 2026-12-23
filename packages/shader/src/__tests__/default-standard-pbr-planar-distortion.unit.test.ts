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

const deferredLighting = readFileSync(
  fileURLToPath(
    new URL(
      '../kernel/pipeline-assets/lighting/deferred/point-shadow-binding.wgsl',
      import.meta.url,
    ),
  ),
  'utf8',
);
const forwardWorldPos = readFileSync(
  fileURLToPath(
    new URL('../kernel/pipeline-assets/core/planar-refl-world-pos.wgsl', import.meta.url),
  ),
  'utf8',
);
const forwardEnvLookup = readFileSync(
  fileURLToPath(
    new URL(
      '../kernel/pipeline-assets/material/standard/env-lookup-planar-refl.wgsl',
      import.meta.url,
    ),
  ),
  'utf8',
);
const forwardOit = readFileSync(
  fileURLToPath(
    new URL('../kernel/pipeline-assets/material/oit/lumen-eval-fs-oit.wgsl', import.meta.url),
  ),
  'utf8',
);

describe('Shared planar reflection sampling', () => {
  it('projects the shading-normal reflection ray at the uniform radius (Unreal virtual sphere) with smooth quantization guard', () => {
    // Smoothstepped 10-bit GBuffer quantization guard preserves subtle water ripples while keeping flat mirrors jitter-free.
    expect(sample).toContain('let tiltBlend = smoothstep(2.0e-6, 1.0e-5, normalTiltSq);');
    expect(sample).toContain('let effDistortion = planar.capture.y * tiltBlend;');
    expect(sample).toContain('position + reflect(-toEye, normal) * effDistortion');
    expect(sample).toContain('let probe = planar.viewProjection *');
    expect(sample).not.toContain('normalTiltSq > 1.6e-5');
    expect(standard).toMatch(
      /samplePlanarReflection\(standardPlanarReflection, standardPlanarReflectionTexture,\s*viewLinearSampler, standardPositionWS, n, v, iblRoughness\)/,
    );
    expect(medium).toMatch(
      /samplePlanarReflection\(planarReflection, planarReflectionTexture,\s*surfaceBackdropSampler, input\.positionWS, orientedNormal, viewDirection, roughness\)/,
    );
  });

  it('attenuates by plane distance, normal angle, and smooth 3% screen-edge fade without border clamping', () => {
    expect(sample).toContain('abs(dot(planar.plane, vec4<f32>(position, 1.0)))');
    expect(sample).toContain('dot(normal, planar.plane.xyz) * planar.receiverFade.z');
    expect(sample).toContain('distanceFade * angleFade * roughnessFade');
    expect(sample).toContain(
      'let edgeDist = min(min(lookup.x, 1.0 - lookup.x), min(lookup.y, 1.0 - lookup.y));',
    );
    expect(sample).toContain('let edgeFade = smoothstep(0.0, 0.03, edgeDist);');
    expect(sample).toContain('if (edgeFade <= 0.0) { return vec4<f32>(0.0); }');
    expect(sample).not.toContain('saturate(lookup)');
  });

  it('filters a mipped capture along the GGX lobe with smooth 0.045 PBR roughness floor', () => {
    expect(sample).toContain('let alpha = max(roughness * roughness - 0.002025, 0.0);');
    expect(deferredLighting).not.toContain('roughness <= 0.045');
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
    expect(sample).toContain(
      'vec4<f32>(reflected.rgb, saturate(reflected.a)) * (weight * edgeFade)',
    );
    expect(standard).toContain('environment.specular * (1.0 - planar.a)');
    // Water fills the capture's uncovered part with its traced (SSR, else sky) reflection.
    expect(medium).toContain('planar.rgb + tracedReflection * (1.0 - planar.a)');
  });

  it('isolates indoor metallic multi-scattering irradiance inside ReflectionProbes across Deferred, Forward, and OIT', () => {
    expect(deferredLighting).toContain('eval_scene_reflection_probes(world_pos, n, 1.0)');
    expect(deferredLighting).toContain('_spec_irr * _multi * ao');
    expect(forwardWorldPos).toContain('eval_scene_reflection_probes(in.world_pos, n, 1.0)');
    expect(forwardEnvLookup).toContain('eval_scene_reflection_probes(in.world_pos, n, 1.0)');
    expect(forwardOit).toContain('eval_scene_reflection_probes(in.world_pos, n, 1.0)');
  });
});
