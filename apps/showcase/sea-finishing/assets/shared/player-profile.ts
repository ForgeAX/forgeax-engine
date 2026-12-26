import {
  boatTierRows,
  fishSpeciesRows,
  fishingContractRows,
  fishingSpotRows,
  GameConfig,
  shopCatalogRows,
  type BoatTierRow,
  type FishGrade,
  type FishSpeciesRow,
  type FishingContractRow,
  type FishingSpotRow,
  type ShopItemRow,
} from './game-config.ts';
import type { CatchSizeStanding, CaughtFishEvent, RodPreview, TackleSync } from './fishing-channel.ts';
import { gameSaveKey } from './save-storage.ts';

export type CaughtFishRecord = {
  readonly uid: string;
  readonly fishId: string;
  readonly weightKg: number;
  readonly grade: FishGrade;
  readonly valueCoins: number;
  readonly premiumMultiplier: number;
  readonly spotId: string;
  readonly weatherId: string;
  readonly skyPhaseId: string;
};

export type AlbumEntry = {
  readonly caughtCount: number;
  readonly bestWeightKg: number;
  readonly bestGrade: FishGrade;
  readonly bestLengthM: number;
};

export type SizeLogEntry = {
  readonly fishId: string;
  readonly lengthM: number;
};

export type PlayerProfileData = {
  coins: number;
  ownedIds: string[];
  equippedRodId: string;
  equippedLineId: string;
  equippedBaitId: string | null;
  baitStock: Record<string, number>;
  boatTier: number;
  currentSpotId: string;
  discoveredSpots: string[];
  fishHold: CaughtFishRecord[];
  album: Record<string, AlbumEntry>;
  /** 卖鱼后仍保留，用来排体长。 */
  sizeLog: SizeLogEntry[];
  completedContracts: string[];
};

const STORAGE_KEY = 'sea_finishing_profile_v1';
const GRADE_ORDER: readonly FishGrade[] = ['S', 'M', 'L', 'XL'];

export function gradeRank(grade: FishGrade): number {
  return GRADE_ORDER.indexOf(grade);
}

/** 按体重与典型体重的比值判定尺寸档（S / M / L / XL）。 */
export function computeFishGrade(species: FishSpeciesRow, weightKg: number): FishGrade {
  const ratio = weightKg / Math.max(0.1, species.typical_weight_kg);
  if (species.is_legendary) {
    if (ratio >= 1.15) return 'XL';
    if (ratio >= 0.8) return 'L';
    return 'M';
  }
  if (species.typical_weight_kg >= 18) {
    if (ratio >= 1.25) return 'XL';
    if (ratio >= 0.85) return 'L';
    return 'M';
  }
  if (ratio >= 1.55) return 'XL';
  if (ratio >= 1.18) return 'L';
  if (ratio >= 0.72) return 'M';
  return 'S';
}

export function gradeValueMultiplier(grade: FishGrade): number {
  switch (grade) {
    case 'S': return 0.85;
    case 'M': return 1.0;
    case 'L': return 1.35;
    case 'XL': return 1.85;
  }
}

export type FishStrengthProfile = {
  /** 体型异速生长力气倍率：(weight / typical)^0.75 */
  readonly sizeMultiplier: number;
  /** 实际持续巡游拉力（kgf） */
  readonly sustainKgf: number;
  /** 实际冲刺爆发拉力（kgf） */
  readonly burstKgf: number;
};

/** 鱼线有效承受上限 S_eff = 标称破断强度 × 0.82（打结）× 0.95（磨损） */
export function computeLineEffectiveCapacityKgf(strengthKgf: number): number {
  return Math.max(2, Math.round(strengthKgf * 0.82 * 0.95 * 100) / 100);
}

/** 计算当前中钩个体鱼的真实力气（受体积异速生长、个体活力浮差与恶劣天气影响） */
export function computeFishStrength(
  species: FishSpeciesRow,
  weightKg: number,
  staminaFactor = 1.0,
  weatherId = 'Clear_Calm',
): FishStrengthProfile {
  const sizeMultiplier = Math.pow(Math.max(0.05, weightKg) / Math.max(0.1, species.typical_weight_kg), 0.75);
  const weatherMul = weatherId === 'Storm_Edge' || weatherId === 'Cloudy_Windy' ? 1.12 : 1.0;
  const factor = sizeMultiplier * Math.max(0.85, Math.min(1.15, staminaFactor)) * weatherMul;
  return {
    sizeMultiplier: Math.round(sizeMultiplier * 1000) / 1000,
    sustainKgf: Math.round(species.sustain_kgf * factor * 100) / 100,
    burstKgf: Math.round(species.burst_kgf * factor * 100) / 100,
  };
}

