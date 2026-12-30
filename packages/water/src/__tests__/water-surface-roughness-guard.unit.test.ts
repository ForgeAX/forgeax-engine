import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WATER_BASE_PARAMETERS } from '../material-family.js';

const SHADER_DIR = resolve(import.meta.dirname, '../shaders');
const WATER_SURFACE_WGSL = readFileSync(resolve(SHADER_DIR, 'water-surface.wgsl'), 'utf8');
const WATER_DEFORMATION_WGSL = readFileSync(
  resolve(SHADER_DIR, 'water-deformation-default.wgsl'),
  'utf8',
);
const SLW_MEDIUM_TRANSPORT_WGSL = readFileSync(
  resolve(SHADER_DIR, 'slw/medium-transport.wgsl'),
  'utf8',
);
const SLW_CAUSTICS_WGSL = readFileSync(resolve(SHADER_DIR, 'slw/caustics.wgsl'), 'utf8');
const SLW_SHADING_MODEL_WGSL = readFileSync(resolve(SHADER_DIR, 'slw/shading-model.wgsl'), 'utf8');
const WATER_WAVES_WGSL = readFileSync(resolve(SHADER_DIR, 'water-waves.wgsl'), 'utf8');
const WATER_ADVANCED_SAMPLING_WGSL = readFileSync(
  resolve(SHADER_DIR, 'water-advanced-sampling.wgsl'),
  'utf8',
);
const WATER_INFO_SYNC_TS = readFileSync(
  resolve(import.meta.dirname, '../render/water-info-sync.ts'),
  'utf8',
);

