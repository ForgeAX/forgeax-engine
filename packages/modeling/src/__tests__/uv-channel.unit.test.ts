import { describe, expect, it } from 'vitest';
import type { Tuple3 } from '../geom';
import { type Model, model } from '../model';
import type { NurbsSurface } from '../nurbs';
import { sel } from '../selectors';
import { uvOverlapPairs } from '../uv-overlap';
import { bolt } from './fixtures/trim-regions';

function rect(x0: number, w: number, h: number): NurbsSurface {
  return {
    degreeU: 1,
    degreeV: 1,
    points: [
      [
        [x0, 0, 0],
        [x0, 0, h],
      ],
      [
        [x0 + w, 0, 0],
        [x0 + w, 0, h],
      ],
    ] as Tuple3[][],
    knotsU: [0, 0, 1, 1],
    knotsV: [0, 0, 1, 1],
  };
}

/** Two disjoint quads whose uv0 both fill the same [0, 1] square (a tiling layout). */
function tiled(): Model {
  const m = model();
  for (const x of [0, 3]) {
    m.polygon({
      points: [
        [x, 0, 0],
        [x + 1, 0, 0],
        [x + 1, 1, 0],
        [x, 1, 0],
      ],
    });
  }
  const mesh = m.readSnapshot().clone();
  for (const f of mesh.faces()) {
    mesh.faceHalves(f).forEach((h, k) => {
      mesh.setCorner('uv0', h, [k === 1 || k === 2 ? 1 : 0, k >= 2 ? 1 : 0]);
    });
  }
  m.importMesh(mesh).unwrap();
  return m;
}

function patch(): Model {
  const m = model();
  m.surface({
    patches: [
      { surface: rect(0, 1, 1), name: 'a' },
      { surface: rect(5, 2, 1), name: 'b' },
    ],
    chord: 0.01,
  });
  return m;
}

const dump = (m: Model, channel: 'uv0' | 'uv1' | 'uv2') => {
  const mesh = m.editMesh;
  return mesh.faces().flatMap((f) =>
    mesh.faceHalves(f).map((h) => {
      const c = mesh.corner(channel, h);
      return c === undefined ? null : Array.from(c);
    }),
  );
};

const normals = (m: Model) => {
  const out = m.toMesh({ normals: { mode: 'surface' } });
  if (!out.ok) throw out.error;
  return Array.from(out.value.mesh.attributes.normal as Float32Array);
};

describe('Rust UV projection', () => {
  it('reports flat planar UVs on Rust storage and keeps prior snapshots immutable', () => {
    for (const keepPriorSnapshot of [true, false]) {
      const m = model();
      try {
        m.plane({ width: 1, height: 1 });
        const view = keepPriorSnapshot ? m.editMesh : undefined;
        const r = m.uv.project({ mode: 'planar', axis: 'x', scale: 1 });
        expect(r.roles).toEqual({ projected: 1 });
        expect(r.diagnostics?.[0]?.detail).toEqual({ faces: 1 });
        if (view !== undefined) expect(view.channels.has('uv0')).toBe(false);
        expect(m.editMesh.channels.has('uv0')).toBe(true);
      } finally {
        m.dispose();
      }
    }
  });
});

