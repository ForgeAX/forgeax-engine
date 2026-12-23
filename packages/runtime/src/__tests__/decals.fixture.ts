import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createDecalGeometry,
  createPlaneGeometry,
} from '@forgeax/engine-geometry';
import { halfFloat, mat4 } from '@forgeax/engine-math';
import {
  ANTIALIAS_MSAA,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  ProjectedDecal,
  type Renderer,
} from '@forgeax/engine-render';
import {
  buildFrameModel,
  decodeTape,
  encodeTape,
  openReplay,
  type RecorderAttachment,
  requestReplayBackend,
} from '@forgeax/engine-rhi-debug';
import { ChildOf, propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { assert, expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { compactTape } from './compact-tape.fixture';
import { verifyMeshDecalReplay } from './decals-mesh-replay.fixture';
import { testAssets } from './helpers/runtime-assets';
import { inspectReplayWorks } from './replay-inspections.fixture';

type Save = (name: string, bytes: Uint8Array) => void | Promise<void>;
const json = (data: unknown) => new TextEncoder().encode(JSON.stringify(data, null, 2));
function value<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw r.error;
  return r.value;
}
function patch(pixels: number[], x: number, y: number, radius = 2): [number, number, number] {
  const sum = [0, 0, 0];
  let n = 0;
  for (let py = y - radius; py <= y + radius; py++)
    for (let px = x - radius; px <= x + radius; px++) {
      for (let c = 0; c < 3; c++)
        sum[c] = (sum[c] as number) + (pixels[(py * 128 + px) * 4 + c] as number);
      n++;
    }
  return sum.map((v) => v / n) as [number, number, number];
}
function delta(a: number[], b: number[]) {
  return Math.max(...a.map((v, i) => Math.abs(v - (b[i] as number))));
}
function texture(data: number[]): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: new Uint8Array(data),
  };
}

function expectPackedDecalUpload(capture: Parameters<typeof compactTape>[0]) {
  const tape = decodeTape(capture.bytes).unwrap();
  const projection = buildFrameModel(tape).works.filter((work) =>
    work.pipeline.shaders.some((shader) => shader.source?.includes('struct DecalParams')),
  );
  const parameters = projection.map((work) =>
    work.bindings.find((entry) => entry.groupIndex === 1 && entry.binding === 0),
  );
  expect(parameters.map((binding) => binding?.dynamicOffset)).toEqual([0, 512]);
  const buffer = parameters[0]?.resourceId;
  expect(buffer).toBeDefined();
  expect(parameters[1]?.resourceId).toBe(buffer);
  const writes = tape.events.filter(
    (event) => event.kind === 'writeBuffer' && event.handleId === buffer,
  );
  expect(writes).toMatchObject([{ bufferOffset: 0, size: 1024 }]);
}

async function captureFailedDecalFrame(
  recorder: RecorderAttachment,
  draw: () => Promise<unknown>,
  save: Save,
) {
  const failing = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  try {
    await draw();
  } catch {
    /* Preserve the actual failing work. */
  }
  (await recorder.frameBoundary()).unwrap();
  const captured = await failing;
  if (captured.ok) await save('failure.rhitape', compactTape(captured.value).bytes);
}

function expectDeferredMsaaRejected(
  renderer: Renderer,
  input: Parameters<Renderer['draw']>[0],
  errors: unknown[],
) {
  const before = errors.length;
  const multisampled = renderer.draw(input);
  expect(multisampled.ok).toBe(false);
  if (!multisampled.ok)
    expect(multisampled.error).toMatchObject({
      code: 'device-operation-failed',
      detail: {
        cause: {
          code: 'resource-descriptor-invalid',
          detail: { field: 'camera.antialias', actual: 'msaa' },
        },
      },
    });
  // The deliberate rejection must reach both the draw result and error event.
  // Retain every unrelated event for the journey's final error assertion.
  expect(errors.slice(before)).toEqual(multisampled.ok ? [] : [multisampled.error]);
  if (!multisampled.ok) errors.splice(before, 1);
}

