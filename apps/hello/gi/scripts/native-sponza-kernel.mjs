#!/usr/bin/env node
// Native Hardware Ray-Traced Sponza runner on `@forgeax/engine-render-kernel`
// (`NativeRenderKernel` + `KernelRenderHost` + `DynamicGI` + `AtmosphereSky` + `TemporalUpscaler` +
// `GPU Histogram Auto-Exposure` + `Filmic` + `Texel-Snapped CSM` + `Blitz UI HUD`).
//
// Runs Khronos Sponza directly on the dedicated Rust wgpu 30 render thread with single-authority
// `SceneAccelerationState` (BLAS/TLAS + async BLAS compaction + 208B SceneRtInstance + face normals)
// and zero legacy Direct-RHI dependency.
//
// Usage:
//   node apps/hello/gi/scripts/native-sponza-kernel.mjs --headless --frames=90 --width=1920 --height=1080 --out=/tmp/sponza-kernel
//   node apps/hello/gi/scripts/native-sponza-kernel.mjs --headless --width=3840 --height=2160 --upscale-scale=0.5 --frames=90
//   node apps/hello/gi/scripts/native-sponza-kernel.mjs --width=1920 --height=1080 --mode=screen-probe

import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { World } from '@forgeax/engine-ecs';
import { standard3dPlugin } from '../../../../packages/render-kernel/dist/plugins/standard-3d.mjs';
import {
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera as CameraComponent,
  DirectionalLight,
  isViewportOutputMode,
  readLightFunctionAtlasStats,
  setLightFunctionAtlasSettings,
  Skylight,
  TONEMAP_FILMIC,
  VIEWPORT_OUTPUT_MODES,
} from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { createPublicationAssets } from '@forgeax/engine-runtime/internal/asset-publication';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { PNG } from 'pngjs';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
  loadNativeUiDocumentBinding,
} from '../../../../packages/render-kernel/dist/desktop/index.mjs';
import { kernelWater } from '../../../../packages/water/dist/render.mjs';

import * as gi from './gi-dawn.mjs';
import { optionReader } from './gi-comparison.mjs';
import {
  advanceRoamCamera,
  commandForKey,
  consumeNativePointerEvents,
  consumeNativeWindowEvents,
  createOrbitDeltaSmoother,
  createRoamCamera,
  exposureForControls,
  initialReflections,
  roamCameraPose,
} from './native-sponza-controls.mjs';
import { createNativeSponzaKernelUi } from './native-sponza-kernel-ui.mjs';
import {
  cameraViewpointById,
  initialShadowMode,
  nextCameraViewpoint,
  recommendedUpscalerScaleForHeight,
  SPONZA_SCENE_PRESETS,
  SPONZA_VSM_OPTIONS,
} from './native-sponza-presets.mjs';
import { createNativeSponzaStartup } from './native-sponza-startup.mjs';
import {
  createSponzaOrbController,
  cycleListValue,
  GI_INDIRECT_STEPS,
  GI_LIGHTING_MODES,
  GI_ORB_MODES,
  GI_SC_BUDGET_STEPS,
  giCommandForKey,
  initialFarField,
  initialIndirectIntensity,
  initialLightingMode,
  initialOrbMode,
  initialRenderPath,
  initialScAtlasSize,
  initialScMaxCaptures,
} from './native-sponza-orbs.mjs';
import {
  createSponzaRound1Controller,
  initialOnOff,
  round1CommandForKey,
} from './native-sponza-round1.mjs';

const rawArgs = process.argv.slice(2);
const baseOption = optionReader(rawArgs);
function option(name, fallback) {
  const prefix = `--${name}=`;
  for (const arg of rawArgs) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return baseOption(name, fallback);
}

const dist = resolve(option('sponza-dist', resolve(gi.appRoot, 'dist')));
const width = Math.max(64, Number(option('width', '1920')) | 0);
const height = Math.max(64, Number(option('height', '1080')) | 0);
const headless = process.argv.includes('--headless') || option('headless', 'false') === 'true';
const framesArg = option('frames', headless ? '90' : '');
const frames = framesArg ? Math.max(10, Number(framesArg) | 0) : Number.POSITIVE_INFINITY;
const warmupFrames = Math.max(0, Number(option('warmup-frames', '30')) | 0);
const initialModeArg = option('mode', option('gi', 'on') === 'off' ? 'off' : 'screen-probe');
const initialMode =
  initialModeArg === 'off' || initialModeArg === 'irradiance-field'
    ? initialModeArg
    : 'screen-probe';
const reflectionsInit = initialReflections(option('reflections', 'on'));
const lightingModeInit = initialLightingMode(option('lighting-mode', 'surface-cache'));
const renderPathInit = initialRenderPath(option('render-path', 'deferred'));
const orbModeInit = initialOrbMode(option('orbs', 'off'));
const scAtlasSizeInit = initialScAtlasSize(option('sc-atlas', '4096'));
const scMaxCapturesInit = initialScMaxCaptures(option('sc-captures', '300'));
const farFieldInit = initialFarField(option('far-field', 'on'));
const indirectIntensityInit = initialIndirectIntensity(option('indirect-intensity', '1.0'));
const shadowModeInit = initialShadowMode(
  option('shadows', undefined),
  option('light-shadows', 'on'),
);
const lightShadowsInit = shadowModeInit !== 'off';
const round1AllInit = initialOnOff('round1', option('round1', 'off'));
const r1WaterInit = initialOnOff('water', option('water', round1AllInit ? 'on' : 'off'));
const r1GlassInit = initialOnOff('glass', option('glass', round1AllInit ? 'on' : 'off'));
const r1ClearcoatInit = initialOnOff('clearcoat', option('clearcoat', round1AllInit ? 'on' : 'off'));
const r1FogInit = initialOnOff('fog', option('fog', round1AllInit ? 'on' : 'off'));
const r1IesLightInit = initialOnOff('ies-light', option('ies-light', round1AllInit ? 'on' : 'off'));
const lfSlotResArg = option('lf-slot-res', '');
const lfSlotResInit = lfSlotResArg ? Math.max(32, Number(lfSlotResArg) | 0) : undefined;
const lfSupersampleArg = option('lf-supersample', '');
const lfSupersampleInit = lfSupersampleArg
  ? initialOnOff('lf-supersample', lfSupersampleArg)
  : undefined;
const lfDeferredAtlasInit = initialOnOff('lf-deferred-atlas', option('lf-deferred-atlas', 'on'));
const sunPresetNameInit = option('sun-preset', '').trim().toLowerCase();
const camOriginArg = option('cam-origin', '');
const camTargetArg = option('cam-target', '');
const upscaleScaleArg = option('upscale-scale', headless ? '1.0' : 'auto');
const upscaleAutoInit = upscaleScaleArg === 'auto';
const upscaleScaleInit = upscaleAutoInit
  ? recommendedUpscalerScaleForHeight(height, width)
  : Math.max(0.5, Math.min(1.0, Number(upscaleScaleArg) || 1.0));
const uiEnabled = option('ui', 'on') !== 'off';
const expandedUiInit =
  process.argv.includes('--expanded-ui') || option('expanded-ui', 'false') === 'true';
const initialTabInit = option('tab', 'scene');
const initialPresetInit = option('preset', '');
const initialCameraViewInit = option('camera', '');
const autoExposureInit = option('auto-exposure', 'on') !== 'off';
const initialEv = Number(option('ev', '0')) || 0;
const initialOrbit = process.argv.includes('--orbit') || option('orbit', 'off') === 'on';
const initialSunCycle = process.argv.includes('--sun-cycle') || option('sun-cycle', 'off') === 'on';
const SUN_CYCLE_SECONDS = 20;
const SUN_PRESETS = [
  { name: 'Noon', phase: 1.07, elevDeg: 63.8, azimDeg: 66.0, dir: [0.45, -1.0, -0.2] },
  { name: 'Afternoon', phase: 2.55, elevDeg: 58.6, azimDeg: -21.2 },
  { name: 'Golden', phase: 3.65, elevDeg: 16.7, azimDeg: -102.7 },
  { name: 'Sunset', phase: 4.08, elevDeg: 1.8, azimDeg: -133.1 },
  { name: 'Midnight', phase: 5.03, elevDeg: -9.4, azimDeg: -186.4 },
  { name: 'Dawn', phase: 5.76, elevDeg: 5.4, azimDeg: -209.9 },
];

