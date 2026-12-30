import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
  TemporalHistoryPool,
} from '@forgeax/engine-render-kernel';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
  openNativeRhiReplaySession,
} from '@forgeax/engine-render-kernel/native';
import {
  buildFrameModel,
  decodeTape,
  decodeToRgba8,
  summarizePasses,
  type Tape,
  usesAccelerationStructures,
} from '@forgeax/engine-rhi-debug';
import { createDynamicGiKernelFeature } from '@forgeax/engine-shader/feature-dynamic-gi';
import { describe, expect, it } from 'vitest';
import { runCliRhiDebugOperation } from '../rhi-debug/cli-context';

function createBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    -hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    hy,
    -hz,
    hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    -hy,
    hz,
    -hx,
    hy,
    hz,
    -hx,
    hy,
    -hz,
    hx,
    -hy,
    hz,
    hx,
    -hy,
    -hz,
    hx,
    hy,
    -hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    hy,
    hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    hx,
    -hy,
    -hz,
    hx,
    -hy,
    hz,
    -hx,
    -hy,
    hz,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, -1, 0, 0, -1, 0, 0,
    -1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
  ]);
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    const i = f * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  const packed = packKernelMeshChannels(positions, normals, uvs);
  return {
    vertices: packed.vertices,
    indices,
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
  };
}

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function findFinalColorWorkIndex(tape: Tape, width: number, height: number): number {
  const passes = summarizePasses(buildFrameModel(tape));
  for (let pIdx = passes.length - 1; pIdx >= 0; pIdx--) {
    const p = passes[pIdx];
    if (p === undefined || p.kind !== 'render' || p.workRange === null) continue;
    const target = p.colorTargets[0];
    if (
      target !== undefined &&
      target.width === width &&
      target.height === height &&
      target.format === 'rgba8unorm'
    ) {
      return p.workRange[1];
    }
  }
  throw new Error(`no final ${width}x${height} rgba8unorm draw work found`);
}

function comparePixels(
  live: Uint8Array,
  replayed: Uint8ClampedArray,
): { meanAbsDiff: number; maxDiff: number } {
  expect(replayed.byteLength).toBe(live.byteLength);
  let sumDiff = 0;
  let maxDiff = 0;
  for (let i = 0; i < live.byteLength; i++) {
    const d = Math.abs((live[i] ?? 0) - (replayed[i] ?? 0));
    sumDiff += d;
    if (d > maxDiff) maxDiff = d;
  }
  return {
    meanAbsDiff: sumDiff / Math.max(1, live.byteLength),
    maxDiff,
  };
}

async function verifyNativeReplayPixelsAndTiming(
  diskBytes: Uint8Array,
  tape: Tape,
  finalWorkIndex: number,
  livePixels: Uint8Array,
): Promise<void> {
  const opened = openNativeRhiReplaySession(diskBytes, { decodedTape: tape });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  try {
    const workPx = await opened.value.session.inspectWork(finalWorkIndex, ['pixels']);
    expect(workPx.ok).toBe(true);
    const att = workPx.ok ? workPx.value.attachment : undefined;
    expect(att).toBeDefined();
    if (!att?.format || !att.width || !att.height) return;
    const replayedRgba = decodeToRgba8(att.bytes, att.format, att.width, att.height);
    expect(replayedRgba).not.toBeNull();
    if (replayedRgba === null) return;
    const diff = comparePixels(livePixels, replayedRgba);
    if (process.platform === 'darwin') {
      expect(diff.meanAbsDiff).toBe(0);
      expect(diff.maxDiff).toBe(0);
    } else {
      expect(diff.meanAbsDiff).toBeLessThanOrEqual(1.5);
      expect(diff.maxDiff).toBeLessThanOrEqual(8);
    }
    if (opened.value.info.timestampQuerySupported) {
      const timed = await opened.value.session.timePasses();
      expect(timed.ok).toBe(true);
      if (timed.ok) {
        expect(timed.value.passes.length).toBe(opened.value.info.closedPassCount);
        expect(timed.value.totalGpuNanoseconds).toBeGreaterThan(0);
      }
    }
  } finally {
    await opened.value.session.dispose();
  }
}