describe('uv.lightmap', () => {
  it('packs a unique unit-square uv1 from overlapping uv0 islands and leaves uv0 alone', () => {
    const m = tiled();
    let mesh = m.readSnapshot();
    expect(uvOverlapPairs(mesh, mesh.faces(), 'uv0').length).toBeGreaterThan(0);
    const before = dump(m, 'uv0');
    const r = m.uv.lightmap({ resolution: 256 });
    mesh = m.readSnapshot();
    expect(r.status).toBe('ok');
    expect(dump(m, 'uv0')).toEqual(before);
    expect(uvOverlapPairs(mesh, mesh.faces(), 'uv1')).toEqual([]);
    for (const c of dump(m, 'uv1')) {
      for (const v of c as number[]) expect(v).toBeGreaterThanOrEqual(-1e-6);
      for (const v of c as number[]) expect(v).toBeLessThanOrEqual(1 + 1e-6);
    }
    const v = m.validate({ surface: { need: ['uv0', 'uv1'], uniqueUv1: true } });
    expect(v.issues.filter((i) => i.code === 'surface')).toEqual([]);
  });

  it('uv1-overlap reports a uv1 copied from overlapping uv0', () => {
    const m = tiled();
    m.uv.channel({ op: 'copy', from: 'uv0', to: 'uv1' });
    const v = m.validate({ surface: { need: ['uv0', 'uv1'], uniqueUv1: true } });
    expect(v.issues.filter((i) => i.code === 'surface').map((i) => i.detail.check)).toEqual([
      'uv1-overlap',
    ]);
    const off = m.validate({ surface: { need: ['uv0', 'uv1'] } });
    expect(off.issues.filter((i) => i.code === 'surface')).toEqual([]);
  });

  it('keeps separate islands apart by the mip-safe padding (no stacking of congruent islands)', () => {
    const m = tiled();
    const r = m.uv.lightmap({ resolution: 512 });
    expect(r.status).toBe('ok');
    const mesh = m.editMesh;
    const boxes = mesh.faces().map((f) => {
      const cs = mesh.faceHalves(f).map((h) => mesh.corner('uv1', h) as Float32Array);
      return [
        Math.min(...cs.map((c) => c[0] as number)),
        Math.max(...cs.map((c) => c[0] as number)),
        Math.min(...cs.map((c) => c[1] as number)),
        Math.max(...cs.map((c) => c[1] as number)),
      ];
    });
    const [a, b] = boxes as [number[], number[], ...number[][]];
    const apart =
      (a[1] as number) < (b[0] as number) ||
      (b[1] as number) < (a[0] as number) ||
      (a[3] as number) < (b[2] as number) ||
      (b[3] as number) < (a[2] as number);
    expect(apart).toBe(true);
  });

  it('normalizes islands to one texel density', () => {
    const m = model();
    for (const w of [1, 3]) {
      m.polygon({
        points: [
          [w * 10, 0, 0],
          [w * 10 + w, 0, 0],
          [w * 10 + w, 1, 0],
          [w * 10, 1, 0],
        ],
      });
    }
    let mesh = m.readSnapshot().clone();
    for (const f of mesh.faces())
      mesh.faceHalves(f).forEach((h, k) => {
        mesh.setCorner('uv0', h, [k === 1 || k === 2 ? 1 : 0, k >= 2 ? 1 : 0]);
      });
    m.importMesh(mesh).unwrap();
    mesh = m.readSnapshot();
    expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
    mesh = m.readSnapshot();
    const [small, big] = mesh.faces().map((f) => {
      const cs = mesh.faceHalves(f).map((h) => Array.from(mesh.corner('uv1', h) as Float32Array));
      const xs = cs.map((c) => c[0] as number);
      const ys = cs.map((c) => c[1] as number);
      return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    }) as [number, number];
    expect(big / small).toBeGreaterThan(2.5);
    expect(big / small).toBeLessThan(3.5);
  });

  it('the default padding follows the resolution: mips 3 at 1024, 7 at the 16384 ceiling, so the Math.min(10) cap never binds (L27)', () => {
    const mips = (resolution: number) => {
      const m = tiled();
      const r = m.uv.lightmap({ resolution });
      expect(r.status).toBe('ok');
      const info = r.diagnostics?.find((d) => d.severity === 'info' && d.detail?.padding);
      return (info?.detail as { padding: { mips: number } }).padding.mips;
    };
    expect(mips(128)).toBe(0);
    expect(mips(1024)).toBe(3);
    expect(mips(16384)).toBe(7);
  });

  it('a mesh without patches never trips the carrier refusal', () => {
    const m = tiled();
    m.uv.channel({ op: 'copy', from: 'uv0', to: 'uv1' });
    expect(m.uv.lightmap({ resolution: 128 }).status).toBe('ok');
  });

  it('rejects a bad resolution and from', () => {
    for (const o of [
      { resolution: 0 },
      { resolution: Number.NaN },
      { resolution: 64, from: 'uv1' },
    ]) {
      const r = tiled().uv.lightmap(o as never);
      expect(r.status).toBe('failed');
      expect(r.error?.code).toBe('model-invalid-argument');
    }
  });

  it('needs uv0 on every face', () => {
    const m = model();
    m.plane({ width: 1, height: 1 });
    const r = m.uv.lightmap({ resolution: 64 });
    expect(r.error?.code).toBe('model-precondition');
    expect(JSON.stringify(r.error)).toContain('no-source-uv');
  });
});

