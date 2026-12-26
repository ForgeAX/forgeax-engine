import { GameConfig, tutorialStepRows, type TutorialStepRow } from './game-config.ts';
import type { GuideStatus, GuideSync } from './fishing-channel.ts';
import { playerProfile } from './player-profile.ts';
import { dockedBoatBoarding } from './harbor-boarding.ts';
import { tackleDoorSpec } from './tackle-door.ts';
import { gameSaveKey } from './save-storage.ts';

export type TutorialEvent = 'arrived' | 'caught_fish' | 'harbor_action' | 'equipment_upgraded' | 'sailed_offshore' | 'contract_delivered' | 'boat_upgraded';

export type TutorialStateData = {
  stepIndex: number;
  finished: boolean;
  skipped: boolean;
  celebrating: boolean;
  openingSeen: boolean;
};

const STORAGE_KEY = 'sea_finishing_tutorial_v1';

export class TutorialStore {
  private readonly storageKey = gameSaveKey(STORAGE_KEY);
  private data: TutorialStateData;
  private listeners = new Set<() => void>();
  private lastStatus: GuideStatus = {
    stepId: null,
    distanceM: 0,
    relAngleDeg: 0,
    aligned: false,
    arrived: false,
  };

  constructor(initial?: Partial<TutorialStateData>, private readonly persist = true) {
    this.data = initial
      ? {
          stepIndex: initial.stepIndex ?? 0,
          finished: initial.finished ?? false,
          skipped: initial.skipped ?? false,
          celebrating: initial.celebrating ?? false,
          openingSeen: initial.openingSeen ?? (initial.stepIndex ?? 0) > 0,
        }
      : this.load();
    if (this.persist) this.reconcileVoyageSteps();
  }

  private load(): TutorialStateData {
    if (!this.persist) return { stepIndex: 0, finished: false, skipped: false, celebrating: false, openingSeen: false };
    try {
      if (typeof globalThis.localStorage === 'undefined') {
        return { stepIndex: 0, finished: false, skipped: false, celebrating: false, openingSeen: false };
      }
      const raw = globalThis.localStorage.getItem(this.storageKey);
      if (!raw) return { stepIndex: 0, finished: false, skipped: false, celebrating: false, openingSeen: false };
      const parsed = JSON.parse(raw) as Partial<TutorialStateData>;
      let stepIndex = Math.max(0, Math.min(tutorialStepRows.length, parsed.stepIndex ?? 0));
      // Resume the pier approach before an unfinished casting lesson in older saves.
      if (!parsed.finished && !parsed.skipped && tutorialStepRows[stepIndex]?.guide_mode === 'cast'
        && tutorialStepRows[stepIndex - 1]?.kind === 'reach_point') stepIndex -= 1;
      // Old completed guides ended before the first boat-upgrade lesson. Resume it for players still on the starter boat.
      const addedStep = tutorialStepRows[stepIndex];
      const target = addedStep?.target_spot_id ? GameConfig.fishingSpots[addedStep.target_spot_id] : undefined;
      const resumeVoyage = parsed.finished && !parsed.skipped && addedStep?.kind === 'upgrade_boat'
        && target && playerProfile.snapshot.boatTier < target.min_boat_tier;
      return {
        stepIndex,
        finished: Boolean(parsed.finished && !resumeVoyage),
        skipped: Boolean(parsed.skipped),
        celebrating: false,
        openingSeen: Boolean(parsed.openingSeen) || stepIndex > 0,
      };
    } catch {
      return { stepIndex: 0, finished: false, skipped: false, celebrating: false, openingSeen: false };
    }
  }

