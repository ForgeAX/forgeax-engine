// Extracts camera, lights, skylight, fog, clear color, and tonemap inputs directly from Three.js objects
// for RenderKernel's KernelStandardSceneRenderer with zero ECS World dependency.

import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelStandardSkylightInput,
  KernelTonemapMode,
} from '@forgeax/engine-render-kernel';
import {
  ACESFilmicToneMapping,
  AgXToneMapping,
  type AmbientLight,
  type Camera,
  Color,
  CubeTexture,
  type DirectionalLight,
  Fog,
  FogExp2,
  type HemisphereLight,
  Matrix4,
  NeutralToneMapping,
  NoToneMapping,
  type Object3D,
  type PointLight,
  ReinhardToneMapping,
  Scene,
  type SpotLight,
  type Texture,
  type ToneMapping,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';

import { filteredEnvironmentSource } from '../render-targets';

export interface CollectedThreeLights {
  readonly directional: DirectionalLight[];
  readonly point: PointLight[];
  readonly spot: SpotLight[];
  readonly ambient: AmbientLight[];
  readonly hemisphere: HemisphereLight[];
}

export function createCollectedThreeLights(): CollectedThreeLights {
  return { directional: [], point: [], spot: [], ambient: [], hemisphere: [] };
}

export function resetCollectedThreeLights(lights: CollectedThreeLights): void {
  lights.directional.length = 0;
  lights.point.length = 0;
  lights.spot.length = 0;
  lights.ambient.length = 0;
  lights.hemisphere.length = 0;
}

export function classifyThreeLight(obj: Object3D, out: CollectedThreeLights): boolean {
  const rec = obj as Object3D & {
    isDirectionalLight?: boolean;
    isPointLight?: boolean;
    isSpotLight?: boolean;
    isAmbientLight?: boolean;
    isHemisphereLight?: boolean;
  };
  if (rec.isDirectionalLight) {
    out.directional.push(obj as DirectionalLight);
    return true;
  }
  if (rec.isPointLight) {
    out.point.push(obj as PointLight);
    return true;
  }
  if (rec.isSpotLight) {
    out.spot.push(obj as SpotLight);
    return true;
  }
  if (rec.isAmbientLight) {
    out.ambient.push(obj as AmbientLight);
    return true;
  }
  if (rec.isHemisphereLight) {
    out.hemisphere.push(obj as HemisphereLight);
    return true;
  }
  return false;
}

export function mapThreeToneMapping(mode: ToneMapping): KernelTonemapMode {
  if (mode === ACESFilmicToneMapping) return 'aces';
  if (mode === AgXToneMapping) return 'agx';
  if (mode === ReinhardToneMapping) return 'reinhard';
  if (mode === NeutralToneMapping) return 'neutral';
  if (mode === NoToneMapping) return 'none';
  return 'none';
}

const tempMat4 = new Matrix4();
const tempVecA = new Vector3();
const tempVecB = new Vector3();
const projScratch = new Float32Array(16);

export function extractDirectCameraInput(
  camera: Camera,
  scene: Object3D,
  viewProjOut: Float32Array,
  options: {
    readonly clearColor: Color;
    readonly clearAlpha: number;
    readonly clearColorOp?: 'clear' | 'load' | undefined;
    readonly clearDepthOp?: 'clear' | 'load' | undefined;
    readonly viewport?: readonly [number, number, number, number] | undefined;
    readonly scissor?: readonly [number, number, number, number] | undefined;
    readonly clippingPlane?: readonly [number, number, number, number] | undefined;
    readonly toneMapping: ToneMapping;
    readonly toneMappingExposure: number;
    readonly sampleCount?: 1 | 4 | undefined;
    readonly ao?: KernelStandardCameraInput['ao'] | undefined;
    readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
    readonly fxaa?: boolean | undefined;
    readonly isRenderTarget: boolean;
  },
): KernelStandardCameraInput {
  if (camera.coordinateSystem !== WebGPUCoordinateSystem) {
    camera.coordinateSystem = WebGPUCoordinateSystem;
    if ('updateProjectionMatrix' in camera && typeof camera.updateProjectionMatrix === 'function') {
      camera.updateProjectionMatrix();
    }
  }
  if (camera.parent === null) {
    camera.updateMatrixWorld();
  }
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  tempMat4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewProjOut.set(tempMat4.elements, 0);

  tempVecA.setFromMatrixPosition(camera.matrixWorld);
  let clearR = options.clearColor.r;
  let clearG = options.clearColor.g;
  let clearB = options.clearColor.b;
  let clearA = options.clearAlpha;
  if (scene instanceof Scene && scene.background instanceof Color) {
    clearR = scene.background.r;
    clearG = scene.background.g;
    clearB = scene.background.b;
    clearA = 1;
  }

  projScratch.set(camera.projectionMatrix.elements, 0);
  return {
    viewProj: viewProjOut,
    proj: projScratch,
    position: [tempVecA.x, tempVecA.y, tempVecA.z],
    clearColor: [clearR, clearG, clearB, clearA],
    ...(options.clearColorOp === undefined ? {} : { clearColorOp: options.clearColorOp }),
    ...(options.clearDepthOp === undefined ? {} : { clearDepthOp: options.clearDepthOp }),
    ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
    ...(options.scissor === undefined ? {} : { scissor: options.scissor }),
    ...(options.clippingPlane === undefined ? {} : { clippingPlane: options.clippingPlane }),
    exposure: options.toneMapping === NoToneMapping ? 1.0 : options.toneMappingExposure,
    tonemap: options.isRenderTarget ? 'none' : mapThreeToneMapping(options.toneMapping),
    cullMask: camera.layers.mask >>> 0,
    ...(options.sampleCount === undefined ? {} : { sampleCount: options.sampleCount }),
    ...(options.ao === undefined ? {} : { ao: options.ao }),
    ...(options.bloom === undefined ? {} : { bloom: options.bloom }),
    ...(options.fxaa === undefined ? {} : { fxaa: options.fxaa }),
  };
}

export function extractDirectFogInput(scene: Object3D): KernelStandardFogInput | undefined {
  if (!(scene instanceof Scene) || scene.fog == null) return undefined;
  if (scene.fog instanceof Fog) {
    return {
      mode: 'linear',
      color: [scene.fog.color.r, scene.fog.color.g, scene.fog.color.b],
      near: scene.fog.near,
      far: scene.fog.far,
      maxOpacity: 1,
    };
  }
  if (scene.fog instanceof FogExp2) {
    return {
      mode: 'exp2',
      color: [scene.fog.color.r, scene.fog.color.g, scene.fog.color.b],
      density: scene.fog.density,
      maxOpacity: 1,
    };
  }
  return undefined;
}

export function extractDirectBackgroundTexture(scene: Object3D): Texture | undefined {
  if (!(scene instanceof Scene) || scene.background == null || scene.background instanceof Color) {
    return undefined;
  }
  const bg = scene.background as unknown as { isTexture?: boolean };
  return bg.isTexture === true ? (scene.background as Texture) : undefined;
}

export function extractDirectEnvironmentTexture(scene: Object3D): {
  readonly texture: Texture | undefined;
  readonly intensity: number;
} {
  if (!(scene instanceof Scene) || scene.environment == null) {
    return { texture: undefined, intensity: 0 };
  }
  const intensity = Number.isFinite(scene.environmentIntensity)
    ? Math.max(0, scene.environmentIntensity)
    : 1;
  return { texture: scene.environment, intensity };
}

interface CachedEnvIrradiance {
  readonly version: number;
  readonly sky: readonly [number, number, number];
  readonly ground: readonly [number, number, number];
}

const envIrradianceCache = new WeakMap<Texture, CachedEnvIrradiance>();

export function registerDirectEnvironmentIrradiance(
  texture: Texture,
  sky: readonly [number, number, number],
  ground: readonly [number, number, number],
): void {
  envIrradianceCache.set(texture, { version: texture.version, sky, ground });
}

function sampleDataTextureHemisphere(
  data: ArrayLike<number>,
  width: number,
  height: number,
  scale: number,
): { readonly sky: [number, number, number]; readonly ground: [number, number, number] } {
  const totalPx = width * height;
  const channels = Math.max(1, Math.min(4, Math.floor(data.length / Math.max(1, totalPx))));
  const stepX = Math.max(1, Math.floor(width / 16));
  const stepY = Math.max(1, Math.floor(height / 8));
  let skyR = 0;
  let skyG = 0;
  let skyB = 0;
  let skyN = 0;
  let gndR = 0;
  let gndG = 0;
  let gndB = 0;
  let gndN = 0;
  const halfH = height * 0.5;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = (data[idx] ?? 0) * scale;
      const g = (channels >= 2 ? (data[idx + 1] ?? 0) : (data[idx] ?? 0)) * scale;
      const b = (channels >= 3 ? (data[idx + 2] ?? 0) : (data[idx] ?? 0)) * scale;
      if (y < halfH) {
        skyR += r;
        skyG += g;
        skyB += b;
        skyN += 1;
      } else {
        gndR += r;
        gndG += g;
        gndB += b;
        gndN += 1;
      }
    }
  }
  const sInv = skyN > 0 ? 1 / skyN : 0;
  const gInv = gndN > 0 ? 1 / gndN : sInv;
  return {
    sky: [skyR * sInv, skyG * sInv, skyB * sInv],
    ground: [gndR * gInv, gndG * gInv, gndB * gInv],
  };
}

