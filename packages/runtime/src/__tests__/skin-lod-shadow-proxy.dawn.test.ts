// Skinned LOD levels and a low-poly shadow proxy bind the character's joints and
// share its palette; the captured frame shows which geometry each pass submits.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  ANTIALIAS_TAA,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type Renderer,
  ShadowParticipation,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialPass,
  MaterialRootAsset,
  MeshAsset,
} from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';

const SIZE = 128;

/** A vertical skinned column of `rings` x `segments`, every vertex bound to joint 0. */
function column(rings: number, segments: number, radius = 0.3): MeshAsset {
  const count = rings * segments;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const tangent = new Float32Array(count * 4);
  const uv = new Float32Array(count * 2);
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  const indices = new Uint16Array((rings - 1) * segments * 6);
  for (let ring = 0; ring < rings; ring++) {
    const y = -0.5 + ring / (rings - 1);
    for (let s = 0; s < segments; s++) {
      const a = (2 * Math.PI * s) / segments;
      const v = ring * segments + s;
      position.set([radius * Math.cos(a), y, radius * Math.sin(a)], v * 3);
      normal.set([Math.cos(a), 0, Math.sin(a)], v * 3);
      tangent.set([0, 1, 0, 1], v * 4);
      uv.set([s / segments, ring / (rings - 1)], v * 2);
      skinWeight.set([1, 0, 0, 0], v * 4);
      if (ring < rings - 1) {
        const n = ring * segments + ((s + 1) % segments);
        indices.set([v, v + segments, n, n, v + segments, n + segments], v * 6);
      }
    }
  }
  const attributes = { position, normal, tangent, uv, skinIndex, skinWeight };
  return {
    kind: 'mesh',
    attributes,
    indices,
    vertices: packInterleavedVertexAttributes(attributes, count).unwrap().vertices,
    aabb: new Float32Array([-radius, -0.5, -radius, radius, 0.5, radius]),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount: count,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'surface' }],
  };
}

const FULL = column(17, 32);
const LOD1 = column(5, 8);
const PROXY = column(2, 5, 0.32);
const FLOOR_INDICES = 36;

function skinMaterial(): MaterialRootAsset {
  const standard = Materials.standard({ baseColor: [0.1, 0.3, 0.9, 1] });
  const skin = (pass: MaterialPass): MaterialPass =>
    pass.program.module === 'forgeax_material::standard'
      ? { ...pass, program: { ...pass.program, module: 'forgeax::pbr-skin' } }
      : pass;
  return { ...standard, passes: (standard.passes ?? []).map(skin) };
}

interface Character {
  readonly world: World;
  readonly joint: EntityHandle;
  readonly jointX: number;
  readonly body: EntityHandle;
}

/**
 * One joint at x = `jointX` drives a 3072-index column with a 192-index LOD level.
 * With `proxy`, a 30-index proxy on render layer 2, which the camera does not draw,
 * binds the same joint and casts a shadow.
 */
function character(options: {
  readonly proxy: boolean;
  readonly castFull: boolean;
  readonly distance: number;
  readonly jointX: number;
}): Character {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const material = assets.create(skinMaterial()).unwrap();
  const floor = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
  const lod1 = assets.create(LOD1).unwrap();
  const full = assets.create({ ...FULL, lods: [{ mesh: lod1, screenSize: 0.3 }] }).unwrap();
  const proxy = assets.create(PROXY).unwrap();
  const ibm = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const skeleton = assets
    .create({
      kind: 'skeleton',
      jointCount: 1,
      inverseBindMatrices: ibm,
      bounds: new Float32Array([-1, -1, -1, 1, 1, 1]),
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { scale: [8, 0.1, 8] } },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [floor] } },
    )
    .unwrap();
  const joint = world
    .spawn({ component: Transform, data: { pos: [options.jointX, 1.5, 0] } })
    .unwrap() as EntityHandle;
  const skinned = (mesh: AssetHandle<'mesh'>, layers: number, cast: boolean) =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material], renderLayers: layers } },
        { component: ShadowParticipation, data: { cast } },
        {
          component: Skin,
          data: { skeleton, joints: new Uint32Array([joint as unknown as number]) },
        },
      )
      .unwrap() as EntityHandle;
  const body = skinned(full, 1, options.castFull);
  if (options.proxy) skinned(proxy, 2, true);
  const distance = options.distance;
  const tilt = -0.35;
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: [0, 1 + distance * Math.sin(-tilt), distance * Math.cos(tilt)],
          quat: [Math.sin(tilt / 2), 0, 0, Math.cos(tilt / 2)],
        },
      },
      {
        component: Camera,
        data: {
          fov: (40 * Math.PI) / 180,
          aspect: 1,
          near: 0.1,
          far: 200,
          cullMask: 1,
          antialias: ANTIALIAS_TAA,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.1, -1, 0.05],
        intensity: 2,
        castShadow: true,
        mapSize: 1024,
        cascadeCount: 1,
        shadowDistance: 60,
      },
    })
    .unwrap();
  return { world, joint, jointX: options.jointX, body };
}