function sunPoseAtPhase(phase) {
  const twoPi = Math.PI * 2;
  const wrapped = ((phase % twoPi) + twoPi) % twoPi;
  const elevDeg = 31 + 41 * Math.sin(wrapped - 0.15);
  const azimDeg = -65 + 150 * Math.cos(wrapped * 0.5);
  const er = (elevDeg * Math.PI) / 180;
  const ar = (azimDeg * Math.PI) / 180;
  const c = Math.cos(er);
  return {
    phase: wrapped,
    elevDeg,
    azimDeg,
    dir: [-Math.sin(ar) * c, -Math.sin(er), -Math.cos(ar) * c],
  };
}

function sunLabelForElev(elevDeg, presetName) {
  if (presetName) return presetName;
  if (elevDeg < -2) return 'Night';
  if (elevDeg < 8) return 'Twilight';
  if (elevDeg < 28) return 'Golden';
  return 'Day';
}
const raysPerProbe = /** @type {1 | 2 | 3 | 4} */ (
  Math.min(4, Math.max(1, Number(option('rays-per-probe', '2')) | 0))
);
const addonPath = option('addon', '') || undefined;
const outDir = resolve(
  option('out', resolve(tmpdir(), `forgeax-sponza-kernel-${process.pid}-${Date.now()}`)),
);
const screenshotName = option('screenshot-name', 'sponza-kernel-hwrt.png');
const debugViewArg = option('debug-view', 'lit');
if (!isViewportOutputMode(debugViewArg)) {
  throw new RangeError(
    `Unsupported --debug-view=${debugViewArg}; expected one of: ${VIEWPORT_OUTPUT_MODES.join(', ')}`,
  );
}
const initialDebugView = debugViewArg;
const rhiCaptureArg = option('rhi-capture', '');
const rhiCapturePath = rhiCaptureArg ? resolve(rhiCaptureArg) : null;

const UPSCALE_SCALE_STEPS = [1.0, 0.75, 0.5];
const CURATED_DEBUG_VIEWS = [
  'lit',
  'indirect-gi',
  'reflections',
  'surface-cache',
  'surface-cache-card-placement',
  'surface-cache-cards-3d',
  'surface-cache-atlas',
  'screen-probes',
  'radiance-cache',
  'radiance-cache-surface',
  'radiance-cache-atlas',
  'gi-history',
  'velocity',
  'base-color',
  'world-normal',
  'roughness',
  'depth',
  'overview',
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx] ?? 0;
}

function writeRgbaPng(filePath, w, h, pixels, bgra = false) {
  const png = new PNG({ width: w, height: h });
  const src = Buffer.from(
    pixels.buffer,
    pixels.byteOffset,
    Math.min(pixels.byteLength, png.data.length),
  );
  src.copy(png.data);
  if (bgra) {
    for (let i = 0; i < png.data.length; i += 4) {
      const b = png.data[i];
      png.data[i] = png.data[i + 2];
      png.data[i + 2] = b;
    }
  }
  return writeFile(filePath, PNG.sync.write(png));
}

function formatPoseText(pose) {
  const f = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00');
  const o = pose.origin;
  const t = pose.target;
  return `Cam (${f(o[0])}, ${f(o[1])}, ${f(o[2])}) -> (${f(t[0])}, ${f(t[1])}, ${f(t[2])})`;
}

function applyCameraExposure(world, cameraEntity, state) {
  const exp = exposureForControls(state.automaticExposure, state.exposureEv, true);
  if (exp.kind === 'manual') {
    world
      .set(cameraEntity, CameraComponent, {
        exposureMode: CAMERA_EXPOSURE_MODE_MANUAL,
        exposure: exp.multiplier,
        tonemap: TONEMAP_FILMIC,
      })
      .unwrap();
    return;
  }
  world
    .set(cameraEntity, CameraComponent, {
      exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
      exposure: exp.fallback,
      compensationEv: exp.compensationEv,
      // Cover sunlit noon through twilight/sunrise while keeping pitch-dark midnight genuinely dark.
      minBrightness: -6.0,
      maxBrightness: 9.0,
      rates: [3.0, 2.0],
      tonemap: TONEMAP_FILMIC,
    })
    .unwrap();
}

function syncDynamicGiParams(dynamicGiHandle, state) {
  if (!dynamicGiHandle) return;
  const giActive = state.mode !== 'off';
  dynamicGiHandle.setParams({
    giEnabled: giActive,
    reflectionsEnabled: state.reflections,
    mode: state.mode,
    lightingMode: state.lightingMode,
    surfaceCacheMaxCapturesPerFrame: state.scMaxCaptures,
    farFieldEnabled: state.farFieldEnabled,
  });
}

function setupKernelAndHost(SPONZA) {
  if (!isNativeRenderKernelAvailable(addonPath)) {
    throw new Error(
      'Native render-kernel addon not found. Build with: node packages/render-kernel/scripts/build-native-addon.mjs --release',
    );
  }
  const kernelRes = createNativeRenderKernel({
    maxInFlight: 2,
    ...(addonPath === undefined ? {} : { addonPath }),
    ...(headless
      ? {}
      : { window: { title: 'ForgeaX Sponza — Native RenderKernel HWRT', width, height } }),
  });
  if (!kernelRes.ok) {
    throw new Error(`createNativeRenderKernel failed: ${kernelRes.error.message}`);
  }
  const kernel = kernelRes.value;
  const initStats = kernel.getThreadStats().unwrap();
  console.log(
    `[sponza-kernel] adapter="${initStats.adapterName}" backend=${initStats.backendName} rayQuery=${initStats.rayQuery === true} maxTlas=${initStats.maxTlasInstanceCount ?? 0}`,
  );
  const outputFormat = headless ? 'rgba8unorm' : (initStats.surfaceFormat ?? 'bgra8unorm');
  const hostRes = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dPlugin()],
    targetCapabilities: ['webgpu', 'ray-query'],
    headless,
    shadowMapSize: 2048,
    hdrFormat: 'rgba16float',
    outputFormat,
    uiOverlayAlphaMode: 'premultiplied',
    defaultAmbientColor: [0, 0, 0],
    autoSyncAssets: true,
    autoSyncEcsFeatures: true,
    water: kernelWater,
  });
  if (!hostRes.ok) {
    kernel.dispose();
    throw new Error(`KernelRenderHost.create failed: ${hostRes.error.message}`);
  }
  const host = hostRes.value;
  // Physical sky atmosphere defaults, coupled automatically to Sponza's primary DirectionalLight.
  const skyRes = host.enableAtmosphereSky();
  if (!skyRes.ok) {
    console.warn(`[sponza-kernel] atmosphere sky unavailable: ${skyRes.error.message}`);
  }
  const dynamicGiHandle = enableDynamicGiIfSupported(host, initStats, SPONZA);
  // Register temporal upscaler before AutoExposure in 'before-post' so GPU histogram meters full-res upscaled HDR.
  const upscalerRes = host.enableTemporalUpscaler({
    renderScale: upscaleScaleInit,
    historySamples: 16,
    varianceGamma: 1.35,
    exposureHint: 1.0,
  });
  if (!upscalerRes.ok) {
    console.warn(`[sponza-kernel] TemporalUpscaler unavailable: ${upscalerRes.error.message}`);
  }
  const autoExpRes = host.enableAutoExposure();
  if (!autoExpRes.ok) {
    console.warn(`[sponza-kernel] AutoExposure unavailable: ${autoExpRes.error.message}`);
  }
  if (initialDebugView !== 'lit') {
    host.setViewportOutputMode(initialDebugView);
    console.log(`[sponza-kernel] viewportOutput=${initialDebugView}`);
  }
  return {
    kernel,
    host,
    initStats,
    outputIsBgra: outputFormat.startsWith('bgra'),
    dynamicGiHandle,
    upscalerHandle: upscalerRes.ok ? upscalerRes.value : null,
    autoExpHandle: autoExpRes.ok ? autoExpRes.value : null,
  };
}

function enableDynamicGiIfSupported(host, initStats, SPONZA) {
  if (initStats.rayQuery !== true) {
    console.warn(
      '[sponza-kernel] GPU device did not expose EXPERIMENTAL_RAY_QUERY; running raster-only fallback',
    );
    return null;
  }
  const dynamicGiRes = host.enableDynamicGi({
    giEnabled: initialMode !== 'off',
    reflectionsEnabled: reflectionsInit,
    mode: initialMode,
    lightingMode: lightingModeInit,
    surfaceCacheAtlasSize: scAtlasSizeInit,
    surfaceCacheMaxCapturesPerFrame: scMaxCapturesInit,
    farFieldEnabled: farFieldInit,
    giIntensity: 0.85,
    reflectionsIntensity: 1.0,
    aoRadius: 0.55,
    aoIntensity: 0.6,
    maxDistance: 60.0,
  });
  if (!dynamicGiRes.ok) {
    throw new Error(`enableDynamicGi failed: ${dynamicGiRes.error.message}`);
  }
  return dynamicGiRes.value;
}

