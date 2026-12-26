import { EA } from './ea-look.ts';
import { GameConfig, skyOfDayRows } from './game-config.ts';

/**
 * 天空时段。允许运行时覆盖 `GameConfig.session.default_sky_phase_id`
 * （调试面板 / 后续剧情时序），未覆盖时用配表默认值。
 */
let phaseOverride: string | null = null;
const skyListeners = new Set<(id: string) => void>();

/** 设置当前时段 ID（必须是 sky_time_of_day 表里的 id）。 */
export function setSkyPhase(id: string): boolean {
  if (!skyOfDayRows.some((row) => row.id === id)) return false;
  phaseOverride = id;
  for (const listener of skyListeners) listener(id);
  return true;
}

/** Engine clock replication, without sending a second manual time-change command. */
export function syncSkyPhase(id: string): void { phaseOverride = id; }

/** 订阅时段切换，返回解除订阅函数。 */
export function onSkyPhaseChange(listener: (id: string) => void): () => void {
  skyListeners.add(listener);
  return () => skyListeners.delete(listener);
}

/** 当前时段 ID。 */
export function currentSkyPhaseId(): string {
  return phaseOverride ?? (GameConfig.session.default_sky_phase_id as string);
}

/** 全部可选时段。 */
export function skyPhaseIds(): readonly string[] {
  return skyOfDayRows.map((row) => row.id);
}

export function skyPhase() {
  const id = currentSkyPhaseId();
  return skyOfDayRows.find((row) => row.id === id);
}

/** 指向太阳的单位向量（天空里太阳所在方向）。缺省值取 EA 正午 HDRI 实测太阳。 */
export function sunDirection(): readonly [number, number, number] {
  const phase = skyPhase();
  const sunEl = ((phase?.sun_elevation_deg ?? EA.sunElevationDeg) * Math.PI) / 180;
  const sunAz = ((phase?.sun_azimuth_deg ?? EA.sunAzimuthDeg) * Math.PI) / 180;
  const raw = [
    Math.cos(sunEl) * Math.sin(sunAz),
    Math.sin(sunEl),
    Math.cos(sunEl) * Math.cos(sunAz),
  ] as const;
  const len = Math.hypot(raw[0], raw[1], raw[2]) || 1;
  return [raw[0] / len, raw[1] / len, raw[2] / len];
}

/**
 * ForgeAX `DirectionalLight.direction` 是出射方向：从光源指向被照表面。
 * 正午应为负 Y，否则海面/码头全黑、大气当成太阳在地平线下。
 */
export function sunOutgoing(): readonly [number, number, number] {
  const toSun = sunDirection();
  return [-toSun[0], -toSun[1], -toSun[2]];
}
