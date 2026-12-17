import {
  CMD_GENERATE_MIPS,
  FrameRecorder,
  type KernelAssetApi,
  type KernelCullParams,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SamplerId,
  SceneDeltaWriter,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { DIRECT_REFLECTOR_RECEIVER_LAYER_BIT } from '../direct/direct-scene-sink';
import { MeshStandardNodeMaterial } from '../index';
import { WebGPURenderer } from '../renderer';
import { reflector } from '../tsl';

function createMockPipelinedKernel() {
  let nextId = 1;
  const submittedCalls: {
    readonly commands: Uint32Array;
    readonly culls: readonly KernelCullParams[];
    readonly deltaBytes: Uint8Array | undefined;
  }[] = [];
  let commitDeltaCount = 0;
  const lastDeltaObjects: { readonly layerMask: number }[] = [];

  const assets: KernelAssetApi = {
    createMesh: vi.fn(() => ok(nextId++ as MeshId)),
    destroyMesh: vi.fn(() => ok(undefined)),
    createTexture: vi.fn(() => ok(nextId++ as TextureId)),
    destroyTexture: vi.fn(() => ok(undefined)),
    createDynamicTexture: vi.fn(() => ok(nextId++ as TextureId)),
    uploadDynamicTexture: vi.fn(() => ok(undefined)),
    destroyDynamicTexture: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(nextId++ as SamplerId)),
    destroySampler: vi.fn(() => ok(undefined)),
    registerShaderProgram: vi.fn(() => ok(nextId++ as ShaderProgramId)),
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    createMaterial: vi.fn(() => ok(nextId++ as MaterialId)),
    updateMaterialParams: vi.fn(() => ok(undefined)),
    destroyMaterial: vi.fn(() => ok(undefined)),
    createBuffer: vi.fn(() => ok(nextId++ as never)),
    updateBuffer: vi.fn(() => ok(undefined)),
    destroyBuffer: vi.fn(() => ok(undefined)),
  };

  let nextFrameId = 1;
  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'native-wgpu',
    supportsScene4Bgl: true,
    capabilities: {
      supportsScene4Bgl: true,
      supportsIndirectDraw: false,
      supportsCompute: false,
      supportsTimestampQuery: false,
      maxTextureDimension2d: 8192,
      maxSampleCount: 4,
    },
    assets,
    beginSceneDelta: () => {
      const writer = new SceneDeltaWriter();
      const origUpsert = writer.upsertObjects.bind(writer);
      writer.upsertObjects = (objs) => {
        for (const o of objs) {
          lastDeltaObjects.push({ layerMask: o.layerMask >>> 0 });
        }
        return origUpsert(objs);
      };
      return writer;
    },
    commitSceneDelta: vi.fn(() => {
      commitDeltaCount += 1;
      return ok({ sceneRevision: commitDeltaCount });
    }),
    cull: vi.fn(() => ok({ cullId: 1 as never, visibleCount: 1 })),
    beginFrame: vi.fn(() => ok(new FrameRecorder())),
    submitFrame: vi.fn(() =>
      ok({ frameId: nextFrameId++, sceneRevision: 1, status: 'ready', submittedPassCount: 1 }),
    ),
    preparePipelinedRecorder: vi.fn(() => new FrameRecorder()),
    submitPipelinedFrameAsync: vi.fn((rec, opts) => {
      const cmdWords = rec.commandSlice;
      const commands = new Uint32Array(cmdWords.length);
      commands.set(cmdWords);
      const deltaBytes = opts?.delta?.finish();
      submittedCalls.push({
        commands,
        culls: [...(opts?.culls ?? [])],
        deltaBytes,
      });
      return ok({ frameId: nextFrameId++, status: 'ready', submittedPassCount: 1 });
    }),
    waitForGPU: vi.fn(async () => ok(undefined)),
    dispose: vi.fn(() => ok(undefined)),
  } as unknown as RenderKernelExecutionTarget;

  return {
    kernel,
    submittedCalls,
    getCommitDeltaCount: () => commitDeltaCount,
    getLastDeltaObjects: () => lastDeltaObjects,
  };
}

function streamHasOpcode(words: Uint32Array, opcode: number): boolean {
  let cursor = 0;
  while (cursor < words.length) {
    const header = words[cursor] as number;
    const op = header & 0xffff;
    const len = header >>> 16;
    if (op === opcode) return true;
    if (len <= 0) break;
    cursor += len;
  }
  return false;
}