export async function verifyDecals(
  renderer: Renderer,
  recorder: RecorderAttachment,
  save: Save,
  settleFrames = 60,
  renderPath: 'forward' | 'deferred' = 'deferred',
  meshReplay?: Parameters<typeof verifyMeshDecalReplay>[3],
) {
  const world = new World();
  const errors: unknown[] = [];
  const report: unknown[] = [];
  const originalProfile = renderer.inspect().profile;
  value(
    renderer.setProfile({
      ...originalProfile,
      renderPath,
      ambientOcclusion: { enabled: false },
    }),
  );
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const plane = createPlaneGeometry(3.6, 3.6).unwrap();
  const receiverMaterial = testAssets(world)
    .create(Materials.standard({ baseColor: [0.3, 0.3, 0.3, 1], roughness: 0.65 }))
    .unwrap();
  const receiver = world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: testAssets(world).create(plane).unwrap() } },
      { component: MeshRenderer, data: { materials: [receiverMaterial] } },
    )
    .unwrap();
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 4] } },
      {
        component: Camera,
        data: {
          aspect: 1,
          fov: Math.PI / 3,
          near: 0.1,
          far: 20,
          antialias: 0,
          tonemap: 0,
          bloom: 0,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: [0, 0, -1], intensity: 2, castShadow: false },
    })
    .unwrap();
  const red = testAssets(world)
    .create(Materials.decal({ baseColor: [0.8, 0.01, 0.01, 1], roughness: 0.8 }))
    .unwrap();
  const green = testAssets(world)
    .create(Materials.decal({ baseColor: [0.01, 0.8, 0.01, 1], roughness: 0.8 }))
    .unwrap();
  const decal = world
    .spawn(
      { component: Transform, data: { scale: [1.6, 1.6, 0.2] } },
      { component: ProjectedDecal, data: { material: red, opacity: 0, roughnessOpacity: 0 } },
    )
    .unwrap();
  const lease = value(renderer.attach(world));
  const draw = async (observe = false) => {
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();
    return drawReadyFrame(renderer, { source: lease }, observe ? ['linear-hdr'] : undefined);
  };
  let observedGeneration = 0;
  const observe = async (name: string) => {
    const receipt = await draw(true);
    observedGeneration = receipt.graphGeneration;
    const observations = value(
      await renderer.observe(receipt, { include: ['linear-hdr'] }),
    ).observations;
    const hdr = observations?.find((o) => o.domain === 'linear-hdr');
    if (!hdr) throw new Error('missing linear HDR observation');
    const pixels: number[] = [];
    const view = new DataView(hdr.bytes.buffer, hdr.bytes.byteOffset, hdr.bytes.byteLength);
    for (let y = 0; y < 128; y++)
      for (let x = 0; x < 512; x++)
        pixels.push(halfFloat.f16ToF32(view.getUint16(y * hdr.metadata.bytesPerRow + x * 2, true)));
    // Display preview of the actual HDR readback; assertions use unclamped linear samples.
    const rgba = Uint8Array.from(pixels, (value, index) => {
      if (index % 4 === 3) return 255;
      const linear = Math.max(0, Math.min(1, value));
      return Math.round(
        (linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055) * 255,
      );
    });
    await save(`${name}.rgba`, rgba);
    report.push({
      name,
      center: patch(pixels, 64, 64),
      passes: renderer.inspect().perFramePassNames,
    });
    return pixels;
  };
  try {
    for (let i = 0; i < 3; i++) await draw();
    const off = await observe('off');
    expect(renderer.inspect().perFramePassNames.filter((p) => p.startsWith('decal-'))).toEqual([]);
    world.set(decal, ProjectedDecal, { opacity: 1 }).unwrap();
    for (let i = 0; i < settleFrames; i++) await draw();
    // Diagnostic and binding-only captures omit live resource seeds; replayed tapes below keep full seeds.
    const noSeed = { seed: { maxResourceBytes: 0 } } as const;
    const initialCapture = recorder.captureFrame(noSeed);
    (await recorder.frameBoundary()).unwrap();
    const on = await observe('gpu-red');
    const decalGeneration = observedGeneration;
    expect(renderer.inspect({ fields: ['featureGraph'] }).featureGraph?.last.topologyKey).toContain(
      `"${renderPath}Display"`,
    );
    (await recorder.frameBoundary()).unwrap();
    await save('gpu-red.rhitape', compactTape((await initialCapture).unwrap()).bytes);
    expect(patch(on, 64, 64)[0]).toBeGreaterThan(patch(on, 64, 64)[1] * 2);
    expect(delta(patch(on, 24, 64), patch(off, 24, 64))).toBeLessThan(0.002);
    expect(renderer.inspect().perFramePassNames).toContain('decal-project');
    world.set(decal, Transform, { pos: [0, 0, -1] }).unwrap();
    expect(delta(patch(await observe('outside-depth'), 64, 64), patch(off, 64, 64))).toBeLessThan(
      0.002,
    );
    world.set(decal, Transform, { pos: [0, 0, 0], quat: [0, 1, 0, 0] }).unwrap();
    expect(delta(patch(await observe('back-facing'), 64, 64), patch(off, 64, 64))).toBeLessThan(
      0.002,
    );
    world.set(decal, Transform, { quat: [0, 0, 0, 1] }).unwrap();
    expect(observedGeneration).toBe(decalGeneration);
    const occluder = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0.5] } },
        {
          component: MeshFilter,
          data: {
            assetHandle: testAssets(world)
              .create(createBoxGeometry(0.5, 0.5, 0.1).unwrap())
              .unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [receiverMaterial] } },
      )
      .unwrap();
    const occlusionCapture = recorder.captureFrame(noSeed);
    (await recorder.frameBoundary()).unwrap();
    const occluded = await observe('occluded');
    (await recorder.frameBoundary()).unwrap();
    await save('occluded.rhitape', compactTape((await occlusionCapture).unwrap()).bytes);
    expect(delta(patch(occluded, 64, 64), patch(off, 64, 64))).toBeLessThan(0.015);
    world.despawn(occluder).unwrap();
    const second = world
      .spawn(
        { component: Transform, data: { scale: [1.6, 1.6, 0.2] } },
        { component: ProjectedDecal, data: { material: green, order: 1, roughnessOpacity: 0 } },
      )
      .unwrap();
    const overlapCapture = recorder.captureFrame(noSeed);
    (await recorder.frameBoundary()).unwrap();
    const overlap = await observe('overlap-green');
    (await recorder.frameBoundary()).unwrap();
    const overlapTape = (await overlapCapture).unwrap();
    expectPackedDecalUpload(overlapTape);
    await save('overlap.rhitape', compactTape(overlapTape).bytes);
    expect(patch(overlap, 64, 64)[1]).toBeGreaterThan(patch(overlap, 64, 64)[0] * 2);
    const overlapGeneration = observedGeneration;
    world.set(decal, ProjectedDecal, { order: 2 }).unwrap();
    expect(delta(patch(await observe('overlap-red'), 64, 64), patch(on, 64, 64))).toBeLessThan(
      0.005,
    );
    expect(observedGeneration).toBe(overlapGeneration);
    world.despawn(second).unwrap();
    const pattern = testAssets(world)
      .create(texture([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0]))
      .unwrap();
    const textured = testAssets(world)
      .create(Materials.decal({ baseColor: [1, 1, 1, 1], baseColorTexture: pattern }))
      .unwrap();
    world.set(decal, ProjectedDecal, { material: textured }).unwrap();
    const mapped = await observe('gpu-texture');
    expect(patch(mapped, 50, 50)[0]).toBeGreaterThan(patch(mapped, 50, 50)[2] * 2);
    expect(patch(mapped, 77, 50)[1]).toBeGreaterThan(patch(mapped, 77, 50)[0] * 2);
    expect(patch(mapped, 50, 77)[2]).toBeGreaterThan(patch(mapped, 50, 77)[0] * 2);
    const normal = testAssets(world)
      .create(texture(Array(4).fill([230, 128, 255, 255]).flat()))
      .unwrap();
    const surface = testAssets(world)
      .create(Materials.decal({ baseColor: [1, 1, 1, 1], normalTexture: normal, roughness: 0.08 }))
      .unwrap();
    world
      .set(decal, ProjectedDecal, {
        material: surface,
        colorOpacity: 0,
        normalOpacity: 1,
        roughnessOpacity: 0,
      })
      .unwrap();
    const normalOnly = await observe('normal-only');
    expect(delta(patch(normalOnly, 64, 64), patch(off, 64, 64))).toBeGreaterThan(0.025);
    const wetMark = testAssets(world)
      .create(Materials.decal({ roughness: 0.08 }))
      .unwrap();
    world
      .set(decal, ProjectedDecal, {
        material: wetMark,
        colorOpacity: 1,
        normalOpacity: 1,
        roughnessOpacity: 1,
      })
      .unwrap();
    expect(
      delta(patch(await observe('roughness-only'), 64, 64), patch(off, 64, 64)),
    ).toBeGreaterThan(0.025);
    world
      .set(decal, ProjectedDecal, { material: red, colorOpacity: 1, roughnessOpacity: 0 })
      .unwrap();
    const capturePending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const live = await observe('captured');
    (await recorder.frameBoundary()).unwrap();
    const capture = (await capturePending).unwrap();
    await save('decals.rhitape', compactTape(capture).bytes);
    const tape = decodeTape(capture.bytes).unwrap();
    const model = buildFrameModel(tape);
    await save('frame-model.json', json(model));
    const projectWork = model.works.find((w) =>
      w.pipeline.shaders.some((s) => s.source?.includes('struct DecalParams')),
    );
    const applyWork = model.works.find(
      (w) =>
        w.pipeline.shaders.some((s) => s.source?.includes('struct DecalSurfaceOutput')) ||
        w.pipeline.shaders.some((s) => s.source?.includes('struct ScreenParameters')),
    );
    const lighting = model.works
      .filter((w) =>
        w.pipeline.shaders.some(
          (s) =>
            s.entryPoint?.startsWith('fs_standard_deferred') ||
            s.entryPoint === 'fs_forward_screen',
        ),
      )
      .at(-1);
    if (!projectWork || !applyWork) throw new Error('missing decal work in real frame');
    const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
    const replay = (await openReplay(tape, device)).unwrap();
    try {
      // Last HDR writer before tone/output conversion owns the live linear observation.
      const deferredWork =
        lighting ??
        model.works.find((w) => w.pipeline.shaders.some((s) => s.source?.includes('fs_deferred')));
      const hdrWork =
        deferredWork !== undefined && deferredWork.workIndex > applyWork.workIndex
          ? deferredWork
          : applyWork;
      if (!hdrWork) throw new Error('missing deferred lighting work');
      const inspections = await inspectReplayWorks(replay, [projectWork, applyWork, hdrWork]);
      for (const inspected of inspections.slice(0, 2)) {
        expect(inspected.attachment).toBeDefined();
        await save(`work-${inspected.workIndex}.json`, json(inspected));
      }
      const result = inspections[2];
      assert(result, 'missing deferred lighting inspection');
      if (!result.attachment || result.attachment.format !== 'rgba16float')
        throw new Error('missing HDR replay pixels');
      const a = result.attachment;
      const pixels: number[] = [];
      const view = new DataView(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength);
      for (let y = 0; y < 128; y++)
        for (let x = 0; x < 512; x++)
          pixels.push(halfFloat.f16ToF32(view.getUint16(y * 128 * 8 + x * 2, true)));
      const maximum = pixels.reduce((m, v, i) => Math.max(m, Math.abs(v - (live[i] as number))), 0);
      expect(maximum).toBeLessThanOrEqual(0.002);
      report.push({
        digest: capture.digest,
        project: projectWork.workIndex,
        apply: applyWork.workIndex,
        lighting: hdrWork.workIndex,
        maxLiveReplayError: maximum,
        unseededResources: model.unseededResources,
      });
      const changed = encodeTape(
        {
          ...tape,
          events: tape.events.map((event, index) =>
            index === projectWork.eventIndex && event.kind === 'draw'
              ? { ...event, vertexCount: 0 }
              : event,
          ),
        },
        { compression: 'gzip' },
      ).unwrap();
      const falsifier = (await openReplay(decodeTape(changed).unwrap(), device)).unwrap();
      try {
        const inspect = (await falsifier.inspectWork(hdrWork.workIndex, ['pixels'])).unwrap();
        if (!inspect.attachment) throw new Error('missing falsifier pixels');
        expect(Array.from(inspect.attachment.bytes)).not.toEqual(Array.from(a.bytes));
      } finally {
        (await falsifier.dispose()).unwrap();
      }
    } finally {
      (await replay.dispose()).unwrap();
    }
    const activeProfile = renderer.inspect().profile;
    value(renderer.setProfile({ ...activeProfile, renderPath: 'forward' }));
    expect(
      delta(patch(await observe('forward-supported'), 64, 64), patch(on, 64, 64)),
    ).toBeLessThan(0.005);
    world.set(camera, Camera, { antialias: ANTIALIAS_MSAA }).unwrap();
    for (let i = 0; i < settleFrames; i++) await draw();
    expect(delta(patch(await observe('forward-msaa'), 64, 64), patch(on, 64, 64))).toBeLessThan(
      0.005,
    );
    value(renderer.setProfile(activeProfile));
    if (renderPath === 'deferred') {
      expectDeferredMsaaRejected(renderer, { source: lease }, errors);
    }
    world.set(camera, Camera, { antialias: 0 }).unwrap();
    expect(delta(patch(await observe('gpu-recovered'), 64, 64), patch(on, 64, 64))).toBeLessThan(
      0.005,
    );
    world.set(decal, ProjectedDecal, { opacity: 0 }).unwrap();
    const removed = await observe('gpu-removed');
    expect(delta(removed, off)).toBeLessThan(0.002);
    expect(renderer.inspect().perFramePassNames.filter((p) => p.startsWith('decal-'))).toEqual([]);
    const mesh = createDecalGeometry(plane, {
      transform: mat4.fromScaling(mat4.create(), [1.6, 1.6, 0.2]),
    }).unwrap();
    if (!mesh) throw new Error('missing mesh decal');
    const meshPaint = Materials.unlit([1, 1, 1, 1], {
      baseColorTexture: pattern,
      queue: 3000,
      renderState: {
        depthWriteEnabled: false,
        depthCompare: 'less',
        depthBias: -2,
        depthBiasSlopeScale: -2,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      },
    });
    const meshMaterial = testAssets(world).create(meshPaint).unwrap();
    const meshEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent: receiver } },
        { component: MeshFilter, data: { assetHandle: testAssets(world).create(mesh).unwrap() } },
        { component: MeshRenderer, data: { materials: [meshMaterial] } },
      )
      .unwrap();
    for (let i = 0; i < settleFrames; i++) await draw();
    const meshCapture = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const meshPixels = await observe('mesh-texture');
    (await recorder.frameBoundary()).unwrap();
    const meshTape = (await meshCapture).unwrap();
    await save('mesh.rhitape', compactTape(meshTape).bytes);
    await verifyMeshDecalReplay(
      meshTape.bytes,
      meshPixels,
      save,
      meshReplay,
      renderer.inspect().capabilities.backendKind,
    );
    expect(patch(meshPixels, 50, 50)[0]).toBeGreaterThan(patch(meshPixels, 50, 50)[2] * 2);
    expect(patch(meshPixels, 50, 77)[2]).toBeGreaterThan(patch(meshPixels, 50, 77)[0] * 2);
    const firstMeshPass = meshPaint.passes?.[0];
    if (!firstMeshPass) throw new Error('missing mesh material pass');
    const wrongBias = testAssets(world)
      .create({
        ...meshPaint,
        passes: [
          {
            ...firstMeshPass,
            renderState: { ...firstMeshPass.renderState, depthBias: 64, depthBiasSlopeScale: 2 },
          },
        ],
      })
      .unwrap();
    world.set(meshEntity, MeshRenderer, { materials: [wrongBias] }).unwrap();
    const wrongBiasCapture = recorder.captureFrame(noSeed);
    (await recorder.frameBoundary()).unwrap();
    const noBias = await observe('mesh-wrong-bias');
    (await recorder.frameBoundary()).unwrap();
    await save('mesh-wrong-bias.rhitape', compactTape((await wrongBiasCapture).unwrap()).bytes);
    const reds = (pixels: number[]) => pixels.filter((v, i) => i % 4 === 0 && v > 0.7).length;
    expect(reds(noBias)).toBeLessThan(reds(meshPixels) / 2);
    world.set(meshEntity, MeshRenderer, { materials: [meshMaterial] }).unwrap();
    for (const x of [-0.5, 0.5]) {
      world.set(camera, Transform, { pos: [x, 0.2, 4] }).unwrap();
      const image = await observe(`mesh-camera-${x}`);
      expect(image.filter((v, i) => i % 4 === 0 && v > 0.7).length).toBeGreaterThan(50);
    }
    world.set(camera, Transform, { pos: [0, 0, 4] }).unwrap();
    world.set(receiver, Transform, { pos: [0.4, 0.2, 0], scale: [0.8, 1.2, 1] }).unwrap();
    expect(reds(await observe('mesh-rigid-move'))).toBeGreaterThan(50);
    world.despawn(meshEntity).unwrap();
    world.despawn(receiver).unwrap();
    await draw();
    expect(errors, JSON.stringify(errors)).toEqual([]);
    await save('report.json', json(report));
  } catch (error) {
    await captureFailedDecalFrame(recorder, draw, save);
    await save(
      'failure.json',
      json({ error: String(error), errors, report, inspect: renderer.inspect() }),
    );
    throw error;
  } finally {
    unsubscribe();
    lease.dispose();
    value(renderer.setProfile(originalProfile));
  }
}