describe('uv.lightmap on a patch mesh (independent surface domain storage)', () => {
  it('packs uv1 directly without copyTo-uv2 while keeping tracked domain and exact surface normals intact', () => {
    const m = patch();
    m.uv.project({ mode: 'box', scale: 1 });
    const beforeNormals = normals(m);
    const meshBefore = m.editMesh;
    expect(meshBefore.channels.has('domain')).toBe(true);
    expect(meshBefore.channels.has('uv1')).toBe(false);

    const r = m.uv.lightmap({ resolution: 256 });
    expect(r.status).toBe('ok');
    expect(normals(m)).toEqual(beforeNormals);
    const meshAfter = m.editMesh;
    expect(meshAfter.channels.has('uv2')).toBe(false);
    expect(uvOverlapPairs(meshAfter, meshAfter.faces(), 'uv1')).toEqual([]);
  });

  it('uv.fromPatch reads independent domain before and after uv.lightmap identically', () => {
    for (const mode of ['intrinsic', 'conformalScaled'] as const) {
      const plain = patch();
      expect(plain.uv.fromPatch({ mode }).status).toBe('ok');
      const m = patch();
      expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
      expect(m.uv.fromPatch({ mode }).status).toBe('ok');
      expect(dump(m, 'uv0')).toEqual(dump(plain, 'uv0'));
    }
  });

  it('uv.fromPatch on faces without tracked domain fails with no-patch-domain and writes nothing', () => {
    const m = patch();
    m.uv.lightmap({ resolution: 256 });
    m.box({ size: [1, 1, 1] });
    m.uv.project({ mode: 'box', scale: 1 });
    const uv0 = dump(m, 'uv0');
    const r = m.uv.fromPatch({ mode: 'intrinsic' });
    expect(r.status).toBe('failed');
    expect(JSON.stringify(r.error)).toContain('no-patch-domain');
    expect(dump(m, 'uv0')).toEqual(uv0);
  });

  it('m.surface after uv.lightmap records new patchId in domain and leaves uv2 untouched', () => {
    const late = { patches: [{ surface: rect(10, 1, 1), name: 'late' }], chord: 0.01 };
    const control = patch();
    control.surface(late);
    const exact = control.toMesh({ normals: { mode: 'surface' } });
    if (!exact.ok) throw exact.error;

    const m = patch();
    expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
    const r = m.surface(late);
    expect(r.status).toBe('ok');
    expect(m.editMesh.channels.has('uv2')).toBe(false);
    expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
    const out = m.toMesh({ normals: { mode: 'surface' } });
    if (!out.ok) throw out.error;
    expect(out.value.report.exactNormals?.[0]).toBe(out.value.report.exactNormals?.[1]);
    expect(m.uv.fromPatch({ mode: 'intrinsic' }).status).toBe('ok');
  });

  it('uv0 and uv1 are completely free for UV operators without affecting exact surface normals', () => {
    const attempts: readonly ((m: Model) => ReturnType<Model['uv']['project']>)[] = [
      (m) => m.uv.project({ mode: 'box', scale: 1, channel: 'uv1' }),
      (m) => m.uv.unwrap({ channel: 'uv1' }),
      (m) => m.uv.pack({ resolution: 64, padding: 2, channel: 'uv1' }),
      (m) => m.uv.auto({ resolution: 64, padding: 2, channel: 'uv1' }),
      (m) =>
        m.uv.trim({ faces: sel.all(), region: bolt, fit: { u: 'fit', v: 'fit' }, channel: 'uv1' }),
      (m) => m.uv.swatch({ faces: sel.all(), region: bolt, channel: 'uv1' }),
    ];
    for (const attempt of attempts) {
      const m = patch();
      const before = normals(m);
      m.uv.project({ mode: 'box', scale: 1 });
      m.uv.project({ mode: 'box', scale: 1, channel: 'uv1' });
      const r = attempt(m);
      expect(r.status).toBe('ok');
      const out = m.toMesh({ normals: { mode: 'surface' } });
      if (!out.ok) throw out.error;
      expect(out.value.report.exactNormals?.[0]).toBe(out.value.report.exactNormals?.[1]);
      expect(before.length).toBeGreaterThan(0);
    }
  });
});

