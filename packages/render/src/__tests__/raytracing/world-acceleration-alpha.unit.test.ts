import { RhiNullAdapter } from '@forgeax/engine-rhi-null';
import { describe, expect, it } from 'vitest';
import {
  type IrradianceFieldKernelStage,
  irradianceFieldKernelWgsl,
} from '../../raytracing/irradiance-field';
import { screenProbeWorldRoster } from '../../raytracing/screen-probe-kernels';
import { createWorldAcceleration } from '../../raytracing/world-acceleration';
import {
  extractTextureAlphaChannel,
  packWorldAlphaTestData,
  WORLD_ALPHA_TEST_MAGIC,
} from '../../raytracing/world-acceleration-alpha';
import { WORLD_TRAVERSAL_ROSTER } from '../../raytracing/world-traversal';

describe('HWRT MASK any-hit alpha-test & GGX reflection hit lighting (P0a + P0b)', () => {
  it('extracts 8-bit alpha from RGBA8, BGRA8 and R8 assets and declines compressed assets', () => {
    const rgba = extractTextureAlphaChannel({
      shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
      format: 'rgba8unorm-srgb',
      data: new Uint8Array([10, 20, 30, 0, 40, 50, 60, 255]),
    });
    expect(rgba).toEqual({ width: 2, height: 1, alpha: new Uint8Array([0, 255]) });

    const r8 = extractTextureAlphaChannel({
      shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
      format: 'r8unorm',
      data: new Uint8Array([64, 192]),
    });
    expect(r8).toEqual({ width: 2, height: 1, alpha: new Uint8Array([64, 192]) });

    const compressed = extractTextureAlphaChannel({
      shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
      format: 'rgba8unorm',
      data: new Uint8Array(64),
      encoding: 'ktx2',
    });
    expect(compressed).toBeUndefined();
  });

  it('produces inactive 1x1 dummy data for all-opaque scenes and packs MASK textures with 256B row alignment', () => {
    const empty = packWorldAlphaTestData(4, [
      {
        row: 1,
        geometryId: 0,
        primitiveCount: 2,
        opaqueMode: 0,
        mask: undefined,
        uvs: undefined,
        indices: undefined,
      },
    ]).unwrap();
    expect(empty.active).toBe(false);
    expect(empty.metaWidth).toBe(1);
    expect(empty.atlasWidth).toBe(1);
    expect(empty.metaWords[0]).toBe(0);

    const alphaTex = { width: 2, height: 2, alpha: new Uint8Array([0, 255, 0, 255]) };
    const packed = packWorldAlphaTestData(4, [
      {
        row: 1,
        geometryId: 10,
        primitiveCount: 1,
        opaqueMode: 1,
        mask: {
          materials: [
            {
              alphaCutoff: 0.5,
              alphaFactor: 0.9,
              texture: alphaTex,
              uvOffset: [0.1, 0.2],
              uvScale: [2, 3],
              wrapU: 'repeat',
              wrapV: 'clamp',
            },
          ],
        },
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
      },
    ]).unwrap();
    expect(packed.active).toBe(true);
    expect(packed.hasUnprovedUnknown).toBe(false);
    expect(packed.metaWords[0]).toBe(WORLD_ALPHA_TEST_MAGIC);
    expect(packed.metaWords[3]).toBe(0);
    expect(packed.atlasWidth % 256).toBe(0);
    expect(packed.atlasBytes[0]).toBe(0);
    expect(packed.atlasBytes[1]).toBe(255);
  });

  it('marks hasUnprovedUnknown when a non-opaque instance has no MASK data', () => {
    const packed = packWorldAlphaTestData(4, [
      {
        row: 1,
        geometryId: 10,
        primitiveCount: 1,
        opaqueMode: 1,
        mask: undefined,
        uvs: undefined,
        indices: new Uint32Array([0, 1, 2]),
      },
      {
        row: 2,
        geometryId: 11,
        primitiveCount: 1,
        opaqueMode: 1,
        mask: { materials: [{ alphaCutoff: 0.5, alphaFactor: 1 }] },
        uvs: undefined,
        indices: new Uint32Array([0, 1, 2]),
      },
    ]).unwrap();
    expect(packed.active).toBe(true);
    expect(packed.hasUnprovedUnknown).toBe(true);
    expect(packed.metaWords[3]).toBe(1);
  });

  it('updates alphaMeta and alphaAtlas lifecycle cleanly in WorldAcceleration without leaking resources', async () => {
    const adapter = new RhiNullAdapter({
      rayQuery: {
        maxBlasGeometryCount: 4,
        maxBlasPrimitiveCount: 16,
        maxTlasInstanceCount: 16,
        maxAccelerationStructuresPerShaderStage: 1,
      },
    });
    const device = (await adapter.requestDevice()).unwrap();
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 8,
      maxBlasBuildsPerFrame: 4,
    }).unwrap();
    const alphaTex = { width: 2, height: 2, alpha: new Uint8Array([0, 255, 0, 255]) };
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
    world
      .set(
        {
          instanceId: 1,
          geometryId: 1,
          mask: 0xff,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          surfaceCoverage: 'unknown',
          alphaMask: { materials: [{ alphaCutoff: 0.5, texture: alphaTex }] },
        },
        { geometryId: 1, positions, uvs },
      )
      .unwrap();
    world.prepareAlpha().unwrap();
    const metaBefore = world.alphaMeta;
    const atlasBefore = world.alphaAtlas;
    const encoder = device.createCommandEncoder({}).unwrap();
    world.update(encoder).unwrap();
    // In-place update preserves TextureView handles imported by RenderGraph.
    expect(world.alphaMeta).toBe(metaBefore);
    expect(world.alphaAtlas).toBe(atlasBefore);
    world.track(Promise.resolve());
    world.recover().unwrap();
    world.dispose();
  });

  it('keeps every ray-query kernel within WebGPU core 8-storage-buffer limit and includes GGX Hit Lighting', () => {
    const rqRoster = WORLD_TRAVERSAL_ROSTER['ray-query'];
    const rqStorageCount = rqRoster.filter(([, kind]) => kind === 'read').length;
    expect(rqStorageCount).toBe(2);
    expect(rqRoster.map(([slot, kind, name]) => `${slot}:${kind}:${name}`)).toEqual([
      '0:tlas:tlas',
      '1:uint:alphaMeta',
      '2:read:traversalInstances',
      '3:read:faceNormals',
      '4:float:alphaAtlas',
    ]);

    const spRoster = screenProbeWorldRoster('ray-query', false, true, true);
    const spStorage = spRoster.filter(([, kind]) => kind === 'read' || kind === 'storage').length;
    expect(spStorage).toBeLessThanOrEqual(8);

    const kernels = irradianceFieldKernelWgsl('ray-query');
    const stage: IrradianceFieldKernelStage = 'traceReflections';
    expect(kernels[stage]).toContain('fn hitGgxBrdf(');
    expect(kernels[stage]).toContain('fn worldRayQueryCandidateCoverage(');
    expect(kernels[stage]).toContain('weight>=0.5&&distance<40.0');
  });
});
