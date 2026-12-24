import * as RK from '@forgeax/engine-render-kernel';
import type { RenderItem } from 'three/src/renderers/common/Renderer.js';
import * as THREE from 'three/src/Three.Core.js';
import type * as AB from '../assets/thin-asset-bridge.js';
import { invalid, unsupported } from '../errors.js';
import { filteredEnvironmentSource } from '../webgl-environment.js';
import * as SC from './static-contract.js';

export type {
  RetainedSceneSyncStats as ThinSceneSyncStats,
  RetainedSlabObjectLike as ThreeObject3DLike,
} from '@forgeax/engine-render-kernel';

type Obj = THREE.Object3D;
type Mat = THREE.Material;
type Geo = THREE.BufferGeometry;
type DirL = THREE.DirectionalLight;

type RectLight = Obj & {
  isRectAreaLight?: boolean;
  color: THREE.Color;
  intensity: number;
  width: number;
  height: number;
};

export type CollectedThreeLights = {
  ambient: THREE.AmbientLight[];
  hemisphere: THREE.HemisphereLight[];
  directional: DirL[];
  point: THREE.PointLight[];
  spot: THREE.SpotLight[];
  rect: RectLight[];
};

export const createCollectedThreeLights = (): CollectedThreeLights => ({
  ambient: [],
  hemisphere: [],
  directional: [],
  point: [],
  spot: [],
  rect: [],
});

const DEFAULT_SKELETON_UPDATE = THREE.Skeleton.prototype.update;
const DEFAULT_OBJECT3D_UPDATE_MATRIX = THREE.Object3D.prototype.updateMatrix;
const DEFAULT_OBJECT3D_UPDATE_MATRIX_WORLD = THREE.Object3D.prototype.updateMatrixWorld;
const skelBoneVerCache = new WeakMap<
  THREE.Skeleton,
  {
    vers: Int32Array;
    snap: Float32Array;
    valid: Uint8Array;
    invs: readonly unknown[];
    mats: Float32Array;
  }
>();

function classifyLightNode(obj: Obj, out: CollectedThreeLights): boolean {
  const rec = obj as unknown as Record<string, boolean | undefined>;
  if (rec.isLight !== true) return false;
  if (rec.isDirectionalLight) out.directional.push(obj as DirL);
  else if (rec.isPointLight) out.point.push(obj as THREE.PointLight);
  else if (rec.isSpotLight) out.spot.push(obj as THREE.SpotLight);
  else if (rec.isHemisphereLight) out.hemisphere.push(obj as THREE.HemisphereLight);
  else if (rec.isAmbientLight) out.ambient.push(obj as THREE.AmbientLight);
  else if (rec.isRectAreaLight) out.rect.push(obj as RectLight);
  else return false;
  return true;
}

function updateThreeSkeletonFast(
  skeleton: THREE.Skeleton,
  getBoneWorldVer?: (bone: object) => number,
): void {
  if (skeleton.update !== DEFAULT_SKELETON_UPDATE || skeleton.boneMatrices === null) {
    skeleton.update();
    return;
  }
  const bones = skeleton.bones;
  const inverses = skeleton.boneInverses;
  const out = skeleton.boneMatrices;
  const count = bones.length;
  if (out.length < count * 16) {
    skeleton.update();
    return;
  }
  let cache = skelBoneVerCache.get(skeleton);
  if (!cache || cache.vers.length !== count || cache.invs !== inverses || cache.mats !== out) {
    cache = {
      vers: new Int32Array(count),
      snap: new Float32Array(count * 12),
      valid: new Uint8Array(count),
      invs: inverses,
      mats: out,
    };
    skelBoneVerCache.set(skeleton, cache);
  }
  let anyDirty = false;
  for (let i = 0; i < count; i++) {
    const inv = inverses[i];
    if (!inv) continue;
    const bone = bones[i];
    const ver = getBoneWorldVer && bone ? getBoneWorldVer(bone) : 0;
    if (ver !== 0) {
      if (cache.vers[i] === ver) continue;
      cache.vers[i] = ver;
      cache.valid[i] = 0;
    } else {
      const boneElems = bone?.matrixWorld.elements ?? RK.IDENTITY_MAT4_F32;
      if (RK.matchOrCaptureAffineBone12(cache.snap, cache.valid, i, boneElems)) continue;
      cache.vers[i] = 0;
    }
    anyDirty = true;
    const boneElems = bone?.matrixWorld.elements ?? RK.IDENTITY_MAT4_F32;
    RK.multiplyAffineOrFullMat4(out, i * 16, boneElems, 0, inv.elements, 0);
  }
  if (anyDirty && skeleton.boneTexture !== null) skeleton.boneTexture.needsUpdate = true;
}

