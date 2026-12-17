// Occlusion test acceptance on a real device: each object's verdict is read back and compared
// with the same test computed here from the pyramid the device built.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  OCCLUSION_VERDICT_BASE,
  OCCLUSION_VERDICT_REASONS,
  OCCLUSION_VISIBLE_WGSL,
  TEXTURE_FORMAT_R32_FLOAT,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

type Box = readonly [x: number, y: number, z: number, sx: number, sy: number, sz: number];

// The camera looks down -Z from z = 3. The wall hides what is straight behind it.
const WALL: Box = [0, 0.5, -5, 6, 5, 0.5];
const BOXES: readonly Box[] = [
  WALL,
  [0, 0.5, -10, 1, 1, 1], // behind the wall's centre
  [-2, 1, -12, 1.5, 1, 1], // behind the wall, off centre
  [1.5, -0.5, -9, 0.5, 0.5, 0.5], // behind the wall, small
  [7, 0.5, -10, 1, 1, 1], // beside the wall
  [-7, 0.5, -10, 1, 1, 1], // beside the wall
  [4.9, 0.5, -10, 1, 1, 1], // half behind the wall's edge
  [0, 0.5, -2, 1, 1, 1], // in front of the wall
  [0, 5.5, -10, 1, 1, 1], // above the wall
];
const HIDDEN = [false, true, true, true, false, false, false, false, false];
const SIZE = 128;

