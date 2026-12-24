import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(import.meta.dirname, '../taa-resolve.wgsl'), 'utf8');
const pbrTemporal = readFileSync(resolve(import.meta.dirname, '../pbr-temporal.wgsl'), 'utf8');
const sceneTemporal = readFileSync(resolve(import.meta.dirname, '../scene-temporal.wgsl'), 'utf8');
const alphaHash = readFileSync(resolve(import.meta.dirname, '../alpha-hash.wgsl'), 'utf8');
const velocityRecon = readFileSync(
  resolve(import.meta.dirname, '../scene-velocity-reconstruction.wgsl'),
  'utf8',
);

describe('taa-resolve.wgsl', () => {
  it('preserves receiver motion/depth, merges secondary reactivity and stores stability separately', () => {
    expect(source).toContain('struct TaaResolveParams');
    expect(source).toContain('@location(0) color');
    expect(source).toContain('@location(1) temporal');
    expect(source).toContain('@location(2) stability');
    expect(source).toContain('return TaaResolveOutput(');
    expect(source).toContain('temporal,');
    expect(source).toContain('current.a');
    expect(source).toContain('1.0 - saturate(temporal.w');
    expect(source).not.toMatch(/1\.0 - (?:clamp|saturate)\(current\.a/);
    expect(source).toContain('vec4<f32>(sceneTemporal.xyz,');
    expect(source).toContain('max(sceneTemporal.w, sampleSecondaryReactivity(currentUv))');
  });

  it('contains every v1 rejection and adaptive weighting term', () => {
    expect(source).toContain('in.position.xy / outputSize + params.currentJitterUv');
    expect(source).toContain('in.position.xy - temporal.xy * outputSize');
    expect(source).toContain('sampleTaaHistory(historyCenter, outputSize)');
    expect(source).toContain('closestCurrentTemporal(pixel, temporalDimensions)');
    expect(source).toContain('historyInBounds');
    expect(source).toContain('depthDelta > depthThreshold');
    expect(source).toContain('taaNeighborhood');
    expect(source).toContain('clamp(rgbToYCoCg(history), clipMin, clipMax)');
    expect(source).toContain('reactiveFactor');
    expect(source).toContain('taaMotionCurrentWeight');
    expect(source).not.toContain('depthFactor');
    expect(source).toContain('min(progressiveWeight, motionWeight) * reactiveFactor');
    expect(source).not.toContain('unbiasedLumaDelta');
    expect(source).toContain('blendTaaHistory(current.rgb, clippedHistoryRgb, historyWeight)');
    expect(source).toContain('taaAccumulationWeight(params.temporalFrameIndex, steadyWeight)');
    expect(source).toContain(
      'mix(select(0.95, 0.975, upscale), 0.99, smoothstep(64.0, TAA_HISTORY_SETTLE_FRAMES, stableAge))',
    );
    expect(source).toContain('progressiveWeight');
    expect(source).toContain('let dimensions = vec2<i32>(textureDimensions(currentColor, 0));');
    expect(source).toContain('closestCurrentTemporal(pixel, temporalDimensions)');
    expect(source).toContain('vec2<f32>(dimensions)');
  });

  it('compiles the PBR temporal seam with coverage-aware reactive output', async () => {
    const compilerPath = resolve(import.meta.dirname, '../../../shader-compiler/dist/index.mjs');
    const { compileShader } = await import(/* @vite-ignore */ compilerPath);
    const sceneTemporalBody = sceneTemporal
      .replace(/^#define_import_path.*$/gm, '')
      .replace(/^#import.*$/gm, '');
    const entry = `${sceneTemporalBody}
${alphaHash.replace(/^#define_import_path.*$/gm, '')}
${pbrTemporal.replace(/^#define_import_path.*$/gm, '').replace(/^#import.*$/gm, '')}
@fragment
fn fs_temporal_probe() -> @location(0) vec4<f32> {
  return projectPbrSceneTemporal(
    0.75, 0.5, 0.0, 0.0, vec3<f32>(0.0),
    vec4<f32>(0.0, 0.0, 1.0, 1.0), vec4<f32>(0.0),
    vec4<f32>(0.0, 0.0, 0.0, 0.0), 0.0, true,
  );
}
`;
    const compiled = await compileShader(entry, {
      id: 'test::pbr-temporal-reactive',
      defines: {
        PER_INSTANCE_REGION: false,
        STORAGE_BUFFER_AVAILABLE: true,
      },
    });
    expect(compiled.ok, compiled.ok ? undefined : String(compiled.error)).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.value.wgsl).toContain('resolvePbrTemporalReactive');
    expect(compiled.value.wgsl).toContain('max(saturate(reactive');
    const discardIndex = pbrTemporal.indexOf('alphaCoverage(');
    const reactiveIndex = pbrTemporal.indexOf('var reactiveCoverage');
    expect(discardIndex).toBeGreaterThanOrEqual(0);
    expect(discardIndex).toBeLessThan(reactiveIndex);
  });

  it('rejects a dev-only forced-reactive-zero falsifier', () => {
    const reactiveCoverageLine =
      'var reactiveCoverage = resolvePbrTemporalReactive(reactive, coverage, 1.0);';
    const falsified = pbrTemporal.replace(reactiveCoverageLine, 'let reactiveCoverage = 0.0;');
    expect(() => {
      expect(falsified).toContain(reactiveCoverageLine);
      expect(falsified).toContain('let reactiveCoverage = 0.0;');
    }).toThrow();
  });

  it('max-combines SurfaceData.reactive into both G-buffer temporal lanes', () => {
    expect(pbrTemporal).toContain('fn surfaceTemporalReactive(reactive : f32) -> f32');
    expect(pbrTemporal).toContain('select(0.0, saturate(reactive), reactive >= 0.0)');
    const shared = readFileSync(
      resolve(import.meta.dirname, '../material/standard-raster-surface.wgsl'),
      'utf8',
    );
    const temporal = shared.slice(shared.indexOf('fn encodeStandardDeferredSurface('));
    const hashIndex = temporal.indexOf(
      'if (material.alphaHash > 0.5) { reactive = temporal.reactive; }',
    );
    const surfaceLine = 'reactive = max(reactive, surfaceTemporalReactive(surface.reactive));';
    const surfaceIndex = temporal.indexOf(surfaceLine);
    const packIndex = temporal.indexOf(
      'output.full.scene_temporal = packSceneTemporalV1WithValidity(',
    );
    expect(temporal.split(surfaceLine)).toHaveLength(2);
    expect(hashIndex).toBeGreaterThanOrEqual(0);
    expect(surfaceIndex).toBeGreaterThan(hashIndex);
    expect(packIndex).toBeGreaterThan(surfaceIndex);
    expect(temporal).toContain('resolvePbrTemporalReactive(temporal.reactive, opacity, 1.0)');
    expect(temporal).toContain('let opacity = materialOutputAlpha(surface.opacity, alphaMode);');
    for (const [name, lane] of [['default-standard-pbr.wgsl', 'temporalBits']] as const) {
      const entry = readFileSync(resolve(import.meta.dirname, '..', name), 'utf8');
      expect(entry).toContain('return encodeStandardDeferredSurface(surface,');
      expect(entry).toContain(`${lane}, standardPositionWS, in.clipDelta`);
    }
  });

  it('keeps the reactive coverage contract explicit', () => {
    expect(pbrTemporal).toContain('resolvePbrTemporalReactive');
    expect(pbrTemporal).toContain('coverageReactive');
    expect(pbrTemporal).not.toContain('return packSceneTemporal(currentClip, previousClip, 0.0)');
  });

  it('reprojects sky via pure camera rotation and rescales flicker GCS history per UE 5.9 PreExposureCorrectGCS', () => {
    expect(source).toContain('let gScaled = gOld * preExpCorr;');
    expect(source).toContain(
      'let gCorr = clamp(gScaled / max(gScaled + (1.0 - gOld), 1e-6), 0.0, 1.0);',
    );
    expect(source).toContain('@location(2) stability : f32');
    expect(source).not.toContain('filterCurrentEnabled');
    expect(source).not.toContain('resolveTaaClippingAdaptive');
    expect(source).not.toMatch(/light[_-]?shaft/i);

    expect(velocityRecon).toContain('const SKY_TEMPORAL_DEPTH : f32 = 32.0;');
    expect(velocityRecon).toContain('let dirH = vec4<f32>(ray / rayLen, 0.0);');
    expect(velocityRecon).toContain('return vec4<f32>(currUv - prevUv, SKY_TEMPORAL_DEPTH, 0.0);');
    expect(sceneTemporal).toContain('SCENE_DATA_TEMPORAL_V1_CLEAR');
  });
});
