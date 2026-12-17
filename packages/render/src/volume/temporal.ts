/** Accepted projector facts shared by surface and volume consumers. */
export interface VolumeProjectorTuple {
  readonly guid: string;
  readonly generation: number;
  readonly view: string;
  readonly sampler: string;
  readonly projection: string;
  readonly revision: number;
}