/** 根据当前钓点、天气、时段与鱼饵亲和权重，抽取目标鱼种、真实体重与个体活力系数。 */
export function rollCatch(params: {
  spotId: string;
  weatherId: string;
  skyPhaseId: string;
  baitId: string | null;
  rng?: () => number;
}): { species: FishSpeciesRow; weightKg: number; grade: FishGrade; scale: number; staminaFactor: number } {
  const rand = params.rng ?? Math.random;
  const spot = GameConfig.fishingSpots[params.spotId] ?? fishingSpotRows[0]!;
  const pool = spot.target_fish_ids
    .map(id => GameConfig.fishSpecies[id])
    .filter((item): item is FishSpeciesRow => Boolean(item));
  const candidates = pool.length > 0 ? pool : fishSpeciesRows;
  const weights = candidates.map(fish => {
    let w = fish.is_legendary ? 0.55 : 1.0;
    if (fish.preferred_weather.includes(params.weatherId)) w *= 1.65;
    if (fish.preferred_tod.includes(params.skyPhaseId)) w *= 1.6;
    if (params.baitId && fish.preferred_bait === params.baitId) w *= 2.1;
    return w;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  let pick = rand() * total;
  let chosen = candidates[candidates.length - 1]!;
  for (let i = 0; i < candidates.length; i++) {
    pick -= weights[i]!;
    if (pick <= 0) {
      chosen = candidates[i]!;
      break;
    }
  }
  const [minW, maxW] = chosen.weight_range_kg;
  // 偏向典型体重的自然分布（三角分布均值）
  const u = (rand() + rand()) * 0.5;
  const weightKg = Math.round((minW + (maxW - minW) * u) * 100) / 100;
  const grade = computeFishGrade(chosen, weightKg);
  const scale = Math.cbrt(weightKg / Math.max(0.1, chosen.typical_weight_kg));
  // 同体型个体活力微浮差（0.92 ~ 1.08）
  const staminaFactor = Math.round((0.92 + rand() * 0.16) * 1000) / 1000;
  return { species: chosen, weightKg, grade, scale, staminaFactor };
}

/** 体长按体重相对典型体重的立方根缩放，和鱼模缩放同一套比例。 */
export function fishLengthM(species: FishSpeciesRow, weightKg: number): number {
  const ratio = weightKg / Math.max(0.1, species.typical_weight_kg);
  return Math.round(species.base_length_m * Math.cbrt(Math.max(0.05, ratio)) * 100) / 100;
}

function readSizeLog(raw: unknown): SizeLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: SizeLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const fishId = (item as { fishId?: unknown }).fishId;
    const lengthM = (item as { lengthM?: unknown }).lengthM;
    if (typeof fishId === 'string' && typeof lengthM === 'number' && Number.isFinite(lengthM) && lengthM > 0) {
      entries.push({ fishId, lengthM });
    }
  }
  return entries;
}

/** 计算卖鱼估值与天气/时段溢价系数（策划案 §11.2）。 */
export function evaluateCatchPrice(
  species: FishSpeciesRow,
  grade: FishGrade,
  weatherId: string,
  skyPhaseId: string,
): { valueCoins: number; premiumMultiplier: number } {
  let premium = 1.0;
  if (species.preferred_weather.includes(weatherId)) premium += 0.25;
  if (species.preferred_tod.includes(skyPhaseId)) premium += 0.35;
  const valueCoins = Math.max(10, Math.round(species.base_price * gradeValueMultiplier(grade) * premium));
  return { valueCoins, premiumMultiplier: Math.round(premium * 100) / 100 };
}

