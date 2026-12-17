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
  BasicShadowMap,
  type Camera,
  Color,
  CubeReflectionMapping,
  CubeRefractionMapping,
  CubeTexture,
  DataUtils,
  type DirectionalLight,
  EquirectangularReflectionMapping,
  EquirectangularRefractionMapping,
  Euler,
  Fog,
  FogExp2,
  type HemisphereLight,
  LinearFilter,
  Matrix4,
  NeutralToneMapping,
  NoToneMapping,
  type Object3D,
  PCFShadowMap,
  type PointLight,
  ReinhardToneMapping,
  Scene,
  type ShadowMapType,
  type SpotLight,
  type Texture,
  type ToneMapping,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';

import { filteredEnvironmentSource } from '../environment-source';
import { ThreeCompatibilityError } from '../errors';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';

export interface RectAreaLightLike extends Object3D {
  readonly color: Color;
  readonly intensity: number;
  readonly width: number;
  readonly height: number;
}

export interface CollectedThreeLights {
  readonly directional: DirectionalLight[];
  readonly point: PointLight[];
  readonly spot: SpotLight[];
  readonly rect: RectAreaLightLike[];
  readonly ambient: AmbientLight[];
  readonly hemisphere: HemisphereLight[];
}

export function createCollectedThreeLights(): CollectedThreeLights {
  return { directional: [], point: [], spot: [], rect: [], ambient: [], hemisphere: [] };
}

export function resetCollectedThreeLights(lights: CollectedThreeLights): void {
  lights.directional.length = 0;
  lights.point.length = 0;
  lights.spot.length = 0;
  lights.rect.length = 0;
  lights.ambient.length = 0;
  lights.hemisphere.length = 0;
}

export function classifyThreeLight(obj: Object3D, out: CollectedThreeLights): boolean {
  const rec = obj as Object3D & {
    isDirectionalLight?: boolean;
    isPointLight?: boolean;
    isSpotLight?: boolean;
    isRectAreaLight?: boolean;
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
  if (rec.isRectAreaLight) {
    out.rect.push(obj as RectAreaLightLike);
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
const tempProjMat4 = new Matrix4();
const tempVecA = new Vector3();
const tempVecB = new Vector3();
const tempVecUp = new Vector3();
const projScratch = new Float32Array(16);
const viewScratch = new Float32Array(16);
const dirShadowCascadeVpScratches = [
  new Float32Array(16),
  new Float32Array(16),
  new Float32Array(16),
  new Float32Array(16),
] as const;

function resolveOptionalCameraPostFields(options: {
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly scissor?: readonly [number, number, number, number] | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardCameraInput['ao'] | undefined;
  readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: KernelStandardCameraInput['outputEffects'] | undefined;
  readonly motionBlur?: KernelStandardCameraInput['motionBlur'] | undefined;
}): Partial<KernelStandardCameraInput> {
  return {
    ...(options.clearColorOp === undefined ? {} : { clearColorOp: options.clearColorOp }),
    ...(options.clearDepthOp === undefined ? {} : { clearDepthOp: options.clearDepthOp }),
    ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
    ...(options.scissor === undefined ? {} : { scissor: options.scissor }),
    ...(options.clippingPlane === undefined ? {} : { clippingPlane: options.clippingPlane }),
    ...(options.sampleCount === undefined ? {} : { sampleCount: options.sampleCount }),
    ...(options.ao === undefined ? {} : { ao: options.ao }),
    ...(options.bloom === undefined ? {} : { bloom: options.bloom }),
    ...(options.fxaa === undefined ? {} : { fxaa: options.fxaa }),
    ...(options.outputEffects === undefined ? {} : { outputEffects: options.outputEffects }),
    ...(options.motionBlur === undefined ? {} : { motionBlur: options.motionBlur }),
  };
}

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
    readonly honorMaterialToneMapped?: boolean | undefined;
    readonly sampleCount?: 1 | 4 | undefined;
    readonly ao?: KernelStandardCameraInput['ao'] | undefined;
    readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
    readonly fxaa?: boolean | undefined;
    readonly outputEffects?: KernelStandardCameraInput['outputEffects'] | undefined;
    readonly motionBlur?: KernelStandardCameraInput['motionBlur'] | undefined;
    readonly isRenderTarget: boolean;
  },
): KernelStandardCameraInput {
  if (camera.parent === null && camera.matrixWorldAutoUpdate === true) {
    camera.updateMatrixWorld();
  }
  projScratch.set(camera.projectionMatrix.elements, 0);
  if (camera.coordinateSystem !== WebGPUCoordinateSystem) {
    projScratch[2] = 0.5 * (projScratch[2] as number) + 0.5 * (projScratch[3] as number);
    projScratch[6] = 0.5 * (projScratch[6] as number) + 0.5 * (projScratch[7] as number);
    projScratch[10] = 0.5 * (projScratch[10] as number) + 0.5 * (projScratch[11] as number);
    projScratch[14] = 0.5 * (projScratch[14] as number) + 0.5 * (projScratch[15] as number);
  }
  // RenderKernel main scene depth uses Reverse-Z [1, 0] (near = 1, far = 0, depthCompare = 'greater-equal').
  projScratch[2] = (projScratch[3] as number) - (projScratch[2] as number);
  projScratch[6] = (projScratch[7] as number) - (projScratch[6] as number);
  projScratch[10] = (projScratch[11] as number) - (projScratch[10] as number);
  projScratch[14] = (projScratch[15] as number) - (projScratch[14] as number);
  tempProjMat4.fromArray(projScratch);
  tempMat4.multiplyMatrices(tempProjMat4, camera.matrixWorldInverse);
  viewProjOut.set(tempMat4.elements, 0);

  if (camera.matrixWorldAutoUpdate === false) {
    tempMat4.copy(camera.matrixWorldInverse).invert();
    tempVecA.setFromMatrixPosition(tempMat4);
  } else {
    tempVecA.setFromMatrixPosition(camera.matrixWorld);
  }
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

  viewScratch.set(camera.matrixWorldInverse.elements, 0);
  const premul = options.isRenderTarget === true ? 1 : clearA;
  return {
    viewProj: viewProjOut,
    view: viewScratch,
    proj: projScratch,
    position: [tempVecA.x, tempVecA.y, tempVecA.z],
    clearColor: [clearR * premul, clearG * premul, clearB * premul, clearA],
    exposure:
      options.isRenderTarget || options.toneMapping === NoToneMapping
        ? 1.0
        : options.toneMappingExposure,
    tonemap: options.isRenderTarget ? 'none' : mapThreeToneMapping(options.toneMapping),
    ...(options.isRenderTarget !== true && options.honorMaterialToneMapped === true
      ? { honorMaterialToneMapped: true }
      : {}),
    cullMask: camera.layers.mask >>> 0,
    ...resolveOptionalCameraPostFields(options),
  };
}

function enqueueNodeRecordChildren(rec: Record<string, unknown>, queue: unknown[]): void {
  for (const v of Object.values(rec)) {
    if (v == null || typeof v !== 'object') continue;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && i < 6; i++) queue.push(v[i]);
    } else if ((v as Record<string, unknown>).isNode === true) {
      queue.push(v);
    }
  }
}

