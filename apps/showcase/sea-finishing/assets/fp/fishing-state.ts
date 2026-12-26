import { rig } from './fishing-pose.ts';

export type FishingPhase =
  | 'idle'
  | 'charging'
  | 'casting'
  | 'waiting'
  | 'bite'
  | 'hooking'
  | 'reeling'
  | 'retrieving'
  | 'landing'
  | 'recovering'
  | 'escaped';

export type RhythmJudgement = 'perfect' | 'great' | 'cool' | 'bad' | 'miss';

export type FishBehavior = 'cruise' | 'sprint' | 'tired';

export type FishingModifiers = {
  /** 鱼竿抛距加成（米） */
  readonly castBonusM?: number;
  /** 咬钩等待倍率（<1 更快咬钩，>1 无饵变慢） */
  readonly biteDelayScale?: number;
  readonly biteDelaySeconds?: number;
  /** 综合鱼拉力系数（兼容回退项） */
  readonly fishPullScale?: number;
  /** 当前中钩鱼实际持续巡游拉力（kgf，随体重缩放） */
  readonly sustainKgf?: number;
  /** 当前中钩鱼实际爆发冲刺拉力（kgf，随体重缩放） */
  readonly burstKgf?: number;
  /** 当前鱼线有效承受上限 S_eff（kgf） */
  readonly lineCapacityKgf?: number;
  /** 竿号低于鱼种门槛时的应力惩罚倍率（默认 1.0） */
  readonly underClassPenalty?: number;
  /** 鱼竿 + 船体卸力辅助（降低收线与冲刺张力） */
  readonly dragAssist?: number;
  /** 是否为 L/XL 大鱼（冲刺更猛、喘息更清晰） */
  readonly isLargeFish?: boolean;
  readonly rhythm?: { readonly hits: number; readonly cyclesPerSecond: number; readonly hitWindow: number; readonly judgementWindowRatios: readonly [number, number, number, number]; readonly feedbackSeconds: number; readonly roundSeconds: number; readonly targetRange: readonly [number, number] };
};

export type FishingInput = {
  cast: boolean;
  reel: boolean;
  cancel: boolean;
  active: boolean;
  canCast: boolean;
  steer?: number;
  rhythmPressed?: 'Q' | 'E';
  /** 右键主动卸力 */
  ease?: boolean;
  modifiers?: FishingModifiers;
};

/**
 * 统一抛竿距离曲线：
 * - 轻点秒松（charge ≈ 0）落在近水 minD（默认 6 m），不强加远投竿保底偏移，确保想抛近就抛近；
 * - 随蓄力平滑增长（γ = 1.15），满蓄达 maxD + castBonusM，实现「轻点近抛、蓄力远投」的真实控距手感。
 */
export function computeCastDistance(charge: number, castBonusM = 0): number {
  const c = Math.max(0, Math.min(1, charge));
  const minD = rig.cast_distance_m[0]!;
  const maxD = rig.cast_distance_m[1]! + Math.max(0, castBonusM);
  return minD + (maxD - minD) * Math.pow(c, 1.15);
}

export class FishingState {
  phase: FishingPhase = 'idle';
  elapsed = 0;
  clock = 0;
  charge = 0;
  /** 蓄力期间实时预报的松手落点距离（米） */
  previewCastDistanceM = 0;
  tension = 0;
  distance = 0;
  castDistance = 0;
  crank = 0;
  blocked = false;
  steer = 0;
  support = 0;
  fishBehavior: FishBehavior = 'cruise';
  redZone = false;
  snapped = false;
  /** 当前鱼线承受的实时拉力（kgf） */
  currentForceKgf = 0;
  /** 本次遛鱼记录到的峰值拉力（kgf） */
  peakForceKgf = 0;
  /** 当前鱼线有效承重上限 S_eff（kgf） */
  lineCapacityKgf = 0;
  /** 鱼爆发力是否超过当前鱼线承重上限 */
  overloadWarning = false;
  rhythmCursor = 0;
  rhythmHits = 0;
  rhythmCombo = 0;
  rhythmTotal = 0;
  rhythmJudgement: { id: number; grade: RhythmJudgement; seconds: number; target: number } | undefined;
  private judgementId = 0;
  rhythmTarget = 0;
  rhythmRemaining = 0;
  private rhythmReady = false;
  rhythmKey: 'Q' | 'E' = 'Q';
  private steerPulseLeft = 0;
  private steerPulseSide = 0;
  private overTensionSeconds = 0;
  private posePitch = 0;
  private poseLoad = 0;
  private automaticRetrieve = false;
  private winding = false;
  private castHeld = false;
  private suppressed = true;

