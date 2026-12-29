// Two-joint cylinder along X whose second joint twists about the cylinder axis.
// Influence ramps from the first to the second joint across the middle, so at
// x = 0 both joints weigh 0.5. Linear blending shrinks that ring to radius
// r * |cos(θ / 2)|; dual-quaternion blending keeps radius r.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { mat4 } from '@forgeax/engine-math';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TAA,
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  type Renderer,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MaterialPass, MaterialRootAsset, MeshAsset } from '@forgeax/engine-types';
import { expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { skinnedPositions } from '../picking/current-positions';

export const TWIST_SIZE = 128;
export const TWIST_RADIUS = 0.3;
/** Orthographic half extent in world units; one pixel is 2 * EXTENT / SIZE. */
export const TWIST_EXTENT = 1.2;
const RINGS = 41;
const SEGMENTS = 32;
export const TWIST_VERTICES = RINGS * SEGMENTS;

function cylinder(singleLane?: 0 | 1): MeshAsset {
  const count = TWIST_VERTICES;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const tangent = new Float32Array(count * 4);
  const uv = new Float32Array(count * 2);
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  const indices = new Uint16Array((RINGS - 1) * SEGMENTS * 6);
  for (let ring = 0; ring < RINGS; ring++) {
    const x = -1 + (2 * ring) / (RINGS - 1);
    const weight = Math.min(1, Math.max(0, x + 0.5));
    for (let segment = 0; segment < SEGMENTS; segment++) {
      const angle = (2 * Math.PI * segment) / SEGMENTS;
      const vertex = ring * SEGMENTS + segment;
      const cy = Math.cos(angle),
        cz = Math.sin(angle);
      position.set([x, TWIST_RADIUS * cy, TWIST_RADIUS * cz], vertex * 3);
      normal.set([0, cy, cz], vertex * 3);
      tangent.set([1, 0, 0, 1], vertex * 4);
      uv.set([segment / SEGMENTS, ring / (RINGS - 1)], vertex * 2);
      skinIndex.set([0, 1, 0, 0], vertex * 4);
      skinWeight.set([1 - weight, weight, 0, 0], vertex * 4);
      if (singleLane !== undefined) {
        // The same joint and unit weight in lane 1 exercise the full layout.
        const joint = x >= 0 ? 1 : 0;
        skinIndex.set([joint, joint, 0, 0], vertex * 4);
        skinWeight.set(singleLane === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0], vertex * 4);
      }
      if (ring < RINGS - 1) {
        const next = ring * SEGMENTS + ((segment + 1) % SEGMENTS);
        const offset = (ring * SEGMENTS + segment) * 6;
        indices.set(
          [vertex, next, vertex + SEGMENTS, vertex + SEGMENTS, next, next + SEGMENTS],
          offset,
        );
      }
    }
  }
  const attributes = { position, normal, tangent, uv, skinIndex, skinWeight };
  return {
    kind: 'mesh',
    attributes,
    indices,
    vertices: packInterleavedVertexAttributes(attributes, count).unwrap().vertices,
    aabb: new Float32Array([-1, -TWIST_RADIUS, -TWIST_RADIUS, 1, TWIST_RADIUS, TWIST_RADIUS]),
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

function emissiveSkinMaterial(): MaterialRootAsset {
  const standard = Materials.standard({
    baseColor: [0, 0, 0, 1],
    specular: 0,
    emissive: [1, 1, 1],
    emissiveIntensity: 1,
    renderState: { cullMode: 'none' },
  });
  const skinPass = (pass: MaterialPass): MaterialPass => ({
    ...pass,
    program: {
      ...pass.program,
      module:
        pass.program.module === 'forgeax_material::standard'
          ? 'forgeax::pbr-skin'
          : pass.program.module,
    },
  });
  return { ...standard, passes: (standard.passes ?? []).map(skinPass) };
}

/** Builds the twist scene; `dualQuaternion` selects the blend mode of the one skin. */
export function twistScene(
  dualQuaternion: boolean,
  options: {
    readonly world?: World;
    readonly antialias?: number;
    readonly singleLane?: 0 | 1;
  } = {},
) {
  const world = options.world ?? new World({ assets: new AssetRegistry() });
  const assets = world.assets as AssetRegistry;
  const mesh = cylinder(options.singleLane);
  const base = world.spawn({ component: Transform, data: {} }).unwrap();
  const tip = world.spawn({ component: Transform, data: {} }).unwrap();
  const ibm = new Float32Array(32);
  ibm.set(mat4.identity(mat4.create()));
  ibm.set(mat4.identity(mat4.create()), 16);
  const skeleton = assets
    .create({
      kind: 'skeleton',
      jointCount: 2,
      inverseBindMatrices: ibm,
      jointPaths: ['base', 'tip'],
      bounds: new Float32Array([-2, -2, -2, 2, 2, 2]),
    })
    .unwrap();
  const entity = world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: assets.create(mesh).unwrap() } },
      {
        component: MeshRenderer,
        data: { materials: [assets.create(emissiveSkinMaterial()).unwrap()] },
      },
      {
        component: Skin,
        data: { skeleton, joints: new Uint32Array([base, tip]), dualQuaternion },
      },
    )
    .unwrap();
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      {
        component: Camera,
        data: {
          projection: 1,
          left: -TWIST_EXTENT,
          right: TWIST_EXTENT,
          bottom: -TWIST_EXTENT,
          top: TWIST_EXTENT,
          near: 0.1,
          far: 20,
          aspect: 1,
          antialias: options.antialias ?? ANTIALIAS_NONE,
          tonemap: 1,
          bloom: 0,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  /** Twists the tip joint by `angle` about X; `scale` is the tip joint's local scale. */
  const pose = (angle: number, scale: readonly [number, number, number] = [1, 1, 1]) => {
    world
      .set(tip, Transform, { quat: [Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)], scale })
      .unwrap();
    propagateTransforms(world).unwrap();
  };
  pose(0);
  return { world, assets, mesh, entity: entity as EntityHandle, camera, base, tip, pose };
}