describe('Same-frame native planar reflection sub-pass (Pillar 1)', () => {
  it('folds reflector() into a single pipelined submission with layer-30 isolation, updateBefore skip, and generateMipmaps', async () => {
    const mock = createMockPipelinedKernel();
    const renderer = new WebGPURenderer({
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        kernel: mock.kernel,
      },
    });
    renderer.setSize(320, 180, false);
    renderer.shadowMap.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    await renderer.init();

    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 320 / 180, 0.1, 100);
    camera.position.set(0, 3, 6);
    camera.lookAt(0, 0, 0);

    const SHORE_LAYER = 5;
    const refl = reflector({ resolutionScale: 0.5, bounces: false, generateMipmaps: true });
    refl.reflector.getVirtualCamera(camera).layers.set(SHORE_LAYER);

    let skipCapture = false;
    const origUpdateBefore = refl.reflector.updateBefore.bind(refl.reflector);
    refl.reflector.updateBefore = (frame: unknown) => {
      if (skipCapture) return;
      return origUpdateBefore(frame as Parameters<typeof origUpdateBefore>[0]);
    };

    const mirrorMat = new MeshStandardNodeMaterial();
    mirrorMat.colorNode = refl;
    const mirrorMesh = new Mesh(new PlaneGeometry(10, 10), mirrorMat);
    mirrorMesh.rotation.x = -Math.PI / 2;
    mirrorMesh.add(refl.target);

    const reflectedCube = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    reflectedCube.position.set(0, 2, 0);
    reflectedCube.layers.enable(SHORE_LAYER);

    const shoreOnlyProp = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    shoreOnlyProp.position.set(2, 2, 0);
    shoreOnlyProp.layers.set(SHORE_LAYER);

    scene.add(mirrorMesh, reflectedCube, shoreOnlyProp);

    // Frame 1: reflector active -> ONE single submitPipelinedFrameAsync call with 2 culls (planar + main).
    renderer.render(scene, camera);
    expect(mock.submittedCalls).toHaveLength(1);
    expect(mock.getCommitDeltaCount()).toBe(0);
    const frame1 = mock.submittedCalls[0];
    expect(frame1).toBeDefined();
    expect(frame1?.culls).toHaveLength(2);
    const f1Planar = frame1?.culls[0];
    const f1Main = frame1?.culls[1];
    expect(f1Planar?.layerMask).toBe((1 << SHORE_LAYER) >>> 0);
    expect(((f1Planar?.layerMask ?? 0) & DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0).toBe(0);
    expect(f1Main?.layerMask).toBe(
      ((camera.layers.mask >>> 0) | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0,
    );
    expect(streamHasOpcode(frame1?.commands ?? new Uint32Array(), CMD_GENERATE_MIPS)).toBe(true);

    // Verify SceneDelta uploaded the mirror on bit 30, the cube on layer 0|SHORE_LAYER,
    // and shoreOnlyProp (on SHORE_LAYER only) was NOT skipped despite shadowMap.autoUpdate=false.
    const uploadedMasks = mock.getLastDeltaObjects().map((o) => o.layerMask);
    expect(uploadedMasks).toContain(DIRECT_REFLECTOR_RECEIVER_LAYER_BIT);
    expect(uploadedMasks).toContain((1 | (1 << SHORE_LAYER)) >>> 0);
    expect(uploadedMasks).toContain((1 << SHORE_LAYER) >>> 0);

    // Frame 2: game-side updateBefore skips (static camera / stride cache) -> 1 cull (main only), no mipgen.
    skipCapture = true;
    renderer.render(scene, camera);
    expect(mock.submittedCalls).toHaveLength(2);
    const frame2 = mock.submittedCalls[1];
    expect(frame2?.culls).toHaveLength(1);
    expect(frame2?.culls[0]?.layerMask).toBe(
      ((camera.layers.mask >>> 0) | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0,
    );
    expect(streamHasOpcode(frame2?.commands ?? new Uint32Array(), CMD_GENERATE_MIPS)).toBe(false);

    renderer.dispose();
  });

  it('folds two simultaneous reflectors into a single frame submission with 3 independent culls', async () => {
    const mock = createMockPipelinedKernel();
    const renderer = new WebGPURenderer({
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        kernel: mock.kernel,
      },
    });
    renderer.setSize(320, 180, false);
    renderer.shadowMap.enabled = false;
    await renderer.init();

    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 320 / 180, 0.1, 100);
    camera.position.set(0, 4, 8);
    camera.lookAt(0, 0, 0);

    const reflOcean = reflector({ resolutionScale: 0.38, bounces: false });
    const reflDeck = reflector({ resolutionScale: 0.42, bounces: false, generateMipmaps: true });
    reflOcean.reflector.getVirtualCamera(camera).layers.set(0);
    reflDeck.reflector.getVirtualCamera(camera).layers.set(3);

    const oceanMat = new MeshStandardNodeMaterial();
    oceanMat.colorNode = reflOcean;
    const oceanMesh = new Mesh(new PlaneGeometry(20, 20), oceanMat);
    oceanMesh.rotation.x = -Math.PI / 2;
    oceanMesh.position.y = 0;
    oceanMesh.add(reflOcean.target);

    const deckMat = new MeshStandardNodeMaterial();
    deckMat.colorNode = reflDeck;
    const deckMesh = new Mesh(new PlaneGeometry(6, 6), deckMat);
    deckMesh.rotation.x = -Math.PI / 2;
    deckMesh.position.y = 2;
    deckMesh.add(reflDeck.target);

    const tower = new Mesh(new BoxGeometry(1, 3, 1), new MeshStandardMaterial());
    tower.position.set(0, 4, 0);
    tower.layers.enable(3);

    scene.add(oceanMesh, deckMesh, tower);

    renderer.render(scene, camera);
    expect(mock.submittedCalls).toHaveLength(1);
    const frame = mock.submittedCalls[0];
    expect(frame?.culls).toHaveLength(3);
    const masks = (frame?.culls ?? []).map((c) => c.layerMask);
    expect(masks[0]).toBe(1);
    expect(masks[1]).toBe(1 << 3);
    expect(masks[2]).toBe(((camera.layers.mask >>> 0) | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0);
    // Distinct mirror planes at y=0 and y=2 must produce distinct virtual camera positions.
    expect(frame?.culls[0]?.cameraPos[1]).not.toBeCloseTo(frame?.culls[1]?.cameraPos[1] ?? 0, 2);

    renderer.dispose();
  });
});
