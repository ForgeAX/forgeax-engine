// Shared GPU verification fixture for directional shadow topology exclusion
// (non-surface primitives point-list/line-list/line-strip excluded from shadow casting)
// and shadow retention across 60 camera moves plus new-caster redraw.
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { assert, expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';

const SIZE = 96;

function makeCasterMesh(
  topology: 'triangle-list' | 'line-list' | 'line-strip' | 'point-list',
): MeshAsset {
  const base = createBoxGeometry(1.4, 1.4, 1.4).unwrap();
  if (topology === 'triangle-list') return base;
  return {
    ...base,
    submeshes: base.submeshes.map((sub) => ({ ...sub, topology })),
  };
}

function meanRegionLuma(rgba: Uint8Array, x0: number, y0: number, x1: number, y1: number): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * SIZE + x) * 4;
      sum += 0.2126 * (rgba[i] ?? 0) + 0.7152 * (rgba[i + 1] ?? 0) + 0.0722 * (rgba[i + 2] ?? 0);
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

// Overhead camera at (0, 7, 0) looking straight down -Y (fov = 60 deg):
// Ground y = 0 half-extent = 7 * tan(30 deg) ~= 4.04.
// Casters sit at (±1.5, 1.5, -1.0) -> projected around y = 36.
// Light shines along [0, -0.6, 0.8] -> shadows land at (±1.5, 0, +1.0) -> projected around:
//   left shadow:  x in [24..36], y in [54..66]
//   right shadow: x in [60..72], y in [54..66]
const LEFT_SHADOW_BOX = [24, 54, 36, 66] as const;
const RIGHT_SHADOW_BOX = [60, 54, 72, 66] as const;

async function createShadowHarness(
  canvas: unknown,
  shaderManifestUrl: string,
  extraOptions?: Parameters<typeof constructRuntimeRendererHost>[1],
) {
  const constructed = await constructRuntimeRendererHost(canvas, extraOptions, {
    shaderManifestUrl,
  });
  assert(constructed.ok, constructed.ok ? undefined : String(constructed.error));
  const { renderer, assets, device } = constructed.value;
  const errors: unknown[] = [];
  const stop = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const world = new World({ assets });
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 7, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
      {
        component: Camera,
        data: {
          fov: Math.PI / 3,
          aspect: 1,
          near: 0.1,
          far: 60,
          antialias: 0,
          bloom: 0,
          tonemap: TONEMAP_NONE,
          clearColor: [0.05, 0.05, 0.1, 1],
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0, -0.6, 0.8],
        color: [1, 1, 1],
        intensity: 2.0,
        castShadow: true,
        mapSize: 512,
        cascadeCount: 1,
        shadowDistance: 24,
      },
    })
    .unwrap();
  const floorMesh = assets.create(createPlaneGeometry(16, 16).unwrap()).unwrap();
  const floorMat = assets
    .create(Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], roughness: 0.9, metallic: 0 }))
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
      { component: MeshFilter, data: { assetHandle: floorMesh } },
      { component: MeshRenderer, data: { materials: [floorMat] } },
    )
    .unwrap();
  const casterMat = assets
    .create(Materials.standard({ baseColor: [0.25, 0.25, 0.25, 1], roughness: 0.8, metallic: 0 }))
    .unwrap();
  const lease = renderer.attach(world);
  assert(lease.ok);

  const observeRgba = async (): Promise<Uint8Array> => {
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();
    await drawReadyFrame(renderer, { source: lease.value });
    assert(renderer.requestObservation);
    assert(renderer.requestObservation(['final-display']).ok);
    const drawn = renderer.draw({ source: lease.value });
    assert(drawn.ok);
    assert((await drawn.value.completed).ok);
    const observed = await renderer.observe(drawn.value, { include: ['final-display'] });
    assert(observed.ok);
    const image = observed.value.observations?.find((o) => o.domain === 'final-display');
    assert(image);
    const rgba = new Uint8Array(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
      rgba.set(
        image.bytes.subarray(
          y * image.metadata.bytesPerRow,
          y * image.metadata.bytesPerRow + SIZE * 4,
        ),
        y * SIZE * 4,
      );
    }
    return rgba;
  };

  return {
    renderer,
    assets,
    device,
    world,
    camera,
    casterMat,
    lease: lease.value,
    errors,
    observeRgba,
    async dispose() {
      stop();
      await renderer.dispose();
    },
  };
}

