import { readFileSync } from 'node:fs';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
  unloadModelingKernelWasm,
} from '@forgeax/modeling-kernel/wasm';
import * as wasmAuto from '@forgeax/modeling-kernel/wasm/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type FaceDir,
  loadModeling,
  modelingScope,
  type Solid,
  type Vec3,
} from '../composable/index';
import { loadModelingFull } from '../edit/index';

const wasmBytes = readFileSync(modelingKernelWasmUrl());

function ensureWasm(): void {
  if (getModelingKernelWasm() === undefined) {
    initModelingKernelWasmSync(wasmBytes);
  }
}

function liveSolids(): number {
  const wasm = getModelingKernelWasm();
  return wasm === undefined ? 0 : wasm.mk_solid_live_count();
}

function readUvSample(
  vertices: Float32Array,
  vertexCount: number,
  strideFloats: number,
  uvOffsetFloats: number,
): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < Math.min(vertexCount, 8); i++) {
    out.push([
      vertices[i * strideFloats + uvOffsetFloats] as number,
      vertices[i * strideFloats + uvOffsetFloats + 1] as number,
    ]);
  }
  return out;
}

describe('composable @forgeax/engine/modeling (unified modeling_kernel.wasm)', () => {
  afterEach(() => {
    expect(liveSolids()).toBe(0);
  });

  it('reports truthful capability error when uninitialized (no TypeScript baseline hint)', () => {
    const spy = vi.spyOn(wasmAuto, 'ensureModelingKernelWasm').mockReturnValue(undefined);
    try {
      expect(() => modelingScope((m) => m.box(1))).toThrowError(/loadModeling\(\)/);
      try {
        modelingScope((m) => m.box(1));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        expect(msg).not.toContain('TypeScript baseline');
      }
    } finally {
      spy.mockRestore();
      ensureWasm();
    }
  });

  it('auto-initializes unified WASM synchronously in Node pack cookers via ensureModelingKernelWasm', () => {
    unloadModelingKernelWasm();
    expect(getModelingKernelWasm()).toBeUndefined();
    const out = modelingScope((m) =>
      m
        .box([0.42, 0.3, 0.36], { material: 'shell' })
        .inset('front', { thickness: 0.02, depth: -0.03, material: 'glow' })
        .unwrapUvs({ mode: 'box', scale: 0.5 })
        .finish({ key: 'helmet', normals: 'weighted' }),
    );
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(Object.keys(out.value).some((k) => k.startsWith('mesh/helmet'))).toBe(true);
    }
    expect(getModelingKernelWasm()).toBeDefined();
    expect(liveSolids()).toBe(0);
  });

  it('coalesces concurrent loadModeling() + loadModelingFull() into a single WASM instance', async () => {
    unloadModelingKernelWasm();
    expect(getModelingKernelWasm()).toBeUndefined();
    await Promise.all([loadModeling(), loadModelingFull()]);
    const inst = getModelingKernelWasm();
    expect(inst).toBeDefined();
    expect(inst?.mk_live_meshes()).toBe(0);
    expect(inst?.mk_solid_live_count()).toBe(0);
    await loadModeling();
    await loadModelingFull();
    expect(getModelingKernelWasm()).toBe(inst);
  });

  it('loads unified WASM via loadModeling() and pops scopes with 0 live handles on sync/async/throw', async () => {
    unloadModelingKernelWasm();
    await loadModeling();
    expect(getModelingKernelWasm()).toBeDefined();
    expect(liveSolids()).toBe(0);

    // Sync scope
    const vol = modelingScope((m) => m.watertight(m.box([2, 3, 4])).unwrap().volume);
    expect(vol).toBeCloseTo(24, 3);
    expect(liveSolids()).toBe(0);

    // Async scope
    const asyncTri = await modelingScope(async (m) => {
      const b = m.box(1);
      await Promise.resolve();
      return m.inspect(b).unwrap().triangles;
    });
    expect(asyncTri).toBe(12);
    expect(liveSolids()).toBe(0);

    // Nested scopes + exception path
    expect(() =>
      modelingScope((outer) => {
        const base = outer.box(1);
        expect(liveSolids()).toBe(1);
        modelingScope((inner) => {
          inner.sphere(0.5);
          inner.cylinder(0.2, 1);
          expect(liveSolids()).toBe(3);
          throw new Error('boom');
        });
        return outer.bounds(base);
      }),
    ).toThrow('boom');
    expect(liveSolids()).toBe(0);
  });

  it('rejects disposed handles outside scope cleanly instead of UAF', () => {
    ensureWasm();
    let escaped!: Solid;
    modelingScope((m) => {
      escaped = m.box(1);
    });
    expect(escaped.disposed).toBe(true);
    const res = escaped.toMeshAsset({ key: 'escaped' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('model-precondition');
  });

  it('builds all 6 primitives and supports batch at: Vec3[] scatter in one call', () => {
    ensureWasm();
    modelingScope((m) => {
      const shapes = [
        m.box([1, 2, 3]),
        m.cylinder([0.2, 0.3], 1, { segments: 12 }),
        m.sphere(0.4, { segments: 12 }),
        m.cone(0.3, 0.8, { segments: 12 }),
        m.torus(0.5, 0.12, { segments: 12, tubeSegments: 8 }),
        m.capsule(0.2, 1.0, { segments: 12 }),
      ];
      for (const s of shapes) {
        const rep = m.inspect(s).unwrap();
        expect(rep.watertight).toBe(true);
        expect(rep.triangles).toBeGreaterThan(0);
      }

      const bolts = m.cylinder(0.05, 0.2, {
        segments: 8,
        at: [
          [-1, 0, 0],
          [0, 0, 0],
          [1, 0, 0],
          [2, 0, 0],
        ],
      });
      const b = m.bounds(bolts).unwrap();
      expect(b.min[0]).toBeCloseTo(-1.05, 3);
      expect(b.max[0]).toBeCloseTo(2.05, 3);
      expect(m.inspect(bolts).unwrap().faces).toBeGreaterThanOrEqual(4 * 10);
    });
  });

  it('enforces exact TRS+pivot order T(at)·T(pivot)·Rz·Ry·Rx·S·T(-pivot) (#1/#5)', () => {
    ensureWasm();
    modelingScope((m) => {
      // Unit box centered at [0,0,0] rotated 90° about Y around pivot [0.5, 0, 0]:
      // Point [0.5, 0, 0] stays fixed at [0.5, 0, 0]; box extends from x=[0.5, 0.5]..
      // Specifically corner [-0.5, 0, 0] moves relative to pivot (-1, 0, 0) -> (0, 0, +1) => [0.5, 0, 1].
      const door = m.box([1, 1, 0.1], { pivot: [0.5, 0, 0], rot: [0, 90, 0] });
      const b = m.bounds(door).unwrap();
      expect(b.min[0]).toBeCloseTo(0.45, 3);
      expect(b.max[0]).toBeCloseTo(0.55, 3);
      expect(b.min[2]).toBeCloseTo(0.0, 3);
      expect(b.max[2]).toBeCloseTo(1.0, 3);

      // Same with non-zero `at`: pivot shifts cleanly to `at + pivot` = [1.5, 2, 0].
      const shifted = m.box([1, 1, 0.1], { at: [1, 2, 0], pivot: [0.5, 0, 0], rot: [0, 90, 0] });
      const sb = m.bounds(shifted).unwrap();
      expect(sb.min[0]).toBeCloseTo(1.45, 3);
      expect(sb.max[0]).toBeCloseTo(1.55, 3);
      expect(sb.min[1]).toBeCloseTo(1.5, 3);
      expect(sb.max[1]).toBeCloseTo(2.5, 3);
      expect(sb.min[2]).toBeCloseTo(0.0, 3);
      expect(sb.max[2]).toBeCloseTo(1.0, 3);
    });
  });

  it('supports 2D sketches -> extrude (with holes & bevel), revolve (#3), sweep, and loft', () => {
    ensureWasm();
    modelingScope((m) => {
      const plate = m.poly(
        [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
        {
          holes: [
            [
              [-0.3, -0.3],
              [0.3, -0.3],
              [0.3, 0.3],
              [-0.3, 0.3],
            ],
          ],
        },
      );
      const ext = m.extrude(plate, 0.2, { axis: 'y', bevel: 0.015 });
      expect(m.watertight(ext).unwrap().watertight).toBe(true);

      // #3: axis-touching profile with default closed: false succeeds cleanly.
      const vaseProfile = m.poly([
        [0, 0],
        [0.4, 0],
        [0.3, 0.5],
        [0, 0.5],
      ]);
      const vase = m.revolve(vaseProfile, { segments: 16 });
      expect(m.watertight(vase).unwrap().watertight).toBe(true);

      // #3: closed: true on axis-touching profile fails loudly with explicit hint.
      const bad = m.revolve(vaseProfile, { closed: true });
      expect(bad.error).toBeDefined();
      expect(bad.error?.code).toBe('model-invalid-argument');
      expect(bad.error?.hint).toContain('axis-touching');

      // #3: closed: true on r > 0 ring profile succeeds cleanly.
      const ring = m.revolve(
        m.poly([
          [0.5, -0.05],
          [0.7, -0.05],
          [0.7, 0.05],
          [0.5, 0.05],
        ]),
        { closed: true, segments: 16 },
      );
      expect(m.watertight(ring).unwrap().watertight).toBe(true);

      const cable = m.sweep(
        m.circle(0.05, { segments: 8 }),
        m.path(
          [
            [0, 0, 0],
            [0.5, 0.2, 0],
            [1, 0, 0.3],
          ],
          { smooth: true, segments: 6 },
        ),
      );
      expect(m.watertight(cable).unwrap().watertight).toBe(true);

      const lofted = m.loft([m.rect(1, 1), m.rect(0.5, 0.5)], { height: 0.8 });
      expect(m.watertight(lofted).unwrap().watertight).toBe(true);
    });
  });

  it('exercises all 9 FaceDirs, bevel/inset/extrude/shell, CSG, smoothAdd, join, array, mirror', () => {
    ensureWasm();
    modelingScope((m) => {
      const dirs: readonly FaceDir[] = [
        'top',
        'bottom',
        'left',
        'right',
        'front',
        'back',
        'sides',
        'vertical',
        'all',
      ];
      const base = m.box([1, 1, 1]);
      for (const dir of dirs) {
        const bev = base.bevel(dir, { width: 0.05, segments: 1 });
        expect(bev.error, `bevel(${dir}) failed: ${bev.error?.message}`).toBeUndefined();
        const ins = base.inset(dir, { thickness: 0.1, depth: -0.05 });
        expect(ins.error, `inset(${dir}) failed: ${ins.error?.message}`).toBeUndefined();
      }

      const hollowed = base.shell({ thickness: 0.08, open: 'top' });
      expect(hollowed.error).toBeUndefined();
      expect(m.inspect(hollowed).unwrap().faces).toBeGreaterThan(6);

      // Batch array CSG: 1 Rust call cuts two holes
      const c1 = m.cylinder(0.15, 2, { at: [-0.25, 0, 0], segments: 12 });
      const c2 = m.cylinder(0.15, 2, { at: [0.25, 0, 0], segments: 12 });
      const plate = m.box([1.2, 0.4, 0.8]).cut([c1, c2]);
      expect(plate.error).toBeUndefined();
      expect(m.watertight(plate).unwrap().watertight).toBe(true);

      const added = m.box(0.6).add(m.box(0.4, { at: [0.3, 0, 0] }));
      expect(m.watertight(added).unwrap().watertight).toBe(true);

      const isect = m.box(1).intersect(m.box(1, { at: [0.5, 0, 0] }));
      expect(m.watertight(isect).unwrap().volume).toBeCloseTo(0.5, 2);

      const organic = m
        .sphere(0.3, { segments: 12 })
        .smoothAdd(m.sphere(0.25, { at: [0.35, 0, 0], segments: 12 }), {
          radius: 0.08,
          voxelSize: 0.06,
        });
      expect(organic.error).toBeUndefined();
      expect(m.watertight(organic).unwrap().watertight).toBe(true);

      // Zero-boolean fast assembly preserves material slots
      const joined = m.join([
        m.box(0.4, { material: 'armor' }),
        m.cylinder(0.1, 0.5, { at: [0, 0.3, 0], material: 'steel' }),
      ]);
      const jMesh = joined.unwrapUvs({ mode: 'box' }).toMeshAsset({ key: 'joined' }).unwrap();
      expect(jMesh.materialSlots.map((s) => s.slotName)).toEqual(['armor', 'steel']);

      const row = m.box(0.2).array({ kind: 'linear', count: 3, step: [0.5, 0, 0] });
      expect(m.bounds(row).unwrap().size[0]).toBeCloseTo(1.2, 3);

      const ring = m.box(0.2, { at: [0.6, 0, 0] }).array({
        kind: 'radial',
        count: 4,
        axis: 'y',
      });
      expect(m.bounds(ring).unwrap().max[0]).toBeCloseTo(0.7, 2);

      // bevel-then-scatter via array({ kind: 'points', at }) keeps single-call FFI & prototype speed
      const proto = m.box([0.2, 0.2, 0.2]).bevel('all', { width: 0.02, segments: 1 });
      const protoFaces = m.inspect(proto).unwrap().faces;
      const scattered = proto.array({
        kind: 'points',
        at: [
          [-1, 0, 0],
          [0, 0, 0.5],
          [1, 0, 0],
        ],
      });
      expect(scattered.error).toBeUndefined();
      expect(m.inspect(scattered).unwrap().faces).toBe(protoFaces * 3);
      expect(m.bounds(scattered).unwrap().min[0]).toBeCloseTo(-1.1, 3);
      expect(m.bounds(scattered).unwrap().max[0]).toBeCloseTo(1.1, 3);
      expect(m.bounds(scattered).unwrap().max[2]).toBeCloseTo(0.6, 3);

      const scatteredTrs = proto.array({
        kind: 'points',
        at: [
          [0, 0, 0],
          [2, 0, 0],
        ],
        rot: [0, 45, 0],
        scale: [2, 1, 1],
      });
      expect(scatteredTrs.error).toBeUndefined();
      expect(m.inspect(scatteredTrs).unwrap().faces).toBe(protoFaces * 2);
      expect(m.bounds(scatteredTrs).unwrap().size[1]).toBeCloseTo(0.2, 3);

      const emptyPts = proto.array({ kind: 'points', at: [] });
      expect(emptyPts.error?.code).toBe('model-invalid-argument');

      // Place box strictly on +X so no face lies on the mirror plane x = 0.
      const mirrored = m.box([0.4, 0.4, 0.4], { at: [0.3, 0, 0] }).mirror('x');
      expect(mirrored.error).toBeUndefined();
      expect(m.bounds(mirrored).unwrap().min[0]).toBeCloseTo(-0.5, 2);
      expect(m.bounds(mirrored).unwrap().max[0]).toBeCloseTo(0.5, 2);
    });
  });

  it('supports closed-solid unwrapUvs (#4) and canonical interleaved MeshAsset export (#9)', () => {
    ensureWasm();
    modelingScope((m) => {
      // #4: closed solid LSCM without manual markSeam() succeeds automatically
      const lscmSolid = m.box([0.8, 0.5, 0.5]).unwrapUvs({ mode: 'lscm' });
      expect(lscmSolid.error).toBeUndefined();

      const autoSolid = m.box([0.8, 0.5, 0.5]).unwrapUvs({ mode: 'auto' });
      expect(autoSolid.error).toBeUndefined();

      // Rejects legacy marked seams explicitly
      const markedErr = m.box(1).unwrapUvs({ seams: 'marked' });
      expect(markedErr.error?.code).toBe('model-invalid-argument');

      // #9: canonical single-authority interleaved MeshAsset passes validateMeshPayload
      const unitMesh = m
        .box(1)
        .unwrapUvs({ mode: 'box', scale: 1 })
        .toMeshAsset({ key: 'box1' })
        .unwrap();
      const scaledMesh = m
        .box(1)
        .unwrapUvs({ mode: 'box', scale: 0.5 })
        .toMeshAsset({ key: 'box05' })
        .unwrap();
      expect(unitMesh.attributeStorage).toBe('interleaved');
      expect(unitMesh.vertices.byteLength).toBeGreaterThan(0);
      expect(unitMesh.attributes.position).toBeInstanceOf(Float32Array);
      expect(unitMesh.attributes.position?.byteLength).toBe(0);
      expect(unitMesh.attributes.uv).toBeInstanceOf(Float32Array);
      expect(unitMesh.attributes.uv?.byteLength).toBe(0);
      expect(validateMeshPayload(unitMesh)).toBeNull();
      expect(validateMeshPayload(scaledMesh)).toBeNull();

      // Verify uniform positive box UV scale uses canonical metersPerUv (pos=3, normal=3, uv=2, tangent=4 => stride 12, uv offset 6)
      const uv1 = readUvSample(unitMesh.vertices, 4, 12, 6);
      const uv05 = readUvSample(scaledMesh.vertices, 4, 12, 6);
      const a0 = uv1[0];
      const b0 = uv05[0];
      expect(a0).toBeDefined();
      expect(b0).toBeDefined();
      if (a0 !== undefined && b0 !== undefined) {
        expect(b0[0]).toBeCloseTo(a0[0] * 2.0, 5);
        expect(b0[1]).toBeCloseTo(a0[1] * 2.0, 5);
      }

      // finish() returns Pack-ready key map
      const finished = m
        .box(1, { material: 'hull' })
        .unwrapUvs({ mode: 'box' })
        .finish({ key: 'crate', normals: 'weighted' })
        .unwrap();
      expect(finished['mesh/crate']?.kind).toBe('mesh');
    });
  });

  it('exercises all 6 spatial checks, poison-propagation without rollback, and self-healing numeric clues', () => {
    ensureWasm();
    modelingScope((m) => {
      const floorBox = m.box([1, 1, 1], { at: [0, 0.5, 0] });
      const grounded = m.grounded(floorBox).unwrap();
      expect(grounded.grounded).toBe(true);
      expect(grounded.gap).toBeCloseTo(0, 4);

      const near = m.box([1, 1, 1], { at: [0, 0.505, 0] });
      expect(m.grounded(near).unwrap().grounded).toBe(false);
      expect(
        m.almostTouch(floorBox, m.box([1, 1, 1], { at: [1.003, 0.5, 0] })).unwrap().almostTouching,
      ).toBe(true);
      expect(
        m.clearance(floorBox, m.box([1, 1, 1], { at: [2, 0.5, 0] })).unwrap().distance,
      ).toBeCloseTo(1.0, 3);
      expect(
        m.clearance(floorBox, m.box([1, 1, 1], { at: [0.5, 0.5, 0] })).unwrap().penetrating,
      ).toBe(true);

      // Oversized bevel width is clamped by Rust bevel_full (does not poison), leaving `floorBox` intact.
      const wide = floorBox.bevel('top', { width: 5.0 });
      expect(wide.error).toBeUndefined();
      expect(floorBox.error).toBeUndefined();
      expect(m.watertight(floorBox).unwrap().watertight).toBe(true);

      // Immutable poison-propagation leaves `floorBox` intact (zero m.try() needed).
      // Pass clamp: false so oversized thickness fails with real Rust limitedBy/maxThickness (never fabricated 0.4).
      const badShell = floorBox.shell({ thickness: 5.0, open: 'top', clamp: false });
      expect(badShell.error).toBeDefined();
      expect(badShell.error?.code).toBe('model-precondition');
      expect(badShell.error?.detail?.maxSafeEstimate).toBeUndefined();
      expect(typeof badShell.error?.detail?.maxThickness).toBe('number');
      expect(badShell.error?.detail?.limitedBy).toMatch(/clearance|collapse/);
      expect(badShell.error?.hint).toContain('detail.maxThickness');
      expect(badShell.unwrapUvs().toMeshAsset({ key: 'fail' }).ok).toBe(false);
      expect(floorBox.error).toBeUndefined();

      // Non-overlapping cut attaches self-healing clearance gap + bounds
      const farCutter = m.cylinder(0.15, 0.5, { at: [3, 0.5, 0], segments: 12 });
      const miss = floorBox.cut(farCutter);
      if (miss.error !== undefined) {
        expect(miss.error.detail?.gap).toBeGreaterThan(1.5);
      }

      // remesh & simplify run cleanly in core WASM
      const remeshed = m.box(1).remesh({ targetEdgeLength: 0.45 });
      expect(remeshed.error).toBeUndefined();
      const simplified = m.sphere(0.5, { segments: 16 }).simplify({ targetTriangles: 64 });
      expect(simplified.error).toBeUndefined();
    });
  });

  it('fixes P0-05 geometry construction bugs (G01, G02, G03, G07, G10, G11, G15, G16, G20)', () => {
    ensureWasm();
    modelingScope((m) => {
      // G01: single-point at: [3, 4, 5] matches array at, rot:[0,0,0], and .translate([3, 4, 5])
      const targetAt = [3, 4, 5] as const;
      const sq = m.rect(1, 1);
      const gen = m.poly([
        [0, 0],
        [0.4, 0],
        [0.4, 1],
        [0, 1],
      ]);
      const ln = m.path([
        [0, 0, 0],
        [0, 0, 1],
      ]);
      const ringA = m.rect(1, 1);
      const ringB = m.rect(1, 1);

      const cases = [
        [
          m.extrude(sq, 1, { at: targetAt }),
          m.extrude(sq, 1, { at: [targetAt] }),
          m.extrude(sq, 1, { at: targetAt, rot: [0, 0, 0] }),
          m.extrude(sq, 1).translate(targetAt),
        ],
        [
          m.revolve(gen, { at: targetAt, segments: 12 }),
          m.revolve(gen, { at: [targetAt], segments: 12 }),
          m.revolve(gen, { at: targetAt, rot: [0, 0, 0], segments: 12 }),
          m.revolve(gen, { segments: 12 }).translate(targetAt),
        ],
        [
          m.sweep(sq, ln, { at: targetAt }),
          m.sweep(sq, ln, { at: [targetAt] }),
          m.sweep(sq, ln, { at: targetAt, rot: [0, 0, 0] }),
          m.sweep(sq, ln).translate(targetAt),
        ],
        [
          m.loft([ringA, ringB], { height: 1, at: targetAt }),
          m.loft([ringA, ringB], { height: 1, at: [targetAt] }),
          m.loft([ringA, ringB], { height: 1, at: targetAt, rot: [0, 0, 0] }),
          m.loft([ringA, ringB], { height: 1 }).translate(targetAt),
        ],
      ] as const;

      for (const variants of cases) {
        const ref = m.bounds(variants[3]).unwrap().center;
        for (const v of variants) {
          expect(v.error).toBeUndefined();
          const c = m.bounds(v).unwrap().center;
          expect(c[0]).toBeCloseTo(ref[0], 5);
          expect(c[1]).toBeCloseTo(ref[1], 5);
          expect(c[2]).toBeCloseTo(ref[2], 5);
        }
      }
      expect(m.bounds(m.extrude(sq, 1, { at: targetAt })).unwrap().center).toEqual([3, 4, 5.5]);
      // Zero / non-finite axis in extrude rejected cleanly (quatFromZTo)
      expect(m.extrude(sq, 1, { axis: [0, 0, 0] }).error?.code).toBe('model-invalid-argument');
      expect(m.extrude(sq, 1, { axis: [Number.NaN, 0, 1] }).error?.code).toBe(
        'model-invalid-argument',
      );

      // G02: validate segment counts (no silent clamp/rounding/truncation)
      expect(m.circle(1, { segments: 2 }).error?.code).toBe('model-invalid-argument');
      expect(m.circle(1, { segments: 8.5 }).error?.code).toBe('model-invalid-argument');
      expect(m.rect(1, 1, { radius: 0.1, segments: 0 }).error?.code).toBe('model-invalid-argument');
      expect(
        m.path(
          [
            [0, 0, 0],
            [1, 0, 0],
          ],
          { smooth: true, segments: 0 },
        ).error?.code,
      ).toBe('model-invalid-argument');
      expect(m.box(1, { segments: [2, 0, 1] }).error?.code).toBe('model-invalid-argument');
      expect(m.box(1, { segments: 1.5 }).error?.code).toBe('model-invalid-argument');
      expect(m.cylinder(0.5, 1, { segments: 2 }).error?.code).toBe('model-invalid-argument');
      expect(m.sphere(1, { segments: Number.POSITIVE_INFINITY }).error?.code).toBe(
        'model-invalid-argument',
      );
      expect(m.cone(1, 2, { heightSegments: 0 }).error?.code).toBe('model-invalid-argument');
      expect(m.torus(1, 0.2, { tubeSegments: 2 }).error?.code).toBe('model-invalid-argument');
      expect(m.box(1).bevel('all', { width: 0.05, segments: 0 }).error?.code).toBe(
        'model-invalid-argument',
      );
      expect(m.box(1).remesh({ targetEdgeLength: 0.5, iterations: 0 }).error?.code).toBe(
        'model-invalid-argument',
      );

      // G03: box passes [sx, sy, sz] segments to mk_solid_box
      expect(m.inspect(m.box([1, 2, 3], { segments: [2, 3, 4] })).unwrap().faces).toBe(52);
      expect(m.inspect(m.box(1, { segments: 2 })).unwrap().faces).toBe(24);

      // G07: cone passes heightSegments cleanly (24 radial x 5 height = 121 faces matching legacy)
      expect(m.inspect(m.cone(1, 2, { segments: 24, heightSegments: 1 })).unwrap().faces).toBe(25);
      expect(m.inspect(m.cone(1, 2, { segments: 24, heightSegments: 5 })).unwrap().faces).toBe(121);

      // G10: capsule fails closed when height < 2 * radius; height == 2 * radius yields valid sphere
      expect(m.capsule(0.5, -2).error?.code).toBe('model-invalid-argument');
      expect(m.capsule(0.5, 0.99).error?.code).toBe('model-invalid-argument');
      const degSphere = m.capsule(0.5, 1.0, { segments: 16, heightSegments: 6 });
      expect(degSphere.error).toBeUndefined();
      const dsi = m.inspect(degSphere).unwrap();
      expect(dsi.validSolid).toBe(true);
      expect(dsi.bounds.size[1]).toBeCloseTo(1.0, 4);
      // @ts-expect-error openEnded is not valid on sphere
      m.sphere(0.5, { openEnded: true });
      // @ts-expect-error openEnded is not valid on capsule
      m.capsule(0.5, 2, { openEnded: true });

      // G11: deep-clone poly holes & non-smooth path arrays; dedupe closing point; reject invalid loops
      const outerMut: [number, number][] = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
        [-1, -1],
      ];
      const holeMut: [number, number][] = [
        [-0.4, -0.4],
        [-0.4, 0.4],
        [0.4, 0.4],
        [0.4, -0.4],
      ];
      const polyProf = m.poly(outerMut, { holes: [holeMut] });
      expect(polyProf.error).toBeUndefined();
      expect(polyProf.points).toHaveLength(4);
      const outer0 = outerMut[0];
      const hole0 = holeMut[0];
      if (outer0 !== undefined) outer0[0] = 99;
      if (hole0 !== undefined) hole0[0] = -99;
      expect(polyProf.points[0]?.[0]).toBe(-1);
      expect(polyProf.holes?.[0]?.[0]?.[0]).toBe(-0.4);

      const pathMut: [number, number, number][] = [
        [0, 0, 0],
        [0, 0, 2],
      ];
      const builtPath = m.path(pathMut);
      const path1 = pathMut[1];
      if (path1 !== undefined) path1[2] = 4;
      expect(builtPath.points[1]?.[2]).toBe(2);

      // Self-intersecting bowtie, zero-area collinear, and outside hole rejected
      expect(
        m.poly([
          [0, 0],
          [1, 1],
          [1, 0],
          [0, 1],
        ]).error?.code,
      ).toBe('model-invalid-argument');
      expect(
        m.poly([
          [0, 0],
          [1, 0],
          [2, 0],
        ]).error?.expected,
      ).toContain('backtracking');
      expect(
        m.poly(
          [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ],
          {
            holes: [
              [
                [2, 2],
                [3, 2],
                [3, 3],
                [2, 3],
              ],
            ],
          },
        ).error?.code,
      ).toBe('model-invalid-argument');

      // G15: 2-point open generator profile valid only for revolve(closed: false)
      const openGen = m.poly(
        [
          [0, 0],
          [0.5, 1],
        ],
        { closed: false },
      );
      expect(openGen.error).toBeUndefined();
      const openCone = m.revolve(openGen, { segments: 16 });
      expect(openCone.error).toBeUndefined();
      const oci = m.inspect(openCone).unwrap();
      expect(oci.watertight).toBe(false);
      expect(oci.validSolid).toBe(false);
      expect(Number.isNaN(oci.volume)).toBe(true);
      expect(oci.volumeUnavailableReason).toBe('open-shell');
      expect(
        m.poly([
          [0, 0],
          [0.5, 1],
        ]).error?.code,
      ).toBe('model-invalid-argument');
      expect(m.revolve(openGen, { closed: true }).error?.code).toBe('model-invalid-argument');
      expect(m.extrude(openGen, 1).error?.code).toBe('model-invalid-argument');
      expect(m.sweep(openGen, ln).error?.code).toBe('model-invalid-argument');
      expect(m.loft([openGen, openGen]).error?.code).toBe('model-invalid-argument');

      // G16: Profile2D with holes works in extrude (volume 3) and fails closed naming holes elsewhere
      const holed = m.poly(
        [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
        {
          holes: [
            [
              [-0.5, -0.5],
              [-0.5, 0.5],
              [0.5, 0.5],
              [0.5, -0.5],
            ],
          ],
        },
      );
      expect(m.inspect(m.extrude(holed, 1)).unwrap().volume).toBeCloseTo(3, 5);
      for (const bad of [
        m.sweep(holed, ln),
        m.loft([holed, holed], { height: 1 }),
        m.revolve(holed),
      ]) {
        expect(bad.error?.code).toBe('model-invalid-argument');
        expect(bad.error?.detail?.field).toBe('holes');
        expect(bad.error?.expected).toContain('holes');
      }

      // G20: closed torus loft (8 x 6) yields 48V / 48F watertight manifold solid (chi = 0)
      const torusRings: Vec3[][] = [];
      for (let r = 0; r < 8; r++) {
        const theta = (2 * Math.PI * r) / 8;
        const ct = Math.cos(theta);
        const st = Math.sin(theta);
        const ring: Vec3[] = [];
        for (let k = 0; k < 6; k++) {
          const phi = (2 * Math.PI * k) / 6;
          const rad = 1 + 0.25 * Math.cos(phi);
          ring.push([rad * ct, 0.25 * Math.sin(phi), rad * st]);
        }
        torusRings.push(ring);
      }
      const torusLoft = m.loft(torusRings, { closed: true });
      expect(torusLoft.error).toBeUndefined();
      const tli = m.inspect(torusLoft).unwrap();
      expect(tli.vertices).toBe(48);
      expect(tli.faces).toBe(48);
      expect(tli.watertight).toBe(true);
      expect(tli.manifold).toBe(true);
      expect(tli.validSolid).toBe(true);
      expect(tli.eulerChar).toBe(0);
      expect(tli.volume).toBeGreaterThan(0);
      const r0 = torusRings[0];
      const r1 = torusRings[1];
      expect(r0 !== undefined && r1 !== undefined).toBe(true);
      if (r0 !== undefined && r1 !== undefined) {
        expect(m.loft([r0, r1], { closed: true }).error?.code).toBe('model-invalid-argument');
      }
    });
  });

  it('fixes P0-06 spatial query bugs (Q04, Q05, Q06, S09)', () => {
    ensureWasm();
    modelingScope((m) => {
      // Q04 / S09: zero scale rejected cleanly; validSolid vs watertight separated; open shell volume NaN + reason
      expect(m.box(1).scale(0).error?.code).toBe('model-invalid-argument');
      expect(m.box(1, { scale: [1, 0, 1] }).error?.code).toBe('model-invalid-argument');
      const openCyl = m.cylinder(0.5, 1, { openEnded: true });
      const oci = m.inspect(openCyl).unwrap();
      expect(oci.watertight).toBe(false);
      expect(oci.validSolid).toBe(false);
      expect(Number.isNaN(oci.volume)).toBe(true);
      expect(oci.volumeUnavailableReason).toBe('open-shell');
      const healthy = m.inspect(m.box(1, { at: [1, 2, 3] })).unwrap();
      expect(healthy.validSolid).toBe(true);
      expect(healthy.volumeUnavailableReason).toBeUndefined();
      expect(healthy.areaCentroid).toEqual([1, 2, 3]);

      // Q05: exact witness XYZ coordinates (not barycentric weights), symmetry, real penetrating witness
      const a = m.box(1);
      const b = m.box(1, { at: [2, 0, 0] });
      const cab = m.clearance(a, b).unwrap();
      const cba = m.clearance(b, a).unwrap();
      expect(cab.relation).toBe('disjoint');
      expect(cab.penetrating).toBe(false);
      expect(cab.distance).toBeCloseTo(1.0, 6);
      expect(cab.pointA[0]).toBeCloseTo(0.5, 6);
      expect(cab.pointB[0]).toBeCloseTo(1.5, 6);
      expect(
        Math.hypot(
          cab.pointA[0] - cab.pointB[0],
          cab.pointA[1] - cab.pointB[1],
          cab.pointA[2] - cab.pointB[2],
        ),
      ).toBeCloseTo(cab.distance, 6);
      expect(cba.distance).toBeCloseTo(cab.distance, 6);
      expect(cba.pointA[0]).toBeCloseTo(1.5, 6);
      expect(cba.pointB[0]).toBeCloseTo(0.5, 6);

      // Q06: touching != penetrating
      const touch = m.box(1, { at: [1, 0, 0] });
      const ct = m.clearance(a, touch).unwrap();
      expect(ct.relation).toBe('touching');
      expect(ct.penetrating).toBe(false);
      expect(ct.distance).toBeCloseTo(0, 9);
      expect(ct.pointA[0]).toBeCloseTo(0.5, 6);
      expect(ct.pointB[0]).toBeCloseTo(0.5, 6);
      expect(m.almostTouch(a, touch, [1e-4, 0.01]).unwrap().almostTouching).toBe(false);
      expect(m.almostTouch(a, touch, [0, 0.01]).unwrap().almostTouching).toBe(true);

      // Q06: penetrating
      const overlap = m.box(1, { at: [0.5, 0, 0] });
      const co = m.clearance(a, overlap).unwrap();
      expect(co.relation).toBe('penetrating');
      expect(co.penetrating).toBe(true);
      expect(co.distance).toBeCloseTo(0, 9);
      expect(
        Math.hypot(
          co.pointA[0] - co.pointB[0],
          co.pointA[1] - co.pointB[1],
          co.pointA[2] - co.pointB[2],
        ),
      ).toBeLessThanOrEqual(1e-6);

      // Q06: multi-component join() with one component strictly contained inside outer box
      const big = m.box(4);
      const pair = m.join([m.box(1), m.box(1, { at: [5, 0, 0] })]);
      const cc = m.clearance(big, pair).unwrap();
      expect(cc.relation).toBe('contained');
      expect(cc.penetrating).toBe(false);
      expect(cc.distance).toBeCloseTo(1.5, 6);
      expect(m.almostTouch(big, pair, [0, 2.0]).unwrap().almostTouching).toBe(false);

      // Q06: hollow shell cavity is NOT falsely contained
      const hollow = m.box(4).shell({ thickness: 0.2 });
      expect(m.clearance(hollow, m.box(1)).unwrap().relation).toBe('disjoint');
    });
  });

  it('builds a tactical helmet end-to-end inside modelingScope', () => {
    ensureWasm();
    const out = modelingScope((m) => {
      const shell = m
        .box([0.42, 0.3, 0.36], { material: 'armor' })
        .bevel('all', { width: 0.025, segments: 2 })
        .inset('front', { thickness: 0.025, depth: -0.03, material: 'visor' });
      const crest = m
        .box([0.05, 0.04, 0.28], { at: [0, 0.16, -0.02], material: 'trim' })
        .bevel('top', { width: 0.008, segments: 1 });
      const rivets = m.cylinder(0.008, 0.012, {
        segments: 12,
        rot: [90, 0, 0],
        at: [
          [-0.14, 0.09, 0.18],
          [0.14, 0.09, 0.18],
          [-0.14, -0.09, 0.18],
          [0.14, -0.09, 0.18],
        ],
        material: 'steel',
      });
      const helmet = m.join([shell, crest, rivets]);
      const check = m.inspect(helmet).unwrap();
      expect(check.watertight).toBe(true);
      expect(check.triangles).toBeGreaterThan(200);
      return helmet
        .unwrapUvs({ mode: 'box', scale: 0.5 })
        .finish({ key: 'helmet', normals: 'weighted' });
    }).unwrap();
    const mesh = out['mesh/helmet'];
    expect(mesh?.kind).toBe('mesh');
    if (mesh?.kind === 'mesh') {
      expect(mesh.attributeStorage).toBe('interleaved');
      expect(validateMeshPayload(mesh)).toBeNull();
    }
  });

  it('covers PR 4b slot compaction, curved dome shell, tapered/twisted sweep, recessed inset, and rotated bevel hint', () => {
    ensureWasm();
    modelingScope((m) => {
      // (a) Single-material { material: 'visor' } and .material('hull', 'all') -> slot 0 only across normal modes
      const visorBox = m.box([0.4, 0.3, 0.2], { material: 'visor' }).unwrapUvs();
      for (const normals of ['flat', 'smooth', 'weighted'] as const) {
        const asset = visorBox.toMeshAsset({ key: `visor-${normals}`, normals }).unwrap();
        expect(asset.materialSlots).toEqual([{ slotName: 'visor' }]);
        expect(asset.submeshes.every((sm) => sm.materialSlot === 0)).toBe(true);
      }
      const hullBox = m.box([0.4, 0.3, 0.2]).material('hull', 'all').unwrapUvs();
      for (const normals of ['flat', 'smooth', 'weighted'] as const) {
        const asset = hullBox.toMeshAsset({ key: `hull-${normals}`, normals }).unwrap();
        expect(asset.materialSlots).toEqual([{ slotName: 'hull' }]);
        expect(asset.submeshes.every((sm) => sm.materialSlot === 0)).toBe(true);
      }

      // (b) Mixed-material m.join -> contiguous used slots only (no orphan 'Default')
      const joined = m
        .join([
          m.box([0.2, 0.2, 0.2], { material: 'alloy' }),
          m.box([0.1, 0.1, 0.1], { at: [0.3, 0, 0], material: 'trim' }),
        ])
        .unwrapUvs()
        .toMeshAsset({ key: 'joined-two-slots' })
        .unwrap();
      const joinedNames = joined.materialSlots.map((s) => s.slotName);
      expect(joinedNames).toEqual(expect.arrayContaining(['alloy', 'trim']));
      expect(joinedNames).not.toContain('Default');
      expect(joinedNames).toHaveLength(2);

      // (c) Curved dome loft (2D profiles loft along +Z -> rotate [-90,0,0] upright to +Y)
      const dome = m
        .loft(
          [
            m.circle(0.3, { segments: 16 }),
            m.circle(0.24, { segments: 16 }),
            m.circle(0.12, { segments: 16 }),
          ],
          { height: 0.25 },
        )
        .rotate([-90, 0, 0]);
      const domeBottomOpen = dome.shell({ thickness: 0.012, open: 'bottom' });
      expect(domeBottomOpen.error).toBeUndefined();
      expect(m.watertight(domeBottomOpen).unwrap().watertight).toBe(true);

      const boxOpenFront = m.box([0.4, 0.3, 0.35]).shell({ thickness: 0.012, open: 'front' });
      expect(boxOpenFront.error).toBeUndefined();
      expect(m.watertight(boxOpenFront).unwrap().watertight).toBe(true);

      // (d) Closed 3D sweep watertight + open tapered/twisted sweep (profileScale: [1, 0.5], twistDeg: 90) watertight
      const closedPath = m.path(
        [
          [0.25, 0, 0],
          [0, 0.25, 0],
          [-0.25, 0, 0],
          [0, -0.25, 0],
        ],
        { closed: true, smooth: true, segments: 8 },
      );
      const closedSweep = m.sweep(m.circle(0.03, { segments: 10 }), closedPath);
      expect(closedSweep.error).toBeUndefined();
      expect(m.watertight(closedSweep).unwrap().watertight).toBe(true);

      const openPath = m.path(
        [
          [0, 0, 0],
          [0.12, 0.25, 0.06],
          [0.2, 0.5, 0.16],
        ],
        { smooth: true, segments: 8 },
      );
      const taperedTwist = m.sweep(m.rect(0.08, 0.04), openPath, {
        profileScale: [1, 0.5],
        twistDeg: 90,
      });
      expect(taperedTwist.error).toBeUndefined();
      expect(m.watertight(taperedTwist).unwrap().watertight).toBe(true);

      // (e) inset('front', { thickness, depth: -0.03, material: 'visor' }) watertight
      const recessed = m
        .box([0.42, 0.3, 0.36], { material: 'alloy' })
        .bevel('all', { width: 0.025, segments: 2 })
        .inset('front', { thickness: 0.025, depth: -0.03, material: 'visor' });
      expect(recessed.error).toBeUndefined();
      expect(m.watertight(recessed).unwrap().watertight).toBe(true);

      // (f) bevel('top') after rotate() returns model-selection-empty with direction/orientation hint
      const rotated = m.box([0.5, 0.2, 0.1]).rotate([45, 0, 0]);
      const emptyBevel = rotated.bevel('top', { width: 0.01 });
      expect(emptyBevel.error?.code).toBe('model-selection-empty');
      expect(emptyBevel.error?.hint).toMatch(/rotate\(\)|FaceDir|angleDeg/);
      expect(emptyBevel.error?.hint).not.toContain('reduce bevel width');
    });
  });

  it('preserves P0-04 operation attribution, full domain error ABI, #6638 degenerate-face, and honest hints', () => {
    ensureWasm();
    const triCountBySlot = (solid: Solid, key: string): Record<string, number> => {
      const mesh = solid.unwrapUvs({ mode: 'box' }).toMeshAsset({ key }).unwrap();
      const out: Record<string, number> = {};
      for (const sm of mesh.submeshes) {
        const name = mesh.materialSlots[sm.materialSlot]?.slotName ?? 'unknown';
        out[name] = (out[name] ?? 0) + sm.indexCount / 3;
      }
      return out;
    };

    modelingScope((m) => {
      // 1. CSG material attribution: alloy box minus drill cylinder w/ material:'bore' keeps alloy + bore
      const drilled = m
        .box([1, 1, 1], { material: 'alloy' })
        .cut(m.cylinder(0.15, 2, { segments: 16 }), { material: 'bore' });
      expect(drilled.error).toBeUndefined();
      const drilledTris = triCountBySlot(drilled, 'alloy-drill');
      expect(drilledTris.alloy).toBeGreaterThan(0);
      expect(drilledTris.bore).toBeGreaterThan(0);

      // 2. Inset direct inner face attribution: depth < 0 w/ material:'glass' colors ONLY center inner face (2 tris)
      const recessed = m
        .box([1, 1, 1], { material: 'alloy' })
        .inset('front', { thickness: 0.12, depth: -0.15, material: 'glass' });
      expect(recessed.error).toBeUndefined();
      const recessedTris = triCountBySlot(recessed, 'inset-glass');
      expect(recessedTris.glass).toBe(2);
      expect(recessedTris.alloy).toBeGreaterThan(0);

      // 3. Repeated inset never grabs historical inner faces (front depth=0 followed by top depth=-0.05)
      const step1 = m
        .box([1, 1, 1], { material: 'alloy' })
        .inset('front', { thickness: 0.12, depth: 0 });
      const frontBefore = m.bounds(step1).unwrap();
      const step2 = step1.inset('top', { thickness: 0.12, depth: -0.08, material: 'glass' });
      expect(step2.error).toBeUndefined();
      const step2Tris = triCountBySlot(step2, 'repeated-inset');
      expect(step2Tris.glass).toBe(2);
      expect(step2Tris.alloy).toBeGreaterThan(0);
      // Historical front face stayed on the plane z = +0.5 (no recess cut into front).
      expect(m.bounds(step2).unwrap().max[2]).toBeCloseTo(frontBefore.max[2], 5);

      // 4. Face extrude material applies strictly to the extruded top face
      const extruded = m
        .box([1, 1, 1], { material: 'alloy' })
        .extrude('front', 0.2, { material: 'cap' });
      expect(extruded.error).toBeUndefined();
      expect(triCountBySlot(extruded, 'extrude-cap').cap).toBe(2);

      // 5. Mixed-material bevel: error reports conflicting slots & edges (never 'reduce bevel width'), succeeds with explicit material
      const mixedBox = m.box([1, 1, 1], { material: 'alloy' }).material('glass', 'top');
      const mixedErr = mixedBox.bevel('top', { width: 0.05, segments: 1 });
      expect(mixedErr.error?.code).toBe('model-invalid-argument');
      expect(mixedErr.error?.detail?.slots).toEqual(expect.arrayContaining(['alloy', 'glass']));
      expect(Array.isArray(mixedErr.error?.detail?.edges)).toBe(true);
      expect((mixedErr.error?.detail?.edges as unknown[]).length).toBeGreaterThan(0);
      expect(mixedErr.error?.hint).toContain('alloy');
      expect(mixedErr.error?.hint).toContain('glass');
      expect(mixedErr.error?.hint).not.toContain('reduce bevel width');

      const mixedOk = mixedBox.bevel('top', { width: 0.05, segments: 1, material: 'trim' });
      expect(mixedOk.error).toBeUndefined();
      const mixedTris = triCountBySlot(mixedOk, 'mixed-bevel-ok');
      expect(mixedTris.trim).toBeGreaterThan(0);
      expect(mixedTris.alloy).toBeGreaterThan(0);
      expect(mixedTris.glass).toBeGreaterThan(0);

      // 6. Negative bevel width, shell thickness, inset thickness require positive values
      const negBevel = m.box(1).bevel('top', { width: -1 });
      expect(negBevel.error?.code).toBe('model-invalid-argument');
      expect(negBevel.error?.hint).toContain('positive');
      expect(negBevel.error?.hint).not.toContain('reduce bevel width');

      const negShell = m.box(1).shell({ thickness: -1, open: 'top' });
      expect(negShell.error?.code).toBe('model-invalid-argument');
      expect(negShell.error?.hint).toContain('positive');
      expect(negShell.error?.hint).not.toContain('reduce shell thickness');

      const negInset = m.box(1).inset('front', { thickness: -0.1 });
      expect(negInset.error?.code).toBe('model-invalid-argument');
      expect(negInset.error?.hint).toContain('positive');

      // 7. Shell clamp: true reports real limitedBy / maxThickness / applied (never fake minDim * 0.4)
      const clamped06 = m.box(1).shell({ thickness: 0.6, open: 'top', clamp: true });
      const clamped10 = m.box(1).shell({ thickness: 1.0, open: 'top', clamp: true });
      expect(clamped06.error).toBeUndefined();
      expect(clamped10.error).toBeUndefined();
      const diag06 = clamped06.diagnostics?.find((d) => typeof d.detail.applied === 'number');
      expect(diag06).toBeDefined();
      expect(diag06?.detail.limitedBy).toMatch(/clearance|collapse/);
      expect(typeof diag06?.detail.maxThickness).toBe('number');
      expect(diag06?.detail.applied).toBeLessThan(0.6);

      // 8. #6638 rotated 0.01m box union preserves model-partial, degenerate-face location, threshold, executionBackend, and hint
      const sc = 0.01;
      const pivot: readonly [number, number, number] = [0.5 * sc, 0.5 * sc, 0.5 * sc];
      const boxA = m.box([sc, sc, sc]);
      const boxB = m.box([sc, sc, sc]).rotate([-1, 0, 0], pivot).rotate([0, -0.7, 0], pivot);
      const partialRes = boxA.add(boxB, { tolerance: 1e-5 });
      expect(partialRes.error).toBeDefined();
      expect(partialRes.error?.code).toBe('model-partial');
      expect(partialRes.error?.detail?.field).not.toBe('model-partial');
      expect(partialRes.error?.detail?.executionBackend).toBe('rust');
      expect(partialRes.error?.detail?.backend).toBe('ts');
      const locs = partialRes.error?.detail?.locations as {
        reason: string;
        detail?: { face?: number; area?: number; threshold?: number };
      }[];
      const degen = locs.find((l) => l.reason === 'degenerate-face');
      expect(degen).toBeDefined();
      expect(typeof degen?.detail?.face).toBe('number');
      expect(typeof degen?.detail?.area).toBe('number');
      expect(degen?.detail?.threshold).toBeCloseTo(1e-10, 15);
      expect(partialRes.error?.hint).toContain('degenerate-face');

      // 9. Batch CSG failure measures clearance against ACTUAL intermediate target after tools[0..i-1]
      const bar = m.box([4, 1, 1], { at: [2, 0, 0] }); // x in [0, 4]
      const chopRight = m.box([3, 2, 2], { at: [2.5, 0, 0] }); // removes x in [1, 4], leaving x in [0, 1]
      const missAfterChop = m.box([1, 0.5, 0.5], { at: [3.0, 0, 0] }); // x in [2.5, 3.5] -> gap 1.5 from [0,1], 0 from [0,4]!
      const batchErr = bar.cut([chopRight, missAfterChop]);
      expect(batchErr.error).toBeDefined();
      expect(batchErr.error?.code).toBe('model-op-no-effect');
      expect(batchErr.error?.detail?.batchIndex).toBe(1);
      expect(batchErr.error?.detail?.penetrating).toBe(false);
      expect(batchErr.error?.detail?.gap as number).toBeCloseTo(1.5, 3);
      const tBounds = batchErr.error?.detail?.targetBounds as { max: readonly number[] };
      expect(tBounds.max[0]).toBeCloseTo(1.0, 3);
      expect(batchErr.error?.hint).toContain('intermediate target');
    });
  });

  it('enforces P0-07 explicit-owner scopes across interleaved async AB/BA, nested derivation, escaped factory, and slot reuse', async () => {
    ensureWasm();

    // 1. Interleaved async AB (close A before B)
    let releaseA!: () => void;
    let releaseB!: () => void;
    let aReady!: () => void;
    let bReady!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const waitA = new Promise<void>((r) => {
      aReady = r;
    });
    const waitB = new Promise<void>((r) => {
      bReady = r;
    });
    let bFromB!: Solid;
    const pA = modelingScope(async (mA) => {
      const a = mA.box(1);
      aReady();
      await gateA;
      return mA.inspect(a).unwrap().volume;
    });
    const pB = modelingScope(async (mB) => {
      bFromB = mB.box(2);
      bReady();
      await gateB;
      // Still valid after A closed!
      expect(bFromB.disposed).toBe(false);
      return mB.inspect(bFromB).unwrap().volume;
    });
    await Promise.all([waitA, waitB]);
    expect(liveSolids()).toBe(2);
    releaseA();
    expect(await pA).toBeCloseTo(1, 5);
    expect(liveSolids()).toBe(1);
    expect(bFromB.disposed).toBe(false);
    releaseB();
    expect(await pB).toBeCloseTo(8, 5);
    expect(liveSolids()).toBe(0);

    // 2. Interleaved async BA (close B before A) with rejection in B
    let releaseA2!: () => void;
    let releaseB2!: () => void;
    const gateA2 = new Promise<void>((r) => {
      releaseA2 = r;
    });
    const gateB2 = new Promise<void>((r) => {
      releaseB2 = r;
    });
    let aReady2!: () => void;
    let bReady2!: () => void;
    const waitA2 = new Promise<void>((r) => {
      aReady2 = r;
    });
    const waitB2 = new Promise<void>((r) => {
      bReady2 = r;
    });
    const pA2 = modelingScope(async (mA) => {
      const a = mA.box(3);
      aReady2();
      await gateA2;
      expect(a.disposed).toBe(false);
      return mA.inspect(a).unwrap().volume;
    });
    const pB2 = modelingScope(async (mB) => {
      mB.box(1);
      bReady2();
      await gateB2;
      throw new Error('async-reject-B');
    });
    await Promise.all([waitA2, waitB2]);
    expect(liveSolids()).toBe(2);
    releaseB2();
    await expect(pB2).rejects.toThrow('async-reject-B');
    expect(liveSolids()).toBe(1);
    releaseA2();
    expect(await pA2).toBeCloseTo(27, 5);
    expect(liveSolids()).toBe(0);

    // 3. Nested inner scope deriving from outer solid: derived handle belongs to outer owner
    modelingScope((outer) => {
      const a = outer.box(1);
      let derived!: Solid;
      modelingScope((inner) => {
        inner.sphere(0.5);
        derived = a.translate([2, 0, 0]);
        expect(liveSolids()).toBe(3);
      });
      expect(liveSolids()).toBe(2);
      expect(derived.disposed).toBe(false);
      expect(outer.bounds(derived).unwrap().center[0]).toBeCloseTo(2, 5);
      // Double dispose on individual handle is safe
      derived.dispose();
      derived.dispose();
      expect(liveSolids()).toBe(1);
      // Manual dispose + slot reuse allocates a distinct generational handle
      const reused = outer.box(2);
      expect(liveSolids()).toBe(2);
      expect(outer.inspect(reused).unwrap().volume).toBeCloseTo(8, 5);
    });
    expect(liveSolids()).toBe(0);

    // 4. Escaped factory & double factory dispose
    let escapedFactory!: Parameters<Parameters<typeof modelingScope>[0]>[0];
    modelingScope((m) => {
      escapedFactory = m;
      m.dispose();
      m.dispose(); // idempotent
    });
    expect(escapedFactory.box(1).error?.code).toBe('model-precondition');
    expect(escapedFactory.extrude(escapedFactory.rect(1, 1), 1).error?.code).toBe(
      'model-precondition',
    );
    expect(
      escapedFactory.revolve(
        escapedFactory.poly([
          [0, 0],
          [1, 0],
          [0, 1],
        ]),
      ).error?.code,
    ).toBe('model-precondition');
    expect(
      escapedFactory.sweep(
        escapedFactory.rect(0.2, 0.2),
        escapedFactory.path([
          [0, 0, 0],
          [0, 1, 0],
        ]),
      ).error?.code,
    ).toBe('model-precondition');
    expect(
      escapedFactory.loft([escapedFactory.rect(1, 1), escapedFactory.rect(0.5, 0.5)]).error?.code,
    ).toBe('model-precondition');
    expect(liveSolids()).toBe(0);

    // 5. Unload + reload cycle stays clean
    unloadModelingKernelWasm();
    await loadModeling();
    expect(modelingScope((m) => m.inspect(m.box(1)).unwrap().volume)).toBeCloseTo(1, 5);
    expect(liveSolids()).toBe(0);
  });
});
