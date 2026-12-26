import {
  type KernelStandardFrameInput,
  packKernelMeshVertices,
} from '@forgeax/engine-shader/kernel-srp';
import { expect, it } from 'vitest';
import { CMD_RHI_DRAW_INDIRECT, FrameRecorder } from '../../command-stream.js';
import type { RenderKernelExecutionTarget } from '../../contract.js';
import { kernelErr, ok } from '../../errors.js';
import type {
  BufferId,
  CullId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { SceneDeltaWriter } from '../../scene-delta.js';
import { KernelStandardSceneRenderer } from '../standard-renderer.js';

it('rejects missing regular VSM programs before beginning a frame and retries every caster', () => {
  let next = 1;
  let registrations = 0;
  let indirect = 0;
  const frames: number[] = [];
  const offsets: number[] = [];
  const release = () => ok(undefined);
  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'rust-wasm-rhi',
    supportsScene4Bgl: true,
    assets: {
      createMesh: () => ok(next++ as MeshId),
      destroyMesh: release,
      createTexture: () => ok(next++ as TextureId),
      destroyTexture: release,
      createSampler: () => ok(next++ as SamplerId),
      destroySampler: release,
      createMaterial: () => ok(next++ as MaterialId),
      destroyMaterial: release,
      createBuffer(desc) {
        if (desc.label === 'vsm.regular-indirect-args') indirect = next;
        return ok(next++ as BufferId);
      },
      writeBuffer: release,
      destroyBuffer: release,
      registerShaderProgram(desc) {
        if (desc.label?.startsWith('vsm.raster.op:')) {
          registrations++;
          if (registrations === 1)
            return kernelErr('kernel-shader-compile-failed', 'test', 'raster', 'injected');
          if (registrations === 2) return ok(0 as ShaderProgramId);
        }
        return ok(next++ as ShaderProgramId);
      },
      destroyShaderProgram: release,
      getSceneRowToObjectId: () => [1, 2, 3],
    },
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    cull: () =>
      ok({
        cullId: 1 as CullId,
        candidateCount: 3,
        visibleOpaqueCount: 3,
        visibleMaskedCount: 0,
        visibleTransparentCount: 0,
        visibleShadowCasterCount: 3,
        visibleBoundsMin: [0, 0, 0] as const,
        visibleBoundsMax: [1, 1, 1] as const,
        visibleLights: [],
      }),
    beginFrame(id) {
      frames.push(id);
      return ok(new FrameRecorder());
    },
    submitFrame(rec) {
      const words = rec.commandSlice;
      for (let i = 0; i < words.length; ) {
        const header = words[i] ?? 0;
        const size = header >>> 16;
        if (!size) throw new Error('Invalid command size');
        if ((header & 0xffff) === CMD_RHI_DRAW_INDIRECT && words[i + 1] === indirect) {
          const indexedOffset = words[i + 2] ?? 0;
          expect(indexedOffset >>> 31).toBe(1);
          offsets.push(indexedOffset & 0x7fff_ffff);
        }
        i += size;
      }
      return ok({
        frameId: frames.at(-1) ?? 0,
        status: 'ready' as const,
        sceneRevision: 1,
        submittedPassCount: 1,
        mergedPassCount: 0,
        submittedDrawCount: 3,
        submittedIndirectCount: 3,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0 as const,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
        resolvedPhysicalCommands: new Uint32Array(),
        submittedBitmap: new Uint32Array(),
      });
    },
  };
  const renderer = KernelStandardSceneRenderer.create(kernel, { headless: true }).unwrap();
  try {
    const vertices = packKernelMeshVertices(
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 0, 1],
    );
    renderer.ensureMesh({ key: 'm', vertices, indices: new Uint16Array([0, 1, 2]) }).unwrap();
    renderer.ensureMaterial({ key: 'a', baseColor: [1, 1, 1, 1] }).unwrap();
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const input: KernelStandardFrameInput = {
      width: 128,
      height: 128,
      deferredPath: true,
      virtualShadowMap: {
        enabled: true,
        firstLevelExtent: 32,
        maxPhysicalPages: 256,
        maxRasterWindows: 4,
      },
      camera: { position: [0, 4, 6], viewProj: identity },
      lights: [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.2, -0.9, -0.35],
          color: [1, 1, 1],
          intensity: 3,
          castShadow: true,
        },
      ],
      objects: [1, 2, 3].map((entityId) => ({
        entityId,
        meshKey: 'm',
        materialKey: 'a',
        worldMatrix: identity,
        castShadow: true,
      })),
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      const rejected = renderer.renderFrame(input);
      expect(rejected).toMatchObject({
        ok: false,
        error: {
          code: 'kernel-capability-unsupported',
          owner: 'VirtualShadowMap',
          hint: 'resource-allocation-failed',
        },
      });
      expect(registrations).toBe(attempt);
      expect(frames).toEqual([]);
    }
    renderer.renderFrame(input).unwrap();
    expect(frames).toEqual([1]);
    expect(offsets).toEqual([0, 20, 40]);
    expect(registrations).toBe(3);
  } finally {
    renderer.dispose();
  }
});
