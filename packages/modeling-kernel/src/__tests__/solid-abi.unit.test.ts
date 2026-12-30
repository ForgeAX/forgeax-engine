import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  loadModelingKernel,
  readSolidKernelError,
  readSolidOpDiagnostics,
  SOLID_DIR,
  SOLID_FLAG_CONSUME,
  SOLID_FLAG_TRS_PIVOT,
  unloadModelingKernelWasm,
} from '@forgeax/modeling-kernel/wasm';
import { initModelingKernelPolyWasmSync } from '@forgeax/modeling-kernel/wasm/poly';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { collectTieredAbiDeclarations } from '../../scripts/abi-declaration.mjs';
import { loadModelingKernel as loadModelingKernelBrowser } from '../wasm';
import {
  getLoadedModelingKernelTier,
  liveModelingKernelArenaHandles,
  type ModelingKernelPolyWasmExports,
} from '../wasm-state';

const PKG_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'pkg');

function stageF64(wasm: ModelingKernelPolyWasmExports, values: readonly number[]): number {
  const byteLen = Math.max(8, values.length * 8);
  const ptr = (wasm.mk_scratch_ensure(byteLen + 8) + 7) & ~7;
  new Float64Array(wasm.memory.buffer, ptr, values.length).set(values);
  return ptr;
}

function stageF32(wasm: ModelingKernelPolyWasmExports, values: readonly number[]): number {
  const byteLen = Math.max(4, values.length * 4);
  const ptr = (wasm.mk_scratch_ensure(byteLen + 8) + 7) & ~7;
  new Float32Array(wasm.memory.buffer, ptr, values.length).set(values);
  return ptr;
}

function stageU64(wasm: ModelingKernelPolyWasmExports, values: readonly bigint[]): number {
  const byteLen = Math.max(8, values.length * 8);
  const ptr = (wasm.mk_scratch_ensure(byteLen + 8) + 7) & ~7;
  new BigUint64Array(wasm.memory.buffer, ptr, values.length).set(values);
  return ptr;
}

function stagePair(
  wasm: ModelingKernelPolyWasmExports,
  a: Float64Array | Uint32Array,
  b: Float64Array | Uint32Array,
): [number, number] {
  const alignA = (a.byteLength + 7) & ~7;
  const total = alignA + b.byteLength + 16;
  const base = (wasm.mk_scratch_ensure(total) + 7) & ~7;
  new Uint8Array(wasm.memory.buffer, base, a.byteLength).set(
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
  );
  const ptrB = base + alignA;
  new Uint8Array(wasm.memory.buffer, ptrB, b.byteLength).set(
    new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
  );
  return [base, ptrB];
}

function inspect(wasm: ModelingKernelPolyWasmExports, h: bigint) {
  const base = (wasm.mk_scratch_ensure(128) + 7) & ~7;
  const rc = wasm.mk_solid_inspect(h, base, base + 80);
  expect(rc).toBe(0);
  const f = new Float64Array(wasm.memory.buffer, base, 10);
  const u = new Uint32Array(wasm.memory.buffer, base + 80, 8);
  return {
    min: [f[0] as number, f[1] as number, f[2] as number],
    max: [f[3] as number, f[4] as number, f[5] as number],
    volume: f[6] as number,
    centroid: [f[7] as number, f[8] as number, f[9] as number],
    areaCentroid: [f[7] as number, f[8] as number, f[9] as number],
    vertCount: u[0] as number,
    edgeCount: u[1] as number,
    triCount: u[2] as number,
    faceCount: u[3] as number,
    watertight: u[4] === 1,
    manifold: u[5] === 1,
    degenerateCount: u[6] as number,
    eulerChar: new Int32Array(wasm.memory.buffer, base + 80 + 28, 1)[0] as number,
    flags: wasm.mk_solid_inspect_flags(h),
  };
}

function withScope<T>(wasm: ModelingKernelPolyWasmExports, fn: () => T): T {
  const token = wasm.mk_solid_scope_push();
  try {
    return fn();
  } finally {
    wasm.mk_solid_scope_pop(token, 0, 0);
  }
}

