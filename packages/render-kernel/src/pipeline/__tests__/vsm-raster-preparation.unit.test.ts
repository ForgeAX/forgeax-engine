import {
  type KernelStandardFrameInput,
  packKernelMeshVertices,
} from '@forgeax/engine-shader/kernel-frame';
import { expect, it } from 'vitest';
import { CMD_RHI_DRAW_INDIRECT, FrameRecorder } from '../../command-stream.js';
import type { RenderKernelExecutionTarget } from '../../contract.js';
import { kernelErr, ok } from '../../errors.js';
import { mountRenderPluginsSync } from '../../graph/render-plugin-host.js';
import type {
  BufferId,
  CullId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { standard3dBrowserPlugin } from '../../plugins/standard-3d-browser.js';
import { SceneDeltaWriter } from '../../scene-delta.js';
import { KernelStandardSceneRenderer } from '../standard-renderer.js';

it('rejects missing VSM programs and failed uploads before recording and retries every caster', () => {
  let next = 1;
  let registrations = 0;
  let afterRegister: (() => void) | undefined;
  let duringRecording: (() => void) | undefined;
  let submissions = 0;
  let indirect = 0;
  const frames: number[] = [];
  const offsets: number[] = [];
  const buffers = new Map<BufferId, string>();
  const writes: string[] = [];
  let blocked: string | undefined;
  let discarded = 0;
  let onDenied: (() => void) | undefined;
  const denied = kernelErr('kernel-backend-runtime-error', 'writeBuffer', 'live buffer', 'denied');
  const release = () => ok(undefined);
  let onRetire: (() => void) | undefined;
  const kernel: RenderKernelExecutionTarget = {
    onSubmittedWorkDone() {
      onRetire?.();
      return Promise.resolve();
    },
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
        const id = next++ as BufferId;
        if (desc.label?.startsWith('vsm.')) buffers.set(id, desc.label);
        return ok(id);
      },
      writeBuffer(id) {
        const label = buffers.get(id);
        if (label) {
          writes.push(label);
          if (label === blocked) {
            onDenied?.();
            return denied;
          }
        }
        return ok(undefined);
      },
      destroyBuffer(id) {
        buffers.delete(id);
        return ok(undefined);
      },
      registerShaderProgram(desc) {
        if (desc.label?.startsWith('vsm.raster.op:')) {
          registrations++;
          if (registrations === 1)
            return kernelErr('kernel-shader-compile-failed', 'test', 'raster', 'injected');
          if (registrations === 2) return ok(0 as ShaderProgramId);
          afterRegister?.();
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
      duringRecording?.();
      return ok(new FrameRecorder());
    },
    submitFrame(rec) {
      submissions++;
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
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
  try {
    renderer
      .registerFeature({
        name: 'observe-discard',
        stage: 'before-shadow',
        install: () => ok(undefined),
        onFrameDiscarded: () => {
          discarded++;
        },
      })
      .unwrap();
    const vertices = packKernelMeshVertices(
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 0, 1],
    );
    renderer.ensureMesh({ key: 'm', vertices, indices: new Uint16Array([0, 1, 2]) }).unwrap();
    renderer.ensureMaterial({ key: 'a', baseColor: [1, 1, 1, 1] }).unwrap();
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const moving = identity.slice();
    const input = {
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
        worldMatrix: entityId === 1 ? moving : identity,
        castShadow: true,
      })),
    } satisfies KernelStandardFrameInput;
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
    blocked = 'vsm.frame-ubo';
    expect(renderer.renderFrame(input)).toBe(denied);
    expect(registrations).toBe(2);
    expect(frames).toEqual([]);
    expect(discarded).toBe(3);
    expect(renderer.getVirtualShadowMapDiagnostics()?.committedSubmissionSerial).toBe(0);
    blocked = undefined;
    renderer.beginFrameBatch();
    afterRegister = () => {
      afterRegister = undefined;
      renderer.abortFrameBatch();
    };
    expect(renderer.renderFrame(input).ok).toBe(false);
    expect(afterRegister).toBeUndefined();
    expect(frames).toEqual([]);
    expect(discarded).toBe(4);
    renderer.renderFrame(input).unwrap();
    expect(frames).toEqual([1]);
    expect(offsets).toEqual([0, 20, 40]);
    expect(registrations).toBe(3);
    expect(discarded).toBe(4);
    renderer
      .ensureMaterial({ key: 'b', baseColor: [1, 1, 1, 1], uvTransform: [1, 0, 0, 1, 0.25, 0] })
      .unwrap();
    const order = [
      'vsm.regular-casters',
      'vsm.raster-draws-ubo',
      'vsm.invalid-rects',
      'vsm.frame-ubo',
    ];
    const previousDiscards = discarded;
    for (const [i, label] of order.entries()) {
      moving[12] = i + 1;
      const edited = {
        ...input,
        objects: input.objects.map((row) => ({
          ...row,
          materialKey: i % 2 === 0 ? 'b' : 'a',
        })),
      };
      blocked = label;
      writes.length = 0;
      expect(renderer.renderFrame(edited)).toBe(denied);
      expect(writes).toEqual(order.slice(0, i + 1));
      expect(discarded).toBe(previousDiscards + i + 1);
      expect(frames).toHaveLength(1 + i);
      expect(renderer.getVirtualShadowMapDiagnostics()?.committedSubmissionSerial).toBe(1 + i);
      blocked = undefined;
      writes.length = 0;
      renderer.renderFrame(edited).unwrap();
      expect(writes).toEqual(order);
      expect(offsets.slice(-3)).toEqual([0, 20, 40]);
      expect(renderer.getVirtualShadowMapDiagnostics()?.committedSubmissionSerial).toBe(2 + i);
    }
    expect(registrations).toBe(3);
    expect(frames).toEqual([1, 2, 3, 4, 5]);

    // A failed view and the caller's batch abort must not discard a feature twice.
    blocked = 'vsm.frame-ubo';
    for (const abortDuringWrite of [false, true]) {
      const before = discarded;
      renderer.beginFrameBatch();
      onDenied = abortDuringWrite ? () => renderer.abortFrameBatch() : undefined;
      expect(renderer.renderFrame(input)).toBe(denied);
      renderer.abortFrameBatch();
      expect(discarded).toBe(before + 1);
      expect(frames).toHaveLength(5);
    }
    blocked = undefined;
    renderer.renderFrame(input).unwrap();
    expect(frames).toHaveLength(6);

    // The retirement hook can abort the caller's batch during a pool resize.
    const resize = {
      ...input,
      virtualShadowMap: { ...input.virtualShadowMap, maxPhysicalPages: 128 },
    };
    const before = discarded;
    renderer.beginFrameBatch();
    onRetire = () => {
      onRetire = undefined;
      renderer.abortFrameBatch();
    };
    expect(renderer.renderFrame(resize).ok).toBe(false);
    renderer.abortFrameBatch();
    expect(onRetire).toBeUndefined();
    expect(discarded).toBe(before + 1);
    expect(frames).toHaveLength(6);
    renderer.renderFrame(resize).unwrap();
    expect(frames).toHaveLength(7);

    // After beginFrame, an extension may still withdraw the plan. No recording
    // may escape to submitFrame, even if all shader registrations succeeded.
    const sent = submissions;
    const drops = discarded;
    renderer.beginFrameBatch();
    duringRecording = () => {
      duringRecording = undefined;
      renderer.abortFrameBatch();
    };
    expect(renderer.renderFrame(resize).ok).toBe(false);
    expect(duringRecording).toBeUndefined();
    expect(frames).toHaveLength(8);
    expect(submissions).toBe(sent);
    renderer.abortFrameBatch();
    expect(discarded).toBe(drops + 1);
    renderer.renderFrame(resize).unwrap();
    expect(submissions).toBe(sent + 1);
    expect(offsets.slice(-3)).toEqual([0, 20, 40]);
  } finally {
    renderer.dispose();
  }
  expect(buffers.size).toBe(0);
});
