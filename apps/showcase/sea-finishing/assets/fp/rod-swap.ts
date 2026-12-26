import { GameConfig } from '../shared/game-config.ts';
import type { RodPreview } from '../shared/fishing-channel.ts';

export type RodSelection = { readonly id: string; readonly rod: RodPreview };
type SwapPhase = 'idle' | 'lowering' | 'raising';
const config = GameConfig.rodChange;
const sameRod = (a: RodSelection, b: RodSelection) => a.id === b.id && a.rod === b.rod;
const ease = (t: number) => t * t * (3 - 2 * t);

/** The old rod is lowered completely before the new model appears and rises. */
export class RodSwap {
  displayed: RodSelection;
  requested: RodSelection;
  phase: SwapPhase = 'idle';
  private elapsed = 0;

  constructor(initial: RodSelection) {
    this.displayed = this.requested = initial;
  }

  get pending(): boolean { return !sameRod(this.displayed, this.requested); }
  get moving(): boolean { return this.phase !== 'idle'; }

  request(next: RodSelection, immediate = false): void {
    this.requested = next;
    if (immediate) {
      this.displayed = next;
      this.phase = 'idle';
      this.elapsed = 0;
    }
  }

  update(delta: number, available: boolean): void {
    if (!available) return;
    if (this.phase === 'idle') {
      if (!this.pending) return;
      this.phase = 'lowering';
      this.elapsed = 0;
    }
    this.elapsed += Math.max(0, delta);
    if (this.phase === 'lowering' && this.elapsed >= config.lower_seconds) {
      this.displayed = this.requested;
      this.phase = 'raising';
      this.elapsed = 0;
    } else if (this.phase === 'raising' && this.elapsed >= config.raise_seconds) {
      this.phase = 'idle';
      this.elapsed = 0;
    }
  }

  get lowered(): number {
    if (this.phase === 'lowering') return ease(Math.min(1, this.elapsed / config.lower_seconds));
    if (this.phase === 'raising') return 1 - ease(Math.min(1, this.elapsed / config.raise_seconds));
    return 0;
  }
}
