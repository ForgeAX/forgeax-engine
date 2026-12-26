import type { FishingPhase, FishBehavior } from '../fp/fishing-state.ts';
import type { EnvironmentDebugParameter, FishGrade, FishMeshFamily, TutorialGuideMode } from './game-config.ts';
import type { MovementFrame } from './movement-input.ts';
import type { EnvironmentSnapshot } from './environment-cycle.ts';

export type FishingSnapshot = {
  phase: FishingPhase;
  blocked: boolean;
  charge: number;
  /** 蓄力时实时预报的本次抛竿落点距离（米） */
  previewCastDistanceM: number;
  tension: number;
  distance: number;
  lineVisible: boolean;
  spotId: string;
  fishId: string | null;
  fishBehavior: FishBehavior;
  redZone: boolean;
  snapped: boolean;
  /** 当前鱼线承受的实时拉力（kgf） */
  forceKgf: number;
  /** 当前鱼线有效承重上限 S_eff（kgf） */
  lineCapacityKgf: number;
  /** 当前装备鱼线 PE 号 */
  linePe: number;
  /** 当前中钩鱼实际重量（kg，未中鱼时为 0） */
  fishWeightKg: number;
  /** 当前中钩鱼尺寸档 */
  fishGrade: FishGrade | null;
  /** 鱼的爆发力是否超出当前鱼线承重上限 */
  overloadWarning: boolean;
  /** 遛鱼拉近进度 0..1，拉满才会起鱼。张力到 1 是断线，不是成功。 */
  landProgress: number;
  rhythmCombo?: number;
  judgement?: { id: number; grade: 'perfect' | 'great' | 'cool' | 'bad' | 'miss'; seconds: number; target: number };
  rhythm?: { cursor: number; key: 'Q' | 'E'; hits: number; total: number; window: number; target: number; remaining: number; duration: number };
};

export type CaughtFishEvent = {
  readonly fishId: string;
  readonly meshFamily: FishMeshFamily;
  readonly weightKg: number;
  readonly grade: FishGrade;
  readonly spotId: string;
  readonly weatherId: string;
  readonly skyPhaseId: string;
  readonly baitId: string | null;
  readonly castLandingXZ?: readonly [number, number];
};

/** 一次渔获在尺寸纪录里的名次。长度越长，名次越靠前。 */
export type CatchSizeStanding = {
  readonly lengthM: number;
  readonly valueCoins: number;
  readonly firstCatchBonus: number;
  readonly firstSpecies: boolean;
  readonly speciesBest: boolean;
  readonly overallBest: boolean;
  readonly allRank: number;
  readonly allCount: number;
  readonly speciesRank: number;
  readonly speciesCount: number;
};

export type TackleSync = {
  readonly rodId: string;
  readonly rodVisual: RodPreview;
  readonly rodClass: number;
  readonly castBonusM: number;
  readonly dragAssist: number;
  readonly lineId: string;
  readonly linePe: number;
  readonly lineStrengthKgf: number;
  readonly baitId: string | null;
  readonly baitCount: number;
  readonly boatTier: number;
  readonly boatSwayScale: number;
  readonly boatStabilityBonus: number;
};

export type RodPreview = 'classic' | 'carbon' | 'telescopic';
export type GearPreview = { rod: RodPreview };
export const ROD_PREVIEW_OPTIONS: readonly { value: RodPreview; labelKey: string }[] = [
  { value: 'classic', labelKey: 'shop.item.rod_lv0' },
  { value: 'carbon', labelKey: 'shop.item.rod_lv1' },
  { value: 'telescopic', labelKey: 'shop.item.rod_lv2' },
];
export const DEFAULT_GEAR_PREVIEW: GearPreview = { rod: 'classic' };
export const previewShowsClassicRod = (gear: GearPreview): boolean => gear.rod === 'classic';
export const isFirstPersonHandEntity = (key: string): boolean => /^fp_(?:left|right)_(?:arm|sleeve|cuff|upper_arm)$/.test(key);
export const previewShowsRodVariant = (gear: GearPreview, style: Exclude<RodPreview, 'classic'>): boolean => gear.rod === style;

