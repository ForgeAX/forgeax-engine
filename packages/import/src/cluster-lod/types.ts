// Public types, options, build reports, and structured refusal diagnostics
// for the offline GPU-Driven Cluster LOD DAG builder (`ClusterLodBin v1`).

import type { ClusterLodAsset } from '@forgeax/engine-pack';

export type BoundingSphere = readonly [number, number, number, number];

export type ClusterLodRefusalCode =
  | 'cluster-lod-invalid-input'
  | 'cluster-lod-unsupported-deformation'
  | 'cluster-lod-multi-material-unsupported'
  | 'cluster-lod-degenerate-source-triangle'
  | 'cluster-lod-non-manifold-edge'
  | 'cluster-lod-non-manifold-vertex'
  | 'cluster-lod-contacting-thin-sheets'
  | 'cluster-lod-non-convergent-hierarchy'
  | 'cluster-lod-encode-validation-failed';

export interface ClusterLodBuildRefusal {
  readonly code: ClusterLodRefusalCode;
  readonly keepOrdinaryMesh: true;
  readonly sourceKey: string;
  readonly reason: string;
  readonly detail?: Readonly<Record<string, number | string | boolean>>;
}

export interface ClusterLodBuilderOptions {
  readonly sourceKey?: string;
  /** Target maximum triangles per cluster (`<= 128`). Default `128`. */
  readonly maxClusterTriangles?: number;
  /** Preferred minimum triangles per leaf cluster (`<= maxClusterTriangles`). Default `124`. */
  readonly minClusterTriangles?: number;
  /** Maximum distinct vertices per cluster (`<= 256`). Default `256`. */
  readonly maxClusterVertices?: number;
  /** Minimum input clusters per replacement group when partitioning active clusters. Default `8`. */
  readonly minGroupClusters?: number;
  /** Maximum input clusters per replacement group. Default `32`. */
  readonly maxGroupClusters?: number;
  /** Protect open mesh silhouette edges across all simplification levels. Default `true`. */
  readonly lockOpenBoundary?: boolean;
  /** Retry a budget-blocked first level once, requiring locked boundaries and at least 25% fewer triangles overall. Default `false`. */
  readonly allowPartialReduction?: boolean;
  /** Protect split-attribute hard edges (UV seams / sharp normal creases) inside groups. Default `false`. */
  readonly lockHardEdges?: boolean;
  /** Attribute discontinuity weight relative to local mesh extent in QEM edge collapse. Default `0.05`. */
  readonly attributeWeight?: number;
  /** Allow multi-submesh / multi-material static meshes (S04 default `true`; `false` enforces v1 single-slot gate). */
  readonly allowMultiMaterial?: boolean;
  /** Store Pack's static per-cluster raster bounds. Default false. */
  readonly rasterBounds?: boolean;
}

export interface NormalizedClusterLodBuilderConfig {
  readonly sourceKey: string;
  readonly maxClusterTriangles: number;
  readonly minClusterTriangles: number;
  readonly maxClusterVertices: number;
  readonly minGroupClusters: number;
  readonly maxGroupClusters: number;
  readonly lockOpenBoundary: boolean;
  readonly allowPartialReduction?: boolean;
  readonly lockHardEdges: boolean;
  readonly attributeWeight: number;
  readonly allowMultiMaterial: boolean;
  readonly rasterBounds?: boolean;
}

export interface ClusterLodLevelBuildStats {
  readonly level: number;
  readonly groupCount: number;
  readonly inputClusterCount: number;
  readonly outputClusterCount: number;
  readonly inputTriangleCount: number;
  readonly outputTriangleCount: number;
  readonly maxGroupError: number;
}

export interface ClusterLodBuildReport {
  readonly sourceKey: string;
  readonly finestTriangleCount: number;
  readonly coarsestTriangleCount: number;
  readonly baseVertexCount: number;
  readonly totalVertexCount: number;
  readonly synthesizedVertexCount: number;
  readonly clusterCount: number;
  readonly groupCount: number;
  readonly levelCount: number;
  /** Surviving simplified triangles retained across levels due to open-silhouette or hard-edge protection. */
  readonly extraProtectedTriangles: number;
  readonly openBoundaryEdgeCount: number;
  readonly hardAttributeEdgeCount: number;
  readonly materialSlotCount?: number;
  readonly crossMaterialEdgeCount?: number;
  readonly levels: readonly ClusterLodLevelBuildStats[];
}

export interface ClusterLodBuildProduct {
  /** Freshly decoded and validated `ClusterLodAsset` ready for GPU upload or CPU cut evaluation. */
  readonly asset: ClusterLodAsset;
  /** Encoded `ClusterLodBin v1` little-endian binary payload. */
  readonly bytes: Uint8Array;
  /** Deterministic hierarchy build summary and protected-edge accounting. */
  readonly report: ClusterLodBuildReport;
}

export function makeClusterLodRefusal(
  code: ClusterLodRefusalCode,
  sourceKey: string,
  reason: string,
  detail?: Readonly<Record<string, number | string | boolean>>,
): ClusterLodBuildRefusal {
  return detail === undefined
    ? { code, keepOrdinaryMesh: true, sourceKey, reason }
    : { code, keepOrdinaryMesh: true, sourceKey, reason, detail };
}
