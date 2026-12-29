import type { TerrainAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildTerrainSectionLodMeshData,
  computeTerrainSectionLodPlan,
  terrainLodDistanceScale,
  terrainMaxLodForSubsection,
  terrainSectionSeamMask,
} from '../terrain-lod-mesh.js';

function makeMultiSectionAsset(subsectionVertices: number, gridSections = 4): TerrainAsset {
  const step = subsectionVertices - 1;
  const columns = gridSections * step + 1;
  const rows = gridSections * step + 1;
  const spacing = 2;
  const heights = new Float32Array(columns * rows);
  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < columns; x++) {
      heights[z * columns + x] =
        Math.sin(x * 0.23) * 8 + Math.cos(z * 0.19) * 6 + Math.sin((x + z) * 0.41) * 3;
    }
  }
  const weights = new Float32Array(columns * rows).fill(1);
  const sections = [];
  for (let sz = 0; sz < gridSections; sz++) {
    for (let sx = 0; sx < gridSections; sx++) {
      sections.push({
        x: sx * step * spacing,
        z: sz * step * spacing,
        minHeight: -20,
        maxHeight: 20,
        activeLayers: [0],
        heightTexture: 'h',
        weightTexture: 'w',
        material: 'm',
      });
    }
  }
  return {
    kind: 'terrain',
    columns,
    rows,
    spacing,
    subsectionVertices,
    heights,
    weights,
    layers: [{ material: 'mat-0', blend: 'weight', period: 8 }],
    materialEncoding: { kind: 'weights' },
    heightRange: [-20, 20],
    sections,
    grids: [],
  };
}

function extractBorderPolyline(
  vertices: Float32Array,
  gridAxis: number,
  edge: 'N' | 'E' | 'S' | 'W',
): readonly (readonly [number, number])[] {
  const pts: [number, number][] = [];
  for (let i = 0; i < gridAxis; i++) {
    const rx = edge === 'W' ? 0 : edge === 'E' ? gridAxis - 1 : i;
    const rz = edge === 'N' ? 0 : edge === 'S' ? gridAxis - 1 : i;
    const o = (rz * gridAxis + rx) * 12;
    const horiz = edge === 'N' || edge === 'S' ? (vertices[o] ?? 0) : (vertices[o + 2] ?? 0);
    const y = vertices[o + 1] ?? 0;
    pts.push([horiz, y]);
  }
  return pts;
}

function maxVerticalDeviationFromPolyline(
  fine: readonly (readonly [number, number])[],
  coarse: readonly (readonly [number, number])[],
): number {
  let maxErr = 0;
  for (const [fx, fy] of fine) {
    let segIdx = 0;
    for (let k = 0; k < coarse.length - 1; k++) {
      const x0 = coarse[k]?.[0] ?? 0;
      const x1 = coarse[k + 1]?.[0] ?? 0;
      if (fx >= x0 - 1e-4 && fx <= x1 + 1e-4) {
        segIdx = k;
        break;
      }
    }
    const [x0, y0] = coarse[segIdx] ?? [0, 0];
    const [x1, y1] = coarse[segIdx + 1] ?? [1, 0];
    const t = Math.abs(x1 - x0) > 1e-6 ? (fx - x0) / (x1 - x0) : 0;
    const coarseY = y0 + (y1 - y0) * t;
    maxErr = Math.max(maxErr, Math.abs(fy - coarseY));
  }
  return maxErr;
}

