import { decodeMeshBinary, normalizeMeshPayload, packMeshBin } from '@forgeax/engine-geometry';
import type { TerrainAsset, TerrainSource } from '@forgeax/engine-types';
import { type Asset, type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildTerrainAssets,
  terrainDerivedClosureFailure,
  terrainDerivedClosureValid,
} from '../closure.js';
import { cookTerrain } from '../cook.js';
import { terrainVertexCoordinates } from '../lod.js';
import { terrainHeight, terrainHeightfield } from '../query.js';
import {
  terrainSubmittedSurfaceHeight,
  terrainSurfaceComparison,
  terrainSurfaceHeight,
  terrainSurfaceVertex,
} from '../submitted-surface.js';
import { terrainDerivedLayoutValid, validateTerrain } from '../validation.js';

const source = (columns: number, rows: number, heights: number[]): TerrainSource => ({
  columns,
  rows,
  spacing: 1,
  subsectionVertices: 2,
  heights: Float32Array.from(heights),
  weights: new Float32Array(columns * rows).fill(1),
  layers: [{ material: 'material', blend: 'weight' }],
});
describe('Landscape foundation falsifiers', () => {
  it('reconstructs shader f32 height cancellation and preserves tiny nondegenerate triangles', () => {
    const cancellation = cookTerrain(source(2, 2, [-1e8, -0.1, -1e8, -0.1])).unwrap();
    const surface = {
      vertices: 2,
      width: 1,
      lod: 0,
      neighbors: [0, 0, 0, 0],
      textureWidth: cancellation.height.shape.extent.width,
      textureHeight: cancellation.height.shape.extent.height,
      sectionIndex: 0,
      heights: cancellation.height.data,
    };
    expect(terrainSurfaceVertex(surface, 1, 1)[1]).toBe(Math.fround(-0.1));
    expect(terrainSurfaceHeight(surface, 1, 1)).toBe(Math.fround(-0.1));
    const shifted = cookTerrain(source(2, 2, [0.1, 0.1, 0.1, 10000])).unwrap();
    const shiftedSurface = {
      ...surface,
      textureWidth: shifted.height.shape.extent.width,
      textureHeight: shifted.height.shape.extent.height,
      sectionIndex: 0,
      heights: shifted.height.data,
    };
    const local = terrainSurfaceVertex(shiftedSurface, 0, 0);
    const posed = terrainSurfaceVertex(shiftedSurface, 0, 0, [7, 13], [100, 10000, 200]);
    expect(posed).toEqual([107, Math.fround(local[1] + 10000), 213]);
    expect(terrainSurfaceHeight(shiftedSurface, 107, 213, [7, 13], [100, 10000, 200])).toBe(
      posed[1],
    );
    expect(
      terrainSurfaceHeight(shiftedSurface, 107.25, 213.25, [7, 13], [100, 10000, 200]),
    ).not.toBe(local[1] + 10000);
    const tiny = cookTerrain({ ...source(2, 2, [1, 1, 1, 1]), spacing: 1e-7 }).unwrap();
    expect(
      terrainSurfaceHeight(
        {
          ...surface,
          width: 1e-7,
          textureWidth: tiny.height.shape.extent.width,
          textureHeight: tiny.height.shape.extent.height,
          sectionIndex: 0,
          heights: tiny.height.data,
        },
        5e-8,
        5e-8,
      ),
    ).toBeCloseTo(1, 6);
  });
  it('retains wide finite f32 heights and rejects overflowing GPU bounds', () => {
    expect(cookTerrain(source(2, 2, [1e12, 1e12, 1e12, 1e12])).ok).toBe(true);
    expect(cookTerrain(source(2, 2, [-3e38, 3e38, -3e38, 3e38])).ok).toBe(true);
    expect(
      cookTerrain(source(2, 2, [0, 3.4028234663852886e38, 0, 3.4028234663852886e38])),
    ).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'heightRange' } },
    });
    const doubleRoundedOverflow = {
      ...source(11, 2, new Array(22).fill(0)),
      spacing: 3.4028234663852886e38 / 10,
    };
    expect(Math.fround(10 * doubleRoundedOverflow.spacing)).toBe(3.4028234663852886e38);
    expect(validateTerrain(doubleRoundedOverflow)).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'spacing' } },
    });
    for (const spacing of [Number.MIN_VALUE, 1e39, 2e38]) {
      expect(validateTerrain({ ...source(3, 2, [0, 0, 0, 0, 0, 0]), spacing })).toMatchObject({
        ok: false,
        error: { code: 'terrain-input-invalid', detail: { field: 'spacing' } },
      });
    }
  });
  it('builds deterministic GUID-linked Standard layer declarations and rejects unsupported layer shaders', () => {
    const terrain = source(2, 2, [0, 0, 0, 1]);
    const material: MaterialAsset = {
      kind: 'material',
      colorSpace: 'linear',
      parameters: standardSurfaceParameters([]),
      values: { baseColor: [0.25, 0.5, 0.75, 1], roughness: 0.8 },
      passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
    };
    const built = buildTerrainAssets(terrain, (key) => key, { material }).unwrap();
    expect(built.terrain).toMatchObject({
      kind: 'terrain',
      materialEncoding: { kind: 'weights' },
      grids: ['grid/0'],
      sections: [{ heightTexture: 'height', material: 'section/0/material' }],
    });
    expect(Object.keys(built).some((key) => key.includes('color-layers'))).toBe(false);
    expect(built['section/0/material']).toMatchObject({
      values: { terrainLayerIndices: [0, -1, -1, -1] },
    });
    expect(
      buildTerrainAssets(terrain, (key) => key, {
        material: { ...material, passes: [{ name: 'custom', program: { module: 'custom' } }] },
      }).ok,
    ).toBe(false);
    expect(
      buildTerrainAssets(terrain, (key) => key, {
        material: {
          ...material,
          values: { baseColorTexture: { texture: 'texture', sampler: 'sampler' } },
        },
      }).ok,
    ).toBe(false);
  });
  it('queries the actual sampled and morphed triangles', () => {
    const n = 8,
      heights = Array.from(
        { length: n * n },
        (_, i) => Math.sin((i % 8) * 2.3 + Math.floor(i / 8) * 1.7) * 2,
      );
    const terrain = { ...source(n, n, heights), subsectionVertices: n };
    const cooked = cookTerrain(terrain).unwrap();
    const surface = {
      vertices: n,
      width: n - 1,
      lod: 1.5,
      neighbors: [2, 1.5, 1.5, 1.5],
      textureWidth: cooked.height.shape.extent.width,
      textureHeight: cooked.height.shape.extent.height,
      sectionIndex: 0,
      heights: cooked.height.data,
    };
    const vertex = terrainSurfaceVertex(surface, 2, 1);
    expect(terrainSurfaceHeight(surface, vertex[0], vertex[2])).toBeCloseTo(vertex[1], 5);
    expect(terrainSurfaceHeight(surface, 2.25, 2.25)).not.toBeCloseTo(
      defined(terrainHeight(terrain, 2.25, 2.25)),
      3,
    );
    for (const lod of [0, 0.25, 1, 1.75, 2]) {
      const edge = terrainSurfaceVertex(
        { ...surface, lod, neighbors: [lod, lod, lod, lod] },
        n / 2 ** Math.floor(lod) - 1,
        0,
      );
      expect(edge[0]).toBe(n - 1);
    }
  });
  it('distinguishes the real diagonal from bilinear and the opposite diagonal', () => {
    const terrain = source(2, 2, [0, 0, 0, 1]);
    expect(terrainHeight(terrain, 0.5, 0.5)).toBe(0);
    expect(terrainHeight(terrain, 0.8, 0.4)).toBeCloseTo(0.2, 5);
    expect(terrainHeight(terrain, -0.01, 0.5)).toBeUndefined();
    expect(terrainHeight(terrain, 1, 1)).toBe(1);
  });
  it('converts an asymmetric rectangle into the actual column-major matrix', () => {
    const data = terrainHeightfield(source(3, 2, [1, 2, 4, 8, 16, 32]));
    expect([...data.heights]).toEqual([1, 8, 2, 16, 4, 32]);
    expect(data).toMatchObject({ rows: 1, columns: 2, scale: [2, 1, 1], origin: [1, 0, 0.5] });
  });
  it('rejects holes, incomplete subsections and invalid author sums', () => {
    expect(validateTerrain(source(2, 2, [0, NaN, 0, 1])).ok).toBe(false);
    expect(validateTerrain({ ...source(3, 2, [0, 0, 0, 0, 0, 0]), subsectionVertices: 4 }).ok).toBe(
      false,
    );
    const bad = source(2, 2, [0, 0, 0, 1]);
    bad.weights[0] = 0.5;
    expect(validateTerrain(bad).ok).toBe(false);
  });
  it('morphs XZ and height sample coordinates with 2^k-1 normalization', () => {
    expect(
      terrainSurfaceVertex(
        {
          vertices: 128,
          width: 254,
          lod: 0.5,
          neighbors: [0.5, 0.5, 0.5, 0.5],
          textureWidth: 128,
          textureHeight: 128,
          sectionIndex: 0,
          heights: new Uint8Array(128 * 128 * 8),
        },
        111,
        20,
      )[0],
    ).toBe(221.87303161621094);
    const p = terrainVertexCoordinates(3, 5, 32, 0, 0.5);
    expect(p.currentX).toBeCloseTo(3 / 31);
    expect(p.nextX).toBeCloseTo(1 / 15);
    expect(p.x).toBeCloseTo((3 / 31 + 1 / 15) / 2);
    expect(p.x).not.toBe(p.currentX);
    for (let k = 0; k < 5; k++) {
      const edge = terrainVertexCoordinates(31, 31, 32, 0, k + 0.25);
      expect(edge.x).toBe(1);
      expect(edge.z).toBe(1);
    }
  });
  it('cooks identical shared-edge bytes and retains conservative source bounds', () => {
    const terrain = source(3, 2, [0, 1, 2, 3, 4, 5]);
    const cooked = cookTerrain(terrain).unwrap();
    const [a] = cooked.sections;
    const bytes = cooked.height.data;
    expect(bytes.slice(4, 8)).toEqual(bytes.slice(8, 12));
    expect(bytes.slice(20, 24)).toEqual(bytes.slice(24, 28));
    expect(a).toMatchObject({ minHeight: 0, maxHeight: 4 });
    expect(cookTerrain(terrain).unwrap().height.data).toEqual(cooked.height.data);
  });
});