export type TwistScene = ReturnType<typeof twistScene>;

/** CPU-posed vertex positions through the picking palette path. */
export function posedTwist(scene: TwistScene): Float32Array {
  const rest = scene.mesh.attributes.position as Float32Array;
  const posed = skinnedPositions(
    scene.world,
    scene.entity,
    scene.mesh,
    rest,
    new Float32Array(rest.length),
  );
  if (posed === undefined) throw new Error('twist pose unavailable');
  return posed.positions;
}

/** Y extent of the posed middle ring (rest x = 0). */
export function middleRingHeight(scene: TwistScene): number {
  const posed = posedTwist(scene);
  const ring = (RINGS - 1) / 2;
  let min = Infinity,
    max = -Infinity;
  for (let segment = 0; segment < SEGMENTS; segment++) {
    const y = posed[(ring * SEGMENTS + segment) * 3 + 1] as number;
    min = Math.min(min, y);
    max = Math.max(max, y);
  }
  return max - min;
}

/** Height in world units of the lit run in the two pixel columns at x = 0. */
export function silhouetteHeight(bytes: Uint8Array, bytesPerRow: number): number {
  let covered = 0;
  for (const column of [TWIST_SIZE / 2 - 1, TWIST_SIZE / 2]) {
    let rows = 0;
    for (let y = 0; y < TWIST_SIZE; y++) {
      const i = y * bytesPerRow + column * 4;
      if ((bytes[i] ?? 0) + (bytes[i + 1] ?? 0) + (bytes[i + 2] ?? 0) > 3 * 64) rows++;
    }
    covered = Math.max(covered, rows);
  }
  return (covered * 2 * TWIST_EXTENT) / TWIST_SIZE;
}

/** Final display picture of a twist scene and the renderer's skinning facts. */
export interface TwistPicture {
  readonly bytes: Uint8Array;
  readonly bytesPerRow: number;
  readonly skinning: ReturnType<Renderer['inspect']>['skinning'];
}

