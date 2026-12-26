import { GameConfig } from '../shared/game-config.ts';

const config = GameConfig.environment;

export type LightningFrame = {
  flash: number;
  azimuth: number;
  seed: number;
  strikes: number;
};

/** Weather runs in real game seconds, independently of the debug day/night clock. */
export class LightningStorm {
  private active = false;
  private firstDelay = 0;
  private progress = 0;
  private nextInterval = 0;
  private remaining = 0;
  private azimuth = 0;
  private seed = 0;
  private strikes = 0;

  constructor(private readonly random: () => number = Math.random) {}

  get frame(): LightningFrame {
    const fade = this.remaining / config.lightning_duration_seconds;
    return { flash: fade * fade, azimuth: this.azimuth, seed: this.seed, strikes: this.strikes };
  }

  advance(seconds: number, enabled: boolean, strikesPerMinute: number, viewerAzimuth: number): LightningFrame {
    if (!enabled || strikesPerMinute <= 0) {
      this.active = false;
      this.remaining = 0;
      return this.frame;
    }
    if (!this.active) {
      this.active = true;
      this.firstDelay = config.lightning_first_delay_seconds;
      this.progress = 0;
    }
    this.remaining = Math.max(0, this.remaining - seconds);
    if (this.firstDelay > 0) {
      this.firstDelay -= seconds;
      if (this.firstDelay > 0) return this.frame;
    } else {
      this.progress += seconds * strikesPerMinute / 60;
      if (this.progress < this.nextInterval) return this.frame;
    }

    const [min, max] = config.lightning_interval_factor_range;
    this.nextInterval = min! + (max! - min!) * this.random();
    this.progress = 0;
    this.remaining = config.lightning_duration_seconds;
    this.azimuth = viewerAzimuth + (2 * this.random() - 1) * config.lightning_yaw_spread_deg * Math.PI / 180;
    this.seed = this.random();
    this.strikes++;
    return this.frame;
  }
}
