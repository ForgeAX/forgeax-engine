// End-to-end split-worker RenderPublication round-trip tests covering:
// 1. Cloth / Flesh component replication into the Render Worker World (RENDER_WORLD_COMPONENTS).
// 2. DebugLines (e.g. PhysicsDebugLines) transport across createRenderPublisher -> encode -> decode -> applyReceivedScene.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { bakeClothSurface, bakeFlesh, createMeshBuilder } from '@forgeax/engine-geometry';
import {
  Camera,
  LOCAL_EXPOSURE_INHERIT,
  LocalExposure,
  Materials,
  MeshFilter,
  MeshRenderer,
  Outline,
} from '@forgeax/engine-render';
import {
  Cloth,
  DEBUG_LINE_VERTEX_FLOATS,
  type DebugLineLayers,
  DebugLines,
  debugLines,
  Flesh,
  GlobalTransform,
  Transform,
} from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createReceivedAssetTable } from '../received-asset-table';
import {
  applyReceivedScene,
  createReceivedCameraTargets,
  createReceivedReplica,
} from '../received-scene';
import { createRenderPublisher, decodeRenderPublication, renderPublicationBytes } from '../record';
import { RENDER_WORLD_COMPONENTS } from '../render-world-components';

function makeClothFixture() {
  const rest = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const triangles = [0, 1, 2, 0, 2, 3];
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.from(rest),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.from(triangles),
  })
    .build()
    .unwrap();
  return { mesh, rest, binding: bakeClothSurface('cloth-pub', mesh, rest, triangles).unwrap() };
}

function makeFleshFixture() {
  const rest = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.of(0.25, 0.25, 0.25, 1, 0, 0, 0, 1, 0),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.of(0, 1, 2),
  })
    .build()
    .unwrap();
  return { mesh, rest, binding: bakeFlesh('flesh-pub', mesh, rest, [0, 1, 2, 3]).unwrap() };
}

function createSplitWorkerHarness() {
  const srcAssets = new AssetRegistry();
  const srcWorld = new World({ assets: srcAssets });
  const dstAssets = new AssetRegistry();
  const dstWorld = new World({ assets: dstAssets });
  for (const c of [
    Transform,
    GlobalTransform,
    Cloth,
    Flesh,
    MeshFilter,
    MeshRenderer,
    Camera,
    LocalExposure,
    Outline,
  ]) {
    srcWorld.components.register(c);
    dstWorld.components.register(c);
  }
  const publisher = createRenderPublisher(srcWorld, srcAssets, {
    streamId: 1,
    epoch: 1,
  });
  const table = createReceivedAssetTable({
    assets: dstAssets,
    targetSource: () => undefined,
  });
  const targets = createReceivedCameraTargets();
  const replica = createReceivedReplica(dstWorld, targets, (h) => table.handles.get(h));

  const syncFrame = (t: number) => {
    const candidate = publisher.prepare(t, false).unwrap();
    const bytes = renderPublicationBytes(candidate.message);
    const decoded = decodeRenderPublication(candidate.message).unwrap();
    table.accept(decoded).unwrap();
    applyReceivedScene(dstWorld, replica, decoded, () => true).unwrap();
    candidate.accept();
    publisher.recycle(decoded.revision, [candidate.message.record]).unwrap();
    return { candidate, decoded, bytes };
  };

  return {
    srcAssets,
    srcWorld,
    dstAssets,
    dstWorld,
    publisher,
    replica,
    syncFrame,
    dispose() {
      publisher.dispose();
      table.dispose();
      srcAssets.dispose();
      dstAssets.dispose();
    },
  };
}

