import { GameConfig, hexToRgb, skyOfDayRows, weatherSeaRows, type EnvironmentDebugParameter, type WeatherSeaRow } from './game-config.ts';

const config = GameConfig.environment;
const MINUTES_PER_DAY = 24 * 60;
const anchors = skyOfDayRows.filter(row => row.clock_anchor).sort((a, b) => a.hour - b.hour);
const blend = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);
const wrap = (value: number, period: number) => ((value % period) + period) % period;
type Color = readonly [number, number, number];
const colorBlend = (a: readonly number[], b: readonly number[], t: number): Color => [blend(a[0]!, b[0]!, t), blend(a[1]!, b[1]!, t), blend(a[2]!, b[2]!, t)];
const linearColor = (hex: string) => hexToRgb(hex).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

export type Daylight = {
  phaseId: string;
  fishPhaseId: string;
  sunElevation: number;
  sunAzimuth: number;
  sunDirection: Color;
  sunColor: Color;
  sunIntensity: number;
  ambientIntensity: number;
  fogColor: Color;
  fogDensity: number;
  exposureBias: number;
  nightFill: number;
  skyZenith: Color;
  skyHorizon: Color;
};

/** Continuous solar position and lighting through the midnight boundary. */
export function daylightAt(minutes: number): Daylight {
  const hour = wrap(minutes, MINUTES_PER_DAY) / 60;
  const nextIndex = anchors.findIndex(row => row.hour > hour);
  const a = anchors[nextIndex < 0 ? anchors.length - 1 : (nextIndex + anchors.length - 1) % anchors.length]!;
  const b = anchors[nextIndex < 0 ? 0 : nextIndex]!;
  const end = b.hour > a.hour ? b.hour : b.hour + 24;
  const position = hour >= a.hour ? hour : hour + 24;
  const fraction = (position - a.hour) / (end - a.hour);
  const lightBlend = smooth(fraction);
  const elevation = blend(a.sun_elevation_deg, b.sun_elevation_deg, fraction);
  const azimuth = wrap(a.sun_azimuth_deg + wrap(b.sun_azimuth_deg - a.sun_azimuth_deg + 180, 360) * fraction - 180 * fraction, 360);
  const el = elevation * Math.PI / 180;
  const az = azimuth * Math.PI / 180;
  const nearest = elevation < -6 ? anchors[0]! : fraction < 0.5 ? a : b;
  const sunEnergy = blend(a.sun_intensity, b.sun_intensity, lightBlend);
  return {
    phaseId: nearest.id,
    fishPhaseId: nearest.fish_phase_id,
    sunElevation: elevation,
    sunAzimuth: azimuth,
    sunDirection: [-Math.cos(el) * Math.sin(az), -Math.sin(el), -Math.cos(el) * Math.cos(az)],
    sunColor: colorBlend(a.sun_color, b.sun_color, lightBlend),
    sunIntensity: elevation < 0 ? Math.min(sunEnergy, Math.max(0.015, (elevation + 6) * 0.035)) : sunEnergy,
    ambientIntensity: blend(a.ambient_intensity, b.ambient_intensity, lightBlend),
    fogColor: colorBlend(hexToRgb(a.fog_color), hexToRgb(b.fog_color), lightBlend),
    fogDensity: blend(a.fog_density, b.fog_density, lightBlend),
    exposureBias: blend(a.exposure_bias, b.exposure_bias, lightBlend),
    nightFill: blend(a.night_fill, b.night_fill, lightBlend),
    skyZenith: colorBlend(linearColor(a.sky_zenith), linearColor(b.sky_zenith), lightBlend),
    skyHorizon: colorBlend(linearColor(a.sky_horizon), linearColor(b.sky_horizon), lightBlend),
  };
}

/** A stable IBL image is scaled to the continuously varying sky radiance. */
export const ambientReferencePhase = anchors.reduce((brightest, row) => row.sun_intensity > brightest.sun_intensity ? row : brightest);
const referenceLight = daylightAt(ambientReferencePhase.hour * 60);
const referenceAmbient = colorBlend(referenceLight.skyZenith, referenceLight.skyHorizon, config.ambient_horizon_weight);

export function skyLighting(light: Daylight, cloudCoverage: number, lightTint: readonly number[]) {
  const daylight = Math.max(0, Math.min(1, (light.sunElevation + 5) / 23));
  const overcast = Math.max(0, Math.min(1, (cloudCoverage - 0.4) / 0.6));
  const [nightStart, warmPeak, warmEnd] = config.sky_warm_elevation_range_deg;
  const rise = smooth(Math.max(0, Math.min(1, (light.sunElevation - nightStart!) / (warmPeak! - nightStart!))));
  const fall = 1 - smooth(Math.max(0, Math.min(1, (light.sunElevation - warmPeak!) / (warmEnd! - warmPeak!))));
  const warmth = config.sky_horizon_sunward_amount * rise * fall;
  const skyColor = (base: readonly number[], storm: readonly number[]) =>
    colorBlend(base, storm.map(value => value * (0.1 + daylight * 0.9)), overcast);
  const cloudColor = colorBlend(config.cloud_night_color, colorBlend(config.cloud_day_color, config.cloud_storm_color, overcast), daylight);
  const horizon = skyColor(light.skyHorizon, config.storm_sky_horizon);
  const zenith = skyColor(light.skyZenith, config.storm_sky_zenith);
  const ambient = colorBlend(light.skyZenith, colorBlend(light.skyHorizon, light.skyZenith, warmth * 0.5), config.ambient_horizon_weight);
  const ambientTint = ambient.map((channel, i) => channel / Math.max(referenceAmbient[i]!, 0.001) * lightTint[i]!) as [number, number, number];
  return { horizon, zenith, cloudColor, warmth, ambientTint, nightAmount: Math.max(0, Math.min(1, (1 - light.sunElevation) / 9)) };
}