const UNITS = { proxy: PROXY.indices.length, lod: LOD1.indices.length, full: FULL.indices.length };

interface Frame {
  /** Indexed draw counts per render pass label. */
  readonly passes: ReadonlyMap<string, readonly number[]>;
  readonly pixels: Uint8Array;
  readonly bytesPerRow: number;
  readonly skinning: ReturnType<Renderer['inspect']>['skinning'];
}

type Recorder = ReturnType<typeof kernelDeviceRecorder>['recorder'];

/** Draw a few settled frames, then capture the last one and read its picture. */
async function drawCaptured(
  renderer: Renderer,
  recorder: Recorder,
  scene: Character,
): Promise<Frame> {
  const lease = renderer.attach(scene.world);
  if (!lease.ok) throw lease.error;
  try {
    let step = 0;
    const draw = (last: boolean) => {
      // A small drift each frame keeps the skin moving, so the velocity pass draws it.
      step += 1;
      scene.world
        .set(scene.joint, Transform, { pos: [scene.jointX + 0.005 * step, 1.5, 0] } as never)
        .unwrap();
      scene.world.update(1 / 60).unwrap();
      propagateTransforms(scene.world).unwrap();
      return drawReadyFrame(
        renderer,
        { source: lease.value },
        last ? ['final-display'] : undefined,
      );
    };
    for (let frame = 0; frame < 8; frame++) {
      const done = await (await draw(false)).completed;
      if (!done.ok) throw done.error;
    }
    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const frame = await draw(true);
    (await recorder.frameBoundary()).unwrap();
    const observed = await renderer.observe(frame, { include: ['final-display'] });
    if (!observed.ok) throw observed.error;
    const image = observed.value.observations?.find((o) => o.domain === 'final-display');
    if (image === undefined) throw new Error('no final-display picture');
    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    const labels = new Map<string, string>();
    const passes = new Map<string, number[]>();
    for (const event of tape.events) {
      if (event.kind === 'beginRenderPass') {
        const label = event.desc.label ?? '';
        labels.set(event.passHandleId, label);
        if (!passes.has(label)) passes.set(label, []);
      } else if (event.kind === 'drawIndexed') {
        passes.get(labels.get(event.passHandleId) ?? '')?.push(event.indexCount);
      }
    }
    return {
      passes,
      pixels: image.bytes.slice(),
      bytesPerRow: image.metadata.bytesPerRow,
      skinning: renderer.inspect().skinning,
    };
  } finally {
    lease.value.dispose();
  }
}

function draws(frame: Frame, prefix: string): number[] {
  const out: number[] = [];
  for (const [label, counts] of frame.passes) if (label.startsWith(prefix)) out.push(...counts);
  return out;
}

/** Shadowed floor pixels (grey, darker than the lit floor) left and right of the image centre. */
function floorShadow(frame: Frame): { readonly left: number; readonly right: number } {
  let left = 0;
  let right = 0;
  // Rows below the far floor edge, so antialiased edges against the background do not count.
  for (let y = 72; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const o = y * frame.bytesPerRow + x * 4;
      const r = frame.pixels[o] as number;
      const g = frame.pixels[o + 1] as number;
      const b = frame.pixels[o + 2] as number;
      const grey = Math.abs(r - b) < 12 && Math.abs(r - g) < 12;
      if (!grey || r < 20 || r > 170) continue;
      if (x < SIZE / 2) left += 1;
      else right += 1;
    }
  return { left, right };
}

