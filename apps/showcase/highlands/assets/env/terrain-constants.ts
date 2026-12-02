// Split from the terrain field so layout modules can read constants without a cycle.
export const TERRAIN = Object.freeze({
  columns: 497,
  rows: 497,
  spacing: 2,
  subsectionVertices: 32,
  seed: 20261127,
  waterLevel: -4.5,
});
