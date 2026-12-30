// Pure zero-Node V8 Host entry for ForgeaX Sponza Native HWRT Demo.
// Runs directly inside `forgeax-v8-host` (Layer 2 V8 + Layer 1 Rust C-ABI).
// ZERO `node:*` imports, ZERO `.node` addons, ZERO `.wasm` modules, ZERO runtime shader cooking.

import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import { decodeDocumentText } from '@forgeax/engine/codec';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import {
  createNativePackageFetcher,
  createV8HostSpi,
  nativePackageUrl,
} from '@forgeax/engine/platform-native';
import {
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera as CameraComponent,
  DirectionalLight,
  isViewportOutputMode,
  renderComponentsPlugin,
  Skylight,
  TONEMAP_FILMIC,
  VIEWPORT_OUTPUT_MODES,
} from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { standard3dPlugin } from '../../../../packages/render-kernel/dist/plugins/standard-3d.mjs';
import {
  createNativeRenderKernel,
  loadNativeCanvas2DBinding,
  loadNativeUiDocumentBinding,
} from '@forgeax/engine/render-kernel/native-cabi';
import { createPublicationAssets } from '@forgeax/engine-runtime/internal/asset-publication';
import { propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import {
  WaterBodyInstance,
  WaterTerrainProvider,
  WaterZoneInstance,
  waterAssetDecoderContributions,
} from '@forgeax/engine/water';
import { kernelWater } from '@forgeax/engine/water/render';
import { cameraTransform, spawnCamera, spawnLight } from '../src/build-scene.ts';
import { SPONZA } from '../src/scenes.ts';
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
import { createSponzaHud } from './native-sponza-hud.mjs';
import {
  cameraViewpointById,
  initialShadowMode,
  nextCameraViewpoint,
  recommendedUpscalerScaleForHeight,
  SPONZA_SCENE_PRESETS,
  SPONZA_VSM_OPTIONS,
} from './native-sponza-presets.mjs';
import {
  createSponzaRound1SceneController,
  initialOnOff,
  round1CommandForKey,
} from './native-sponza-round1-scene.mjs';
import { createNativeSponzaStartup } from './native-sponza-startup.mjs';
import {
  createSponzaOrbSceneController,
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
} from './native-sponza-orbs-scene.mjs';

const SUN_CYCLE_SECONDS = 20;
const SUN_PRESETS = [
  { name: 'Noon', phase: 1.07, elevDeg: 63.8, azimDeg: 66.0, dir: [0.45, -1.0, -0.2] },
  { name: 'Afternoon', phase: 2.55, elevDeg: 58.6, azimDeg: -21.2 },
  { name: 'Golden', phase: 3.65, elevDeg: 16.7, azimDeg: -102.7 },
  { name: 'Sunset', phase: 4.08, elevDeg: 1.8, azimDeg: -133.1 },
  { name: 'Midnight', phase: 5.03, elevDeg: -9.4, azimDeg: -186.4 },
  { name: 'Dawn', phase: 5.76, elevDeg: 5.4, azimDeg: -209.9 },
];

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

const SUN_DIRECT_PRESETS = {
  'sun-preset-noon': 0,
  'sun-preset-golden': 2,
  'sun-preset-sunset': 3,
  'sun-preset-night': 4,
};

const ROUND1_SINGLE_COMMANDS = {
  'toggle-r1-water': ['r1Water', 'Water SLW Reflections', 'setWater'],
  'toggle-r1-glass': ['r1Glass', 'Glass Front-Layer Reflections', 'setGlass'],
  'toggle-r1-clearcoat': ['r1Clearcoat', 'ClearCoat Dual-Lobe', 'setClearcoat'],
  'toggle-r1-fog': ['r1Fog', 'Volumetric Fog Dynamic GI', 'setFog'],
  'toggle-r1-ies-light': ['r1IesLight', 'IES + Light Function Gobo', 'setIesLight'],
};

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

const BASE64_TABLE = new Int16Array(128).fill(-1);
{
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) BASE64_TABLE[chars.charCodeAt(i)] = i;
}

export function decodeBase64Bytes(input) {
  const clean = input.replace(/[\r\n\s]+/g, '');
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const outLen = Math.max(0, ((clean.length * 3) >> 2) - pad);
  const out = new Uint8Array(outLen);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64_TABLE[clean.charCodeAt(i)] ?? 0;
    const b = BASE64_TABLE[clean.charCodeAt(i + 1)] ?? 0;
    const c = clean[i + 2] === '=' ? 0 : (BASE64_TABLE[clean.charCodeAt(i + 2)] ?? 0);
    const d = clean[i + 3] === '=' ? 0 : (BASE64_TABLE[clean.charCodeAt(i + 3)] ?? 0);
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (p < outLen) out[p++] = (n >>> 16) & 0xff;
    if (p < outLen) out[p++] = (n >>> 8) & 0xff;
    if (p < outLen) out[p++] = n & 0xff;
  }
  return out;
}

function readOption(rawArgs, name, fallback) {
  const eqPrefix = `--${name}=`;
  const flag = `--${name}`;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length);
    if (arg === flag && i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('--')) {
      return rawArgs[i + 1];
    }
  }
  return fallback;
}

function hasFlag(rawArgs, name) {
  return rawArgs.includes(`--${name}`) || readOption(rawArgs, name, 'false') === 'true';
}

function parseVec3Option(text) {
  if (!text) return null;
  const parts = text.split(',').map((v) => Number(v.trim()));
  if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) return null;
  return [parts[0], parts[1], parts[2]];
}