  transition(phase: FishingPhase) {
    this.phase = phase;
    this.elapsed = 0;
    if (phase === 'reeling') {
      this.rhythmCursor = 0;
      this.rhythmHits = 0;
      this.rhythmCombo = 0;
      this.rhythmTotal = 0;
      this.rhythmReady = false;
      this.rhythmKey = 'Q';
      this.rhythmJudgement = undefined;
      this.steerPulseLeft = 0;
    }
    if (phase !== 'reeling') {
      this.steerPulseLeft = 0;
      this.overTensionSeconds = 0;
      this.redZone = false;
      this.fishBehavior = 'cruise';
      this.currentForceKgf = 0;
      this.overloadWarning = false;
    }
    if (phase === 'idle' || phase === 'charging' || phase === 'bite') {
      this.snapped = false;
      this.peakForceKgf = 0;
    }
    if (phase === 'idle') {
      this.poseLoad = 0;
      this.steer = 0;
    }
  }

  update(delta: number, input: FishingInput) {
    if (!input.active) {
      // 界面占用期间按住的抛竿键，松手时不能变成一次新抛竿。
      this.castHeld = true;
      this.suppressed = true;
      return;
    }
    if (this.suppressed) {
      if (input.cast || input.reel) {
        this.castHeld = true;
        return;
      }
      this.castHeld = false;
      this.suppressed = false;
      return;
    }
    const dt = Math.max(0, Math.min(rig.max_delta_seconds, delta));
    this.elapsed += dt;
    this.clock += dt;
    const pressed = input.cast && !this.castHeld;
    const released = !input.cast && this.castHeld;
    this.castHeld = input.cast;
    this.blocked = false;
    this.winding = false;

    const mod = input.modifiers;
    const castBonusM = mod?.castBonusM ?? 0;
    const biteDelay = (mod?.biteDelaySeconds ?? rig.bite_delay_seconds) * (mod?.biteDelayScale ?? 1);
    const pullScale = mod?.fishPullScale ?? 1;
    const dragAssist = mod?.dragAssist ?? 0;

    if (input.cancel && this.phase !== 'idle') {
      this.automaticRetrieve = true;
      if (this.phase !== 'retrieving') {
        this.transition(this.lineVisible && this.phase !== 'casting' ? 'retrieving' : 'recovering');
      }
      this.tension = 0;
    }

    if (this.phase === 'reeling' && input.rhythmPressed) {
      this.steerPulseSide = input.rhythmPressed === 'Q' ? -1 : 1;
      this.steerPulseLeft = rig.detail.fightSteerTapSeconds;
    }
    const heldSteer = Math.max(-1, Math.min(1, input.steer ?? 0));
    const steerTarget = this.phase === 'reeling'
      ? (heldSteer || (this.steerPulseLeft > 0 ? this.steerPulseSide : 0)) : 0;
    const steerRate = steerTarget === 0 ? rig.detail.steerReleaseRate : rig.detail.steerRate;
    this.steer += (steerTarget - this.steer) * (1 - Math.exp(-steerRate * dt));

    switch (this.phase) {
      case 'idle':
        this.tension = 0;
        this.distance = 0;
        this.charge = 0;
        this.previewCastDistanceM = 0;
        if (pressed) {
          if (input.canCast) {
            this.previewCastDistanceM = computeCastDistance(0, castBonusM);
            this.transition('charging');
          } else {
            this.blocked = true;
          }
        }
        break;
      case 'charging':
        this.charge = Math.min(1, this.elapsed / rig.charge_seconds);
        this.previewCastDistanceM = computeCastDistance(this.charge, castBonusM);
        if (released) {
          if (!input.canCast) {
            this.blocked = true;
            this.transition('idle');
            break;
          }
          this.castDistance = this.previewCastDistanceM;
          this.distance = this.castDistance;
          this.transition('casting');
        }
        break;
      case 'casting':
        if (this.elapsed >= rig.cast_seconds) this.transition('waiting');
        break;
      case 'waiting':
        if (input.reel) {
          this.automaticRetrieve = false;
          this.transition('retrieving');
        } else if (this.elapsed >= biteDelay) {
          this.transition('bite');
        }
        break;
      case 'retrieving':
        this.tension = 0;
        if (input.reel || this.automaticRetrieve) {
          this.winding = true;
          this.crank += dt * rig.reel_rps * Math.PI * 2;
          this.distance = Math.max(0, this.distance - rig.retrieve_mps * dt);
        }
        if (this.distance === 0) this.transition('recovering');
        break;
      case 'bite':
        if (pressed) {
          this.tension = rig.initial_tension;
          this.snapped = false;
          this.transition('hooking');
        } else if (this.elapsed >= rig.bite_window_seconds) {
          this.snapped = false;
          this.transition('escaped');
        }
        break;
      case 'hooking':
        if (this.elapsed >= rig.hook_seconds) this.transition('reeling');
        break;
      case 'reeling': {
        // 多段遛鱼 AI 节奏：巡游（sustain）→ 冲刺爆发（burst）→ 喘息窗口（tired）
        const cycleDur = mod?.isLargeFish ? 8.2 : 7.4;
        const cyclePos = this.elapsed % cycleDur;
        let behaviorMul = 1.0;
        if (mod) {
          if (cyclePos < 2.2) {
            this.fishBehavior = 'cruise';
            behaviorMul = 0.92;
          } else if (cyclePos < (mod.isLargeFish ? 4.8 : 4.2)) {
            this.fishBehavior = 'sprint';
            behaviorMul = mod.isLargeFish ? 1.48 : 1.32;
          } else if (cyclePos < (mod.isLargeFish ? 6.4 : 5.8)) {
            this.fishBehavior = 'tired';
            behaviorMul = 0.42;
          } else {
            this.fishBehavior = 'cruise';
            behaviorMul = 0.95;
          }
        } else {
          this.fishBehavior = 'cruise';
        }

        const rhythm = mod?.rhythm;
        let rhythmHit = false;
        if (rhythm) {
          const nextTarget = () => {
            const [min, max] = rhythm.targetRange;
            this.rhythmTarget = min + Math.random() * (max - min);
            this.rhythmKey = this.rhythmTarget < 0.5 ? 'Q' : 'E';
            this.rhythmRemaining = rhythm.roundSeconds;
          };
          this.rhythmTotal = Math.max(1, rhythm.hits);
          if (!this.rhythmReady) {
            nextTarget();
            this.rhythmReady = true;
          }
          this.rhythmCursor = (1 - Math.cos(this.elapsed * rhythm.cyclesPerSecond * Math.PI * 2)) / 2;
          this.rhythmRemaining = Math.max(0, this.rhythmRemaining - dt);
          const error = Math.abs(this.rhythmCursor - this.rhythmTarget);
          const judge = (grade: RhythmJudgement) => {
            if (grade === 'perfect' || grade === 'great' || grade === 'cool') this.rhythmCombo++;
            else if (grade === 'miss') this.rhythmCombo = 0;
            this.rhythmJudgement = { id: ++this.judgementId, grade, seconds: rhythm.feedbackSeconds, target: this.rhythmTarget };
          };
          if (input.rhythmPressed) {
            let grade: RhythmJudgement = 'miss';
            if (this.rhythmRemaining > 0 && input.rhythmPressed === this.rhythmKey && !input.ease) {
              const [perfect, great, cool, bad] = rhythm.judgementWindowRatios;
              const ratio = error / rhythm.hitWindow;
              grade = ratio <= perfect ? 'perfect' : ratio <= great ? 'great' : ratio <= cool ? 'cool' : ratio <= bad ? 'bad' : 'miss';
            }
            rhythmHit = grade === 'perfect' || grade === 'great' || grade === 'cool';
            judge(grade);
          } else if (this.rhythmRemaining <= 0) {
            judge('miss');
          }
          if (rhythmHit) {
            this.rhythmHits++;
            // Keep the successful directional pull visible after the key is released.
            this.steerPulseSide = input.rhythmPressed === 'Q' ? -1 : 1;
            this.steerPulseLeft = rig.detail.fightSteerSuccessSeconds;
            nextTarget();
          } else if (this.rhythmRemaining <= 0) {
            nextTarget();
          }
        }

        const pull = (Math.sin(this.clock * rig.pull_hz * Math.PI * 2) + 1) / 2;
        const alignment = this.steer * this.fishSide;
        const steering = Math.max(0, alignment) * rig.detail.steerPenalty + Math.min(0, alignment) * rig.detail.steerRelief;
        const reeling = rhythm ? rhythmHit : input.reel && !input.ease;
        const reliefRate = rig.release_per_second * (1 + dragAssist * 0.65) * (input.ease ? 1.55 : 1);
        const reelTensionRate = rig.reel_tension_per_second * Math.max(0.55, 1 - dragAssist * 0.35) * (this.fishBehavior === 'sprint' ? 1.25 : this.fishBehavior === 'tired' ? 0.65 : 1);

        let overloadRatio = 0;
        if (mod && mod.lineCapacityKgf !== undefined && mod.sustainKgf !== undefined && mod.burstKgf !== undefined) {
          // 精确双轨物理模型：巡游用 sustain_kgf、冲刺用 burst_kgf，直接与鱼线承重 S_eff 结算
          const lineCap = Math.max(2, mod.lineCapacityKgf);
          const underPenalty = mod.underClassPenalty ?? 1.0;
          const dragMitigation = Math.max(0.68, 1 - dragAssist * 0.24);
          const rawFishKgf =
            this.fishBehavior === 'sprint'
              ? mod.burstKgf * (0.86 + 0.28 * pull)
              : this.fishBehavior === 'tired'
                ? mod.sustainKgf * (0.30 + 0.14 * pull)
                : mod.sustainKgf * (0.80 + 0.36 * pull);
          const effectiveFishKgf = rawFishKgf * underPenalty * dragMitigation;
          const loadRatio = effectiveFishKgf / lineCap;
          overloadRatio = Math.max(0, loadRatio - 1.0);
          this.lineCapacityKgf = lineCap;
          this.overloadWarning = (mod.burstKgf * underPenalty * dragMitigation) > lineCap;

          // 鱼施加的真实张力变化率：超载（loadRatio > 1）时产生极强爆断拉升，即便松线也难以抵消远超线强的巨物冲击
          const baseFishRate = loadRatio * rig.pull_per_second * 1.15;
          const overloadSurge = overloadRatio > 0 ? Math.pow(overloadRatio, 0.85) * (input.ease ? 1.45 : 2.65) : 0;
          const easeDamp = input.ease && overloadRatio <= 0 ? 0.62 : 1.0;
          const deltaTension =
            baseFishRate * easeDamp +
            overloadSurge +
            steering +
            (reeling ? reelTensionRate : -reliefRate);

          this.tension = Math.max(0, this.tension + dt * deltaTension);
          this.currentForceKgf = Math.max(
            0,
            Math.round(Math.max(this.tension * lineCap, effectiveFishKgf * (reeling ? 1.08 : input.ease ? 0.82 : 0.94)) * 10) / 10,
          );
          this.peakForceKgf = Math.max(this.peakForceKgf, this.currentForceKgf);
        } else {
          // 向后兼容无物理参数调用（经典单测路径）
          const fishPullRate = pull * rig.pull_per_second * pullScale * behaviorMul;
          this.tension = Math.max(
            0,
            this.tension + dt * (fishPullRate + steering + (reeling ? reelTensionRate : -reliefRate)),
          );
          this.lineCapacityKgf = mod?.lineCapacityKgf ?? 0;
          this.currentForceKgf = this.lineCapacityKgf > 0 ? Math.round(this.tension * this.lineCapacityKgf * 10) / 10 : 0;
          this.peakForceKgf = Math.max(this.peakForceKgf, this.currentForceKgf);
          this.overloadWarning = false;
        }
        this.redZone = this.tension > 0.88;

        if (rhythm) {
          this.distance = this.rhythmHits >= this.rhythmTotal
            ? rig.landing_distance_m
            : this.castDistance - (this.castDistance - rig.landing_distance_m) * (this.rhythmHits / this.rhythmTotal);
        }
        if (reeling) {
          this.winding = true;
          this.crank += dt * rig.reel_rps * Math.PI * 2;
          const speedMul = this.fishBehavior === 'tired' ? 1.38 : this.fishBehavior === 'sprint' ? 0.45 : 1.0;
          if (!rhythm) this.distance = Math.max(rig.landing_distance_m, this.distance - rig.retrieve_mps * speedMul * dt);
        } else if (!rhythm && mod && this.fishBehavior === 'sprint') {
          // 冲刺且松线时，大鱼会往外拽线（超线巨物拽线更快）
          const runOut = (mod.isLargeFish ? 2.1 : 1.1) * (1 + overloadRatio * 0.65) * dt;
          this.distance = Math.min(this.castDistance + 18, this.distance + runOut);
        }

        // 《鱼种数据手册 §1.2》：超 S_eff（张力 ≥ 1.0）持续 ≥ 120ms 断线；严重超载时缓冲缩短至最低 55ms
        const snapGrace = overloadRatio > 0.35 ? Math.max(0.055, 0.12 - overloadRatio * 0.06) : 0.12;
        if (this.tension >= 1) {
          this.overTensionSeconds += dt;
          if (!mod || this.overTensionSeconds >= snapGrace) {
            this.snapped = true;
            this.transition('escaped');
          }
        } else {
          this.overTensionSeconds = Math.max(0, this.overTensionSeconds - dt * 2);
          if (this.distance <= rig.landing_distance_m) {
            this.transition('landing');
          }
        }
        break;
      }
      case 'landing':
        if (this.elapsed >= rig.land_seconds) this.transition('recovering');
        break;
      case 'recovering':
      case 'escaped':
        if (this.elapsed >= rig.recover_seconds) this.transition('idle');
        break;
    }

    const supportTarget = this.phase === 'charging' || this.phase === 'casting' ? 1 : 0;
    this.support += (supportTarget - this.support) * (1 - Math.exp(-rig.detail.handBlendRate * dt));
    this.steerPulseLeft = Math.max(0, this.steerPulseLeft - dt);
    // The rod reacts to actual load, including the fish's sustained pull when the
    // player eases off the reel. Relax the blank continuously after a burst or snap.
    const fighting = this.phase === 'hooking' || this.phase === 'reeling' || this.phase === 'landing';
    const capacity = mod?.lineCapacityKgf ?? this.lineCapacityKgf;
    const forceRatio = capacity > 0 ? this.currentForceKgf / capacity : 0;
    const initialPullRatio = this.phase === 'hooking' && capacity > 0 ? (mod?.sustainKgf ?? 0) / capacity : 0;
    const targetLoad = fighting ? Math.min(1, Math.max(0, this.tension, forceRatio, initialPullRatio)) : 0;
    const loadRate = targetLoad > this.poseLoad ? rig.detail.fightBendRate : rig.detail.fightBendReleaseRate;
    this.poseLoad += (targetLoad - this.poseLoad) * (1 - Math.exp(-loadRate * dt));
    this.posePitch += (this.targetPitch - this.posePitch) * (1 - Math.exp(-rig.detail.poseRate * dt));
  }