async function setupSponzaWorld(state, shaderManifestUrl, onAssetsLoaded) {
  const assets = await createPublicationAssets({ shaderManifestUrl });
  const world = new World({ assets });
  const cameraEntity = await gi.spawnSponza(world, assets, dist, onAssetsLoaded);
  world.spawn({ component: Atmosphere, data: {} }).unwrap();
  let sunEntity = null;
  world
    .query({ read: [DirectionalLight] })
    .unwrap()
    .forEach((row) => {
      if (sunEntity === null) sunEntity = row.entity;
      world
        .set(row.entity, DirectionalLight, {
          castShadow: state.lightShadows,
          cascadeCount: 4,
          shadowDistance: 45,
          mapSize: 2048,
          splitLambda: 0.65,
          contactShadowLength: 0.15,
          indirectLightingIntensity: state.indirectIntensity,
        })
        .unwrap();
    });
  let hasSky = false;
  world
    .query({ read: [Skylight] })
    .unwrap()
    .forEach((row) => {
      hasSky = true;
      world.set(row.entity, Skylight, { color: [1, 1, 1], intensity: 1.0 }).unwrap();
    });
  if (!hasSky) {
    world.spawn({ component: Skylight, data: { color: [1, 1, 1], intensity: 1.0 } }).unwrap();
  }
  world.set(cameraEntity, CameraComponent, { aspect: state.curWidth / state.curHeight }).unwrap();
  applyCameraExposure(world, cameraEntity, state);
  return { world, assets, cameraEntity, sunEntity };
}

function extraCommandForKey(code) {
  if (code === 'Tab') return 'toggle-controls-panel';
  if (code === 'KeyM') return 'toggle-vsm';
  const giCmd = giCommandForKey(code);
  if (giCmd) return giCmd;
  const r1 = round1CommandForKey(code);
  if (r1) return r1;
  if (code === 'KeyT') return 'cycle-upscale';
  if (code === 'KeyC') return 'toggle-orbit';
  if (code === 'KeyU') return 'toggle-sun-cycle';
  if (code === 'KeyN') return 'cycle-sun-preset';
  if (code === 'Comma') return 'sun-step-prev';
  if (code === 'Period') return 'sun-step-next';
  if (code === 'KeyP' || code === 'F9') return 'capture-case';
  return undefined;
}

function setDebugView(host, state, debugUi, nextMode) {
  state.debugView = nextMode;
  host.setViewportOutputMode(nextMode);
  debugUi?.showToast(`View: ${nextMode}`, 2200);
  console.log(`[sponza-kernel] viewportOutput=${nextMode}`);
}

function cycleDebugView(host, state, debugUi, delta) {
  const idx = CURATED_DEBUG_VIEWS.indexOf(state.debugView);
  const nextIdx =
    idx < 0
      ? delta >= 0
        ? 0
        : CURATED_DEBUG_VIEWS.length - 1
      : (idx + delta + CURATED_DEBUG_VIEWS.length) % CURATED_DEBUG_VIEWS.length;
  setDebugView(host, state, debugUi, CURATED_DEBUG_VIEWS[nextIdx] ?? 'lit');
}

function triggerInteractiveRhiCapture(kernel, state, debugUi) {
  if (state.rhiCaptureBusy) return;
  const outputPath = join(outDir, `capture-f${state.frameIndex}.rhitape`);
  state.rhiCaptureBusy = true;
  state.rhiCaptureStatus = 'RHI capturing…';
  void kernel
    .captureRhiFrame({ frames: 1, outputPath })
    .then((res) => {
      state.rhiCaptureBusy = false;
      if (!res.ok) {
        state.rhiCaptureStatus = 'RHI capture failed';
        debugUi?.showToast(`RHI capture failed: ${res.error.message}`);
        console.warn(`[sponza-kernel] F12 rhi capture failed: ${res.error.message}`);
        return;
      }
      const val = res.value;
      const savedPath = val.kind === 'rhi-tape' ? val.path : outputPath;
      const byteCount = val.kind === 'rhi-tape' ? val.bytes : val.bytes.byteLength;
      const shortDigest = val.digest.slice(0, 19);
      state.rhiCaptureStatus = `RHI ${basename(savedPath)} (${shortDigest})`;
      debugUi?.showToast(
        `RHI Tape: ${basename(savedPath)} (${(byteCount / 1024).toFixed(1)} KiB · ${shortDigest})`,
      );
      console.log(
        `[sponza-kernel] captured F12 rhitape: path=${savedPath} bytes=${byteCount} digest=${val.digest}`,
      );
    })
    .catch((err) => {
      state.rhiCaptureBusy = false;
      state.rhiCaptureStatus = 'RHI capture failed';
      const msg = err?.message ?? String(err);
      debugUi?.showToast(`RHI capture failed: ${msg}`);
      console.warn(`[sponza-kernel] F12 rhi capture error: ${msg}`);
    });
}

function applyDebugCommand(cmd, ctx) {
  const { kernel, host, debugUi, state } = ctx;
  if (cmd === 'cycle-debug-view') {
    cycleDebugView(host, state, debugUi, 1);
    return true;
  }
  if (cmd === 'cycle-debug-view-prev') {
    cycleDebugView(host, state, debugUi, -1);
    return true;
  }
  if (cmd === 'reset-debug-view') {
    setDebugView(host, state, debugUi, 'lit');
    return true;
  }
  if (cmd === 'capture-rhi-frame') {
    triggerInteractiveRhiCapture(kernel, state, debugUi);
    return true;
  }
  return false;
}

function applySunPose(world, sunEntity, state) {
  if (sunEntity === null) return;
  const preset = state.sunPresetIdx >= 0 ? SUN_PRESETS[state.sunPresetIdx] : undefined;
  const pose = preset?.dir
    ? { phase: preset.phase, elevDeg: preset.elevDeg, azimDeg: preset.azimDeg, dir: preset.dir }
    : sunPoseAtPhase(state.sunPhase);
  state.sunElevDeg = pose.elevDeg;
  state.sunLabel = sunLabelForElev(pose.elevDeg, preset?.name);
  world.set(sunEntity, DirectionalLight, { direction: pose.dir }).unwrap();
}

const SUN_DIRECT_PRESETS = {
  'sun-preset-noon': 0,
  'sun-preset-golden': 2,
  'sun-preset-sunset': 3,
  'sun-preset-night': 4,
};

function applySunPresetIndex(idx, ctx, showToast = true) {
  const { world, sunEntity, debugUi, state } = ctx;
  state.sunCycle = false;
  state.sunPresetIdx = idx;
  const preset = SUN_PRESETS[idx];
  state.sunPhase = preset.phase;
  applySunPose(world, sunEntity, state);
  if (showToast) {
    debugUi?.showToast(
      `Time: ${preset.name} (${preset.elevDeg >= 0 ? '+' : ''}${preset.elevDeg.toFixed(1)}°)`,
      2200,
    );
  }
}

function applySunCommand(cmd, ctx) {
  const { world, sunEntity, debugUi, state } = ctx;
  if (cmd in SUN_DIRECT_PRESETS) {
    applySunPresetIndex(SUN_DIRECT_PRESETS[cmd], ctx, true);
    return true;
  }
  if (cmd === 'toggle-sun-cycle') {
    state.sunCycle = !state.sunCycle;
    if (state.sunCycle) state.sunPresetIdx = -1;
    debugUi?.showToast(
      state.sunCycle ? 'Sun Cycle ON (U to pause)' : 'Sun Cycle PAUSED',
      2400,
    );
    return true;
  }
  if (cmd === 'cycle-sun-preset') {
    applySunPresetIndex((state.sunPresetIdx + 1) % SUN_PRESETS.length, ctx, true);
    return true;
  }
  if (cmd === 'sun-step-prev' || cmd === 'sun-step-next') {
    state.sunCycle = false;
    state.sunPresetIdx = -1;
    state.sunPhase += (cmd === 'sun-step-next' ? 1 : -1) * (Math.PI / 18);
    applySunPose(world, sunEntity, state);
    return true;
  }
  return false;
}

