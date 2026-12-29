import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  type RecorderAttachment,
  requestReplayBackend,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import {
  decodeKernelJournal,
  reexecuteKernelJournal,
} from '../../../render-kernel/src/wasm-wgpu-journal';
import type { WasmWgpuKernelModule } from '../../../render-kernel/src/wasm-wgpu-kernel';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { loadKernelWasmModule } from '../kernel-device-backend';
import { testAssets } from './helpers/runtime-assets';

const SIZE = 96;

function floats(bytes: Uint8Array, width: number, height: number, bytesPerRow: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let i = 0; i < width * 4; i++)
      out[y * width * 4 + i] = halfFloat.f16ToF32(view.getUint16(y * bytesPerRow + i * 2, true));
  return out;
}

export interface KernelDeviceCapture {
  readonly tape: Uint8Array;
  readonly works: number;
  readonly passes: number;
  readonly bestWork: number;
  readonly delta: number;
}

/** Re-executes a kernel journal on a second kernel under a recorder and returns its tape. */
async function captureKernelJournalTape(
  encoded:
    | { readonly ok: true; readonly bytes: Uint8Array }
    | { readonly ok: false; readonly reason: string }
    | undefined,
): Promise<{ captured: { readonly bytes: Uint8Array }; recorder: RecorderAttachment | undefined }> {
  if (encoded?.ok !== true) throw new Error(encoded?.reason ?? 'the kernel kept no journal');
  const decoded = decodeKernelJournal(encoded.bytes);
  if (!decoded.ok) throw new Error(decoded.reason);
  let recorder: RecorderAttachment | undefined;
  let pending: ReturnType<RecorderAttachment['captureFrame']> | undefined;
  const loaded = await loadKernelWasmModule('webgpu');
  if (!loaded.ok) throw new Error(loaded.reason);
  const replayed = await reexecuteKernelJournal(
    loaded.module as WasmWgpuKernelModule,
    decoded.journal,
    {
      async deviceCreated(device) {
        recorder = (await attachGpuDeviceRecorder(device)).unwrap();
      },
      async beforeFinalFrame() {
        pending = recorder?.captureFrame();
        (await recorder?.frameBoundary())?.unwrap();
      },
      async afterFinalFrame() {
        (await recorder?.frameBoundary())?.unwrap();
      },
    },
  );
  if (!replayed.ok) throw new Error(replayed.reason);
  if (pending === undefined) throw new Error('the journal was not captured');
  return { captured: (await pending).unwrap(), recorder };
}

/**
 * Largest share of HDR values that may differ between a WebGL2 frame and its WebGPU replay.
 * Measured: 0 on macOS, 0.37 % on the Linux runner (137 of 36,864, lit pixels 2348 vs 2337).
 */
const CROSS_BACKEND_SHARE = 0.02;
/** Largest share of the frame the box around those differences may cover (Linux: 8 %). */
const CROSS_BACKEND_BOX_SHARE = 0.25;

/**
 * Where two HDR frames differ: how many values differ, how much of each frame is lit, the
 * pixel box that contains every difference, and the difference against the other frame
 * flipped vertically (a zero there is a row-order defect, not a shading one).
 */
function describeMismatch(live: ArrayLike<number>, other: ArrayLike<number>) {
  let over = 0;
  let liveLit = 0;
  let otherLit = 0;
  let flippedDelta = 0;
  const row = SIZE * 4;
  const box = [SIZE, SIZE, -1, -1];
  for (let i = 0; i < live.length; i++) {
    const a = live[i] as number;
    const b = other[i] as number;
    const x = Math.floor((i % row) / 4);
    const y = Math.floor(i / row);
    if (Math.abs(a - b) > 0.01) {
      over += 1;
      box[0] = Math.min(box[0] as number, x);
      box[1] = Math.min(box[1] as number, y);
      box[2] = Math.max(box[2] as number, x);
      box[3] = Math.max(box[3] as number, y);
    }
    if (i % 4 === 0 && a > 0.02) liveLit += 1;
    if (i % 4 === 0 && b > 0.02) otherLit += 1;
    const mirrored = other[(SIZE - 1 - y) * row + (i % row)] as number;
    flippedDelta = Math.max(flippedDelta, Math.abs(a - mirrored));
  }
  return { values: live.length, over, liveLit, otherLit, box, flippedDelta };
}