export async function runManagedShadowTopologyCheck(
  canvas: unknown,
  shaderManifestUrl: string,
  extraOptions?: Parameters<typeof constructRuntimeRendererHost>[1],
): Promise<void> {
  const h = await createShadowHarness(canvas, shaderManifestUrl, extraOptions);
  try {
    const baseline = await h.observeRgba();
    const leftBase = meanRegionLuma(baseline, ...LEFT_SHADOW_BOX);
    const rightBase = meanRegionLuma(baseline, ...RIGHT_SHADOW_BOX);
    expect(leftBase).toBeGreaterThan(80);
    expect(rightBase).toBeGreaterThan(80);

    const leftMesh = h.assets.create(makeCasterMesh('triangle-list')).unwrap();
    h.world
      .spawn(
        { component: Transform, data: { pos: [-1.5, 1.5, -1.0] } },
        { component: MeshFilter, data: { assetHandle: leftMesh } },
        { component: MeshRenderer, data: { materials: [h.casterMat] } },
      )
      .unwrap();

    const rightMesh = h.assets.create(makeCasterMesh('point-list')).unwrap();
    h.world
      .spawn(
        { component: Transform, data: { pos: [1.5, 1.5, -1.0] } },
        { component: MeshFilter, data: { assetHandle: rightMesh } },
        { component: MeshRenderer, data: { materials: [h.casterMat] } },
      )
      .unwrap();

    for (const topology of ['point-list', 'line-list', 'line-strip'] as const) {
      h.assets.replace(rightMesh, makeCasterMesh(topology)).unwrap();
      const pixels = await h.observeRgba();
      const leftShadow = meanRegionLuma(pixels, ...LEFT_SHADOW_BOX);
      const rightZone = meanRegionLuma(pixels, ...RIGHT_SHADOW_BOX);
      expect(leftShadow, `left triangle shadow missing during right=${topology}`).toBeLessThan(
        leftBase * 0.65,
      );
      expect(rightZone, `right ${topology} unexpectedly cast a shadow`).toBeGreaterThan(
        rightBase * 0.85,
      );
    }

    h.assets.replace(rightMesh, makeCasterMesh('triangle-list')).unwrap();
    const restored = await h.observeRgba();
    const rightRestored = meanRegionLuma(restored, ...RIGHT_SHADOW_BOX);
    expect(rightRestored, 'restored right triangle-list caster must cast a shadow').toBeLessThan(
      rightBase * 0.65,
    );
    expect(h.errors).toEqual([]);
  } finally {
    await h.dispose();
  }
}

export async function runManagedShadowCameraRetentionCheck(
  canvas: unknown,
  shaderManifestUrl: string,
  extraOptions?: Parameters<typeof constructRuntimeRendererHost>[1],
): Promise<void> {
  const h = await createShadowHarness(canvas, shaderManifestUrl, extraOptions);
  try {
    const baseline = await h.observeRgba();
    const leftBase = meanRegionLuma(baseline, ...LEFT_SHADOW_BOX);
    const rightBase = meanRegionLuma(baseline, ...RIGHT_SHADOW_BOX);
    expect(leftBase).toBeGreaterThan(80);

    const leftMesh = h.assets.create(makeCasterMesh('triangle-list')).unwrap();
    h.world
      .spawn(
        { component: Transform, data: { pos: [-1.5, 1.5, -1.0] } },
        { component: MeshFilter, data: { assetHandle: leftMesh } },
        { component: MeshRenderer, data: { materials: [h.casterMat] } },
      )
      .unwrap();

    const initial = await h.observeRgba();
    expect(meanRegionLuma(initial, ...LEFT_SHADOW_BOX)).toBeLessThan(leftBase * 0.65);
    expect(meanRegionLuma(initial, ...RIGHT_SHADOW_BOX)).toBeGreaterThan(rightBase * 0.85);

    for (let frame = 0; frame < 60; frame++) {
      const dx = Math.sin(frame * 0.2) * 0.08;
      h.world
        .set(h.camera, Transform, {
          pos: [dx, 7, 0],
          quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
        })
        .unwrap();
      h.world.update(1 / 60).unwrap();
      propagateTransforms(h.world).unwrap();
      const drawn = h.renderer.draw({ source: h.lease });
      assert(drawn.ok);
      assert((await drawn.value.completed).ok);
    }

    h.world
      .set(h.camera, Transform, { pos: [0, 7, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] })
      .unwrap();
    const afterMoves = await h.observeRgba();
    expect(meanRegionLuma(afterMoves, ...LEFT_SHADOW_BOX)).toBeLessThan(leftBase * 0.65);
    expect(meanRegionLuma(afterMoves, ...RIGHT_SHADOW_BOX)).toBeGreaterThan(rightBase * 0.85);

    const rightMesh = h.assets.create(makeCasterMesh('triangle-list')).unwrap();
    h.world
      .spawn(
        { component: Transform, data: { pos: [1.5, 1.5, -1.0] } },
        { component: MeshFilter, data: { assetHandle: rightMesh } },
        { component: MeshRenderer, data: { materials: [h.casterMat] } },
      )
      .unwrap();
    const afterSpawn = await h.observeRgba();
    expect(meanRegionLuma(afterSpawn, ...LEFT_SHADOW_BOX)).toBeLessThan(leftBase * 0.65);
    expect(meanRegionLuma(afterSpawn, ...RIGHT_SHADOW_BOX)).toBeLessThan(rightBase * 0.65);
    expect(h.errors).toEqual([]);
  } finally {
    await h.dispose();
  }
}

export const MANAGED_SHADOW_CANVAS_SIZE = SIZE;