function applyExposureCommand(cmd, ctx) {
  const { world, cameraEntity, autoExpHandle, state } = ctx;
  if (cmd === 'toggle-exposure') {
    state.automaticExposure = !state.automaticExposure;
    applyCameraExposure(world, cameraEntity, state);
    autoExpHandle?.resetHistory();
    return true;
  }
  if (cmd === 'exposure-down' || cmd === 'exposure-up') {
    const delta = cmd === 'exposure-up' ? 0.5 : -0.5;
    state.exposureEv = Math.max(-8, Math.min(8, state.exposureEv + delta));
    applyCameraExposure(world, cameraEntity, state);
    return true;
  }
  return false;
}

const ROUND1_SINGLE_COMMANDS = {
  'toggle-r1-water': ['r1Water', 'Water SLW Reflections', 'setWater'],
  'toggle-r1-glass': ['r1Glass', 'Glass Front-Layer Reflections', 'setGlass'],
  'toggle-r1-clearcoat': ['r1Clearcoat', 'ClearCoat Dual-Lobe', 'setClearcoat'],
  'toggle-r1-fog': ['r1Fog', 'Volumetric Fog Dynamic GI', 'setFog'],
  'toggle-r1-ies-light': ['r1IesLight', 'IES + Light Function Gobo', 'setIesLight'],
};

function applyRound1Command(cmd, ctx) {
  const { debugUi, state, round1 } = ctx;
  const entry = ROUND1_SINGLE_COMMANDS[cmd];
  if (entry) {
    const [key, label, method] = entry;
    state[key] = !state[key];
    debugUi?.showToast(`${label}: ${state[key] ? 'ON' : 'OFF'}`, 2400);
    void round1[method](state[key]).catch((err) => {
      console.warn(`[sponza-kernel] ${label} toggle failed:`, err?.message ?? err);
      debugUi?.showToast(`${label} failed: ${err?.message ?? err}`, 3200);
    });
    return true;
  }
  if (cmd === 'toggle-r1-all') {
    const next = !(
      state.r1Water &&
      state.r1Glass &&
      state.r1Clearcoat &&
      state.r1Fog &&
      state.r1IesLight
    );
    state.r1Water = next;
    state.r1Glass = next;
    state.r1Clearcoat = next;
    state.r1Fog = next;
    state.r1IesLight = next;
    debugUi?.showToast(
      `Round-1 Showcase (Water/Glass/ClearCoat/Fog/IES): ${next ? 'ALL ON' : 'ALL OFF'}`,
      2600,
    );
    void round1.setAll(next).catch((err) => {
      console.warn('[sponza-kernel] round1 toggle failed:', err?.message ?? err);
    });
    return true;
  }
  return false;
}

function setShadowMode(nextMode, ctx) {
  const { world, sunEntity, orbs, upscalerHandle, debugUi, state } = ctx;
  state.shadowMode = nextMode;
  state.lightShadows = nextMode !== 'off';
  if (nextMode !== 'off') state.lastActiveShadowMode = nextMode;
  if (sunEntity !== null) {
    world.set(sunEntity, DirectionalLight, { castShadow: state.lightShadows }).unwrap();
  }
  orbs.setCastShadow(state.lightShadows);
  upscalerHandle?.resetHistory();
  const label =
    nextMode === 'vsm'
      ? 'Shadows: VSM (Virtual Shadow Maps)'
      : nextMode === 'csm'
        ? 'Shadows: CSM (Cascaded Shadow Maps)'
        : 'Shadows: OFF';
  debugUi?.showToast(label, 2400);
}

function setCameraViewpoint(viewpoint, ctx) {
  const { upscalerHandle, autoExpHandle, debugUi, state } = ctx;
  state.cameraViewId = viewpoint.id;
  state.roam = createRoamCamera(viewpoint.pose);
  state.autoOrbit = false;
  upscalerHandle?.resetHistory();
  autoExpHandle?.resetHistory();
  debugUi?.showToast(`View: ${viewpoint.label}`, 2000);
}

function applyScenePreset(presetKey, ctx) {
  const preset = SPONZA_SCENE_PRESETS[presetKey];
  if (!preset) return false;
  const { dynamicGiHandle, orbs, round1, debugUi, state } = ctx;
  state.r1Water = preset.water;
  state.r1Glass = preset.glass;
  state.r1Clearcoat = preset.clearcoat;
  state.r1Fog = preset.fog;
  state.r1IesLight = preset.iesLight;
  state.orbMode = preset.orbMode;
  if (state.mode === 'off') state.mode = 'screen-probe';
  state.reflections = true;
  syncDynamicGiParams(dynamicGiHandle, state);
  applySunPresetIndex(preset.sunPresetIdx, ctx, false);
  debugUi?.showToast(`${preset.label}: ${preset.description}`, 3000);
  void round1
    .syncState({
      water: state.r1Water,
      glass: state.r1Glass,
      clearcoat: state.r1Clearcoat,
      fog: state.r1Fog,
      iesLight: state.r1IesLight,
    })
    .catch((err) => {
      console.warn(`[sponza-kernel] preset ${preset.id} round1 sync failed:`, err?.message ?? err);
    });
  void orbs.setMode(state.orbMode).catch((err) => {
    console.warn(`[sponza-kernel] preset ${preset.id} orbs sync failed:`, err?.message ?? err);
  });
  return true;
}

const DIRECT_LIGHTING_MODES = {
  'lighting-surface-cache': 'surface-cache',
  'lighting-hit-refl': 'hit-lighting-for-reflections',
  'lighting-hit-full': 'hit-lighting',
};

const DIRECT_UPSCALE_SCALES = {
  'upscale-50': 0.5,
  'upscale-75': 0.75,
  'upscale-100': 1.0,
};

function applyPresetAndDirectCommand(cmd, ctx) {
  const { dynamicGiHandle, upscalerHandle, debugUi, state } = ctx;
  if (cmd === 'toggle-controls-panel') {
    debugUi?.toggleExpanded();
    return true;
  }
  if (cmd.startsWith('preset-')) {
    return applyScenePreset(cmd.slice('preset-'.length), ctx);
  }
  if (cmd === 'cycle-camera-view') {
    setCameraViewpoint(nextCameraViewpoint(state.cameraViewId), ctx);
    return true;
  }
  if (cmd.startsWith('cam-')) {
    setCameraViewpoint(cameraViewpointById(cmd.slice('cam-'.length)), ctx);
    return true;
  }
  if (cmd in DIRECT_LIGHTING_MODES) {
    state.lightingMode = DIRECT_LIGHTING_MODES[cmd];
    syncDynamicGiParams(dynamicGiHandle, state);
    debugUi?.showToast(`Lighting Mode: ${state.lightingMode}`, 2200);
    return true;
  }
  if (cmd === 'path-deferred' || cmd === 'path-forward') {
    const nextPath = cmd === 'path-deferred' ? 'deferred' : 'forward';
    if (state.renderPath !== nextPath) {
      state.renderPath = nextPath;
      upscalerHandle?.resetHistory();
    }
    debugUi?.showToast(`Render Path: ${nextPath}`, 2200);
    return true;
  }
  if (cmd in DIRECT_UPSCALE_SCALES) {
    state.upscaleAuto = false;
    state.upscaleScale = DIRECT_UPSCALE_SCALES[cmd];
    upscalerHandle?.setRenderScale(state.upscaleScale);
    debugUi?.showToast(`Temporal Upscaling: ${Math.round(state.upscaleScale * 100)}%`, 2000);
    return true;
  }
  if (cmd === 'shadow-off' || cmd === 'shadow-csm' || cmd === 'shadow-vsm') {
    setShadowMode(cmd.slice('shadow-'.length), ctx);
    return true;
  }
  if (cmd === 'toggle-vsm') {
    setShadowMode(state.shadowMode === 'vsm' ? 'csm' : 'vsm', ctx);
    return true;
  }
  return false;
}

