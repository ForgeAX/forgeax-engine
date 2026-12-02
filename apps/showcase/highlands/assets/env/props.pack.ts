import { createMeshBuilder, createPlaneGeometry } from '@forgeax/engine/geometry';
import { generatePackMeshLods } from '@forgeax/engine/import/mesh-lod-generator';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, MaterialAsset, MeshAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { textureFrom } from '@forgeax/engine/modeling';
import { hash2, mix, smoothstep } from './noise.ts';
import { TERRAIN_PACKAGE } from './terrain.pack.ts';

export const PROPS_PACKAGE = definePackageId('019fb7ce-4200-7000-8000-000000000000');
const guid = (key: string) => AssetGuid.derive(PROPS_PACKAGE, key);
const terrainGuid = (key: string) => AssetGuid.format(AssetGuid.derive(TERRAIN_PACKAGE, key));

export const ROCK_VARIANTS = 3;
export const LAKE_SIZE = 340;

type V3 = [number, number, number];
const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** Smooth value noise on a 3D lattice in [-1, 1]. */
function noise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const s = (t: number) => t * t * (3 - 2 * t);
  const fx = s(x - ix);
  const fy = s(y - iy);
  const fz = s(z - iz);
  const at = (i: number, j: number, k: number) => hash2(ix + i + (iz + k) * 57, iy + j + (iz + k) * 131, seed);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const plane = (k: number) => lerp(lerp(at(0, 0, k), at(1, 0, k), fx), lerp(at(0, 1, k), at(1, 1, k), fx), fy);
  return lerp(plane(0), plane(1), fz) * 2 - 1;
}
function fbm3(p: V3, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3(p[0] * f, p[1] * f, p[2] * f, seed + o * 17);
    amp *= 0.5;
    f *= 2.03;
  }
  return sum;
}

interface Buffers {
  position: number[];
  normal: number[];
  uv: number[];
  color: number[];
  indices: number[];
}
const buffers = (): Buffers => ({ position: [], normal: [], uv: [], color: [], indices: [] });
const section = (b: Buffers, materialSlot: number) => ({
  materialSlot,
  attributes: {
    position: Float32Array.from(b.position),
    normal: Float32Array.from(b.normal),
    uv: Float32Array.from(b.uv),
    color: Float32Array.from(b.color),
  },
  indices: b.indices,
});

/** A parametric surface p(u, v) sampled on a grid, with normals from its own partial derivatives. */
function surface(
  b: Buffers,
  nu: number,
  nv: number,
  at: (u: number, v: number) => V3,
  shade: (u: number, v: number, p: V3) => V3,
  flip = false,
): void {
  const base = b.position.length / 3;
  const e = 1e-3;
  for (let j = 0; j <= nv; j++)
    for (let i = 0; i <= nu; i++) {
      const u = i / nu;
      const v = j / nv;
      const p = at(u, v);
      // At a pole one partial derivative vanishes and the cross product is zero. A zero
      // normal turns into NaN in shading, so step off the pole along v and take that normal.
      const normalAt = (uu: number, vv: number): V3 => {
        const du = sub(at(Math.min(1, uu + e), vv), at(Math.max(0, uu - e), vv));
        const dv = sub(at(uu, Math.min(1, vv + e)), at(uu, Math.max(0, vv - e)));
        return cross(dv, du);
      };
      let raw = normalAt(u, v);
      for (let step = 0.02; Math.hypot(raw[0], raw[1], raw[2]) < 1e-9 && step < 0.5; step *= 2)
        raw = normalAt(u, v < 0.5 ? v + step : v - step);
      let n = norm(raw);
      if (flip) n = [-n[0], -n[1], -n[2]];
      b.position.push(...p);
      b.normal.push(...n);
      b.uv.push(u, v);
      b.color.push(...shade(u, v, p), 1);
    }
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const a = base + j * (nu + 1) + i;
      const c = a + nu + 1;
      if (flip) b.indices.push(a, a + 1, c, a + 1, c + 1, c);
      else b.indices.push(a, c, a + 1, a + 1, c, c + 1);
    }
}

function build(sections: ReturnType<typeof section>[], slots: readonly { name: string; material: string }[]): MeshAsset {
  const mesh = createMeshBuilder({
    materialSlots: slots.map((slot) => ({ slotName: slot.name })),
    sections,
  })
    .build()
    .unwrap();
  return {
    ...mesh,
    materialSlots: slots.map((slot) => ({
      slotName: slot.name,
      sourceKey: `highlands:${slot.name}`,
      defaultMaterial: guid(slot.material),
    })),
  };
}

