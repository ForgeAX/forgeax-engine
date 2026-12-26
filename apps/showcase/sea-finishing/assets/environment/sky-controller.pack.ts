import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { Camera, DirectionalLight, Fog, PointLight, Skylight, Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import { assetGuid, loadAssetBatch } from '../shared/asset-refs.ts';
import { GameConfig, HarborReference, skyOfDayRows } from '../shared/game-config.ts';
import { sceneEntity, Transform, worldResolveSceneEntity } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';

import { EA } from '../shared/ea-look.ts';
import { onSkyPhaseChange, syncSkyPhase } from '../shared/sky-look.ts';
import { onWeatherChange, syncWeather } from '../shared/weather.ts';
import { EnvironmentCycle, ambientReferencePhase, skyLighting } from '../shared/environment-cycle.ts';
import { LightningStorm } from './precipitation.ts';
import { boatWaterFrame } from '../shared/boat-water-frame.ts';
import { oceanGuid, oceanSpectrum, oceanWaveScale, rainOceanWaveValues } from '../shared/native-ocean.ts';
import type { SeaMessage } from '../shared/fishing-channel.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';

type SeaScene = {
  readonly root: import('@forgeax/engine/ecs').EntityHandle;
  readonly sceneSourceKey: string;
};

export const skyController: Plugin = {
  name: 'sea-finishing/sky',
  inject: ['world', 'seaScene', 'assets', 'gameHost', 'seaCameraSystem'],
  async apply(ctx) {
    const world = ctx.world;
    const scene = ctx.seaScene as SeaScene | undefined;
    if (scene === undefined) return;
    const sunRef = sceneEntity(scene.sceneSourceKey, 'sun');
    const fogRef = sceneEntity(scene.sceneSourceKey, 'sea_fog');
    const sun = worldResolveSceneEntity(world, scene.root, sunRef).unwrap();
    const fog = worldResolveSceneEntity(world, scene.root, fogRef).unwrap();
    const resolve = (key: string) => worldResolveSceneEntity(world, scene.root, sceneEntity(scene.sceneSourceKey, key)).unwrap();
    const ambient = resolve('skylight'), camera = resolve('fp_camera');
    const nightFill = resolve('night_fill');
    const lightningLight = resolve('lightning_light');
    const rainEntity = resolve('weather_rain');
    const boatRoot = resolve('docked_boat_rig'), boatDeck = resolve('docked_boat_deck');
    const assets = ctx.assets!;
    const port = ctx.gameHost?.port;
    const cycle = new EnvironmentCycle();
    const lightning = new LightningStorm();
    const config = GameConfig.environment;
    const [oceanWaves, skyMaterial, rainMaterial, ...oceanMaterials] = await loadAssetBatch(assets,
      assets.load(oceanGuid('waves/ocean'), 'water-wave-set'),
      assets.load(assetGuid(PACKAGE_IDS.materials, 'material/environment_sky'), 'material'),
      assets.load(assetGuid(PACKAGE_IDS.materials, 'material/weather_rain'), 'material'),
      assets.load(oceanGuid('material/water/ocean'), 'material'),
      assets.load(oceanGuid('material/water/far-mesh'), 'material'),
    );
    const nightLamps = config.night_lamp_positions.map((_, index) => resolve(`night_lamp_${index}`));
    let lastOptics: typeof cycle.weather | undefined;
    let lastWaveScale = oceanWaveScale(GameConfig.weather[GameConfig.session.default_weather_id as keyof typeof GameConfig.weather].wave_scale);
    let lastRain = -1;
    let lastLampIntensity = -1;
    let thunderEnabled = false;
    let lightningFrequency = 0;
    let lastLightning = lightning.frame;

    const updateLightning = (seconds: number): void => {
      let heading = 0;
      if (thunderEnabled) {
        const [x, y, z, w] = world.get(camera, Transform).unwrap().quat;
        heading = Math.atan2(-2 * (x! * z! + w! * y!), -(1 - 2 * (x! * x! + y! * y!)));
      }
      const frame = lightning.advance(seconds, thunderEnabled, lightningFrequency, heading);
      if (frame.flash === lastLightning.flash && frame.strikes === lastLightning.strikes) return;
      lastLightning = frame;
      assets.update(skyMaterial, { values: {
        lightningFlash: frame.flash, lightningAzimuth: frame.azimuth, lightningSeed: frame.seed,
      } }).unwrap();
      const elevation = (config.lightning_elevation_range_deg[0]! + config.lightning_elevation_range_deg[1]!) * Math.PI / 360;
      world.set(lightningLight, DirectionalLight, {
        intensity: config.lightning_light_intensity * frame.flash,
        direction: [-Math.sin(frame.azimuth) * Math.cos(elevation), -Math.sin(elevation), -Math.cos(frame.azimuth) * Math.cos(elevation)],
      }).unwrap();
    };

    const publishEnvironment = (...args: Parameters<EnvironmentCycle['snapshot']>) =>
      port?.postMessage({ type: 'sea/environment', state: cycle.snapshot(...args) } satisfies SeaMessage);
    const applyEnvironment = (publish = true): void => {
      const light = cycle.light;
      const weather = cycle.weather;
      const values = cycle.valuesFor(light, weather);
      thunderEnabled = values.thunderEnabled === 1;
      lightningFrequency = values.lightningFrequency;
      if (lastRain !== values.rainIntensity) {
        if ((lastRain > 0) !== (values.rainIntensity > 0)) {
          world.set(rainEntity, Visibility, {
            state: values.rainIntensity > 0 ? VisibilityStateValue.inherited : VisibilityStateValue.hidden,
          }).unwrap();
        }
        lastRain = values.rainIntensity;
        assets.update(rainMaterial, { values: { rainIntensity: lastRain } }).unwrap();
      }
      if (values.rainIntensity > 0) {
        const root = world.get(boatRoot, Transform).unwrap();
        const deck = world.get(boatDeck, Transform).unwrap();
        assets.update(rainMaterial, { values: boatWaterFrame(root, deck) }).unwrap();
      }
      updateLightning(0);
      syncSkyPhase(light.fishPhaseId);
      const waveScale = oceanWaveScale(weather.wave_scale);
      if (waveScale !== lastWaveScale) {
        const spectrum = oceanSpectrum(waveScale);
        assets.replace(oceanWaves, spectrum.asset).unwrap();
        assets.update(rainMaterial, { values: rainOceanWaveValues(spectrum.cpu) }).unwrap();
        lastWaveScale = waveScale;
      }
      syncWeather(cycle.weatherId, waveScale);
      const sunColor = light.sunColor.map((channel, i) => channel * weather.light_tint[i]!) as [number, number, number];
      world.set(sun, DirectionalLight, { color: sunColor, intensity: values.sunIntensity, direction: [...light.sunDirection] }).unwrap();
      world.set(nightFill, DirectionalLight, { intensity: values.nightFill }).unwrap();
      const sky = skyLighting(light, weather.cloud_coverage, weather.light_tint);
      world.set(ambient, Skylight, { color: sky.ambientTint, intensity: values.ambientIntensity }).unwrap();
      world.set(camera, Camera, { exposure: 2 ** values.exposureBias }).unwrap();
      const fogColor = light.fogColor.map((channel, i) => channel * weather.light_tint[i]!) as [number, number, number];
      world.set(fog, Fog, {
        color: fogColor, density: values.fogDensity,
        heightFalloff: 0.006, maxOpacity: 0.9, skyOpacity: 0, sunScatter: EA.fogSunScatter,
      }).unwrap();
      if (!lastOptics || lastOptics.water_ripple_scale !== weather.water_ripple_scale ||
          lastOptics.water_roughness_scale !== weather.water_roughness_scale ||
          lastOptics.water_reflection_scale !== weather.water_reflection_scale ||
          lastOptics.water_extinction_scale !== weather.water_extinction_scale ||
          lastOptics.water_foam_opacity !== weather.water_foam_opacity) {
        lastOptics = weather;
        const optics = GameConfig.nativeOcean.optics;
        for (const material of oceanMaterials) assets.update(material, { values: {
          nearNormalStrength: optics.nearNormalStrength * weather.water_ripple_scale,
          distantNormalStrength: optics.distantNormalStrength * weather.water_ripple_scale,
          waterRoughness: Math.min(1, optics.waterRoughness * weather.water_roughness_scale),
          waterFresnelRoughness: Math.min(1, optics.waterFresnelRoughness * weather.water_roughness_scale),
          waterSpecular: Math.min(1, optics.waterSpecular * weather.water_reflection_scale),
          absorptionDistanceM: optics.absorptionDistanceM.map(value => value / weather.water_extinction_scale),
          foamOpacity: Math.min(1, optics.foamOpacity + weather.water_foam_opacity),
        } }).unwrap();
      }
      if (lastLampIntensity !== values.nightLampIntensity) {
        lastLampIntensity = values.nightLampIntensity;
        for (const lamp of nightLamps) world.set(lamp, PointLight, { intensity: lastLampIntensity }).unwrap();
      }
      const sunEnergyScale = values.sunIntensity / ambientReferencePhase.sun_intensity;
      assets.update(skyMaterial, { values: {
        coverage: values.cloudCoverage, opacity: values.cloudOpacity, cloudColor: sky.cloudColor,
        zenithColor: sky.zenith, horizonColor: sky.horizon, horizonWarmth: sky.warmth,
        sunDirection: [...light.sunDirection], sunColor,
        sunEnergy: GameConfig.proceduralSky.sun_energy * sunEnergyScale,
        sunHaloEnergy: GameConfig.proceduralSky.sun_halo_energy * sunEnergyScale,
        nightAmount: sky.nightAmount,
      } }).unwrap();
      if (publish) publishEnvironment(light, weather, values);
    };

    const selectTime = (id: string): void => {
      const row = skyOfDayRows.find(phase => phase.id === id);
      if (!row) return;
      cycle.transitionToMinutes(row.hour * 60);
      if (!row.clock_anchor) { cycle.selectWeather('Cloudy_Mild'); cycle.setAutoWeather(false); }
      applyEnvironment();
    };
    const selectWeather = (id: string): void => {
      cycle.clearPrecipitationOverrides();
      cycle.selectWeather(id, true);
      cycle.setAutoWeather(false);
      applyEnvironment();
    };
    const onMessage = ({ data }: MessageEvent<SeaMessage>): void => {
      if (data?.type === 'sea/time') { cycle.setMinutes(data.minutes); applyEnvironment(); }
      if (data?.type === 'sea/weather-auto') { cycle.setAutoWeather(data.enabled); applyEnvironment(); }
      if (data?.type === 'sea/environment-debug-value') { cycle.setDebugValue(data.id, data.value); applyEnvironment(); }
      if (data?.type === 'sea/environment-debug-clear') { cycle.clearDebugValues(); applyEnvironment(); }
      if (data?.type === 'sea/environment-debug-clock') { cycle.setClockPaused(data.paused); applyEnvironment(); }
      if (data?.type === 'sea/environment-debug-weather') {
        selectWeather(data.id);
      }
    };
    let elapsed = 0, lightingElapsed = 0;
    const system = defineSystem({
      name: 'sea-environment-cycle',
      before: [ctx.seaCameraSystem!],
      queries: [],
      fn: () => {
        const dt = world.getResource(Time).delta;
        cycle.advance(dt);
        elapsed += dt;
        lightingElapsed += dt;
        if (lightingElapsed >= config.lighting_update_interval_seconds) {
          lightingElapsed %= config.lighting_update_interval_seconds;
          applyEnvironment(false);
        }
        if (elapsed >= config.update_interval_seconds) {
          elapsed %= config.update_interval_seconds;
          publishEnvironment();
        }
        updateLightning(dt);
      },
    });
    ctx.effect(() => {
      const offSky = onSkyPhaseChange(selectTime);
      const offWeather = onWeatherChange(selectWeather);
      port?.addEventListener('message', onMessage);
      port?.start();
      const stopRead = ctx.gameHost?.gameProjection?.registerRead({ id: 'sea-environment', title: 'Time and weather', read: () => ({ ...cycle.snapshot(), sunElevation: cycle.light.sunElevation, ...cycle.debugValues, lightning: lightning.frame }) });
      applyEnvironment();
      world.addSystem(Update, system).unwrap();
      return () => {
        world.removeSystem(Update, system).unwrap();
        stopRead?.();
        offSky(); offWeather();
        port?.removeEventListener('message', onMessage);
        assets.release(skyMaterial).unwrap();
        assets.release(rainMaterial).unwrap();
        assets.release(oceanWaves).unwrap();
        for (const material of oceanMaterials) assets.release(material).unwrap();
      };
    }, 'sea-environment-cycle');
    ctx.provide('seaSkyPhase', { get current() { return cycle.light.phaseId; } });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.sky,
  build: () =>
    ok({
      'plugin/sky': {
        kind: 'plugin',
        module: { specifier: './sky-controller.pack.ts', export: 'skyController' },
      },
    }),
});
