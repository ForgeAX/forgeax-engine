import { createBoxGeometry } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import { describe, expect, it, vi } from 'vitest';
import {
  createWorkerGpuViewportHitController,
  type WorkerGpuHitSceneSnapshot,
} from '../execution/worker-gpu-viewport-hit';

function createMockGpuDevice(onReadback?: () => void) {
  const mapped = new Uint32Array([1]);
  const buffer = () => ({
    destroy: vi.fn(),
    mapAsync: vi.fn(async () => {
      onReadback?.();
    }),
    getMappedRange: vi.fn(() => mapped.buffer),
    unmap: vi.fn(),
  });
  const texture = () => ({
    createView: vi.fn(() => ({})),
    destroy: vi.fn(),
  });
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    setIndexBuffer: vi.fn(),
    drawIndexed: vi.fn(),
    draw: vi.fn(),
    end: vi.fn(),
  };
  const encoder = {
    beginRenderPass: vi.fn(() => pass),
    copyTextureToBuffer: vi.fn(),
    finish: vi.fn(() => ({})),
  };
  return {
    createShaderModule: vi.fn(() => ({})),
    createRenderPipelineAsync: vi.fn(async () => ({
      getBindGroupLayout: vi.fn(() => ({})),
    })),
    createBuffer: vi.fn(buffer),
    createTexture: vi.fn(texture),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => encoder),
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(),
    },
  } as unknown as GPUDevice;
}

function makeSnapshot(
  overrides: Partial<WorkerGpuHitSceneSnapshot> = {},
): WorkerGpuHitSceneSnapshot {
  const mesh = createBoxGeometry(1, 1, 1).unwrap();
  const world = mat4.identity(mat4.create());
  world[14] = 5;
  return {
    frameId: 10,
    publicationRevision: 3,
    deviceGeneration: 2,
    metadata: {
      cameras: [
        {
          projection: 'perspective',
          fov: Math.PI / 3,
          near: 0.1,
          far: 100,
          aspect: 1,
          world,
        },
      ],
    } as WorkerGpuHitSceneSnapshot['metadata'],
    meshes: [
      {
        entityKey: (1 << 24) | 7,
        meshSourceHandle: 1,
        mesh,
        worldMatrix: mat4.identity(mat4.create()),
      },
    ],
    ...overrides,
  };
}

describe('worker GPU viewport hit controller', () => {
  it('returns stale when deviceGeneration mismatches before or during readback and misses out-of-bounds pixels', async () => {
    vi.stubGlobal('GPUBufferUsage', {
      VERTEX: 0x20,
      INDEX: 0x10,
      UNIFORM: 0x40,
      COPY_DST: 0x08,
      MAP_READ: 0x01,
    });
    vi.stubGlobal('GPUTextureUsage', {
      RENDER_ATTACHMENT: 0x10,
      COPY_SRC: 0x01,
    });
    vi.stubGlobal('GPUMapMode', { READ: 0x01 });
    let snapshot = makeSnapshot();
    let bumpDuringReadback = false;
    const device = createMockGpuDevice(() => {
      if (bumpDuringReadback) {
        snapshot = makeSnapshot({ deviceGeneration: 3 });
      }
    });
    const controller = createWorkerGpuViewportHitController(device, () => snapshot);
    try {
      // Device generation mismatch before readback must fail closed as stale.
      await expect(
        controller.pick({
          x: 50,
          y: 50,
          width: 100,
          height: 100,
          afterFrameId: 9,
          worldIdentity: 'w1',
          deviceGeneration: 1,
        }),
      ).resolves.toEqual({ kind: 'stale', reason: 'device-generation' });

      // Out-of-bounds coordinates must miss cleanly rather than clamping to an edge entity.
      await expect(
        controller.pick({
          x: 150,
          y: 50,
          width: 100,
          height: 100,
          afterFrameId: 9,
          worldIdentity: 'w1',
          deviceGeneration: 2,
        }),
      ).resolves.toEqual({
        kind: 'miss',
        entity: null,
        frameId: 10,
        publicationRevision: 3,
      });

      // Valid pick returns full generation-bearing entityKey.
      await expect(
        controller.pick({
          x: 50,
          y: 50,
          width: 100,
          height: 100,
          afterFrameId: 9,
          worldIdentity: 'w1',
          deviceGeneration: 2,
        }),
      ).resolves.toEqual({
        kind: 'hit',
        entity: (1 << 24) | 7,
        frameId: 10,
        publicationRevision: 3,
      });

      // Device generation reset during async readback must reject as stale.
      bumpDuringReadback = true;
      await expect(
        controller.pick({
          x: 50,
          y: 50,
          width: 100,
          height: 100,
          afterFrameId: 9,
          worldIdentity: 'w1',
          deviceGeneration: 2,
        }),
      ).resolves.toEqual({ kind: 'stale', reason: 'device-generation' });
    } finally {
      controller.dispose();
      vi.unstubAllGlobals();
    }
  });
});
