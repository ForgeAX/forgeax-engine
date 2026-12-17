/** Immutable dimensions shared by every Standard graph consumer. */
export interface RenderExtent {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly internalWidth: number;
  readonly internalHeight: number;
  readonly scale: number;
  readonly generation: number;
}
