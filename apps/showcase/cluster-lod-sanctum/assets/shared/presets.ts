// Shared GUID registry, 9-mode ViewportOutput catalog, lighting preset, and constants
// for the Ancient Canyon Sanctum Cluster LOD + Visibility Buffer showcase.

import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';
import type { ViewportOutputMode } from '@forgeax/engine/render';
import {
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeId,
  type SanctumMaterialId,
} from './sanctum-archetypes.ts';

export const PACKAGE_IDS = {
  build: definePackageId('019fa4c1-7e2b-7000-8000-6e8a4f1d3b5a'),
  sanctum: definePackageId('019fb7d2-8f3c-7000-8000-7f9b5a2e4c6b'),
  engine: definePackageId('019fc8e3-9a4d-7000-8000-8a1c6b3f5d7c'),
  frontend: definePackageId('019fd9f4-ab5e-7000-8000-9b2d7c4a6e8d'),
} as const;

export function sanctumGuid(key: string): string {
  return AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.sanctum, key));
}

export const ROOT_GUIDS = {
  build: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.build, 'plugin/build')),
  engine: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.engine, 'plugin/engine')),
  frontend: AssetGuid.format(AssetGuid.derive(PACKAGE_IDS.frontend, 'plugin/frontend')),
} as const;

export interface MaterialTextureGuidSet {
  readonly albedo: string;
  readonly normal: string;
  readonly metallicRoughness: string;
}

function buildArchetypeGuidMap(): Readonly<Record<SanctumArchetypeId, string>> {
  const out = {} as Record<SanctumArchetypeId, string>;
  for (const id of SANCTUM_ARCHETYPE_IDS) {
    out[id] = sanctumGuid(`mesh/${id}`);
  }
  return out;
}

function buildMaterialGuidMap(): Readonly<Record<SanctumMaterialId, string>> {
  const out = {} as Record<SanctumMaterialId, string>;
  for (const id of SANCTUM_MATERIAL_IDS) {
    out[id] = sanctumGuid(`material/${id}`);
  }
  return out;
}

function buildTextureGuidMap(): Readonly<Record<SanctumMaterialId, MaterialTextureGuidSet>> {
  const out = {} as Record<SanctumMaterialId, MaterialTextureGuidSet>;
  for (const id of SANCTUM_MATERIAL_IDS) {
    out[id] = {
      albedo: sanctumGuid(`texture/${id}/albedo`),
      normal: sanctumGuid(`texture/${id}/normal`),
      metallicRoughness: sanctumGuid(`texture/${id}/metallic-roughness`),
    };
  }
  return out;
}

export const SANCTUM_GUIDS = {
  sampler: sanctumGuid('sampler/pbr-repeat'),
  meshes: buildArchetypeGuidMap(),
  materials: buildMaterialGuidMap(),
  textures: buildTextureGuidMap(),
} as const;

export const SANCTUM_PBR_TEXTURE_SIZE = 512;
export const SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE = 1.5;
export const SANCTUM_MIN_TARGET_PIXELS_PER_EDGE = 0.5;
export const SANCTUM_MAX_TARGET_PIXELS_PER_EDGE = 4.0;

export type SanctumViewportModeId =
  | 'lit'
  | 'cluster-lod-clusters'
  | 'cluster-lod-groups'
  | 'cluster-lod-levels'
  | 'cluster-lod-error'
  | 'cluster-lod-overview'
  | 'visibility-triangles'
  | 'visibility-material-bins'
  | 'visibility-overview';

export interface SanctumViewportModeSpec {
  readonly hotkey: '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
  readonly code: string;
  readonly id: SanctumViewportModeId & ViewportOutputMode;
  readonly shortLabel: string;
  readonly badgeLabel: string;
  readonly category: 'lit' | 'cluster-lod' | 'visibility';
  readonly description: string;
}

