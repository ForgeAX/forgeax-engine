import { createShaderModuleImmediate, RhiNullAdapter } from '@forgeax/engine-rhi-null';
import { describe, expect, it } from 'vitest';
import { createWorldAcceleration } from '../../raytracing/world-acceleration';
import {
  createWorldSkinDeformer,
  WORLD_SKIN_DEFORM_WGSL,
} from '../../raytracing/world-acceleration-skin';

describe('HWRT P1 skinned / deformable GPU BLAS refit', () => {
  it('validates GPU skin deformer WGSL and schedules zero-readback refitGeometryGpu within budget', async () => {
    expect(WORLD_SKIN_DEFORM_WGSL).toContain('fn skinDeformVertices(');
    expect(WORLD_SKIN_DEFORM_WGSL).toContain('fn computeDeformedFaceNormals(');

    const adapter = new RhiNullAdapter({
      rayQuery: {
        maxBlasGeometryCount: 4,
        maxBlasPrimitiveCount: 16,
        maxTlasInstanceCount: 16,
        maxAccelerationStructuresPerShaderStage: 1,
      },
    });
    const device = (await adapter.requestDevice()).unwrap();
    const module = createShaderModuleImmediate(device, { code: WORLD_SKIN_DEFORM_WGSL }).unwrap();
    const deformer = createWorldSkinDeformer(device, module).unwrap();
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 8,
      maxBlasBuildsPerFrame: 4,
      maxDynamicRefitsPerFrame: 2,
    }).unwrap();

    const restPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint32Array([0, 1, 2]);
    const jointIndices = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
    const jointWeights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    const binding = deformer
      .createBinding({ restPositions, jointIndices, jointWeights, maxJoints: 2 })
      .unwrap();

    world
      .set(
        {
          instanceId: 7,
          geometryId: 10,
          mask: 0xff,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          surfaceCoverage: 'opaque',
        },
        { geometryId: 10, positions: restPositions, indices, dynamic: true },
      )
      .unwrap();

    // Frame 0: cold build of dynamic BLAS.
    const enc0 = device.createCommandEncoder({}).unwrap();
    const b0 = world.update(enc0).unwrap();
    expect(b0.blasBuilt).toBe(1);
    expect(b0.tlasBuilt).toBe(1);
    world.track(Promise.resolve());

    // Frame 1: GPU skin deform + in-place BLAS refit with zero vertex CPU upload.
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const movedJoint = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 3, 1];
    const palette = new Float32Array([...identity, ...movedJoint]);
    let invoked = 0;
    world
      .refitGeometryGpu(10, (encoder, target) => {
        invoked++;
        return binding.record(encoder, target, palette, 2);
      })
      .unwrap();

    const enc1 = device.createCommandEncoder({}).unwrap();
    const b1 = world.update(enc1).unwrap();
    expect(invoked).toBe(1);
    expect(b1.blasBuilt).toBe(1);
    expect(b1.tlasBuilt).toBe(1);
    expect(b1.bytesBuilt).toBeGreaterThan(0);

    // Rejects GPU refit on a static (non-dynamic) geometry.
    world
      .set(
        {
          instanceId: 8,
          geometryId: 11,
          mask: 0xff,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          surfaceCoverage: 'opaque',
        },
        { geometryId: 11, positions: restPositions, indices, dynamic: false },
      )
      .unwrap();
    const rejected = world.refitGeometryGpu(11, () => ({ ok: true, value: undefined }));
    expect(rejected.ok).toBe(false);

    binding.dispose();
    deformer.dispose();
    world.dispose();
  });
});
