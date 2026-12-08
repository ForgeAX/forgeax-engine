import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileShader } from '../../../../shader-compiler/src/index';
import { rayShaderTestImports } from './ray-shader-imports.fixture';

const shaderSource = readFileSync(
  new URL('../../../../shader/src/ray-irradiance-field.wgsl', import.meta.url),
  'utf8',
);

describe('HWRT reflection sampling and temporal accumulation contracts', () => {
  it('compiles generateFieldReflections with IGN+R2 sampling and GGXSamplingBias', async () => {
    const compiled = (
      await compileShader(shaderSource, {
        id: 'generateFieldReflections',
        computeEntry: 'generateFieldReflections',
        defines: { IRRADIANCE_FIELD_VISIBILITY: true },
        imports: await rayShaderTestImports(),
      })
    ).unwrap();
    expect(shaderSource).toContain('REFLECTION_GGX_SAMPLING_BIAS = 0.1');
    expect(compiled.wgsl).toContain('reflectionBlueSample');
    expect(compiled.wgsl).toContain('* 0.9f');
    expect(compiled.wgsl).not.toContain('hash32(');
  });

  it('compiles accumulateFieldReflections with separate surface/virtual history taps and YCoCg variance clamp', async () => {
    const compiled = (
      await compileShader(shaderSource, {
        id: 'accumulateFieldReflections',
        computeEntry: 'accumulateFieldReflections',
        defines: { IRRADIANCE_FIELD_VISIBILITY: true },
        imports: await rayShaderTestImports(),
      })
    ).unwrap();
    expect(compiled.wgsl).toContain('sampleReflectionHistoryAt');
    expect(compiled.wgsl).toContain('reflectionRgbToYCoCg');
    expect(compiled.wgsl).toContain('reflectionYCoCgToRgb');
    expect(compiled.wgsl).toContain('reflectionClampRayIntensity');
    expect(compiled.wgsl).toContain('sameReflectorPlane');
    // Never linearly interpolate unrelated surface vs virtual UV coordinates.
    expect(compiled.wgsl).not.toContain('mix(uv, reflectionHistoryUv');
  });

  it('compiles generateReflectionsChebyshev without software canonical visibility walks', async () => {
    const compiled = (
      await compileShader(shaderSource, {
        id: 'generateReflectionsChebyshev',
        computeEntry: 'generateReflectionsChebyshev',
        defines: { IRRADIANCE_FIELD_VISIBILITY: false },
        imports: await rayShaderTestImports(),
      })
    ).unwrap();
    expect(compiled.wgsl).toContain('fn generateReflectionsChebyshev(');
    expect(compiled.wgsl).toContain('reflectionBlueSample');
    expect(compiled.wgsl).toContain('reflectionZOrder2D');
    expect(compiled.wgsl).not.toContain('fieldCanonicalVisibility');
    expect(compiled.wgsl).not.toContain('sdfSurfaceBoundsRow');
    // HWRT reflection rays use UE 5.8 millimeter-scale hardware bias instead of
    // software Global SDF half-voxel clearance (fieldFrame.trace.y).
    expect(shaderSource).toContain('let hwBias = max(1e-3, length(toView) * 2e-4);');
    // Full-res Screen Probe Gather rough specular & miss-fallback reuse.
    expect(shaderSource).toContain(
      'pixelCount > 1u && arrayLength(&reflectionRoughIn) >= pixelCount',
    );
  });

  it('compiles all UE 5.8 tiled, half-res rough, miss-only fallback, and variance-gated spatial entries within 8 storage buffers', async () => {
    const imports = await rayShaderTestImports();
    const cases: readonly (readonly [string, boolean])[] = [
      ['initReflectionIndirectArgs', true],
      ['setupReflectionTraceArgs', true],
      ['gatherRoughReflections', true],
      ['gatherRoughReflectionsChebyshev', false],
      ['generateFieldReflections', true],
      ['generateReflectionsChebyshev', false],
      ['resolveReflectionFallbacks', true],
      ['resolveReflectionFallbacksChebyshev', false],
      ['copyRoughReflectionTiles', true],
      ['accumulateFieldReflections', true],
      ['filterFieldReflections', true],
    ];
    for (const [entry, visibility] of cases) {
      const compiled = (
        await compileShader(shaderSource, {
          id: `ue58-${entry}`,
          computeEntry: entry,
          defines: { IRRADIANCE_FIELD_VISIBILITY: visibility },
          imports,
        })
      ).unwrap();
      const entryInfo = compiled.manifestEntry.entryPoints?.find((e) => e.name === entry);
      expect(entryInfo, entry).toBeDefined();
      const storageCount =
        entryInfo?.bindings.filter((b) => b.kind === 'storage' || b.kind === 'read-only-storage')
          .length ?? 0;
      expect(storageCount, `${entry} storage buffers`).toBeLessThanOrEqual(8);
    }
  });
});
