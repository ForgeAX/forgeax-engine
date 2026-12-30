import { readFileSync } from 'node:fs';
import {
  deriveVertexLayoutProjection,
  unpackInterleavedVertexAttributes,
  validateMeshPayload,
} from '@forgeax/engine-geometry';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel/wasm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadModeling, modelingScope } from '../composable/index';
import type { NormalMode } from '../finish';
import { model } from '../model';
import { sel } from '../selectors';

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

function posKey(x: number, y: number, z: number): string {
  return `${Math.round(x * 1e7)},${Math.round(y * 1e7)},${Math.round(z * 1e7)}`;
}

function normalSetsByPos(
  pos: Float32Array,
  norm: Float32Array,
): Map<string, [number, number, number][]> {
  const map = new Map<string, [number, number, number][]>();
  for (let i = 0; i < pos.length; i += 3) {
    const k = posKey(pos[i] as number, pos[i + 1] as number, pos[i + 2] as number);
    let list = map.get(k);
    if (list === undefined) {
      list = [];
      map.set(k, list);
    }
    list.push([norm[i] as number, norm[i + 1] as number, norm[i + 2] as number]);
  }
  return map;
}

function l2(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function hausdorffNormals(
  posA: Float32Array,
  normA: Float32Array,
  posB: Float32Array,
  normB: Float32Array,
): number {
  const ma = normalSetsByPos(posA, normA);
  const mb = normalSetsByPos(posB, normB);
  expect(ma.size).toBe(mb.size);
  let worst = 0;
  for (const [k, sa] of ma) {
    const sb = mb.get(k);
    expect(sb).toBeDefined();
    if (sb === undefined) continue;
    for (const na of sa) {
      let best = Number.POSITIVE_INFINITY;
      for (const nb of sb) best = Math.min(best, l2(na, nb));
      worst = Math.max(worst, best);
    }
    for (const nb of sb) {
      let best = Number.POSITIVE_INFINITY;
      for (const na of sa) best = Math.min(best, l2(na, nb));
      worst = Math.max(worst, best);
    }
  }
  return worst;
}

function readSeparateOrUnpack(mesh: MeshAsset): {
  position: Float32Array;
  normal: Float32Array;
  uv: Float32Array;
} {
  if (mesh.attributeStorage === 'interleaved') {
    const a = unpackInterleavedVertexAttributes(
      mesh.vertices,
      deriveVertexLayoutProjection(mesh.attributes),
    ) as unknown as Record<string, Float32Array>;
    return {
      position: a.position as Float32Array,
      normal: a.normal as Float32Array,
      uv: a.uv as Float32Array,
    };
  }
  return {
    position: mesh.attributes.position as Float32Array,
    normal: mesh.attributes.normal as Float32Array,
    uv: mesh.attributes.uv as Float32Array,
  };
}

function uCapAreaAndInversions(mesh: MeshAsset): { area: number; inversions: number } {
  const { position } = readSeparateOrUnpack(mesh);
  const idx = mesh.indices;
  expect(idx).toBeDefined();
  if (idx === undefined) return { area: 0, inversions: 0 };
  let area = 0;
  let inversions = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = (idx[i] as number) * 3;
    const i1 = (idx[i + 1] as number) * 3;
    const i2 = (idx[i + 2] as number) * 3;
    const az = position[i0 + 2] as number;
    const bz = position[i1 + 2] as number;
    const cz = position[i2 + 2] as number;
    if (Math.abs(az - 1) < 1e-5 && Math.abs(bz - 1) < 1e-5 && Math.abs(cz - 1) < 1e-5) {
      const e1x = (position[i1] as number) - (position[i0] as number);
      const e1y = (position[i1 + 1] as number) - (position[i0 + 1] as number);
      const e2x = (position[i2] as number) - (position[i0] as number);
      const e2y = (position[i2 + 1] as number) - (position[i0 + 1] as number);
      const signedZ = 0.5 * (e1x * e2y - e1y * e2x);
      area += Math.abs(signedZ);
      if (signedZ < -1e-9) inversions += 1;
    }
  }
  return { area, inversions };
}

function peakAbsUv(mesh: MeshAsset): number {
  const { uv } = readSeparateOrUnpack(mesh);
  let peak = 0;
  for (let i = 0; i < uv.length; i++) {
    peak = Math.max(peak, Math.abs(uv[i] as number));
  }
  return peak;
}