describe('terrain LOD planning and crack-free border stitching', () => {
  it('enforces the 4-neighbor |delta LOD| <= 1 invariant, honors forcedLod and lod0Diameter polarity', () => {
    const asset = makeMultiSectionAsset(32, 4);
    const plans = computeTerrainSectionLodPlan(asset, [0, 0, 0], [5, 10, 5], 1, -1);
    expect(plans).toHaveLength(16);
    expect(plans[0]?.lod).toBe(0);
    expect(plans[15]?.lod).toBeGreaterThan(0);

    for (const plan of plans) {
      for (const neighborLod of plan.neighbors) {
        expect(Math.abs(plan.lod - neighborLod)).toBeLessThanOrEqual(1);
      }
    }

    // forcedLod locks all sections uniformly
    const forced = computeTerrainSectionLodPlan(asset, [0, 0, 0], [5, 10, 5], 1, 2);
    expect(forced.every((p) => p.lod === 2 && p.neighbors.every((n) => n === 2))).toBe(true);

    // Larger lod0Diameter => smaller distance scale => coarser or equal LOD
    const finePlans = computeTerrainSectionLodPlan(
      asset,
      [0, 0, 0],
      [5, 10, 5],
      terrainLodDistanceScale(0.5),
    );
    const coarsePlans = computeTerrainSectionLodPlan(
      asset,
      [0, 0, 0],
      [5, 10, 5],
      terrainLodDistanceScale(2.0),
    );
    const fineSum = finePlans.reduce((a, p) => a + p.lod, 0);
    const coarseSum = coarsePlans.reduce((a, p) => a + p.lod, 0);
    expect(coarseSum).toBeGreaterThan(fineSum);

    // 3D altitude Y coarsens LOD even directly beneath an overhead camera
    const overhead = computeTerrainSectionLodPlan(asset, [0, 0, 0], [5, 450, 5], 1, -1);
    expect(overhead[0]?.lod).toBeGreaterThan(0);
  });

  it.each([
    16, 32, 64,
  ])('produces exact collinear border stitching (zero T-junction crack) and orthonormal tangents for subsectionVertices=%i', (subVerts) => {
    const asset = makeMultiSectionAsset(subVerts, 2);
    const step = subVerts - 1;
    expect(terrainMaxLodForSubsection(subVerts)).toBeGreaterThanOrEqual(2);

    // Verify orthonormal tangents (handedness w = -1 matching createTerrainGrids) and 16-bit indices
    const baseMesh = buildTerrainSectionLodMeshData(asset, 0, 0, subVerts, subVerts, 0, 0);
    expect(baseMesh.indices).toBeInstanceOf(Uint16Array);
    for (let i = 0; i < baseMesh.vertices.length; i += 12) {
      const nx = baseMesh.vertices[i + 3] ?? 0;
      const ny = baseMesh.vertices[i + 4] ?? 0;
      const nz = baseMesh.vertices[i + 5] ?? 0;
      const tx = baseMesh.vertices[i + 8] ?? 0;
      const ty = baseMesh.vertices[i + 9] ?? 0;
      const tz = baseMesh.vertices[i + 10] ?? 0;
      const tw = baseMesh.vertices[i + 11] ?? 0;
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.abs(nx * tx + ny * ty + nz * tz)).toBeLessThan(1e-5);
      expect(tw).toBe(-1);
    }

    // Verify LOD 0 -> LOD 1 and LOD 1 -> LOD 2 across East/West and South/North section seams
    // Neighbors order: [west, east, north, south]; seamMask bits: W=1, E=2, N=4, S=8
    for (const fineLod of [0, 1]) {
      const coarseLod = fineLod + 1;
      const fineAxis = fineLod === 0 ? subVerts : subVerts >> fineLod;
      const coarseAxis = subVerts >> coarseLod;

      // East edge of section (0,0) at fineLod stitched to West edge of section (1,0) at coarseLod
      const eastMask = terrainSectionSeamMask(fineLod, [fineLod, coarseLod, fineLod, fineLod]);
      expect(eastMask).toBe(2);
      const fineWestSec = buildTerrainSectionLodMeshData(
        asset,
        0,
        0,
        subVerts,
        subVerts,
        fineLod,
        eastMask,
      );
      const coarseEastSec = buildTerrainSectionLodMeshData(
        asset,
        step,
        0,
        subVerts,
        subVerts,
        coarseLod,
        0,
      );
      const fineEastLine = extractBorderPolyline(fineWestSec.vertices, fineAxis, 'E');
      const coarseWestLine = extractBorderPolyline(coarseEastSec.vertices, coarseAxis, 'W');
      expect(maxVerticalDeviationFromPolyline(fineEastLine, coarseWestLine)).toBeLessThan(1e-4);

      // South edge of section (0,0) at fineLod stitched to North edge of section (0,1) at coarseLod
      const southMask = terrainSectionSeamMask(fineLod, [fineLod, fineLod, fineLod, coarseLod]);
      expect(southMask).toBe(8);
      const fineNorthSec = buildTerrainSectionLodMeshData(
        asset,
        0,
        0,
        subVerts,
        subVerts,
        fineLod,
        southMask,
      );
      const coarseSouthSec = buildTerrainSectionLodMeshData(
        asset,
        0,
        step,
        subVerts,
        subVerts,
        coarseLod,
        0,
      );
      const fineSouthLine = extractBorderPolyline(fineNorthSec.vertices, fineAxis, 'S');
      const coarseNorthLine = extractBorderPolyline(coarseSouthSec.vertices, coarseAxis, 'N');
      expect(maxVerticalDeviationFromPolyline(fineSouthLine, coarseNorthLine)).toBeLessThan(1e-4);
    }
  });
});
