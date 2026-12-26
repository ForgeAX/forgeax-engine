import { GameConfig, weatherSeaRows, type WeatherSeaRow } from './game-config.ts';

/**
 * 海况 / 天气。运行时覆盖 `default_weather_id`，供调试面板与剧情切换。
 * 水面（波浪振幅、泡沫、消光色）在 cook 时读取，切换后需要重新 cook 才生效，
 * 因此这里同时广播一个「待重载」信号，由调用方决定何时重建。
 */
let weatherOverride: string | null = null;
let waveScaleOverride: number | null = null;
const listeners = new Set<(id: string) => void>();

export type WeatherRow = WeatherSeaRow;

export function weatherIds(): readonly string[] {
  return weatherSeaRows.map((row) => row.id);
}

export function currentWeatherId(): string {
  return weatherOverride ?? (GameConfig.session.default_weather_id as string);
}

export function currentWeather(): WeatherRow | undefined {
  const id = currentWeatherId();
  return weatherSeaRows.find((row) => row.id === id);
}

/** 切换海况。返回 false 表示配表里没有这个 id。 */
export function setWeather(id: string): boolean {
  if (!weatherSeaRows.some((row) => row.id === id)) return false;
  weatherOverride = id;
  for (const listener of listeners) listener(id);
  return true;
}

/** Replicate the blended weather state without reissuing a manual request. */
export function syncWeather(id: string, waveScale: number): void {
  weatherOverride = id;
  waveScaleOverride = waveScale;
}

export function onWeatherChange(listener: (id: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 浪高缩放：以 Clear_Calm 的 0.25 m 为基准，夹在 0.45~2.2 之间，
 * 避免风暴时波浪把船掀到画外。
 */
export function weatherWaveScale(): number {
  return waveScaleOverride ?? currentWeather()?.wave_scale ?? 1;
}
