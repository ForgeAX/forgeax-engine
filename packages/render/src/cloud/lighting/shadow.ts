import type { CloudRgb } from '../contracts';

export interface CloudShadowProjection {
  readonly revision: number;
  readonly resolution: number;
  readonly range: number;
  readonly texelSize: number;
  readonly center: CloudRgb;
  readonly origin: CloudRgb;
  readonly right: CloudRgb;
  readonly up: CloudRgb;
  readonly sunDirection: CloudRgb;
  readonly lowSun: boolean;
}

export interface CookedCloudShadow {
  readonly lightDistanceMeters?: number;
  readonly directionToLight: CloudRgb;
  readonly origin: CloudRgb;
  readonly right: CloudRgb;
  readonly up: CloudRgb;
  readonly extentMeters: number;
  readonly depthMeters: number;
  readonly resolution: number;
  readonly mapSamples: number;
  readonly ue5Reference?: boolean;
  readonly spatialPasses?: number;
  /** Resolved floating-point midpoint budget for this view. */
  readonly traceSamples?: number;
  readonly mode: number;
  readonly cast: boolean;
  readonly biasMeters: number;
  readonly strength: number;
  readonly surfaceStrength: number;
  readonly atmosphereStrength?: number;
}

export type CloudShadowSettings = Omit<
  CookedCloudShadow,
  'origin' | 'right' | 'up' | 'traceSamples'
>;