describe('Unified solid ABI (modeling_kernel.wasm & modeling_kernel_poly.wasm)', () => {
  let wasm: ModelingKernelPolyWasmExports;

  beforeAll(() => {
    const bytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel.wasm'));
    wasm = initModelingKernelWasmSync(bytes);
    expect(getLoadedModelingKernelTier()).toBe('full');
  });

  afterAll(() => {
    expect(wasm.mk_solid_live_count()).toBe(0);
    expect(liveModelingKernelArenaHandles(wasm)).toBe(0);
    unloadModelingKernelWasm();
  });

  it('tracks unified schemaVersion 3 provenance (no core artifact) and zero duplicate ABI exports', () => {
    const provenance = JSON.parse(readFileSync(resolve(PKG_DIR, 'provenance.json'), 'utf8'));
    const { poly, bake } = collectTieredAbiDeclarations();
    expect(provenance.schemaVersion).toBe(3);
    expect(provenance.artifacts.core).toBeUndefined();

    const fullBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel.wasm'));
    const polyBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel_poly.wasm'));
    const fullExportNames = WebAssembly.Module.exports(new WebAssembly.Module(fullBytes))
      .filter((entry) => entry.kind === 'function')
      .map((entry) => entry.name);
    const polyExportNames = WebAssembly.Module.exports(new WebAssembly.Module(polyBytes))
      .filter((entry) => entry.kind === 'function')
      .map((entry) => entry.name);
    expect(new Set(fullExportNames).size).toBe(fullExportNames.length);
    expect(new Set(polyExportNames).size).toBe(polyExportNames.length);
    expect(provenance.artifacts.poly.exports).toBe(poly.size);
    expect(provenance.artifacts.poly.exports).toBe(polyExportNames.length);
    expect(provenance.artifacts.full.exports).toBe(poly.size + bake.size);
    expect(provenance.artifacts.full.exports).toBe(fullExportNames.length);

    process.stdout.write(
      `[modeling-kernel] provenance v3 sizes: poly=${provenance.artifacts.poly.bytes}B/${provenance.artifacts.poly.gzipBytes}B gz (${provenance.artifacts.poly.exports} exports), full=${provenance.artifacts.full.bytes}B/${provenance.artifacts.full.gzipBytes}B gz (${provenance.artifacts.full.exports} exports)\n`,
    );
  });

  it('manages generational handles, scope promotion, zero-leak cleanup, and unload guard', () => {
    const outer = wasm.mk_solid_scope_push();
    const inner = wasm.mk_solid_scope_push();
    const keep = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
    const dropMe = wasm.mk_solid_box(2, 2, 2, 1, 1, 1, 0, 0, 0);
    expect(keep).not.toBe(0n);
    expect(dropMe).not.toBe(0n);
    expect(wasm.mk_solid_live_count()).toBe(2);
    expect(liveModelingKernelArenaHandles(wasm)).toBe(2);
    expect(() => unloadModelingKernelWasm()).toThrow(/remain allocated/);

    const keepPtr = stageU64(wasm, [keep]);
    const dropped = wasm.mk_solid_scope_pop(inner, keepPtr, 1);
    expect(dropped).toBe(1);
    expect(wasm.mk_solid_live_count()).toBe(1);

    // Stale handle rejected cleanly
    expect(wasm.mk_solid_drop(dropMe)).toBe(-1);
    expect(wasm.mk_solid_clone(dropMe)).toBe(0n);
    const err = readSolidKernelError(wasm);
    expect(err.code).toBe('kernel-invalid-handle');

    // Kept handle still alive in outer scope, then dropped when outer pops
    expect(inspect(wasm, keep).volume).toBeCloseTo(1, 5);
    expect(wasm.mk_solid_scope_pop(outer, 0, 0)).toBe(1);
    expect(wasm.mk_solid_live_count()).toBe(0);

    // Double pop / invalid scope id fails with u32::MAX sentinel
    expect(wasm.mk_solid_scope_pop(outer, 0, 0)).toBe(0xffff_ffff);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');
    expect(wasm.mk_solid_scope_select(outer)).toBe(0xffff_ffff);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');

    // Out-of-order explicit-owner scopes (AB): closing A never frees B's handles
    const scopeA = wasm.mk_solid_scope_push();
    const a1 = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
    const scopeB = wasm.mk_solid_scope_push();
    const b1 = wasm.mk_solid_box(2, 2, 2, 1, 1, 1, 0, 0, 0);
    expect(wasm.mk_solid_live_count()).toBe(2);
    // Explicit owner selection routes derived handle to scopeA while scopeB is active
    expect(wasm.mk_solid_scope_select(scopeA)).toBe(0);
    const a2 = wasm.mk_solid_clone(a1);
    expect(wasm.mk_solid_scope_select(0)).toBe(scopeA);
    expect(wasm.mk_solid_live_count()).toBe(3);
    expect(wasm.mk_solid_scope_pop(scopeA, 0, 0)).toBe(2);
    expect(wasm.mk_solid_live_count()).toBe(1);
    expect(wasm.mk_solid_clone(a2)).toBe(0n);
    expect(inspect(wasm, b1).volume).toBeCloseTo(8, 5);
    expect(wasm.mk_solid_scope_pop(scopeB, 0, 0)).toBe(1);
    expect(wasm.mk_solid_live_count()).toBe(0);
  });

  it('creates all PR 1 primitives and extrude2d with hole / revolve2d with axis-touching closed profile', () => {
    withScope(wasm, () => {
      const box = wasm.mk_solid_box(2, 3, 4, 1, 1, 1, 0, 1.5, 0);
      const bi = inspect(wasm, box);
      expect(bi.watertight).toBe(true);
      expect(bi.manifold).toBe(true);
      expect(bi.volume).toBeCloseTo(24, 5);
      expect(bi.eulerChar).toBe(2);

      const cyl = wasm.mk_solid_cylinder(0.5, 0.5, 2, 16, 1, 0, 0, 0, 0);
      expect(inspect(wasm, cyl).watertight).toBe(true);

      const sph = wasm.mk_solid_sphere(1, 16, 12, 0, 0, 0);
      expect(inspect(wasm, sph).watertight).toBe(true);

      const cone = wasm.mk_solid_cone(1, 2, 16, 0, 0, 0, 0);
      expect(inspect(wasm, cone).watertight).toBe(true);

      const torus = wasm.mk_solid_torus(1, 0.25, 16, 24, 0, 0, 0);
      expect(inspect(wasm, torus).watertight).toBe(true);

      const cap = wasm.mk_solid_capsule(0.3, 1.0, 6, 16, 0, 0, 0);
      const ci = inspect(wasm, cap);
      expect(ci.watertight).toBe(true);
      expect(ci.min[1]).toBeCloseTo(-0.8, 3);
      expect(ci.max[1]).toBeCloseTo(0.8, 3);

      // Extrude 2D square with square hole (outer CCW + inner CW)
      const pts = new Float64Array([
        -1,
        -1,
        1,
        -1,
        1,
        1,
        -1,
        1, // outer CCW (4)
        -0.5,
        -0.5,
        -0.5,
        0.5,
        0.5,
        0.5,
        0.5,
        -0.5, // hole CW (4)
      ]);
      const loops = new Uint32Array([4, 4]);
      const [ptsPtr, loopsPtr] = stagePair(wasm, pts, loops);
      const frame = wasm.mk_solid_extrude2d(ptsPtr, 8, loopsPtr, 2, 0.5, 2);
      expect(frame).not.toBe(0n);
      const fi = inspect(wasm, frame);
      expect(fi.watertight).toBe(true);
      expect(fi.volume).toBeCloseTo((4 - 1) * 0.5, 4);

      // Revolve2D closed profile touching axis (regression for FRICTION-LOG #3)
      const closedAxisProf = stageF64(wasm, [0, -0.5, 0.5, -0.5, 0.5, 0.5, 0, 0.5, 0, -0.5]);
      const rev = wasm.mk_solid_revolve2d(closedAxisProf, 5, 360, 16, 1);
      expect(rev).not.toBe(0n);
      const ri = inspect(wasm, rev);
      expect(ri.watertight).toBe(true);
      const exact16GonPrismVol = 16 * 0.5 * 0.5 * 0.5 * Math.sin((2 * Math.PI) / 16) * 1.0;
      expect(ri.volume).toBeCloseTo(exact16GonPrismVol, 5);

      // Sweep & Loft
      const [pathPtr, profPtr] = stagePair(
        wasm,
        new Float64Array([0, 0, 0, 0, 1, 0, 1, 1, 0]),
        new Float64Array([-0.1, -0.1, 0.1, -0.1, 0.1, 0.1, -0.1, 0.1]),
      );
      const swept = wasm.mk_solid_sweep(pathPtr, 3, profPtr, 4, 2, 40, 1.0, 1.0, 0.0);
      expect(swept).not.toBe(0n);
      expect(inspect(wasm, swept).triCount).toBeGreaterThan(8);

      // Tapered + twisted open sweep (scale 1.2 -> 0.5, twist 90 deg)
      const sweptTwisted = wasm.mk_solid_sweep(pathPtr, 3, profPtr, 4, 2, 40, 1.2, 0.5, 90);
      expect(sweptTwisted).not.toBe(0n);
      expect(inspect(wasm, sweptTwisted).watertight).toBe(true);

      // Closed 3D bezel loop sweep (holonomy-compensated, welded seam)
      const ringPath = new Float64Array([0, 0, 1, 1, 0.1, 0, 0, 0, -1, -1, -0.1, 0]);
      const [rpPtr, rprofPtr] = stagePair(
        wasm,
        ringPath,
        new Float64Array([-0.08, -0.05, 0.08, -0.05, 0.08, 0.05, -0.08, 0.05]),
      );
      const closedSwept = wasm.mk_solid_sweep(rpPtr, 4, rprofPtr, 4, 1, 45, 1.0, 1.0, 0.0);
      expect(closedSwept).not.toBe(0n);
      expect(inspect(wasm, closedSwept).watertight).toBe(true);

      const loftPts = new Float64Array([
        -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5, -0.25, 1, -0.25, 0.25, 1, -0.25,
        0.25, 1, 0.25, -0.25, 1, 0.25,
      ]);
      const [lpPtr, rlPtr] = stagePair(wasm, loftPts, new Uint32Array([4, 4]));
      const lofted = wasm.mk_solid_loft(lpPtr, 8, rlPtr, 2, 1);
      expect(lofted).not.toBe(0n);
      expect(inspect(wasm, lofted).watertight).toBe(true);
    });
  });

  it('supports native T*R*S + local pivot transforms, batch scatter, CSG, and voxel smoothAdd', () => {
    withScope(wasm, () => {
      // Box centered at local (1, 0, 0), pivot at (1, 0, 0), rotate 90deg around Y, scale 2x, translate to (0, 0, 5)
      const b = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 1, 0, 0);
      const q = Math.sin(Math.PI / 4);
      const w = Math.cos(Math.PI / 4);
      const trsPtr = stageF64(wasm, [0, 0, 5, 0, q, 0, w, 2, 1, 1, 1, 0, 0]);
      const moved = wasm.mk_solid_transform(b, trsPtr, SOLID_FLAG_TRS_PIVOT);
      const mi = inspect(wasm, moved);
      expect(mi.centroid[0]).toBeCloseTo(0, 5);
      expect(mi.centroid[1]).toBeCloseTo(0, 5);
      expect(mi.centroid[2]).toBeCloseTo(5, 5);
      expect(mi.max[2] - mi.min[2]).toBeCloseTo(2, 5);

      // Batch scatter merge (mode 0 = xyz)
      const unit = wasm.mk_solid_box(0.5, 0.5, 0.5, 1, 1, 1, 0, 0, 0);
      const xyz = stageF32(wasm, [0, 0, 0, 2, 0, 0, 4, 0, 0]);
      const scattered = wasm.mk_solid_scatter(0n, unit, xyz, 3, 0, 0, 0, 1e-5);
      expect(scattered).not.toBe(0n);
      expect(inspect(wasm, scattered).faceCount).toBe(18);

      // Batch CSG cut (2 cutters in one call)
      const host = wasm.mk_solid_box(4, 1, 1, 1, 1, 1, 0, 0, 0);
      const c1 = wasm.mk_solid_box(0.5, 2, 2, 1, 1, 1, -0.8, 0, 0);
      const c2 = wasm.mk_solid_box(0.5, 2, 2, 1, 1, 1, 0.8, 0, 0);
      const toolsPtr = stageU64(wasm, [c1, c2]);
      const cut = wasm.mk_solid_csg(host, 1, toolsPtr, 2, 0, 1e-5);
      expect(cut).not.toBe(0n);
      const cutInfo = inspect(wasm, cut);
      expect(cutInfo.watertight).toBe(true);
      expect(cutInfo.volume).toBeCloseTo(4 - 0.5 - 0.5, 3);

      // Voxel smoothAdd
      const s1 = wasm.mk_solid_sphere(0.4, 12, 8, -0.25, 0, 0);
      const s2 = wasm.mk_solid_sphere(0.4, 12, 8, 0.25, 0, 0);
      const pairPtr = stageU64(wasm, [s1, s2]);
      const blended = wasm.mk_solid_smooth_add(pairPtr, 2, 0.1, 0.2, 2, 0);
      expect(blended).not.toBe(0n);
      expect(inspect(wasm, blended).triCount).toBeGreaterThan(20);
    });
  });

  it('supports 9 semantic direction edits, closed-solid UV unwrap fallback, spatial checks, and BuiltMesh export', () => {
    withScope(wasm, () => {
      const box = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0.5, 0);
      // Bevel top rim with DIR_TOP | DIR_SHARP_ONLY
      const bev = wasm.mk_solid_bevel(
        box,
        SOLID_DIR.TOP | SOLID_DIR.SHARP_ONLY,
        35,
        25,
        0.08,
        2,
        0,
        1e-5,
      );
      expect(bev).not.toBe(0n);
      expect(inspect(wasm, bev).watertight).toBe(true);

      // Inset + extrude recess on front face
      const recessed = wasm.mk_solid_inset(box, SOLID_DIR.FRONT, 35, 0.1, -0.05, 0, 0, 0, 0);
      expect(recessed).not.toBe(0n);
      expect(inspect(wasm, recessed).watertight).toBe(true);

      // Shell open on top (clamp: true exposes real applied/maxThickness diagnostics)
      const hollowed = wasm.mk_solid_shell(box, SOLID_DIR.TOP, 35, 0.05, 0, 1, 0, 1e-5);
      expect(hollowed).not.toBe(0n);
      expect(inspect(wasm, hollowed).watertight).toBe(true);
      const clampedHollow = wasm.mk_solid_shell(box, SOLID_DIR.TOP, 35, 0.6, 0, 1, 0, 1e-5);
      expect(clampedHollow).not.toBe(0n);
      const diags = readSolidOpDiagnostics(wasm);
      expect(
        diags?.some(
          (d) => typeof d.detail.applied === 'number' && typeof d.detail.limitedBy === 'string',
        ),
      ).toBe(true);

      // UV unwrap (mode 1 = lscm) on smooth closed sphere (regression for FRICTION-LOG #4)
      const smoothSphere = wasm.mk_solid_sphere(0.5, 16, 12, 0, 0, 0);
      const unwrapped = wasm.mk_solid_unwrap_uvs(smoothSphere, 1, 45, 512, 2, 0);
      expect(unwrapped).not.toBe(0n);

      // Grounded, clearance, almostTouch, containment
      const outPtr = (wasm.mk_scratch_ensure(64) + 7) & ~7;
      expect(wasm.mk_solid_grounded(box, 0.0, 1e-4, outPtr)).toBe(1);
      expect(wasm.mk_solid_grounded(box, 0.2, 1e-4, outPtr)).toBe(0);

      const farBox = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 1.05, 0.5, 0);
      expect(wasm.mk_solid_clearance(box, farBox, outPtr)).toBe(1);
      expect(new Float64Array(wasm.memory.buffer, outPtr, 1)[0]).toBeCloseTo(0.05, 5);
      expect(wasm.mk_solid_almost_touch(box, farBox, 0.01, 0.1, outPtr)).toBe(1);

      // Touching boxes (flush face contact) -> status 3 (touching), distance 0, NOT penetrating (2)
      const touchBox = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 1.0, 0.5, 0);
      expect(wasm.mk_solid_clearance(box, touchBox, outPtr)).toBe(3);
      {
        const cf = new Float64Array(wasm.memory.buffer, outPtr, 7);
        expect(cf[0]).toBeCloseTo(0, 9);
        expect(cf[1]).toBeCloseTo(0.5, 6);
        expect(cf[4]).toBeCloseTo(0.5, 6);
      }
      expect(wasm.mk_solid_almost_touch(box, touchBox, 1e-4, 0.01, outPtr)).toBe(0);
      expect(wasm.mk_solid_almost_touch(box, touchBox, 0, 0.01, outPtr)).toBe(1);

      // Disjoint witness coordinates must be XYZ (not barycentric weights) and match distance
      const sepBox = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 2.0, 0.5, 0);
      expect(wasm.mk_solid_clearance(box, sepBox, outPtr)).toBe(1);
      {
        const cf = new Float64Array(wasm.memory.buffer, outPtr, 7);
        expect(cf[0]).toBeCloseTo(1.0, 6);
        expect(cf[1]).toBeCloseTo(0.5, 6);
        expect(cf[4]).toBeCloseTo(1.5, 6);
        const wDist = Math.hypot(
          (cf[1] as number) - (cf[4] as number),
          (cf[2] as number) - (cf[5] as number),
          (cf[3] as number) - (cf[6] as number),
        );
        expect(wDist).toBeCloseTo(cf[0] as number, 6);
      }

      // Strict containment inside outer box -> status 4 (contained), real surface distance 0.4
      const innerBox = wasm.mk_solid_box(0.2, 0.2, 0.2, 1, 1, 1, 0, 0.5, 0);
      expect(wasm.mk_solid_clearance(box, innerBox, outPtr)).toBe(4);
      {
        const cf = new Float64Array(wasm.memory.buffer, outPtr, 7);
        expect(cf[0]).toBeCloseTo(0.4, 6);
      }
      expect(wasm.mk_solid_almost_touch(box, innerBox, 0, 1.0, outPtr)).toBe(0);

      // G02 / S09: reject invalid segment counts and singular zero scale at ABI boundary
      expect(wasm.mk_solid_box(1, 1, 1, 0, 1, 1, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_cylinder(0.5, 0.5, 1, 2, 1, 0, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_cylinder(0.5, 0.5, 1, 8, 0, 0, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_sphere(1, 2, 8, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_sphere(1, 8, 1, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_capsule(0.5, -0.1, 6, 16, 0, 0, 0)).toBe(0n);
      expect(wasm.mk_solid_capsule(0.5, 0.5, 1, 16, 0, 0, 0)).toBe(0n);
      const zeroScalePtr = stageF64(wasm, [0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0]);
      expect(wasm.mk_solid_transform(box, zeroScalePtr, SOLID_FLAG_TRS_PIVOT)).toBe(0n);
      expect(inspect(wasm, box).flags & 4).toBe(4); // valid_solid bit set on healthy box

      // G20: closed torus loft (8 rings x 6 verts) welds ring 0 without duplication (48V / 48F / chi=0)
      const torusRings: number[] = [];
      for (let r = 0; r < 8; r++) {
        const theta = (2 * Math.PI * r) / 8;
        const ct = Math.cos(theta);
        const st = Math.sin(theta);
        for (let k = 0; k < 6; k++) {
          const phi = (2 * Math.PI * k) / 6;
          const rad = 1.0 + 0.25 * Math.cos(phi);
          const y = 0.25 * Math.sin(phi);
          torusRings.push(rad * ct, y, rad * st);
        }
      }
      const [trPtr, tlPtr] = stagePair(
        wasm,
        new Float64Array(torusRings),
        new Uint32Array(Array(8).fill(6)),
      );
      const closedLoft = wasm.mk_solid_loft(trPtr, 48, tlPtr, 8, 2);
      expect(closedLoft).not.toBe(0n);
      const cli = inspect(wasm, closedLoft);
      expect(cli.vertCount).toBe(48);
      expect(cli.faceCount).toBe(48);
      expect(cli.watertight).toBe(true);
      expect(cli.manifold).toBe(true);
      expect(cli.eulerChar).toBe(0);
      expect(cli.volume).toBeGreaterThan(0);
      expect(cli.flags & 4).toBe(4);

      // Export render mesh (interleaved + weighted normals) via BuiltMesh views
      expect(wasm.mk_solid_export_render(unwrapped, 1, 2, 35)).toBe(0);
      const metaPtr = (wasm.mk_scratch_ensure(64) + 7) & ~7;
      expect(wasm.mk_mesh_built_meta(unwrapped, metaPtr)).toBe(0);
      const meta = new Uint32Array(wasm.memory.buffer, metaPtr, 16);
      expect(meta[0]).toBeGreaterThan(0); // vertexCount
      expect(meta[4]).toBeGreaterThan(0); // interleavedByteLen
      expect(meta[7]).toBeGreaterThan(0); // indexCount
      expect(meta[9]).toBe(1); // submeshCount

      // Single-material slot authority: never-assigned -> ['Default'] slot 0; single 'visor' -> ['visor'] slot 0
      const decoder = new TextDecoder();
      const readSlotName = (h: bigint, slot: number): string => {
        const sp = (wasm.mk_scratch_ensure(16) + 7) & ~7;
        expect(wasm.mk_mesh_built_slot_name(h, slot, sp)).toBe(0);
        const [p, l] = new Uint32Array(wasm.memory.buffer, sp, 2);
        return decoder.decode(new Uint8Array(wasm.memory.buffer, p as number, l as number));
      };
      expect(readSlotName(unwrapped, 0)).toBe('Default');
      expect(wasm.mk_mesh_built_slot_name(unwrapped, 1, metaPtr)).toBe(-1);

      const nameBytes = new TextEncoder().encode('visor');
      const namePtr = (wasm.mk_scratch_ensure(nameBytes.byteLength + 8) + 7) & ~7;
      new Uint8Array(wasm.memory.buffer, namePtr, nameBytes.byteLength).set(nameBytes);
      const visorBox = wasm.mk_solid_assign_material(
        box,
        SOLID_DIR.ALL,
        35,
        namePtr,
        nameBytes.byteLength,
        0,
      );
      expect(visorBox).not.toBe(0n);
      expect(wasm.mk_solid_export_render(visorBox, 1, 2, 35)).toBe(0);
      expect(wasm.mk_mesh_built_meta(visorBox, metaPtr)).toBe(0);
      expect(new Uint32Array(wasm.memory.buffer, metaPtr, 16)[9]).toBe(1);
      expect(wasm.mk_mesh_built_submesh_meta(visorBox, 0, metaPtr)).toBe(0);
      expect(new Uint32Array(wasm.memory.buffer, metaPtr, 5)[4]).toBe(0);
      expect(readSlotName(visorBox, 0)).toBe('visor');
      expect(wasm.mk_mesh_built_slot_name(visorBox, 1, metaPtr)).toBe(-1);

      // FLAG_CONSUME drops original only on success (rollback safety on invalid error)
      const orig = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 1.0, 0, 0);
      expect(wasm.mk_solid_bevel(orig, 0, 35, 25, 0.05, 1, SOLID_FLAG_CONSUME, 1e-5)).toBe(0n);
      expect(inspect(wasm, orig).volume).toBeCloseTo(1, 5);
      const next = wasm.mk_solid_mirror(orig, 0, 1e-4, SOLID_FLAG_CONSUME);
      expect(next).not.toBe(0n);
      expect(inspect(wasm, next).faceCount).toBe(12);
      expect(wasm.mk_solid_clone(orig)).toBe(0n);

      // Dynamic loader test
      expect(typeof loadModelingKernel).toBe('function');

      // New P0-02/P0-03 ABI exports: mk_solid_project_box_uv, mk_solid_materials, mk_solid_export_render_ext, diag
      const rawBox = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
      expect(wasm.mk_solid_export_render_ext(rawBox, 1, 2, Number.NaN, Number.NaN, 0)).toBe(0);
      expect(wasm.mk_mesh_built_diag_len(rawBox)).toBeGreaterThanOrEqual(1);
      const dPtr = (wasm.mk_scratch_ensure(16) + 7) & ~7;
      expect(wasm.mk_mesh_built_diag(rawBox, 0, dPtr)).toBe(0);
      const [dp, dl] = new Uint32Array(wasm.memory.buffer, dPtr, 2);
      const diagJson = decoder.decode(
        new Uint8Array(wasm.memory.buffer, dp as number, dl as number),
      );
      expect(diagJson).toContain('auto-unwrapped-missing-uv0');

      const scaled = wasm.mk_solid_project_box_uv(rawBox, 4.0, 0);
      expect(scaled).not.toBe(0n);
      const singleArr = stageU64(wasm, [scaled]);
      const joinedScaled = wasm.mk_solid_merge(singleArr, 1, 0);
      expect(joinedScaled).not.toBe(0n);
      const readPeakUv = (h: bigint): number => {
        expect(wasm.mk_solid_export_render_ext(h, 0, 2, Number.NaN, Number.NaN, 0)).toBe(0);
        const mp = (wasm.mk_scratch_ensure(64) + 7) & ~7;
        expect(wasm.mk_mesh_built_meta(h, mp)).toBe(0);
        const count = new Uint32Array(wasm.memory.buffer, mp, 16)[8] as number;
        for (let i = 0; i < count; i++) {
          expect(wasm.mk_mesh_built_channel_meta(h, i, mp)).toBe(0);
          const [kind, , ptr, bytes] = new Uint32Array(wasm.memory.buffer, mp, 4);
          if (kind === 2) {
            const uv = new Float32Array(wasm.memory.buffer, ptr as number, (bytes as number) / 4);
            let peak = 0;
            for (const v of uv) peak = Math.max(peak, Math.abs(v));
            return peak;
          }
        }
        return -1;
      };
      expect(readPeakUv(scaled)).toBeCloseTo(0.125, 5);
      expect(readPeakUv(joinedScaled)).toBeCloseTo(0.125, 5);

      // mk_solid_materials reads live Rust faces ('visor' only, no phantom 'Default')
      const mPtr = (wasm.mk_scratch_ensure(16) + 7) & ~7;
      expect(wasm.mk_solid_materials(visorBox, mPtr)).toBe(0);
      const [mp, mLen, mCount] = new Uint32Array(wasm.memory.buffer, mPtr, 3);
      expect(mCount).toBe(1);
      const mBytes = new Uint8Array(wasm.memory.buffer, mp as number, mLen as number);
      const sLen = new DataView(mBytes.buffer, mBytes.byteOffset, mBytes.byteLength).getUint32(
        0,
        true,
      );
      expect(decoder.decode(mBytes.subarray(4, 4 + sLen))).toBe('visor');
    });
  });

  it('shares one Arena<EditMesh> between legacy and solid handles with explicit ownership guards', () => {
    const legacyH = wasm.mk_mesh_create();
    expect(legacyH).not.toBe(0n);
    const scopeA = wasm.mk_solid_scope_push();
    const solidA = wasm.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
    const scopeB = wasm.mk_solid_scope_push();
    const solidB = wasm.mk_solid_box(2, 2, 2, 1, 1, 1, 0, 0, 0);

    // Unified arena counts all 3 meshes without double counting; solid count tracks only solid-owned (2).
    expect(wasm.mk_live_meshes()).toBe(3);
    expect(wasm.mk_solid_live_count()).toBe(2);
    expect(liveModelingKernelArenaHandles(wasm)).toBe(3);

    // Legacy cannot drop or overwrite a solid-owned handle.
    expect(wasm.mk_mesh_dispose(solidA)).toBe(-1);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');
    expect(wasm.mk_mesh_assign(solidA, legacyH)).toBe(-1);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');

    // Solid cannot drop or consume a legacy-owned handle.
    expect(wasm.mk_solid_drop(legacyH)).toBe(-1);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');
    expect(wasm.mk_solid_mirror(legacyH, 0, 1e-4, SOLID_FLAG_CONSUME)).toBe(0n);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');

    // Cross-scope consume is refused (solidA belongs to scopeA while current scope is scopeB).
    expect(wasm.mk_solid_mirror(solidA, 0, 1e-4, SOLID_FLAG_CONSUME)).toBe(0n);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');

    // Duplicate handle list with FLAG_CONSUME safely deduplicates and consumes once.
    const dupArr = stageU64(wasm, [solidB, solidB]);
    const merged = wasm.mk_solid_merge(dupArr, 2, SOLID_FLAG_CONSUME);
    expect(merged).not.toBe(0n);
    expect(wasm.mk_solid_live_count()).toBe(2);

    // Promoting out of top-level scope keeps root-promoted handle solid-owned (owner = 0).
    const keepPtr = stageU64(wasm, [merged]);
    expect(wasm.mk_solid_scope_pop(scopeB, keepPtr, 1)).toBe(0);
    const keepPtr2 = stageU64(wasm, [merged]);
    expect(wasm.mk_solid_scope_pop(scopeA, keepPtr2, 1)).toBe(1);
    expect(wasm.mk_solid_live_count()).toBe(1);
    expect(wasm.mk_mesh_dispose(merged)).toBe(-1);
    expect(readSolidKernelError(wasm).code).toBe('kernel-precondition');
    expect(wasm.mk_solid_drop(merged)).toBe(0);
    expect(wasm.mk_solid_live_count()).toBe(0);

    // Legacy handle stayed live throughout and cleans up cleanly.
    expect(wasm.mk_live_meshes()).toBe(1);
    expect(wasm.mk_mesh_dispose(legacyH)).toBe(0);
    expect(liveModelingKernelArenaHandles(wasm)).toBe(0);
  });

  it('coalesces concurrent loadModelingKernel() calls, retries after failure, and serves Solid ops on poly', async () => {
    const fullBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel.wasm'));
    const polyBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel_poly.wasm'));
    const origFetch = globalThis.fetch;
    unloadModelingKernelWasm();
    let calls = 0;
    const fetchSpy = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('boom', { status: 503 });
      }
      return new Response(fullBytes, {
        status: 200,
        headers: { 'content-type': 'application/wasm' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await expect(loadModelingKernelBrowser()).rejects.toThrow(/HTTP 503/);
      expect(getModelingKernelWasm()).toBeUndefined();
      // Retry succeeds and concurrent callers share ONE fetch + ONE instance.
      const [a, b] = await Promise.all([loadModelingKernelBrowser(), loadModelingKernelBrowser()]);
      expect(calls).toBe(2);
      expect(a).toBe(b);
      expect(getLoadedModelingKernelTier()).toBe('full');
    } finally {
      vi.stubGlobal('fetch', origFetch);
      unloadModelingKernelWasm();
    }

    // Slim runtime-poly carrier also exposes full mk_solid_* ABI on the single runtime.
    const poly = initModelingKernelPolyWasmSync(polyBytes);
    try {
      expect(getLoadedModelingKernelTier()).toBe('poly');
      const box = poly.mk_solid_box(1, 1, 1, 1, 1, 1, 0, 0, 0);
      expect(box).not.toBe(0n);
      expect(poly.mk_solid_live_count()).toBe(1);
      expect(poly.mk_live_meshes()).toBe(1);
      expect(() => unloadModelingKernelWasm()).toThrow(/remain allocated/);
      expect(poly.mk_solid_drop(box)).toBe(0);
    } finally {
      unloadModelingKernelWasm();
    }

    wasm = initModelingKernelWasmSync(fullBytes);
  });
});