function estimateEnvironmentIrradiance(env: Texture): CachedEnvIrradiance {
  const source = filteredEnvironmentSource(env) ?? env;
  const cached = envIrradianceCache.get(source);
  if (cached !== undefined && cached.version === source.version) return cached;
  let sky: [number, number, number] = [0.22, 0.24, 0.28];
  let ground: [number, number, number] = [0.12, 0.12, 0.14];
  const img = source.image as
    | { width?: number; height?: number; data?: ArrayBufferView }
    | unknown[]
    | null
    | undefined;
  if (
    !(source instanceof CubeTexture) &&
    img != null &&
    !Array.isArray(img) &&
    img.data !== undefined
  ) {
    const w = Math.max(1, Math.floor(img.width ?? 0));
    const h = Math.max(1, Math.floor(img.height ?? 0));
    if (img.data instanceof Float32Array) {
      const s = sampleDataTextureHemisphere(img.data, w, h, 1);
      sky = s.sky;
      ground = s.ground;
    } else if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
      const s = sampleDataTextureHemisphere(img.data, w, h, 1 / 255);
      sky = s.sky;
      ground = s.ground;
    }
  }
  const entry: CachedEnvIrradiance = { version: source.version, sky, ground };
  envIrradianceCache.set(source, entry);
  return entry;
}