export function parseV8CliOptions(rawArgs = []) {
  const opt = (name, fallback) => readOption(rawArgs, name, fallback);
  const headless = hasFlag(rawArgs, 'headless');
  const width = Math.max(64, Number(opt('width', '1920')) | 0);
  const height = Math.max(64, Number(opt('height', '1080')) | 0);
  const framesArg = opt('frames', headless ? '90' : '');
  const frames = framesArg ? Math.max(10, Number(framesArg) | 0) : Number.POSITIVE_INFINITY;
  const warmupFrames = Math.max(0, Number(opt('warmup-frames', '30')) | 0);
  const modeArg = opt('mode', opt('gi', 'on') === 'off' ? 'off' : 'screen-probe');
  const mode = modeArg === 'off' || modeArg === 'irradiance-field' ? modeArg : 'screen-probe';
  const shadowMode = initialShadowMode(opt('shadows', undefined), opt('light-shadows', 'on'));
  const round1All = initialOnOff('round1', opt('round1', 'off'));
  const upscaleScaleArg = opt('upscale-scale', headless ? '1.0' : 'auto');
  const upscaleAuto = upscaleScaleArg === 'auto';
  const upscaleScale = upscaleAuto
    ? recommendedUpscalerScaleForHeight(height, width)
    : Math.max(0.5, Math.min(1.0, Number(upscaleScaleArg) || 1.0));
  const debugView = opt('debug-view', 'lit');
  if (!isViewportOutputMode(debugView)) {
    throw new RangeError(
      `Unsupported --debug-view=${debugView}; expected one of: ${VIEWPORT_OUTPUT_MODES.join(', ')}`,
    );
  }
  const sunPresetRaw = opt('sun-preset', '');
  const sunPresetOverride =
    sunPresetRaw !== '' && Number.isInteger(Number(sunPresetRaw))
      ? Math.max(0, Math.min(SUN_PRESETS.length - 1, Number(sunPresetRaw)))
      : -1;
  return {
    headless,
    width,
    height,
    frames,
    warmupFrames,
    mode,
    reflections: initialReflections(opt('reflections', 'on')),
    lightingMode: initialLightingMode(opt('lighting-mode', 'surface-cache')),
    renderPath: initialRenderPath(opt('render-path', 'deferred')),
    orbMode: initialOrbMode(opt('orbs', 'off')),
    scAtlasSize: initialScAtlasSize(opt('sc-atlas', '4096')),
    scMaxCaptures: initialScMaxCaptures(opt('sc-captures', '300')),
    farField: initialFarField(opt('far-field', 'on')),
    indirectIntensity: initialIndirectIntensity(opt('indirect-intensity', '1.0')),
    shadowMode,
    lightShadows: shadowMode !== 'off',
    r1Water: initialOnOff('water', opt('water', round1All ? 'on' : 'off')),
    r1Glass: initialOnOff('glass', opt('glass', round1All ? 'on' : 'off')),
    r1Clearcoat: initialOnOff('clearcoat', opt('clearcoat', round1All ? 'on' : 'off')),
    r1Fog: initialOnOff('fog', opt('fog', round1All ? 'on' : 'off')),
    r1IesLight: initialOnOff('ies-light', opt('ies-light', round1All ? 'on' : 'off')),
    upscaleAuto,
    upscaleScale,
    uiEnabled: opt('ui', 'on') !== 'off',
    expandedUi: hasFlag(rawArgs, 'expanded-ui'),
    initialTab: opt('tab', 'scene'),
    initialPreset: opt('preset', ''),
    initialCameraView: opt('camera', ''),
    cameraOrigin: parseVec3Option(opt('camera-origin', '')),
    cameraTarget: parseVec3Option(opt('camera-target', '')),
    autoExposure: opt('auto-exposure', 'on') !== 'off',
    initialEv: Number(opt('ev', '0')) || 0,
    initialOrbit: hasFlag(rawArgs, 'orbit') || opt('orbit', 'off') === 'on',
    initialSunCycle: hasFlag(rawArgs, 'sun-cycle') || opt('sun-cycle', 'off') === 'on',
    sunPresetOverride,
    raysPerProbe: Math.min(4, Math.max(1, Number(opt('rays-per-probe', '2')) | 0)),
    debugView,
    screenshotName: opt('screenshot-name', 'sponza-v8-hwrt.png'),
    summaryName: opt('summary-name', 'summary.json'),
    rhiCaptureName: opt('rhi-capture-name', ''),
  };
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx] ?? 0;
}

function encodeRgbaToPngBytes(w, h, pixels, bgra) {
  const NativeCanvas2D = loadNativeCanvas2DBinding().unwrap();
  const rgba = new Uint8Array(w * h * 4);
  rgba.set(pixels.subarray(0, Math.min(pixels.byteLength, rgba.byteLength)));
  if (bgra) {
    for (let i = 0; i < rgba.byteLength; i += 4) {
      const b = rgba[i];
      rgba[i] = rgba[i + 2];
      rgba[i + 2] = b;
    }
  }
  const canvas = new NativeCanvas2D(w, h);
  try {
    canvas.putImageData(rgba, w, h, 0, 0);
    const dataUrl = canvas.encodePngDataUrl();
    const prefix = 'data:image/png;base64,';
    if (!dataUrl.startsWith(prefix)) {
      throw new Error('NativeCanvas2D did not return a PNG data URL');
    }
    return decodeBase64Bytes(dataUrl.slice(prefix.length));
  } finally {
    canvas.dispose();
  }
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
      minBrightness: -6.0,
      maxBrightness: 9.0,
      rates: [3.0, 2.0],
      tonemap: TONEMAP_FILMIC,
    })
    .unwrap();
}

function syncDynamicGiParams(dynamicGiHandle, state) {
  if (!dynamicGiHandle) return;
  dynamicGiHandle.setParams({
    giEnabled: state.mode !== 'off',
    reflectionsEnabled: state.reflections,
    mode: state.mode,
    lightingMode: state.lightingMode,
    surfaceCacheMaxCapturesPerFrame: state.scMaxCaptures,
    farFieldEnabled: state.farFieldEnabled,
  });
}

