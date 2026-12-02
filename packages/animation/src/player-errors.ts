interface AnimationPlayerSlotLengthMismatchDetail {
  readonly entity: number;
  readonly clips: number;
  readonly times: number;
  readonly weights: number;
  readonly speeds: number;
}

/** Structured error when `clips`/`times`/`weights`/`speeds` lengths disagree on an AnimationPlayer. */
export class AnimationPlayerSlotLengthMismatchError extends Error {
  readonly code = 'animation-player-slot-length-mismatch' as const;
  readonly expected = 'AnimationPlayer clips/times/weights/speeds columns share one length';
  readonly hint: string;

  constructor(readonly detail: AnimationPlayerSlotLengthMismatchDetail) {
    const { entity, clips, times, weights, speeds } = detail;
    super(
      `AnimationPlayer slot length mismatch on entity ${entity}: clips=${clips}, times=${times}, weights=${weights}, speeds=${speeds}`,
    );
    this.name = 'AnimationPlayerSlotLengthMismatchError';
    this.hint = `entity ${entity} AnimationPlayer columns are length-desynced (clips=${clips}, times=${times}, weights=${weights}, speeds=${speeds}); write all four parallel columns at the same length on every AnimationPlayer write -- a variable array<T> column does not tail-pad a short write`;
  }
}