function appendDirectionalLights(
  directional: readonly DirectionalLight[],
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
): void {
  for (const dir of directional) {
    dir.target.updateMatrixWorld();
    tempVecA.setFromMatrixPosition(dir.matrixWorld);
    tempVecB.setFromMatrixPosition(dir.target.matrixWorld);
    const dx = tempVecB.x - tempVecA.x;
    const dy = tempVecB.y - tempVecA.y;
    const dz = tempVecB.z - tempVecA.z;
    const len = Math.hypot(dx, dy, dz);
    const direction: [number, number, number] =
      len > 1e-5 ? [dx / len, dy / len, dz / len] : [0, -1, 0];
    const cam = dir.shadow?.camera;
    const shadowDist = cam !== undefined ? Math.max(4, Math.abs(cam.right - cam.left)) : 24;
    const castShadow = shadowMapEnabled && dir.castShadow && state.nextShadowSlot === 0;
    if (castShadow) state.nextShadowSlot = 1;
    lights.push({
      id: state.nextId++,
      kind: 'directional',
      direction,
      color: [dir.color.r, dir.color.g, dir.color.b],
      intensity: dir.intensity,
      castShadow,
      shadowDistance: shadowDist,
      shadowTarget: [tempVecB.x, tempVecB.y, tempVecB.z],
    });
  }
}