async function createScene(
  options: {
    readonly draw: boolean;
    readonly tsr?: boolean;
    readonly cull?: boolean;
    readonly msaa?: boolean;
  } = {
    draw: false,
  },
) {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: new Float32Array([-0.3, -0.75, -0.5]), intensity: 2 },
    })
    .unwrap();
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const mesh = assets.create(box).unwrap();
  const material = assets
    .create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 1, metallic: 0 }))
    .unwrap();
  host.registerMesh({ key: Number(mesh), vertices: box.vertices, indices: box.indices }).unwrap();
  host
    .registerMaterial({
      key: Number(material),
      baseColor: [0.5, 0.5, 0.5, 1],
      roughness: 1,
      metallic: 0,
    })
    .unwrap();
  const entities = BOXES.map(([x, y, z, sx, sy, sz]) =>
    world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([x, y, z]), scale: new Float32Array([sx, sy, sz]) },
        },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap(),
  );
  const eye: [number, number, number] = [0, 0.5, 3];
  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 0.5, -6], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 100 }),
          ...(options.msaa === true ? { antialias: 2 } : {}),
        },
      },
    )
    .unwrap();
  if (options.tsr === true) host.enableTsr({ renderScale: 0.5 }).unwrap();
  const cull = host.enableOcclusionCull({ capacity: 256, draw: options.draw }).unwrap();
  // A scene that only serves as the direct reference of a jittered one holds no test at all.
  if (options.cull === false) host.disableOcclusionCull();
  const pyramid = cull.pyramid;
  let ticket = 9700;
  const frame = async (
    extra: { textureId: number; format: 'r32float' | 'rgba8unorm'; mipLevel?: number }[],
  ) => {
    const first = ++ticket;
    const requests = extra.map((entry) => ({ ...entry, ticketId: ++ticket }));
    host
      .renderWorld(world, {
        width: SIZE,
        height: SIZE,
        readbackTicketId: first,
        extraReadbacks: requests as never,
      })
      .unwrap();
    const picture = (await host.readbackTicket(first)).unwrap().pixels;
    const out: Uint8Array[] = [];
    for (const request of requests)
      out.push((await host.readbackTicket(request.ticketId)).unwrap().pixels);
    return { picture, extra: out };
  };
  /**
   * Renders one frame and returns the verdict per object row, plus the pyramid that frame's
   * test read (the one built by the frame before, which must have shown the same scene).
   */
  const verdicts = async () => {
    const before = pyramid.inspect();
    const mips = before.levels.map((_, mipLevel) => ({
      textureId: Number(before.texture),
      format: 'r32float' as const,
      mipLevel,
    }));
    const inspection = cull.inspect();
    const {
      extra: [verdict, ...levels],
    } = await frame([
      { textureId: Number(inspection.verdictTexture), format: 'rgba8unorm' },
      ...mips,
    ]);
    const byRow = new Map<number, boolean>();
    const whyByRow = new Map<number, string>();
    let tested = 0;
    const texels = verdict as Uint8Array;
    for (let slot = 0; slot < inspection.width * inspection.height; slot++) {
      if (texels[slot * 4 + 3] === 0) continue;
      tested++;
      const row = (texels[slot * 4 + 1] as number) | ((texels[slot * 4 + 2] as number) << 8);
      const red = texels[slot * 4] as number;
      byRow.set(row, red < 128);
      const reason =
        OCCLUSION_VERDICT_REASONS[(texels[slot * 4 + 3] as number) - OCCLUSION_VERDICT_BASE];
      whyByRow.set(row, `${reason ?? texels[slot * 4 + 3]}@level${red & 127}`);
    }
    return {
      tested,
      hidden: BOXES.map((_, row) => byRow.get(row)),
      /** Per row: which exit of the device's test decided it, and the level it read. */
      why: BOXES.map((_, row) => whyByRow.get(row)).join(' '),
      levels: levels.map(
        (pixels, index) =>
          ({
            ...(before.levels[index] as { width: number; height: number }),
            data: new Float32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4).slice(),
          }) as const,
      ),
      viewProj: Float32Array.from(before.viewProj as Float32Array),
    };
  };
  return {
    world,
    camera,
    entities,
    pyramid,
    cull,
    kernel,
    frame,
    verdicts,
    host,
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

/** The shader's test, on the pyramid the device built. */
function hiddenOnCpu(
  [x, y, z, sx, sy, sz]: Box,
  viewProj: Float32Array,
  levels: readonly { width: number; height: number; data: Float32Array }[],
): boolean {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner++) {
    const p = [
      x + (corner & 1 ? 0.5 : -0.5) * sx,
      y + (corner & 2 ? 0.5 : -0.5) * sy,
      z + (corner & 4 ? 0.5 : -0.5) * sz,
    ] as const;
    const clip = [0, 1, 2, 3].map(
      (r) =>
        (viewProj[r] as number) * p[0] +
        (viewProj[4 + r] as number) * p[1] +
        (viewProj[8 + r] as number) * p[2] +
        (viewProj[12 + r] as number),
    ) as [number, number, number, number];
    if (clip[3] <= 1e-4 || clip[2] >= clip[3]) return false;
    for (let axis = 0; axis < 3; axis++) {
      const ndc = (clip[axis] as number) / clip[3];
      lo[axis] = Math.min(lo[axis] as number, ndc);
      hi[axis] = Math.max(hi[axis] as number, ndc);
    }
  }
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const uvLo = [clamp01((lo[0] as number) * 0.5 + 0.5), clamp01(0.5 - (hi[1] as number) * 0.5)];
  const uvHi = [clamp01((hi[0] as number) * 0.5 + 0.5), clamp01(0.5 - (lo[1] as number) * 0.5)];
  const finest = levels[0] as { width: number; height: number };
  const extent = Math.max(
    ((uvHi[0] as number) - (uvLo[0] as number)) * finest.width,
    ((uvHi[1] as number) - (uvLo[1] as number)) * finest.height,
    1,
  );
  const level = levels[Math.min(levels.length - 1, Math.max(0, Math.ceil(Math.log2(extent))))] as {
    width: number;
    height: number;
    data: Float32Array;
  };
  const x0 = Math.min(Math.trunc((uvLo[0] as number) * level.width), level.width - 1);
  const y0 = Math.min(Math.trunc((uvLo[1] as number) * level.height), level.height - 1);
  const x1 = Math.min(Math.trunc((uvHi[0] as number) * level.width), level.width - 1);
  const y1 = Math.min(Math.trunc((uvHi[1] as number) * level.height), level.height - 1);
  if (x1 - x0 > 3 || y1 - y0 > 3) return false;
  let farthest = 1;
  for (let ty = y0; ty <= y1; ty++)
    for (let tx = x0; tx <= x1; tx++)
      farthest = Math.min(farthest, level.data[ty * level.width + tx] as number);
  return (hi[2] as number) < farthest;
}