/** Mean x of the blue-dominant character pixels (lit from above, its visible side is dark). */
function characterX(frame: Frame): number {
  let sum = 0;
  let n = 0;
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const o = y * frame.bytesPerRow + x * 4;
      if ((frame.pixels[o + 2] as number) > (frame.pixels[o] as number) + 8) {
        sum += x;
        n += 1;
      }
    }
  return n === 0 ? Number.NaN : sum / n;
}

it('draws skinned LOD levels and a shadow proxy from one shared palette', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(SIZE);
  const recording = kernelDeviceRecorder(
    target.canvas.getContext('webgpu') as unknown as GPUCanvasContext,
  );
  const built = await createKernelCompatRenderer(target.canvas, {
    gpuDeviceObserver: recording.observer,
    renderPlugins: [standard3dBrowserPlugin()],
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  const rec = recording.recorder;
  try {
    // Shadow proxy: the camera draws the column, the shadow pass draws only the proxy.
    const proxy = await drawCaptured(
      renderer,
      rec,
      character({ proxy: true, castFull: false, distance: 3, jointX: 0.6 }),
    );
    const report = JSON.stringify(Object.fromEntries(proxy.passes));
    expect(proxy.skinning, report).toMatchObject({ skinned: 2, palettes: 1 });
    expect(draws(proxy, 'standard-shadow').sort(), report).toEqual(
      [UNITS.proxy, FLOOR_INDICES].sort(),
    );
    expect(draws(proxy, 'standard-forward'), report).toContain(UNITS.full);
    expect(draws(proxy, 'standard-forward'), report).not.toContain(UNITS.proxy);
    const shadow = floorShadow(proxy);
    const none = floorShadow(
      await drawCaptured(
        renderer,
        rec,
        character({ proxy: false, castFull: false, distance: 3, jointX: 0.6 }),
      ),
    );
    const shadowReport = JSON.stringify({ shadow, none });
    // The proxy shadow follows the joint to the right and disappears without the proxy.
    expect(shadow.right, shadowReport).toBeGreaterThan(none.right + 40);
    expect(shadow.right, shadowReport).toBeGreaterThan(4 * shadow.left + 20);

    // Inside the transition band (6 m) a skinned mesh switches levels instead of drawing a
    // dithered pair: its programs have no screen-door coverage.
    const band = await drawCaptured(
      renderer,
      rec,
      character({ proxy: false, castFull: true, distance: 6, jointX: 0 }),
    );
    const skinnedLevels = draws(band, 'standard-forward').filter(
      (count) => count === UNITS.full || count === UNITS.lod,
    );
    expect(skinnedLevels, JSON.stringify(Object.fromEntries(band.passes))).toHaveLength(1);

    // Skinned LOD: at 12 m (screen size 0.15 < 0.3) every pass draws the 192-index level,
    // posed by the joint.
    const atRest = await drawCaptured(
      renderer,
      rec,
      character({ proxy: false, castFull: true, distance: 12, jointX: 0 }),
    );
    const moved = await drawCaptured(
      renderer,
      rec,
      character({ proxy: false, castFull: true, distance: 12, jointX: 1 }),
    );
    const lodReport = JSON.stringify(Object.fromEntries(moved.passes));
    for (const pass of ['standard-forward', 'standard-shadow', 'standard-depth-velocity']) {
      expect(draws(moved, pass), `${pass} ${lodReport}`).toContain(UNITS.lod);
      expect(draws(moved, pass), `${pass} ${lodReport}`).not.toContain(UNITS.full);
    }
    // 1 m at 12 m with a 40 degree field of view is about 14.6 pixels at 128 px.
    const shift = characterX(moved) - characterX(atRest);
    expect(shift, JSON.stringify({ shift })).toBeGreaterThan(11);
    expect(shift, JSON.stringify({ shift })).toBeLessThan(18);
    expect(renderer.inspect().errors ?? []).toEqual([]);
  } finally {
    await renderer.dispose();
    await recording.dispose();
    target.destroy();
  }
});