  get pitch() {
    return this.posePitch;
  }

  get fishSide() {
    return Math.sin(this.clock * rig.detail.fishLateralHz * Math.PI * 2);
  }

  private get targetPitch() {
    switch (this.phase) {
      case 'charging':
        return this.charge * rig.detail.castBackSwing;
      case 'casting': {
        const t = Math.min(1, this.elapsed / rig.cast_seconds);
        const s = t * t * (3 - 2 * t);
        return rig.detail.castBackSwing * this.charge * (1 - s)
          + rig.detail.castFollowThrough * s + rig.cast_pitch_rad * Math.sin(t * Math.PI);
      }
      case 'hooking':
        return Math.sin(Math.min(1, this.elapsed / rig.hook_seconds) * Math.PI) * rig.hook_pitch_rad + rig.detail.fightPitch * this.poseLoad;
      case 'landing':
        return Math.sin((this.elapsed / rig.land_seconds) * Math.PI) * rig.land_pitch_rad;
      case 'reeling':
        return rig.detail.fightPitch * this.poseLoad + (this.winding ? Math.sin(this.crank) * rig.detail.reelPullPitch * this.poseLoad : 0);
      case 'retrieving':
        return rig.detail.retrievePitch + (this.winding ? Math.sin(this.crank) * rig.detail.reelBob : 0);
      default:
        return 0;
    }
  }

  get lineVisible() {
    return ['casting', 'waiting', 'bite', 'hooking', 'reeling', 'retrieving', 'landing'].includes(this.phase);
  }

  get bend() {
    return rig.idle_bend_m + rig.fight_bend_m * Math.pow(this.poseLoad, rig.detail.fightBendPower);
  }

  get lateralBend() {
    return this.steer * rig.detail.steerBend + this.fishSide * rig.detail.fishPullSideBendM * this.poseLoad;
  }
}