function readNodeColorSample(val: unknown): readonly [number, number, number] | undefined {
  if (val instanceof Color) return [val.r, val.g, val.b];
  if (!(val instanceof Vector3)) return undefined;
  if (val.x < 0 || val.y < 0 || val.z < 0 || val.x > 1.5 || val.y > 1.5 || val.z > 1.5) {
    return undefined;
  }
  if (val.x <= 0.002 && val.y <= 0.002 && val.z <= 0.002) return undefined;
  if (Math.abs(val.x + val.y + val.z - 1.0) <= 0.01) return undefined;
  // Skip unit direction vectors (sunDir / cityDir) and tiny offsets.
  const lenSq = val.x * val.x + val.y * val.y + val.z * val.z;
  if (Math.abs(lenSq - 1.0) <= 0.02) return undefined;
  return [val.x, val.y, val.z];
}

function extractColorFromNodeGraph(root: unknown): [number, number, number] | undefined {
  if (root == null || typeof root !== 'object') return undefined;
  const seen = new Set<object>();
  const queue: unknown[] = [root];
  let steps = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  while (queue.length > 0 && steps < 96) {
    const cur = queue.shift();
    if (cur == null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    steps++;
    const rec = cur as Record<string, unknown>;
    const sample = readNodeColorSample(rec.value);
    if (sample !== undefined) {
      sumR += sample[0];
      sumG += sample[1];
      sumB += sample[2];
      count++;
      continue;
    }
    enqueueNodeRecordChildren(rec, queue);
  }
  if (count === 0) return undefined;
  return [sumR / count, sumG / count, sumB / count];
}

function applyFogNodeSample(
  rec: Record<string, unknown>,
  state: { density: number; heightFalloff: number; maxOpacity: number; foundDensity: boolean },
): void {
  if (typeof rec.value !== 'number' || !Number.isFinite(rec.value)) return;
  const v = rec.value;
  if (rec.isUniformNode === true) {
    if (!state.foundDensity && v >= 0.0001 && v <= 0.04) {
      state.density = v;
      state.foundDensity = true;
    } else if (v >= 0.4 && v <= 0.98) {
      state.maxOpacity = v;
    }
    return;
  }
  if (rec.isConstNode === true && v <= -0.01 && v >= -0.25) {
    state.heightFalloff = -v;
  }
}

function extractFogDensityFromNodeGraph(root: unknown): {
  readonly density: number;
  readonly heightFalloff: number;
  readonly maxOpacity: number;
} {
  const state = { density: 0.0025, heightFalloff: 0.04, maxOpacity: 0.85, foundDensity: false };
  if (root == null || typeof root !== 'object') {
    return {
      density: state.density,
      heightFalloff: state.heightFalloff,
      maxOpacity: state.maxOpacity,
    };
  }
  const seen = new Set<object>();
  const queue: unknown[] = [root];
  let steps = 0;
  while (queue.length > 0 && steps < 96) {
    const cur = queue.shift();
    if (cur == null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    steps++;
    const rec = cur as Record<string, unknown>;
    applyFogNodeSample(rec, state);
    enqueueNodeRecordChildren(rec, queue);
  }
  return {
    density: state.density,
    heightFalloff: state.heightFalloff,
    maxOpacity: state.maxOpacity,
  };
}

export function extractDirectFogInput(
  scene: Object3D,
  ledger?: DirectCompatibilityLedger,
): KernelStandardFogInput | undefined {
  if (!(scene instanceof Scene)) return undefined;
  if (scene.fog != null) {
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
    ledger?.recordOnce(scene.fog, {
      severity: 'dropped',
      subsystem: 'scene',
      code: 'unsupported-fog-type',
      detail: `${describeThreeOwner(scene.fog)} is not supported by direct-kernel`,
      owner: describeThreeOwner(scene),
    });
    return undefined;
  }
  const fogNode = (scene as unknown as { readonly fogNode?: Record<string, unknown> | null })
    .fogNode;
  if (fogNode == null || typeof fogNode !== 'object') return undefined;
  const rawInputs = Array.isArray(fogNode.rawInputs) ? fogNode.rawInputs : undefined;
  const colorRoot = rawInputs?.[0] ?? fogNode.colorNode;
  const factorRoot = rawInputs?.[1] ?? fogNode.factorNode;
  const color = extractColorFromNodeGraph(colorRoot);
  if (color === undefined) {
    ledger?.recordOnce(fogNode, {
      severity: 'dropped',
      subsystem: 'scene',
      code: 'fog-node-unsupported',
      detail: 'scene.fogNode color/density could not be extracted for direct-kernel fog',
      owner: describeThreeOwner(scene),
    });
    return undefined;
  }
  const { density, heightFalloff, maxOpacity } = extractFogDensityFromNodeGraph(factorRoot);
  ledger?.recordOnce(fogNode, {
    severity: 'approximated',
    subsystem: 'scene',
    code: 'fog-node-approximated',
    detail: `scene.fogNode approximated as exponential height fog (density=${density.toFixed(4)}, heightFalloff=${heightFalloff.toFixed(3)})`,
    owner: describeThreeOwner(scene),
  });
  return {
    mode: 'exp',
    color,
    density,
    heightFalloff,
    maxOpacity,
  };
}

export interface DirectBackgroundTextureInfo {
  readonly texture: Texture | undefined;
  readonly isEnvironment: boolean;
  readonly intensity: number;
  readonly blurriness: number;
  /** Row-major 3x3 transpose (= inverse) of `makeRotationFromEuler(scene.backgroundRotation)`, or `undefined` when identity. */
  readonly rotationRows?: EnvRotationMatrix3Rows | undefined;
}

const CUBE_UV_REFLECTION_MAPPING = 306;

function isEnvironmentBackgroundTexture(texture: Texture): boolean {
  if (
    texture instanceof CubeTexture ||
    (texture as { readonly isCubeTexture?: boolean }).isCubeTexture === true
  ) {
    return true;
  }
  if (filteredEnvironmentSource(texture) !== undefined) {
    return true;
  }
  const mapping = Number(texture.mapping);
  return (
    mapping === EquirectangularReflectionMapping ||
    mapping === EquirectangularRefractionMapping ||
    mapping === CubeReflectionMapping ||
    mapping === CubeRefractionMapping ||
    mapping === CUBE_UV_REFLECTION_MAPPING
  );
}

export function extractDirectBackgroundInfo(
  scene: Object3D,
  ledger?: DirectCompatibilityLedger,
): DirectBackgroundTextureInfo {
  if (!(scene instanceof Scene)) {
    return { texture: undefined, isEnvironment: false, intensity: 1, blurriness: 0 };
  }
  const bgNode = (scene as unknown as { readonly backgroundNode?: object | null }).backgroundNode;
  if (bgNode != null && typeof bgNode === 'object') {
    ledger?.recordOnce(bgNode, {
      severity: 'dropped',
      subsystem: 'scene',
      code: 'background-node-unsupported',
      detail: 'scene.backgroundNode TSL background is not lowered by direct-kernel',
      owner: describeThreeOwner(scene),
    });
  }
  if (scene.background == null || scene.background instanceof Color) {
    return { texture: undefined, isEnvironment: false, intensity: 1, blurriness: 0 };
  }
  const bg = scene.background as unknown as { isTexture?: boolean };
  if (bg.isTexture !== true) {
    return { texture: undefined, isEnvironment: false, intensity: 1, blurriness: 0 };
  }
  const texture = scene.background as Texture;
  const rawInt = (scene as Scene & { readonly backgroundIntensity?: number }).backgroundIntensity;
  const intensity = typeof rawInt === 'number' && Number.isFinite(rawInt) ? Math.max(0, rawInt) : 1;
  const rawBlur = (scene as Scene & { readonly backgroundBlurriness?: number })
    .backgroundBlurriness;
  const blurriness =
    typeof rawBlur === 'number' && Number.isFinite(rawBlur) ? Math.max(0, Math.min(1, rawBlur)) : 0;
  const isEnvironment = isEnvironmentBackgroundTexture(texture);
  const rot = isEnvironment
    ? extractEulerRotationRows(
        (
          scene as Scene & {
            readonly backgroundRotation?: {
              readonly x?: number;
              readonly y?: number;
              readonly z?: number;
              readonly order?: string;
            };
          }
        ).backgroundRotation,
      )
    : {};
  return {
    texture,
    isEnvironment,
    intensity,
    blurriness,
    ...(rot.rotationRows === undefined ? {} : { rotationRows: rot.rotationRows }),
  };
}

export function extractDirectBackgroundTexture(
  scene: Object3D,
  ledger?: DirectCompatibilityLedger,
): Texture | undefined {
  return extractDirectBackgroundInfo(scene, ledger).texture;
}

export type EnvRotationMatrix3Rows = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface DirectEnvironmentTextureInfo {
  readonly texture: Texture | undefined;
  readonly intensity: number;
  /** Row-major 3x3 transpose (= inverse) of `makeRotationFromEuler(scene.environmentRotation)`, or `undefined` when identity. */
  readonly rotationRows?: EnvRotationMatrix3Rows | undefined;
  readonly rotationKey?: string | undefined;
}

const tempEnvRotMat4 = new Matrix4();
const tempEnvRotEuler = new Euler();

function extractEulerRotationRows(
  rot:
    | {
        readonly x?: number;
        readonly y?: number;
        readonly z?: number;
        readonly order?: string;
      }
    | null
    | undefined,
): {
  readonly rotationRows?: EnvRotationMatrix3Rows | undefined;
  readonly rotationKey?: string | undefined;
} {
  if (rot === undefined || rot === null) return {};
  const rx = Number.isFinite(rot.x) ? (rot.x as number) : 0;
  const ry = Number.isFinite(rot.y) ? (rot.y as number) : 0;
  const rz = Number.isFinite(rot.z) ? (rot.z as number) : 0;
  if (Math.abs(rx) < 1e-6 && Math.abs(ry) < 1e-6 && Math.abs(rz) < 1e-6) {
    return {};
  }
  const order = typeof rot.order === 'string' && rot.order.length === 3 ? rot.order : 'XYZ';
  tempEnvRotEuler.set(rx, ry, rz, order as Euler['order']);
  // Match Three.js `materialEnvRotation` / `backgroundRotation`: transpose (= inverse) of `makeRotationFromEuler(rotation)`.
  tempEnvRotMat4.makeRotationFromEuler(tempEnvRotEuler).transpose();
  const e = tempEnvRotMat4.elements;
  if (
    Math.abs((e[0] as number) - 1) < 1e-6 &&
    Math.abs((e[5] as number) - 1) < 1e-6 &&
    Math.abs((e[10] as number) - 1) < 1e-6
  ) {
    return {};
  }
  const rows: EnvRotationMatrix3Rows = [
    e[0] as number,
    e[4] as number,
    e[8] as number,
    e[1] as number,
    e[5] as number,
    e[9] as number,
    e[2] as number,
    e[6] as number,
    e[10] as number,
  ];
  const key = rows.map((v) => Math.round(v * 1e5)).join(',');
  return { rotationRows: rows, rotationKey: key };
}

function extractEnvironmentRotation(scene: Scene): {
  readonly rotationRows?: EnvRotationMatrix3Rows | undefined;
  readonly rotationKey?: string | undefined;
} {
  return extractEulerRotationRows(
    (
      scene as Scene & {
        readonly environmentRotation?: {
          readonly x?: number;
          readonly y?: number;
          readonly z?: number;
          readonly order?: string;
        };
      }
    ).environmentRotation,
  );
}

export function extractDirectEnvironmentTexture(scene: Object3D): DirectEnvironmentTextureInfo {
  if (!(scene instanceof Scene) || scene.environment == null) {
    return { texture: undefined, intensity: 0 };
  }
  const intensity = Number.isFinite(scene.environmentIntensity)
    ? Math.max(0, scene.environmentIntensity)
    : 1;
  const rot = extractEnvironmentRotation(scene);
  return {
    texture: scene.environment,
    intensity,
    ...(rot.rotationRows === undefined ? {} : { rotationRows: rot.rotationRows }),
    ...(rot.rotationKey === undefined ? {} : { rotationKey: rot.rotationKey }),
  };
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
  flipY: boolean,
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
    const wRow = Math.sin(((y + 0.5) / height) * Math.PI);
    const isSky = flipY ? y < halfH : y >= halfH;
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = (data[idx] ?? 0) * scale;
      const g = (channels >= 2 ? (data[idx + 1] ?? 0) : (data[idx] ?? 0)) * scale;
      const b = (channels >= 3 ? (data[idx + 2] ?? 0) : (data[idx] ?? 0)) * scale;
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
      if (isSky) {
        skyR += r * wRow;
        skyG += g * wRow;
        skyB += b * wRow;
        skyN += wRow;
      } else {
        gndR += r * wRow;
        gndG += g * wRow;
        gndB += b * wRow;
        gndN += wRow;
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

function sampleHalfFloatTextureHemisphere(
  data: Uint16Array,
  width: number,
  height: number,
  flipY: boolean,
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
    const wRow = Math.sin(((y + 0.5) / height) * Math.PI);
    const isSky = flipY ? y < halfH : y >= halfH;
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = DataUtils.fromHalfFloat(data[idx] ?? 0);
      const g = channels >= 2 ? DataUtils.fromHalfFloat(data[idx + 1] ?? 0) : r;
      const b = channels >= 3 ? DataUtils.fromHalfFloat(data[idx + 2] ?? 0) : r;
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
      if (isSky) {
        skyR += r * wRow;
        skyG += g * wRow;
        skyB += b * wRow;
        skyN += wRow;
      } else {
        gndR += r * wRow;
        gndG += g * wRow;
        gndB += b * wRow;
        gndN += wRow;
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
  const flipY = source.flipY !== false;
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
      const s = sampleDataTextureHemisphere(img.data, w, h, 1, flipY);
      sky = s.sky;
      ground = s.ground;
    } else if (img.data instanceof Uint16Array) {
      const s = sampleHalfFloatTextureHemisphere(img.data, w, h, flipY);
      sky = s.sky;
      ground = s.ground;
    } else if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
      const s = sampleDataTextureHemisphere(img.data, w, h, 1 / 255, flipY);
      sky = s.sky;
      ground = s.ground;
    }
  }
  const entry: CachedEnvIrradiance = { version: source.version, sky, ground };
  envIrradianceCache.set(source, entry);
  return entry;
}

function resolveShadowLayerMask(
  shadowCam: { readonly layers: { readonly mask: number } } | undefined,
  cameraLayerMask: number | undefined,
): number | undefined {
  if (shadowCam === undefined) {
    return cameraLayerMask === undefined ? undefined : cameraLayerMask >>> 0;
  }
  const mask = shadowCam.layers.mask >>> 0;
  // Match Three.js ShadowNode.updateShadow(): inherit the main camera's layers
  // whenever shadow.camera.layers has only the default layer 0 bit enabled.
  if (cameraLayerMask !== undefined && (mask & 0xffff_fffe) === 0) {
    return cameraLayerMask >>> 0;
  }
  return mask;
}

function buildDirectionalShadowViewProj(
  cam: DirectionalLight['shadow']['camera'],
  eye: Vector3,
  target: Vector3,
  dirY: number,
  out: Float32Array,
): Float32Array | undefined {
  if (
    !Number.isFinite(cam.left) ||
    !Number.isFinite(cam.right) ||
    !Number.isFinite(cam.bottom) ||
    !Number.isFinite(cam.top) ||
    !Number.isFinite(cam.near) ||
    !Number.isFinite(cam.far) ||
    cam.right <= cam.left ||
    cam.top <= cam.bottom ||
    cam.far <= cam.near
  ) {
    return undefined;
  }
  const zoom = cam.zoom > 0 && Number.isFinite(cam.zoom) ? cam.zoom : 1;
  const dxHalf = (cam.right - cam.left) / (2 * zoom);
  const dyHalf = (cam.top - cam.bottom) / (2 * zoom);
  const cx = (cam.right + cam.left) * 0.5;
  const cy = (cam.top + cam.bottom) * 0.5;
  if (Math.abs(dirY) > 0.999) {
    tempVecUp.set(0, 0, 1);
  } else {
    tempVecUp.copy(cam.up);
    if (tempVecUp.lengthSq() < 1e-6) tempVecUp.set(0, 1, 0);
  }
  tempMat4.identity();
  tempMat4.lookAt(eye, target, tempVecUp);
  tempMat4.setPosition(eye);
  tempMat4.invert();
  // Reverse-Z WebGPU [1, 0] shadow ortho (near -> 1.0, far -> 0.0) matching kernelMat4OrthoReverseZ.
  tempProjMat4.makeOrthographic(
    cx - dxHalf,
    cx + dxHalf,
    cy + dyHalf,
    cy - dyHalf,
    cam.far,
    cam.near,
    WebGPUCoordinateSystem,
  );
  tempProjMat4.multiply(tempMat4);
  out.set(tempProjMat4.elements, 0);
  return out;
}

function directionalShadowHalfExtent(
  cam: DirectionalLight['shadow']['camera'] | undefined,
): number | undefined {
  if (
    cam === undefined ||
    !Number.isFinite(cam.left) ||
    !Number.isFinite(cam.right) ||
    !Number.isFinite(cam.bottom) ||
    !Number.isFinite(cam.top) ||
    !Number.isFinite(cam.near) ||
    !Number.isFinite(cam.far) ||
    cam.right <= cam.left ||
    cam.top <= cam.bottom ||
    cam.far <= cam.near
  ) {
    return undefined;
  }
  const zoom = cam.zoom > 0 && Number.isFinite(cam.zoom) ? cam.zoom : 1;
  return Math.max(cam.right - cam.left, cam.top - cam.bottom) / (2 * zoom);
}

function isShadowOnlyDirectionalLight(dir: DirectionalLight): boolean {
  const c = dir.color;
  const zeroColor = c !== undefined && c.r <= 1e-6 && c.g <= 1e-6 && c.b <= 1e-6;
  const flagged =
    (dir.userData as { readonly shadowOnly?: boolean } | undefined)?.shadowOnly === true;
  return zeroColor || flagged;
}

function isDynamicOnlyShadowLight(dir: DirectionalLight): boolean {
  return (dir.shadow as { readonly _dynShadowOnly?: boolean } | undefined)?._dynShadowOnly === true;
}

function readDirectionalLightAxis(
  dir: DirectionalLight,
  eyeOut: Vector3,
  targetOut: Vector3,
): { readonly direction: [number, number, number]; readonly len: number } {
  dir.target.updateMatrixWorld();
  eyeOut.setFromMatrixPosition(dir.matrixWorld);
  targetOut.setFromMatrixPosition(dir.target.matrixWorld);
  const dx = targetOut.x - eyeOut.x;
  const dy = targetOut.y - eyeOut.y;
  const dz = targetOut.z - eyeOut.z;
  const len = Math.hypot(dx, dy, dz);
  return {
    direction: len > 1e-5 ? [dx / len, dy / len, dz / len] : [0, -1, 0],
    len,
  };
}

interface DirectionalCascadeMember {
  readonly light: DirectionalLight;
  readonly halfExtent: number;
  readonly eye: [number, number, number];
  readonly target: [number, number, number];
  readonly direction: [number, number, number];
}

interface DirectionalCascadePlan {
  readonly primary: DirectionalLight;
  readonly primaryHalfExtent: number | undefined;
  readonly auxiliaries: readonly DirectionalCascadeMember[];
}

function tryBuildAuxiliaryCascadeMember(
  aux: DirectionalLight,
  primary: DirectionalLight,
  primaryHalf: number,
  pDir: readonly [number, number, number],
): DirectionalCascadeMember | undefined {
  if (aux === primary || !aux.castShadow || aux.intensity <= 0) return undefined;
  if ((aux.shadow?.intensity ?? 1) <= 0 || !isShadowOnlyDirectionalLight(aux)) return undefined;
  if (isDynamicOnlyShadowLight(aux) || aux.target === undefined) return undefined;
  const auxHalf = directionalShadowHalfExtent(aux.shadow?.camera);
  if (auxHalf === undefined || auxHalf <= primaryHalf * 1.05) return undefined;
  const auxAxis = readDirectionalLightAxis(aux, tempVecA, tempVecB);
  if (auxAxis.len <= 1e-5) return undefined;
  const dot =
    auxAxis.direction[0] * pDir[0] +
    auxAxis.direction[1] * pDir[1] +
    auxAxis.direction[2] * pDir[2];
  if (dot <= 0.999) return undefined;
  return {
    light: aux,
    halfExtent: auxHalf,
    eye: [tempVecA.x, tempVecA.y, tempVecA.z],
    target: [tempVecB.x, tempVecB.y, tempVecB.z],
    direction: auxAxis.direction,
  };
}

function collectDirectionalCascadePlan(
  directional: readonly DirectionalLight[],
): DirectionalCascadePlan | undefined {
  let primary: DirectionalLight | undefined;
  for (const dir of directional) {
    if (!dir.castShadow || dir.intensity <= 0) continue;
    if (!isShadowOnlyDirectionalLight(dir)) {
      primary = dir;
      break;
    }
    primary ??= dir;
  }
  if (primary === undefined) return undefined;
  if (primary.target === undefined) {
    return { primary, primaryHalfExtent: undefined, auxiliaries: [] };
  }
  const primaryAxis = readDirectionalLightAxis(primary, tempVecA, tempVecB);
  const primaryHalf = directionalShadowHalfExtent(primary.shadow?.camera);
  if (primaryHalf === undefined || primaryAxis.len <= 1e-5) {
    return { primary, primaryHalfExtent: primaryHalf, auxiliaries: [] };
  }
  const candidates: DirectionalCascadeMember[] = [];
  for (const aux of directional) {
    const member = tryBuildAuxiliaryCascadeMember(aux, primary, primaryHalf, primaryAxis.direction);
    if (member !== undefined) candidates.push(member);
  }
  candidates.sort((a, b) => a.halfExtent - b.halfExtent);
  return {
    primary,
    primaryHalfExtent: primaryHalf,
    auxiliaries: candidates.length > 3 ? candidates.slice(0, 3) : candidates,
  };
}

function packDirectionalCascades(
  primaryEye: [number, number, number],
  primaryVp: Float32Array,
  primaryLayerMask: number | undefined,
  plan: DirectionalCascadePlan,
  cameraLayerMask: number | undefined,
):
  | {
      readonly cascadeCount: number;
      readonly shadowCascadeVps: readonly Float32Array[];
      readonly shadowCascadePositions: readonly (readonly [number, number, number])[];
      readonly shadowCascadeSplits: readonly number[];
      readonly shadowCascadeLayerMasks: readonly number[];
    }
  | undefined {
  if (plan.auxiliaries.length === 0 || plan.primaryHalfExtent === undefined) return undefined;
  const vps: Float32Array[] = [primaryVp];
  const positions: [number, number, number][] = [primaryEye];
  const splits: number[] = [Math.max(4, plan.primaryHalfExtent)];
  const layerMasks: number[] = [(primaryLayerMask ?? 0xffff_ffff) >>> 0];
  for (const aux of plan.auxiliaries) {
    const slot = vps.length;
    if (slot >= 4) break;
    const auxCam = aux.light.shadow?.camera;
    if (auxCam === undefined) continue;
    tempVecA.set(aux.eye[0], aux.eye[1], aux.eye[2]);
    tempVecB.set(aux.target[0], aux.target[1], aux.target[2]);
    const auxVp = buildDirectionalShadowViewProj(
      auxCam,
      tempVecA,
      tempVecB,
      aux.direction[1],
      dirShadowCascadeVpScratches[slot] as Float32Array,
    );
    if (auxVp === undefined) continue;
    vps.push(auxVp);
    positions.push(aux.eye);
    splits.push(Math.max(4, aux.halfExtent));
    layerMasks.push((resolveShadowLayerMask(auxCam, cameraLayerMask) ?? 0xffff_ffff) >>> 0);
  }
  if (vps.length <= 1) return undefined;
  return {
    cascadeCount: vps.length,
    shadowCascadeVps: vps,
    shadowCascadePositions: positions,
    shadowCascadeSplits: splits,
    shadowCascadeLayerMasks: layerMasks,
  };
}

function resolveShadowBiasFields(light: {
  readonly shadow?: { readonly bias?: number; readonly normalBias?: number } | undefined;
}): { shadowBias: number; shadowNormalBias: number } | undefined {
  const rawBias = light.shadow?.bias ?? 0;
  const rawNormalBias = light.shadow?.normalBias ?? 0;
  if (rawBias === 0 && rawNormalBias === 0) return undefined;
  return { shadowBias: -rawBias, shadowNormalBias: rawNormalBias };
}

function preparePrimaryDirectionalCascadeState(
  cascadePlan: NonNullable<ReturnType<typeof collectDirectionalCascadePlan>>,
  state: { nextShadowSlot: number },
  cameraLayerMask?: number,
): {
  readonly auxSet: ReadonlySet<DirectionalLight>;
  readonly primaryShadowVp: Float32Array | undefined;
  readonly primaryPackedCascades: ReturnType<typeof packDirectionalCascades>;
} {
  const auxSet = new Set<DirectionalLight>();
  for (const aux of cascadePlan.auxiliaries) auxSet.add(aux.light);
  const pDir = cascadePlan.primary;
  const pAxis = readDirectionalLightAxis(pDir, tempVecA, tempVecB);
  const pEye: [number, number, number] = [tempVecA.x, tempVecA.y, tempVecA.z];
  const pCam = pDir.shadow?.camera;
  const primaryShadowVp =
    pCam !== undefined && pAxis.len > 1e-5
      ? buildDirectionalShadowViewProj(
          pCam,
          tempVecA,
          tempVecB,
          pAxis.direction[1],
          dirShadowCascadeVpScratches[0],
        )
      : undefined;
  const pLayerMask = resolveShadowLayerMask(pCam, cameraLayerMask);
  const primaryPackedCascades =
    primaryShadowVp !== undefined
      ? packDirectionalCascades(pEye, primaryShadowVp, pLayerMask, cascadePlan, cameraLayerMask)
      : undefined;
  state.nextShadowSlot =
    primaryPackedCascades !== undefined ? primaryPackedCascades.cascadeCount : 1;
  return { auxSet, primaryShadowVp, primaryPackedCascades };
}

function canCastSecondaryDirectionalShadow(
  dir: DirectionalLight,
  shadowMapEnabled: boolean,
  isPrimaryCaster: boolean,
  auxSet: ReadonlySet<DirectionalLight>,
  nextShadowSlot: number,
): boolean {
  if (!shadowMapEnabled || isPrimaryCaster || nextShadowSlot >= 4) return false;
  if (!dir.castShadow || dir.intensity <= 0 || auxSet.has(dir)) return false;
  return !isShadowOnlyDirectionalLight(dir) && !isDynamicOnlyShadowLight(dir);
}

function resolveDirectionalShadowAssignment(
  dir: DirectionalLight,
  axis: { readonly direction: [number, number, number]; readonly len: number },
  shadowMapEnabled: boolean,
  isPrimaryCaster: boolean,
  primaryShadowVp: Float32Array | undefined,
  auxSet: ReadonlySet<DirectionalLight>,
  state: { nextShadowSlot: number },
): {
  readonly secondarySlot: number;
  readonly shadowViewProj: Float32Array | undefined;
  readonly castShadow: boolean;
  readonly shadowMapSize: number;
} {
  const cam = dir.shadow?.camera;
  let secondarySlot = -1;
  let shadowViewProj: Float32Array | undefined;
  if (isPrimaryCaster) {
    shadowViewProj = primaryShadowVp;
  } else if (
    canCastSecondaryDirectionalShadow(
      dir,
      shadowMapEnabled,
      isPrimaryCaster,
      auxSet,
      state.nextShadowSlot,
    )
  ) {
    secondarySlot = state.nextShadowSlot;
    state.nextShadowSlot += 1;
    shadowViewProj =
      cam !== undefined && axis.len > 1e-5
        ? buildDirectionalShadowViewProj(
            cam,
            tempVecA,
            tempVecB,
            axis.direction[1],
            dirShadowCascadeVpScratches[secondarySlot] as Float32Array,
          )
        : undefined;
  }
  const castShadow = isPrimaryCaster || secondarySlot >= 0;
  const rawMapSize = dir.shadow?.mapSize;
  const shadowMapSize =
    castShadow && rawMapSize !== undefined ? Math.max(rawMapSize.x ?? 0, rawMapSize.y ?? 0) : 0;
  return { secondarySlot, shadowViewProj, castShadow, shadowMapSize };
}

// Map Reverse-Z clip depth back to Standard-Z [0, 1] on dir.shadow.matrix so external Three.js
// TSL shaders (`reversedDepthBuffer: false`) keep consistent shadow projection coordinates.
const tempShadowBiasMat4 = new Matrix4().set(
  0.5,
  0,
  0,
  0.5,
  0,
  0.5,
  0,
  0.5,
  0,
  0,
  -1,
  1,
  0,
  0,
  0,
  1,
);
const tempShadowVpMat4 = new Matrix4();

function resolveLightChannelsForOverride(
  light: object,
  channelMap: ReadonlyMap<object, number> | undefined,
): number | undefined {
  if (channelMap === undefined) return undefined;
  return (1 | (channelMap.get(light) ?? 0)) >>> 0;
}

function syncDirectionalLightShadowMatrix(
  dir: DirectionalLight,
  castShadow: boolean,
  shadowViewProj: ArrayLike<number> | undefined,
): void {
  if (!castShadow || shadowViewProj === undefined || dir.shadow?.matrix === undefined) return;
  tempShadowVpMat4.fromArray(shadowViewProj);
  dir.shadow.matrix.multiplyMatrices(tempShadowBiasMat4, tempShadowVpMat4);
}

function resolveDirectionalShadowFilter(
  shadowMapType: ShadowMapType | undefined,
): number | undefined {
  if (shadowMapType === BasicShadowMap) return 1;
  if (shadowMapType === PCFShadowMap) return 6;
  return undefined;
}

function buildDirectionalLightInput(
  id: number,
  dir: DirectionalLight,
  eye: [number, number, number],
  direction: [number, number, number],
  target: [number, number, number],
  shadowDist: number,
  castShadow: boolean,
  secondarySlot: number,
  shadowFilter: number | undefined,
  shadowMapSize: number,
  shadowViewProj: Float32Array | undefined,
  shadowLayerMask: number | undefined,
  packedCascades: ReturnType<typeof preparePrimaryDirectionalCascadeState>['primaryPackedCascades'],
  biasFields: ReturnType<typeof resolveShadowBiasFields>,
  lightingChannels: number | undefined,
): KernelStandardLightInput {
  return {
    id,
    kind: 'directional',
    position: eye,
    direction,
    color: [dir.color.r, dir.color.g, dir.color.b],
    intensity: dir.intensity,
    castShadow,
    ...(secondarySlot >= 0 ? { cascadeCount: secondarySlot + 1 } : {}),
    shadowDistance: shadowDist,
    shadowTarget: target,
    shadowIntensity: dir.shadow?.intensity ?? 1.0,
    shadowBiasMode: 'constant',
    ...(shadowFilter !== undefined ? { shadowFilter } : {}),
    ...(shadowMapSize > 0 ? { shadowMapSize } : {}),
    ...(shadowViewProj !== undefined ? { shadowViewProj } : {}),
    ...(shadowLayerMask !== undefined ? { shadowLayerMask } : {}),
    ...(packedCascades !== undefined ? packedCascades : {}),
    ...(biasFields ?? {}),
    ...(lightingChannels === undefined ? {} : { lightingChannels }),
  };
}

function appendDirectionalLights(
  directional: readonly DirectionalLight[],
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
  cameraLayerMask?: number,
  lightChannelMap?: ReadonlyMap<object, number>,
  shadowMapType?: ShadowMapType,
): DirectionalLight | undefined {
  const shadowFilter = resolveDirectionalShadowFilter(shadowMapType);
  const cascadePlan =
    shadowMapEnabled && state.nextShadowSlot === 0
      ? collectDirectionalCascadePlan(directional)
      : undefined;
  // Reserve the primary directional caster's cascade slots first so secondary shadow-casting
  // directional lights can allocate remaining atlas slots (1..3) regardless of scene graph order.
  const primaryState =
    cascadePlan !== undefined
      ? preparePrimaryDirectionalCascadeState(cascadePlan, state, cameraLayerMask)
      : undefined;
  const auxSet: ReadonlySet<DirectionalLight> = primaryState?.auxSet ?? new Set<DirectionalLight>();
  let primaryShadowLight: DirectionalLight | undefined;
  for (const dir of directional) {
    const axis = readDirectionalLightAxis(dir, tempVecA, tempVecB);
    const eye: [number, number, number] = [tempVecA.x, tempVecA.y, tempVecA.z];
    const target: [number, number, number] = [tempVecB.x, tempVecB.y, tempVecB.z];
    const cam = dir.shadow?.camera;
    const shadowDist =
      cam !== undefined
        ? Math.max(4, Math.abs(cam.right - cam.left), Math.abs(cam.top - cam.bottom))
        : 24;
    const isPrimaryCaster = cascadePlan !== undefined && dir === cascadePlan.primary;
    const { secondarySlot, shadowViewProj, castShadow, shadowMapSize } =
      resolveDirectionalShadowAssignment(
        dir,
        axis,
        shadowMapEnabled,
        isPrimaryCaster,
        primaryState?.primaryShadowVp,
        auxSet,
        state,
      );
    syncDirectionalLightShadowMatrix(dir, castShadow, shadowViewProj);
    if (isPrimaryCaster && castShadow && shadowViewProj !== undefined) {
      primaryShadowLight = dir;
    }
    const shadowLayerMask = resolveShadowLayerMask(cam, cameraLayerMask);
    const packedCascades = isPrimaryCaster ? primaryState?.primaryPackedCascades : undefined;
    const biasFields = resolveShadowBiasFields(dir);
    const lightingChannels = resolveLightChannelsForOverride(dir, lightChannelMap);
    lights.push(
      buildDirectionalLightInput(
        state.nextId++,
        dir,
        eye,
        axis.direction,
        target,
        shadowDist,
        castShadow,
        secondarySlot,
        shadowFilter,
        shadowMapSize,
        shadowViewProj,
        shadowLayerMask,
        packedCascades,
        biasFields,
        lightingChannels,
      ),
    );
  }
  return primaryShadowLight;
}

interface RankedLocalLight {
  readonly kind: 'point' | 'spot';
  readonly castShadow: boolean;
  readonly score: number;
  readonly pt?: PointLight;
  readonly sp?: SpotLight;
}

function scoreLocalLightForCamera(
  px: number,
  py: number,
  pz: number,
  intensity: number,
  range: number,
  cameraMatrixWorld: ArrayLike<number> | undefined,
): number {
  if (cameraMatrixWorld === undefined || cameraMatrixWorld.length < 15) return intensity;
  const dx = px - (cameraMatrixWorld[12] as number);
  const dy = py - (cameraMatrixWorld[13] as number);
  const dz = pz - (cameraMatrixWorld[14] as number);
  const distSq = dx * dx + dy * dy + dz * dz;
  const base = intensity / Math.max(distSq, 1);
  if (range > 0 && distSq > range * range * 2.25) return base * 0.01;
  return base;
}

function pushPointLightInput(
  pt: PointLight,
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
  cameraLayerMask?: number,
  lightChannelMap?: ReadonlyMap<object, number>,
): void {
  tempVecA.setFromMatrixPosition(pt.matrixWorld);
  const castShadow = shadowMapEnabled && pt.castShadow && pt.intensity > 0;
  const shadowLayerMask = resolveShadowLayerMask(pt.shadow?.camera, cameraLayerMask);
  const biasFields = resolveShadowBiasFields(pt);
  const lightingChannels = resolveLightChannelsForOverride(pt, lightChannelMap);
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
    cascadeCount: 0,
    shadowNear: pt.shadow?.camera?.near,
    shadowDistance: pt.shadow?.camera?.far ?? (pt.distance > 0 ? pt.distance : 30),
    shadowIntensity: pt.shadow?.intensity ?? 1.0,
    ...(shadowLayerMask !== undefined ? { shadowLayerMask } : {}),
    ...(biasFields ?? {}),
    ...(lightingChannels === undefined ? {} : { lightingChannels }),
  });
}

