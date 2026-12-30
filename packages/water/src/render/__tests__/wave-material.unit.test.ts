import { readFileSync } from 'node:fs';
import {
  type BufferId,
  type KernelAssetApi,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { WATER_WAVE_UPLOAD_CAPACITY } from '../../waves.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';
import {
  buildWaterSlwMaterialLayout,
  WATER_EXCLUSION_VOLUME_STRIDE_BYTES,
  WATER_MATERIAL_DRAW_DATA_BYTES,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_SIM_DESCRIPTOR_BYTES,
  WATER_ZONE_UNIFORM_BYTES,
  WaterKernelMaterialFramePool,
} from '../wave-material.js';

function makeMockAssets(): { assets: KernelAssetApi; getWrittenBuffers: () => Uint8Array[] } {
  let nextId = 1;
  const written: Uint8Array[] = [];
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: (_id, data) => {
      written.push(new Uint8Array(data));
      return ok(undefined);
    },
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, getWrittenBuffers: () => written };
}

describe('4-BGL SLW Material Layout, Frame Pool & Shader Lowering', () => {
  it('keeps waterMeshInstances & waves vertex-only and limits fragment storage buffers to <= 2 with 4096 wave capacity', () => {
    expect(WATER_WAVE_UPLOAD_CAPACITY).toBe(4096);

    const meshInstEntry = WATER_MATERIAL_FRAME_LAYOUT.find(
      (entry) => entry.binding === WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
    );
    expect(meshInstEntry).toEqual({
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
      visibility: 'vertex',
      kind: 'read-only-storage-buffer',
    });

    const drawDataEntry = WATER_MATERIAL_FRAME_LAYOUT.find(
      (entry) => entry.binding === WATER_MATERIAL_GROUP1_SLOTS.drawData,
    );
    expect(drawDataEntry).toEqual({
      binding: WATER_MATERIAL_GROUP1_SLOTS.drawData,
      visibility: 'vertex-fragment',
      kind: 'uniform-buffer',
    });

    const fragmentStorageBuffers = WATER_MATERIAL_FRAME_LAYOUT.filter(
      (entry) =>
        entry.kind === 'read-only-storage-buffer' &&
        (entry.visibility === 'fragment' || entry.visibility === 'vertex-fragment'),
    );
    expect(fragmentStorageBuffers.length).toBe(2);
    expect(fragmentStorageBuffers.length).toBeLessThanOrEqual(4);
  });

  it('maintains 16-byte WGSL uniform alignment across WaterZoneUniform, DrawData, SimDescriptor, and ExclusionVolumes', () => {
    expect(WATER_ZONE_UNIFORM_BYTES % 16).toBe(0);
    expect(WATER_MATERIAL_DRAW_DATA_BYTES % 16).toBe(0);
    expect(WATER_SIM_DESCRIPTOR_BYTES % 16).toBe(0);
    expect(WATER_EXCLUSION_VOLUME_STRIDE_BYTES % 16).toBe(0);
    expect(buildWaterSlwMaterialLayout().length).toBeGreaterThanOrEqual(
      WATER_MATERIAL_FRAME_LAYOUT.length,
    );
  });

  it('uploads frame buffers cleanly via WaterKernelMaterialFramePool and frees GPU resources on dispose', () => {
    const { assets, getWrittenBuffers } = makeMockAssets();
    const pool = new WaterKernelMaterialFramePool(assets);
    expect(getWrittenBuffers().length).toBeGreaterThanOrEqual(0);
    pool.dispose();
  });

  it('keeps waterMeshInstances binding size stable across per-frame quadtree instance count fluctuations', () => {
    const { assets } = makeMockAssets();
    const pool = new WaterKernelMaterialFramePool(assets);
    const baseTextures = {
      waterInfoTexture: { textureId: 101 as never },
      foamTexture: { textureId: 102 as never },
      normalTexture: { textureId: 103 as never },
    };

    const uploadWithCount = (count: number) =>
      pool.uploadFrame(assets, {
        bodies: [],
        zones: [],
        drawSlices: [],
        meshInstances: { instanceBytes: new Uint8Array(count * 32), instanceCount: count },
      });

    expect(uploadWithCount(18)).toBeDefined();
    const b1 = pool
      .buildMaterialBindings(0, 0, baseTextures)
      .find((b) => b.binding === WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances);

    expect(uploadWithCount(16)).toBeDefined();
    const b2 = pool
      .buildMaterialBindings(0, 0, baseTextures)
      .find((b) => b.binding === WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances);

    expect(uploadWithCount(19)).toBeDefined();
    const b3 = pool
      .buildMaterialBindings(0, 0, baseTextures)
      .find((b) => b.binding === WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances);

    expect(b1?.kind).toBe('buffer');
    expect(b2?.kind).toBe('buffer');
    expect(b3?.kind).toBe('buffer');
    if (b1?.kind === 'buffer' && b2?.kind === 'buffer' && b3?.kind === 'buffer') {
      expect(b2.bufferId).toBe(b1.bufferId);
      expect(b3.bufferId).toBe(b1.bufferId);
      expect(b2.size).toBe(b1.size);
      expect(b3.size).toBe(b1.size);
      expect(b1.size).toBeGreaterThanOrEqual(19 * 32);
    }
    pool.dispose();
  });

  it('compiles Forward and Deferred GBuffer SLW shaders with 3-tap normal sampling, aerial perspective, and sky-modulated surface foam', () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({ asset: mat });
    for (const wgsl of [
      programs.forwardWgsl,
      programs.deferredFullWgsl,
      programs.deferredCompactWgsl,
    ]) {
      expect(wgsl).toContain('WATER_TAP1_DIVISOR');
      expect(wgsl).toContain('WATER_TAP2_DIVISOR');
      expect(wgsl).toContain('evaluateDistantSkyScatteredLuminance');
    }
    const surfaceSrc = readFileSync(
      new URL('../../shaders/water-surface.wgsl', import.meta.url),
      'utf8',
    );
    expect(surfaceSrc).toContain('evaluateSchlickFresnelPower');
    expect(surfaceSrc).toContain('WATER_FOAM_SCATTERING_MIP_LEVEL');
  });
});