describe('NativeRenderKernel.captureRhiFrame -> pure-Rust rhi-tape-replayer CLI & HWRT integration', () => {
  it('executes rhi.summary, rhi.inspect, rhi.read, and native HWRT pixel/timing replay on a captured .rhitape v7 file', async () => {
    const requireRayQuery = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';
    if (!isNativeRenderKernelAvailable()) {
      expect(requireRayQuery).toBe(false);
      return;
    }

    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0.02, 0.03, 0.05, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    const tmpRoot = await mkdtemp(join(tmpdir(), 'rhi-native-cli-'));
    try {
      const { kernel, renderer } = sessionRes.value;
      const hwrtSupported = kernel.supportsSceneAccel;
      if (requireRayQuery) {
        expect(hwrtSupported).toBe(true);
      }
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = hwrtSupported
        ? createDynamicGiKernelFeature(kernel.assets, {
            historyPool,
            giEnabled: true,
            mode: 'screen-probe',
            reflectionsEnabled: false,
            raysPerProbe: 4,
            giIntensity: 1.5,
            skyColor: [0, 0, 0],
            skyIntensity: 0,
          }).unwrap()
        : null;
      if (dynamicGi !== null) {
        expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);
      }

      renderer.ensureMesh({ key: 'wall', ...createBoxMesh(1.4, 1.2, 0.2) }).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(2.5, 0.2, 2.5) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'red-wall',
          baseColor: [0.92, 0.08, 0.06, 1],
          metallic: 0,
          roughness: 0.75,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'white-matte',
          baseColor: [0.88, 0.88, 0.88, 1],
          metallic: 0,
          roughness: 0.85,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 1.3, 3.2], [0, 0.9, -1.0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 50, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const frame = {
        width,
        height,
        camera: {
          position: [0, 1.3, 3.2] as const,
          view,
          proj,
          viewProj,
          tonemap: 'aces' as const,
          exposure: 1.0,
        },
        objects: [
          {
            entityId: 1,
            meshKey: 'wall',
            materialKey: 'red-wall',
            worldMatrix: translationMatrix(0, 1.4, -1.2),
          },
          {
            entityId: 2,
            meshKey: 'floor',
            materialKey: 'white-matte',
            worldMatrix: translationMatrix(0, -0.2, 0),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0, -0.22, -0.975] as const,
            color: [1.0, 0.96, 0.92] as const,
            intensity: 6.0,
            castShadow: false,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      for (let f = 0; f < 4; f++) {
        expect(renderer.renderFrame(frame).ok).toBe(true);
        historyPool.advanceFrame();
      }

      const tapePath = join(tmpRoot, 'hwrt-or-pbr-frame.rhitape');
      const pngPath = join(tmpRoot, 'final-color0.png');
      const capturePromise = kernel.captureRhiFrame({
        frames: 1,
        outputPath: tapePath,
      });
      const liveWitness = renderer.renderWitnessFrame(frame).unwrap();
      const captured = await capturePromise;
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;

      const diskBytes = new Uint8Array(await readFile(tapePath));
      const decoded = decodeTape(diskBytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;

      if (hwrtSupported) {
        expect(usesAccelerationStructures(decoded.value)).toBe(true);
      }

      // 1. CLI `rhi.summary`
      const passSummaryRes = await runCliRhiDebugOperation('rhi.summary', {
        artifact: tapePath,
      });
      expect(passSummaryRes.ok).toBe(true);
      if (!passSummaryRes.ok) return;
      expect(passSummaryRes.value.summary.passCount).toBeGreaterThanOrEqual(hwrtSupported ? 7 : 3);

      const finalWorkIndex = findFinalColorWorkIndex(decoded.value, width, height);

      // 2. CLI `rhi.inspect` (automatically routed to native Rust rhi-tape-replayer)
      const inspectRes = await runCliRhiDebugOperation('rhi.inspect', {
        artifact: tapePath,
        workIndex: finalWorkIndex,
        fields: ['pipeline', 'bindings', 'outputs'],
      });
      expect(inspectRes.ok).toBe(true);

      // 3. CLI `rhi.read` (reads final `color0` output and writes PNG)
      const readRes = await runCliRhiDebugOperation('rhi.read', {
        artifact: tapePath,
        reads: [
          {
            workIndex: finalWorkIndex,
            output: 'color0',
            image: { png: pngPath },
          },
        ],
      });
      expect(readRes.ok).toBe(true);
      if (readRes.ok) {
        expect(readRes.value.reads[0]?.ok).toBe(true);
        const pngStat = await stat(pngPath);
        expect(pngStat.size).toBeGreaterThan(100);
      }

      // 4. Direct `openNativeRhiReplaySession` pixel equivalence & pass timing
      await verifyNativeReplayPixelsAndTiming(
        diskBytes,
        decoded.value,
        finalWorkIndex,
        liveWitness.image.pixels,
      );

      dynamicGi?.dispose();
      historyPool.dispose();
    } finally {
      sessionRes.value.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
