import { readFileSync } from 'node:fs';
import {
  initModelingKernelWasmSync,
  liveRustImageCount,
  liveRustMeshCount,
  liveRustSurfaceCount,
  modelingKernelWasmUrl,
  rustExtLiveCorrespondCount,
} from '@forgeax/modeling-kernel';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  bakeCorrespond,
  bakeLowpoly,
  bakeMaps,
  dilateAtlas,
  evaluateBakeMaps,
  resolveBakeCages,
} from '../bake';
import type { BakeMapKind } from '../compute/job';
import { facesVolume } from '../geom';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { proceduralMaterials } from '../materials';
import { model } from '../model';
import {
  arrayGeometry,
  buildLowpoly,
  buildPipeNetwork,
  cutPanelLine,
  rotateMatrix,
  scaleMatrix,
} from '../recipes/index';
import { Selector, sel } from '../selectors';
import {
  createModelPbrSurface,
  exportPbrTextureAssets,
  generatePerlinFbm,
  textureAssetToRustImage,
} from '../surface-kernel';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

describe('Modeling operations and WASM resource lifetime', () => {
  it('verifies geometric quantities and zero leaked WASM handles across box -> tag -> assign -> inset -> extrude -> transform -> subdivide', () => {
    const m = model();
    m.box({ size: [2, 2, 2], segments: [1, 1, 1], label: 'base' });
    m.attributes(sel.facing('+y'), { tag: 'roof' });
    m.attributes(sel.tag('roof'), { material: 'Trim' });
    m.inset(sel.tag('roof'), { thickness: 0.25, region: 'merged', label: 'cap' });
    m.extrude(sel.createdBy('cap', 'inner'), { distance: 0.8, region: 'merged', label: 'tower' });
    m.transform(sel.createdBy('tower', 'top'), [1, 0, 0, 0, 0, 1, 0, 0.2, 0, 0, 1, 0]);
    m.transform(sel.createdBy('tower', 'top'), scaleMatrix([0.9, 1, 0.9], [0, 2, 0]), {
      pivot: [0, 2, 0],
    });
    m.transform(sel.all(), rotateMatrix('y', 30));
    m.subdivide(sel.all(), { levels: 2, scheme: 'catmullClark', boundary: 'edgeAndCorner' });
    m.uv.project({ mode: 'box', scale: 1 });

    const finished = m.finish({ key: 'tower' }).unwrap();
    const mesh = finished['mesh/tower'];
    const compacted = m.editMesh.compact().mesh;
    expect(compacted.faceCount).toBe(224);
    expect(compacted.vertexCount).toBe(226);
    expect(facesVolume(compacted, compacted.faces())).toBeGreaterThan(5.0);
    expect(mesh?.materialSlots.map((s) => s.slotName)).toEqual(['Default', 'Trim']);
    expect(mesh?.indices?.length).toBe(224 * 6);
    m.dispose();
    expect(liveRustMeshCount()).toBe(0);
  });

  it('keeps the active store across queries, subdivision, and rollback', () => {
    const prev = invariantChecksEnabled();
    checkInvariants(false);
    try {
      const m = model();
      try {
        m.box({ size: [2, 2, 2], segments: [1, 1, 1], tag: 'part' });
        expect(m.store.backend).toBe('rust');

        // layer now runs natively in Rust on top of a Rust box
        m.layer(sel.facing('+y'), { offset: 0.05, thickness: 0.05 });
        expect(m.store.backend).toBe('rust');
        const facesAfterLayer = m.editMesh.faceCount;
        expect(facesAfterLayer).toBeGreaterThan(6);

        // bakeGroups, bounds, and inspect stay natively on Rust without TS sync roundtrips
        m.attributes(sel.all(), { bakeGroups: { parts: [{ tag: 'part' }] } });
        expect(m.store.backend).toBe('rust');
        expect(m.bounds(sel.all()).ok).toBe(true);
        expect(m.store.backend).toBe('rust');
        expect(m.inspect().faces).toBe(facesAfterLayer);
        expect(m.store.backend).toBe('rust');

        const quality = m.meshQuality();
        expect(quality.ok).toBe(true);
        expect(m.store.backend).toBe('rust');
        const facesAfterTri = m.editMesh.faceCount;
        expect(m.store.backend).toBe('rust');
        expect(facesAfterTri).toBe(facesAfterLayer);

        const subReport = m.subdivide(sel.all(), { levels: 1, scheme: 'simple' });
        expect(subReport.error).toBeUndefined();
        expect(subReport.status).toBe('ok');
        expect(m.editMesh.faceCount).toBeGreaterThan(facesAfterTri);
        const extrudeReport = m.extrude(sel.facing('+y'), { distance: 0.2, region: 'merged' });
        expect(extrudeReport.error).toBeUndefined();
        expect(extrudeReport.status).toBe('ok');
        expect(m.store.backend).toBe('rust');
        expect(m.store.faceCount).toBeGreaterThan(facesAfterTri);
        const facesAfterSubdiv = m.store.faceCount;

        // m.try() failure rolls back cleanly
        const rolled = m.try((inner) => {
          inner.extrude(sel.tag('missing-tag'), { distance: 0.5, region: 'merged' });
        });
        expect(rolled.ok).toBe(false);
        expect(m.poisoned).toBeUndefined();
        expect(m.editMesh.faceCount).toBe(facesAfterSubdiv);
      } finally {
        m.dispose();
      }
      expect(liveRustMeshCount()).toBe(0);
    } finally {
      checkInvariants(prev);
    }
  });

  it('exports a mirrored and offset part with packed UVs', () => {
    const m = model();
    try {
      m.box({ size: [1, 2, 2], center: [0.5, 0, 0] });
      m.delete(sel.facing('-x'));
      m.mirror({ axis: 'x' });
      m.offset(sel.facing('+y'), { distance: 0.4, region: 'merged', label: 'cap' });
      // Also exercise BVH sel.thin on a thin cap
      m.attributes(sel.thin(5.0), { tag: 'measured' });
      m.attributes(sel.edges.dihedral('>', 60), { seam: true });
      m.uv.unwrap({ seams: 'marked' });
      m.uv.pack({ resolution: 1024, padding: 8 });
      const asset = m.finish({ key: 'part' }).unwrap()['mesh/part'];
      const mesh = m.readSnapshot();
      expect(mesh.faceCount).toBeGreaterThanOrEqual(10);
      expect(mesh.vertexCount).toBeGreaterThanOrEqual(12);
      expect(mesh.edgeCount).toBeGreaterThanOrEqual(20);
      expect(mesh.channels.has('uv0')).toBe(true);
      expect(asset?.attributes.uv).toBeDefined();
      expect(facesVolume(mesh, mesh.faces())).toBeGreaterThan(8);
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });

  it('bakes a model into a PBR surface stack and exports its mip chain', () => {
    const m = model();
    m.box({ size: [2, 0.5, 2], center: [0, 0.25, 0], label: 'base' });
    m.inset(sel.facing('+y'), { thickness: 0.4, region: 'merged', label: 'cap' });
    m.extrude(sel.createdBy('cap', 'inner'), { distance: 1.0, region: 'merged', label: 'pillar' });
    m.attributes(sel.createdBy('pillar', 'top'), { material: 'Brass' });
    m.attributes(sel.edges.dihedral('>', 45), { seam: true });
    m.uv.unwrap({ seams: 'marked' });
    m.uv.pack({ resolution: 128, padding: 4 });

    // Bake through the single canonical high-to-low Rust bakeMaps pipeline
    const baked = bakeMaps({
      base: m,
      detail: m,
      maps: ['ao', 'curvature', 'normal', 'baseColor'],
      resolution: 64,
      samples: 1,
      cage: { offset: 0.02, maxRay: 0.05 },
      direction: 'face',
      ao: { rays: 16, distance: 2.0 },
      gutter: 4,
      mips: false,
      slots: {
        Default: { baseColor: [0, 0, 0, 1] },
        Brass: { baseColor: [1, 0, 0, 1] },
      },
    }).unwrap();
    expect(baked.provenance.covered).toBeGreaterThan(1000);

    const aoTex = baked.textures.ao;
    const curvTex = baked.textures.curvature;
    const normTex = baked.textures.normal;
    const matTex = baked.textures.baseColor;
    if (!aoTex || !curvTex || !normTex || !matTex) throw new Error('missing baked textures');
    const aoImg = textureAssetToRustImage(aoTex, { channels: 1 }).unwrap();
    const curvImg = textureAssetToRustImage(curvTex, { channels: 1 }).unwrap();
    const normImg = textureAssetToRustImage(normTex, {
      channels: 3,
      signedNormal: true,
    }).unwrap();
    const matMask = textureAssetToRustImage(matTex, { channels: 1 }).unwrap();

    const noise = generatePerlinFbm({
      width: 64,
      height: 64,
      scaleX: 4,
      octaves: 4,
      seed: 7,
    }).unwrap();
    const edgeWear = curvImg.levels(0.55, 0.85, 1.0, 0.0, 1.0).unwrap();

    const surface = createModelPbrSurface(64, 64).unwrap();
    surface
      .addLayer({
        baseColor: [0.14, 0.16, 0.2],
        roughness: 0.55,
        metallic: 0.2,
        height: 0.4,
        heightMap: noise,
      })
      .unwrap();
    surface
      .addLayer({
        baseColor: [0.85, 0.65, 0.25],
        roughness: 0.28,
        metallic: 0.95,
        mask: matMask,
      })
      .unwrap();
    surface
      .addLayer({
        baseColor: [0.78, 0.8, 0.82],
        roughness: 0.22,
        metallic: 0.95,
        mask: edgeWear,
        opacity: 0.7,
      })
      .unwrap();
    surface.applyAo(aoImg, 0.85).unwrap();
    surface.applyBaseNormal(normImg).unwrap();

    const pbr = exportPbrTextureAssets(surface, {
      heightNormalStrength: 2.0,
      dispose: true,
    }).unwrap();
    expect(pbr.width).toBe(64);
    expect(pbr.height).toBe(64);
    expect(pbr.baseColor.colorSpace).toBe('srgb');
    expect(pbr.baseColor.mips).toEqual({ kind: 'packed', levelCount: 7 });
    expect(pbr.normal.colorSpace).toBe('linear');
    expect(pbr.normal.mips).toEqual({ kind: 'packed', levelCount: 7 });
    expect(pbr.orm.colorSpace).toBe('linear');
    expect(pbr.emissive).toBeUndefined();

    // Also finish the mesh to confirm full asset delivery works side-by-side
    const asset = m.finish({ key: 'pedestal' }).unwrap();
    expect(asset['mesh/pedestal']?.materialSlots.map((s) => s.slotName)).toContain('Brass');

    edgeWear.dispose();
    noise.dispose();
    aoImg.dispose();
    curvImg.dispose();
    normImg.dispose();
    matMask.dispose();
    m.dispose();
    expect(liveRustImageCount()).toBe(0);
    expect(liveRustSurfaceCount()).toBe(0);
    expect(liveRustMeshCount()).toBe(0);
  });

  it('routes proceduralMaterials metal through Rust surface generators with mipChain delivery and zero leaks', () => {
    const matKeys: string[] = [];
    const sink = (key: string, tex: import('@forgeax/engine-types').TextureAsset) => {
      matKeys.push(key);
      expect(tex.mips.kind).toBe('packed');
      expect(tex.colorSpace).toBe('linear');
      return `texture:${key}`;
    };
    const brushed = proceduralMaterials.metal({ finish: 'brushed', texture: sink, direction: 45 });
    const satin = proceduralMaterials.metal({ finish: 'satin', texture: sink });
    expect(brushed.ok).toBe(true);
    expect(satin.ok).toBe(true);
    expect(matKeys).toEqual(['metal-brushed-normal', 'metal-satin-normal']);
    expect(liveRustImageCount()).toBe(0);
  });

  it('executes Convoy through native operators and a provenance-preserving boolean', () => {
    const m = model();
    const bore = model();
    const extra = model();
    try {
      m.box({ size: [1.0, 0.8, 0.6], material: 'armor', tag: 'body' });
      expect(m.store.backend).toBe('rust');

      m.bevel(sel.edges.all(), { width: 0.04, segments: 2, material: 'armor' });
      expect(m.store.backend).toBe('rust');

      bore.cylinder({
        radiusTop: 0.12,
        radiusBottom: 0.12,
        height: 1.2,
        radialSegments: 16,
        material: 'dark',
      });
      expect(bore.store.backend).toBe('rust');
      expect(m.boolean('difference', bore).status).toBe('ok');
      expect(m.store.backend).toBe('rust');
      expect(m.count(sel.edges.meshBoundary())).toBe(0);
      expect(m.count(sel.edges.sharp())).toBeGreaterThan(0);

      cutPanelLine(
        m,
        { faces: sel.facing('-z'), point: [0, 0, 0], normal: [0, 1, 0] },
        { width: 0.02, depth: 0.01, material: 'dark' },
      );
      expect(m.store.backend).toBe('rust');

      extra.sphere({ radius: 0.1, widthSegments: 12, heightSegments: 8, center: [0, 0.6, 0] });
      extra.torus({
        radius: 0.14,
        tube: 0.03,
        radialSegments: 8,
        tubularSegments: 12,
        center: [0, -0.6, 0],
      });
      extra.revolve({
        points: [
          [0, 0],
          [0.08, 0],
          [0.06, 0.2],
          [0, 0.2],
        ],
        segments: 12,
      });
      extra.sweep({
        profile: [
          [-0.01, -0.01],
          [0.01, -0.01],
          [0.01, 0.01],
          [-0.01, 0.01],
        ],
        path: [
          [-0.2, 0, -0.35],
          [0.2, 0, -0.35],
        ],
        material: 'ink',
      });
      extra.box({ size: [0.05, 0.05, 0.05], center: [0.5, 0, 0], tag: 'slat' });
      arrayGeometry(extra, sel.tag('slat'), { linear: { count: 3, offset: [0, 0.08, 0] } });
      extra.box({ size: [0.04, 0.04, 0.04], center: [0.3, 0, 0], tag: 'lug' });
      arrayGeometry(extra, sel.tag('lug'), { radial: { count: 4, axis: 'y' } });
      extra.taper(sel.tag('slat'), { axis: 'y', factor: 1.15, axes: ['x'] });
      extra.delete(sel.tag('slat').and(sel.facing('+y')));
      extra.fillHoles(sel.edges.meshBoundary());
      expect(extra.store.backend).toBe('rust');
      expect(extra.count(sel.all())).toBeGreaterThan(50);
      expect(extra.store.backend).toBe('rust');

      m.append(extra, { translate: [0.1, 0, 0], tag: 'extras' });
      expect(m.store.backend).toBe('rust');
      m.attributes(sel.edges.dihedral('>', 60), { sharp: true });
      expect(m.store.backend).toBe('rust');
      m.uv.auto({ resolution: 256, padding: { mips: 2 }, respectSharp: true });
      expect(m.store.backend).toBe('rust');
      expect(m.poisoned).toBeUndefined();

      const finished = m.finish({ key: 'convoy-ops' });
      expect(finished.ok).toBe(true);
    } finally {
      extra.dispose();
      bore.dispose();
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });

  it('composes native operations and shared UV planning without leaking WASM handles', () => {
    const ops = model();
    const sim = model();
    const cut = model();
    const sh = model();
    const def = model();
    const onto = model();
    try {
      // Mark, cleanup & repair
      ops.box({ size: [1.0, 0.4, 1.0], segments: [2, 1, 2], label: 'base' });
      ops.attributes(sel.all(), { role: 'form' });
      ops.attributes(sel.facing('+y').atLeast(1), { float: true });
      ops.attributes(sel.all(), { float: false });
      ops.attributes(sel.edges.dihedral('>', 45), { crease: 2 });
      ops.orient(sel.all());
      ops.triangulate(sel.all());
      ops.cleanup.quads(sel.all(), { maxAngle: 20 });
      ops.cleanup.planar(sel.all());
      ops.weld({ distance: 1e-5 });
      expect(ops.store.backend).toBe('rust');

      // Remesh, simplify, tiling, voxel, lowpoly
      sim.box({ size: [1, 1, 1], segments: [3, 3, 3] });
      sim.simplify(sel.all(), { targetFaces: 24 });
      sim.remesh(sel.all(), { targetEdgeLength: 0.45, iterations: 1 });
      sim.try((m) => m.cleanup.tiling(sel.all(), { maxError: 0.05, iterations: 2 }));
      buildLowpoly(sim, sel.all(), {
        targetFaces: 24,
        hardAngle: 40,
        uv: { resolution: 64, padding: 2 },
      });
      sim.voxel.offset(sel.all(), { distance: 0.02, voxelSize: 0.15 });
      sim.voxel.fillHoles(sel.all(), { voxelSize: 0.15 });
      expect(sim.store.backend).toBe('rust');
      expect(sim.poisoned).toBeUndefined();

      // Cut, shell, hole, shapes
      cut.box({ size: [1, 0.5, 1] });
      cut.hole(sel.facing('+y'), {
        kind: 'simple',
        diameter: 0.2,
        depth: 0.1,
        centers: [[0, 0]],
        segments: 12,
      });
      const sharpRim = sel.edges.dihedral('>', 45);
      const singleSeed = new Selector('edge', 'one sharp rim seed', (mesh) =>
        sharpRim.evaluate(mesh).slice(0, 1),
      );
      expect(cut.loopCut(singleSeed, { cuts: 1 }).status).toBe('ok');
      cut.cutPlane({ point: [0, 0, 0], normal: [0, 1, 0], keep: 'both' });
      cut.cutPlane({ point: [0, 0, 0], normal: [0, 1, 0], keep: 'positive', fillHoles: true });
      cut.duplicate(sel.facing('+y'), { label: 'copy' });
      cut.disconnect(sel.facing('+x').atLeast(1));
      cut.cone({ radius: 0.25, height: 0.6, radialSegments: 10, center: [1.5, 0, 0] });
      cut.polygon({
        points: [
          [2, -0.3, 0],
          [2.5, -0.3, 0],
          [2.5, 0.3, 0],
          [2, 0.3, 0],
        ],
      });
      cut.extrudePolygon({
        points: [
          [-0.2, -0.2],
          [0.2, -0.2],
          [0.2, 0.2],
          [-0.2, 0.2],
        ],
        depth: 0.3,
      });
      cut.loft({
        match: 'index',
        profiles: [
          [
            [-0.2, 2, -0.2],
            [0.2, 2, -0.2],
            [0.2, 2, 0.2],
            [-0.2, 2, 0.2],
          ],
          [
            [-0.1, 2.5, -0.1],
            [0.1, 2.5, -0.1],
            [0.1, 2.5, 0.1],
            [-0.1, 2.5, 0.1],
          ],
        ],
      });
      buildPipeNetwork(cut, {
        nodes: [
          [-2, 0, 0],
          [-2, 0.6, 0],
        ],
        edges: [[0, 1]],
        radius: 0.08,
        ringSegments: 6,
      });
      expect(cut.store.backend).toBe('rust');
      expect(cut.poisoned).toBeUndefined();

      sh.plane({ width: 1, height: 1, widthSegments: 2, heightSegments: 2 });
      sh.shell(sel.all(), { thickness: 0.05, direction: 'out' });
      expect(sh.store.backend).toBe('rust');
      expect(sh.poisoned).toBeUndefined();

      // Deformers & UV ops
      def.box({ size: [1, 0.8, 1], segments: [2, 2, 2] });
      def.attributes(sel.facing('+y'), { tag: 'arap-handle' });
      onto.sphere({ radius: 0.9, widthSegments: 12, heightSegments: 8 });
      def.applyDraft(sel.facing('+x'), {
        neutral: sel.facing('-y'),
        direction: [0, 1, 0],
        angle: 5,
      });
      def.bend(sel.all(), { axis: 'x', toward: '+z', angle: 15 });
      def.twist(sel.all(), { axis: 'y', angle: 10 });
      def.lattice(sel.all(), {
        resolution: [2, 2, 2],
        offsets: [{ index: [1, 1, 1], offset: [0.05, 0.05, 0] }],
      });
      def.spherize(sel.all(), { factor: 0.2 });
      def.curveDeform(sel.all(), {
        axis: 'z',
        path: [
          [0, 0, -0.5],
          [0, 0.1, 0],
          [0, 0, 0.5],
        ],
      });
      def.smooth(sel.all(), { iterations: 1, lambda: 0.4, mu: -0.42 });
      def.smooth.implicit(sel.all(), { lambda: 0.05, iterations: 1 });
      def.arap(sel.all(), {
        handles: [{ selector: sel.tag('arap-handle'), translate: [0, 0.05, 0] }],
        iterations: 2,
      });
      def.shrinkwrap(sel.all(), { onto, offset: 0.01 });
      expect(def.poisoned).toBeUndefined();
      const planned = def.uv.plan({ hardAngle: 60 });
      expect(planned.status, planned.error?.message).toBe('ok');
      def.uv.unwrap({ seams: 'marked' });
      def.uv.pack({ resolution: 64, padding: 2 });
      def.uv.straighten({ maxAngle: 25 });
      def.uv.lightmap({ resolution: 64, padding: 2 });
      expect(def.store.backend).toBe('rust');
      expect(def.poisoned).toBeUndefined();
    } finally {
      onto.dispose();
      def.dispose();
      sh.dispose();
      cut.dispose();
      sim.dispose();
      ops.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });

  it('fills the gutter from the nearest island without mixing their colors', () => {
    const w = 16;
    const h = 16;
    const owner = new Int32Array(w * h).fill(-1);
    const mask = new Uint8Array(w * h);
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 4; y < 12; y++) {
      for (let x = 2; x < 6; x++) {
        const i = y * w + x;
        mask[i] = 1;
        owner[i] = 1;
        rgba.set([200, 100, 50, 255], i * 4);
      }
      for (let x = 10; x < 14; x++) {
        const i = y * w + x;
        mask[i] = 1;
        owner[i] = 2;
        rgba.set([40, 120, 220, 255], i * 4);
      }
    }
    const texInput = {
      kind: 'texture' as const,
      format: 'rgba8unorm' as const,
      colorSpace: 'linear' as const,
      shape: { viewDimension: '2d' as const, extent: { width: w, height: h } },
      mips: { kind: 'none' as const },
      data: rgba,
    };
    const dilated = dilateAtlas({
      textures: { baseColor: texInput },
      mask,
      owner,
      gutter: 'fill',
      protectMip: 0,
      mips: false,
    }).unwrap();
    expect(dilated.backend).toBe('rust');
    expect(dilated.bleed.protectedBleed).toBe(0);
    const data = dilated.textures.baseColor?.data;
    if (!data) throw new Error('missing base color');
    for (const x of [5, 6, 7, 8, 9, 10]) {
      const start = (8 * w + x) * 4;
      expect(Array.from(data.slice(start, start + 4)), `column ${x}`).toEqual(
        x < 8 ? [200, 100, 50, 255] : [40, 120, 220, 255],
      );
    }
  });

  it('matches all maps from staged and direct baking and releases both bakers', () => {
    const high = model();
    high.box({ size: [1.0, 0.2, 0.8] });
    high.bevel(sel.edges.dihedral('>', 45), { width: 0.03, segments: 2 });
    high.attributes(sel.all(), { material: 'armor' });

    const low = model();
    low.box({ size: [1.0, 0.2, 0.8] });
    low.attributes(sel.edges.dihedral('>', 45), { sharp: true });
    low.uv.auto({ resolution: 128, respectSharp: true, padding: { mips: 2 } });

    try {
      const cage = resolveBakeCages({ base: low, detail: high }).unwrap();
      expect(cage.groups).toHaveLength(1);
      expect(cage.groups[0]?.offset).toBeGreaterThan(0);
      const maps: readonly BakeMapKind[] = [
        'normal',
        'ao',
        'height',
        'position',
        'curvature',
        'ormh',
        'baseColor',
      ];
      const correspondence = bakeCorrespond({
        base: low,
        detail: high,
        resolution: 64,
      }).unwrap();
      try {
        expect(correspondence.backend).toBe('rust');
        expect(correspondence.covered).toBeGreaterThan(0);
        expect(correspondence.rayHits).toBeGreaterThan(0);
        const evaluated = evaluateBakeMaps(correspondence, {
          maps,
          ao: { rays: 8 },
          mips: false,
        }).unwrap();
        const direct = bakeMaps({
          base: low,
          detail: high,
          resolution: 64,
          maps,
          ao: { rays: 8 },
          mips: false,
        }).unwrap();
        for (const k of maps) {
          const staged = evaluated.textures[k];
          expect(staged?.shape.extent, k).toEqual({ width: 64, height: 64 });
          expect(staged?.data.length, k).toBeGreaterThan(0);
          expect(direct.textures[k]?.data, k).toEqual(staged?.data);
        }
      } finally {
        correspondence._state.rust?.baker.dispose();
      }
      expect(rustExtLiveCorrespondCount()).toBe(0);
      const lowpoly = bakeLowpoly({
        detail: high,
        key: 'rust-lp',
        resolution: 64,
        maps: ['normal', 'ormh', 'baseColor'],
        lowpoly: { targetFaces: 48, hardAngle: 45 },
        ao: { rays: 4 },
      }).unwrap();
      try {
        expect(lowpoly.validation.pass).toBe(true);
        expect(lowpoly.bake.issues).toEqual([]);
        expect(lowpoly.correspondence.backend).toBe('rust');
        expect(lowpoly.textures.normal?.shape.extent).toEqual({ width: 64, height: 64 });
      } finally {
        lowpoly.correspondence._state.rust?.baker.dispose();
        lowpoly.base.dispose();
      }
    } finally {
      low.dispose();
      high.dispose();
    }
    expect(rustExtLiveCorrespondCount()).toBe(0);
    expect(liveRustImageCount()).toBe(0);
    expect(liveRustMeshCount()).toBe(0);
  });

  it('simplifies a segmented box and remeshes the reduced geometry', () => {
    const m = model();
    try {
      m.box({ size: [1, 1, 1], segments: [8, 8, 8] });
      expect(m.store.faceCount).toBe(384);
      expect(m.simplify(sel.all(), { targetFaces: 128 }).status).toBe('ok');
      expect(m.store.faceCount).toBeLessThanOrEqual(128);
      expect(m.remesh(sel.all(), { targetEdgeLength: 0.2, iterations: 2 }).status).toBe('ok');
      expect(m.store.faceCount).toBeGreaterThan(0);
      expect(m.poisoned).toBeUndefined();
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });
});