/** Draws `frames` frames of `scene`, calling `onFrame` first, and observes the last. */
export async function drawTwist(
  renderer: Renderer,
  scene: TwistScene,
  frames = 4,
  onFrame?: (frame: number) => void,
): Promise<TwistPicture> {
  const lease = renderer.attach(scene.world);
  if (!lease.ok) throw lease.error;
  try {
    for (let index = 0; index < frames; index++) {
      onFrame?.(index);
      scene.world.update(1 / 60).unwrap();
      propagateTransforms(scene.world).unwrap();
      const last = index === frames - 1;
      const frame = await drawReadyFrame(
        renderer,
        { source: lease.value },
        last ? ['final-display'] : undefined,
      );
      if (!last) continue;
      const observed = await renderer.observe(frame, { include: ['final-display'] });
      if (!observed.ok) throw observed.error;
      const image = observed.value.observations?.find((o) => o.domain === 'final-display');
      if (image === undefined) throw new Error('no final-display picture');
      return {
        bytes: image.bytes.slice(),
        bytesPerRow: image.metadata.bytesPerRow,
        skinning: renderer.inspect().skinning,
      };
    }
    throw new Error('unreachable');
  } finally {
    lease.value.dispose();
  }
}

const TWIST = (2 * Math.PI) / 3;
/** Two pixels of silhouette height. */
const PIXELS_2 = (4 * TWIST_EXTENT) / TWIST_SIZE;

/**
 * GPU acceptance on one renderer: linear and dual-quaternion silhouettes match
 * the CPU prediction, a non-rigid joint falls back to the linear picture and is
 * reported, and an animated twist under TAA draws the skinned velocity pass.
 */
export async function verifyTwistSkinning(renderer: Renderer) {
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    const linear = twistScene(false);
    linear.pose(TWIST);
    const linearPicture = await drawTwist(renderer, linear);
    const dual = twistScene(true);
    dual.pose(TWIST);
    const dualPicture = await drawTwist(renderer, dual);
    const heights = {
      linear: silhouetteHeight(linearPicture.bytes, linearPicture.bytesPerRow),
      linearCpu: middleRingHeight(linear),
      dual: silhouetteHeight(dualPicture.bytes, dualPicture.bytesPerRow),
      dualCpu: middleRingHeight(dual),
    };
    const report = JSON.stringify(heights);
    expect(Math.abs(heights.linear - heights.linearCpu), report).toBeLessThanOrEqual(PIXELS_2);
    expect(Math.abs(heights.dual - heights.dualCpu), report).toBeLessThanOrEqual(PIXELS_2);
    // The last of the still frames reads, rebuilds and uploads nothing.
    const still = { jointReads: 0, paletteBuilds: 0, uploads: 0 };
    expect(linearPicture.skinning).toEqual({
      skinned: 1,
      palettes: 1,
      dualQuaternion: 0,
      linearFallback: [],
      lastSync: still,
    });
    expect(dualPicture.skinning).toEqual({
      skinned: 1,
      palettes: 1,
      dualQuaternion: 1,
      linearFallback: [],
      lastSync: still,
    });

    const stretchedLinear = twistScene(false);
    stretchedLinear.pose(TWIST, [1, 1.5, 1]);
    const stretchedDual = twistScene(true);
    stretchedDual.pose(TWIST, [1, 1.5, 1]);
    const fallbackLinear = await drawTwist(renderer, stretchedLinear);
    const fallbackDual = await drawTwist(renderer, stretchedDual);
    expect(fallbackDual.bytes.length).toBe(fallbackLinear.bytes.length);
    expect(fallbackDual.bytes.every((byte, i) => byte === fallbackLinear.bytes[i])).toBe(true);
    expect(fallbackDual.skinning).toEqual({
      skinned: 1,
      palettes: 1,
      dualQuaternion: 0,
      linearFallback: [{ entity: Number(stretchedDual.entity), joint: 1 }],
      lastSync: still,
    });

    const temporal = twistScene(true, { antialias: ANTIALIAS_TAA });
    const temporalPicture = await drawTwist(renderer, temporal, 12, (frame) =>
      temporal.pose(TWIST * Math.min(1, (frame + 1) / 8)),
    );
    const temporalHeight = silhouetteHeight(temporalPicture.bytes, temporalPicture.bytesPerRow);
    expect(
      Math.abs(temporalHeight - middleRingHeight(temporal)),
      String(temporalHeight),
    ).toBeLessThanOrEqual(2 * PIXELS_2);
    expect(errors).toEqual([]);
    return { ...heights, temporal: temporalHeight };
  } finally {
    unsubscribe();
  }
}
