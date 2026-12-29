import { World } from '@forgeax/engine-ecs';
import {
  deriveVertexCount,
  deriveVertexLayoutProjection,
  interleaveStaticMeshVertexStreams,
  meshFromInterleaved,
  projectStaticMeshVertexStreams,
  type Vec2Point,
  type Vec3Point,
} from '@forgeax/engine-geometry';

function pushBoxPart(
  verts: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
) {
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const faces: ReadonlyArray<{ n: Vec3Point; p: readonly Vec3Point[] }> = [
    {
      n: [0, 0, 1],
      p: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      n: [0, 0, -1],
      p: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    {
      n: [1, 0, 0],
      p: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    {
      n: [-1, 0, 0],
      p: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, 1, 0],
      p: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, -1, 0],
      p: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
  ];
  for (const f of faces) {
    const base = verts.length / 8;
    const uvs = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ] as const;
    f.p.forEach((pt, idx) => {
      const uv = uvs[idx] as readonly [number, number];
      verts.push(cx + pt[0], cy + pt[1], cz + pt[2], f.n[0], f.n[1], f.n[2], uv[0], uv[1]);
    });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

function buildFrameFixture(
  depth: number,
  holeHalf: number,
  withConcave = false,
  withBevel = false,
): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  const h = withBevel ? holeHalf + 0.08 : holeHalf;
  if (withConcave) {
    // Two rectangular holes in a U-notched outer plate composed from disjoint slabs.
    pushBoxPart(verts, indices, 0, -1.35, 0, 3.0, 0.3, depth);
    pushBoxPart(verts, indices, -1.35, 0.15, 0, 0.3, 2.7, depth);
    pushBoxPart(verts, indices, 1.35, 0.15, 0, 0.3, 2.7, depth);
    pushBoxPart(verts, indices, -0.5, -0.85, 0, 0.4, 0.7, depth);
    pushBoxPart(verts, indices, 0.5, -0.85, 0, 0.4, 0.7, depth);
    pushBoxPart(verts, indices, 0, -0.1, 0, 2.4, 0.8, depth);
  } else {
    const outer = 1.5;
    const band = outer - h;
    pushBoxPart(verts, indices, 0, -(h + band / 2), 0, outer * 2, band, depth);
    pushBoxPart(verts, indices, 0, h + band / 2, 0, outer * 2, band, depth);
    pushBoxPart(verts, indices, -(h + band / 2), 0, 0, band, h * 2, depth);
    pushBoxPart(verts, indices, h + band / 2, 0, 0, band, h * 2, depth);
    if (withBevel) {
      pushBoxPart(verts, indices, 0, -(h - 0.04), 0, h * 2, 0.08, depth * 0.7);
      pushBoxPart(verts, indices, 0, h - 0.04, 0, h * 2, 0.08, depth * 0.7);
    }
  }
  return meshFromInterleaved(new Float32Array(verts), new Uint32Array(indices)).unwrap();
}

function buildSolidFixture(depth: number): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  pushBoxPart(verts, indices, 0, 0, 0, 3.0, 3.0, depth);
  return meshFromInterleaved(new Float32Array(verts), new Uint32Array(indices)).unwrap();
}