function pushSpotLightInput(
  sp: SpotLight,
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
  cameraLayerMask?: number,
  lightChannelMap?: ReadonlyMap<object, number>,
): void {
  const spExt = sp as SpotLight & { readonly iesMap?: Texture | null };
  if (sp.map != null && sp.map.magFilter !== LinearFilter) {
    throw new ThreeCompatibilityError(
      'three-invalid-value',
      'SpotLight.map requires LinearFilter magnification',
      'Set SpotLight.map.magFilter = THREE.LinearFilter before rendering.',
    );
  }
  if (spExt.iesMap != null) {
    throw new ThreeCompatibilityError(
      'three-unsupported',
      'IESSpotLight.iesMap photometry maps are unsupported',
      'Remove IESSpotLight.iesMap or use standard SpotLight attenuation.',
    );
  }
  sp.target.updateMatrixWorld();
  tempVecA.setFromMatrixPosition(sp.matrixWorld);
  tempVecB.setFromMatrixPosition(sp.target.matrixWorld);
  const dx = tempVecB.x - tempVecA.x;
  const dy = tempVecB.y - tempVecA.y;
  const dz = tempVecB.z - tempVecA.z;
  const len = Math.hypot(dx, dy, dz);
  const castShadow =
    shadowMapEnabled && sp.castShadow && sp.intensity > 0 && state.nextShadowSlot < 4;
  const slotOneBased = castShadow ? ++state.nextShadowSlot : 0;
  const outerCos = Math.cos(sp.angle);
  const innerCos = Math.cos(sp.angle * (1 - sp.penumbra));
  const shadowLayerMask = resolveShadowLayerMask(sp.shadow?.camera, cameraLayerMask);
  const biasFields = resolveShadowBiasFields(sp);
  const lightingChannels = resolveLightChannelsForOverride(sp, lightChannelMap);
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
    shadowIntensity: sp.shadow?.intensity ?? 1.0,
    ...(shadowLayerMask !== undefined ? { shadowLayerMask } : {}),
    ...(biasFields ?? {}),
    ...(lightingChannels === undefined ? {} : { lightingChannels }),
  });
}

