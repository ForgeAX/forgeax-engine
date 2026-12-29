import { meshFromInterleaved } from '@forgeax/engine-geometry';

type V3 = readonly [number, number, number];
const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm3 = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

function buildDistanceUvSweep(
  contour: readonly { readonly x: number; readonly y: number }[],
  path: readonly V3[],
  closed: boolean,
  upHint: V3,
) {
  const count = path.length;
  const dists = [0];
  for (let i = 1; i < count; i++) {
    const d = sub3(path[i] as V3, path[i - 1] as V3);
    dists.push((dists[i - 1] as number) + Math.hypot(d[0], d[1], d[2]));
  }
  const tangents: V3[] = path.map((_, i) => {
    const p0 = path[closed ? (i - 1 + count - 1) % (count - 1) : Math.max(0, i - 1)] as V3;
    const p1 = path[closed ? (i + 1) % (count - 1) : Math.min(count - 1, i + 1)] as V3;
    return norm3(sub3(p1, p0));
  });
  const t0 = tangents[0] as V3;
  const r0 = norm3(cross3(upHint, t0));
  const frames: Array<{ right: V3; up: V3 }> = [{ right: r0, up: norm3(cross3(t0, r0)) }];
  for (let i = 1; i < count; i++) {
    const prev = frames[i - 1] as { right: V3; up: V3 };
    const ti = tangents[i] as V3;
    const proj = dot3(prev.right, ti);
    const right = norm3([
      prev.right[0] - ti[0] * proj,
      prev.right[1] - ti[1] * proj,
      prev.right[2] - ti[2] * proj,
    ]);
    frames.push({ right, up: norm3(cross3(ti, right)) });
  }
  const sides = contour.length;
  const verts = new Float32Array((count - 1) * sides * 4 * 8);
  const indices = new Uint32Array((count - 1) * sides * 6);
  const perim = [0];
  for (let s = 0; s < sides; s++) {
    const p0 = contour[s] as { readonly x: number; readonly y: number };
    const p1 = contour[(s + 1) % sides] as { readonly x: number; readonly y: number };
    perim.push((perim[s] as number) + Math.hypot(p1.x - p0.x, p1.y - p0.y));
  }
  let vo = 0;
  let io = 0;
  for (let i = 0; i < count - 1; i++) {
    const f0 = frames[i] as { right: V3; up: V3 };
    const f1 = frames[i + 1] as { right: V3; up: V3 };
    const a = path[i] as V3;
    const b = path[i + 1] as V3;
    for (let s = 0; s < sides; s++) {
      const p0 = contour[s] as { readonly x: number; readonly y: number };
      const p1 = contour[(s + 1) % sides] as { readonly x: number; readonly y: number };
      const place = (
        o: V3,
        f: { right: V3; up: V3 },
        p: { readonly x: number; readonly y: number },
      ): V3 => [
        o[0] + f.right[0] * p.x + f.up[0] * p.y,
        o[1] + f.right[1] * p.x + f.up[1] * p.y,
        o[2] + f.right[2] * p.x + f.up[2] * p.y,
      ];
      const v0 = place(a, f0, p0);
      const v1 = place(a, f0, p1);
      const v2 = place(b, f1, p1);
      const v3 = place(b, f1, p0);
      const n = norm3(cross3(sub3(v1, v0), sub3(v3, v0)));
      const base = vo / 8;
      for (const [p, u, v] of [
        [v0, perim[s] as number, dists[i] as number],
        [v1, perim[s + 1] as number, dists[i] as number],
        [v2, perim[s + 1] as number, dists[i + 1] as number],
        [v3, perim[s] as number, dists[i + 1] as number],
      ] as const) {
        verts[vo++] = p[0];
        verts[vo++] = p[1];
        verts[vo++] = p[2];
        verts[vo++] = n[0];
        verts[vo++] = n[1];
        verts[vo++] = n[2];
        verts[vo++] = u;
        verts[vo++] = v;
      }
      indices[io++] = base;
      indices[io++] = base + 1;
      indices[io++] = base + 2;
      indices[io++] = base;
      indices[io++] = base + 2;
      indices[io++] = base + 3;
    }
  }
  return meshFromInterleaved(verts, indices);
}