const weatherFields = ['wave_scale', 'sun_scale', 'ambient_scale', 'fog_scale', 'mie_scattering', 'cloud_coverage', 'water_extinction_scale', 'water_roughness_scale', 'water_reflection_scale', 'water_ripple_scale', 'water_foam_opacity', 'water_caustic_scale', 'rain_intensity', 'lightning_strikes_per_minute'] as const;
export type WeatherVisual = Pick<WeatherSeaRow, typeof weatherFields[number] | 'thunderstorm_enabled'> & { light_tint: readonly number[] };
export type EnvironmentDebugValues = Record<EnvironmentDebugParameter, number>;
export type EnvironmentDebugSnapshot = { values: EnvironmentDebugValues; overrides: Partial<EnvironmentDebugValues>; clockPaused: boolean };
export type EnvironmentSnapshot = { day: number; minutes: number; phaseId: string; fishPhaseId: string; weatherId: string; waveScale: number; autoWeather: boolean; transition: number; debug?: EnvironmentDebugSnapshot };

function interpolateWeather(a: WeatherVisual, b: WeatherVisual, t: number): WeatherVisual {
  const values = Object.fromEntries(weatherFields.map(key => [key, blend(a[key], b[key], t)])) as Record<typeof weatherFields[number], number>;
  return { ...values, thunderstorm_enabled: t < 0.5 ? a.thunderstorm_enabled : b.thunderstorm_enabled, light_tint: colorBlend(a.light_tint, b.light_tint, t) };
}

export class EnvironmentCycle {
  minutes = config.initial_hour * 60;
  day = 1;
  autoWeather = config.auto_weather;
  private target = weatherSeaRows.find(row => row.id === GameConfig.session.default_weather_id)!;
  private from: WeatherVisual = this.target;
  private transitionElapsed = config.weather_transition_seconds;
  private weatherRemaining: number;
  private debugOverrides: Partial<EnvironmentDebugValues> = {};
  private clockPaused = false;
  private timeTransition: { start: number; delta: number; elapsed: number } | undefined;

  constructor(private readonly random: () => number = Math.random) {
    this.weatherRemaining = this.nextHold();
  }

  private nextHold(): number {
    const [min, max] = config.weather_hold_hours_range;
    return blend(min!, max!, this.random()) * config.day_duration_seconds / 24;
  }

  get transition(): number { return Math.min(1, this.transitionElapsed / config.weather_transition_seconds); }
  private get blendedWeather(): WeatherVisual {
    const transition = this.transition;
    return transition === 1 ? this.target : interpolateWeather(this.from, this.target, smooth(transition));
  }
  get weather(): WeatherVisual {
    const weather = this.blendedWeather;
    const debug = this.debugOverrides;
    return {
      ...weather,
      wave_scale: debug.waveScale ?? weather.wave_scale,
      cloud_coverage: debug.cloudCoverage ?? weather.cloud_coverage,
      rain_intensity: debug.rainIntensity ?? weather.rain_intensity,
      thunderstorm_enabled: debug.thunderEnabled === undefined ? weather.thunderstorm_enabled : debug.thunderEnabled === 1,
      lightning_strikes_per_minute: debug.lightningFrequency ?? weather.lightning_strikes_per_minute,
      water_extinction_scale: debug.waterExtinctionScale ?? weather.water_extinction_scale,
      water_roughness_scale: debug.waterRoughnessScale ?? weather.water_roughness_scale,
      water_reflection_scale: debug.waterReflectionScale ?? weather.water_reflection_scale,
      water_ripple_scale: debug.waterRippleScale ?? weather.water_ripple_scale,
      water_foam_opacity: debug.waterFoamOpacity ?? weather.water_foam_opacity,
      water_caustic_scale: debug.waterCausticScale ?? weather.water_caustic_scale,
    };
  }
  get light(): Daylight { return daylightAt(this.minutes); }
  get weatherId(): string { return this.target.id; }

  get debugValues(): EnvironmentDebugValues {
    return this.valuesFor(this.light, this.weather);
  }

