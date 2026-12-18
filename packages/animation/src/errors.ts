/** Structured error when `clips`/`times`/`weights`/`speeds` lengths disagree on an AnimationPlayer. */
export class AnimationPlayerSlotLengthMismatchError extends Error {
  readonly code = 'animation-player-slot-length-mismatch' as const;
  readonly expected = 'AnimationPlayer clips/times/weights/speeds columns share one length';
  readonly hint: string;

  constructor(
    readonly detail: {
      readonly entity: number;
      readonly clips: number;
      readonly times: number;
      readonly weights: number;
      readonly speeds: number;
    },
  ) {
    const { entity, clips, times, weights, speeds } = detail;
    super(
      `AnimationPlayer slot length mismatch on entity ${entity}: clips=${clips}, times=${times}, weights=${weights}, speeds=${speeds}`,
    );
    this.name = 'AnimationPlayerSlotLengthMismatchError';
    this.hint = `entity ${entity} AnimationPlayer columns are length-desynced (clips=${clips}, times=${times}, weights=${weights}, speeds=${speeds}); write all four parallel columns at the same length on every AnimationPlayer write -- a variable array<T> column does not tail-pad a short write`;
  }
}

interface AnimationErrorDetails {
  readonly 'animation-retarget-clip-invalid': { readonly reason: string };
  readonly 'animation-skeleton-invalid': {
    readonly reason: string;
    readonly entity?: number;
    readonly joint?: number;
  };
  readonly 'animation-skeleton-stale': {
    readonly entity: number;
    readonly reason?: string;
    readonly field?: string;
  };
  readonly 'animation-solver-options-invalid': {
    readonly reason?: string;
    readonly weight?: number;
    readonly rootScale?: number;
    readonly iterations?: number;
    readonly tolerance?: number;
    readonly maxAngle?: number;
  };
  readonly 'animation-solver-write-failed': { readonly entity: number; readonly cause: string };
  readonly 'animation-rig-invalid': {
    readonly reason: string;
    readonly entity?: number;
    readonly targetId?: string;
  };
}

export type AnimationBindingErrorCode = keyof AnimationErrorDetails;
export type AnimationError = {
  [Code in AnimationBindingErrorCode]: AnimationBindingError<Code>;
}[AnimationBindingErrorCode];

export class AnimationBindingError<
  Code extends AnimationBindingErrorCode = AnimationBindingErrorCode,
> extends Error {
  override readonly name = 'AnimationBindingError';
  readonly expected =
    'live explicit animation bindings, finite normalized TRS, and bounded solver inputs';
  readonly hint =
    'inspect detail; repair the authored binding or recapture the reference pose before retrying';
  constructor(
    readonly code: Code,
    readonly detail: AnimationErrorDetails[Code],
  ) {
    super(`[${code}] inspect detail and rebuild the animation binding`);
  }
}

interface AnimationBlendErrorDetails {
  readonly 'animation-blend-space-invalid': {
    readonly field: 'samples' | 'triangles' | 'position' | 'weights';
    readonly reason: string;
    readonly index?: number;
  };
  readonly 'animation-mask-invalid': { readonly reason: string; readonly index?: number };
  readonly 'animation-player-slot-invalid': {
    readonly entity: number;
    readonly reason: string;
    readonly slot?: number;
  };
  readonly 'animation-player-mask-length-mismatch': {
    readonly entity: number;
    readonly field: 'masks';
    readonly expectedLength: number;
    readonly actualLength: number;
  };
}

export type AnimationBlendErrorCode = keyof AnimationBlendErrorDetails;
export type AnimationBlendFailure = {
  [Code in AnimationBlendErrorCode]: AnimationBlendError<Code>;
}[AnimationBlendErrorCode];

export class AnimationBlendError<Code extends AnimationBlendErrorCode> extends Error {
  override readonly name = 'AnimationBlendError';
  readonly expected = 'finite sample spaces, valid target masks and aligned player mask columns';
  readonly hint =
    'repair the input identified by detail before sampling or rebuilding a failed World';
  constructor(
    readonly code: Code,
    readonly detail: AnimationBlendErrorDetails[Code],
  ) {
    super(`[${code}] inspect detail and repair the animation blending input`);
  }
}

interface PlaybackErrorDetails {
  readonly 'animation-playback-invalid': { readonly reason: string; readonly slot?: number };
  readonly 'animation-timeline-invalid': { readonly reason: string; readonly key?: number };
  readonly 'animation-timeline-overflow': { readonly player: number; readonly limit: number };
  readonly 'animation-root-motion-invalid': { readonly reason: string; readonly targetId: string };
}

export type AnimationPlaybackErrorCode = keyof PlaybackErrorDetails;
export type AnimationPlaybackFailure = {
  [Code in AnimationPlaybackErrorCode]: AnimationPlaybackError<Code>;
}[AnimationPlaybackErrorCode];

export class AnimationPlaybackError<
  Code extends AnimationPlaybackErrorCode = AnimationPlaybackErrorCode,
> extends Error {
  override readonly name = 'AnimationPlaybackError';
  readonly expected = 'finite playback intervals, valid timeline keys and bounded effects';
  readonly hint =
    'inspect detail; repair authored keys or reduce the playback step before retrying';
  constructor(
    readonly code: Code,
    readonly detail: PlaybackErrorDetails[Code],
  ) {
    super(`[${code}] inspect detail and repair playback input`);
  }
}

export type SplineIKErrorCode =
  | 'spline-ik-invalid'
  | 'spline-ik-stale'
  | 'spline-ik-length-unreachable'
  | 'spline-ik-conflict';

export class SplineIKError extends Error {
  override readonly name = 'SplineIKError';
  readonly expected = 'live explicit contiguous chain, finite controls and supported uniform scale';
  readonly hint = 'repair the named binding or curve; rebind after topology changes';
  constructor(
    readonly code: SplineIKErrorCode,
    readonly detail: { readonly reason: string; readonly entity?: number; readonly joint?: number },
  ) {
    super(`[${code}] ${detail.reason}`);
  }
}
