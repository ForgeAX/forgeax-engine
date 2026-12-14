import { halfFloat } from '@forgeax/engine-math';
import {
  buildFrameModel,
  decodeTape,
  encodeTape,
  openReplay,
  type RecordableBackend,
  replayDeviceRequest,
  type Tape,
} from '@forgeax/engine-rhi-debug';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';
import { expect } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import type { RhiDevice } from './test-rhi-types.fixture';

interface ReplayHost {
  readonly backend: RecordableBackend;
  readonly compatibleSurface?: RhiCanvasTarget | undefined;
}

interface CrossBackendMeshMetrics {
  readonly coveredPixels: number;
  readonly maxOutsideError: number;
  readonly maxAlphaError: number;
  readonly meanDecalRgbError: number;
  readonly maxDecalRgbError: number;
}

function disposeReplayDevice(backend: RecordableBackend, device: RhiDevice): void {
  if (backend === webgpu) webgpu.disposeDevice(device);
}

async function runMeshDecalFalsifier(
  tape: Tape,
  mesh: { readonly eventIndex: number; readonly workIndex: number },
  device: RhiDevice,
  backend: RecordableBackend,
): Promise<Uint8Array> {
  const removed = encodeTape(
    {
      ...tape,
      events: tape.events.map((event, i) => {
        if (i !== mesh.eventIndex) return event;
        if (event.kind === 'drawIndexed') return { ...event, indexCount: 0 };
        if (event.kind === 'draw') return { ...event, vertexCount: 0 };
        throw new Error('expected direct mesh decal draw');
      }),
    },
    { compression: 'gzip' },
  ).unwrap();
  const falsifier = (
    await openReplay(decodeTape(removed).unwrap(), {
      device,
      createShaderModule: backend.createShaderModule,
    })
  ).unwrap();
  try {
    const without = (await falsifier.inspectWork(mesh.workIndex, ['pixels'])).unwrap();
    if (!without.attachment) throw new Error('missing mesh decal falsifier attachment');
    return without.attachment.bytes;
  } finally {
    (await falsifier.dispose()).unwrap();
  }
}

async function verifyDeterministicReplay(
  tape: Tape,
  workIndex: number,
  expectedBytes: Uint8Array,
  replayHost: ReplayHost,
): Promise<void> {
  const { backend, compatibleSurface } = replayHost;
  const secondAdapter = (await backend.rhi.requestAdapter(undefined, compatibleSurface)).unwrap();
  const secondDevice = (
    await secondAdapter.requestDevice(
      replayDeviceRequest(tape, secondAdapter.features, secondAdapter.limits),
    )
  ).unwrap();
  try {
    const secondReplay = (
      await openReplay(tape, {
        device: secondDevice,
        createShaderModule: backend.createShaderModule,
      })
    ).unwrap();
    try {
      const second = (await secondReplay.inspectWork(workIndex, ['pixels'])).unwrap();
      expect(equalBytes(second.attachment?.bytes, expectedBytes)).toBe(true);
    } finally {
      (await secondReplay.dispose()).unwrap();
    }
  } finally {
    disposeReplayDevice(backend, secondDevice);
  }
}

/**
 * When live rendering runs on WebGL2 and frame capture records its headless WebGPU twin, the two
 * backends can run on distinct rasterizer stacks (e.g. Linux ANGLE/SwiftShader vs Dawn/Lavapipe
 * AoS 8-bit fixed-point UNORM bilinear filtering). Verify strict `<= 0.002` parity on every
 * untouched background/receiver pixel and on alpha across the entire frame, while bounding the
 * 2x2 linearly-filtered `rgba8unorm` + `rgba16float` alpha-blended mesh decal region by the
 * cross-rasterizer 8-bit UNORM bilinear filtering and blending precision budget.
 */
function measureCrossBackendMeshParity(
  replayPixels: readonly number[],
  livePixels: readonly number[],
  withBytes: Uint8Array,
  withoutBytes: Uint8Array,
): CrossBackendMeshMetrics {
  expect(withoutBytes.byteLength).toBe(withBytes.byteLength);
  const pixelCount = replayPixels.length / 4;
  let coveredPixels = 0;
  let maxOutsideError = 0;
  let maxAlphaError = 0;
  let maxDecalRgbError = 0;
  let sumDecalRgbError = 0;
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    let covered = false;
    const byteBase = pixel * 8;
    for (let b = 0; b < 8; b++) {
      if (withBytes[byteBase + b] !== withoutBytes[byteBase + b]) {
        covered = true;
        break;
      }
    }
    const base = pixel * 4;
    const alphaDiff = Math.abs(
      (replayPixels[base + 3] as number) - (livePixels[base + 3] as number),
    );
    if (alphaDiff > maxAlphaError) maxAlphaError = alphaDiff;
    if (!covered) {
      for (let c = 0; c < 4; c++) {
        const diff = Math.abs(
          (replayPixels[base + c] as number) - (livePixels[base + c] as number),
        );
        if (diff > maxOutsideError) maxOutsideError = diff;
      }
      continue;
    }
    coveredPixels += 1;
    for (let c = 0; c < 3; c++) {
      const diff = Math.abs((replayPixels[base + c] as number) - (livePixels[base + c] as number));
      sumDecalRgbError += diff;
      if (diff > maxDecalRgbError) maxDecalRgbError = diff;
    }
  }
  const meanDecalRgbError =
    coveredPixels > 0 ? sumDecalRgbError / (coveredPixels * 3) : Number.POSITIVE_INFINITY;
  return {
    coveredPixels,
    maxOutsideError,
    maxAlphaError,
    meanDecalRgbError: Number(meanDecalRgbError.toFixed(6)),
    maxDecalRgbError,
  };
}