function defaultProfile(): PlayerProfileData {
  return {
    coins: 90,
    ownedIds: ['R_L0', 'L_L0'],
    equippedRodId: 'R_L0',
    equippedLineId: 'L_L0',
    equippedBaitId: 'B01',
    baitStock: { B01: 8 },
    boatTier: 1,
    currentSpotId: 'spot_pier',
    discoveredSpots: ['spot_pier'],
    fishHold: [],
    album: {},
    sizeLog: [],
    completedContracts: [],
  };
}

export class PlayerProfileStore {
  private readonly storageKey = gameSaveKey(STORAGE_KEY);
  private data: PlayerProfileData;
  private listeners = new Set<() => void>();

  constructor(initial?: PlayerProfileData) {
    this.data = initial ? structuredClone(initial) : this.load();
  }

  private load(): PlayerProfileData {
    try {
      if (typeof globalThis.localStorage === 'undefined') return defaultProfile();
      const raw = globalThis.localStorage.getItem(this.storageKey);
      if (!raw) return defaultProfile();
      const parsed = JSON.parse(raw) as Partial<PlayerProfileData>;
      const base = defaultProfile();
      return {
        ...base,
        ...parsed,
        ownedIds: Array.isArray(parsed.ownedIds) ? Array.from(new Set([...base.ownedIds, ...parsed.ownedIds])) : base.ownedIds,
        discoveredSpots: Array.isArray(parsed.discoveredSpots) ? Array.from(new Set([...base.discoveredSpots, ...parsed.discoveredSpots])) : base.discoveredSpots,
        baitStock: { ...base.baitStock, ...(parsed.baitStock ?? {}) },
        fishHold: Array.isArray(parsed.fishHold) ? parsed.fishHold : [],
        album: parsed.album ?? {},
        sizeLog: readSizeLog(parsed.sizeLog),
        completedContracts: Array.isArray(parsed.completedContracts) ? parsed.completedContracts : [],
      };
    } catch {
      return defaultProfile();
    }
  }

