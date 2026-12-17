import {
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexLayoutProjection,
} from '@forgeax/engine-geometry';

/** The canonical position/normal/uv/tangent stream produced by triangle expansion. */
export const POINTS_LINES_VERTEX_LAYOUT = deriveVertexLayoutProjection(
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
);

export type PointsLinesLane = 'direct' | 'clustered' | 'cpu-webgl2';