describe('uv.channel', () => {
  it('copy then delete round-trips and swap is its own inverse', () => {
    const m = tiled();
    const uv0 = dump(m, 'uv0');
    expect(m.uv.channel({ op: 'copy', from: 'uv0', to: 'uv2' }).status).toBe('ok');
    expect(dump(m, 'uv2')).toEqual(uv0);
    m.uv.lightmap({ resolution: 128 });
    const uv1 = dump(m, 'uv1');
    expect(m.uv.channel({ op: 'swap', from: 'uv1', to: 'uv2' }).status).toBe('ok');
    expect(dump(m, 'uv1')).toEqual(uv0);
    expect(dump(m, 'uv2')).toEqual(uv1);
    m.uv.channel({ op: 'swap', from: 'uv1', to: 'uv2' });
    expect(dump(m, 'uv1')).toEqual(uv1);
    expect(dump(m, 'uv2')).toEqual(uv0);
    expect(m.uv.channel({ op: 'delete', to: 'uv2' }).status).toBe('ok');
    expect(m.editMesh.channels.has('uv2')).toBe(false);
    expect(dump(m, 'uv0')).toEqual(uv0);
  });

  it('swap moves an unset corner as unset', () => {
    const m = tiled();
    let mesh = m.readSnapshot().clone();
    const [first, second] = mesh.faces() as [number, number];
    for (const h of mesh.faceHalves(first)) mesh.setCorner('uv2', h, [0.25, 0.75]);
    m.importMesh(mesh).unwrap();
    mesh = m.readSnapshot();
    m.uv.channel({ op: 'swap', from: 'uv0', to: 'uv2' });
    mesh = m.readSnapshot();
    const h0 = mesh.faceHalves(first)[0] as number;
    expect(Array.from(mesh.corner('uv0', h0) as Float32Array)).toEqual([0.25, 0.75]);
    for (const h of mesh.faceHalves(second)) expect(mesh.corner('uv0', h)).toBeUndefined();
  });

  it('delete uv0 and direct domain manipulation via uv.channel are refused', () => {
    const m = patch();
    const r0 = m.uv.channel({ op: 'delete', to: 'uv0' });
    expect(r0.status).toBe('failed');
    expect(JSON.stringify(r0.error)).toContain('channel-protected');
    const m2 = patch();
    const rd = m2.uv.channel({ op: 'delete', to: 'domain' });
    expect(rd.status).toBe('failed');
    expect(JSON.stringify(rd.error)).toContain('channel-protected');
  });

  it('uv1 can be freely copied, swapped and deleted on a surface mesh without losing domain', () => {
    const m = patch();
    const before = normals(m);
    expect(m.uv.channel({ op: 'copy', from: 'uv0', to: 'uv1' }).status).toBe('ok');
    expect(m.uv.channel({ op: 'delete', to: 'uv1' }).status).toBe('ok');
    expect(normals(m)).toEqual(before);
  });

  it('copy from a channel the mesh lacks is a precondition error', () => {
    const r = tiled().uv.channel({ op: 'copy', from: 'uv3', to: 'uv4' });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('model-precondition');
    expect(JSON.stringify(r.error)).toContain('channel-missing');
  });

  it('rejects malformed arguments', () => {
    for (const o of [
      { op: 'bogus', from: 'uv0', to: 'uv1' },
      { op: 'copy', from: 'uv0' },
      { op: 'copy', from: 'uv0', to: 'uv0' },
      { op: 'copy', from: 'uv0', to: 'color' },
      { op: 'delete' },
    ]) {
      const r = tiled().uv.channel(o as never);
      expect(r.status).toBe('failed');
      expect(r.error?.code).toBe('model-invalid-argument');
    }
  });
});

describe('m.append / array / boolean across all 4 lightmap orders (independent domain)', () => {
  const one = (x: number, name: string, lightmapped: boolean) => {
    const m = model();
    m.surface({ patches: [{ surface: rect(x, 1, 1), name }], chord: 0.01 });
    if (lightmapped) {
      expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
    }
    return m;
  };

  it('succeeds in all 4 lightmap combinations without overwriting existing lightmap uv1 and preserves exact surface normals', () => {
    for (const leftLm of [false, true]) {
      for (const rightLm of [false, true]) {
        const a = one(0, 'a', leftLm);
        const b = one(5, 'b', rightLm);
        const leftBeforeUv1 = leftLm ? dump(a, 'uv1') : null;
        const rightBeforeUv1 = rightLm ? dump(b, 'uv1') : null;

        const r = a.append(b);
        expect(r.status).toBe('ok');

        const afterUv1 = dump(a, 'uv1');
        if (leftBeforeUv1 !== null) {
          expect(afterUv1.slice(0, 4)).toEqual(leftBeforeUv1);
        }
        if (rightBeforeUv1 !== null) {
          expect(afterUv1.slice(4, 8)).toEqual(rightBeforeUv1);
        }

        const out = a.toMesh({ normals: { mode: 'surface' } });
        if (!out.ok) throw out.error;
        expect(out.value.report.exactNormals).toEqual([8, 8]);
        if (!leftLm && !rightLm) {
          expect(out.value.mesh.attributes.uv1).toBeUndefined();
        } else {
          expect(out.value.mesh.attributes.uv1).toBeInstanceOf(Float32Array);
        }
      }
    }
  });

  it('ordinary non-surface meshes allocate zero domain channels', () => {
    const m = model();
    m.box({ size: [1, 1, 1] });
    m.uv.project({ mode: 'box', scale: 1 });
    expect(m.editMesh.channels.has('domain')).toBe(false);
    const out = m.toMesh();
    if (!out.ok) throw out.error;
    expect(out.value.sidecar.vertexDomain).toBeUndefined();
    expect(out.value.mesh.attributes.uv1).toBeUndefined();
  });

  it('fails closed when a surface snapshot lacks analytic surface descriptors during surface-normal export', () => {
    const snap = one(0, 'a', true).snapshot();
    const host = model();
    expect(host.append(snap).status).toBe('ok');
    const out = host.toMesh({ normals: { mode: 'surface' } });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.code).toBe('model-precondition');
      expect(JSON.stringify(out.error.detail)).toContain('missing-surface-patch');
    }
  });
});