function appendLocalLights(
  point: readonly PointLight[],
  spot: readonly SpotLight[],
  shadowMapEnabled: boolean,
  lights: KernelStandardLightInput[],
  state: { nextId: number; nextShadowSlot: number },
  cameraMatrixWorld?: ArrayLike<number>,
  cameraLayerMask?: number,
  lightChannelMap?: ReadonlyMap<object, number>,
): void {
  const total = point.length + spot.length;
  if (total === 0) return;
  if (cameraMatrixWorld === undefined || total <= 1) {
    for (const pt of point) {
      pushPointLightInput(pt, shadowMapEnabled, lights, state, cameraLayerMask, lightChannelMap);
    }
    for (const sp of spot) {
      pushSpotLightInput(sp, shadowMapEnabled, lights, state, cameraLayerMask, lightChannelMap);
    }
    return;
  }
  const ranked: RankedLocalLight[] = [];
  for (const pt of point) {
    tempVecA.setFromMatrixPosition(pt.matrixWorld);
    ranked.push({
      kind: 'point',
      castShadow: shadowMapEnabled && pt.castShadow,
      score: scoreLocalLightForCamera(
        tempVecA.x,
        tempVecA.y,
        tempVecA.z,
        pt.intensity,
        pt.distance,
        cameraMatrixWorld,
      ),
      pt,
    });
  }
  for (const sp of spot) {
    tempVecA.setFromMatrixPosition(sp.matrixWorld);
    ranked.push({
      kind: 'spot',
      castShadow: shadowMapEnabled && sp.castShadow,
      score: scoreLocalLightForCamera(
        tempVecA.x,
        tempVecA.y,
        tempVecA.z,
        sp.intensity,
        sp.distance,
        cameraMatrixWorld,
      ),
      sp,
    });
  }
  ranked.sort((a, b) => Number(b.castShadow) - Number(a.castShadow) || b.score - a.score);
  for (const item of ranked) {
    if (item.kind === 'point' && item.pt !== undefined) {
      pushPointLightInput(
        item.pt,
        shadowMapEnabled,
        lights,
        state,
        cameraLayerMask,
        lightChannelMap,
      );
    } else if (item.sp !== undefined) {
      pushSpotLightInput(
        item.sp,
        shadowMapEnabled,
        lights,
        state,
        cameraLayerMask,
        lightChannelMap,
      );
    }
  }
}

