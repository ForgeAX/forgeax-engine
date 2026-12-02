export interface LayerOptions {
  /** Signed gap between the source surface and the layer, along its normals (meters). */
  readonly offset: number;
  /** Wall thickness grown outward from the layer (default 0: a single sheet). */
  readonly thickness?: number;
  /** With a thickness: `closed` (default) joins both sheets with rim quads, `open` leaves them apart. */
  readonly rim?: 'closed' | 'open';
  /**
   * Wrap the offset sheet back to exactly `offset` from the source surface (nearest
   * point, interpolated normals) instead of the per-vertex normal solve, so curved
   * regions keep a constant gap.
   */
  readonly conform?: boolean;
  /** Pass-through of the shell's `clamp` for thicknesses beyond the local feature size. */
  readonly clamp?: boolean;
  /** Pass-through of the shell's `taper`: the wall thins to nothing at the layer's edges (no rim). */
  readonly taper?: number;
}