function setupKernelAndHost(cfg) {
  const kernelRes = createNativeRenderKernel({
    maxInFlight: 2,
    ...(cfg.headless
      ? {}
      : {
          window: {
            title: 'ForgeaX Sponza — Pure V8 Native HWRT',
            width: cfg.width,
            height: cfg.height,
          },
        }),
  });
  if (!kernelRes.ok) {
    throw new Error(`createNativeRenderKernel failed: ${kernelRes.error.message}`);
  }
  const kernel = kernelRes.value;
  const initStats = kernel.getThreadStats().unwrap();
  console.log(
    `[sponza-v8] adapter="${initStats.adapterName}" backend=${initStats.backendName} rayQuery=${initStats.rayQuery === true} maxTlas=${initStats.maxTlasInstanceCount ?? 0}`,
  );
  const outputFormat = cfg.headless ? 'rgba8unorm' : (initStats.surfaceFormat ?? 'bgra8unorm');
  const hostRes = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dPlugin()],
    targetCapabilities: ['webgpu', 'ray-query'],
    headless: cfg.headless,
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
  const skyRes = host.enableAtmosphereSky();
  if (!skyRes.ok) {
    console.warn(`[sponza-v8] atmosphere sky unavailable: ${skyRes.error.message}`);
  }
  const dynamicGiHandle = enableDynamicGiIfSupported(host, initStats, cfg);
  const upscalerRes = host.enableTemporalUpscaler({
    renderScale: cfg.upscaleScale,
    historySamples: 16,
    varianceGamma: 1.35,
    exposureHint: 1.0,
  });
  if (!upscalerRes.ok) {
    console.warn(`[sponza-v8] TemporalUpscaler unavailable: ${upscalerRes.error.message}`);
  }
  const autoExpRes = host.enableAutoExposure();
  if (!autoExpRes.ok) {
    console.warn(`[sponza-v8] AutoExposure unavailable: ${autoExpRes.error.message}`);
  }
  if (cfg.debugView !== 'lit') {
    host.setViewportOutputMode(cfg.debugView);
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

function enableDynamicGiIfSupported(host, initStats, cfg) {
  if (initStats.rayQuery !== true) {
    console.warn('[sponza-v8] GPU did not expose ray query; running raster-only fallback');
    return null;
  }
  const dynamicGiRes = host.enableDynamicGi({
    giEnabled: cfg.mode !== 'off',
    reflectionsEnabled: cfg.reflections,
    mode: cfg.mode,
    lightingMode: cfg.lightingMode,
    surfaceCacheAtlasSize: cfg.scAtlasSize,
    surfaceCacheMaxCapturesPerFrame: cfg.scMaxCaptures,
    farFieldEnabled: cfg.farField,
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

function createPreCookedMaterialLoader(nameToGuid) {
  return async (_world, assets) => {
    const handles = new Map();
    for (const [name, guid] of Object.entries(nameToGuid)) {
      handles.set(name, (await assets.load(guid, 'material')).unwrap());
    }
    return (name) => {
      const handle = handles.get(name);
      if (handle === undefined) throw new Error(`Missing pre-cooked material ${name}`);
      return handle;
    };
  };
}

async function setupPreCookedSponzaWorld(spi, fetcher, state, onAssetsLoaded) {
  const decoder = new TextDecoder();
  const extrasMeta = JSON.parse(decoder.decode(spi.readAsset('extras/meta.json')));
  const assets = await createPublicationAssets({
    shaderManifestUrl: `${nativePackageUrl}shaders/manifest.json`,
    readShaderManifest: async (url) => {
      const response = await fetcher(url);
      if (!response.ok) throw new Error(`Cannot read shader manifest: ${url}`);
      const decoded = await decodeDocumentText(new Uint8Array(await response.arrayBuffer()));
      if (!decoded.ok) throw new Error(`Cannot decode shader manifest: ${JSON.stringify(decoded.error)}`);
      return decoded.value;
    },
  });
  for (const contribution of waterAssetDecoderContributions) {
    try {
      assets.installDecoder(contribution.kind, contribution.decoder);
    } catch {
      // Decoder already installed.
    }
  }
  const baseCatalog = createCatalogSource({
    url: `${nativePackageUrl}pack-index.json`,
    fetch: fetcher,
  });
  const baseEntries = (await baseCatalog.enumerate()).unwrap();
  assets.setCatalogSource(
    createCatalogSource({
      entries: [...baseEntries, ...extrasMeta.catalogEntries],
      fetch: fetcher,
      ...(baseCatalog.expectedScope === undefined
        ? {}
        : { expectedScope: baseCatalog.expectedScope }),
    }),
  );

  const world = new World({ assets });
  await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);
  const scene = (await assets.load(assets.parseGuid(SPONZA.sceneGuid), 'scene')).unwrap();
  onAssetsLoaded();
  assets.instantiate(scene, world).unwrap();
  spawnLight(world, SPONZA.light);
  const cameraEntity = spawnCamera(world, SPONZA.camera, 1);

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
  return { world, assets, cameraEntity, sunEntity, extrasMeta };
}

function createV8Round1Loader(extrasMeta) {
  return {
    loadWaterPropMaterials: createPreCookedMaterialLoader(extrasMeta.materials.waterProps),
    loadGlassMaterials: createPreCookedMaterialLoader(extrasMeta.materials.glass),
    loadClearcoatMaterials: createPreCookedMaterialLoader(extrasMeta.materials.clearcoat),
    async loadCourtyardWaterHandles(assets) {
      for (const entry of extrasMeta.waterEntries) {
        (await assets.load(entry.guid, entry.kind)).unwrap();
      }
      const zoneHandle = (await assets.load(extrasMeta.zoneGuid, 'water-zone')).unwrap();
      const bodyHandle = (await assets.load(extrasMeta.bodyGuid, 'water-body')).unwrap();
      return {
        zoneHandle,
        bodyHandle,
        WaterBodyInstance,
        WaterTerrainProvider,
        WaterZoneInstance,
      };
    },
    async loadGoboLightFunction(_world, assets) {
      for (const { shaderKey, wgsl } of extrasMeta.gobo.shaderArtifacts) {
        if (assets.shaderRegistry && !assets.shaderRegistry.findMaterialArtifact(shaderKey).ok) {
          assets.shaderRegistry.installMaterialArtifact(shaderKey, {
            source: wgsl,
            paramSchema: [],
          });
        }
      }
      return assets.create(extrasMeta.gobo.asset).unwrap();
    },
  };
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

function triggerInteractiveRhiCapture(kernel, spi, state, debugUi) {
  if (state.rhiCaptureBusy) return;
  const relPath = `captures/capture-f${state.frameIndex}.rhitape`;
  state.rhiCaptureBusy = true;
  state.rhiCaptureStatus = 'RHI capturing…';
  void kernel
    .captureRhiFrame({ frames: 1 })
    .then((res) => {
      state.rhiCaptureBusy = false;
      if (!res.ok) {
        state.rhiCaptureStatus = 'RHI capture failed';
        debugUi?.showToast(`RHI capture failed: ${res.error.message}`);
        return;
      }
      const val = res.value;
      if (val.kind === 'bytes') {
        spi.writeDataAtomic(relPath, val.bytes);
      }
      const byteCount = val.kind === 'rhi-tape' ? val.bytes : val.bytes.byteLength;
      const shortDigest = val.digest.slice(0, 19);
      state.rhiCaptureStatus = `RHI ${relPath} (${shortDigest})`;
      debugUi?.showToast(
        `RHI Tape: ${relPath} (${(byteCount / 1024).toFixed(1)} KiB · ${shortDigest})`,
      );
    })
    .catch((err) => {
      state.rhiCaptureBusy = false;
      state.rhiCaptureStatus = 'RHI capture failed';
      debugUi?.showToast(`RHI capture failed: ${err?.message ?? String(err)}`);
    });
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
  void round1.syncState({
    water: state.r1Water,
    glass: state.r1Glass,
    clearcoat: state.r1Clearcoat,
    fog: state.r1Fog,
    iesLight: state.r1IesLight,
  });
  void orbs.setMode(state.orbMode);
  return true;
}

function applyCommandGroupA(cmd, ctx) {
  const { kernel, spi, host, world, cameraEntity, sunEntity, autoExpHandle, debugUi, state } = ctx;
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
    triggerInteractiveRhiCapture(kernel, spi, state, debugUi);
    return true;
  }
  if (cmd in SUN_DIRECT_PRESETS) {
    applySunPresetIndex(SUN_DIRECT_PRESETS[cmd], ctx, true);
    return true;
  }
  if (cmd === 'toggle-sun-cycle') {
    state.sunCycle = !state.sunCycle;
    if (state.sunCycle) state.sunPresetIdx = -1;
    debugUi?.showToast(state.sunCycle ? 'Sun Cycle ON (U to pause)' : 'Sun Cycle PAUSED', 2400);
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
  if (cmd === 'toggle-exposure') {
    state.automaticExposure = !state.automaticExposure;
    applyCameraExposure(world, cameraEntity, state);
    autoExpHandle?.resetHistory();
    return true;
  }
  if (cmd === 'exposure-down' || cmd === 'exposure-up') {
    state.exposureEv = Math.max(-8, Math.min(8, state.exposureEv + (cmd === 'exposure-up' ? 0.5 : -0.5)));
    applyCameraExposure(world, cameraEntity, state);
    return true;
  }
  return false;
}

function applyRound1Command(cmd, ctx) {
  const { round1, debugUi, state } = ctx;
  const r1Entry = ROUND1_SINGLE_COMMANDS[cmd];
  if (r1Entry) {
    const [key, label, method] = r1Entry;
    state[key] = !state[key];
    debugUi?.showToast(`${label}: ${state[key] ? 'ON' : 'OFF'}`, 2400);
    void round1[method](state[key]);
    return true;
  }
  if (cmd === 'toggle-r1-all') {
    const next = !(state.r1Water && state.r1Glass && state.r1Clearcoat && state.r1Fog && state.r1IesLight);
    state.r1Water = next;
    state.r1Glass = next;
    state.r1Clearcoat = next;
    state.r1Fog = next;
    state.r1IesLight = next;
    debugUi?.showToast(`Round-1 Showcase: ${next ? 'ALL ON' : 'ALL OFF'}`, 2600);
    void round1.setAll(next);
    return true;
  }
  return false;
}

function applyCommandGroupB(cmd, ctx) {
  const { dynamicGiHandle, upscalerHandle, debugUi, state } = ctx;
  if (cmd === 'toggle-controls-panel') {
    debugUi?.toggleExpanded();
    return true;
  }
  if (cmd.startsWith('preset-')) return applyScenePreset(cmd.slice('preset-'.length), ctx);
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
  return applyRound1Command(cmd, ctx);
}

function applyDynamicGiQualityCommand(cmd, ctx) {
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
    void orbs.setMode(state.orbMode);
    return true;
  }
  if (cmd === 'toggle-light-shadows') {
    setShadowMode(state.shadowMode === 'off' ? (state.lastActiveShadowMode ?? 'csm') : 'off', ctx);
    return true;
  }
  if (cmd === 'cycle-indirect-intensity') {
    state.indirectIntensity = cycleListValue(GI_INDIRECT_STEPS, state.indirectIntensity);
    if (sunEntity !== null) {
      world.set(sunEntity, DirectionalLight, { indirectLightingIntensity: state.indirectIntensity }).unwrap();
    }
    orbs.setIndirectIntensity(state.indirectIntensity);
    return true;
  }
  if (cmd === 'toggle-sc-budget') {
    state.scMaxCaptures = cycleListValue(GI_SC_BUDGET_STEPS, state.scMaxCaptures);
    syncDynamicGiParams(dynamicGiHandle, state);
    return true;
  }
  if (cmd === 'toggle-far-field') {
    state.farFieldEnabled = !state.farFieldEnabled;
    syncDynamicGiParams(dynamicGiHandle, state);
    return true;
  }
  return false;
}

function applyCommand(cmd, ctx) {
  if (!cmd || applyCommandGroupA(cmd, ctx) || applyCommandGroupB(cmd, ctx) || applyDynamicGiQualityCommand(cmd, ctx)) {
    return;
  }
  const { kernel, dynamicGiHandle, upscalerHandle, autoExpHandle, state, cfg } = ctx;
  if (cmd === 'off' || cmd === 'irradiance-field' || cmd === 'screen-probe') {
    state.mode = cmd;
    syncDynamicGiParams(dynamicGiHandle, state);
  } else if (cmd === 'toggle-reflections') {
    state.reflections = !state.reflections;
    syncDynamicGiParams(dynamicGiHandle, state);
  } else if (cmd === 'cycle-upscale') {
    state.upscaleAuto = false;
    const curIdx = UPSCALE_SCALE_STEPS.findIndex((s) => Math.abs(s - state.upscaleScale) < 0.05);
    state.upscaleScale = UPSCALE_SCALE_STEPS[(curIdx + 1) % UPSCALE_SCALE_STEPS.length] ?? 1.0;
    upscalerHandle?.setRenderScale(state.upscaleScale);
  } else if (cmd === 'reset-camera') {
    state.roam = createRoamCamera(SPONZA.camera);
    state.autoOrbit = false;
    upscalerHandle?.resetHistory();
    autoExpHandle?.resetHistory();
  } else if (cmd === 'toggle-orbit') {
    state.autoOrbit = !state.autoOrbit;
    if (state.autoOrbit) state.orbitDeltaSmoother.reset();
  } else if (cmd === 'toggle-fullscreen' && !cfg.headless) {
    const nextFs = !state.fullscreen;
    kernel.flush();
    if (kernel.setFullscreen(nextFs).ok) state.fullscreen = nextFs;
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
      world.set(cameraEntity, CameraComponent, { aspect: state.curWidth / state.curHeight }).unwrap();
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

function saveCaptureCase(spi, rb, state, pose, debugUi, bgra) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = `captures/case-${stamp}`;
  const pngBytes = encodeRgbaToPngBytes(rb.width, rb.height, rb.pixels, bgra);
  spi.writeDataAtomic(`${prefix}/screenshot.png`, pngBytes);
  const meta = {
    capturedAt: new Date().toISOString(),
    renderer: 'render-kernel-hwrt-v8',
    width: rb.width,
    height: rb.height,
    upscaleScale: state.upscaleScale,
    mode: state.mode,
    lightingMode: state.lightingMode,
    renderPath: state.renderPath,
    orbMode: state.orbMode,
    shadowMode: state.shadowMode,
    lightShadows: state.lightShadows,
    r1Water: state.r1Water,
    r1Glass: state.r1Glass,
    r1Clearcoat: state.r1Clearcoat,
    r1Fog: state.r1Fog,
    r1IesLight: state.r1IesLight,
    debugView: state.debugView,
    reflections: state.reflections,
    camera: pose,
  };
  spi.writeDataAtomic(
    `${prefix}/case.json`,
    new TextEncoder().encode(`${JSON.stringify(meta, null, 2)}\n`),
  );
  debugUi?.showToast(`Captured ${rb.width}x${rb.height} -> ${prefix}`);
}

async function initV8Hud(spi, state, cfg, showStartupCover) {
  if (!cfg.uiEnabled) return null;
  try {
    const nativeRes = loadNativeUiDocumentBinding();
    if (!nativeRes.ok) {
      throw new Error(`NativeUiDocument unavailable: ${nativeRes.error.message}`);
    }
    const font = spi.readAsset('ui-fonts/ui.woff2');
    const ui = await createSponzaHud({
      facts: {
        width: state.curWidth,
        height: state.curHeight,
        scaleFactor: state.scaleFactor,
        native: nativeRes.value,
      },
      enqueue: (cmd) => state.pendingCommands.push(cmd),
      font,
      startup: showStartupCover,
    });
    if (cfg.expandedUi) ui.setExpanded(true);
    if (cfg.initialTab && cfg.initialTab !== 'scene') ui.setActiveTab(cfg.initialTab);
    return ui;
  } catch (err) {
    console.warn(`[sponza-v8] Blitz UI disabled: ${err?.message ?? err}`);
    return null;
  }
}

async function pumpStartupCover(kernel, host, debugUi, upscalerHandle, state, startup, scenePromise) {
  if (!startup || !debugUi) return true;
  const loadingWorld = new World();
  const settled = scenePromise.then(
    () => true,
    () => true,
  );
  let coverIndex = 0;
  do {
    const eventsRes = kernel.pollWindowEvents();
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
    if (consumed.closeRequested || consumed.pressed.includes('Escape')) return false;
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
    if (!res.ok) throw new Error(`startup cover renderWorld failed: ${res.error.message}`);
    coverIndex += 1;
  } while (!(await Promise.race([settled, delayMs(60).then(() => false)])));
  return true;
}

function createInitialState(kernel, initStats, cfg) {
  const winFactsRes = !cfg.headless && kernel.getWindowFacts ? kernel.getWindowFacts() : { ok: false };
  const initialScale = winFactsRes.ok ? Math.max(0.5, winFactsRes.value.scaleFactor || 1) : 1;
  const initialWidth =
    winFactsRes.ok && winFactsRes.value.physicalWidth > 0
      ? Math.max(64, winFactsRes.value.physicalWidth | 0)
      : cfg.width;
  const initialHeight =
    winFactsRes.ok && winFactsRes.value.physicalHeight > 0
      ? Math.max(64, winFactsRes.value.physicalHeight | 0)
      : cfg.height;
  return {
    heldKeys: new Set(),
    pointer: { anchor: undefined },
    pendingCommands: [],
    pendingCaptureCase: false,
    curWidth: initialWidth,
    curHeight: initialHeight,
    scaleFactor: initialScale,
    fullscreen: false,
    mode: cfg.mode,
    lightingMode: cfg.lightingMode,
    renderPath: cfg.renderPath,
    orbMode: cfg.orbMode,
    shadowMode: cfg.shadowMode,
    lastActiveShadowMode: cfg.shadowMode === 'vsm' ? 'vsm' : 'csm',
    lightShadows: cfg.lightShadows,
    cameraViewId: 'courtyard',
    indirectIntensity: cfg.indirectIntensity,
    scMaxCaptures: cfg.scMaxCaptures,
    farFieldEnabled: cfg.farField,
    r1Water: cfg.r1Water,
    r1Glass: cfg.r1Glass,
    r1Clearcoat: cfg.r1Clearcoat,
    r1Fog: cfg.r1Fog,
    r1IesLight: cfg.r1IesLight,
    debugView: cfg.debugView,
    frameIndex: 0,
    rhiCaptureBusy: false,
    rhiCaptureStatus: '',
    rayQuerySupported: initStats.rayQuery === true,
    reflections: cfg.reflections,
    upscaleAuto: cfg.upscaleAuto,
    upscaleScale: cfg.upscaleAuto
      ? recommendedUpscalerScaleForHeight(initialHeight, initialWidth)
      : cfg.upscaleScale,
    automaticExposure: cfg.autoExposure,
    exposureEv: cfg.initialEv,
    autoOrbit: cfg.initialOrbit,
    sunCycle: cfg.initialSunCycle,
    sunPresetIdx: cfg.sunPresetOverride >= 0 ? cfg.sunPresetOverride : cfg.initialSunCycle ? -1 : 0,
    sunPhase: SUN_PRESETS[cfg.sunPresetOverride >= 0 ? cfg.sunPresetOverride : 0].phase,
    sunElevDeg: SUN_PRESETS[cfg.sunPresetOverride >= 0 ? cfg.sunPresetOverride : 0].elevDeg,
    sunLabel: SUN_PRESETS[cfg.sunPresetOverride >= 0 ? cfg.sunPresetOverride : 0].name,
    orbitDeltaSmoother: createOrbitDeltaSmoother(),
    roam: createRoamCamera(SPONZA.camera),
    displayFps: 60.0,
    displayMaxGapMs: 16.7,
    startupGiReady: false,
  };
}

function applyInitialPresetAndCamera(state, dynamicGiHandle, cfg) {
  const preset = cfg.initialPreset ? SPONZA_SCENE_PRESETS[cfg.initialPreset] : undefined;
  if (preset) {
    state.r1Water = preset.water;
    state.r1Glass = preset.glass;
    state.r1Clearcoat = preset.clearcoat;
    state.r1Fog = preset.fog;
    state.r1IesLight = preset.iesLight;
    state.orbMode = preset.orbMode;
    if (state.mode === 'off') state.mode = 'screen-probe';
    state.reflections = true;
    state.sunCycle = false;
    state.sunPresetIdx = cfg.sunPresetOverride >= 0 ? cfg.sunPresetOverride : preset.sunPresetIdx;
    state.sunPhase = SUN_PRESETS[state.sunPresetIdx].phase;
    syncDynamicGiParams(dynamicGiHandle, state);
  }
  if (cfg.initialCameraView) {
    const vp = cameraViewpointById(cfg.initialCameraView);
    state.cameraViewId = vp.id;
    state.roam = createRoamCamera(vp.pose);
  }
  if (cfg.cameraOrigin && cfg.cameraTarget) {
    state.roam = createRoamCamera({
      origin: cfg.cameraOrigin,
      target: cfg.cameraTarget,
      up: [0, 1, 0],
      verticalFov: SPONZA.camera.verticalFov,
    });
  }
}

function observeStartupReadiness(startup, debugUi, kernel, autoExpHandle, state, frameIndex, t0, marks) {
  if (frameIndex === 0 && marks.firstFrameAt === 0) {
    marks.firstFrameAt = performance.now();
  }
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
    marks.giReadyAt = performance.now();
    autoExpHandle?.resetHistory();
  }
  if (!startup?.loading) return;
  startup.observeFrame(
    { presentationReady: frameIndex >= 1, qualified: giReady, gi: { active: giReady, state: giReady ? 'ready' : 'preparing' } },
    t0,
    performance.now(),
  );
  if (!startup.loading) debugUi?.updateStartup(startup.snapshot());
}

function advanceFrameWorld(ctx, frameDeltaSeconds, look) {
  const { world, cameraEntity, state, cfg } = ctx;
  const orbitDt = cfg.headless ? frameDeltaSeconds : state.orbitDeltaSmoother.next(frameDeltaSeconds);
  if (state.sunCycle && ctx.sunEntity !== null) {
    state.sunPhase += (Math.PI * 2 * orbitDt) / SUN_CYCLE_SECONDS;
    applySunPose(world, ctx.sunEntity, state);
  }
  ctx.orbs.advance(orbitDt);
  state.roam = state.autoOrbit
    ? { ...state.roam, yaw: state.roam.yaw + 0.35 * orbitDt }
    : advanceRoamCamera(state.roam, state.heldKeys, frameDeltaSeconds, look);
  const pose = roamCameraPose(state.roam);
  world.set(cameraEntity, Transform, cameraTransform(pose)).unwrap();
  world.update(frameDeltaSeconds).unwrap();
  propagateTransforms(world).unwrap();
  return pose;
}

function recordFrameTiming(recentWindowMs, frameTimesMs, state, cfg, dt, frameIndex) {
  if (frameIndex >= 2) {
    recentWindowMs.push(dt);
    if (recentWindowMs.length > 30) recentWindowMs.shift();
    if (frameIndex % 5 === 0 || frameIndex === cfg.frames - 2) {
      const avg = recentWindowMs.reduce((a, b) => a + b, 0) / Math.max(1, recentWindowMs.length);
      state.displayFps = avg > 0 ? 1000 / avg : 60;
      state.displayMaxGapMs = Math.max(...recentWindowMs);
    }
  }
  if (frameIndex >= cfg.warmupFrames) frameTimesMs.push(dt);
}

async function finishFrameOutputs(ctx, ticketId, wantFinal, wantCase, pose, outputIsBgra, headlessRhiPromise) {
  const { spi, host, debugUi, state, cfg } = ctx;
  let readbackSaved = false;
  let rhiCaptureInfo = null;
  if (ticketId !== undefined) {
    const rb = await host.readbackTicket(ticketId);
    if (rb.ok) {
      if (wantFinal) {
        const png = encodeRgbaToPngBytes(rb.value.width, rb.value.height, rb.value.pixels, outputIsBgra);
        spi.writeDataAtomic(cfg.screenshotName, png);
        readbackSaved = true;
      }
      if (wantCase) saveCaptureCase(spi, rb.value, state, pose, debugUi, outputIsBgra);
    }
  }
  if (headlessRhiPromise) {
    const res = await headlessRhiPromise;
    if (res.ok && res.value.kind === 'bytes') {
      spi.writeDataAtomic(cfg.rhiCaptureName, res.value.bytes);
      rhiCaptureInfo = {
        ok: true,
        path: cfg.rhiCaptureName,
        bytes: res.value.bytes.byteLength,
        digest: res.value.digest,
      };
    }
  }
  return { readbackSaved, rhiCaptureInfo };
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

async function runFrameLoop(ctx, startup, aliveDuringStartup, outputIsBgra, marks) {
  const { kernel, host, world, dynamicGiHandle, autoExpHandle, debugUi, state, cfg } = ctx;
  let readbackSaved = false;
  let rhiCaptureInfo = null;
  let nextCaseTicket = 9100;
  const frameTimesMs = [];
  const recentWindowMs = [];
  const totalStartMs = performance.now();
  let prevFrameMs = totalStartMs;
  let elapsedSeconds = 0;

  for (let i = 0; aliveDuringStartup && i < cfg.frames; i++) {
    const t0 = performance.now();
    state.frameIndex = i;
    const frameDeltaSeconds =
      cfg.headless || i === 0 ? 1 / 60 : Math.min(0.1, Math.max(1 / 240, (t0 - prevFrameMs) / 1000));
    prevFrameMs = t0;
    elapsedSeconds = cfg.headless ? i / 60 : elapsedSeconds + frameDeltaSeconds;

    const ev = cfg.headless ? { alive: true, look: { x: 0, y: 0 } } : processInteractiveWindowEvents(ctx);
    if (!ev.alive) break;
    while (state.pendingCommands.length > 0) applyCommand(state.pendingCommands.shift(), ctx);

    const pose = advanceFrameWorld(ctx, frameDeltaSeconds, ev.look);
    updateAndPaintHud(debugUi, host, autoExpHandle, state, pose, t0, startup);

    const wantFinal = cfg.headless && i === cfg.frames - 1;
    const wantCase = state.pendingCaptureCase;
    const ticketId = wantFinal ? 9001 : wantCase ? nextCaseTicket++ : undefined;
    state.pendingCaptureCase = false;
    const headlessRhiPromise =
      wantFinal && cfg.rhiCaptureName ? kernel.captureRhiFrame({ frames: 1 }) : null;

    const renderRes = host.renderWorld(
      world,
      buildFrameRenderOptions(state, frameDeltaSeconds, elapsedSeconds, dynamicGiHandle, ticketId),
    );
    if (!renderRes.ok) throw new Error(`renderWorld failed at frame ${i}: ${renderRes.error.message}`);
    observeStartupReadiness(startup, debugUi, kernel, autoExpHandle, state, i, t0, marks);
    const dt = performance.now() - t0;
    recordFrameTiming(recentWindowMs, frameTimesMs, state, cfg, dt, i);

    const out = await finishFrameOutputs(
      ctx,
      ticketId,
      wantFinal,
      wantCase,
      pose,
      outputIsBgra,
      headlessRhiPromise,
    );
    if (out.readbackSaved) readbackSaved = true;
    if (out.rhiCaptureInfo) rhiCaptureInfo = out.rhiCaptureInfo;
    if (!cfg.headless && dt < 4) await delayMs(1);
  }
  return { readbackSaved, rhiCaptureInfo, frameTimesMs, totalStartMs };
}

function buildSummary(finalStats, frameTimesMs, totalStartMs, state, cfg, spi, marks, readbackSaved, rhiCapture) {
  const sorted = [...frameTimesMs].sort((a, b) => a - b);
  const medianMs = percentile(sorted, 0.5);
  const p95Ms = percentile(sorted, 0.95);
  const maxGapMs = sorted.length > 0 ? sorted[sorted.length - 1] : 0;
  const r2 = (v) => Number((v || 0).toFixed(2));
  return {
    renderer: 'render-kernel-hwrt-v8',
    hostKind: spi.hostKind,
    v8Version: spi.v8Version ?? null,
    platform: spi.platform,
    arch: spi.arch,
    zeroNode: true,
    headless: cfg.headless,
    width: state.curWidth,
    height: state.curHeight,
    upscaleScale: state.upscaleScale,
    upscalePercent: Math.round(state.upscaleScale * 100),
    uiEnabled: cfg.uiEnabled,
    framesCompleted: finalStats.completedFrames,
    warmupFrames: cfg.warmupFrames,
    measuredFrames: frameTimesMs.length,
    totalWallMs: r2(performance.now() - totalStartMs),
    medianFrameMs: Number(medianMs.toFixed(3)),
    p95FrameMs: Number(p95Ms.toFixed(3)),
    maxGapMs: Number(maxGapMs.toFixed(3)),
    fps: Number((medianMs > 0 ? 1000 / medianMs : 0).toFixed(2)),
    startupMs: {
      rendererMs: r2(marks.rendererReadyAt - marks.sessionStartAt),
      sceneAssetsMs: r2(marks.sceneAssetsAt - marks.rendererReadyAt),
      sceneSetupMs: r2(marks.sceneSetupAt - marks.sceneAssetsAt),
      firstFrameMs: r2(marks.firstFrameAt - marks.sessionStartAt),
      giReadyMs: r2(marks.giReadyAt - marks.sessionStartAt),
    },
    adapterName: finalStats.adapterName,
    backendName: finalStats.backendName,
    rayQuery: finalStats.rayQuery === true,
    mode: state.mode,
    lightingMode: state.lightingMode,
    renderPath: state.renderPath,
    orbMode: state.orbMode,
    shadowMode: state.shadowMode,
    r1Water: state.r1Water,
    r1Glass: state.r1Glass,
    r1Clearcoat: state.r1Clearcoat,
    r1Fog: state.r1Fog,
    r1IesLight: state.r1IesLight,
    debugView: state.debugView,
    reflectionsEnabled: state.reflections,
    rtBlasCount: finalStats.rtBlasCount ?? 0,
    rtCompactedBlasCount: finalStats.rtCompactedBlasCount ?? 0,
    rtTlasInstanceCount: finalStats.rtTlasInstanceCount ?? 0,
    rtTriangleCount: finalStats.rtTriangleCount ?? 0,
    gpuMemoryMiB: r2((finalStats.gpuMemoryBytes ?? 0) / (1024 * 1024)),
    screenshotSaved: readbackSaved,
    screenshotName: readbackSaved ? cfg.screenshotName : null,
    rhiCapture,
  };
}

export async function runSponzaV8App() {
  const spi = createV8HostSpi();
  const fetcher = createNativePackageFetcher(spi);
  const rawArgs = Array.isArray(globalThis.__forgeaxHost?.args) ? globalThis.__forgeaxHost.args : [];
  const cfg = parseV8CliOptions(rawArgs);
  const marks = {
    sessionStartAt: performance.now(),
    rendererReadyAt: 0,
    sceneAssetsAt: 0,
    sceneSetupAt: 0,
    firstFrameAt: 0,
    giReadyAt: 0,
  };
  const showStartupCover = !cfg.headless && cfg.uiEnabled;
  const startup = showStartupCover ? createNativeSponzaStartup(cfg.mode, marks.sessionStartAt) : null;

  startup?.begin('renderer');
  const { kernel, host, initStats, outputIsBgra, dynamicGiHandle, upscalerHandle, autoExpHandle } =
    setupKernelAndHost(cfg);
  const state = createInitialState(kernel, initStats, cfg);
  upscalerHandle?.setRenderScale(state.upscaleScale);
  const debugUi = await initV8Hud(spi, state, cfg, showStartupCover);
  marks.rendererReadyAt = performance.now();
  startup?.finish('renderer');

  startup?.begin('scene-assets');
  const sceneSetupPromise = (async () => {
    const loaded = await setupPreCookedSponzaWorld(spi, fetcher, state, () => {
      marks.sceneAssetsAt = performance.now();
      startup?.finish('scene-assets');
      startup?.begin('scene-setup');
    });
    applyInitialPresetAndCamera(state, dynamicGiHandle, cfg);
    const orbs = createSponzaOrbSceneController(
      loaded.world,
      loaded.assets,
      createPreCookedMaterialLoader(loaded.extrasMeta.materials.orbs),
    );
    orbs.setCastShadow(state.lightShadows);
    orbs.setIndirectIntensity(state.indirectIntensity);
    if (state.orbMode !== 'off') await orbs.setMode(state.orbMode);
    const round1 = createSponzaRound1SceneController(
      loaded.world,
      loaded.assets,
      createV8Round1Loader(loaded.extrasMeta),
    );
    if (state.r1Water || state.r1Glass || state.r1Clearcoat || state.r1Fog || state.r1IesLight) {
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
  const aliveDuringStartup = await pumpStartupCover(
    kernel,
    host,
    debugUi,
    upscalerHandle,
    state,
    startup,
    sceneSetupPromise,
  );
  const { world, cameraEntity, sunEntity, orbs, round1 } = await sceneSetupPromise;
  marks.sceneSetupAt = performance.now();
  syncAutoUpscaleForResolution(state, upscalerHandle, debugUi);
  world.set(cameraEntity, CameraComponent, { aspect: state.curWidth / state.curHeight }).unwrap();
  if (showStartupCover) {
    dynamicGiHandle?.resetHistory();
    upscalerHandle?.resetHistory();
    autoExpHandle?.resetHistory();
  }
  startup?.finish('scene-setup');
  startup?.beginSceneFrames();

  const ctx = {
    kernel,
    spi,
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
    cfg,
  };
  const { readbackSaved, rhiCaptureInfo, frameTimesMs, totalStartMs } = await runFrameLoop(
    ctx,
    startup,
    aliveDuringStartup,
    outputIsBgra,
    marks,
  );

  startup?.stop('stopped');
  startup?.dispose();
  kernel.flush();
  const finalStats = kernel.getThreadStats().unwrap();
  const summary = buildSummary(
    finalStats,
    frameTimesMs,
    totalStartMs,
    state,
    cfg,
    spi,
    marks,
    readbackSaved,
    rhiCaptureInfo,
  );
  spi.writeDataAtomic(
    cfg.summaryName,
    new TextEncoder().encode(`${JSON.stringify(summary, null, 2)}\n`),
  );
  console.log(`[sponza-v8] summary=${JSON.stringify(summary)}`);
  debugUi?.dispose();
  host.dispose();
  kernel.dispose();
  globalThis.__forgeaxHost?.requestExit?.();
}

if (typeof globalThis.__forgeaxNative === 'object' && typeof globalThis.__forgeaxHost === 'object') {
  runSponzaV8App().catch((err) => {
    console.error('[sponza-v8] fatal:', err?.stack ?? err);
    globalThis.__forgeaxHost?.requestExit?.();
    throw err;
  });
}
