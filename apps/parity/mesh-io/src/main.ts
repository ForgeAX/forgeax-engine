import { encodeBase64 } from '@forgeax/engine/types';
import { linearChannelToSrgb } from '@forgeax/engine/types';
import { halfFloat } from '@forgeax/engine/math';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { configureRuntimeAssetCatalog, createRuntimeAssetImportTransport, runtimeBinding } from '@forgeax/apps-shared/asset-runtime-config';
import { AnimationPlayer, AnimationTargetId, animationPlugin, bindAnimationTargets } from '@forgeax/engine-animation';
import { World, createWorldContext } from '@forgeax/engine-ecs';
import {
  deriveVertexCount,
  deriveVertexLayoutProjection,
  interleaveStaticMeshVertexStreams,
  projectStaticMeshVertexStreams,
} from '@forgeax/engine-geometry';

import { Camera, DirectionalLight, Materials, MeshFilter, MeshRenderer, perspective, renderComponentsPlugin } from '@forgeax/engine-render';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  encodeTape,
  openReplay,
  type WorkEntry,
  requestReplayBackend,
} from '@forgeax/engine-rhi-debug';
import { buildKernelVerticesFromMeshAsset } from '@forgeax/engine-render/kernel';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { skinningPlugin } from '@forgeax/engine-geometry/skinning';
import { propagateTransforms, Transform, scenePlugin } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { fixtures } from 'virtual:mesh-io-fixtures';
import { MESH_IO_LOGICAL_FRAMES, meshIoFrameIndices } from './frame-profile';
import './style.css';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';


function value<T>(result:
    | { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown },
): T { if (!result.ok) throw result.error; return result.value; }
function difference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) throw new Error(`readback length mismatch ${a.length}/${b.length}`);
  let changed = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) changed++;
  return changed;
}

// Meshes share pooled GPU pages. A draw addresses its mesh by the bound offset plus the
// base vertex (vertices) and by the bound offset plus the first index (indices).
function drawnVertexStart(draw: WorkEntry): number | undefined {
  const position = draw.vertexBuffers[0];
  if (position === undefined || position.slot !== 0) return undefined;
  const call = draw.drawCall as { readonly baseVertex?: number };
  const descriptor = draw.pipeline.descriptor as
    | { readonly desc?: { readonly vertex?: { readonly buffers?: readonly { readonly arrayStride: number }[] } } }
    | undefined;
  const stride = descriptor?.desc?.vertex?.buffers?.[0]?.arrayStride ?? 0;
  return position.offset + (call.baseVertex ?? 0) * stride;
}

function drawnIndexBytes(draw: WorkEntry, bytes: Uint8Array, byteLength: number): Uint8Array {
  const index = draw.indexBuffer;
  const call = draw.drawCall as { readonly firstIndex?: number };
  const start = (index?.offset ?? 0) + (call.firstIndex ?? 0) * (index?.format === 'uint32' ? 4 : 2);
  return bytes.subarray(start, start + byteLength);
}

function drawnVertexBytes(draw: WorkEntry, page: Uint8Array, byteLength: number): Uint8Array | undefined {
  const start = drawnVertexStart(draw);
  if (start === undefined || start + byteLength > page.length) return undefined;
  return page.subarray(start, start + byteLength);
}

// The renderer draws an imported mesh from the kernel vertex its asset sync uploads: twelve
// floats (a mesh with vertex colors carries them in the tangent lane) plus the skin lanes.
function uploadedVertices(mesh: MeshAsset, draw: WorkEntry): Float32Array {
  return draw.vertexBuffers.length === 1 ? buildKernelVerticesFromMeshAsset(mesh).vertices : mesh.vertices;
}

