export type VolumeTimingObservation =
  | {
      readonly status: 'ready';
      readonly unit: 'ms';
      /** Envelope of authored volumetric pass boundaries, including gaps and overlap. */
      readonly totalMs: number;
      /** Derived envelope of all graph pass boundaries, not a native outer query or FPS. */
      readonly frameMs: number;
      readonly passes: readonly { readonly name: string; readonly milliseconds: number }[];
      /** Cloud producer timings captured by the same physical timestamp lane. */
      readonly cloud?: {
        readonly totalMs: number;
        readonly passes: readonly { readonly name: string; readonly milliseconds: number }[];
      };
    }
  | {
      readonly status: 'unavailable';
      readonly reason: string;
    };