/** The replayed colour work whose HDR pixels are nearest the live frame. */
async function closestReplayedWork(
  replay: {
    inspectWork(
      workIndex: number,
      include: ['pixels'],
    ): Promise<{ unwrap(): { attachment?: { readonly bytes: Uint8Array } | undefined } }>;
  },
  works: readonly {
    readonly workIndex: number;
    readonly attachments: { readonly colorViewHandleIds: readonly unknown[] } | null;
  }[],
  live: Float32Array | readonly number[],
): Promise<{
  best: number;
  bestWork: number;
  mismatch: ReturnType<typeof describeMismatch> | undefined;
}> {
  let best = Number.POSITIVE_INFINITY;
  let bestWork = -1;
  let mismatch: ReturnType<typeof describeMismatch> | undefined;
  for (const work of works) {
    if (work.attachments === null || work.attachments.colorViewHandleIds.length === 0) continue;
    const read = (await replay.inspectWork(work.workIndex, ['pixels'])).unwrap().attachment;
    if (read === undefined || read.bytes.byteLength !== SIZE * SIZE * 8) continue;
    const values = floats(read.bytes, SIZE, SIZE, SIZE * 8);
    let delta = 0;
    for (let i = 0; i < live.length; i++)
      delta = Math.max(delta, Math.abs((live[i] as number) - (values[i] as number)));
    const described = describeMismatch(live, values);
    // Nearest by differing values, then by the largest difference.
    if (
      mismatch === undefined ||
      described.over < mismatch.over ||
      (described.over === mismatch.over && delta < best)
    ) {
      best = delta;
      bestWork = work.workIndex;
      mismatch = described;
    }
  }
  return { best, bestWork, mismatch };
}

/**
 * Captures one frame of a moving, shadowed scene from a renderer whose kernel owns the device,
 * replays the tape on a fresh device and compares the replayed HDR target with the live frame.
 * With a canvas the kernel presents to it and the tape must contain that surface pass. On
 * `'webgl2'` the live frame comes from the WebGL2 kernel and the tape from its WebGPU twin.
 * With `capture: 'journal'` nothing records the live renderer: its kernel keeps a call journal,
 * and the tape comes from re-executing that journal on a second kernel under the recorder.
 */
