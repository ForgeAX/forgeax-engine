/** Single-layer triangular surface, baked in the display mesh's local space. */
export interface ClothAsset {
  readonly kind: 'cloth';
  readonly version: 1;
  readonly meshGuid: string;
  readonly meshSignature: string;
  readonly rest: readonly number[];
  readonly triangles: readonly number[];
  /** Per display vertex: triangle ordinal and three (weight B, weight C, normal distance) triples. */
  readonly bindings: readonly number[];
}

/** Embedded LOD0 display surface in a positively oriented tetrahedral control volume. */
export interface SoftBodyAsset {
  readonly kind: 'soft-body';
  readonly version: 1;
  readonly meshGuid: string;
  readonly meshSignature: string;
  readonly rest: readonly number[];
  readonly tetrahedra: readonly number[];
  /** Cell ordinal, three position coordinates, tangent and bitangent differential coordinates. */
  readonly bindings: readonly number[];
}