function defined<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('expected defined test value');
  return value;
}

it('admits identical grid topology after JSON decode narrows index storage', () => {
  const layer: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const outputs = buildTerrainAssets(
    { ...source(8, 8, new Array(64).fill(0)), subsectionVertices: 8 },
    (key) => key,
    { material: layer },
  ).unwrap();
  const root = outputs.terrain;
  if (root?.kind !== 'terrain') throw new Error('expected terrain');
  const closure = new Map<string, Asset>(Object.entries({ material: layer, ...outputs }));
  for (const [key, asset] of closure) {
    if (asset.kind !== 'mesh') continue;
    const payload = JSON.parse(
      JSON.stringify(asset, (_key, value) =>
        ArrayBuffer.isView(value) ? Array.from(value as Uint32Array) : value,
      ),
    );
    const decoded = normalizeMeshPayload(payload, []);
    if (decoded === undefined) throw new Error('expected a decoded grid');
    expect(decoded.indices).toBeInstanceOf(Uint16Array);
    closure.set(key, decoded);
  }
  expect(terrainDerivedClosureValid(root, closure)).toBe(true);
  const first = closure.get('grid/0');
  if (first?.kind !== 'mesh' || first.indices === undefined) throw new Error('expected a grid');
  first.indices[0] = 1;
  expect(terrainDerivedClosureValid(root, closure)).toBe(false);
});

