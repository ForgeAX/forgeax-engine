import type { RenderError } from '../errors/render';
import type { PointsLinesLane } from './record';
import type { PointsLinesStyle } from './snapshot';

export type PointsLinesSourceError = Extract<
  RenderError,
  { readonly code: `points-lines-${string}` }
>;

export type PointsLinesInspectionLane = 'pending' | 'refused' | PointsLinesLane;

export interface PointsLinesInspectionCache {
  readonly hit: boolean;
  readonly rebuilds: number;
  readonly evictions: number;
}

export type PointsLinesInspectionRefusal = Pick<
  PointsLinesSourceError,
  'code' | 'expected' | 'hint' | 'detail'
> & {
  readonly generation: number;
  readonly lastKnownGood: boolean;
};

export interface PointsLinesInspection {
  readonly entityKey: number;
  readonly component: 'Points' | 'Lines';
  readonly meshHandle: number;
  readonly meshGeneration: number;
  readonly materialHandle: number;
  readonly materialGeneration: number;
  readonly style: PointsLinesStyle;
  readonly topology: 'point-list' | 'line-list' | 'line-strip';
  readonly lane: PointsLinesInspectionLane;
  readonly pointCount: number;
  readonly segmentCount: number;
  readonly sourceBytes: number;
  readonly derivedBytes: number;
  readonly cache: PointsLinesInspectionCache;
  readonly drawCount: number;
  readonly uploadBytes: number;
  readonly lastKnownGood: boolean;
  readonly refusal?: PointsLinesInspectionRefusal;
}