function applyGiQualityCommand(cmd, ctx) {
  if (applyPresetAndDirectCommand(cmd, ctx)) return true;
  if (applyRound1Command(cmd, ctx)) return true;
  const { world, sunEntity, dynamicGiHandle, upscalerHandle, orbs, debugUi, state } = ctx;
  if (cmd === 'cycle-lighting-mode') {
    state.lightingMode = cycleListValue(GI_LIGHTING_MODES, state.lightingMode);
    syncDynamicGiParams(dynamicGiHandle, state);
    debugUi?.showToast(`Lighting Mode: ${state.lightingMode}`, 2400);
    return true;
  }
  if (cmd === 'toggle-render-path') {
    state.renderPath = state.renderPath === 'deferred' ? 'forward' : 'deferred';
    upscalerHandle?.resetHistory();
    debugUi?.showToast(`Render Path: ${state.renderPath}`, 2400);
    return true;
  }
  if (cmd === 'cycle-orbs') {
    state.orbMode = cycleListValue(GI_ORB_MODES, state.orbMode);
    const label =
      state.orbMode === 'moving'
        ? 'Orbs: Moving (3 shadowed lights + blend spheres)'
        : state.orbMode === 'paused'
          ? 'Orbs: Paused'
          : 'Orbs: OFF (Unmodified Sponza)';
    debugUi?.showToast(label, 2600);
    void orbs.setMode(state.orbMode).catch((err) => {
      console.warn('[sponza-kernel] orb toggle failed:', err?.message ?? err);
      debugUi?.showToast(`Orbs failed: ${err?.message ?? err}`, 3200);
    });
    return true;
  }
  if (cmd === 'toggle-light-shadows') {
    const next = state.shadowMode === 'off' ? (state.lastActiveShadowMode ?? 'csm') : 'off';
    setShadowMode(next, ctx);
    return true;
  }
  if (cmd === 'cycle-indirect-intensity') {
    state.indirectIntensity = cycleListValue(GI_INDIRECT_STEPS, state.indirectIntensity);
    if (sunEntity !== null) {
      world
        .set(sunEntity, DirectionalLight, { indirectLightingIntensity: state.indirectIntensity })
        .unwrap();
    }
    orbs.setIndirectIntensity(state.indirectIntensity);
    debugUi?.showToast(`Per-Light Indirect Intensity: ${state.indirectIntensity.toFixed(1)}x`, 2400);
    return true;
  }
  if (cmd === 'toggle-sc-budget') {
    state.scMaxCaptures = cycleListValue(GI_SC_BUDGET_STEPS, state.scMaxCaptures);
    syncDynamicGiParams(dynamicGiHandle, state);
    debugUi?.showToast(`Surface Cache Capture Budget: ${state.scMaxCaptures} cards/frame`, 2400);
    return true;
  }
  if (cmd === 'toggle-far-field') {
    state.farFieldEnabled = !state.farFieldEnabled;
    syncDynamicGiParams(dynamicGiHandle, state);
    debugUi?.showToast(`Far Field RT Trace: ${state.farFieldEnabled ? 'ON' : 'OFF'}`, 2400);
    return true;
  }
  return false;
}

function applyCommand(cmd, ctx) {
  const { kernel, dynamicGiHandle, upscalerHandle, autoExpHandle, state, defaultCamera } = ctx;
  if (
    !cmd ||
    applyDebugCommand(cmd, ctx) ||
    applySunCommand(cmd, ctx) ||
    applyExposureCommand(cmd, ctx) ||
    applyGiQualityCommand(cmd, ctx)
  ) {
    return;
  }
  if (cmd === 'off' || cmd === 'irradiance-field' || cmd === 'screen-probe') {
    state.mode = cmd;
    syncDynamicGiParams(dynamicGiHandle, state);
  } else if (cmd === 'toggle-reflections') {
    state.reflections = !state.reflections;
    syncDynamicGiParams(dynamicGiHandle, state);
  } else if (cmd === 'cycle-upscale') {
    state.upscaleAuto = false;
    const curIdx = UPSCALE_SCALE_STEPS.findIndex((s) => Math.abs(s - state.upscaleScale) < 0.05);
    const next = UPSCALE_SCALE_STEPS[(curIdx + 1) % UPSCALE_SCALE_STEPS.length] ?? 1.0;
    state.upscaleScale = next;
    upscalerHandle?.setRenderScale(next);
  } else if (cmd === 'reset-camera') {
    state.roam = createRoamCamera(defaultCamera);
    state.autoOrbit = false;
    upscalerHandle?.resetHistory();
    autoExpHandle?.resetHistory();
  } else if (cmd === 'toggle-orbit') {
    state.autoOrbit = !state.autoOrbit;
    if (state.autoOrbit) state.orbitDeltaSmoother.reset();
  } else if (cmd === 'toggle-fullscreen' && !headless) {
    const nextFs = !state.fullscreen;
    kernel.flush();
    const res = kernel.setFullscreen(nextFs);
    if (res.ok) state.fullscreen = nextFs;
  } else if (cmd === 'capture-case') {
    state.pendingCaptureCase = true;
  }
}

function syncAutoUpscaleForResolution(state, upscalerHandle, debugUi) {
  if (!state.upscaleAuto) return;
  const nextScale = recommendedUpscalerScaleForHeight(state.curHeight, state.curWidth);
  if (Math.abs(nextScale - state.upscaleScale) < 0.01) return;
  state.upscaleScale = nextScale;
  upscalerHandle?.setRenderScale(nextScale);
  debugUi?.showToast(
    `Auto Upscale: ${Math.round(nextScale * 100)}% (${state.curWidth}x${state.curHeight})`,
    2200,
  );
}

function processInteractiveWindowEvents(ctx) {
  const { kernel, world, cameraEntity, upscalerHandle, debugUi, state } = ctx;
  kernel.requestRedraw();
  const eventsRes = kernel.pollWindowEvents();
  const events = eventsRes.ok ? eventsRes.value : [];
  let look = { x: 0, y: 0 };
  if (debugUi) {
    look = consumeNativePointerEvents(state.pointer, events, debugUi.ui.input, state.scaleFactor);
  }
  const consumed = consumeNativeWindowEvents(state.heldKeys, events, (event) => {
    if (event.kind === 'resized' && event.width && event.height) {
      state.curWidth = Math.max(64, event.width);
      state.curHeight = Math.max(64, event.height);
      world
        .set(cameraEntity, CameraComponent, { aspect: state.curWidth / state.curHeight })
        .unwrap();
      debugUi?.resize(state.curWidth, state.curHeight, state.scaleFactor);
      syncAutoUpscaleForResolution(state, upscalerHandle, debugUi);
    } else if (event.kind === 'scale-changed' && Number.isFinite(event.scaleFactor)) {
      state.scaleFactor = Math.max(0.5, event.scaleFactor);
      debugUi?.resize(state.curWidth, state.curHeight, state.scaleFactor);
    }
  });
  if (consumed.closeRequested || consumed.pressed.includes('Escape')) {
    return { alive: false, look };
  }
  const shiftHeld = state.heldKeys.has('ShiftLeft') || state.heldKeys.has('ShiftRight');
  for (const key of consumed.pressed) {
    const cmd = commandForKey(key, { shiftKey: shiftHeld }) ?? extraCommandForKey(key);
    if (cmd) state.pendingCommands.push(cmd);
  }
  return { alive: true, look };
}

function paintDebugUiOverlay(debugUi, host, state, nowMs) {
  const painted = debugUi.paint(nowMs);
  if (painted && painted.byteLength === state.curWidth * state.curHeight * 4) {
    host.setUiOverlayRgba(state.curWidth, state.curHeight, painted);
  }
}

function updateAndPaintHud(debugUi, host, autoExpHandle, state, pose, nowMs, startup) {
  if (!debugUi) return;
  if (startup?.loading) {
    debugUi.updateStartup(startup.snapshot());
    paintDebugUiOverlay(debugUi, host, state, nowMs);
    return;
  }
  const expInspect = autoExpHandle?.inspect();
  debugUi.update(
    {
      mode: state.mode,
      lightingMode: state.lightingMode,
      renderPath: state.renderPath,
      orbMode: state.orbMode,
      shadowMode: state.shadowMode,
      lightShadows: state.lightShadows,
      indirectIntensity: state.indirectIntensity,
      scMaxCaptures: state.scMaxCaptures,
      farFieldEnabled: state.farFieldEnabled,
      r1Water: state.r1Water,
      r1Glass: state.r1Glass,
      r1Clearcoat: state.r1Clearcoat,
      r1Fog: state.r1Fog,
      r1IesLight: state.r1IesLight,
      cameraViewId: state.cameraViewId,
      debugView: state.debugView,
      rhiCaptureBusy: state.rhiCaptureBusy,
      rhiCaptureStatus: state.rhiCaptureStatus,
      rayQuerySupported: state.rayQuerySupported,
      reflections: state.reflections,
      automaticExposure: state.automaticExposure,
      exposureEv: state.exposureEv,
      exposureState: expInspect
        ? `${expInspect.mode} (${expInspect.compensationEv >= 0 ? '+' : ''}${expInspect.compensationEv.toFixed(1)} EV)`
        : 'manual',
      fullscreen: state.fullscreen,
      autoOrbit: state.autoOrbit,
      sunCycle: state.sunCycle,
      sunElevDeg: state.sunElevDeg,
      sunLabel: state.sunLabel,
      upscalePercent: Math.round(state.upscaleScale * 100),
      fps: state.displayFps,
      maxGapMs: state.displayMaxGapMs,
      width: state.curWidth,
      height: state.curHeight,
      poseText: formatPoseText(pose),
    },
    nowMs,
  );
  paintDebugUiOverlay(debugUi, host, state, nowMs);
}