it('admits canonical grids delivered as split static vertex streams', () => {
  const layer: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const outputs = buildTerrainAssets(
    { ...source(8, 8, new Array(64).fill(0)), subsectionVertices: 8 },
    (key) => key,
    { material: layer },
  ).unwrap();
  const root = outputs.terrain;
  if (root?.kind !== 'terrain') throw new Error('expected terrain');
  const closure = new Map<string, Asset>(Object.entries({ material: layer, ...outputs }));
  // Cooked Pack delivery: the mesh binary keeps rigid grids as split streams for direct GPU residency.
  for (const [key, asset] of closure) {
    if (asset.kind !== 'mesh') continue;
    const bytes = packMeshBin(asset, key, [], 'static-streams').unwrap();
    const decoded = decodeMeshBinary(bytes, [], 'native');
    if (decoded === undefined) throw new Error('expected a decoded grid');
    expect(decoded.attributeStorage).toBe('static-streams');
    closure.set(key, decoded);
  }
  expect(terrainDerivedClosureFailure(root, closure)).toBeUndefined();
  const first = closure.get('grid/0');
  if (first?.kind !== 'mesh') throw new Error('expected a grid');
  first.vertices[1] = 3;
  expect(terrainDerivedClosureFailure(root, closure)).toMatch(/^grid-0-vertices/);
});