describe('split-worker RenderPublication for Cloth, Flesh, and DebugLines', () => {
  it('replicates Cloth and Flesh positions, poseRevision, and sequence into the receiver World', () => {
    expect(RENDER_WORLD_COMPONENTS).toContain(Cloth);
    expect(RENDER_WORLD_COMPONENTS).toContain(Flesh);

    const h = createSplitWorkerHarness();
    const clothFix = makeClothFixture();
    const fleshFix = makeFleshFixture();
    const mat = h.srcAssets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const clothMesh = h.srcAssets.create(clothFix.mesh).unwrap();
    const clothAsset = h.srcAssets.create(clothFix.binding).unwrap();
    const clothRev = h.srcAssets.revision(clothAsset).unwrap();
    const fleshMesh = h.srcAssets.create(fleshFix.mesh).unwrap();
    const fleshAsset = h.srcAssets.create(fleshFix.binding).unwrap();
    const fleshRev = h.srcAssets.revision(fleshAsset).unwrap();

    const clothEntity = h.srcWorld
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: clothMesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        {
          component: Cloth,
          data: {
            asset: clothAsset as never,
            positions: Float32Array.from(clothFix.rest),
            poseRevision: clothRev,
            sequence: 1,
          },
        },
      )
      .unwrap();
    const fleshEntity = h.srcWorld
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: fleshMesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        {
          component: Flesh,
          data: {
            asset: fleshAsset as never,
            positions: Float32Array.from(fleshFix.rest),
            poseRevision: fleshRev,
            sequence: 1,
          },
        },
      )
      .unwrap();

    h.syncFrame(0.016);

    const dstClothEntity = h.replica.entity(Number(clothEntity));
    const dstFleshEntity = h.replica.entity(Number(fleshEntity));
    expect(dstClothEntity).toBeDefined();
    expect(dstFleshEntity).toBeDefined();

    const movedCloth = Float32Array.from(clothFix.rest);
    movedCloth[1] = -0.75;
    const movedFlesh = Float32Array.from(fleshFix.rest);
    movedFlesh[4] = 0.6;
    h.srcWorld
      .set(clothEntity, Cloth, { positions: movedCloth, poseRevision: clothRev, sequence: 2 })
      .unwrap();
    h.srcWorld
      .set(fleshEntity, Flesh, { positions: movedFlesh, poseRevision: fleshRev, sequence: 2 })
      .unwrap();

    h.syncFrame(0.032);

    const rxCloth = h.dstWorld.get(dstClothEntity as never, Cloth).unwrap();
    const rxFlesh = h.dstWorld.get(dstFleshEntity as never, Flesh).unwrap();
    expect(rxCloth.sequence).toBe(2);
    expect(rxCloth.positions[1]).toBeCloseTo(-0.75, 5);
    expect(rxFlesh.sequence).toBe(2);
    expect(rxFlesh.positions[4]).toBeCloseTo(0.6, 5);

    h.dispose();
  });

  it('transports DebugLines incrementally across RenderPublication: publish, skip unchanged, update, and clear', () => {
    const h = createSplitWorkerHarness();
    const floatsPerSegment = DEBUG_LINE_VERTEX_FLOATS * 2;

    // Frame 1: publish one debug line segment.
    const segA = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 2, 3, 1, 0, 0, 1]);
    expect(segA.length).toBe(floatsPerSegment);
    debugLines(h.srcWorld).replace('physics', segA, segA.length);
    const f1 = h.syncFrame(0.016);
    expect(f1.decoded.debugLines).toBeDefined();
    expect(f1.decoded.debugLines?.length).toBe(floatsPerSegment);
    expect(f1.bytes.columns).toBeGreaterThanOrEqual(segA.byteLength);

    const dstLayers1 = h.dstWorld.getResource<DebugLineLayers>(DebugLines);
    expect(dstLayers1.floatCount).toBe(floatsPerSegment);
    const composed1 = new Float32Array(dstLayers1.floatCount);
    dstLayers1.compose(composed1);
    expect(Array.from(composed1)).toEqual(Array.from(segA));

    // Frame 2: unchanged DebugLines revision must omit debugLines payload (zero transfer overhead).
    const f2 = h.syncFrame(0.032);
    expect(f2.decoded.debugLines).toBeUndefined();
    expect(h.dstWorld.getResource<DebugLineLayers>(DebugLines).floatCount).toBe(floatsPerSegment);

    // Frame 3: updated DebugLines publishes the new segments.
    const segB = new Float32Array([
      0, 1, 0, 0, 1, 0, 1, 2, 1, 0, 0, 1, 0, 1, 2, 1, 0, 0, 0, 1, 1, 2, 3, 0, 0, 0, 1, 1,
    ]);
    debugLines(h.srcWorld).replace('physics', segB, segB.length);
    const f3 = h.syncFrame(0.048);
    expect(f3.decoded.debugLines?.length).toBe(floatsPerSegment * 2);
    expect(h.dstWorld.getResource<DebugLineLayers>(DebugLines).floatCount).toBe(
      floatsPerSegment * 2,
    );

    // Frame 4: clearing DebugLines emits empty Float32Array(0) and clears receiver World.
    debugLines(h.srcWorld).clear('physics');
    const f4 = h.syncFrame(0.064);
    expect(f4.decoded.debugLines).toBeDefined();
    expect(f4.decoded.debugLines?.length).toBe(0);
    expect(h.dstWorld.getResource<DebugLineLayers>(DebugLines).floatCount).toBe(0);

    // Frame 5: remaining empty must not resend empty buffer.
    const f5 = h.syncFrame(0.08);
    expect(f5.decoded.debugLines).toBeUndefined();

    h.dispose();
  });
});