export type ExtractCameraOptions = {
  clearColor: THREE.Color;
  clearAlpha: number;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  isRenderTarget: boolean;
} & Partial<{
  clearColorOp: 'clear' | 'load' | undefined;
  clearDepthOp: 'clear' | 'load' | undefined;
  viewport: RK.Vec4Tuple | undefined;
  scissor: RK.Vec4Tuple | undefined;
  clippingPlane: RK.Vec4Tuple | undefined;
  honorMaterialToneMapped: boolean | undefined;
  outputColorSpace: 'srgb' | 'display-p3' | undefined;
  premultipliedAlpha: boolean | undefined;
  sampleCount: 1 | 4 | undefined;
  ao: RK.KernelStandardCameraInput['ao'] | undefined;
  bloom: RK.KernelStandardCameraInput['bloom'] | undefined;
  fxaa: boolean | undefined;
  outputEffects: RK.KernelStandardCameraInput['outputEffects'] | undefined;
  motionBlur: RK.KernelStandardCameraInput['motionBlur'] | undefined;
}>;

export function extractDirectCameraInput(
  cam: THREE.Camera,
  scene: Obj,
  vpOut: Float32Array,
  options: ExtractCameraOptions,
): RK.KernelStandardCameraInput {
  const backgroundColor =
    scene instanceof THREE.Scene && scene.background instanceof THREE.Color
      ? scene.background
      : undefined;
  return RK.buildKernelStandardCameraInput(cam as unknown as RK.GenericCameraExtractLike, vpOut, {
    ...options,
    backgroundColor,
  });
}

export function extractDirectFogInput(scene: Obj): RK.KernelStandardFogInput | undefined {
  return scene instanceof THREE.Scene ? RK.extractFogFromSceneRecord(scene.fog) : undefined;
}

const ENV_MAPPINGS = new Set<number>([
  THREE.EquirectangularReflectionMapping,
  THREE.EquirectangularRefractionMapping,
  THREE.CubeReflectionMapping,
  THREE.CubeRefractionMapping,
  306,
]);

export function extractDirectBackgroundInfo(scene: Obj) {
  const bg =
    scene instanceof THREE.Scene && scene.background && !(scene.background instanceof THREE.Color)
      ? (scene.background as THREE.Texture & { isTexture?: boolean; isCubeTexture?: boolean })
      : undefined;
  if (!bg?.isTexture) {
    return { texture: undefined, isEnvironment: false, intensity: 1, blurriness: 0 };
  }
  const s = scene as THREE.Scene & { backgroundRotation?: THREE.Euler };
  const texture = filteredEnvironmentSource(bg) ?? bg;
  const isEnvironment = Boolean(
    bg instanceof THREE.CubeTexture ||
      bg.isCubeTexture ||
      filteredEnvironmentSource(bg) ||
      ENV_MAPPINGS.has(Number(bg.mapping)),
  );
  const intensity = Number.isFinite(s.backgroundIntensity) ? Math.max(0, s.backgroundIntensity) : 1;
  const blurriness = Number.isFinite(s.backgroundBlurriness)
    ? Math.max(0, Math.min(1, s.backgroundBlurriness))
    : 0;
  return {
    texture,
    isEnvironment,
    intensity,
    blurriness,
    rotationRows: isEnvironment
      ? RK.computeEulerEnvironmentRotation(s.backgroundRotation).rotationRows
      : undefined,
  };
}

export function extractDirectEnvironmentTexture(scene: Obj) {
  if (!(scene instanceof THREE.Scene) || !scene.environment) {
    return { texture: undefined, intensity: 0 };
  }
  const rot = RK.computeEulerEnvironmentRotation(
    (scene as THREE.Scene & { environmentRotation?: THREE.Euler }).environmentRotation,
  );
  return {
    texture: filteredEnvironmentSource(scene.environment) ?? scene.environment,
    intensity: Number.isFinite(scene.environmentIntensity)
      ? Math.max(0, scene.environmentIntensity)
      : 1,
    ...rot,
  };
}

const envIrradianceCache = new WeakMap<
  THREE.Texture,
  { sky: readonly [number, number, number]; ground: readonly [number, number, number] }
>();

export function registerDirectEnvironmentIrradiance(
  tex: THREE.Texture,
  sky: readonly [number, number, number],
  ground: readonly [number, number, number],
): void {
  envIrradianceCache.set(tex, { sky, ground });
  const src = filteredEnvironmentSource(tex);
  if (src) envIrradianceCache.set(src, { sky, ground });
}