  valuesFor(light: Daylight, weather: WeatherVisual): EnvironmentDebugValues {
    const lampFactor = Math.max(0, Math.min(1, (8 - light.sunElevation) / 14));
    return {
      sunIntensity: light.sunIntensity * weather.sun_scale,
      ambientIntensity: light.ambientIntensity * weather.ambient_scale,
      nightFill: light.nightFill,
      nightLampIntensity: config.night_lamp_intensity * lampFactor,
      exposureBias: light.exposureBias,
      fogDensity: light.fogDensity * GameConfig.proceduralSky.fog_scale * weather.fog_scale,
      cloudCoverage: weather.cloud_coverage,
      cloudOpacity: config.cloud_opacity,
      rainIntensity: weather.rain_intensity,
      thunderEnabled: Number(weather.thunderstorm_enabled),
      lightningFrequency: weather.lightning_strikes_per_minute,
      waveScale: weather.wave_scale,
      waterExtinctionScale: weather.water_extinction_scale,
      waterRoughnessScale: weather.water_roughness_scale,
      waterReflectionScale: weather.water_reflection_scale,
      waterRippleScale: weather.water_ripple_scale,
      waterFoamOpacity: weather.water_foam_opacity,
      waterCausticScale: weather.water_caustic_scale,
      ...this.debugOverrides,
    };
  }

  setDebugValue(id: EnvironmentDebugParameter, value: number | null): void {
    if (!Object.hasOwn(GameConfig.environmentDebug, id)) return;
    if (value === null) { delete this.debugOverrides[id]; return; }
    if (!Number.isFinite(value)) return;
    const { min, max, control } = GameConfig.environmentDebug[id];
    this.debugOverrides[id] = control === 'toggle' ? Number(value >= 0.5) : Math.max(min, Math.min(max, value));
  }

  clearDebugValues(): void { this.debugOverrides = {}; }
  clearPrecipitationOverrides(): void {
    delete this.debugOverrides.rainIntensity;
    delete this.debugOverrides.thunderEnabled;
    delete this.debugOverrides.lightningFrequency;
  }
  setClockPaused(paused: boolean): void { this.clockPaused = paused; }

  setMinutes(minutes: number): void {
    if (Number.isFinite(minutes)) {
      this.minutes = wrap(minutes, MINUTES_PER_DAY);
      this.timeTransition = undefined;
    }
  }

  transitionToMinutes(minutes: number): void {
    if (!Number.isFinite(minutes)) return;
    const shortest = wrap(minutes - this.minutes + MINUTES_PER_DAY / 2, MINUTES_PER_DAY) - MINUTES_PER_DAY / 2;
    const delta = shortest === -MINUTES_PER_DAY / 2 ? MINUTES_PER_DAY / 2 : shortest;
    this.timeTransition = { start: this.minutes, delta, elapsed: 0 };
  }

  selectWeather(id: string, immediately = false): void {
    const row = weatherSeaRows.find(item => item.id === id);
    if (!row) return;
    if (id !== this.target.id) {
      this.from = this.blendedWeather;
      this.target = row;
      this.transitionElapsed = 0;
    }
    if (immediately) this.transitionElapsed = config.weather_transition_seconds;
    this.weatherRemaining = this.nextHold();
  }

  setAutoWeather(enabled: boolean): void {
    this.autoWeather = enabled;
    this.weatherRemaining = this.nextHold();
  }

  advance(seconds: number): void {
    if (this.timeTransition) {
      const movement = this.timeTransition;
      movement.elapsed += seconds;
      const fraction = Math.min(1, movement.elapsed / config.manual_time_transition_seconds);
      this.minutes = wrap(movement.start + movement.delta * smooth(fraction), MINUTES_PER_DAY);
      if (fraction === 1) this.timeTransition = undefined;
    } else if (!this.clockPaused) {
      const next = this.minutes + seconds * MINUTES_PER_DAY / config.day_duration_seconds;
      this.day += Math.floor(next / MINUTES_PER_DAY);
      this.minutes = wrap(next, MINUTES_PER_DAY);
    }
    this.transitionElapsed = Math.min(config.weather_transition_seconds, this.transitionElapsed + seconds);
    if (!this.autoWeather) return;
    this.weatherRemaining -= seconds;
    if (this.weatherRemaining > 0) return;
    const candidates = weatherSeaRows.filter(row => row.id !== this.target.id && row.autoProbabilityTenThousand > 0);
    const total = candidates.reduce((sum, row) => sum + row.autoProbabilityTenThousand, 0);
    let roll = this.random() * total;
    for (const row of candidates) {
      roll -= row.autoProbabilityTenThousand;
      if (roll < 0) { this.selectWeather(row.id); return; }
    }
    this.weatherRemaining = this.nextHold();
  }

  snapshot(light = this.light, weather = this.weather, values = this.valuesFor(light, weather)): EnvironmentSnapshot {
    return { day: this.day, minutes: this.minutes, phaseId: light.phaseId, fishPhaseId: light.fishPhaseId, weatherId: this.weatherId, waveScale: weather.wave_scale, autoWeather: this.autoWeather, transition: this.transition,
      debug: { values, overrides: { ...this.debugOverrides }, clockPaused: this.clockPaused } };
  }
}

export function formatClock(minutes: number): string {
  const value = Math.floor(wrap(minutes, MINUTES_PER_DAY));
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}