  private save() {
    try {
      if (typeof globalThis.localStorage !== 'undefined') {
        globalThis.localStorage.setItem(this.storageKey, JSON.stringify(this.data));
      }
    } catch {
      // ignore storage quota errors
    }
    for (const fn of this.listeners) fn();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get snapshot(): Readonly<PlayerProfileData> {
    return this.data;
  }

  get currentSpot(): FishingSpotRow {
    return GameConfig.fishingSpots[this.data.currentSpotId] ?? fishingSpotRows[0]!;
  }

  get currentBoat(): BoatTierRow {
    return boatTierRows.find(b => b.tier === this.data.boatTier) ?? boatTierRows[0]!;
  }

  get albumSpeciesCount(): number {
    return Object.keys(this.data.album).length;
  }

  getTackleSync(): TackleSync {
    const rod = GameConfig.shop[this.data.equippedRodId] ?? GameConfig.shop['R_L0']!;
    const line = GameConfig.shop[this.data.equippedLineId] ?? GameConfig.shop['L_L0']!;
    const boat = this.currentBoat;
    const baitId = this.data.equippedBaitId && (this.data.baitStock[this.data.equippedBaitId] ?? 0) > 0
      ? this.data.equippedBaitId
      : null;
    const rodVisual = (['classic', 'carbon', 'telescopic'].includes(rod.rod_visual)
      ? rod.rod_visual
      : 'classic') as RodPreview;
    return {
      rodId: rod.id,
      rodVisual,
      rodClass: rod.rod_class || 1,
      castBonusM: rod.cast_bonus_m || 0,
      dragAssist: rod.drag_assist || 0.12,
      lineId: line.id,
      linePe: line.line_pe || 1.0,
      lineStrengthKgf: line.strength_kgf || 9.1,
      baitId,
      baitCount: baitId ? (this.data.baitStock[baitId] ?? 0) : 0,
      boatTier: boat.tier,
      boatSwayScale: boat.sway_scale,
      boatStabilityBonus: boat.stability_bonus,
    };
  }

  selectSpot(spotId: string): boolean {
    const spot = GameConfig.fishingSpots[spotId];
    if (!spot || spot.min_boat_tier > this.data.boatTier) return false;
    this.data.currentSpotId = spot.id;
    if (!this.data.discoveredSpots.includes(spot.id)) {
      this.data.discoveredSpots.push(spot.id);
    }
    this.save();
    return true;
  }

  selectBait(baitId: string | null): boolean {
    if (baitId !== null && (this.data.baitStock[baitId] ?? 0) <= 0) return false;
    this.data.equippedBaitId = baitId;
    this.save();
    return true;
  }

  recordCatch(event: CaughtFishEvent): { record: CaughtFishRecord; firstCatchBonus: number; standing: CatchSizeStanding } {
    const species = GameConfig.fishSpecies[event.fishId] ?? fishSpeciesRows[0]!;
    if (event.baitId && (this.data.baitStock[event.baitId] ?? 0) > 0) {
      this.data.baitStock[event.baitId] = Math.max(0, (this.data.baitStock[event.baitId] ?? 0) - 1);
      if (this.data.baitStock[event.baitId] === 0 && this.data.equippedBaitId === event.baitId) {
        const fallback = Object.entries(this.data.baitStock).find(([, n]) => n > 0)?.[0] ?? null;
        this.data.equippedBaitId = fallback;
      }
    }
    const { valueCoins, premiumMultiplier } = evaluateCatchPrice(species, event.grade, event.weatherId, event.skyPhaseId);
    const lengthM = fishLengthM(species, event.weightKg);
    if (!Array.isArray(this.data.sizeLog)) this.data.sizeLog = [];
    const record: CaughtFishRecord = {
      uid: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      fishId: species.id,
      weightKg: event.weightKg,
      grade: event.grade,
      valueCoins,
      premiumMultiplier,
      spotId: event.spotId,
      weatherId: event.weatherId,
      skyPhaseId: event.skyPhaseId,
    };
    this.data.fishHold.unshift(record);
    const prev = this.data.album[species.id];
    const firstSpecies = !prev;
    let firstCatchBonus = 0;
    if (!prev) {
      firstCatchBonus = Math.round(species.base_price * 0.6);
      this.data.coins += firstCatchBonus;
      this.data.album[species.id] = {
        caughtCount: 1,
        bestWeightKg: event.weightKg,
        bestGrade: event.grade,
        bestLengthM: lengthM,
      };
    } else {
      this.data.album[species.id] = {
        caughtCount: prev.caughtCount + 1,
        bestWeightKg: Math.max(prev.bestWeightKg, event.weightKg),
        bestGrade: gradeRank(event.grade) > gradeRank(prev.bestGrade) ? event.grade : prev.bestGrade,
        bestLengthM: Math.max(prev.bestLengthM ?? 0, lengthM),
      };
    }
    this.data.sizeLog.push({ fishId: species.id, lengthM });
    const allCount = this.data.sizeLog.length;
    const speciesEntries = this.data.sizeLog.filter(entry => entry.fishId === species.id);
    const standing: CatchSizeStanding = {
      lengthM,
      valueCoins,
      firstCatchBonus,
      firstSpecies,
      allRank: 1 + this.data.sizeLog.filter(entry => entry.lengthM > lengthM).length,
      allCount,
      speciesRank: 1 + speciesEntries.filter(entry => entry.lengthM > lengthM).length,
      speciesCount: speciesEntries.length,
      speciesBest: false,
      overallBest: false,
    };
    const ranked: CatchSizeStanding = {
      ...standing,
      speciesBest: standing.speciesRank === 1,
      overallBest: standing.allRank === 1,
    };
    this.save();
    return { record, firstCatchBonus, standing: ranked };
  }

  sellFish(uid: string): number {
    const idx = this.data.fishHold.findIndex(f => f.uid === uid);
    if (idx < 0) return 0;
    const [removed] = this.data.fishHold.splice(idx, 1);
    const earned = removed!.valueCoins;
    this.data.coins += earned;
    this.save();
    return earned;
  }

  sellAllFish(): number {
    const total = this.data.fishHold.reduce((sum, f) => sum + f.valueCoins, 0);
    if (total <= 0) return 0;
    this.data.fishHold = [];
    this.data.coins += total;
    this.save();
    return total;
  }

  sellSurplusForContract(contractId: string): number {
    const contract = GameConfig.contracts[contractId];
    if (!contract || this.data.completedContracts.includes(contractId)) return 0;
    const reserved = new Set(this.contractMatchingFish(contract).slice(0, contract.count).map(f => f.uid));
    const surplus = this.data.fishHold.filter(f => !reserved.has(f.uid));
    const total = surplus.reduce((sum, f) => sum + f.valueCoins, 0);
    if (total <= 0) return 0;
    this.data.fishHold = this.data.fishHold.filter(f => reserved.has(f.uid));
    this.data.coins += total;
    this.save();
    return total;
  }

  contractMatchingFish(contract: FishingContractRow): CaughtFishRecord[] {
    const minR = gradeRank(contract.min_grade);
    return this.data.fishHold.filter(f => f.fishId === contract.fish_id && gradeRank(f.grade) >= minR);
  }

  deliverContract(contractId: string): number {
    const contract = GameConfig.contracts[contractId];
    if (!contract || this.data.completedContracts.includes(contractId)) return 0;
    const matching = this.contractMatchingFish(contract);
    if (matching.length < contract.count) return 0;
    const toConsume = new Set(matching.slice(0, contract.count).map(f => f.uid));
    this.data.fishHold = this.data.fishHold.filter(f => !toConsume.has(f.uid));
    this.data.completedContracts.push(contractId);
    this.data.coins += contract.reward_coins;
    if (!this.data.discoveredSpots.includes(contract.spot_id)) {
      this.data.discoveredSpots.push(contract.spot_id);
    }
    this.save();
    return contract.reward_coins;
  }

  buyOrEquipShopItem(itemId: string): { ok: boolean; action: 'bought' | 'equipped' | 'failed' } {
    const item: ShopItemRow | undefined = GameConfig.shop[itemId] ?? shopCatalogRows.find(s => s.id === itemId);
    if (!item) return { ok: false, action: 'failed' };

    if (item.sub_tab === 'bait') {
      if (this.data.coins < item.coin_price) return { ok: false, action: 'failed' };
      this.data.coins -= item.coin_price;
      this.data.baitStock[item.id] = (this.data.baitStock[item.id] ?? 0) + Math.max(1, item.pack_count);
      this.data.equippedBaitId = item.id;
      this.save();
      return { ok: true, action: 'bought' };
    }

    if (item.sub_tab === 'bundle') {
      if (this.data.coins < item.coin_price) return { ok: false, action: 'failed' };
      this.data.coins -= item.coin_price;
      for (const childId of item.bundle_items) {
        const child = GameConfig.shop[childId];
        if (!child) continue;
        if (child.sub_tab === 'bait') {
          this.data.baitStock[child.id] = (this.data.baitStock[child.id] ?? 0) + Math.max(1, child.pack_count);
          this.data.equippedBaitId = child.id;
        } else {
          if (!this.data.ownedIds.includes(child.id)) this.data.ownedIds.push(child.id);
          if (child.sub_tab === 'rod') this.data.equippedRodId = child.id;
          if (child.sub_tab === 'line') this.data.equippedLineId = child.id;
        }
      }
      this.save();
      return { ok: true, action: 'bought' };
    }

    const owned = this.data.ownedIds.includes(item.id);
    if (!owned) {
      if (this.data.coins < item.coin_price) return { ok: false, action: 'failed' };
      this.data.coins -= item.coin_price;
      this.data.ownedIds.push(item.id);
    }
    if (item.sub_tab === 'rod') this.data.equippedRodId = item.id;
    if (item.sub_tab === 'line') this.data.equippedLineId = item.id;
    this.save();
    return { ok: true, action: owned ? 'equipped' : 'bought' };
  }

  grantCoins(amount: number): number {
    if (amount <= 0) return 0;
    this.data.coins += Math.round(amount);
    this.save();
    return Math.round(amount);
  }

  upgradeBoat(targetTier: number): boolean {
    const boat = boatTierRows.find(b => b.tier === targetTier);
    if (!boat || targetTier !== this.data.boatTier + 1) return false;
    if (this.data.coins < boat.coin_price) return false;
    if (this.albumSpeciesCount < boat.min_encyclopedia) return false;
    this.data.coins -= boat.coin_price;
    this.data.boatTier = boat.tier;
    this.save();
    return true;
  }
}

export const playerProfile = new PlayerProfileStore();
export { fishingContractRows, fishingSpotRows, boatTierRows, fishSpeciesRows };