describe('P0-02 + P0-03 single-authority exporter & persistent attributes parity', () => {
  beforeAll(async () => {
    await loadModeling();
    ensureWasm();
  });

  afterEach(() => {
    expect(liveSolids()).toBe(0);
  });

  it('U-shaped concave cap exports area 7 and 0 inversions across flat, smooth, and weighted', () => {
    modelingScope((m) => {
      const u = m
        .extrude(
          m.poly([
            [0, 0],
            [3, 0],
            [3, 3],
            [2, 3],
            [2, 1],
            [1, 1],
            [1, 3],
            [0, 3],
          ]),
          1,
        )
        .unwrapUvs({ mode: 'box', scale: 1 });
      for (const normals of ['flat', 'smooth', 'weighted'] as const) {
        const asset = u.toMeshAsset({ key: `u-${normals}`, normals, storage: 'separate' }).unwrap();
        const stats = uCapAreaAndInversions(asset);
        expect(stats.area).toBeCloseTo(7, 4);
        expect(stats.inversions).toBe(0);
      }
    });
  });

  it('matches edit vs Solid normals within Hausdorff L2 <= 1e-5 for torus (8,24) and beveled unit box', () => {
    const cases: readonly {
      readonly label: string;
      readonly edit: NormalMode;
      readonly solid: {
        readonly normals: 'flat' | 'smooth' | 'weighted' | 'autoSmooth';
        readonly sharpAngleDeg?: number;
        readonly bevelBorrowDeg?: number;
        readonly split?: 'seams';
      };
    }[] = [
      { label: 'flat', edit: { mode: 'flat' }, solid: { normals: 'flat' } },
      { label: 'smooth', edit: { mode: 'smooth' }, solid: { normals: 'smooth' } },
      { label: 'weighted', edit: { mode: 'weighted' }, solid: { normals: 'weighted' } },
      {
        label: 'weighted-borrow-35',
        edit: { mode: 'weighted', bevelBorrow: 35 },
        solid: { normals: 'weighted', bevelBorrowDeg: 35 },
      },
      {
        label: 'autoSmooth-36',
        edit: { mode: 'autoSmooth', angle: 36 },
        solid: { normals: 'autoSmooth', sharpAngleDeg: 36 },
      },
    ];

    // Torus: Solid (segments=24, tubeSegments=8) -> radialSegments=24, tubularSegments=8
    const editTorus = model();
    editTorus.torus({ radius: 0.013, tube: 0.0012, radialSegments: 24, tubularSegments: 8 });
    editTorus.uv.project({ mode: 'box', scale: 1 });

    const editBox = model();
    editBox.box({ size: [1, 1, 1] });
    editBox.bevel(sel.edges.dihedral('>', 25), { width: 0.08, segments: 2 });
    editBox.uv.project({ mode: 'box', scale: 1 });

    modelingScope((m) => {
      const solidTorus = m
        .torus(0.013, 0.0012, { segments: 24, tubeSegments: 8 })
        .unwrapUvs({ mode: 'box', scale: 1 });
      const solidBox = m
        .box(1)
        .bevel('all', { width: 0.08, segments: 2 })
        .unwrapUvs({ mode: 'box', scale: 1 });

      for (const c of cases) {
        const et = editTorus.toMesh({ normals: c.edit }).unwrap().mesh;
        const st = solidTorus.toMeshAsset({ key: `t-${c.label}`, ...c.solid }).unwrap();
        const etA = readSeparateOrUnpack(et);
        const stA = readSeparateOrUnpack(st);
        expect(
          hausdorffNormals(etA.position, etA.normal, stA.position, stA.normal),
        ).toBeLessThanOrEqual(1e-5);

        const eb = editBox.toMesh({ normals: c.edit }).unwrap().mesh;
        const sb = solidBox.toMeshAsset({ key: `b-${c.label}`, ...c.solid }).unwrap();
        const ebA = readSeparateOrUnpack(eb);
        const sbA = readSeparateOrUnpack(sb);
        expect(
          hausdorffNormals(ebA.position, ebA.normal, sbA.position, sbA.normal),
        ).toBeLessThanOrEqual(1e-5);
      }

      // Smooth without explicit sharpAngleDeg must NOT silently apply a 40° cutoff.
      const smoothNoCutoff = solidBox
        .toMeshAsset({ key: 'b-smooth-open', normals: 'smooth' })
        .unwrap();
      const auto40 = solidBox
        .toMeshAsset({ key: 'b-auto-40', normals: 'autoSmooth', sharpAngleDeg: 40 })
        .unwrap();
      const sA = readSeparateOrUnpack(smoothNoCutoff);
      const aA = readSeparateOrUnpack(auto40);
      expect(hausdorffNormals(sA.position, sA.normal, aA.position, aA.normal)).toBeGreaterThan(
        1e-2,
      );

      // Invalid export option combinations fail loudly.
      expect(solidBox.toMeshAsset({ key: 'bad1', normals: 'autoSmooth' }).ok).toBe(false);
      expect(solidBox.toMeshAsset({ key: 'bad2', normals: 'flat', split: 'seams' }).ok).toBe(false);
      expect(solidBox.toMeshAsset({ key: 'bad3', normals: 'smooth', bevelBorrowDeg: 35 }).ok).toBe(
        false,
      );
    });
  });

  it('persists baked box UV scale across single join and mixed-scale join', () => {
    modelingScope((m) => {
      const a = m.box(1, { material: 'alloy' });
      const s4 = a.unwrapUvs({ mode: 'box', scale: 4 });
      const s1 = m
        .box(1, { material: 'trim' })
        .unwrapUvs({ mode: 'box', scale: 1 })
        .translate([3, 0, 0]);

      const mS4 = s4.toMeshAsset({ key: 's4', storage: 'separate' }).unwrap();
      const mJoinSingle = m.join([s4]).toMeshAsset({ key: 'js', storage: 'separate' }).unwrap();
      expect(peakAbsUv(mS4)).toBeCloseTo(0.125, 5);
      expect(peakAbsUv(mJoinSingle)).toBeCloseTo(0.125, 5);

      const mMixed = m.join([s1, s4]).toMeshAsset({ key: 'jm', storage: 'separate' }).unwrap();
      const { position, uv } = readSeparateOrUnpack(mMixed);
      let peakLeft = 0;
      let peakRight = 0;
      for (let i = 0; i < position.length / 3; i++) {
        const x = position[i * 3] as number;
        const uPeak = Math.max(Math.abs(uv[i * 2] as number), Math.abs(uv[i * 2 + 1] as number));
        if (x < 1.5) peakRight = Math.max(peakRight, uPeak);
        else peakLeft = Math.max(peakLeft, uPeak);
      }
      expect(peakLeft).toBeCloseTo(0.5, 5);
      expect(peakRight).toBeCloseTo(0.125, 5);
    });
  });

  it('reads inspect().materials live from Rust faces and matches exported materialSlots', () => {
    modelingScope((m) => {
      const plain = m.box(1).unwrapUvs({ mode: 'box' });
      expect(m.inspect(plain).unwrap().materials).toEqual(['Default']);
      expect(plain.toMeshAsset({ key: 'plain' }).unwrap().materialSlots).toEqual([
        { slotName: 'Default' },
      ]);

      const alloy = m.box(1, { material: 'alloy' }).unwrapUvs({ mode: 'box' });
      expect(m.inspect(alloy).unwrap().materials).toEqual(['alloy']);
      expect(alloy.toMeshAsset({ key: 'alloy' }).unwrap().materialSlots).toEqual([
        { slotName: 'alloy' },
      ]);

      const overwritten = alloy.material('visor', 'all');
      expect(m.inspect(overwritten).unwrap().materials).toEqual(['visor']);
      expect(overwritten.toMeshAsset({ key: 'visor' }).unwrap().materialSlots).toEqual([
        { slotName: 'visor' },
      ]);

      const partial = plain.material('trim', 'top');
      expect(m.inspect(partial).unwrap().materials).toEqual(['Default', 'trim']);
      expect(
        partial
          .toMeshAsset({ key: 'partial' })
          .unwrap()
          .materialSlots.map((s) => s.slotName),
      ).toEqual(['Default', 'trim']);

      // Mixed missing UV auto-box-projects only missing faces while preserving authored UVs.
      const scaledAlloy = m.box(1, { material: 'alloy' }).unwrapUvs({ mode: 'box', scale: 0.25 });
      const mixedUv = m.join([scaledAlloy, m.box(1, { at: [3, 0, 0] })]);
      const mixedRes = mixedUv.toMeshAsset({ key: 'mixed-uv' });
      expect(mixedRes.ok).toBe(true);
      if (mixedRes.ok) {
        expect(mixedRes.value.materialSlots.map((s) => s.slotName)).toEqual(['Default', 'alloy']);
        let maxAbsU = 0;
        for (let i = 6; i < mixedRes.value.vertices.length; i += 12) {
          const u = mixedRes.value.vertices[i] as number;
          const v = mixedRes.value.vertices[i + 1] as number;
          expect(Number.isFinite(u) && Number.isFinite(v)).toBe(true);
          if (Math.abs(u) > maxAbsU) maxAbsU = Math.abs(u);
        }
        // Untouched scale=0.25 alloy faces keep U reaching +/-2 (not overwritten to scale=1 +/-0.5).
        expect(maxAbsU).toBeGreaterThan(1.5);
      }
    });
  });

  it('solid.finish({ packageId, materials }) derives real 16-byte Pack GUIDs matching Model.finish', () => {
    const pkgRes = PackageId.parse('01900000-0000-7000-8000-00000000b102');
    expect(pkgRes.ok).toBe(true);
    if (!pkgRes.ok) return;
    const packageId = pkgRes.value;

    const inlineMat: MaterialAsset = Object.freeze({
      kind: 'material',
      baseColorFactor: [0.2, 0.3, 0.4, 1],
      metallicFactor: 0.9,
      roughnessFactor: 0.35,
    });

    modelingScope((m) => {
      const solid = m
        .box(1, { material: 'alloy' })
        .material('glass', 'front')
        .unwrapUvs({ mode: 'box' });
      const finished = solid
        .finish({
          key: 'panel',
          packageId,
          materials: { alloy: 'material/steel', glass: inlineMat },
        })
        .unwrap();

      const mesh = finished['mesh/panel'];
      expect(mesh?.kind).toBe('mesh');
      if (mesh?.kind !== 'mesh') return;
      expect(validateMeshPayload(mesh)).toBeNull();
      expect(finished['material/glass']).toBe(inlineMat);
      expect(mesh.materialSlots).toHaveLength(2);
      const alloySlot = mesh.materialSlots.find((s) => s.slotName === 'alloy');
      const glassSlot = mesh.materialSlots.find((s) => s.slotName === 'glass');
      const alloyMat = alloySlot?.defaultMaterial;
      const glassMat = glassSlot?.defaultMaterial;
      expect(alloyMat).toBeInstanceOf(Uint8Array);
      expect(glassMat).toBeInstanceOf(Uint8Array);
      if (!(alloyMat instanceof Uint8Array) || !(glassMat instanceof Uint8Array)) return;
      expect(alloyMat.byteLength).toBe(16);
      expect(AssetGuid.equals(alloyMat, AssetGuid.derive(packageId, 'material/steel'))).toBe(true);
      expect(glassMat.byteLength).toBe(16);
      expect(AssetGuid.equals(glassMat, AssetGuid.derive(packageId, 'material/glass'))).toBe(true);

      // Missing packageId at runtime fails loudly instead of silently dropping bindings.
      const missingPkg = solid.finish({
        key: 'panel',
        materials: { alloy: 'material/steel', glass: inlineMat },
      } as never);
      expect(missingPkg.ok).toBe(false);
    });
  });

  it('Model.finish without normals records smooth (matching export_mesh default)', () => {
    const legacy = model();
    legacy.box({ size: [1, 1, 1] });
    legacy.bevel(sel.edges.dihedral('>', 25), { width: 0.08, segments: 2 });
    legacy.uv.project({ mode: 'box', scale: 1 });
    const smoothMesh = legacy.toMesh({ normals: { mode: 'smooth' } }).unwrap().mesh;
    const weightedMesh = legacy.toMesh({ normals: { mode: 'weighted' } }).unwrap().mesh;
    const finished = legacy.finish({ key: 'box-default' }).unwrap();
    const defaultMesh = finished['mesh/box-default'] as MeshAsset;

    expect(legacy.inspect().normals).toEqual({ mode: 'smooth' });
    const sA = readSeparateOrUnpack(smoothMesh);
    const wA = readSeparateOrUnpack(weightedMesh);
    const dA = readSeparateOrUnpack(defaultMesh);
    expect(hausdorffNormals(dA.position, dA.normal, sA.position, sA.normal)).toBe(0);
    expect(hausdorffNormals(dA.position, dA.normal, wA.position, wA.normal)).toBeGreaterThan(1e-2);
  });
});
