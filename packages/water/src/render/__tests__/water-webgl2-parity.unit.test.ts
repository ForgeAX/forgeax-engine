import {
  type BufferId,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { WATER_UNDERWATER_MSAA_WGSL, WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';
import {
  createWaterAdvancedKernelFeature,
  WATER_UNDERWATER_SHADER_AUTHORITY,
} from '../water-advanced-feature.js';
import {
  computeStaticWavePlanSignature,
  computeWaveUploadSignature,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_SLW_SHADER_AUTHORITY,
} from '../wave-material.js';

function createMockKernelAssets() {
  let nextId = 1;
  const shaders: {
    id: ShaderProgramId;
    label?: string;
    code: string;
    colorFormats?: readonly string[];
  }[] = [];
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc) => {
      const id = nextId++ as ShaderProgramId;
      shaders.push({
        id,
        label: desc.label,
        code: desc.code ?? '',
        colorFormats: desc.colorFormats,
      });
      return ok(id);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, shaders };
}

describe('SLW Authoritative WGSL, Structured WATER_MATERIAL_GROUP1_SLOTS & Wave Plan Signatures', () => {
  it('binds WATER_MATERIAL_GROUP1_SLOTS (1..20), compiles SLW forward & deferred GBuffer variants, and stays within fragment SSBO limits', () => {
    expect(WATER_SLW_SHADER_AUTHORITY).toBe('forgeax_material::water_waves');
    expect(WATER_MATERIAL_GROUP1_SLOTS).toMatchObject({
      bodyData: 1,
      waves: 2,
      waterInfoTexture: 3,
      waterInfoSampler: 4,
      waterInfoDescriptor: 5,
      drawData: 6,
      waterMeshInstances: 7,
      exclusionVolumes: 8,
      opaqueRawDepth: 10,
      foamTexture: 11,
      normalTexture: 12,
      fluidTexture: 13,
      oceanTexture: 14,
      simDescriptor: 18,
    });

    const oceanMat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({ asset: oceanMat });
    expect(programs.forwardWgsl).toContain(
      '@group(1) @binding(1) var<storage, read> waterBodyData: array<WaterBodyData>;',
    );
    expect(programs.forwardWgsl).toContain(
      '@group(1) @binding(2) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;',
    );
    expect(programs.deferredFullWgsl.length).toBeGreaterThan(0);
    expect(programs.deferredCompactWgsl.length).toBeGreaterThan(0);

    const fragSsbos = WATER_MATERIAL_FRAME_LAYOUT.filter(
      (e) =>
        e.kind === 'read-only-storage-buffer' &&
        (e.visibility === 'fragment' || e.visibility === 'vertex-fragment'),
    );
    expect(fragSsbos.length).toBeLessThanOrEqual(2);
  });

  it('separates static wave upload plan signature from per-frame dynamic time updates', () => {
    const baseBody = {
      bodyKey: 'ocean-1',
      bodyRenderIndex: 1,
      waterZoneIndex: 0,
      bodyType: 'ocean' as const,
      bodyFlags: 1,
      targetWaveMaskDepthM: 20.48,
      fixedZHeightM: 0,
      fixedWaterDepthM: 12,
      maxFlowVelocityMPerSec: 10.24,
      fixedVelocityMPerSec: [0, 0, 0] as const,
      zOffsetM: 0,
      timeSeconds: 1.0,
      prevTimeSeconds: 0.98,
      waveSet: {
        inputDigest: 'waves-v1',
        revision: 1,
        maxWaveHeightM: 0.5,
        timeSource: 'scene-clock' as const,
        waves: [
          {
            directionXZ: [1, 0] as const,
            wavelengthM: 12,
            amplitudeM: 0.25,
            steepness: 0.2,
            frequencyRadPerM: 0.5,
            phaseSpeedMPerSec: 2,
            amplitudeSteepnessQ: 0.2,
          },
        ],
      },
    };
    const movedTime = { ...baseBody, timeSeconds: 2.0, prevTimeSeconds: 1.98 };
    const bumpedWave = { ...baseBody, maxWaveHeightOffsetM: 0.2 };
    expect(computeStaticWavePlanSignature([baseBody])).toBe(
      computeStaticWavePlanSignature([movedTime]),
    );
    expect(computeWaveUploadSignature([baseBody])).not.toBe(
      computeWaveUploadSignature([bumpedWave]),
    );
  });
});

describe('Water Underwater Post-Process Feature (Authoritative WATER_UNDERWATER_WGSL & Lazy MSAA)', () => {
  it('consumes WATER_UNDERWATER_WGSL & WATER_UNDERWATER_MSAA_WGSL from embedded water shaders', () => {
    expect(WATER_UNDERWATER_SHADER_AUTHORITY).toBe('forgeax_material::water_underwater');
    expect(WATER_UNDERWATER_WGSL).toContain('texture_depth_2d');
    expect(WATER_UNDERWATER_MSAA_WGSL).toContain('texture_depth_multisampled_2d');
  });

  it('defers MSAA depth shader compilation and installs cleanly into KernelRenderGraphBuilder', () => {
    const { assets, shaders } = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      supportsMsaaDepth: true,
    }).unwrap();
    try {
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);
      const graph = new KernelRenderGraphBuilder<never>();
      const targets = {
        sceneColor: graph
          .createTexture('color', { format: 'rgba16float', width: 16, height: 16 })
          .unwrap(),
        sceneDepth: graph
          .createTexture('depth', { format: 'depth32float', width: 16, height: 16 })
          .unwrap(),
        currentColor: graph
          .createTexture('curr', { format: 'rgba16float', width: 16, height: 16 })
          .unwrap(),
      };
      expect(handle.feature.install(graph, targets as never).ok).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  it('never compiles texture_depth_multisampled_2d when supportsMsaaDepth is false (WebGL2)', () => {
    const { assets, shaders } = createMockKernelAssets();
    const handle = createWaterAdvancedKernelFeature(assets, {
      supportsMsaaDepth: false,
    }).unwrap();
    try {
      expect(shaders.some((s) => s.code.includes('texture_depth_multisampled_2d'))).toBe(false);
    } finally {
      handle.dispose();
    }
  });
});