async function saveCaptureCase(rb, state, pose, debugUi, bgra) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const caseDir = resolve(outDir, `case-${stamp}`);
  await mkdir(caseDir, { recursive: true });
  await writeRgbaPng(resolve(caseDir, 'screenshot.png'), rb.width, rb.height, rb.pixels, bgra);
  const meta = {
    capturedAt: new Date().toISOString(),
    renderer: 'render-kernel-hwrt',
    width: rb.width,
    height: rb.height,
    upscaleScale: state.upscaleScale,
    mode: state.mode,
    lightingMode: state.lightingMode,
    renderPath: state.renderPath,
    orbMode: state.orbMode,
    lightShadows: state.lightShadows,
    indirectIntensity: state.indirectIntensity,
    scMaxCaptures: state.scMaxCaptures,
    farFieldEnabled: state.farFieldEnabled,
    r1Water: state.r1Water,
    r1Glass: state.r1Glass,
    r1Clearcoat: state.r1Clearcoat,
    r1Fog: state.r1Fog,
    r1IesLight: state.r1IesLight,
    debugView: state.debugView,
    reflections: state.reflections,
    automaticExposure: state.automaticExposure,
    exposureEv: state.exposureEv,
    camera: pose,
  };
  await writeFile(resolve(caseDir, 'case.json'), `${JSON.stringify(meta, null, 2)}\n`);
  debugUi?.showToast(`Captured ${rb.width}×${rb.height} case -> ${caseDir}`);
  console.log(`[sponza-kernel] captured F9 case: ${caseDir}`);
}

function buildSummary(finalStats, frameTimesMs, totalStartMs, state, readbackSaved, rhiCapture) {
  const sorted = [...frameTimesMs].sort((a, b) => a - b);
  const medianMs = percentile(sorted, 0.5);
  const p95Ms = percentile(sorted, 0.95);
  const maxGapMs = sorted.length > 0 ? sorted[sorted.length - 1] : 0;
  const fps = medianMs > 0 ? 1000 / medianMs : 0;
  return {
    renderer: 'render-kernel-hwrt',
    headless,
    width: state.curWidth,
    height: state.curHeight,
    upscaleScale: state.upscaleScale,
    upscalePercent: Math.round(state.upscaleScale * 100),
    tonemap: 'filmic',
    autoExposure: state.automaticExposure ? 'histogram-eye-adaptation' : 'manual',
    exposureEv: state.exposureEv,
    uiEnabled,
    framesCompleted: finalStats.completedFrames,
    warmupFrames,
    measuredFrames: frameTimesMs.length,
    totalWallMs: Number((performance.now() - totalStartMs).toFixed(2)),
    medianFrameMs: Number(medianMs.toFixed(3)),
    p95FrameMs: Number(p95Ms.toFixed(3)),
    maxGapMs: Number(maxGapMs.toFixed(3)),
    fps: Number(fps.toFixed(2)),
    adapterName: finalStats.adapterName,
    backendName: finalStats.backendName,
    rayQuery: finalStats.rayQuery === true,
    mode: state.mode,
    lightingMode: state.lightingMode,
    renderPath: state.renderPath,
    orbMode: state.orbMode,
    lightShadows: state.lightShadows,
    indirectIntensity: state.indirectIntensity,
    scAtlasSize: scAtlasSizeInit,
    scMaxCaptures: state.scMaxCaptures,
    farFieldEnabled: state.farFieldEnabled,
    r1Water: state.r1Water,
    r1Glass: state.r1Glass,
    r1Clearcoat: state.r1Clearcoat,
    r1Fog: state.r1Fog,
    r1IesLight: state.r1IesLight,
    debugView: state.debugView,
    giEnabled: state.mode !== 'off',
    reflectionsEnabled: state.reflections,
    raysPerProbe,
    rtBlasCount: finalStats.rtBlasCount ?? 0,
    rtCompactedBlasCount: finalStats.rtCompactedBlasCount ?? 0,
    rtTlasInstanceCount: finalStats.rtTlasInstanceCount ?? 0,
    rtTriangleCount: finalStats.rtTriangleCount ?? 0,
    gpuMemoryMiB: Number(((finalStats.gpuMemoryBytes ?? 0) / (1024 * 1024)).toFixed(2)),
    screenshotSaved: readbackSaved,
    screenshotPath: readbackSaved ? resolve(outDir, screenshotName) : null,
    rhiCapture,
    outDir,
  };
}

async function finishHeadlessRhiCapture(capturePromise, outputPath) {
  if (!capturePromise) return null;
  const res = await capturePromise;
  if (!res.ok) {
    console.warn(`[sponza-kernel] headless rhi capture failed: ${res.error.message}`);
    return { ok: false, path: outputPath, error: res.error.message };
  }
  const val = res.value;
  if (val.kind === 'rhi-tape') {
    console.log(
      `[sponza-kernel] captured rhitape: path=${val.path} bytes=${val.bytes} digest=${val.digest}`,
    );
    return { ok: true, path: val.path, bytes: val.bytes, digest: val.digest };
  }
  await writeFile(outputPath, val.bytes);
  console.log(
    `[sponza-kernel] captured rhitape: path=${outputPath} bytes=${val.bytes.byteLength} digest=${val.digest}`,
  );
  return { ok: true, path: outputPath, bytes: val.bytes.byteLength, digest: val.digest };
}

async function initOptionalDebugUi(state, showStartupCover) {
  if (!uiEnabled) return null;
  try {
    const nativeRes = loadNativeUiDocumentBinding(addonPath);
    const ui = await createNativeSponzaKernelUi(
      {
        width: state.curWidth,
        height: state.curHeight,
        scaleFactor: state.scaleFactor,
        ...(nativeRes.ok ? { native: nativeRes.value } : {}),
      },
      (cmd) => state.pendingCommands.push(cmd),
      undefined,
      showStartupCover,
    );
    if (expandedUiInit) ui.setExpanded(true);
    if (initialTabInit && initialTabInit !== 'scene') ui.setActiveTab(initialTabInit);
    return ui;
  } catch (err) {
    console.warn(`[sponza-kernel] Blitz UI disabled: ${err?.message ?? err}`);
    return null;
  }
}

async function pumpStartupCoverWhileLoading(
  kernel,
  host,
  debugUi,
  upscalerHandle,
  state,
  startup,
  scenePromise,
) {
  if (!startup || !debugUi) return true;
  const loadingWorld = new World();
  const settled = scenePromise.then(
    () => true,
    () => true,
  );
  let coverIndex = 0;
  do {
    const eventsRes = kernel.pollWindowEvents ? kernel.pollWindowEvents() : { ok: false };
    const events = eventsRes.ok ? eventsRes.value : [];
    const consumed = consumeNativeWindowEvents(state.heldKeys, events, (event) => {
      if (event.kind === 'resized' && event.width && event.height) {
        state.curWidth = Math.max(64, event.width);
        state.curHeight = Math.max(64, event.height);
        debugUi.resize(state.curWidth, state.curHeight, state.scaleFactor);
        syncAutoUpscaleForResolution(state, upscalerHandle, debugUi);
      } else if (event.kind === 'scale-changed' && Number.isFinite(event.scaleFactor)) {
        state.scaleFactor = Math.max(0.5, event.scaleFactor);
        debugUi.resize(state.curWidth, state.curHeight, state.scaleFactor);
      }
    });
    if (consumed.closeRequested || consumed.pressed.includes('Escape')) {
      return false;
    }
    const nowMs = performance.now();
    debugUi.updateStartup(startup.snapshot());
    paintDebugUiOverlay(debugUi, host, state, nowMs);
    const res = host.renderWorld(loadingWorld, {
      width: state.curWidth,
      height: state.curHeight,
      deltaSeconds: 1 / 60,
      elapsedSeconds: coverIndex / 60,
      mrtGBuffer: false,
      renderScale: 1.0,
    });
    if (!res.ok) {
      throw new Error(`startup cover renderWorld failed: ${res.error.message}`);
    }
    coverIndex += 1;
  } while (!(await Promise.race([settled, delay(60, false)])));
  return true;
}