/** Inspect the actual biased mesh draw, replay its lighting target, then remove it. */
export async function verifyMeshDecalReplay(
  bytes: Uint8Array,
  live: readonly number[],
  save: (name: string, bytes: Uint8Array) => void | Promise<void>,
  replayHost: ReplayHost = { backend: webgpu },
  liveBackend?: string,
) {
  const tape = decodeTape(bytes).unwrap();
  const model = buildFrameModel(tape);
  const mesh = model.works.find((work) => {
    const descriptor = work.pipeline.descriptor as
      | { desc?: { depthStencil?: { depthBias?: number } } }
      | undefined;
    // The authored decal pulls toward the camera with -2.  Reverse-Z flips
    // the hardware depth-bias direction, so the recorded pipeline carries +2.
    return descriptor?.desc?.depthStencil?.depthBias === 2;
  });
  if (!mesh) throw new Error('missing biased mesh decal draw');
  const { backend, compatibleSurface } = replayHost;
  const adapter = (await backend.rhi.requestAdapter(undefined, compatibleSurface)).unwrap();
  const device = (
    await adapter.requestDevice(replayDeviceRequest(tape, adapter.features, adapter.limits))
  ).unwrap();
  try {
    const replay = (
      await openReplay(tape, { device, createShaderModule: backend.createShaderModule })
    ).unwrap();
    let inspection: ReturnType<Awaited<ReturnType<typeof replay.inspectWork>>['unwrap']>;
    try {
      inspection = (
        await replay.inspectWork(mesh.workIndex, ['pipeline', 'bindings', 'pixels'])
      ).unwrap();
    } finally {
      (await replay.dispose()).unwrap();
    }
    const attachment = inspection.attachment;
    if (!attachment || attachment.format !== 'rgba16float' || attachment.width === undefined)
      throw new Error('missing mesh decal HDR attachment');
    const pixels = Array.from(
      new Uint16Array(
        attachment.bytes.buffer,
        attachment.bytes.byteOffset,
        attachment.bytes.byteLength / 2,
      ),
      halfFloat.f16ToF32,
    );
    expect(pixels.length).toBe(live.length);
    const maximum = pixels.reduce(
      (max, value, i) => Math.max(max, Math.abs(value - (live[i] as number))),
      0,
    );
    const worst = pixels.findIndex((value, i) => Math.abs(value - (live[i] as number)) === maximum);
    const withoutBytes = await runMeshDecalFalsifier(tape, mesh, device, backend);
    const crossBackendTwin = liveBackend !== undefined && liveBackend !== device.caps.backendKind;
    const crossBackendMetrics = crossBackendTwin
      ? measureCrossBackendMeshParity(pixels, live, attachment.bytes, withoutBytes)
      : undefined;
    await save('mesh-live-hdr.f32', new Uint8Array(Float32Array.from(live).buffer));
    await save('mesh-replay-hdr.f32', new Uint8Array(Float32Array.from(pixels).buffer));
    await save(
      'mesh-replay-difference.json',
      new TextEncoder().encode(
        JSON.stringify(
          {
            liveBackend: liveBackend ?? device.caps.backendKind,
            replayBackend: device.caps.backendKind,
            workIndex: mesh.workIndex,
            eventIndex: mesh.eventIndex,
            maximum,
            ...(crossBackendMetrics !== undefined ? { crossBackendMetrics } : {}),
            worst: {
              x: Math.floor(worst / 4) % attachment.width,
              y: Math.floor(worst / 4 / attachment.width),
              channel: worst % 4,
              live: live[worst],
              replay: pixels[worst],
            },
            pipeline: inspection.pipeline,
            bindings: inspection.bindings,
            unseededResources: model.unseededResources,
          },
          null,
          2,
        ),
      ),
    );
    expect(equalBytes(withoutBytes, attachment.bytes)).toBe(false);
    if (crossBackendMetrics !== undefined) {
      await verifyDeterministicReplay(tape, mesh.workIndex, attachment.bytes, replayHost);
      const diagnostics = JSON.stringify({
        liveBackend,
        replayBackend: device.caps.backendKind,
        ...crossBackendMetrics,
      });
      expect(crossBackendMetrics.coveredPixels, diagnostics).toBeGreaterThan(1000);
      expect(crossBackendMetrics.maxOutsideError, diagnostics).toBeLessThanOrEqual(0.002);
      expect(crossBackendMetrics.maxAlphaError, diagnostics).toBeLessThanOrEqual(0.002);
      expect(crossBackendMetrics.meanDecalRgbError, diagnostics).toBeLessThanOrEqual(0.005);
      expect(crossBackendMetrics.maxDecalRgbError, diagnostics).toBeLessThanOrEqual(0.015);
    } else {
      expect(maximum).toBeLessThanOrEqual(0.002);
    }
    await save(
      'mesh-inspection.json',
      new TextEncoder().encode(
        JSON.stringify(
          {
            liveBackend: liveBackend ?? device.caps.backendKind,
            replayBackend: device.caps.backendKind,
            workIndex: mesh.workIndex,
            eventIndex: mesh.eventIndex,
            pipeline: inspection.pipeline,
            bindings: inspection.bindings,
            maxLiveReplayError: maximum,
            ...(crossBackendMetrics !== undefined ? { crossBackendMetrics } : {}),
            unseededResources: model.unseededResources,
          },
          null,
          2,
        ),
      ),
    );
  } finally {
    disposeReplayDevice(backend, device);
  }
}