export const SANCTUM_VIEWPORT_MODES: readonly SanctumViewportModeSpec[] = [
  {
    hotkey: '1',
    code: 'Digit1',
    id: 'lit',
    shortLabel: '1 · Lit PBR',
    badgeLabel: 'LIT PBR · COMPACT DEFERRED + VISIBILITY BUFFER',
    category: 'lit',
    description: 'Physical deferred lighting, raking canyon sun shadows, skylight, golden haze, ACES tonemap, and bloom.',
  },
  {
    hotkey: '2',
    code: 'Digit2',
    id: 'cluster-lod-clusters',
    shortLabel: '2 · Clusters',
    badgeLabel: 'CLUSTER LOD · CLUSTERS',
    category: 'cluster-lod',
    description: 'Deterministic per-cluster palette showing live GPU DAG cut granularity across depth.',
  },
  {
    hotkey: '3',
    code: 'Digit3',
    id: 'cluster-lod-groups',
    shortLabel: '3 · Groups',
    badgeLabel: 'CLUSTER LOD · GROUPS',
    category: 'cluster-lod',
    description: 'Atomic simplification group partitions with crack-free locked group boundaries.',
  },
  {
    hotkey: '4',
    code: 'Digit4',
    id: 'cluster-lod-levels',
    shortLabel: '4 · Levels',
    badgeLabel: 'CLUSTER LOD · HIERARCHY LEVELS (L0..L8)',
    category: 'cluster-lod',
    description: 'Continuous 9-level DAG depth progression from near-field L0 (blue) to far-field L8 (red).',
  },
  {
    hotkey: '5',
    code: 'Digit5',
    id: 'cluster-lod-error',
    shortLabel: '5 · Error',
    badgeLabel: 'CLUSTER LOD · PROJECTED SCREEN ERROR',
    category: 'cluster-lod',
    description: 'Screen-space projected simplification error heatmap relative to targetPixelsPerEdge.',
  },
  {
    hotkey: '6',
    code: 'Digit6',
    id: 'cluster-lod-overview',
    shortLabel: '6 · CLOD 2×2',
    badgeLabel: 'CLUSTER LOD · 2×2 OVERVIEW',
    category: 'cluster-lod',
    description: 'Simultaneous 2×2 split view of Clusters, Groups, Hierarchy Levels, and Screen Error.',
  },
  {
    hotkey: '7',
    code: 'Digit7',
    id: 'visibility-triangles',
    shortLabel: '7 · VB Tris',
    badgeLabel: 'VISIBILITY BUFFER · TRIANGLES',
    category: 'visibility',
    description: 'Per-triangle primitive IDs rasterized into the 64-bit Visibility Buffer.',
  },
  {
    hotkey: '8',
    code: 'Digit8',
    id: 'visibility-material-bins',
    shortLabel: '8 · VB Bins',
    badgeLabel: 'VISIBILITY BUFFER · MATERIAL BINS',
    category: 'visibility',
    description: 'Compute-classified shading bins for sandstone, limestone, volcanic basalt, and relic bronze.',
  },
  {
    hotkey: '9',
    code: 'Digit9',
    id: 'visibility-overview',
    shortLabel: '9 · VB 2×2',
    badgeLabel: 'VISIBILITY BUFFER · 2×2 OVERVIEW',
    category: 'visibility',
    description: 'Simultaneous 2×2 split view of Triangles, Draw Rows, Material Bins, and Linear Depth.',
  },
] as const;

export function getSanctumViewportMode(id: SanctumViewportModeId): SanctumViewportModeSpec {
  return SANCTUM_VIEWPORT_MODES.find((m) => m.id === id) ?? SANCTUM_VIEWPORT_MODES[0]!;
}

export const SANCTUM_LIGHTING = {
  sunElevationDeg: 22,
  sunAzimuthDeg: 146,
  sunColor: [1.0, 0.78, 0.52] as const,
  sunIntensity: 5.8,
  shadowDistance: 260,
  skylightIntensity: 0.26,
  fogColor: [0.055, 0.032, 0.014] as const,
  fogDensity: 0.00165,
  fogHeightFalloff: 0.016,
  fogMaxOpacity: 0.74,
  exposure: 0.82,
  bloomThreshold: 1.15,
  bloomIntensity: 0.2,
} as const;

export function sunDirectionFromAngles(
  elevationDeg: number,
  azimuthDeg: number,
): [number, number, number] {
  const el = (elevationDeg * Math.PI) / 180;
  const az = (azimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const toSunX = Math.sin(az) * cosEl;
  const toSunY = Math.sin(el);
  const toSunZ = -Math.cos(az) * cosEl;
  return [-toSunX, -toSunY, -toSunZ];
}

// Per-archetype baked source triangle counts matching assets/generated/manifest.json.
export const BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE: Readonly<Record<SanctumArchetypeId, number>> = {
  'canyon-cliff-wall': 53_952,
  'ribbed-temple-arch': 50_432,
  'fluted-monolith-column': 38_640,
  'guardian-relic-monolith': 55_860,
  'terraced-canyon-floor': 46_256,
  'eroded-rock-spire': 40_768,
};