function observeStartupFrameReadiness(
  startup,
  debugUi,
  kernel,
  autoExpHandle,
  state,
  frameIndex,
  drawStartedMs,
) {
  if (!startup?.loading && state.startupGiReady) return;
  const statsRes = kernel.getThreadStats();
  const blasReady =
    state.mode === 'off' ||
    !state.rayQuerySupported ||
    (statsRes.ok &&
      (statsRes.value.rtBlasCount ?? 0) > 0 &&
      (statsRes.value.rtTlasInstanceCount ?? 0) > 0);
  const giReady = blasReady && frameIndex >= (state.mode === 'off' ? 1 : 6);
  if (giReady && !state.startupGiReady) {
    state.startupGiReady = true;
    autoExpHandle?.resetHistory();
  }
  if (!startup?.loading) return;
  startup.observeFrame(
    {
      presentationReady: frameIndex >= 1,
      qualified: giReady,
      gi: {
        active: giReady,
        state: giReady ? 'ready' : 'preparing',
      },
    },
    drawStartedMs,
    performance.now(),
  );
  if (!startup.loading) {
    debugUi?.updateStartup(startup.snapshot());
  }
}

async function handleFrameReadback(
  host,
  ticketId,
  wantFinal,
  wantCase,
  state,
  pose,
  debugUi,
  bgra,
) {
  if (ticketId === undefined) return false;
  const rb = await host.readbackTicket(ticketId);
  if (!rb.ok) return false;
  if (wantFinal) {
    await writeRgbaPng(
      resolve(outDir, screenshotName),
      rb.value.width,
      rb.value.height,
      rb.value.pixels,
      bgra,
    );
  }
  if (wantCase) {
    await saveCaptureCase(rb.value, state, pose, debugUi, bgra);
  }
  return wantFinal;
}

function recordFrameTiming(recentWindowMs, frameTimesMs, state, dt, frameIndex) {
  if (frameIndex >= 2) {
    recentWindowMs.push(dt);
    if (recentWindowMs.length > 30) recentWindowMs.shift();
    if (frameIndex % 5 === 0 || frameIndex === frames - 2) {
      const avg = recentWindowMs.reduce((a, b) => a + b, 0) / Math.max(1, recentWindowMs.length);
      state.displayFps = avg > 0 ? 1000 / avg : 60;
      state.displayMaxGapMs = Math.max(...recentWindowMs);
    }
  }
  if (frameIndex >= warmupFrames) frameTimesMs.push(dt);
}

function createInitialRunnerState(kernel, initStats, defaultCamera) {
  const winFactsRes = !headless && kernel.getWindowFacts ? kernel.getWindowFacts() : { ok: false };
  const initialScale = winFactsRes.ok ? Math.max(0.5, winFactsRes.value.scaleFactor || 1) : 1;
  const initialWidth =
    winFactsRes.ok && winFactsRes.value.physicalWidth > 0
      ? Math.max(64, winFactsRes.value.physicalWidth | 0)
      : width;
  const initialHeight =
    winFactsRes.ok && winFactsRes.value.physicalHeight > 0
      ? Math.max(64, winFactsRes.value.physicalHeight | 0)
      : height;
  return {
    heldKeys: new Set(),
    pointer: { anchor: undefined },
    pendingCommands: [],
    pendingCaptureCase: false,
    curWidth: initialWidth,
    curHeight: initialHeight,
    scaleFactor: initialScale,
    fullscreen: false,
    mode: initialMode,
    lightingMode: lightingModeInit,
    renderPath: renderPathInit,
    orbMode: orbModeInit,
    shadowMode: shadowModeInit,
    lastActiveShadowMode: shadowModeInit === 'vsm' ? 'vsm' : 'csm',
    lightShadows: lightShadowsInit,
    cameraViewId: 'courtyard',
    indirectIntensity: indirectIntensityInit,
    scMaxCaptures: scMaxCapturesInit,
    farFieldEnabled: farFieldInit,
    r1Water: r1WaterInit,
    r1Glass: r1GlassInit,
    r1Clearcoat: r1ClearcoatInit,
    r1Fog: r1FogInit,
    r1IesLight: r1IesLightInit,
    debugView: initialDebugView,
    frameIndex: 0,
    rhiCaptureBusy: false,
    rhiCaptureStatus: '',
    rayQuerySupported: initStats.rayQuery === true,
    reflections: reflectionsInit,
    upscaleAuto: upscaleAutoInit,
    upscaleScale: upscaleAutoInit
      ? recommendedUpscalerScaleForHeight(initialHeight, initialWidth)
      : upscaleScaleInit,
    automaticExposure: autoExposureInit,
    exposureEv: initialEv,
    autoOrbit: initialOrbit,
    sunCycle: initialSunCycle,
    sunPresetIdx: initialSunCycle ? -1 : 0,
    sunPhase: SUN_PRESETS[0].phase,
    sunElevDeg: SUN_PRESETS[0].elevDeg,
    sunLabel: SUN_PRESETS[0].name,
    orbitDeltaSmoother: createOrbitDeltaSmoother(),
    roam: createRoamCamera(defaultCamera),
    displayFps: 60.0,
    displayMaxGapMs: 16.7,
    startupGiReady: false,
  };
}

function computeFrameDeltaSeconds(frameIndex, t0, prevFrameMs) {
  if (headless || frameIndex === 0) return 1 / 60;
  return Math.min(0.1, Math.max(1 / 240, (t0 - prevFrameMs) / 1000));
}

function resetStartupHistory(showStartupCover, dynamicGiHandle, upscalerHandle, autoExpHandle) {
  if (!showStartupCover) return;
  dynamicGiHandle?.resetHistory();
  upscalerHandle?.resetHistory();
  autoExpHandle?.resetHistory();
}

function advanceSunIfCycling(world, ctx, deltaSeconds) {
  if (!ctx.state.sunCycle || ctx.sunEntity === null) return;
  ctx.state.sunPhase += (Math.PI * 2 * deltaSeconds) / SUN_CYCLE_SECONDS;
  applySunPose(world, ctx.sunEntity, ctx.state);
}

function buildFrameRenderOptions(state, deltaSeconds, elapsedSeconds, dynamicGiHandle, ticketId) {
  return {
    width: state.curWidth,
    height: state.curHeight,
    deltaSeconds,
    elapsedSeconds,
    renderPath: state.renderPath,
    mrtGBuffer: dynamicGiHandle !== null,
    renderScale: state.upscaleScale,
    hwrtDirectionalShadow: false,
    virtualShadowMap: state.shadowMode === 'vsm' ? SPONZA_VSM_OPTIONS : false,
    ...(ticketId === undefined ? {} : { readbackTicketId: ticketId }),
  };
}

async function runFrameLoop(ctx, cameraTransform, startup, aliveDuringStartup, outputIsBgra) {
  const { kernel, host, world, cameraEntity, dynamicGiHandle, autoExpHandle, debugUi, state } = ctx;
  let readbackSaved = false;
  let rhiCaptureInfo = null;
  let nextCaseTicket = 9100;
  const frameTimesMs = [];
  const recentWindowMs = [];
  const totalStartMs = performance.now();

  let prevFrameMs = performance.now();
  let elapsedSeconds = 0;
  for (let i = 0; aliveDuringStartup && i < frames; i++) {
    const t0 = performance.now();
    state.frameIndex = i;
    const frameDeltaSeconds = computeFrameDeltaSeconds(i, t0, prevFrameMs);
    prevFrameMs = t0;
    elapsedSeconds = headless ? i / 60 : elapsedSeconds + frameDeltaSeconds;

    const ev = headless ? { alive: true, look: { x: 0, y: 0 } } : processInteractiveWindowEvents(ctx);
    if (!ev.alive) break;
    while (state.pendingCommands.length > 0) applyCommand(state.pendingCommands.shift(), ctx);

    const orbitDeltaSeconds = headless
      ? frameDeltaSeconds
      : state.orbitDeltaSmoother.next(frameDeltaSeconds);
    advanceSunIfCycling(world, ctx, orbitDeltaSeconds);
    ctx.orbs.advance(orbitDeltaSeconds);
    state.roam = state.autoOrbit
      ? { ...state.roam, yaw: state.roam.yaw + 0.35 * orbitDeltaSeconds }
      : advanceRoamCamera(state.roam, state.heldKeys, frameDeltaSeconds, ev.look);
    const pose = roamCameraPose(state.roam);
    world.set(cameraEntity, Transform, cameraTransform(pose)).unwrap();
    world.update(frameDeltaSeconds).unwrap();
    propagateTransforms(world).unwrap();
    updateAndPaintHud(debugUi, host, autoExpHandle, state, pose, t0, startup);

    const wantFinal = headless && i === frames - 1;
    const wantCase = state.pendingCaptureCase;
    const ticketId = wantFinal ? 9001 : wantCase ? nextCaseTicket++ : undefined;
    state.pendingCaptureCase = false;
    const headlessRhiCapturePromise =
      wantFinal && rhiCapturePath
        ? kernel.captureRhiFrame({ frames: 1, outputPath: rhiCapturePath })
        : null;

    const renderRes = host.renderWorld(
      world,
      buildFrameRenderOptions(state, frameDeltaSeconds, elapsedSeconds, dynamicGiHandle, ticketId),
    );
    if (!renderRes.ok) throw new Error(`renderWorld failed at frame ${i}: ${renderRes.error.message}`);
    observeStartupFrameReadiness(startup, debugUi, kernel, autoExpHandle, state, i, t0);

    if (
      await handleFrameReadback(host, ticketId, wantFinal, wantCase, state, pose, debugUi, outputIsBgra)
    ) {
      readbackSaved = true;
    }
    if (headlessRhiCapturePromise) {
      rhiCaptureInfo = await finishHeadlessRhiCapture(headlessRhiCapturePromise, rhiCapturePath);
    }
    const dt = performance.now() - t0;
    recordFrameTiming(recentWindowMs, frameTimesMs, state, dt, i);
    if (!headless && dt < 4) await delay(1);
  }
  return { readbackSaved, rhiCaptureInfo, frameTimesMs, totalStartMs };
}