it('repeats layers by their authored period and defaults to one repeat per subsection', () => {
  const layer: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const author = (period?: number): TerrainSource => ({
    ...source(8, 8, new Array(64).fill(0)),
    subsectionVertices: 8,
    spacing: 2,
    layers: [
      { material: 'material', blend: 'weight', ...(period === undefined ? {} : { period }) },
    ],
  });
  const frequencies = (period?: number) => {
    const outputs = buildTerrainAssets(author(period), (key) => key, { material: layer }).unwrap();
    const material = outputs['section/0/material'];
    if (material?.kind !== 'material') throw new Error('expected a section material');
    const root = outputs.terrain;
    if (root?.kind !== 'terrain') throw new Error('expected terrain');
    return { outputs, root, value: material.values?.terrainLayerFrequencies as number[] };
  };
  // Seven quads of two metres: the default keeps one repeat per subsection.
  expect(frequencies().value[0]).toBe(1 / 14);
  const authored = frequencies(4);
  expect(authored.value[0]).toBe(0.25);
  const closure = new Map<string, Asset>(Object.entries({ material: layer, ...authored.outputs }));
  expect(terrainDerivedClosureFailure(authored.root, closure)).toBeUndefined();
  // A section material that tiles differently from its author layers is not the derived closure.
  const tampered = closure.get('section/0/material');
  if (tampered?.kind !== 'material') throw new Error('expected a section material');
  closure.set('section/0/material', {
    ...tampered,
    values: { ...tampered.values, terrainLayerFrequencies: [1, 1, 1, 1] },
  });
  expect(terrainDerivedClosureFailure(authored.root, closure)).toBe('section-0-material');
  for (const period of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, 1e-60])
    expect(validateTerrain(author(period))).toMatchObject({
      ok: false,
      error: { code: 'terrain-layer-invalid', detail: { field: 'period' } },
    });
});

it('requires ID-encoded layers to share one repeat period', () => {
  const layers = (second: number): TerrainSource => ({
    ...source(8, 8, new Array(64).fill(0)),
    subsectionVertices: 8,
    weights: Float32Array.from(Array.from({ length: 64 }, () => [0.5, 0.5]).flat()),
    layers: [
      { material: 'material', blend: 'weight', period: 4 },
      { material: 'material', blend: 'weight', period: second },
    ],
  });
  const ids = { kind: 'ids', maxWeightError: 0.001 } as const;
  expect(cookTerrain(layers(4), ids).ok).toBe(true);
  expect(cookTerrain(layers(8), ids)).toMatchObject({
    ok: false,
    error: { code: 'terrain-layer-invalid', detail: { field: 'period' } },
  });
  // Weight controls keep independent periods per layer.
  expect(cookTerrain(layers(8)).ok).toBe(true);
});

it.each([
  2, 8,
])('preserves decimal-spacing author endpoints and each cooked subsection (n=%i)', (n) => {
  const columns = (n - 1) * 3 + 1;
  const root: TerrainSource = {
    columns,
    rows: n,
    spacing: 0.1,
    subsectionVertices: n,
    heights: Float32Array.from({ length: columns * n }, (_, i) =>
      i % columns === columns - 1 ? 1 : 0,
    ),
    weights: new Float32Array(columns * n).fill(1),
    layers: [{ material: 'material', blend: 'weight' }],
  };
  const width = (columns - 1) * root.spacing,
    depth = (n - 1) * root.spacing;
  expect(validateTerrain(root).ok).toBe(true);
  expect(terrainHeight(root, width, depth)).toBe(1);
  expect(terrainHeight(root, width, 0)).toBe(1);
  expect(terrainHeight(root, width + 1e-12, depth)).toBeUndefined();
  expect(terrainHeight(root, width, depth + 1e-12)).toBeUndefined();
  expect(terrainHeight(root, width - root.spacing * 0.3, depth * 0.37)).toBeCloseTo(0.7, 6);
  const cooked = cookTerrain(root).unwrap();
  for (const [index, section] of cooked.sections.entries()) {
    const surface = {
      vertices: n,
      width: (n - 1) * root.spacing,
      lod: 0,
      neighbors: [0, 0, 0, 0],
      textureWidth: cooked.height.shape.extent.width,
      textureHeight: cooked.height.shape.extent.height,
      sectionIndex: index,
      heights: cooked.height.data,
    };
    for (let z = 0; z < n; z++)
      for (let x = 0; x < n; x++) {
        const sample = z * columns + index * (n - 1) + x;
        expect(terrainSurfaceVertex(surface, x, z, [section.x, section.z])[1]).toBe(
          root.heights[sample],
        );
      }
  }
  const physical = terrainHeightfield(root);
  expect(physical.heights[(columns - 1) * n]).toBe(1);
  expect(physical.heights[columns * n - 1]).toBe(1);
});