/** Texels whose colour differs between two pictures. */
function differing(a: Uint8Array, b: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < a.length; i += 4)
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) count++;
  return count;
}

// Copies every texel of every pyramid level into one R32F texture, level after level downwards.
const PROBE_WGSL = /* wgsl */ `
struct Probe { size: vec4<f32> };
@group(0) @binding(0) var<uniform> u: Probe;
@group(0) @binding(1) var t_pyramid: texture_2d<f32>;
@group(0) @binding(2) var t_out: texture_storage_2d<r32float, write>;
@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let width = u32(u.size.x);
  let height = u32(u.size.y);
  let levels = u32(u.size.z);
  if (gid.x >= width * height * levels) { return; }
  let x = i32(gid.x % width);
  let row = i32(gid.x / width);
  let level = row / i32(height);
  let y = row % i32(height);
  var value = -1.0;
  if (u32(level) < textureNumLevels(t_pyramid)) {
    let size = vec2<i32>(textureDimensions(t_pyramid, level));
    value = -2.0;
    if (x < size.x && y < size.y) { value = textureLoad(t_pyramid, vec2<i32>(x, y), level).r; }
  }
  textureStore(t_out, vec2<i32>(x, row), vec4<f32>(value, 0.0, 0.0, 1.0));
}
`;

// Per object row, eight texels: bounds min xyz, bounds max xyz, the nearest depth of the bounds
// under the given view-projection, and the number of rows the bounds buffer holds.
const BOUNDS_PROBE_WGSL = /* wgsl */ `
struct Probe { view_proj: mat4x4<f32>, rows: vec4<f32> };
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds { header: vec4<u32>, rows: array<Aabb> };
@group(0) @binding(0) var<uniform> u: Probe;
@group(0) @binding(1) var<storage, read> s_bounds: Bounds;
@group(0) @binding(2) var t_out: texture_storage_2d<r32float, write>;
@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u32(u.rows.x)) { return; }
  let row = i32(gid.x);
  let box = s_bounds.rows[gid.x];
  var nearest = 1e30;
  for (var corner = 0u; corner < 8u; corner++) {
    let pick = vec3<f32>(f32(corner & 1u), f32((corner >> 1u) & 1u), f32((corner >> 2u) & 1u));
    let clip = u.view_proj * vec4<f32>(mix(box.lo.xyz, box.hi.xyz, pick), 1.0);
    nearest = min(nearest, clip.z / clip.w);
  }
  let values = array<f32, 8>(
    box.lo.x, box.lo.y, box.lo.z, box.hi.x, box.hi.y, box.hi.z, nearest, f32(s_bounds.header.z),
  );
  for (var i = 0; i < 8; i++) {
    textureStore(t_out, vec2<i32>(i, row), vec4<f32>(values[i], 0.0, 0.0, 1.0));
  }
}
`;

// The production test function in a pass of its own. Per row, ten texels: answer, reason,
// level, nearest depth of the bounds, farthest depth loaded, and the texel rectangle.
const REPLICA_WGSL = /* wgsl */ `
struct Cull { view_proj: mat4x4<f32>, verdict: vec4<f32> };
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds { header: vec4<u32>, rows: array<Aabb> };
@group(0) @binding(0) var<uniform> u: Cull;
@group(0) @binding(1) var t_pyramid: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> s_bounds: Bounds;
@group(0) @binding(3) var t_out: texture_storage_2d<r32float, write>;
${OCCLUSION_VISIBLE_WGSL}
@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u32(u.verdict.x)) { return; }
  let answer = visible(s_bounds.rows[gid.x]);
  let values = array<f32, 10>(
    answer, why, read_level, seen_depths.x, seen_depths.y,
    f32(seen_rect.x), f32(seen_rect.y), f32(seen_rect.z), f32(seen_rect.w), 0.0,
  );
  for (var i = 0; i < 10; i++) {
    textureStore(t_out, vec2<i32>(i, i32(gid.x)), vec4<f32>(values[i], 0.0, 0.0, 1.0));
  }
}
`;