function parseVec3Option(raw) {
  if (!raw) return undefined;
  const parts = raw.split(',').map((v) => Number(v.trim()));
  if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) return undefined;
  return /** @type {[number, number, number]} */ (parts);
}

function applyInitialLightFunctionAndViewOverrides(world, state) {
  if (lfSlotResInit !== undefined || lfSupersampleInit !== undefined || !lfDeferredAtlasInit) {
    setLightFunctionAtlasSettings(world, {
      ...(lfSlotResInit !== undefined ? { slotResolution: lfSlotResInit } : {}),
      ...(lfSupersampleInit !== undefined ? { supersample: lfSupersampleInit } : {}),
      deferredUsesAtlas: lfDeferredAtlasInit,
    });
  }
  if (sunPresetNameInit) {
    const idx = SUN_PRESETS.findIndex((p) => p.name.toLowerCase() === sunPresetNameInit);
    if (idx >= 0) {
      state.sunCycle = false;
      state.sunPresetIdx = idx;
      state.sunPhase = SUN_PRESETS[idx].phase;
    }
  }
  const customOrigin = parseVec3Option(camOriginArg);
  const customTarget = parseVec3Option(camTargetArg);
  if (customOrigin && customTarget) {
    state.roam = createRoamCamera({
      origin: customOrigin,
      target: customTarget,
      up: [0, 1, 0],
      verticalFov: 1.05,
    });
  }
}

function applyInitialPresetState(state, dynamicGiHandle) {
  const preset = initialPresetInit ? SPONZA_SCENE_PRESETS[initialPresetInit] : undefined;
  if (!preset) return;
  state.r1Water = preset.water;
  state.r1Glass = preset.glass;
  state.r1Clearcoat = preset.clearcoat;
  state.r1Fog = preset.fog;
  state.r1IesLight = preset.iesLight;
  state.orbMode = preset.orbMode;
  if (state.mode === 'off') state.mode = 'screen-probe';
  state.reflections = true;
  state.sunCycle = false;
  state.sunPresetIdx = preset.sunPresetIdx;
  state.sunPhase = SUN_PRESETS[preset.sunPresetIdx].phase;
  syncDynamicGiParams(dynamicGiHandle, state);
}

async function main() {
  const sessionStartedAt = performance.now();
  const showStartupCover = !headless && uiEnabled;
  const startup = showStartupCover ? createNativeSponzaStartup(initialMode, sessionStartedAt) : null;

  startup?.begin('catalog');
  const [{ SPONZA }, { cameraTransform }, { url: shaderManifestUrl }] = await Promise.all([
    import('../src/scenes.ts'),
    import('../src/build-scene.ts'),
    gi.engineManifestDetails(dist, option('shader-manifest', undefined)),
  ]);
  startup?.finish('catalog');

  startup?.begin('renderer');
  const { kernel, host, initStats, outputIsBgra, dynamicGiHandle, upscalerHandle, autoExpHandle } =
    setupKernelAndHost(SPONZA);
  const state = createInitialRunnerState(kernel, initStats, SPONZA.camera);
  upscalerHandle?.setRenderScale(state.upscaleScale);
  const debugUi = await initOptionalDebugUi(state, showStartupCover);
  startup?.finish('renderer');

  startup?.begin('scene-assets');
  const sceneSetupPromise = (async () => {
    const loaded = await setupSponzaWorld(state, shaderManifestUrl, () => {
      startup?.finish('scene-assets');
      startup?.begin('scene-setup');
    });
    applyInitialPresetState(state, dynamicGiHandle);
    if (initialCameraViewInit) {
      const vp = cameraViewpointById(initialCameraViewInit);
      state.cameraViewId = vp.id;
      state.roam = createRoamCamera(vp.pose);
    }
    applyInitialLightFunctionAndViewOverrides(loaded.world, state);
    const orbs = createSponzaOrbController(loaded.world, loaded.assets);
    orbs.setCastShadow(state.lightShadows);
    orbs.setIndirectIntensity(state.indirectIntensity);
    if (state.orbMode !== 'off') {
      await orbs.setMode(state.orbMode);
    }
    const round1 = createSponzaRound1Controller(loaded.world, loaded.assets);
    if (
      state.r1Water ||
      state.r1Glass ||
      state.r1Clearcoat ||
      state.r1Fog ||
      state.r1IesLight
    ) {
      await round1.syncState({
        water: state.r1Water,
        glass: state.r1Glass,
        clearcoat: state.r1Clearcoat,
        fog: state.r1Fog,
        iesLight: state.r1IesLight,
      });
    }
    applySunPose(loaded.world, loaded.sunEntity, state);
    return { ...loaded, orbs, round1 };
  })();
  const aliveDuringStartup = await pumpStartupCoverWhileLoading(
    kernel,
    host,
    debugUi,
    upscalerHandle,
    state,
    startup,
    sceneSetupPromise,
  );
  const { world, cameraEntity, sunEntity, orbs, round1 } = await sceneSetupPromise;
  syncAutoUpscaleForResolution(state, upscalerHandle, debugUi);
  world.set(cameraEntity, CameraComponent, { aspect: state.curWidth / state.curHeight }).unwrap();
  resetStartupHistory(showStartupCover, dynamicGiHandle, upscalerHandle, autoExpHandle);
  startup?.finish('scene-setup');
  startup?.beginSceneFrames();
  const ctx = {
    kernel,
    host,
    world,
    cameraEntity,
    sunEntity,
    orbs,
    round1,
    dynamicGiHandle,
    upscalerHandle,
    autoExpHandle,
    debugUi,
    state,
    defaultCamera: SPONZA.camera,
  };

  await mkdir(outDir, { recursive: true });
  if (headless && rhiCapturePath) {
    await mkdir(dirname(rhiCapturePath), { recursive: true });
  }
  const { readbackSaved, rhiCaptureInfo, frameTimesMs, totalStartMs } = await runFrameLoop(
    ctx,
    cameraTransform,
    startup,
    aliveDuringStartup,
    outputIsBgra,
  );

  startup?.stop('stopped');
  startup?.dispose();
  kernel.flush();
  await host.readRadianceCacheStats().catch(() => undefined);
  const dynamicGiTelemetry = host.getDynamicGiTelemetry();
  console.log(host.dumpDynamicGiSceneStats());
  const finalStats = kernel.getThreadStats().unwrap();
  const lfStats = readLightFunctionAtlasStats(world);
  const summary = {
    ...buildSummary(finalStats, frameTimesMs, totalStartMs, state, readbackSaved, rhiCaptureInfo),
    dynamicGiTelemetry,
    lightFunctionAtlas: {
      slotResolution: lfStats.slotResolution,
      supersample: lfStats.supersample,
      deferredUsesAtlas: lfStats.deferredUsesAtlas,
      activeLights: lfStats.activeLights,
      uniqueSlots: lfStats.uniqueSlots,
      screenSpaceCount: lfStats.screenSpaceCount,
    },
  };
  await writeFile(resolve(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`[sponza-kernel] summary=${JSON.stringify(summary)}`);
  debugUi?.dispose();
  host.dispose();
  kernel.dispose();
}

main().catch((err) => {
  console.error('[sponza-kernel] fatal:', err);
  process.exit(1);
});