it.each([
  'no-shadow',
  'surface-slot',
  'custom-program',
] as const)('rejects a noncanonical derived terrain material program: %s', (mutation) => {
  const guid = (key: string) => key;
  const layer: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const outputs = buildTerrainAssets(source(2, 2, [0, 0, 0, 1]), guid, {
    material: layer,
  }).unwrap();
  const root = outputs.terrain;
  if (root?.kind !== 'terrain') throw new Error('expected terrain');
  const closure = new Map<string, Asset>(Object.entries({ material: layer, ...outputs }));
  expect(terrainDerivedClosureValid(root, closure)).toBe(true);
  const material = outputs['section/0/material'];
  if (material?.kind !== 'material' || material.parent !== undefined)
    throw new Error('expected root material');
  const passes =
    mutation === 'no-shadow'
      ? defined(material.passes).filter((pass) => pass.name !== 'shadow-caster')
      : defined(material.passes).map((pass, i) =>
          i === 0
            ? {
                ...pass,
                program: {
                  ...pass.program,
                  ...(mutation === 'custom-program'
                    ? { module: 'custom' }
                    : { moduleSlots: { surface: 'custom_surface' } }),
                },
              }
            : pass,
        );
  const [first, ...rest] = passes;
  if (first === undefined) throw new Error('expected a raster pass');
  closure.set('section/0/material', { ...material, passes: [first, ...rest] });
  expect(terrainDerivedClosureValid(root, closure)).toBe(false);
});

