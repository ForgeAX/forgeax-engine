import type { AssetHandle } from './asset-handle.js';

/** Source GUIDs are linked to owned handles when admitted to the runtime. */
type TerrainReference<K extends string> = string | AssetHandle<K>;

interface TerrainLayerSurface {
  readonly material: TerrainReference<'material'>;
  /**
   * Texture repeat period in Terrain-local metres. Omitted, the layer repeats once
   * per subsection. Layers of an ID-encoded Terrain share one period.
   */
  readonly period?: number;
}

/** Ordered Landscape layer semantics; alpha layers composite after the weight group. */
export type TerrainLayer =
  | (TerrainLayerSurface & { readonly blend: 'weight' | 'alpha' })
  | (TerrainLayerSurface & {
      readonly blend: 'height';
      readonly height: TerrainReference<'texture'>;
      readonly heightRange: readonly [number, number];
    });

/** Author input. Samples are metres, X-fast row-major on the local XZ plane. */
export interface TerrainSource {
  readonly columns: number;
  readonly rows: number;
  readonly spacing: number;
  readonly subsectionVertices: number;
  readonly heights: Float32Array;
  /** Sample-major, one linear weight per ordered layer. */
  readonly weights: Float32Array;
  readonly layers: readonly TerrainLayer[];
  /** Linear RGBA bias, indexed by author layer, for up to four weight-blended layers. */
  readonly weightDetail?: {
    readonly texture: TerrainReference<'texture' | 'gpu-texture'>;
    /** Texture repeat period in Terrain-local metres. */
    readonly period: number;
    /** Maximum absolute bias in log2 weight units, from zero to four. */
    readonly strength: number;
  };
}

/** Cooked subsection. Edge values are derived from the same source coordinates. */
export interface TerrainSection {
  readonly x: number;
  readonly z: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly activeLayers: readonly number[];
  readonly heightTexture: TerrainReference<'texture'>;
  readonly weightTexture: TerrainReference<'texture'>;
  readonly material: TerrainReference<'material'>;
}

/** Cook policy; compact controls are derived data, never the author painting format. */
export type TerrainMaterialEncoding =
  | { readonly kind: 'weights' }
  | { readonly kind: 'ids'; readonly maxWeightError: number };

/** Controlled-size Landscape closure; per-view state never enters this asset. */
export interface TerrainAsset extends TerrainSource {
  readonly kind: 'terrain';
  readonly materialEncoding: TerrainMaterialEncoding;
  readonly heightRange: readonly [number, number];
  readonly sections: readonly TerrainSection[];
  /** Shared integer-LOD grid meshes, finest first. */
  readonly grids: readonly TerrainReference<'mesh'>[];
}

export type TerrainErrorCode =
  | 'terrain-input-invalid'
  | 'terrain-layer-invalid'
  | 'terrain-layer-budget-exceeded'
  | 'terrain-pose-unsupported'
  | 'terrain-query-unavailable';

export interface TerrainError {
  readonly code: TerrainErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly field: string; readonly actual?: unknown };
}