/** A boulder: a sphere pushed out by layered 3D noise, squashed and flattened where it meets the ground. */
function rock(seed: number): MeshAsset {
  const b = buffers();
  const squash: V3 = [1 + hash2(seed, 1) * 0.7, 0.55 + hash2(seed, 2) * 0.45, 1 + hash2(seed, 3) * 0.6];
  const at = (u: number, v: number): V3 => {
    const theta = u * Math.PI * 2;
    const phi = v * Math.PI;
    const d: V3 = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
    const lumps = fbm3([d[0] * 1.3 + seed, d[1] * 1.3, d[2] * 1.3], 4, seed);
    const facets = Math.abs(noise3(d[0] * 3.1, d[1] * 3.1 + seed, d[2] * 3.1, seed + 9));
    const r = 1 + lumps * 0.55 - facets * 0.12;
    const y = Math.max(d[1] * r * squash[1], -0.32);
    return [d[0] * r * squash[0], y, d[2] * r * squash[2]];
  };
  // Darker underside and crevices stand in for occlusion the scene cannot resolve at this scale.
  surface(b, 28, 16, at, (_u, _v, p) => {
    const g = 0.55 + 0.45 * Math.min(1, Math.max(0, (p[1] + 0.3) / 0.9));
    return [g, g, g];
  });
  return build([section(b, 0)], [{ name: 'rock', material: 'material/rock' }]);
}

/** A grass tuft: curved tapering blades fanned around a root, drawn two-sided. */
function grassTuft(seed: number, blades: number): MeshAsset {
  const b = buffers();
  for (let i = 0; i < blades; i++) {
    const yaw = (i / blades) * Math.PI * 2 + hash2(seed, i) * 1.4;
    const h = 0.16 + hash2(seed, 100 + i) * 0.22;
    const bend = 0.16 + hash2(seed, 200 + i) * 0.26;
    const width = 0.012 + hash2(seed, 300 + i) * 0.012;
    const root: V3 = [(hash2(seed, 400 + i) - 0.5) * 0.3, 0, (hash2(seed, 500 + i) - 0.5) * 0.3];
    const side: V3 = [Math.cos(yaw), 0, Math.sin(yaw)];
    const out: V3 = [-Math.sin(yaw), 0, Math.cos(yaw)];
    surface(
      b,
      1,
      3,
      (u, v) => {
        const w = width * (1 - v * 0.92) * (u - 0.5) * 2;
        const forward = bend * v * v;
        return [root[0] + side[0] * w + out[0] * forward, h * v, root[2] + side[2] * w + out[2] * forward];
      },
      (_u, v) => {
        const g = 0.3 + 0.7 * v;
        return [g, g, g * 0.85];
      },
    );
  }
  return build([section(b, 0)], [{ name: 'grass', material: 'material/grass' }]);
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PROPS_PACKAGE,
  name: 'Highlands / Props',
  build: async () => {
    const outputs: Record<string, Asset> = {
      'material/rock': Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: terrainGuid('texture/rock/albedo'),
        normalTexture: terrainGuid('texture/rock/normal'),
        triplanar: { space: 'object', scale: 0.45, sharpness: 4 },
        metallic: 0,
        roughness: 0.82,
      }),
      'material/grass': Materials.standard({
        baseColor: [0.07, 0.15, 0.028, 1],
        metallic: 0,
        roughness: 0.85,
        renderState: { cullMode: 'none' },
      }),
    };
    const requests: Record<string, Parameters<typeof generatePackMeshLods>[2][string]> = {};
    for (let i = 0; i < ROCK_VARIANTS; i++) {
      outputs[`mesh/rock/${i}`] = rock(101 + i * 37);
      requests[`mesh/rock/${i}`] = {
        maxError: 0.05,
        levels: [
          { triangleRatio: 0.3, screenSize: 0.06 },
          { triangleRatio: 0.08, screenSize: 0.015 },
        ],
      };
    }
    outputs['mesh/grass'] = grassTuft(5, 11);
    const lake: MaterialAsset = {
      kind: 'material',
      surface: { model: 'single-layer-medium', module: 'highlands::lake_surface' },
      passes: [{ name: 'color', program: { module: 'forgeax::single-layer-medium' } }],
      parameters: [
        { name: 'roughness', type: 'f32' },
        { name: 'waveStrength', type: 'f32' },
        { name: 'maxDistanceMeters', type: 'f32' },
        { name: 'absorption', type: 'vec3' },
        { name: 'scattering', type: 'vec3' },
      ],
      // Calm morning water: a near mirror (SSR traces the far shore), dark below the surface.
      // Per-metre coefficients: red is absorbed first, so depth turns the bed teal, then dark.
      values: {
        roughness: 0.03,
        // Round 36: 0.18 (was 0.3), a calm morning: the shore mirrors whole.
        waveStrength: 0.18,
        maxDistanceMeters: 300,
        absorption: [0.42, 0.1, 0.06],
        // Round 39: five times the in-scatter (was 0.0015 / 0.005 / 0.006): under the planar
        // mirror of the dark far-shore forest the lake read as an olive mud slab (mean 81 against
        // the concept's 98); a grey-blue body lifts it where the mirror is dark.
        scattering: [0.0075, 0.025, 0.03],
      },
    };
    outputs['material/lake'] = lake;
    const plane = createPlaneGeometry(LAKE_SIZE, LAKE_SIZE, 1, 1);
    if (!plane.ok) return plane;
    outputs['mesh/lake'] = {
      ...plane.value,
      materialSlots: [{ slotName: 'lake', sourceKey: 'highlands:lake', defaultMaterial: guid('material/lake') }],
    };
    const lods = await generatePackMeshLods(PROPS_PACKAGE, outputs, requests);
    return lods.ok ? ok(lods.value.outputs) : lods;
  },
});