describe('Single-Layer Water anti-oscillation roughness and distant-wave guards', () => {
  it('forbids screen-space derivative normal-variance roughness inflation in water-surface.wgsl', () => {
    expect(WATER_SURFACE_WGSL).not.toMatch(/dpdx\s*\(\s*surfaceNormalYUp\s*\)/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/dpdy\s*\(\s*surfaceNormalYUp\s*\)/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bscreenRippleVar\b/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bnyqSlopeVar\b/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bconservedWaterRoughness\b/);
  });

  it('keeps SLW surface roughness strictly on the Fresnel-blended base plus foam contract', () => {
    expect(WATER_SURFACE_WGSL).toMatch(
      /let\s+roughness\s*=\s*clamp\s*\(\s*mix\s*\(\s*material\.waterRoughness\s*,\s*material\.waterFresnelRoughness\s*,\s*waterFresnel\s*\)\s*\+\s*material\.foamRoughness\s*\*\s*foam\.opacityMask\s*,\s*0\.02\s*,\s*1\.0\s*,?\s*\)/,
    );
  });

  it('retains distant geometric normal and WPO camera-distance attenuation across outer QuadTree LODs', () => {
    expect(WATER_DEFORMATION_WGSL).toContain('waterDistantNormalOffsetM');
    expect(WATER_DEFORMATION_WGSL).toContain('waterDistantNormalLengthM');
    expect(WATER_DEFORMATION_WGSL).toContain('currentFarFade');
    expect(WATER_SURFACE_WGSL).toContain('fsFarFlatten');
  });

  it('enforces softened [-0.5, +0.5] detail normal unpacking without 50m dead-flat ceil ring and linear river flow normal replacement', () => {
    const start = WATER_SURFACE_WGSL.indexOf('fn evaluateWaterTextureSurfaceNormalYUp(');
    const end = WATER_SURFACE_WGSL.indexOf('fn evaluateWaterRiverFlowmapNormalYUp(', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const texSurfFn = WATER_SURFACE_WGSL.slice(start, end);
    expect(texSurfFn).toContain('- vec2<f32>(0.5)');
    expect(texSurfFn).not.toContain('* 2.0 - vec2<f32>(1.0)');
    expect(texSurfFn).not.toContain('ceil(farBlendAlpha)');
    expect(WATER_SURFACE_WGSL).toContain('let pan = timeSeconds * speed;');
    expect(texSurfFn.match(/material\.distantWaterSpeed/g)?.length).toBe(2);

    expect(WATER_SURFACE_WGSL).toContain(
      'surfaceNormalYUp = normalize(mix(surfaceNormalYUp, riverFlow.xyz, riverFlow.w));',
    );
    expect(WATER_SURFACE_WGSL).not.toContain(
      'blendAngleCorrectedNormalsYUp(surfaceNormalYUp, riverFlow.xyz)',
    );
  });

  it('removes low-angle wave back-slope rawNDotV pull-back crease while preserving upper-hemisphere guard and shoreline contact foam', () => {
    expect(WATER_SURFACE_WGSL).not.toContain('rawNDotV < 0.02');
    expect(WATER_SURFACE_WGSL).toContain('orientedNormalWS.y < 0.05');
    expect(WATER_SURFACE_WGSL).toContain(
      'let shoreFoamDriver = max(shoreTerm, obstacleProximity);',
    );
    expect(WATER_SURFACE_WGSL).toContain(
      'let contactDepthFade = clamp(rawThicknessM / max(material.foamDepthMinM, 1e-3), 0.0, 1.0);',
    );
    expect(WATER_SURFACE_WGSL).toContain(
      'let simContactFade = clamp(rawThicknessM / max(material.simFoamDepthMinM, 1e-3), 0.0, 1.0);',
    );
    expect(WATER_SURFACE_WGSL).not.toContain('let contactDepthFade = select(');
    expect(WATER_SURFACE_WGSL).not.toContain('let simContactFade = select(');
    expect(WATER_ADVANCED_SAMPLING_WGSL).toContain('0.1');
  });

  it('locks standard 0.1656 distortion scale without uncancelled 4x bias, vertical shallow-water refraction gate, un-refracted shore opacity, and 4.5m caustics envelope', () => {
    expect(WATER_BASE_PARAMETERS.causticsMaxIntensity).toBe(0.4);
    expect(SLW_MEDIUM_TRANSPORT_WGSL).toContain('vec2<f32>(0.1656, -0.1656)');
    expect(SLW_MEDIUM_TRANSPORT_WGSL).not.toContain('vec2<f32>(0.25, -0.25)');
    expect(SLW_MEDIUM_TRANSPORT_WGSL).not.toMatch(
      /\*\s*4\.0\s*\*\s*clamp\(\(bDepthM - sDepthM\) \/ 0\.30/,
    );
    expect(SLW_SHADING_MODEL_WGSL).toContain('vertColM');
    expect(SLW_SHADING_MODEL_WGSL).toContain('max(0.0, bdepth0 - sdepth)');
    expect(SLW_MEDIUM_TRANSPORT_WGSL).toContain(
      'return select(rawViewDepthM, fallbackViewDepthM, refrWorldY > waterCeilY);',
    );
    expect(SLW_CAUSTICS_WGSL).toContain('smoothstep(2.5, 4.5, effDepthM)');
    expect(SLW_CAUSTICS_WGSL).toContain('effDepthM >= 4.5');
    expect(SLW_CAUSTICS_WGSL).toContain('vec3<f32>(-0.35)');
  });

  it('prevents 1px cross-body junction seams via priority-ordered WaterInfo draws, shared flow velocity wave masking, and global morph grid', () => {
    expect(WATER_INFO_SYNC_TS).toContain('const orderedZoneBodies = [...zoneBodies].sort(');
    expect(WATER_INFO_SYNC_TS).toContain("const rankA = a.bodyType === 'river' ? 1 : 0;");
    expect(WATER_DEFORMATION_WGSL).toContain(
      'let usesSharedWaterInfoFlow = (input.waterInfoEncoding & 1u) != 0u;',
    );
    expect(WATER_DEFORMATION_WGSL).toContain('if (flowSpeedMps > 1.0e-4)');
    expect(WATER_WAVES_WGSL).toContain(
      'let hasGlobalMorphGrid = waterMaterialDrawData.quadTreeOriginAndValid.z > 0.5;',
    );
    expect(WATER_WAVES_WGSL).toContain(
      'let morphOriginXZ = select(tileMinXZ, waterMaterialDrawData.quadTreeOriginAndValid.xy, hasGlobalMorphGrid);',
    );
    expect(WATER_WAVES_WGSL).toContain('for (var collapseStep: u32 = 0u; collapseStep < 8u;');
  });
});