export function extractDirectLighting(
  col: CollectedThreeLights,
  shadowsEnabled: boolean,
  scene?: Obj,
  _cameraWorld?: ArrayLike<number>,
  skipEnv = false,
  cameraMask?: number,
  _lightIdMap?: ReadonlyMap<object, number>,
  shadowMapType?: THREE.ShadowMapType,
) {
  const lights: RK.KernelStandardLightInput[] = [];
  const state = { id: 1, slot: 0 };
  const primaryShadowLight = RK.appendDirectionalLightInputs(
    col.directional as unknown as readonly RK.GenericDirectionalLightLike[],
    shadowsEnabled,
    lights,
    state,
    cameraMask,
    shadowMapType,
  ) as DirL | undefined;
  RK.appendPunctualAndRectLightInputs(
    col.point as unknown as readonly RK.GenericPointLightLike[],
    col.spot as unknown as readonly RK.GenericSpotLightLike[],
    col.rect as unknown as readonly RK.GenericRectLightLike[],
    shadowsEnabled,
    lights,
    state,
    cameraMask,
    (reason) =>
      reason === 'mag'
        ? invalid('SpotLight.map requires LinearFilter magnification').unwrap()
        : unsupported('IESSpotLight.iesMap photometry maps are unsupported').unwrap(),
  );
  let envIrr:
    | {
        readonly sky: readonly [number, number, number];
        readonly ground: readonly [number, number, number];
        readonly intensity: number;
      }
    | undefined;
  if (!skipEnv && scene instanceof THREE.Scene && scene.environment) {
    const srcTex = filteredEnvironmentSource(scene.environment);
    const cached =
      envIrradianceCache.get(scene.environment) ??
      (srcTex ? envIrradianceCache.get(srcTex) : undefined);
    const ei = Number.isFinite(scene.environmentIntensity)
      ? Math.max(0, scene.environmentIntensity)
      : 1;
    if (cached && ei > 0) envIrr = { sky: cached.sky, ground: cached.ground, intensity: ei };
  }
  const skylight = RK.buildStandardSkylightInput(
    col.ambient,
    col.hemisphere as unknown as readonly RK.GenericHemisphereLightLike[],
    envIrr,
    cameraMask,
  );
  return { lights, skylight, primaryShadowLight };
}

export type DirectShadowLightLike = RK.ShadowCasterFlagLightLike;

export function evaluateDirectShadowUpdates(
  col: CollectedThreeLights,
  shadowsEnabled: boolean,
  shadowAutoUpdate: boolean | undefined,
  pending: DirectShadowLightLike[],
) {
  const punctual =
    col.point.length === 0
      ? col.spot
      : col.spot.length === 0
        ? col.point
        : [...col.point, ...col.spot];
  return RK.evaluateShadowCasterUpdateFlags(
    col.directional as unknown as readonly RK.GenericDirectionalLightLike[],
    punctual as DirectShadowLightLike[],
    shadowsEnabled,
    shadowAutoUpdate,
    pending,
  );
}

export function clearPendingShadowUpdates(pending: readonly DirectShadowLightLike[]): void {
  for (const light of pending) {
    if (light.shadow?.needsUpdate) light.shadow.needsUpdate = false;
  }
}

export type ThreeRuntimeSyncOptions = RK.RetainedRuntimeSyncOptions<Mat, RenderItem>;
export type ThreeRuntimeSyncOutput = RK.RetainedRuntimeSyncOutput<DirL>;

export class ThinThreeSceneSync extends RK.KernelRetainedSceneSync<
  Obj,
  THREE.Texture,
  Geo,
  Mat,
  DirL,
  RenderItem,
  SC.StaticSubtreeAuditFingerprint
> {
  private readonly pendingShadows: DirectShadowLightLike[];

  constructor(
    slabsOrSource: RK.SceneSlabSet | RK.KernelSceneSource,
    assets?: AB.ThinThreeAssetBridge,
  ) {
    const lights = createCollectedThreeLights();
    const pendingShadows: DirectShadowLightLike[] = [];
    super(slabsOrSource, assets, {
      resetFrameLights: () => {
        for (const key of [
          'ambient',
          'hemisphere',
          'directional',
          'point',
          'spot',
          'rect',
        ] as const) {
          lights[key].length = 0;
        }
      },
      classifyLight: (obj) => classifyLightNode(obj, lights),
      updateSkeleton: (skel, getVer) => updateThreeSkeletonFast(skel as THREE.Skeleton, getVer),
      defaultUpdateMatrix: DEFAULT_OBJECT3D_UPDATE_MATRIX,
      defaultUpdateMatrixWorld: DEFAULT_OBJECT3D_UPDATE_MATRIX_WORLD,
      evaluateLightingAndShadows: (scene, opts) => {
        const lgt = extractDirectLighting(
          lights,
          opts.shadowMapEnabled,
          scene,
          opts.cameraMatrixWorld,
          opts.skipEnvIrradianceFallback === true,
          opts.cameraLayerMask,
          undefined,
          opts.shadowMapType as THREE.ShadowMapType | undefined,
        );
        const shUp = evaluateDirectShadowUpdates(
          lights,
          opts.shadowMapEnabled,
          opts.shadowMapAutoUpdate,
          pendingShadows,
        );
        return { ...lgt, ...shUp };
      },
      getStaticObjectMeta: SC.getStaticObjectMeta,
      isStaticAuditActive: () => SC.getStaticAuditMode() !== 'off',
      computeStaticFingerprint: SC.computeStaticSubtreeAuditFingerprint,
      checkStaticFingerprint: SC.checkStaticSubtreeAuditFingerprint,
      reportStaticViolation: SC.reportStaticAuditViolation,
    });
    this.pendingShadows = pendingShadows;
  }

  consumePendingShadowUpdates(): void {
    clearPendingShadowUpdates(this.pendingShadows);
    this.pendingShadows.length = 0;
  }
}