function appendLocalLights(
  point: readonly PointLight[],
  spot: readonly SpotLight[],
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
): void {
  for (const pt of point) {
    tempVecA.setFromMatrixPosition(pt.matrixWorld);
    const castShadow = shadowMapEnabled && pt.castShadow && state.nextShadowSlot < 4;
    const slotOneBased = castShadow ? ++state.nextShadowSlot : 0;
    lights.push({
      id: state.nextId++,
      kind: 'point',
      position: [tempVecA.x, tempVecA.y, tempVecA.z],
      direction: [0, -1, 0],
      color: [pt.color.r, pt.color.g, pt.color.b],
      intensity: pt.intensity,
      range: pt.distance > 0 ? pt.distance : 1e9,
      decay: pt.decay,
      castShadow,
      cascadeCount: slotOneBased,
      shadowNear: pt.shadow?.camera?.near,
      shadowDistance: pt.shadow?.camera?.far ?? (pt.distance > 0 ? pt.distance : 30),
    });
  }

  for (const sp of spot) {
    sp.target.updateMatrixWorld();
    tempVecA.setFromMatrixPosition(sp.matrixWorld);
    tempVecB.setFromMatrixPosition(sp.target.matrixWorld);
    const dx = tempVecB.x - tempVecA.x;
    const dy = tempVecB.y - tempVecA.y;
    const dz = tempVecB.z - tempVecA.z;
    const len = Math.hypot(dx, dy, dz);
    const castShadow = shadowMapEnabled && sp.castShadow && state.nextShadowSlot < 4;
    const slotOneBased = castShadow ? ++state.nextShadowSlot : 0;
    const outerCos = Math.cos(sp.angle);
    const innerCos = Math.cos(sp.angle * (1 - sp.penumbra));
    lights.push({
      id: state.nextId++,
      kind: 'spot',
      position: [tempVecA.x, tempVecA.y, tempVecA.z],
      direction: len > 1e-5 ? [dx / len, dy / len, dz / len] : [0, -1, 0],
      color: [sp.color.r, sp.color.g, sp.color.b],
      intensity: sp.intensity,
      range: sp.distance > 0 ? sp.distance : 1e9,
      outerConeCos: outerCos,
      innerConeCos: innerCos,
      decay: sp.decay,
      castShadow,
      cascadeCount: slotOneBased,
      shadowNear: sp.shadow?.camera?.near,
      shadowTarget: [tempVecB.x, tempVecB.y, tempVecB.z],
      shadowDistance: sp.shadow?.camera?.far ?? (sp.distance > 0 ? sp.distance : 40),
    });
  }
}

function extractDirectSkylight(
  collected: CollectedThreeLights,
  scene?: Object3D,
): KernelStandardSkylightInput {
  let skyR = 0;
  let skyG = 0;
  let skyB = 0;
  let gndR = 0;
  let gndG = 0;
  let gndB = 0;
  for (const amb of collected.ambient) {
    skyR += amb.color.r * amb.intensity;
    skyG += amb.color.g * amb.intensity;
    skyB += amb.color.b * amb.intensity;
    gndR += amb.color.r * amb.intensity;
    gndG += amb.color.g * amb.intensity;
    gndB += amb.color.b * amb.intensity;
  }
  for (const hemi of collected.hemisphere) {
    skyR += hemi.color.r * hemi.intensity;
    skyG += hemi.color.g * hemi.intensity;
    skyB += hemi.color.b * hemi.intensity;
    gndR += hemi.groundColor.r * hemi.intensity;
    gndG += hemi.groundColor.g * hemi.intensity;
    gndB += hemi.groundColor.b * hemi.intensity;
  }
  let hasEnv = false;
  if (scene instanceof Scene && scene.environment != null) {
    const envIntensity = Number.isFinite(scene.environmentIntensity)
      ? Math.max(0, scene.environmentIntensity)
      : 1;
    if (envIntensity > 0) {
      const irr = estimateEnvironmentIrradiance(scene.environment);
      skyR += irr.sky[0] * envIntensity;
      skyG += irr.sky[1] * envIntensity;
      skyB += irr.sky[2] * envIntensity;
      gndR += irr.ground[0] * envIntensity;
      gndG += irr.ground[1] * envIntensity;
      gndB += irr.ground[2] * envIntensity;
      hasEnv = true;
    }
  }
  const hasAmbient = hasEnv || collected.ambient.length > 0 || collected.hemisphere.length > 0;
  return hasAmbient
    ? { skyColor: [skyR, skyG, skyB], groundColor: [gndR, gndG, gndB], intensity: 1.0 }
    : { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 };
}

export function extractDirectLighting(
  collected: CollectedThreeLights,
  shadowMapEnabled: boolean,
  scene?: Object3D,
): {
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: KernelStandardSkylightInput;
} {
  const lights: KernelStandardLightInput[] = [];
  const state = { nextId: 1, nextShadowSlot: 0 };
  appendDirectionalLights(collected.directional, shadowMapEnabled, lights, state);
  appendLocalLights(collected.point, collected.spot, shadowMapEnabled, lights, state);
  return { lights, skylight: extractDirectSkylight(collected, scene) };
}