function normalizeVec3(v: Vec3Point): Vec3Point {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function crossVec3(a: Vec3Point, b: Vec3Point): Vec3Point {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function buildSweepFrames(
  path: readonly Vec3Point[],
): { pos: Vec3Point; r: Vec3Point; u: Vec3Point }[] {
  const frames: { pos: Vec3Point; r: Vec3Point; u: Vec3Point }[] = [];
  let prevR: Vec3Point = [1, 0, 0];
  for (let i = 0; i < path.length; i++) {
    const pos = path[i] as Vec3Point;
    const prev = path[Math.max(0, i - 1)] as Vec3Point;
    const next = path[Math.min(path.length - 1, i + 1)] as Vec3Point;
    const t = normalizeVec3([next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]]);
    let r: Vec3Point;
    if (i === 0) {
      const ref: Vec3Point = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      r = normalizeVec3(crossVec3(ref, t));
    } else {
      const d = prevR[0] * t[0] + prevR[1] * t[1] + prevR[2] * t[2];
      r = normalizeVec3([prevR[0] - d * t[0], prevR[1] - d * t[1], prevR[2] - d * t[2]]);
    }
    const u = normalizeVec3(crossVec3(t, r));
    prevR = r;
    frames.push({ pos, r, u });
  }
  return frames;
}

function buildSweepFixture(section: readonly Vec2Point[], path: readonly Vec3Point[]): MeshAsset {
  const frames = buildSweepFrames(path);
  const verts: number[] = [];
  const indices: number[] = [];
  const pointAt = (f: { pos: Vec3Point; r: Vec3Point; u: Vec3Point }, p: Vec2Point): Vec3Point => [
    f.pos[0] + p.x * f.r[0] + p.y * f.u[0],
    f.pos[1] + p.x * f.r[1] + p.y * f.u[1],
    f.pos[2] + p.x * f.r[2] + p.y * f.u[2],
  ];
  const normalAt = (
    f: { pos: Vec3Point; r: Vec3Point; u: Vec3Point },
    nx: number,
    ny: number,
  ): Vec3Point =>
    normalizeVec3([
      nx * f.r[0] + ny * f.u[0],
      nx * f.r[1] + ny * f.u[1],
      nx * f.r[2] + ny * f.u[2],
    ]);
  for (let i = 0; i < frames.length - 1; i++) {
    const f0 = frames[i] as { pos: Vec3Point; r: Vec3Point; u: Vec3Point };
    const f1 = frames[i + 1] as { pos: Vec3Point; r: Vec3Point; u: Vec3Point };
    for (let s = 0; s < section.length; s++) {
      const p0 = section[s] as Vec2Point;
      const p1 = section[(s + 1) % section.length] as Vec2Point;
      const ex = p1.x - p0.x;
      const ey = p1.y - p0.y;
      const len = Math.hypot(ex, ey) || 1;
      const n0 = normalAt(f0, ey / len, -ex / len);
      const n1 = normalAt(f1, ey / len, -ex / len);
      const base = verts.length / 8;
      for (const [pt, n, u, v] of [
        [pointAt(f0, p0), n0, s / section.length, i / (frames.length - 1)],
        [pointAt(f0, p1), n0, (s + 1) / section.length, i / (frames.length - 1)],
        [pointAt(f1, p1), n1, (s + 1) / section.length, (i + 1) / (frames.length - 1)],
        [pointAt(f1, p0), n1, s / section.length, (i + 1) / (frames.length - 1)],
      ] as const) {
        verts.push(pt[0], pt[1], pt[2], n[0], n[1], n[2], u, v);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  return meshFromInterleaved(new Float32Array(verts), new Uint32Array(indices)).unwrap();
}

import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type Renderer,
} from '@forgeax/engine-render';
import {
  buildFrameModel,
  decodeTape,
  encodeTape,
  openReplay,
  type RecorderAttachment,
  requestReplayBackend,
  summarizePasses,
  type Tape,
  tapeDigest,
  type WorkEntry,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { expect } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { compactTape } from './compact-tape.fixture';
import { testAssets } from './helpers/runtime-assets';
import { renderValue } from './standard-gbuffer-replay.fixture';

export type ModelingSave = (name: string, bytes: Uint8Array) => void | Promise<void>;
function floats(bytes: Uint8Array, width: number, height: number, stride: number): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: width * height * 4 }, (_, i) =>
    halfFloat.f16ToF32(
      view.getUint16(Math.floor(i / (width * 4)) * stride + (i % (width * 4)) * 2, true),
    ),
  );
}
function verifyCapturedMeshBytes(tape: Tape, geometry: WorkEntry, mesh: MeshAsset) {
  expect(geometry.vertexBuffers.length).toBeGreaterThan(0);
  expect(geometry.indexBuffer).not.toBeNull();
  const vertexBuffer = geometry.vertexBuffers[0];
  if (!vertexBuffer || !geometry.indexBuffer || !mesh.indices)
    throw new Error('missing mesh buffers');
  const streamedLayout =
    geometry.vertexBuffers.length > 1 ? deriveVertexLayoutProjection(mesh.attributes) : undefined;
  if (streamedLayout !== undefined) {
    const count = deriveVertexCount(mesh.vertices, streamedLayout);
    const streams =
      count === undefined ? undefined : projectStaticMeshVertexStreams(streamedLayout, count);
    if (streams === undefined) throw new Error('missing projected vertex streams');
    expect(geometry.vertexBuffers).toMatchObject(
      streams.ranges.map((range, slot) => ({
        ...range,
        slot,
        bufferHandleId: vertexBuffer.bufferHandleId,
      })),
    );
  }
  const uploadedBuffers: unknown[] = [];
  for (const [id, expected] of [
    [vertexBuffer.bufferHandleId, mesh.vertices],
    [geometry.indexBuffer.bufferHandleId, mesh.indices],
  ] as const) {
    const resource = tape.bootstrap.find((value) => value.handleId === id);
    expect(resource?.initialData).toHaveLength(1);
    const seed = resource?.initialData[0];
    const blob = tape.blobs.find((value) => value.hash === seed?.hash);
    if (!seed || !blob) throw new Error('missing captured mesh bytes');
    const bytes = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
    const drawCall = geometry.drawCall;
    const isVertex = id === vertexBuffer.bufferHandleId;
    const baseVertex = drawCall?.kind === 'drawIndexed' ? (drawCall.baseVertex ?? 0) : 0;
    const firstIndex = drawCall?.kind === 'drawIndexed' ? (drawCall.firstIndex ?? 0) : 0;
    const indexElementBytes = geometry.indexBuffer.format === 'uint32' ? 4 : 2;
    const sliceOffset = isVertex
      ? (vertexBuffer.offset ?? 0) + baseVertex * 48
      : (geometry.indexBuffer.offset ?? 0) + firstIndex * indexElementBytes;
    const rawCaptured = blob.bytes.subarray(seed.byteOffset, seed.byteOffset + seed.byteLength);
    const capturedBytes =
      rawCaptured.byteLength > bytes.byteLength
        ? rawCaptured.subarray(
            sliceOffset,
            sliceOffset + (isVertex ? bytes.byteLength : expected.length * indexElementBytes),
          )
        : rawCaptured;
    const sourceBytes =
      isVertex && streamedLayout !== undefined
        ? new Uint8Array(
            interleaveStaticMeshVertexStreams(
              new Float32Array(capturedBytes.slice().buffer),
              streamedLayout,
            ).buffer,
          )
        : capturedBytes;
    if (!isVertex && expected instanceof Uint16Array && indexElementBytes === 4) {
      const capU32 = new Uint32Array(sourceBytes.buffer, sourceBytes.byteOffset, expected.length);
      for (let k = 0; k < expected.length; k += 1) {
        expect(capU32[k]).toBe(expected[k]);
      }
    } else {
      expect(equalBytes(sourceBytes, bytes)).toBe(true);
    }
    uploadedBuffers.push({ resourceId: id, bytes: bytes.byteLength, digest: seed.hash });
  }
  return uploadedBuffers;
}

export async function verifyAdvancedModeling(
  renderer: Renderer,
  recorder: RecorderAttachment,
  save: ModelingSave,
  sampleFrames = 60,
) {
  const world = new World(),
    errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const material = testAssets(world)
    .create(Materials.standard({ baseColor: [0.08, 0.45, 0.8, 1], roughness: 0.32, metallic: 0.2 }))
    .unwrap();
  const initial = buildFrameFixture(0.8, 0.65);
  const entity = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, -6] } },
      { component: MeshFilter, data: { assetHandle: testAssets(world).create(initial).unwrap() } },
      { component: MeshRenderer, data: { materials: [material] } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: {} },
      {
        component: Camera,
        data: {
          fov: Math.PI / 3,
          aspect: 1,
          near: 0.1,
          far: 30,
          antialias: 0,
          bloom: 0,
          tonemap: 1,
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: [0.4, -0.6, -1], intensity: 4, castShadow: false },
    })
    .unwrap();
  const lease = renderValue(renderer.attach(world));
  const profile = renderer.inspect().profile;
  renderValue(
    renderer.setProfile({
      ...profile,
      renderPath: 'deferred',
      ambientOcclusion: { enabled: false },
    }),
  );
  const path = Array.from(
    { length: 65 },
    (_, i): Vec3Point => [
      1.2 * Math.sin((i / 64) * Math.PI * 1.5),
      (i / 64 - 0.5) * 2.6,
      0.45 * Math.cos((i / 64) * Math.PI * 1.5),
    ],
  );
  const section: Vec2Point[] = [
    { x: -0.25, y: -0.22 },
    { x: 0.25, y: -0.22 },
    { x: 0.25, y: 0 },
    { x: 0, y: 0 },
    { x: 0, y: 0.22 },
    { x: -0.25, y: 0.22 },
  ];
  const cases = [
    { name: 'holes', mesh: initial, rotation: 0 },
    { name: 'concave-holes', mesh: buildFrameFixture(0.8, 0.65, true, false), rotation: 0.3 },
    { name: 'solid-control', mesh: buildSolidFixture(0.8), rotation: 0 },
    { name: 'bevel', mesh: buildFrameFixture(0.8, 0.65, false, true), rotation: 0.5 },
    { name: 'profile-sweep', mesh: buildSweepFixture(section, path), rotation: 0.35 },
  ];
  const report: unknown[] = [],
    devices: GPUDevice[] = [];
  let holeCenter = 0;
  try {
    for (const item of cases) {
      world
        .set(entity, MeshFilter, { assetHandle: testAssets(world).create(item.mesh).unwrap() })
        .unwrap();
      world
        .set(entity, Transform, {
          quat: [0, Math.sin(item.rotation / 2), 0, Math.cos(item.rotation / 2)],
        })
        .unwrap();
      const draw = async (observation?: readonly 'linear-hdr'[]) => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const receipt = await drawReadyFrame(
          renderer,
          { source: lease, geometryLane: 'direct' },
          observation,
        );
        expect(receipt.presentation, JSON.stringify(receipt.presentationPendingReason)).toBe(
          'ready',
        );
        return receipt;
      };
      const times: number[] = [],
        gpu: number[] = [];
      let gpuStatus = 'unavailable';
      let gpuEvidence: unknown;
      for (let i = 0; i < sampleFrames; i++) {
        const start = performance.now();
        const receipt = await draw();
        if (i >= Math.floor(sampleFrames / 3)) {
          times.push(performance.now() - start);
          const timings = renderValue(
            await renderer.observe(receipt, { include: ['timings'] }),
          ).timings;
          if (timings) {
            gpuStatus = timings.status;
            gpuEvidence = timings;
            if (timings.status === 'complete' || timings.status === 'partial')
              gpu.push(timings.frame.measuredPassNanoseconds / 1e6);
          }
        }
      }
      const pending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      const receipt = await draw(['linear-hdr']);
      (await recorder.frameBoundary()).unwrap();
      const captured = (await pending).unwrap();
      await save(`${item.name}.rhitape`, compactTape(captured).bytes);
      const observed = renderValue(
        await renderer.observe(receipt, { include: ['linear-hdr'] }),
      ).observations?.find((v) => v.domain === 'linear-hdr');
      if (!observed) throw new Error('missing live HDR');
      const width = observed.metadata.width,
        height = observed.metadata.height;
      const live = floats(observed.bytes, width, height, observed.metadata.bytesPerRow);
      await save(`${item.name}.rgba16f`, observed.bytes);
      const tape = decodeTape(captured.bytes).unwrap(),
        model = buildFrameModel(tape);
      const passes = summarizePasses(model);
      const gbufferPass = passes.find((p) => p.label === 'standard-gbuffer');
      const lightingPass =
        passes.find((p) => p.label === 'standard-deferred-lighting') ??
        passes.find((p) => p.label === 'standard-forward-opaque');
      const geometry =
        model.works.find((work) =>
          work.pipeline.shaders.some((shader) => shader.entryPoint === 'fs_gbuffer'),
        ) ??
        (lightingPass !== undefined
          ? model.works.find(
              (work) =>
                work.workIndex >= lightingPass.workRange[0] &&
                work.workIndex <= lightingPass.workRange[1] &&
                work.kind === 'drawIndexed',
            )
          : undefined) ??
        (gbufferPass !== undefined
          ? model.works.find(
              (work) =>
                work.workIndex >= gbufferPass.workRange[0] &&
                work.workIndex <= gbufferPass.workRange[1] &&
                work.kind === 'drawIndexed',
            )
          : undefined);
      const lighting =
        model.works.find((work) =>
          work.pipeline.shaders.some((shader) =>
            shader.entryPoint?.startsWith('fs_standard_deferred'),
          ),
        ) ??
        (lightingPass !== undefined
          ? model.works.findLast(
              (work) =>
                work.workIndex >= lightingPass.workRange[0] &&
                work.workIndex <= lightingPass.workRange[1],
            )
          : undefined);
      if (!geometry || !lighting) throw new Error('missing geometry or lighting work');
      expect(geometry.drawCall).toMatchObject({
        kind: 'drawIndexed',
        indexCount: item.mesh.indices?.length,
      });
      const uploadedBuffers = verifyCapturedMeshBytes(tape, geometry, item.mesh);
      const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
      const native = device.gpuDevice;
      devices.push(native);
      const gpuErrors: string[] = [];
      native.addEventListener('uncapturederror', (event) => gpuErrors.push(event.error.message));
      native.pushErrorScope('validation');
      const replay = (await openReplay(tape, device)).unwrap();
      let delta = 0;
      try {
        // The model already identifies the geometry event. Its unconsumed
        // attachment added a separate prefix replay before the lighting oracle.
        const read = (await replay.inspectWork(lighting.workIndex, ['pixels'])).unwrap().attachment;
        if (!read) throw new Error('missing replay pixels');
        const replayValues = floats(read.bytes, width, height, width * 8);
        delta = live.reduce(
          (max, v, i) => Math.max(max, Math.abs(v - (replayValues[i] as number))),
          0,
        );
        expect(delta).toBeLessThanOrEqual(0.05);
        await save(`${item.name}-replay.rgba16f`, read.bytes);
      } finally {
        (await replay.dispose()).unwrap();
      }
      expect(await native.popErrorScope()).toBeNull();
      expect(gpuErrors).toEqual([]);
      const center = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
      const luminance =
        (live[center] as number) + (live[center + 1] as number) + (live[center + 2] as number);
      const occupied = live.filter((v, i) => i % 4 === 0 && v > 0.005).length;
      expect(occupied).toBeGreaterThan(width * height * 0.01);
      if (item.name === 'holes') {
        holeCenter = luminance;
        expect(luminance).toBeLessThan(0.005);
      }
      if (item.name === 'solid-control') expect(luminance - holeCenter).toBeGreaterThan(0.1);
      // A separately encoded missing-draw tape must lose the visible geometry.
      const missing = encodeTape(
        {
          ...tape,
          events: tape.events.map((event, i) =>
            i === geometry.eventIndex && event.kind === 'drawIndexed'
              ? { ...event, indexCount: 0 }
              : event,
          ),
        },
        { compression: 'gzip' },
      ).unwrap();
      const bad = (await openReplay(decodeTape(missing).unwrap(), device)).unwrap();
      let falsifierDelta = 0;
      try {
        const read = (await bad.inspectWork(lighting.workIndex, ['pixels'])).unwrap().attachment;
        if (!read) throw new Error('missing falsifier pixels');
        const values = floats(read.bytes, width, height, width * 8);
        falsifierDelta = live.reduce(
          (max, v, i) => Math.max(max, Math.abs(v - (values[i] as number))),
          0,
        );
        expect(falsifierDelta).toBeGreaterThan(0.1);
      } finally {
        (await bad.dispose()).unwrap();
      }
      expect(gpuErrors).toEqual([]);
      times.sort((a, b) => a - b);
      gpu.sort((a, b) => a - b);
      report.push({
        name: item.name,
        width,
        height,
        completedFrames: 61,
        vertices: item.mesh.vertices.length / 12,
        triangles: (item.mesh.indices?.length ?? 0) / 3,
        tapeDigest: tapeDigest(captured.bytes),
        tapeBytes: captured.bytes.length,
        workIndex: geometry.workIndex,
        eventIndex: geometry.eventIndex,
        pipeline: geometry.pipeline.descriptor,
        vertexBuffers: geometry.vertexBuffers,
        indexBuffer: geometry.indexBuffer,
        unseededResources: model.unseededResources,
        liveReplayMaxDelta: delta,
        missingDrawMaxDelta: falsifierDelta,
        occupiedPixels: occupied,
        completedFrameCpuMs: { median: times[20], p95: times[38] },
        gpuErrors,
        uploadedBuffers,
        measuredGpuPassMs: {
          status: gpuStatus,
          lastObservation: gpuEvidence,
          samples: gpu.length,
          median: gpu[Math.floor(gpu.length / 2)],
          p95: gpu[Math.floor(gpu.length * 0.95)],
        },
      });
      await save(
        'report.json',
        new TextEncoder().encode(
          JSON.stringify({ backend: renderer.inspect().capabilities, cases: report }, null, 2),
        ),
      );
    }
    expect(errors).toEqual([]);
  } finally {
    unsubscribe();
    renderValue(renderer.setProfile(profile));
    lease.dispose();
    for (const device of devices) device.destroy();
  }
}