it('retains authored controls and admits the shared Terrain detail through its canonical binding', () => {
  const material: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const bias = {
    kind: 'gpu-texture',
    format: 'rgba8unorm',
    colorSpace: 'linear',
    shape: { viewDimension: '2d', extent: { width: 128, height: 128 } },
    mips: { kind: 'generate' },
    source: { kind: 'generated', generator: 'generator', output: 'bias' },
  } as const;
  const terrain = source(3, 2, [0, 0, 0, 1, 1, 1]);
  const detailed = { ...terrain, weightDetail: { texture: 'bias', period: 48, strength: 2 } };
  const assets = { material, bias };
  const plain = buildTerrainAssets(terrain, (key) => key, assets).unwrap();
  const built = buildTerrainAssets(detailed, (key) => key, assets).unwrap();
  expect(built.height).toEqual(plain.height);
  expect(built['section/0/weights']).toEqual(plain['section/0/weights']);
  expect(built['section/1/weights']).toEqual(plain['section/1/weights']);
  const root = built.terrain;
  const section = built['section/0/material'];
  if (root?.kind !== 'terrain' || section?.kind !== 'material')
    throw new Error('expected terrain output');
  const closure = new Map<string, Asset>(Object.entries({ ...assets, ...built }));
  expect(terrainDerivedClosureValid(root, closure)).toBe(true);
  closure.delete('bias');
  expect(terrainDerivedClosureValid(root, closure)).toBe(false);
  closure.set('bias', bias);
  closure.set('section/0/material', {
    ...section,
    values: { ...section.values, terrainWeightDetailParams: [1 / 24, 2] },
  });
  expect(terrainDerivedClosureValid(root, closure)).toBe(false);
  expect(buildTerrainAssets(detailed, (key) => key, { material }).ok).toBe(false);
  expect(
    buildTerrainAssets(detailed, (key) => key, {
      material,
      bias: { ...bias, colorSpace: 'srgb', format: 'rgba8unorm-srgb' },
    }).ok,
  ).toBe(false);
  // ID-encoded terrains now also support weightDetail (using authorLayer & 3 across RGBA channels).
  const builtDetailedIds = buildTerrainAssets(detailed, (key) => key, assets, {
    kind: 'ids',
    maxWeightError: 0.001,
  }).unwrap();
  const detailedIdsRoot = builtDetailedIds.terrain;
  if (detailedIdsRoot?.kind !== 'terrain') throw new Error('expected detailed IDs terrain output');
  expect(
    terrainDerivedClosureValid(
      detailedIdsRoot,
      new Map<string, Asset>(Object.entries({ ...assets, ...builtDetailedIds })),
    ),
  ).toBe(true);

  // Height-blended layers are part of the normalized weight group and combine cleanly with weightDetail.
  const heightTex = {
    kind: 'texture',
    format: 'rgba8unorm',
    colorSpace: 'linear',
    shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
    mips: { kind: 'none' },
    data: new Uint8Array(16).fill(128),
  } as const;
  const detailedHeight = {
    ...detailed,
    layers: [
      { material: 'material', blend: 'weight' as const },
      {
        material: 'material',
        blend: 'height' as const,
        height: 'heightTex',
        heightRange: [0, 1] as const,
      },
    ],
    weights: new Float32Array(terrain.heights.length * 2).map((_, idx) =>
      idx % 2 === 0 ? 0.5 : 0.5,
    ),
  };
  const builtHeight = buildTerrainAssets(detailedHeight, (key) => key, {
    material,
    bias,
    heightTex,
  }).unwrap();
  const heightRoot = builtHeight.terrain;
  if (heightRoot?.kind !== 'terrain') throw new Error('expected height-blended terrain output');
  expect(
    terrainDerivedClosureValid(
      heightRoot,
      new Map<string, Asset>(Object.entries({ material, bias, heightTex, ...builtHeight })),
    ),
  ).toBe(true);

  // Alpha-blended layers remain excluded from weightDetail.
  const detailedAlpha = {
    ...detailed,
    layers: [
      { material: 'material', blend: 'weight' as const },
      { material: 'material', blend: 'alpha' as const },
    ],
    weights: new Float32Array(terrain.heights.length * 2).map((_, idx) =>
      idx % 2 === 0 ? 1 : 0.5,
    ),
  };
  expect(cookTerrain(detailedAlpha).ok).toBe(false);

  // ID encoding allows selective per-layer triplanar/macro opt-in while rejecting conflicting shared scalars
  const idsSelective = {
    ...terrain,
    layers: [
      { material: 'material', blend: 'weight' as const, period: 12 },
      {
        material: 'material',
        blend: 'weight' as const,
        period: 12,
        projection: 'triplanar' as const,
        triplanarSharpness: 6,
        macroPeriod: 48,
        macroVariation: 0.3,
      },
    ],
    weights: new Float32Array(terrain.heights.length * 2).map((_, idx) =>
      idx % 2 === 0 ? 0.6 : 0.4,
    ),
  };
  expect(cookTerrain(idsSelective, { kind: 'ids', maxWeightError: 0.05 }).ok).toBe(true);
  const secondLayer = idsSelective.layers[1];
  if (secondLayer === undefined) throw new Error('expected second layer');
  const idsConflict = {
    ...idsSelective,
    layers: [
      {
        material: 'material',
        blend: 'weight' as const,
        period: 12,
        projection: 'triplanar' as const,
        triplanarSharpness: 4,
      },
      secondLayer,
    ],
  };
  expect(cookTerrain(idsConflict, { kind: 'ids', maxWeightError: 0.05 }).ok).toBe(false);
});