function extractDirectSkylight(
  collected: CollectedThreeLights,
  scene?: Object3D,
  skipEnvIrradianceFallback = false,
): KernelStandardSkylightInput {
  let skyR = 0;
  let skyG = 0;
  let skyB = 0;
  let gndR = 0;
  let gndG = 0;
  let gndB = 0;
  const invPi = 1 / Math.PI;
  for (const amb of collected.ambient) {
    const s = amb.intensity * invPi;
    skyR += amb.color.r * s;
    skyG += amb.color.g * s;
    skyB += amb.color.b * s;
    gndR += amb.color.r * s;
    gndG += amb.color.g * s;
    gndB += amb.color.b * s;
  }
  let hemiDirX = 0;
  let hemiDirY = 0;
  let hemiDirZ = 0;
  let hemiWeight = 0;
  for (const hemi of collected.hemisphere) {
    const s = hemi.intensity * invPi;
    skyR += hemi.color.r * s;
    skyG += hemi.color.g * s;
    skyB += hemi.color.b * s;
    gndR += hemi.groundColor.r * s;
    gndG += hemi.groundColor.g * s;
    gndB += hemi.groundColor.b * s;
    tempVecA.setFromMatrixPosition(hemi.matrixWorld);
    const len = tempVecA.length();
    if (len > 1e-6) {
      const w = Math.max(hemi.intensity, 1e-4);
      hemiDirX += (tempVecA.x / len) * w;
      hemiDirY += (tempVecA.y / len) * w;
      hemiDirZ += (tempVecA.z / len) * w;
      hemiWeight += w;
    }
  }
  let direction: readonly [number, number, number] | undefined;
  if (hemiWeight > 0) {
    const dLen = Math.hypot(hemiDirX, hemiDirY, hemiDirZ);
    if (dLen > 1e-6) {
      direction = [hemiDirX / dLen, hemiDirY / dLen, hemiDirZ / dLen];
    }
  }
  let hasEnv = false;
  if (!skipEnvIrradianceFallback && scene instanceof Scene && scene.environment != null) {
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
    ? {
        skyColor: [skyR, skyG, skyB],
        groundColor: [gndR, gndG, gndB],
        intensity: 1.0,
        ...(hasEnv ? {} : { irradianceOnly: true }),
        ...(direction === undefined ? {} : { direction }),
      }
    : { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 };
}

function appendRectAreaLights(
  rects: readonly RectAreaLightLike[],
  lights: KernelStandardLightInput[],
  state: { nextId: number },
  lightChannelMap?: ReadonlyMap<object, number>,
): void {
  for (let i = 0; i < rects.length && lights.length < 48; i++) {
    const r = rects[i] as RectAreaLightLike;
    if (r.intensity <= 0 || r.width <= 0 || r.height <= 0) continue;
    const e = r.matrixWorld.elements;
    const rx = e[0] as number;
    const ry = e[1] as number;
    const rz = e[2] as number;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    const ux = e[4] as number;
    const uy = e[5] as number;
    const uz = e[6] as number;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    const lightingChannels = resolveLightChannelsForOverride(r, lightChannelMap);
    lights.push({
      id: state.nextId++,
      kind: 'rect',
      position: [e[12] as number, e[13] as number, e[14] as number],
      direction: [rx / rLen, ry / rLen, rz / rLen],
      range: r.width * 0.5,
      rectHalfHeight: [ux / uLen, uy / uLen, uz / uLen, r.height * 0.5],
      color: [r.color.r, r.color.g, r.color.b],
      intensity: r.intensity,
      castShadow: false,
      ...(lightingChannels === undefined ? {} : { lightingChannels }),
    });
  }
}

const tempLightsNodeCollected: CollectedThreeLights = createCollectedThreeLights();

/** Extracts the ambient/hemisphere skylight terms belonging strictly to a `NodeMaterial.lightsNode` subset. */
export function extractDirectLightsNodeSkylight(
  lightsList: readonly unknown[],
): KernelStandardSkylightInput {
  resetCollectedThreeLights(tempLightsNodeCollected);
  for (let i = 0; i < lightsList.length; i++) {
    const light = lightsList[i];
    if (light != null && typeof light === 'object') {
      classifyThreeLight(light as Object3D, tempLightsNodeCollected);
    }
  }
  return extractDirectSkylight(tempLightsNodeCollected, undefined, true);
}

export function extractDirectLighting(
  collected: CollectedThreeLights,
  shadowMapEnabled: boolean,
  scene?: Object3D,
  cameraMatrixWorld?: ArrayLike<number>,
  skipEnvIrradianceFallback = false,
  cameraLayerMask?: number,
  lightChannelMap?: ReadonlyMap<object, number>,
  shadowMapType?: ShadowMapType,
): {
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: KernelStandardSkylightInput;
  readonly primaryShadowLight?: DirectionalLight | undefined;
} {
  const lights: KernelStandardLightInput[] = [];
  const state = { nextId: 1, nextShadowSlot: 0 };
  const primaryShadowLight = appendDirectionalLights(
    collected.directional,
    shadowMapEnabled,
    lights,
    state,
    cameraLayerMask,
    lightChannelMap,
    shadowMapType,
  );
  appendLocalLights(
    collected.point,
    collected.spot,
    shadowMapEnabled,
    lights,
    state,
    cameraMatrixWorld,
    cameraLayerMask,
    lightChannelMap,
  );
  appendRectAreaLights(collected.rect, lights, state, lightChannelMap);
  return {
    lights,
    skylight: extractDirectSkylight(collected, scene, skipEnvIrradianceFallback),
    ...(primaryShadowLight === undefined ? {} : { primaryShadowLight }),
  };
}

export interface DirectShadowLightLike {
  readonly castShadow: boolean;
  readonly intensity?: number | undefined;
  readonly shadow?: { autoUpdate?: boolean; needsUpdate?: boolean } | undefined;
}

export interface DirectShadowUpdateState {
  readonly skipShadowRender: boolean;
  readonly forceRevisionBump: boolean;
}

function scanShadowLights(
  lights: readonly DirectShadowLightLike[],
  outPending: DirectShadowLightLike[],
  acc: { hasCaster: boolean; anyAuto: boolean; slottedNeedsUpdate: boolean },
  maxCasters = Number.POSITIVE_INFINITY,
): void {
  let matched = 0;
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i];
    if (light === undefined || !light.castShadow || (light.intensity ?? 1) <= 0) continue;
    matched += 1;
    const sh = light.shadow;
    if (sh?.needsUpdate === true) outPending.push(light);
    if (matched > maxCasters) continue;
    acc.hasCaster = true;
    if (sh === undefined || sh.autoUpdate !== false) acc.anyAuto = true;
    if (sh?.needsUpdate === true) acc.slottedNeedsUpdate = true;
  }
}