export async function verifyKernelDeviceCapture(
  canvas: HTMLCanvasElement | null,
  shaderManifestUrl: string,
  renderBackend: 'webgpu' | 'webgl2' = 'webgpu',
  capture: 'device' | 'journal' = 'device',
): Promise<KernelDeviceCapture> {
  let recorder: RecorderAttachment | undefined;
  let result: KernelDeviceCapture | undefined;
  // A canvas that produced a WebGPU context cannot produce a WebGL2 one afterwards.
  const surface =
    renderBackend === 'webgpu' ? (canvas?.getContext('webgpu') ?? undefined) : undefined;
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    deviceOwner: 'kernel',
    renderBackend,
    width: SIZE,
    height: SIZE,
    bundler: { shaderManifestUrl },
    ...(capture === 'journal'
      ? { kernelJournalBudgetBytes: 64 << 20 }
      : {
          gpuDeviceObserver: {
            async deviceCreated(device: GPUDevice) {
              recorder = (
                await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface })
              ).unwrap();
            },
            // Closes an armed capture after the frame's commands were submitted.
            frameSubmitted: () => void recorder?.frameBoundary(),
          },
        }),
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  if (capture === 'device' && recorder === undefined)
    throw new Error('the kernel did not report its GPUDevice');
  const replayDevices: GPUDevice[] = [];
  try {
    expect(host.kernelRenderer.device).toBeUndefined();
    const errors: unknown[] = [];
    host.renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const world = new World();
    const assets = testAssets(world);
    const grey = assets
      .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.8 }))
      .unwrap();
    const orange = assets
      .create(Materials.standard({ baseColor: [1, 0.45, 0.1, 1], metallic: 0, roughness: 0.5 }))
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [0, -1, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
        },
        {
          component: MeshFilter,
          data: { assetHandle: assets.create(createPlaneGeometry(8, 8).unwrap()).unwrap() },
        },
        { component: MeshRenderer, data: { materials: [grey] } },
      )
      .unwrap();
    const box = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        {
          component: MeshFilter,
          data: { assetHandle: assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap() },
        },
        { component: MeshRenderer, data: { materials: [orange] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1.5, 5] } },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50, antialias: 0, bloom: 0 },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { castShadow: true, direction: [-0.3, -1, -0.5], color: [1, 1, 1], intensity: 3 },
      })
      .unwrap();
    const lease = host.renderer.attach(world).unwrap();
    const draw = async (frame: number) => {
      world.set(box, Transform, { pos: [Math.sin(frame * 0.3), 0, 0] }).unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(host.renderer, { source: lease }, ['linear-hdr']);
    };
    for (let frame = 0; frame < 4; frame++) await draw(frame);

    // The same protocol the App uses: arm and snapshot between frames, then draw one frame;
    // the kernel's frame-submitted signal closes the tape.
    let receipt: Awaited<ReturnType<typeof draw>>;
    let captured: { readonly bytes: Uint8Array };
    if (capture === 'device') {
      const live = recorder as unknown as RecorderAttachment;
      const pending = live.captureFrame();
      (await live.frameBoundary()).unwrap();
      receipt = await draw(4);
      captured = (await pending).unwrap();
    } else {
      receipt = await draw(4);
      const replayed = await captureKernelJournalTape(host.kernelRenderer.captureKernelJournal?.());
      recorder = replayed.recorder;
      captured = replayed.captured;
    }
    const hdr = (await host.renderer.observe(receipt, { include: ['linear-hdr'] }))
      .unwrap()
      .observations?.find((entry) => entry.domain === 'linear-hdr');
    if (hdr === undefined) throw new Error('missing live HDR');
    const live = floats(hdr.bytes, SIZE, SIZE, hdr.metadata.bytesPerRow);
    expect(errors).toEqual([]);

    const tape = decodeTape(captured.bytes).unwrap();
    const model = buildFrameModel(tape);
    const passes = [...new Set(model.works.map((work) => work.passIndex))];
    // A shadowed scene needs at least a shadow pass and a lit pass.
    expect(passes.length).toBeGreaterThanOrEqual(2);
    expect(model.works.length).toBeGreaterThan(2);

    const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
    const native = device.gpuDevice;
    replayDevices.push(native);
    const gpuErrors: string[] = [];
    native.addEventListener('uncapturederror', (event) => gpuErrors.push(event.error.message));
    const replay = (await openReplay(tape, device)).unwrap();
    try {
      const { best, bestWork, mismatch } = await closestReplayedWork(replay, model.works, live);
      // The last work draws to the presented target; replaying it replays the whole frame.
      const last = model.works[model.works.length - 1];
      if (last === undefined) throw new Error('empty frame');
      (await replay.inspectWork(last.workIndex, ['pixels'])).unwrap();
      result = {
        tape: captured.bytes,
        works: model.works.length,
        passes: passes.length,
        bestWork,
        delta: best,
      };
      const where = `work ${bestWork} of ${model.works.length}: ${JSON.stringify(mismatch)}`;
      if (mismatch === undefined) throw new Error('no replayed colour work of the frame size');
      if (renderBackend === 'webgl2') {
        // The live frame is WebGL2 and the replay is WebGPU: two rasterizers. They agree
        // exactly where the host runs both on one driver stack and differ on a few percent
        // of the values where it does not, so this comparison bounds the differing share.
        console.info(`[webgl2-twin-replay] ${where}`);
        expect(mismatch.over / mismatch.values, where).toBeLessThanOrEqual(CROSS_BACKEND_SHARE);
        expect(Math.abs(mismatch.liveLit - mismatch.otherLit), where).toBeLessThanOrEqual(
          SIZE * SIZE * CROSS_BACKEND_SHARE,
        );
        // The differences stay around the moving box and its shadow; a frame-wide spread
        // would be a shading difference, not an edge one.
        const [x0, y0, x1, y1] = mismatch.box as [number, number, number, number];
        const boxArea = mismatch.over === 0 ? 0 : (x1 - x0 + 1) * (y1 - y0 + 1);
        expect(boxArea / (SIZE * SIZE), where).toBeLessThanOrEqual(CROSS_BACKEND_BOX_SHARE);
      } else expect(best, where).toBeLessThanOrEqual(0.01);
      const lit = live.filter((value, i) => i % 4 === 0 && value > 0.02).length;
      expect(lit).toBeGreaterThan(SIZE * SIZE * 0.2);
    } finally {
      (await replay.dispose()).unwrap();
    }
    expect(gpuErrors).toEqual([]);
    lease.dispose();
  } finally {
    (await host.renderer.dispose()).unwrap();
    (await (recorder as RecorderAttachment | undefined)?.dispose())?.unwrap();
    for (const replayDevice of replayDevices) replayDevice.destroy();
  }
  if (result === undefined) throw new Error('capture did not complete');
  return result;
}