function matchesImportedVertices(mesh: MeshAsset, draw: WorkEntry, page: Uint8Array): boolean {
  const bindings = draw.vertexBuffers;
  const position = bindings[0];
  const expected = uploadedVertices(mesh, draw);
  const bytes = drawnVertexBytes(draw, page, expected.byteLength);
  if (position === undefined || bytes === undefined) return false;
  const source = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
  if (bindings.length === 1)
    return (position.size ?? bytes.length) >= bytes.length && difference(bytes, source) === 0;

  const layout = deriveVertexLayoutProjection(mesh.attributes);
  const count = deriveVertexCount(mesh.vertices, layout);
  const streams = count === undefined ? undefined : projectStaticMeshVertexStreams(layout, count);
  if (streams === undefined || streams.ranges.length !== bindings.length) return false;
  const rangesMatch = streams.ranges.every(({ offset, size }, slot) => {
    const binding = bindings[slot];
    return (
      binding?.slot === slot &&
      binding.bufferHandleId === position.bufferHandleId &&
      binding.offset === position.offset + offset &&
      (binding.size ?? size) === size
    );
  });
  if (!rangesMatch) return false;
  const rows = interleaveStaticMeshVertexStreams(new Float32Array(bytes.slice().buffer), layout);
  return difference(new Uint8Array(rows.buffer, rows.byteOffset, rows.byteLength), source) === 0;
}

function importedMeshDraws(draws: readonly WorkEntry[]) {
  // A PreDepth draw may bind only position. Retain the widest recorded
  // binding of each imported mesh allocation for the byte comparison.
  const result = new Map<
    string,
    { draw: WorkEntry; index: NonNullable<WorkEntry['indexBuffer']> }
  >();
  for (const draw of draws) {
    const position = draw.vertexBuffers[0];
    if (position === undefined || draw.indexBuffer === null) continue;
    // One entry per mesh allocation: a pooled page holds several meshes.
    const key = `${position.bufferHandleId}@${drawnVertexStart(draw)}`;
    const previous = result.get(key);
    if (previous === undefined || previous.draw.vertexBuffers.length < draw.vertexBuffers.length)
      result.set(key, { draw, index: draw.indexBuffer });
  }
  return result;
}

const files: { name: string; bytes: Uint8Array }[] = [];
const results: unknown[] = [];
const retained = new Set<() => void>();
const save = (name: string, bytes: Uint8Array) => files.push({ name, bytes });
const fileManifest = () => files.map(({ name, bytes }) => ({ name, byteLength: bytes.length }));
Object.assign(window, { meshIoReadFile: (name: string, offset: number) => {
  const file = files.find((entry) => entry.name === name);
  if (file === undefined) throw new Error(`missing evidence ${name}`);
  return encodeBase64(file.bytes.subarray(offset, offset + 1024 * 1024));
} });

// The recorder attaches to the device the renderer's kernel creates.
async function createRecordedRenderer(canvas: HTMLCanvasElement) {
  let attached: Awaited<ReturnType<typeof attachGpuDeviceRecorder>> | undefined;
  const host = value(await createKernelCompatRenderer(canvas, {
    surfaceAlphaMode: 'premultiplied',
    gpuPassTiming: {},
    gpuDeviceObserver: {
      async deviceCreated(device) {
        attached = await attachGpuDeviceRecorder(device, { surface: canvas.getContext('webgpu') as GPUCanvasContext });
      },
    },
    bundler: { ...forgeaxBundlerAdapter(), importTransport: createRuntimeAssetImportTransport(runtimeBinding) },
  }));
  const reported = attached as Awaited<ReturnType<typeof attachGpuDeviceRecorder>> | undefined;
  if (reported === undefined) throw new Error('the renderer reported no GPU device to record');
  return { host, recorder: reported.unwrap() };
}