it('remaps outline targets to replica handles and releases the selection on a later frame', () => {
  const h = createSplitWorkerHarness();
  try {
    h.dstWorld.spawn({ component: Transform, data: {} }).unwrap();
    const mesh = h.srcWorld.spawn({ component: Transform, data: { pos: [0, 0, -1] } }).unwrap();
    const camera = h.srcWorld
      .spawn(
        { component: Camera, data: {} },
        { component: Transform, data: {} },
        { component: Outline, data: { entities: [mesh], width: 1 } },
      )
      .unwrap();
    h.syncFrame(1);
    const dstCamera = h.replica.entity(Number(camera)),
      dstMesh = h.replica.entity(Number(mesh));
    if (dstCamera === undefined || dstMesh === undefined) throw new Error('missing replica');
    expect(dstMesh).not.toBe(mesh);
    const selection = h.dstWorld.get(dstCamera, Outline).unwrap();
    expect(Array.from(selection.entities)).toEqual([dstMesh]);
    h.srcWorld.removeComponent(camera, Outline).unwrap();
    h.syncFrame(2);
    expect(h.dstWorld.hasComponent(dstCamera, Outline)).toBe(false);
  } finally {
    h.dispose();
  }
});

it('replicates camera local exposure settings and removal without resolving quality on the source', () => {
  const h = createSplitWorkerHarness();
  try {
    const camera = h.srcWorld
      .spawn(
        { component: Camera, data: {} },
        { component: Transform, data: {} },
        {
          component: LocalExposure,
          data: {
            highlightContrastScale: LOCAL_EXPOSURE_INHERIT,
            shadowContrastScale: LOCAL_EXPOSURE_INHERIT,
          },
        },
      )
      .unwrap();
    h.syncFrame(1);
    const target = h.replica.entity(Number(camera));
    if (target === undefined) throw new Error('missing camera replica');
    expect(h.dstWorld.get(target, LocalExposure).unwrap()).toMatchObject({
      highlightContrastScale: LOCAL_EXPOSURE_INHERIT,
      shadowContrastScale: LOCAL_EXPOSURE_INHERIT,
    });
    h.srcWorld.set(camera, LocalExposure, { shadowContrastScale: 0.5 }).unwrap();
    h.syncFrame(2);
    expect(h.dstWorld.get(target, LocalExposure).unwrap()).toMatchObject({
      highlightContrastScale: LOCAL_EXPOSURE_INHERIT,
      shadowContrastScale: 0.5,
    });
    h.srcWorld.removeComponent(camera, LocalExposure).unwrap();
    h.syncFrame(3);
    expect(h.dstWorld.hasComponent(target, LocalExposure)).toBe(false);
  } finally {
    h.dispose();
  }
});