  private save() {
    if (this.persist) {
      try {
        if (typeof globalThis.localStorage !== 'undefined') {
          globalThis.localStorage.setItem(
            this.storageKey,
            JSON.stringify({
              stepIndex: this.data.stepIndex,
              finished: this.data.finished,
              skipped: this.data.skipped,
              openingSeen: this.data.openingSeen,
            }),
          );
        }
      } catch {
        // 忽略无痕模式写入异常
      }
    }
    for (const fn of this.listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get currentStep(): TutorialStepRow | null {
    if (this.data.finished || this.data.skipped) return null;
    return tutorialStepRows[this.data.stepIndex] ?? null;
  }

  get isActive(): boolean {
    return this.currentStep !== null;
  }

  get needsOpening(): boolean {
    return !this.data.finished && !this.data.skipped && this.data.stepIndex === 0 && !this.data.openingSeen;
  }

  completeOpening(): void {
    if (!this.needsOpening) return;
    this.data.openingSeen = true;
    this.save();
  }

  get isCelebrating(): boolean {
    return this.data.celebrating;
  }

  get showVoyageGoals(): boolean {
    return this.data.finished && !this.data.skipped && !this.data.celebrating;
  }

  get storyProgress(): { index: number; total: number } {
    const stories = tutorialStepRows.filter((s) => s.kind === 'story');
    const step = this.currentStep;
    const idx = step ? stories.findIndex((s) => s.id === step.id) : -1;
    return { index: Math.max(0, idx) + 1, total: stories.length };
  }

  get taskProgress(): { index: number; total: number } {
    const tasks = tutorialStepRows.filter((s) => s.kind !== 'story');
    const step = this.currentStep;
    const idx = step ? tasks.findIndex((s) => s.id === step.id) : -1;
    return { index: Math.max(0, idx) + 1, total: tasks.length };
  }

  get guideStatus(): GuideStatus {
    return this.lastStatus;
  }

  getGuideSync(): GuideSync {
    const step = this.currentStep;
    if (!step || step.guide_mode === 'none') {
      return {
        active: false,
        stepId: null,
        guideMode: 'none',
        targetPos: [0, -100, 0],
        arriveRadiusM: 0,
        showGroundBeacon: false,
        showCompassArrow: false,
      };
    }
    const storyNpc = step.dialogue_npc_id
      ? GameConfig.workers.find(worker => worker.id === step.dialogue_npc_id)
      : undefined;
    if (storyNpc?.talk_radius_m && storyNpc.talk_prompt_key) {
      const [x, y, z] = storyNpc.position;
      return {
        active: true,
        stepId: step.id,
        guideMode: 'interact',
        targetPos: [x!, y!, z!],
        arriveRadiusM: storyNpc.talk_radius_m,
        showGroundBeacon: step.show_ground_beacon,
        showCompassArrow: step.show_compass_arrow,
        storyNpc: { id: storyNpc.id, promptKey: storyNpc.talk_prompt_key, lookPitchDeg: storyNpc.talk_pitch_deg ?? 0 },
      };
    }
    const approach = step.approach_pos;
    const hasApproach = approach?.length === 3 && (step.approach_radius_m ?? 0) > 0;
    const boarding = step.target_ref === 'boat_boarding' ? dockedBoatBoarding() : undefined;
    const targetPos = boarding?.position ?? step.target_pos;
    if (targetPos.length !== 3) throw new Error(`Missing navigation target for ${step.id}`);
    return {
      active: true,
      stepId: step.id,
      guideMode: step.guide_mode,
      targetPos,
      arriveRadiusM: boarding?.radiusM ?? step.arrive_radius_m,
      ...(boarding ? { boardingArea: boarding.area } : {}),
      ...(hasApproach ? {
        approachPos: [approach[0]!, approach[1]!, approach[2]!] as const,
        approachRadiusM: step.approach_radius_m!,
        ...(step.kind === 'equip_gear' ? { targetArea: tackleDoorSpec().interior } : {}),
      } : {}),
      showGroundBeacon: step.show_ground_beacon,
      showCompassArrow: step.show_compass_arrow,
    };
  }

  private pendingComplete: TutorialStepRow | null = null;

  /** A boat bought or a ground reached before this lesson must not block the guide. */
  private reconcileVoyageSteps() {
    while (this.currentStep?.target_spot_id) {
      const step = this.currentStep;
      const spot = GameConfig.fishingSpots[step.target_spot_id!];
      if (!spot) break;
      const alreadyDone = step.kind === 'upgrade_boat' && playerProfile.snapshot.boatTier >= spot.min_boat_tier
        || step.kind === 'sail_offshore' && playerProfile.currentSpot.id === spot.id;
      if (!alreadyDone) break;
      this.data.stepIndex += 1;
    }
  }

  /** 推进当前步骤（剧情点击继续，或任务完成自动推进） */
  advance(grantReward = true): TutorialStepRow | null {
    const prev = this.currentStep;
    if (!prev) return null;
    if (grantReward && prev.reward_coins > 0 && this.persist) {
      playerProfile.grantCoins(prev.reward_coins);
    }
    this.data.stepIndex += 1;
    if (this.persist) this.reconcileVoyageSteps();
    this.lastStatus = { stepId: null, distanceM: 0, relAngleDeg: 0, aligned: false, arrived: false };
    if (this.data.stepIndex >= tutorialStepRows.length) {
      this.data.finished = true;
      this.data.celebrating = true;
    }
    if (prev.kind !== 'story') this.pendingComplete = prev;
    this.save();
    return this.currentStep;
  }

  consumeCompleted(): TutorialStepRow | null {
    const step = this.pendingComplete;
    this.pendingComplete = null;
    return step;
  }

  dismissCelebration() {
    if (!this.data.celebrating) return;
    this.data.celebrating = false;
    this.save();
  }

  skip() {
    this.data.skipped = true;
    this.data.finished = true;
    this.data.celebrating = false;
    this.save();
  }

  restart() {
    this.data = { stepIndex: 0, finished: false, skipped: false, celebrating: false, openingSeen: false };
    this.lastStatus = { stepId: null, distanceM: 0, relAngleDeg: 0, aligned: false, arrived: false };
    this.save();
  }

  /** 接收 3D 世界发回的距离与朝向状态，并在 reach_point 步骤到达目标后自动推进 */
  updateStatus(status: GuideStatus) {
    const step = this.currentStep;
    if (!step || status.stepId !== step.id) return;
    this.lastStatus = status;
    if (step && status.stepId === step.id && status.arrived) {
      if (step.kind === 'reach_point') {
        this.advance(true);
        return;
      }
    }
    for (const fn of this.listeners) fn();
  }

  /** 业务事件触发自动推进 */
  onEvent(event: TutorialEvent, context: { spotId?: string; boatTier?: number } = {}) {
    const step = this.currentStep;
    if (!step) return;
    if (step.target_spot_id && (event === 'caught_fish' || event === 'sailed_offshore') && context.spotId !== step.target_spot_id) return;
    if (event === 'arrived' && step.kind === 'reach_point') {
      this.advance(true);
    } else if (event === 'caught_fish' && step.kind === 'catch_fish') {
      this.advance(true);
    } else if (event === 'harbor_action' && step.kind === 'harbor_action') {
      this.advance(true);
    } else if (event === 'equipment_upgraded' && step.kind === 'equip_gear') {
      this.advance(true);
    } else if (event === 'sailed_offshore' && step.kind === 'sail_offshore') {
      this.advance(true);
    } else if (event === 'contract_delivered' && step.kind === 'deliver_contract') {
      this.advance(true);
    } else if (event === 'boat_upgraded' && step.kind === 'upgrade_boat' && step.target_spot_id
      && (context.boatTier ?? 0) >= GameConfig.fishingSpots[step.target_spot_id]!.min_boat_tier) {
      this.advance(true);
    }
  }
}

export const tutorialStore = new TutorialStore();