function scanDirectionalShadowLights(
  directional: readonly DirectionalLight[],
  outPending: DirectShadowLightLike[],
  acc: { hasCaster: boolean; anyAuto: boolean; slottedNeedsUpdate: boolean },
): void {
  const plan = collectDirectionalCascadePlan(directional);
  const slotted = new Set<DirectionalLight>();
  if (plan !== undefined) {
    slotted.add(plan.primary);
    for (const aux of plan.auxiliaries) slotted.add(aux.light);
  }
  for (let i = 0; i < directional.length; i++) {
    const light = directional[i];
    if (light === undefined || !light.castShadow || (light.intensity ?? 1) <= 0) continue;
    const sh = light.shadow;
    if (sh?.needsUpdate === true) outPending.push(light);
    if (!slotted.has(light)) {
      // Dynamic-only shadow overlays (e.g. dynSun) share the primary sun's casters
      // in DirectKernel, so their needsUpdate signal must refresh the shadow atlas instead of
      // keeping static autoUpdate=false shadows frozen on stale pre-spawn frames.
      if (isDynamicOnlyShadowLight(light) && sh?.needsUpdate === true) {
        acc.slottedNeedsUpdate = true;
      }
      continue;
    }
    acc.hasCaster = true;
    if (sh === undefined || sh.autoUpdate !== false) acc.anyAuto = true;
    if (sh?.needsUpdate === true) acc.slottedNeedsUpdate = true;
  }
}