describe('occlusion cull [dawn]', () => {
  it('answers the same in a pass that holds only the test function and its inputs', async () => {
    const scene = await createScene();
    const assets = scene.kernel.assets;
    try {
      await scene.frame([]);
      await scene.frame([]);
      const rows = BOXES.length;
      const probe = assets
        .createTexture({
          width: 10,
          height: rows,
          format: TEXTURE_FORMAT_R32_FLOAT,
          usage: 0x01 | 0x04 | 0x08,
          label: 'test.replica',
        })
        .unwrap();
      const shader = assets
        .registerShaderProgram({
          code: REPLICA_WGSL,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: 'test.replica',
        })
        .unwrap();
      const uniform = new Float32Array(20);
      scene.host
        .installKernelFeature({
          name: 'test.replica',
          stage: 'before-opaque',
          enabled: true,
          install(builder) {
            const source = builder.importTexture(
              'test.replica.source',
              { format: 'r32float', mipLevelCount: 14 },
              (frame) => scene.pyramid.texture() ?? frame.defaultWhiteTexture,
            );
            if (!source.ok) return source;
            const out = builder.importTexture(
              'test.replica.out',
              { format: 'r32float' },
              () => probe,
            );
            if (!out.ok) return out;
            let bindings = 0;
            return builder.addComputePass('test.replica', {
              textureReads: [source.value],
              textureWrites: [out.value],
              prepare: (_frame, resources) => {
                uniform.set(scene.pyramid.viewProjection(), 0);
                uniform[16] = rows;
                const slice = resources.writeUniform(new Uint8Array(uniform.buffer));
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, slice.offset, slice.length);
                resources.bindTexture(set, 1, source.value);
                resources.bindSceneBounds(set, 2);
                resources.bindTexture(set, 3, out.value);
                bindings = set.finish();
              },
              encode: (pass) => {
                pass.dispatch(shader, bindings as never, 0, 0, 1);
              },
            });
          },
        })
        .unwrap();
      const { extra } = await scene.frame([{ textureId: Number(probe), format: 'r32float' }]);
      const pixels = extra[0] as Uint8Array;
      const got = new Float32Array(
        pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength),
      );
      const table = BOXES.map((_, row) => {
        const v = Array.from(got.subarray(row * 10, row * 10 + 9));
        return `row ${row}: answer ${v[0]} ${OCCLUSION_VERDICT_REASONS[v[1] as number]} level ${v[2]} nearest ${v[3]} farthest ${v[4]} rect ${v.slice(5).join(',')}`;
      }).join('; ');
      expect(
        BOXES.map((_, row) => got[row * 10] === 0),
        table,
      ).toEqual(HIDDEN);
    } finally {
      scene.dispose();
    }
  });

  it('gives a compute pass the world bounds of every row and their nearest depth', async () => {
    const scene = await createScene();
    const assets = scene.kernel.assets;
    try {
      await scene.frame([]);
      await scene.frame([]);
      const rows = BOXES.length;
      const probe = assets
        .createTexture({
          width: 8,
          height: rows,
          format: TEXTURE_FORMAT_R32_FLOAT,
          usage: 0x01 | 0x04 | 0x08,
          label: 'test.bounds-probe',
        })
        .unwrap();
      const shader = assets
        .registerShaderProgram({
          code: BOUNDS_PROBE_WGSL,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: 'test.bounds-probe',
        })
        .unwrap();
      const uniform = new Float32Array(20);
      scene.host
        .installKernelFeature({
          name: 'test.bounds-probe',
          stage: 'before-opaque',
          enabled: true,
          install(builder) {
            const out = builder.importTexture(
              'test.bounds-probe.out',
              { format: 'r32float' },
              () => probe,
            );
            if (!out.ok) return out;
            let bindings = 0;
            return builder.addComputePass('test.bounds-probe', {
              textureWrites: [out.value],
              prepare: (_frame, resources) => {
                uniform.set(scene.pyramid.viewProjection(), 0);
                uniform[16] = rows;
                const slice = resources.writeUniform(new Uint8Array(uniform.buffer));
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, slice.offset, slice.length);
                resources.bindSceneBounds(set, 1);
                resources.bindTexture(set, 2, out.value);
                bindings = set.finish();
              },
              encode: (pass) => {
                pass.dispatch(shader, bindings as never, 0, 0, 1);
              },
            });
          },
        })
        .unwrap();
      const viewProj = Float32Array.from(scene.pyramid.viewProjection());
      const { extra } = await scene.frame([{ textureId: Number(probe), format: 'r32float' }]);
      const pixels = extra[0] as Uint8Array;
      const got = new Float32Array(
        pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength),
      );
      const report: string[] = [];
      BOXES.forEach(([x, y, z, sx, sy, sz], row) => {
        const lo = [x - sx / 2, y - sy / 2, z - sz / 2];
        const hi = [x + sx / 2, y + sy / 2, z + sz / 2];
        let nearest = Infinity;
        for (let corner = 0; corner < 8; corner++) {
          const p = [0, 1, 2].map((axis) => ((corner >> axis) & 1 ? hi : lo)[axis] as number);
          const clip = [2, 3].map(
            (r) =>
              (viewProj[r] as number) * (p[0] as number) +
              (viewProj[4 + r] as number) * (p[1] as number) +
              (viewProj[8 + r] as number) * (p[2] as number) +
              (viewProj[12 + r] as number),
          ) as [number, number];
          nearest = Math.min(nearest, clip[0] / clip[1]);
        }
        const want = [...lo, ...hi, nearest, rows];
        const have = Array.from(got.subarray(row * 8, row * 8 + 8));
        if (want.some((value, index) => Math.abs(value - (have[index] as number)) > 1e-4))
          report.push(`row ${row}: device ${have.join(',')} expected ${want.join(',')}`);
      });
      expect(report.join('; ')).toBe('');
    } finally {
      scene.dispose();
    }
  });

  it('lets a compute pass at the start of a frame load the depths the pyramid holds', async () => {
    const scene = await createScene();
    const assets = scene.kernel.assets;
    try {
      await scene.frame([]);
      await scene.frame([]);
      const before = scene.pyramid.inspect();
      const levels = before.levels;
      const { width, height } = levels[0] as { width: number; height: number };
      const probe = assets
        .createTexture({
          width,
          height: height * levels.length,
          format: TEXTURE_FORMAT_R32_FLOAT,
          usage: 0x01 | 0x04 | 0x08,
          label: 'test.pyramid-probe',
        })
        .unwrap();
      const shader = assets
        .registerShaderProgram({
          code: PROBE_WGSL,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: 'test.pyramid-probe',
        })
        .unwrap();
      const uniform = new Float32Array([width, height, levels.length, 0]);
      scene.host
        .installKernelFeature({
          name: 'test.pyramid-probe',
          stage: 'before-opaque',
          enabled: true,
          install(builder) {
            const source = builder.importTexture(
              'test.pyramid-probe.source',
              { format: 'r32float', mipLevelCount: 14 },
              (frame) => scene.pyramid.texture() ?? frame.defaultWhiteTexture,
            );
            if (!source.ok) return source;
            const out = builder.importTexture(
              'test.pyramid-probe.out',
              { format: 'r32float' },
              () => probe,
            );
            if (!out.ok) return out;
            let bindings = 0;
            return builder.addComputePass('test.pyramid-probe', {
              textureReads: [source.value],
              textureWrites: [out.value],
              prepare: (_frame, resources) => {
                const slice = resources.writeUniform(new Uint8Array(uniform.buffer));
                const set = resources.beginBindingSet();
                set.bindUniformSlice(0, slice.offset, slice.length);
                resources.bindTexture(set, 1, source.value);
                resources.bindTexture(set, 2, out.value);
                bindings = set.finish();
              },
              encode: (pass) => {
                pass.dispatch(
                  shader,
                  bindings as never,
                  0,
                  0,
                  Math.ceil((width * height * levels.length) / 64),
                );
              },
            });
          },
        })
        .unwrap();
      // The scene is still, so the levels read back after this frame equal those the probe
      // loaded at its start.
      const { extra } = await scene.frame([
        { textureId: Number(probe), format: 'r32float' },
        ...levels.map((_, mipLevel) => ({
          textureId: Number(before.texture),
          format: 'r32float' as const,
          mipLevel,
        })),
      ]);
      const floats = (pixels: Uint8Array) =>
        new Float32Array(
          pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength),
        );
      const loaded = floats(extra[0] as Uint8Array);
      const report: string[] = [];
      levels.forEach((level, index) => {
        const copied = floats(extra[index + 1] as Uint8Array);
        let differing = 0;
        let first = '';
        for (let y = 0; y < level.height; y++)
          for (let x = 0; x < level.width; x++) {
            const got = loaded[(index * height + y) * width + x] as number;
            const want = copied[y * level.width + x] as number;
            if (got === want) continue;
            if (differing++ === 0) first = `(${x},${y}) loaded ${got} copied ${want}`;
          }
        if (differing > 0)
          report.push(
            `level ${index} ${level.width}x${level.height}: ${differing} differ, first ${first}`,
          );
      });
      expect(report.join('; ')).toBe('');
      // Not a trivial comparison: the finest level holds near and far depths.
      expect(new Set(loaded.subarray(0, width * height)).size).toBeGreaterThan(2);
    } finally {
      scene.dispose();
    }
  });

  it("draws the direct path's picture from the visible rows, also in the frame of a disocclusion", async () => {
    const direct = await createScene();
    const culled = await createScene({ draw: true });
    const both = async (label: string) => {
      const expected = (await direct.frame([])).picture;
      const actual = (await culled.frame([])).picture;
      expect(differing(actual, expected), label).toBe(0);
      return actual;
    };
    const set = (index: number, pos: readonly [number, number, number]) => {
      for (const scene of [direct, culled])
        scene.world.set(scene.entities[index] as never, Transform, { pos: [...pos] }).unwrap();
    };
    try {
      expect(culled.cull.inspect().draws).toBe(true);
      // Frame 1 has no pyramid and draws directly; from frame 2 the opaque list is drawn from
      // the rows the two tests found visible.
      for (let index = 0; index < 3; index++) await both(`still frame ${index}`);
      expect(culled.cull.inspect()).toMatchObject({ tests: 2, retests: 2 });
      // The picture is not empty, and the test does hide the boxes behind the wall.
      const still = await both('still');
      expect(new Set(still.filter((_, index) => index % 4 === 0)).size).toBeGreaterThan(2);
      const stillVerdicts = await culled.verdicts();
      expect(stillVerdicts.hidden, stillVerdicts.why).toEqual(HIDDEN);
      await direct.frame([]);

      // Lift the wall. The boxes behind it are hidden in the pyramid the first test reads, so
      // only the retest against this frame's own depth can put them in this frame's picture.
      set(0, [0, 40, -5]);
      const uncovered = await both('wall lifted, same frame');
      await both('wall lifted, next frame');
      // Back down: they are hidden again, and the wall is drawn in the frame it returns.
      set(0, [0, 0.5, -5]);
      const covered = await both('wall back, same frame');
      expect(differing(uncovered, covered)).toBeGreaterThan(20);

      // A moving camera: every frame's picture equals the direct path's.
      const camera = (scene: typeof direct, x: number) =>
        scene.world.set(scene.camera as never, Transform, { pos: [x, 0.5, 3] }).unwrap();
      for (let step = 1; step <= 6; step++) {
        for (const scene of [direct, culled]) camera(scene, step * 1.5);
        await both(`camera step ${step}`);
      }
    } finally {
      direct.dispose();
      culled.dispose();
    }
  });

  it('draws the direct picture under TSR: jittered projection, half render scale, temporal history', async () => {
    const direct = await createScene({ draw: false, tsr: true, cull: false });
    const culled = await createScene({ draw: true, tsr: true });
    const set = (index: number, pos: readonly [number, number, number]) => {
      for (const scene of [direct, culled])
        scene.world.set(scene.entities[index] as never, Transform, { pos: [...pos] }).unwrap();
    };
    try {
      let last: Uint8Array | undefined;
      let moved = 0;
      // Sixteen frames cover the jitter sequence more than once; the wall lifts and returns
      // and the camera steps sideways on the way.
      for (let index = 0; index < 16; index++) {
        if (index === 6) set(0, [0, 40, -5]);
        if (index === 9) set(0, [0, 0.5, -5]);
        if (index >= 11)
          for (const scene of [direct, culled])
            scene.world
              .set(scene.camera as never, Transform, { pos: [(index - 10) * 0.7, 0.5, 3] })
              .unwrap();
        const expected = (await direct.frame([])).picture;
        const actual = (await culled.frame([])).picture;
        expect(differing(actual, expected), `frame ${index}`).toBe(0);
        if (last !== undefined && differing(actual, last) > 0) moved++;
        last = actual;
      }
      // The history did change from frame to frame, and the tests ran.
      expect(moved).toBeGreaterThan(4);
      expect(culled.cull.inspect().retests).toBeGreaterThan(8);
    } finally {
      direct.dispose();
      culled.dispose();
    }
  });

  it('draws a multisampled view directly, with the tests idle', async () => {
    const direct = await createScene({ draw: false, msaa: true, cull: false });
    const culled = await createScene({ draw: true, msaa: true });
    try {
      for (let index = 0; index < 4; index++) {
        const expected = (await direct.frame([])).picture;
        const actual = (await culled.frame([])).picture;
        expect(differing(actual, expected), `frame ${index}`).toBe(0);
        if (index === 3)
          expect(new Set(actual.filter((_, at) => at % 4 === 0)).size).toBeGreaterThan(2);
      }
      expect(culled.cull.inspect()).toMatchObject({ tests: 0, retests: 0 });
    } finally {
      direct.dispose();
      culled.dispose();
    }
  });

  it('reports hidden exactly the objects the same test hides on the CPU, and follows a moved occluder', async () => {
    const scene = await createScene();
    try {
      // The first frame has no pyramid to test against; the second tests against the first's.
      await scene.frame([]);
      expect(scene.cull.inspect().tests).toBe(0);
      await scene.frame([]);
      const result = await scene.verdicts();
      expect(scene.cull.inspect().tests).toBe(2);
      expect(result.tested).toBe(BOXES.length);
      const reference = BOXES.map((box) => hiddenOnCpu(box, result.viewProj, result.levels));
      expect(result.hidden, result.why).toEqual(reference);
      expect(result.hidden, result.why).toEqual(HIDDEN);

      // Move one hidden box out from behind the wall: only its row's bounds change, and the
      // very next frame's test must see them (the pyramid is the same as before).
      scene.world.set(scene.entities[1] as never, Transform, { pos: [7, 3, -10] }).unwrap();
      const moved = await scene.verdicts();
      expect(moved.hidden).toEqual(HIDDEN.map((hidden, row) => hidden && row !== 1));
      scene.world.set(scene.entities[1] as never, Transform, { pos: [0, 0.5, -10] }).unwrap();
      await scene.frame([]);
      await scene.frame([]);
      expect((await scene.verdicts()).hidden).toEqual(HIDDEN);

      // Lift the wall out of the way: its row's bounds change, and nothing is hidden once the
      // pyramid no longer holds it.
      scene.world.set(scene.entities[0] as never, Transform, { pos: [0, 40, -5] }).unwrap();
      await scene.frame([]);
      await scene.frame([]);
      const open = await scene.verdicts();
      expect(open.tested).toBe(BOXES.length - 1);
      expect(open.hidden.slice(1)).toEqual(HIDDEN.slice(1).map(() => false));

      // Put it back: the hidden set returns.
      scene.world.set(scene.entities[0] as never, Transform, { pos: [0, 0.5, -5] }).unwrap();
      await scene.frame([]);
      await scene.frame([]);
      expect((await scene.verdicts()).hidden).toEqual(HIDDEN);
    } finally {
      scene.dispose();
    }
  });

  it('reports how many rows each test left undrawn, when asked, and stops when disabled', async () => {
    const scene = await createScene({ draw: true });
    /** Renders until a read-back asked for by this call has landed. */
    const statistics = async () => {
      const before = scene.host.occlusionStatistics();
      for (let index = 0; index < 8; index++) {
        await scene.frame([]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        const now = scene.host.occlusionStatistics();
        if (now !== undefined && now !== before) return now;
      }
      throw new Error('no statistics arrived');
    };
    try {
      await scene.frame([]);
      await scene.frame([]);
      // Nine boxes; the three behind the wall are rejected by the first test and stay culled.
      expect(await statistics()).toEqual({
        tested: true,
        candidates: 9,
        rejectedByFirstTest: 3,
        culled: 3,
        visible: 6,
      });
      // Lift the wall. In that frame the first test still rejects the three; the retest draws
      // them, so none is culled. Ask before the frame so the read-back is that frame's.
      scene.host.occlusionStatistics();
      await scene.frame([]);
      await scene.frame([]);
      scene.world.set(scene.entities[0] as never, Transform, { pos: [0, 40, -5] }).unwrap();
      scene.host.occlusionStatistics();
      const lifted = await statistics();
      expect(lifted).toMatchObject({ tested: true, candidates: 8, culled: 0, visible: 8 });
      expect(lifted.rejectedByFirstTest).toBe(3);
      expect(await statistics()).toMatchObject({ rejectedByFirstTest: 0, culled: 0 });

      scene.host.disableOcclusionCull();
      expect(scene.host.occlusionStatistics()).toBeUndefined();
      expect(scene.kernel.assets.sceneCulling?.indirectDrawsBytes()).toBe(0);
      expect(scene.kernel.assets.sceneCulling?.boundsBytes()).toBe(0);
      // The direct path draws on.
      const picture = (await scene.frame([])).picture;
      expect(new Set(picture.filter((_, index) => index % 4 === 0)).size).toBeGreaterThan(2);
    } finally {
      scene.dispose();
    }
  });

  it("holds the occluded draws' buffers only while drawing is enabled", async () => {
    const scene = await createScene({ draw: true });
    try {
      await scene.frame([]);
      const culling = scene.kernel.assets.sceneCulling;
      // Twice (first pass and retest) 256 argument records of 20 bytes and 1024 row words, and
      // 1024 slot words.
      const draws = 2 * (256 * 20 + 1024 * 4) + 1024 * 4;
      expect(culling?.indirectDrawsBytes()).toBe(draws);
      expect(scene.cull.inspect().bytes).toBe(256 * 4 + 16 + 256 * 32 + draws);
      scene.host.dispose();
      expect(culling?.indirectDrawsBytes()).toBe(0);
      expect(culling?.boundsBytes()).toBe(0);
    } finally {
      scene.kernel.dispose();
    }
  });

  it('holds its bytes only while enabled', async () => {
    const scene = await createScene();
    try {
      await scene.frame([]);
      const inspection = scene.cull.inspect();
      // One verdict row of 256 slots, and a header plus 256 rows of bounds.
      expect(inspection.bytes).toBe(256 * 4 + 16 + 256 * 32);
      expect(scene.kernel.assets.sceneCulling?.indirectDrawsBytes()).toBe(0);
      expect(scene.kernel.assets.sceneCulling?.boundsBytes()).toBe(16 + 256 * 32);
      scene.host.dispose();
      expect(scene.kernel.assets.sceneCulling?.boundsBytes()).toBe(0);
    } finally {
      scene.kernel.dispose();
    }
  });
});