export type GuideSync = {
  readonly active: boolean;
  readonly stepId: string | null;
  readonly guideMode: TutorialGuideMode;
  readonly targetPos: readonly [number, number, number];
  readonly arriveRadiusM: number;
  readonly boardingArea?: readonly [number, number, number, number];
  readonly approachPos?: readonly [number, number, number];
  readonly approachRadiusM?: number;
  readonly targetArea?: readonly [number, number, number, number];
  readonly showGroundBeacon: boolean;
  readonly showCompassArrow: boolean;
  readonly storyNpc?: { readonly id: string; readonly promptKey: string; readonly lookPitchDeg: number };
};

export type GuideStatus = {
  readonly stepId: string | null;
  readonly distanceM: number;
  /** 目标相对相机前向的水平夹角（度，负=左，正=右，[-180, 180]） */
  readonly relAngleDeg: number;
  /** 玩家当前视线是否已对准任务方向（±16°内） */
  readonly aligned: boolean;
  /** 是否已抵达目标点半径内 */
  readonly arrived: boolean;
  readonly playerXZ?: readonly [number, number];
  readonly targetPos?: readonly [number, number, number];
  readonly atApproach?: boolean;
  readonly navigationVisible?: boolean;
  readonly returnToHarbor?: boolean;
};

export type HarborPanelKind = 'sell_fish' | 'contract_manual' | 'shop_tackle' | 'boat_depart' | 'weather_radio';

export type SeaMessage =
  | { type: 'sea/movement'; source: 'browser'; frame: MovementFrame }
  | { type: 'sea/movement'; source: 'engine' }
  | { type: 'sea/fishing-state'; state: FishingSnapshot }
  | { type: 'sea/catch'; catch: CaughtFishEvent; token?: string }
  | { type: 'sea/reward-board'; token: string; standing: CatchSizeStanding }
  | { type: 'sea/reward-close' }
  | {
      type: 'sea/snap';
      fishId: string | null;
      requiredPe: number;
      currentPe: number;
      peakForceKgf: number;
      lineCapacityKgf: number;
    }
  | { type: 'sea/mode'; mode: 'fishing' | 'harbor' }
  | { type: 'sea/spot'; spotId: string }
  | { type: 'sea/tackle'; tackle: TackleSync }
  | { type: 'sea/sky'; id: string }
  | { type: 'sea/weather'; id: string }
  | { type: 'sea/environment'; state: EnvironmentSnapshot }
  | { type: 'sea/time'; minutes: number }
  | { type: 'sea/weather-auto'; enabled: boolean }
  | { type: 'sea/environment-debug-value'; id: EnvironmentDebugParameter; value: number | null }
  | { type: 'sea/environment-debug-clear' }
  | { type: 'sea/environment-debug-clock'; paused: boolean }
  | { type: 'sea/environment-debug-weather'; id: string }
  | { type: 'sea/gear-preview'; gear: GearPreview }
  | { type: 'sea/guide'; guide: GuideSync }
  | { type: 'sea/guide-status'; status: GuideStatus }
  | { type: 'sea/boat-near'; near: boolean }
  | { type: 'sea/boat-board' }
  | { type: 'sea/depart'; spotId: string }
  | { type: 'sea/voyage-frame'; spotId: string; fade: number; phase: string }
  | { type: 'sea/exhibit'; family: FishMeshFamily | null; size: number }
  | { type: 'sea/exhibit-rotate'; dyaw: number; dpitch: number; dzoom?: number }
  | { type: 'sea/exhibit-rotate'; dyaw: number; dpitch: number; dzoom?: number }
  | {
      type: 'sea/museum-slots';
      open?: boolean;
      aspect: number;
      slots: readonly { id: string; cx: number; cy: number; w: number; h: number }[];
    }
  | { type: 'sea/opening'; action: 'prepare' | 'start' | 'skip' }
  | { type: 'sea/opening-frame'; shotId: string; fade: number }
  | { type: 'sea/opening-ended' }
  | { type: 'sea/tutorial-talk'; stepId: string; npcId: string }
  | { type: 'sea/tutorial-talk-request'; stepId: string; npcId: string }
  | { type: 'sea/interact-prompt'; promptKey: string | null; anchor?: readonly [number, number] }
  | { type: 'sea/interact'; action: 'talk'; panelKind: HarborPanelKind; subTab?: string }
  | { type: 'sea/ready' };
