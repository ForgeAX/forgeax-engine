export type ViewportHitRequest = Readonly<
  Record<'x' | 'y' | 'width' | 'height' | 'afterFrameId' | 'deviceGeneration', number>
> & {
  readonly worldIdentity: string;
};
type SampledViewportHit = {
  readonly frameId: number;
  readonly publicationRevision?: number;
};
export type ViewportHitResult =
  | ({ readonly kind: 'hit'; readonly entity: number } & SampledViewportHit)
  | ({ readonly kind: 'miss'; readonly entity: null } & SampledViewportHit)
  | {
      readonly kind: 'unavailable';
      readonly detail?: Readonly<Record<'shader' | 'entryPoint', string | undefined>> & {
        readonly effects: import('@forgeax/engine-types').ShaderEntryPointEffects | undefined;
        readonly entity: number;
      };
      readonly reason:
        | 'backend'
        | 'geometry-coverage'
        | 'material-coverage'
        | 'gpu-driven-draws'
        | 'hit-pass'
        | 'invalid-pixel'
        | 'no-ready-frame'
        | 'readback-timeout'
        | 'render-not-ready'
        | 'renderer'
        | 'shader-preparation'
        | 'shader-preparation-timeout'
        | 'transport'
        | 'view-coverage'
        | 'view-mapping'
        | 'view-resolution';
    }
  | {
      readonly kind: 'stale';
      readonly reason:
        | 'cancelled'
        | 'device-generation'
        | 'frame-identity'
        | 'render-session'
        | 'renderer'
        | 'session-ended'
        | 'superseded-request'
        | 'viewport-extent'
        | 'world-or-request';
    };