import { quat } from '@forgeax/engine-math';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { MorphWeights, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import testQuality from '../../../../../scripts/test/render-quality.json' with { type: 'json' };
import { createKernelCompatRenderer } from '../../createKernelCompatRenderer';
import { morphScene } from './morph-scene.fixture';
import { renderValue } from './skinned-triangle-gpu.fixture';

it('renders distance UV on uneven and closed transported profiles for 60 completed Browser frames', {
  timeout: 240000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = testQuality.squareSize;
  document.body.append(canvas);
  const host = renderValue(
    await createKernelCompatRenderer(canvas, { renderPlugins: [standard3dBrowserPlugin()] }),
  );
  const errors: unknown[] = [];
  const unsubscribe = host.renderer.subscribe((e) => {
    if (e.kind === 'error') errors.push(e.error);
  });
  let frames = 0;
  try {
    renderValue(
      host.renderer.setProfile({
        ...host.renderer.inspect().profile,
        renderPath: 'forward',
        ambientOcclusion: { enabled: false },
      }),
    );
    const shape = {
      contour: [
        { x: -0.12, y: -0.08 },
        { x: 0.12, y: -0.08 },
        { x: 0.12, y: 0.08 },
        { x: -0.12, y: 0.08 },
      ],
    };
    const ring = Array.from({ length: 65 }, (_, i): readonly [number, number, number] => [
      Math.cos((i / 64) * 2 * Math.PI),
      Math.sin((i / 64) * 2 * Math.PI),
      0.2 * Math.sin((i / 64) * 4 * Math.PI),
    ]);
    ring[64] = ring[0] as readonly [number, number, number];
    for (const [name, path, closed] of [
      [
        'uneven',
        [
          [-0.8, -1, 0],
          [-0.8, -0.8, 0],
          [-0.8, 1, 0],
        ],
        false,
      ],
      ['closed', ring, true],
    ] as const) {
      const scene = morphScene();
      scene.world.removeComponent(scene.entity, MorphWeights).unwrap();
      const mesh = buildDistanceUvSweep(shape.contour, path, closed, [1, 0, 0]).unwrap();
      scene.world
        .set(scene.entity, MeshFilter, {
          assetHandle: scene.assets.create(mesh).unwrap(),
        })
        .unwrap();
      const pixels = new Uint8Array(16 * 128 * 4);
      for (let y = 0; y < 128; y++)
        for (let x = 0; x < 16; x++)
          pixels.set(
            (Math.floor(y / 16) + Math.floor(x / 8)) % 2 === 0
              ? [32, 210, 175, 255]
              : [240, 170, 40, 255],
            (y * 16 + x) * 4,
          );
      const texture = scene.assets
        .create({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 16, height: 128 } },
          format: 'rgba8unorm',
          data: pixels,
          colorSpace: 'linear',
          mips: { kind: 'none' },
        })
        .unwrap();
      scene.world
        .set(scene.entity, MeshRenderer, {
          materials: [
            scene.assets
              .create(Materials.unlit([1, 1, 1, 1], { baseColorTexture: texture }))
              .unwrap(),
          ],
        })
        .unwrap();
      const eye = [2.5, 1.5, 5] as const;
      scene.world
        .set(scene.camera, Transform, {
          pos: eye,
          quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      propagateTransforms(scene.world).unwrap();
      const lease = renderValue(host.renderer.attach(scene.world));
      try {
        for (let i = 0; i < 30; i++) {
          const receipt = renderValue(
            host.renderer.draw({
              geometryLane: 'direct',
              source: lease,
            }),
          );
          renderValue(await receipt.completed);
          frames++;
        }
        await page.elementLocator(canvas).screenshot({
          path: `../../../../../artifacts/picking-curves/sweep-${name}.png`,
          save: true,
        });
        await commands.writeFile(
          `artifacts/picking-curves/sweep-${name}.json`,
          JSON.stringify({
            points: path,
            closed,
            frames: 30,
            position: Array.from(mesh.attributes.position as Float32Array),
            uv: Array.from(mesh.attributes.uv as Float32Array),
            indices: Array.from(mesh.indices ?? []),
            vertices: mesh.vertices.length,
            errors,
          }),
        );
      } finally {
        lease.dispose();
      }
    }
    expect(frames).toBe(60);
    expect(errors).toEqual([]);
  } finally {
    unsubscribe();
    await host.renderer.dispose();
    canvas.remove();
  }
});