async function run() {
  const info = (await navigator.gpu.requestAdapter())?.info;
  const hardware = info === undefined ? null : { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description };
  const parameters = new URLSearchParams(location.search);
  const scaleId = parameters.get('scale');
  const onlyId = parameters.get('only');
  const frameIndices = meshIoFrameIndices(scaleId === null && parameters.get('ci-samples') === '1');
  const selectedFixtures = scaleId === null ? fixtures.filter(
          (row) => !row.id.startsWith('scale-') && (onlyId === null || row.id === onlyId),
        ) : fixtures.filter((row) => row.id === scaleId);
  if (selectedFixtures.length === 0) throw new Error('unknown scale fixture');
  for (const fixture of selectedFixtures) {
    const panel = document.createElement('article');
    panel.innerHTML = `<h2>${fixture.label}</h2><canvas width="320" height="240"></canvas><div class="status">Loading Catalog…</div>`;
    document.querySelector('#grid')!.append(panel);
    const canvas = panel.querySelector('canvas')!;
    const { host, recorder } = await createRecordedRenderer(canvas);
    // This driver creates these devices. Preserve the submitted image before
    // retiring the renderer; the gallery must not retain per-scene GPU timing pools.
    const liveNative = value(host.renderer.nativeDevice());
    const retire = () => { host.renderer.dispose(); liveNative.destroy(); retained.delete(retire); };
    retained.add(retire);
    const finish = async (hdrBytes?: Uint8Array) => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const snapshot = document.createElement('canvas');
      snapshot.width = canvas.width; snapshot.height = canvas.height;
      const context = snapshot.getContext('2d')!;
      if (hdrBytes === undefined) context.drawImage(canvas, 0, 0);
      else {
        // The live GPU readback survives presentation/device retirement.
        // Preview conversion matches the downloadable linear-HDR analysis.
        const pixels = context.createImageData(snapshot.width, snapshot.height);
        const words = new DataView(hdrBytes.buffer, hdrBytes.byteOffset, hdrBytes.byteLength);
        for (let i = 0; i < pixels.data.length; i += 4) {
          for (let channel = 0; channel < 3; channel++) {
            const linear = Math.min(1, Math.max(0, halfFloat.f16ToF32(words.getUint16((i + channel) * 2, true))));
            pixels.data[i + channel] = Math.round(linearChannelToSrgb(linear) * 255);
          }
          pixels.data[i + 3] = 255;
        }
        context.putImageData(pixels, 0, 0);
      }
      canvas.replaceWith(snapshot);
      retire();
    };
    const errors: unknown[] = [];
    host.renderer.subscribe((event) => { if (event.kind === 'error') errors.push(event.error); });
    configureRuntimeAssetCatalog(host.assets, runtimeBinding);
    value(host.renderer.setProfile({ ...host.renderer.inspect().profile, renderPath: 'forward', ambientOcclusion: { enabled: false } }));
    const world = new World({ assets: host.assets });
const sceneAssets = world.assets;
if (!(sceneAssets instanceof AssetRegistry)) throw new Error('Scene requires its runtime asset owner');

    await createWorldContext(world,[scenePlugin(),renderComponentsPlugin(),skinningPlugin(),animationPlugin()]);
    if (fixture.sceneGuid === undefined) world.spawn({ component: Transform, data: { pos: [0, 0, 3] } }, { component: Camera, data: { ...perspective({ fov: Math.PI / 4, aspect: 4 / 3 }), antialias: 0, bloom: 0, tonemap: 0 } }).unwrap();
    world.spawn({ component: DirectionalLight, data: { direction: [-0.5, -0.6, -1], intensity: fixture.lightIntensity ?? 3, castShadow: false } }).unwrap();
    const loadStart = performance.now();
    const meshes = [];
    const loadedMeshes: MeshAsset[] = [];
    for (const guid of fixture.guids) {
      const meshHandle = (await host.assets.load(guid, 'mesh')).unwrap();
      const mesh = host.assets.read(meshHandle).unwrap();
      loadedMeshes.push(mesh);
      meshes.push({ guid, vertices: (mesh.attributes.position as Float32Array).length / 3, indices: mesh.indices?.length ?? 0, bounds: Array.from(mesh.aabb ?? []) });
      if (fixture.sceneGuid !== undefined) continue;
      const material = fixture.id === 'svg' ? Materials.unlit([1, 1, 1, 1], { renderState: { cullMode: 'none', depthCompare: 'less-equal' } }) : Materials.standard({ baseColor: [0.16, 0.5, 0.75, 1], roughness: 0.55, metallic: 0.1 });
      const materialHandles = [];
      // Geometry round trips share one authored material. The closure case
      // consumes its source MTL; source glTF materials use their Scene below.
      for (const slot of mesh.materialSlots) materialHandles.push(fixture.id !== 'obj-mtl' || slot.defaultMaterial === undefined ? sceneAssets.create(material).unwrap() : typeof slot.defaultMaterial === 'number' ? slot.defaultMaterial : (await host.assets.load(slot.defaultMaterial, 'material')).unwrap());
      world.spawn(
        { component: Transform, data: fixture.id === 'svg' ? { pos: [-0.5, -0.5, 0], scale: [0.1, 0.1, 0.1] } : { quat: [0.15, 0.2, 0, Math.sqrt(1 - 0.15 ** 2 - 0.2 ** 2)] } },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: materialHandles } },
      ).unwrap();
    }
    const lease = value(host.renderer.attach(world));
    let animationPlayer: import('@forgeax/engine-ecs').EntityHandle | undefined;
    if (fixture.sceneGuid !== undefined) {
      const scene=(await host.assets.load(fixture.sceneGuid, 'scene')).unwrap();
      const anchor=host.assets.instantiate(scene,world).unwrap();
      if (fixture.animationGuid !== undefined) {
        const clip=(await host.assets.load(fixture.animationGuid, 'animation-clip')).unwrap();
        animationPlayer=anchor;world.addComponent(anchor,{component:AnimationPlayer,data:{clips:[clip],times:[0],weights:[1],speeds:[0],paused:true,looping:false}}).unwrap();
        bindAnimationTargets(world,anchor,[...world.query({with:[AnimationTargetId]}).unwrap()].map((row) =>row.entity),
        ).unwrap();
      }
      for (const row of world.query({with:[Camera]}).unwrap()) world.set(row.entity,Camera,{antialias:0,bloom:0,tonemap:0}).unwrap();
    }
    const loadMs = performance.now() - loadStart;
    const request = { source: lease };
    const timings = [];
    const rawTimings: unknown[] = [];
    for (const frame of frameIndices) {
      const time= (2*(frame+ 0.371))/MESH_IO_LOGICAL_FRAMES;
      if (animationPlayer !== undefined) world.set(animationPlayer,AnimationPlayer,{times:[time]}).unwrap();
      world.update(1 / 60).unwrap();
      if (animationPlayer !== undefined) for (const row of world.query({with:[AnimationTargetId,Transform]}).unwrap()) {
        const actual=world.get(row.entity,Transform).unwrap().pos[0]!,expected=.6*(time/2)*(1-time/2);
        if (Math.abs(actual-expected)>1e-5) throw new Error(`cubic cooked pose ${actual}/${expected}`);
        rawTimings.push({poseTime:time,actual,expected,error:Math.abs(actual-expected)});
      } propagateTransforms(world);
      const start = performance.now();
      const submitted = await drawReadyFrame(host.renderer, request);
      const wallMs=performance.now()-start;
      const observation=value(await host.renderer.observe(submitted,{include:['timings']}));
      rawTimings.push({frame,wallMs,observation,resources:host.renderer.inspect().renderGraphResourceAllocation});
      if (frame >= 10) timings.push(wallMs);
    }
    if (scaleId !== null) {
      if (errors.length > 0) throw new Error(JSON.stringify(errors));
      const ordered = [...timings].sort((a, b) => a - b);
      results.push({ id: fixture.id, completedFrames: frameIndices.length, hardware, resolution: [320, 240], loadMs, meshes, rawTimings, frameWallMs: { p50: ordered[Math.ceil(ordered.length * .5) - 1], p95: ordered[Math.ceil(ordered.length * .95) - 1] }, resources: host.renderer.inspect().renderGraphResourceAllocation });
      await finish();
      continue;
    }
    // One live submitted frame is the capture authority. Fresh-device replay is supplementary.
    if (host.renderer.requestObservation === undefined) throw new Error('live HDR observation is unavailable');
    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const submitted = await drawReadyFrame(host.renderer, request, ['linear-hdr']);
    (await recorder.frameBoundary()).unwrap();
    const captured = (await pending).unwrap();
    save(`${fixture.id}/frame.rhitape`, captured.bytes);
    save(`${fixture.id}/timings.json`,new TextEncoder().encode(JSON.stringify(rawTimings)));
    const observations = value(await host.renderer.observe(submitted, { include: ['linear-hdr'] }));
    const live = observations.observations?.find((entry) => entry.domain === 'linear-hdr');
    if (live === undefined) throw new Error('missing live linear HDR readback');
    save(`${fixture.id}/live.rgba16float`, live.bytes);
    const tape = decodeTape(captured.bytes).unwrap();
    const model = buildFrameModel(tape);
    const draws = model.works.filter((work) => work.vertexBuffers.length > 0 && work.attachments !== null);
    if (draws.length === 0) throw new Error('no imported mesh draw in the real tape');
    const selected = draws.at(-1)!;
    const resource = selected.attachments!.colorResolveViewHandleIds[0] ?? selected.attachments!.colorViewHandleIds[0];
    if (resource === undefined) throw new Error('missing drawn scene target');
    const device = (await requestReplayBackend(tape, navigator.gpu)).unwrap();
    const replayNative = device.gpuDevice;
    replayNative.pushErrorScope('validation');
    const replay = (await openReplay(tape, device)).unwrap();
    let replayChangedBytes = -1;
    let inspection: unknown;
    const geometryChecks: unknown[] = [];
    try {
      inspection = (await replay.inspectWork(selected.workIndex, ['pipeline', 'bindings'])).unwrap();
      for (const { draw, index } of importedMeshDraws(draws).values()) {
        const bufferId = draw.vertexBuffers[0]!.bufferHandleId;
        const vertexPage = (await replay.readResourceAtWork(bufferId, draw.workIndex)).unwrap();
        const indexPage = (await replay.readResourceAtWork(index.bufferHandleId, draw.workIndex)).unwrap();
        const match = loadedMeshes.find((mesh) => matchesImportedVertices(mesh, draw, vertexPage.bytes));
        if (match?.indices === undefined) throw new Error(
            `GPU vertex bytes do not match an imported canonical mesh: ${JSON.stringify({
              fixture: fixture.id,
              bindings: draw.vertexBuffers,
              draw: draw.drawCall,
              start: drawnVertexStart(draw),
              pageBytes: vertexPage.bytes.length,
              meshBytes: loadedMeshes.map((mesh) => mesh.vertices.byteLength),
            })}`,
          );
        const vertexRead = { bytes: drawnVertexBytes(draw, vertexPage.bytes, uploadedVertices(match, draw).byteLength)! };
        const indexRead = { bytes: drawnIndexBytes(draw, indexPage.bytes, match.indices.byteLength) };
        const indexDelta = difference(indexRead.bytes, new Uint8Array(match.indices.buffer, match.indices.byteOffset, match.indices.byteLength));
        if (indexDelta !== 0) throw new Error(`GPU index bytes differ from imported mesh: ${indexDelta}`);
        geometryChecks.push({
          workIndex: draw.workIndex,
          vertexBuffer: bufferId,
          vertexBindings: draw.vertexBuffers,
          indexBuffer: index.bufferHandleId,
          vertexBytes: vertexRead.bytes.length,
          indexBytes: indexRead.bytes.length,
          indexFormat: index.format,
          vertexChangedBytes: 0,
          indexChangedBytes: indexDelta,
        });
        save(`${fixture.id}/geometry-${geometryChecks.length}.vertices`, vertexRead.bytes);
        save(`${fixture.id}/geometry-${geometryChecks.length}.indices`, indexRead.bytes);
      }
      if (geometryChecks.length !== loadedMeshes.length) throw new Error('not every imported mesh reached the captured GPU work');
      const read = (await replay.readResourceAtWork(resource, model.works.at(-1)!.workIndex)).unwrap();
      const validation = await replayNative.popErrorScope();
      if (validation !== null) throw new Error(`replay GPU validation: ${validation.message}`);
      replayChangedBytes = difference(read.bytes, live.bytes);
      if (replayChangedBytes !== 0) throw new Error(`live/replay mismatches ${replayChangedBytes} bytes`);
      save(`${fixture.id}/replay.rgba16float`, read.bytes);
    } finally { try { (await replay.dispose()).unwrap(); } finally { replayNative.destroy(); } }
    const removed = new Set(draws.map((work) => work.eventIndex));
    const falsified = encodeTape({ ...tape, events: tape.events.map((event, eventIndex) => {
      if (!removed.has(eventIndex)) return event;
      if (event.kind === 'draw') return { ...event, vertexCount: 0 };
      if (event.kind === 'drawIndexed') return { ...event, indexCount: 0 };
      if (event.kind === 'drawIndexedIndirect' || event.kind === 'drawIndirect') return { kind: 'draw' as const, passHandleId: event.passHandleId, vertexCount: 0, instanceCount: 0, firstVertex: 0, firstInstance: 0 };
      throw new Error(`unhandled raster work ${event.kind}`);
    }) }).unwrap();
    save(`${fixture.id}/missing-draw.rhitape`, falsified);
    const falsifierTape = decodeTape(falsified).unwrap();
    const controlDevice = (await requestReplayBackend(falsifierTape, navigator.gpu)).unwrap();
    const control = (await openReplay(falsifierTape, controlDevice)).unwrap();
    let falsifierChangedBytes = 0;
    const controlNative = controlDevice.gpuDevice;
    controlNative.pushErrorScope('validation');
    try {
      const read = (await control.readResourceAtWork(resource, model.works.at(-1)!.workIndex)).unwrap();
      const validation = await controlNative.popErrorScope();
      if (validation !== null) throw new Error(`falsifier GPU validation: ${validation.message}`);
      falsifierChangedBytes = difference(read.bytes, live.bytes);
      save(`${fixture.id}/missing-draw.rgba16float`, read.bytes);
      if (falsifierChangedBytes < 100) throw new Error(`missing-draw falsifier changed only ${falsifierChangedBytes} bytes`);
    } finally { try { (await control.dispose()).unwrap(); } finally { controlNative.destroy(); } }
    if (errors.length > 0) throw new Error(JSON.stringify(errors));
    const ordered = timings.sort((a, b) => a - b);
    const result = { id: fixture.id, completedFrames: frameIndices.length + 1, hardware, resolution: [320, 240], sampleCount: timings.length, frameWallMs: { p50: ordered[Math.ceil(ordered.length * .5) - 1], p95: ordered[Math.ceil(ordered.length * .95) - 1] }, meshes, geometryChecks, digest: captured.digest, selectedWorkIndex: selected.workIndex, drawCount: draws.length, unseededResources: model.unseededResources, replayChangedBytes, falsifierChangedBytes, errors };
    results.push(result);
    save(`${fixture.id}/inspection.json`, new TextEncoder().encode(JSON.stringify({ result, inspection, work: selected, resources: model.resources }, null, 2)));
    panel.querySelector('.status')!.textContent = `${frameIndices.length + 1} frames · replay Δ=0 · ${draws.length} mesh draws\np50=${ordered[Math.ceil(ordered.length * .5) - 1]?.toFixed(2)} ms · p95=${ordered[47]?.toFixed(2)} ms`;
    await finish(live.bytes);
  }
  return { results, files: fileManifest() };
}

Object.assign(window, { meshIoEvidence: run().then((result) => ({ ok: true, ...result })).catch((error: unknown) => ({ ok: false, results, files: fileManifest(), error: JSON.parse(JSON.stringify(error, (_key, item: unknown) => item instanceof Error ? { ...item, message: item.message, stack: item.stack } : item)) })) });
window.addEventListener('pagehide', () => { for (const retire of retained) retire(); });
