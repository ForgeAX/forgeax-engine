import { readFileSync } from 'node:fs';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import * as wasmSolid from '@forgeax/modeling-kernel/wasm/solid';
import {
  getModelingKernelSolidWasm,
  initModelingKernelSolidWasmSync,
  modelingKernelSolidWasmUrl,
  unloadModelingKernelSolidWasm,
} from '@forgeax/modeling-kernel/wasm/solid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type FaceDir, loadModeling, modelingScope, type Solid } from '../composable/index';

const coreWasmBytes = readFileSync(modelingKernelSolidWasmUrl());

function ensureCore(): void {
  if (getModelingKernelSolidWasm() === undefined) {
    initModelingKernelSolidWasmSync(coreWasmBytes);
  }
}

function liveSolids(): number {
  const wasm = getModelingKernelSolidWasm();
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

describe('composable @forgeax/engine/modeling (real modeling_kernel_core.wasm)', () => {
  afterEach(() => {
    expect(liveSolids()).toBe(0);
  });

  it('reports truthful capability error when uninitialized (no TypeScript baseline hint)', () => {
    const spy = vi.spyOn(wasmSolid, 'ensureModelingKernelSolidWasm').mockReturnValue(undefined);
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
      ensureCore();
    }
  });

  it('auto-initializes core WASM synchronously in Node pack cookers via ensureModelingKernelSolidWasm', () => {
    unloadModelingKernelSolidWasm();
    expect(getModelingKernelSolidWasm()).toBeUndefined();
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
    expect(getModelingKernelSolidWasm()).toBeDefined();
    expect(liveSolids()).toBe(0);
  });

  it('loads real core WASM via loadModeling() and pops scopes with 0 live handles on sync/async/throw', async () => {
    unloadModelingKernelSolidWasm();
    await loadModeling();
    expect(getModelingKernelSolidWasm()).toBeDefined();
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
    ensureCore();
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
    ensureCore();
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
    ensureCore();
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
    ensureCore();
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
    ensureCore();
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
    ensureCore();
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

      // Verify uniform positive box UV scale actually scales interleaved UV lane (pos=3, normal=3, uv=2, tangent=4 => stride 12, uv offset 6)
      const uv1 = readUvSample(unitMesh.vertices, 4, 12, 6);
      const uv05 = readUvSample(scaledMesh.vertices, 4, 12, 6);
      const a0 = uv1[0];
      const b0 = uv05[0];
      expect(a0).toBeDefined();
      expect(b0).toBeDefined();
      if (a0 !== undefined && b0 !== undefined) {
        expect(b0[0]).toBeCloseTo(a0[0] * 0.5, 5);
        expect(b0[1]).toBeCloseTo(a0[1] * 0.5, 5);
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
    ensureCore();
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
      // Pass clamp: false so oversized thickness fails with a self-healing numeric clue.
      const badShell = floorBox.shell({ thickness: 5.0, open: 'top', clamp: false });
      expect(badShell.error).toBeDefined();
      expect(badShell.error?.detail?.maxSafeEstimate).toBeCloseTo(0.4, 3);
      expect(badShell.error?.hint).toContain('0.4000');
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

  it('builds a tactical helmet end-to-end inside modelingScope', () => {
    ensureCore();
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
    ensureCore();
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
});
