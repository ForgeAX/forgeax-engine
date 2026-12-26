import { describe, expect, it } from 'vitest';
import { GameConfig } from '../shared/game-config.ts';
import { daylightAt, EnvironmentCycle, formatClock, skyLighting } from '../shared/environment-cycle.ts';
import { LightningStorm } from '../environment/precipitation.ts';
import { buildRainMesh } from '../geometry/weather-rain.ts';
import { cookRainSurface } from '../geometry/rain-surface.ts';
import { cloudHorizonStart } from '../environment/weather-clouds.ts';
import { readFileSync } from 'node:fs';
import { MeshBatch } from '../geometry/reference-mesh.ts';

describe('continuous day and weather cycle', () => {
  it('advances the 24-hour clock and wraps midnight without resetting the day count', () => {
    const cycle = new EnvironmentCycle(() => 0.5);
    cycle.setAutoWeather(false);
    cycle.setMinutes(1430);
    cycle.advance(GameConfig.environment.day_duration_seconds * 20 / 1440);
    expect(cycle.day).toBe(2);
    expect(cycle.minutes).toBeCloseTo(10);
    expect(formatClock(cycle.minutes)).toBe('00:10');
    expect(formatClock(12 * 60)).toBe('12:00');
  });

  it('interpolates solar direction through dawn, noon, sunset and nighttime', () => {
    const dawn = daylightAt(6.5 * 60), noon = daylightAt(12 * 60), sunset = daylightAt(18.3 * 60), night = daylightAt(0);
    expect(dawn.sunDirection[0]).toBeLessThan(-0.8);
    expect(noon.sunElevation).toBeGreaterThan(50);
    expect(sunset.sunDirection[0]).toBeGreaterThan(0.8);
    expect(night.sunElevation).toBeLessThan(0);
    expect(night.sunIntensity).toBeLessThan(noon.sunIntensity * 0.1);
    expect(night.nightFill).toBeGreaterThan(noon.nightFill);
    expect(daylightAt(1439.99).sunDirection[0]).toBeCloseTo(daylightAt(0.01).sunDirection[0], 3);
  });

  it('blends weather-induced wave, visibility and lighting changes and resumes auto weather', () => {
    const cycle = new EnvironmentCycle(() => 0);
    cycle.setAutoWeather(false);
    cycle.selectWeather('Storm_Edge');
    const clearScale = GameConfig.weather.Clear_Calm.wave_scale;
    const stormScale = GameConfig.weather.Storm_Edge.wave_scale;
    expect(cycle.weather.wave_scale).toBe(clearScale);
    cycle.advance(GameConfig.environment.weather_transition_seconds / 2);
    expect(cycle.weather.wave_scale).toBeGreaterThan(clearScale);
    expect(cycle.weather.wave_scale).toBeLessThan(stormScale);
    cycle.advance(GameConfig.environment.weather_transition_seconds / 2);
    expect(cycle.weather.wave_scale).toBeCloseTo(stormScale);
    expect(cycle.weather.sun_scale).toBeLessThan(0.5);
    expect(cycle.weather.cloud_coverage).toBeGreaterThan(0.9);
    cycle.setAutoWeather(true);
    cycle.advance(GameConfig.environment.day_duration_seconds * GameConfig.environment.weather_hold_hours_range[0]! / 24 + 1);
    expect(cycle.weatherId).toBe('Clear_Calm');
  });

  it('pauses only the clock and applies a weather preset immediately for debugging', () => {
    const cycle = new EnvironmentCycle(() => 0);
    cycle.setAutoWeather(false);
    cycle.setMinutes(1080);
    cycle.setClockPaused(true);
    cycle.selectWeather('Storm_Edge', true);
    expect(cycle.weather.cloud_coverage).toBe(GameConfig.weather.Storm_Edge.cloud_coverage);
    expect(cycle.transition).toBe(1);
    cycle.advance(30);
    expect(cycle.minutes).toBe(1080);
    cycle.setClockPaused(false);
    cycle.advance(30);
    expect(cycle.minutes).toBeGreaterThan(1080);
  });

  it('keeps individual overrides independent of time and weather and restores live values', () => {
    const cycle = new EnvironmentCycle(() => 0);
    cycle.setAutoWeather(false);
    cycle.setDebugValue('sunIntensity', 0);
    cycle.setDebugValue('fogDensity', 999);
    cycle.setDebugValue('waveScale', 0.5);
    cycle.selectWeather('Storm_Edge');
    cycle.advance(GameConfig.environment.weather_transition_seconds);
    expect(cycle.debugValues.sunIntensity).toBe(0);
    expect(cycle.debugValues.fogDensity).toBe(GameConfig.environmentDebug.fogDensity.max);
    expect(cycle.weather.wave_scale).toBe(0.5);
    expect(cycle.snapshot().debug?.overrides.waveScale).toBe(0.5);
    cycle.setDebugValue('waveScale', null);
    expect(cycle.weather.wave_scale).toBe(GameConfig.weather.Storm_Edge.wave_scale);
    cycle.clearDebugValues();
    expect(cycle.debugValues.sunIntensity).toBeCloseTo(cycle.light.sunIntensity * GameConfig.weather.Storm_Edge.sun_scale);
    expect(cycle.snapshot().debug?.overrides).toEqual({});
  });

  it('uses a storm preset with rain and lightning and allows rain without thunder', () => {
    const cycle = new EnvironmentCycle(() => 0.5);
    expect(cycle.weather.rain_intensity).toBe(0);
    expect(cycle.weather.thunderstorm_enabled).toBe(false);
    cycle.selectWeather('Storm_Edge', true);
    expect(cycle.debugValues.rainIntensity).toBe(GameConfig.weather.Storm_Edge.rain_intensity);
    expect(cycle.debugValues.thunderEnabled).toBe(1);
    cycle.setDebugValue('rainIntensity', 0.4);
    cycle.setDebugValue('thunderEnabled', 0);
    cycle.setDebugValue('lightningFrequency', 20);
    expect(cycle.weather.rain_intensity).toBe(0.4);
    expect(cycle.weather.thunderstorm_enabled).toBe(false);
    expect(cycle.weather.lightning_strikes_per_minute).toBe(20);
    cycle.clearPrecipitationOverrides();
    cycle.selectWeather('Clear_Calm', true);
    expect(cycle.debugValues.rainIntensity).toBe(0);
    expect(cycle.debugValues.thunderEnabled).toBe(0);
  });

  it('emits an initial flash, respects the configured per-minute frequency, and stops when disabled', () => {
    const storm = new LightningStorm(() => 0.5);
    const initialDelay = GameConfig.environment.lightning_first_delay_seconds;
    expect(storm.advance(initialDelay / 2, true, 20, 0).strikes).toBe(0);
    const first = storm.advance(initialDelay / 2, true, 20, 0);
    expect(first.strikes).toBe(1);
    expect(first.flash).toBe(1);
    expect(storm.advance(2.9, true, 20, 0).strikes).toBe(1);
    expect(storm.advance(0.2, true, 20, 0).strikes).toBe(2);
    expect(storm.advance(0, false, 20, 0).flash).toBe(0);
    expect(storm.advance(60, false, 20, 0).strikes).toBe(2);
    expect(storm.advance(60, true, 0, 0).strikes).toBe(2);
  });

  it('builds a bounded procedural rain mesh', () => {
    const rain = buildRainMesh();
    expect(rain.indices?.length).toBe(GameConfig.environment.rain_particle_count * 6);
    expect(rain.aabb?.every(Number.isFinite)).toBe(true);
  });

  it('interpolates a manual noon-to-afternoon transition even with the clock paused', () => {
    const cycle = new EnvironmentCycle(() => 0.5);
    cycle.setAutoWeather(false);
    cycle.setClockPaused(true);
    cycle.setMinutes(720);
    cycle.transitionToMinutes(990);
    const half = GameConfig.environment.manual_time_transition_seconds / 2;
    cycle.advance(half);
    expect(cycle.minutes).toBeCloseTo(855);
    expect(cycle.light.sunElevation).toBeGreaterThan(daylightAt(990).sunElevation);
    cycle.advance(half);
    expect(cycle.minutes).toBe(990);
    cycle.advance(half);
    expect(cycle.minutes).toBe(990);
  });

  it('keeps sky and reflected ambient tint continuous across the named phase boundary', () => {
    const before = daylightAt(855 - 0.01);
    const after = daylightAt(855 + 0.01);
    expect(before.phaseId).not.toBe(after.phaseId);
    const a = skyLighting(before, 0.28, [1, 1, 1]);
    const b = skyLighting(after, 0.28, [1, 1, 1]);
    for (const channel of [0, 1, 2]) {
      expect(a.ambientTint[channel]).toBeCloseTo(b.ambientTint[channel]!, 3);
      expect(a.horizon[channel]).toBeCloseTo(b.horizon[channel]!, 3);
    }
  });

  it('fades clouds before the low-angle projection clamp at night', () => {
    const cfg = GameConfig.environment;
    expect(cloudHorizonStart).toBeGreaterThan(0);
    expect(cloudHorizonStart).toBeLessThan(cfg.cloud_horizon_fade);
    const distanceAtStart = cfg.cloud_height_m * Math.sqrt(1 - cloudHorizonStart ** 2) / cloudHorizonStart;
    expect(distanceAtStart).toBeCloseTo(cfg.cloud_extent_m, 4);
    const sky = readFileSync(new URL('../shaders/environment_sky.wgsl', import.meta.url), 'utf8');
    expect(sky).toContain('max(height, material.horizonFadeStart)');
    expect(sky).toContain('smoothstep(material.horizonFadeStart, material.horizonFade, height)');
    expect(skyLighting(daylightAt(12 * 60), .4, [1,1,1]).nightAmount).toBe(0);
    expect(skyLighting(daylightAt(22 * 60 + 11), .4, [1,1,1]).nightAmount).toBe(1);
  });

  it('rasterizes the upper roof surface over lower geometry and leaves open water unmarked', () => {
    const mesh = new MeshBatch();
    mesh.box([0, 1, 0], [8, 2, 8]);
    mesh.box([0, 3, 0], [3, 1, 3]);
    const surface = cookRainSurface([mesh.build()]);
    const cfg = GameConfig.environment;
    const [x0, x1, z0, z1] = cfg.rain_surface_bounds;
    const size = cfg.rain_surface_texture_size;
    const heightAt = (x: number, z: number) => {
      const pixel = (Math.floor((z - z0!) / (z1! - z0!) * size) * size + Math.floor((x - x0!) / (x1! - x0!) * size)) * 4;
      return (surface.data![pixel]! * 256 + surface.data![pixel + 1]!) / 65535 * cfg.rain_surface_height_max_m;
    };
    expect(heightAt(0, 0)).toBeCloseTo(3.5, 2);
    expect(heightAt(2.5, 0)).toBeCloseTo(2, 2);
    expect(heightAt(10, 10)).toBe(0);
  });
});
