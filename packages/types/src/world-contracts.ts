/** Streaming distances of one layer of cells, in meters from the nearest anchor to a cell's bounds. */
export interface WorldAssetLayer {
  readonly name: string;
  /** Cells at or inside this distance are made active. */
  readonly activeRadius: number;
  /** Cells at or inside this distance are kept prepared. */
  readonly preparedRadius: number;
  /** Extra distance a cell keeps its state after leaving a radius. */
  readonly hysteresis: number;
}

/** One asset some cell holds, counted once however many cells hold it. */
export interface WorldAssetWeight {
  readonly guid: string;
  /** Bytes of the binary data in the asset's payload, as the cook measured them. */
  readonly bytes: number;
}

/** One independently streamed cell of a cooked world. */
export interface WorldAssetCell {
  /** Stable within the world: the layer name, grid level and grid coordinates. */
  readonly id: string;
  /** GUID of the cell's static Scene. */
  readonly scene: string;
  /** GUID of the Scene with the cell's gameplay objects, when it has any. */
  readonly objects?: string;
  /** World-space bounds of everything the cell holds: minimum x, y, z, then maximum x, y, z. */
  readonly bounds: readonly [number, number, number, number, number, number];
  /** Index into `WorldAsset.layers`. */
  readonly layer: number;
  /** Index into `WorldAsset.cells` of the lower-detail cell this cell replaces. */
  readonly replaces?: number;
  /** Indices into `WorldAsset.assets`: the asset closure of the cell's Scenes. */
  readonly assets: readonly number[];
  /** Entities the cell's Scenes declare. */
  readonly entities: number;
}

/**
 * A cooked world: the cells one authored world was divided into and what each holds. The cook
 * writes it; streaming reads it and never has to load a cell to learn its place or its weight.
 */
export interface WorldAsset {
  readonly kind: 'world';
  readonly version: 1;
  /** Edge of a level-0 cell on the ground plane, in meters. Level `n` cells are `2^n` as wide. */
  readonly cellSize: number;
  readonly layers: readonly WorldAssetLayer[];
  /** Ordered by id. */
  readonly cells: readonly WorldAssetCell[];
  /** Ordered by GUID. */
  readonly assets: readonly WorldAssetWeight[];
  /** GUID of the Scene that stays loaded while the world is open. */
  readonly persistent?: string;
  /** GUID of the navigation mesh baked for the whole world. */
  readonly navigation?: string;
}