export function evaluateDirectShadowUpdates(
  collected: CollectedThreeLights,
  shadowMapEnabled: boolean,
  shadowMapAutoUpdate: boolean | undefined,
  outPending: DirectShadowLightLike[],
): DirectShadowUpdateState {
  outPending.length = 0;
  if (!shadowMapEnabled) {
    return { skipShadowRender: false, forceRevisionBump: false };
  }
  if (shadowMapAutoUpdate === false) {
    return { skipShadowRender: true, forceRevisionBump: false };
  }
  const acc = { hasCaster: false, anyAuto: false, slottedNeedsUpdate: false };
  // Only the primary directional light and its packed aligned far cascades occupy directional
  // shadow slots, so unslotted secondary lights (e.g. dynamic-only smaller overlays) must not
  // force full-atlas re-renders when the slotted cascades are cached.
  scanDirectionalShadowLights(collected.directional, outPending, acc);
  scanShadowLights(collected.point, outPending, acc);
  scanShadowLights(collected.spot, outPending, acc);
  return {
    skipShadowRender: acc.hasCaster && !acc.anyAuto && !acc.slottedNeedsUpdate,
    forceRevisionBump: acc.slottedNeedsUpdate,
  };
}

export function clearPendingShadowUpdates(pending: readonly DirectShadowLightLike[]): void {
  for (let i = 0; i < pending.length; i++) {
    const sh = pending[i]?.shadow;
    if (sh?.needsUpdate) {
      sh.needsUpdate = false;
    }
  }
}