it('qualifies submitted terrain surfaces by generation, view, branch and step and compares authored error in metres', () => {
  const n = 8;
  const heights = Array.from(
    { length: n * n },
    (_, i) => Math.sin((i % n) * 1.4 + Math.floor(i / n) * 1.1) * 2,
  );
  const authored = { ...source(n, n, heights), subsectionVertices: n };
  const cooked = cookTerrain(authored).unwrap();
  const unsubmitted = {
    vertices: n,
    width: n - 1,
    lod: 1.5,
    neighbors: [1.5, 1.5, 1.5, 1.5],
    textureWidth: cooked.height.shape.extent.width,
    textureHeight: cooked.height.shape.extent.height,
    sectionIndex: 0,
    heights: cooked.height.data,
  };
  const expected = {
    sourceGeneration: 4,
    viewIdentity: 'main-camera',
    branch: 'forward-lod',
    sourceTimeSeconds: 1.25,
    simulationStep: 75,
  };
  expect(terrainSubmittedSurfaceHeight(unsubmitted, 2.25, 2.25, expected)).toMatchObject({
    ok: false,
    error: { code: 'terrain-surface-unsubmitted' },
  });
  const submitted = { ...unsubmitted, identity: expected };
  const sampled = terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, expected).unwrap();
  expect(sampled).toBe(terrainSurfaceHeight(submitted, 2.25, 2.25));
  expect(
    terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, { ...expected, sourceGeneration: 5 }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-surface-stale-generation' } });
  expect(
    terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, { ...expected, viewIdentity: 'shadow' }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-surface-view-mismatch' } });
  expect(
    terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, { ...expected, branch: 'depth-only' }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-surface-branch-mismatch' } });
  expect(
    terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, { ...expected, sourceTimeSeconds: 2.0 }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-surface-stale-time' } });
  expect(
    terrainSubmittedSurfaceHeight(submitted, 2.25, 2.25, { ...expected, simulationStep: 76 }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-surface-stale-step' } });

  const comparison = terrainSurfaceComparison(authored, submitted, 2.25, 2.25);
  expect(comparison).toMatchObject({
    unit: 'm',
    lod: 1.5,
    submittedHeightM: sampled,
    authoredHeightM: terrainHeight(authored, 2.25, 2.25),
  });
  expect(comparison?.absErrorM).toBeGreaterThan(0);
  expect(comparison?.signedErrorM).toBeCloseTo(
    (comparison?.submittedHeightM ?? 0) - (comparison?.authoredHeightM ?? 0),
    6,
  );
});

it('validates optional terrain surfaceWgsl and surfaceParams in both weights and ids encodings', () => {
  const material: MaterialAsset = {
    kind: 'material',
    colorSpace: 'linear',
    parameters: standardSurfaceParameters([]),
    values: { baseColor: [0.4, 0.5, 0.3, 1], roughness: 0.8 },
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const validWgsl = `
fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
  var out = base;
  out.emissive = out.emissive + vec3<f32>(0.2, 0.4, 0.9) * in.slope * in.params.x;
  return out;
}`;
  const validSource = {
    ...source(2, 2, [0, 0, 0, 0]),
    layers: [{ material: 'material', blend: 'weight' as const, period: 8 }],
    surfaceWgsl: validWgsl,
    surfaceParams: [1, 0.5, 0.25, 0] as const,
  };
  expect(cookTerrain(validSource, { kind: 'weights' }).ok).toBe(true);
  expect(cookTerrain(validSource, { kind: 'ids', maxWeightError: 0.01 }).ok).toBe(true);
  const built = buildTerrainAssets(
    validSource,
    (k) => `guid:${k}`,
    { material },
    { kind: 'ids', maxWeightError: 0.01 },
  ).unwrap();
  const root = built.terrain as TerrainAsset;
  expect(root.surfaceWgsl).toBe(validWgsl);
  expect(root.surfaceParams).toEqual([1, 0.5, 0.25, 0]);
  expect(terrainDerivedLayoutValid(root)).toBe(true);

  expect(cookTerrain({ ...validSource, surfaceWgsl: '' }).ok).toBe(false);
  expect(cookTerrain({ ...validSource, surfaceWgsl: 'fn wrong_name() {}' }).ok).toBe(false);
  expect(cookTerrain({ ...validSource, surfaceWgsl: `${validWgsl}${' '.repeat(17_000)}` }).ok).toBe(
    false,
  );
  expect(
    cookTerrain({
      ...validSource,
      surfaceParams: [1, Number.NaN, 0, 0] as unknown as readonly [number, number, number, number],
    }).ok,
  ).toBe(false);
  expect(
    cookTerrain({
      ...validSource,
      surfaceParams: [1, 2, 3] as unknown as readonly [number, number, number, number],
    }).ok,
  ).toBe(false);
  expect(terrainDerivedLayoutValid({ ...root, surfaceWgsl: 'fn bad() {}' })).toBe(false);
});
