import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { ENTITY_NULL_RAW, Entity, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import * as K from '@forgeax/engine-render-kernel';
import { buildRectAreaWorldFrame, validateRectAreaLightData } from '@forgeax/engine-render-kernel';
import { ChildOf, GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle } from '@forgeax/engine-types';
import * as camC from '../components/camera';
import * as comp from '../components/index';

export {
  buildRectAreaWorldFrame,
  type KernelObjectTint,
  kernelObjectTint,
  type RectAreaWorldFrame,
  rectAreaFacesPoint,
} from '@forgeax/engine-render-kernel';

import { resolveVisibility } from '../components/visibility';
import { getActiveCamera } from '../systems/active-camera';
export const writePoseMatrixAt = K.writeKernelPoseMatrixAt;
type LightMod = Readonly<Record<'lightId' | 'entity', number>> &
  Partial<
    Record<
      'iesHandle' | 'textureHandle' | 'rollDeg' | 'halfWidth' | 'halfHeight' | 'rectRange',
      number | undefined
    >
  > &
  Partial<Record<'axisX' | 'axisY', ArrayLike<number> | undefined>>;
export type ExtractWorldToKernelOptions = Readonly<Record<'width' | 'height', number>> & {
  readonly defaultDirectionalShadowFilter?: 'pcfMobile3' | undefined;
  readonly defaultAntialias?: number | undefined;
  readonly defaultClearColor?: readonly [number, number, number, number] | undefined;
  readonly skybox?: K.KernelStandardSkyboxInput | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly userData?: unknown;
  readonly cameraEntity?: EntityHandle | undefined;
  readonly contactShadows?: boolean | undefined;
};
const [ancScratch, chainScratch] = [new Float32Array(16), [] as EntityHandle[]];
export function resolveEntityWorldMatrix(
  world: World,
  entity: EntityHandle | undefined,
  gt: { readonly world?: Float32Array | ArrayLike<number> } | undefined,
  t: Readonly<Record<'pos' | 'quat' | 'scale', ArrayLike<number>>> | undefined,
): Float32Array {
  const out = new Float32Array(16);
  if (entity === undefined || !t) {
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const read = world[worldRead];
  chainScratch.length = 0;
  let [cur, guard] = [entity as EntityHandle | undefined, 0];
  while (cur !== undefined && guard++ < 32) {
    chainScratch.push(cur);
    const pRaw = read.getFieldValue(cur, ChildOf, 'parent');
    if (
      pRaw === undefined ||
      pRaw === ENTITY_NULL_RAW ||
      !world.hasComponent(pRaw as EntityHandle, Entity)
    )
      break;
    cur = pRaw as EntityHandle;
  }
  if (chainScratch.length <= 1) {
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const root = chainScratch[chainScratch.length - 1] as EntityHandle;
  const [rGt, rTr] = [world.get(root, GlobalTransform), world.get(root, Transform)];
  writePoseMatrixAt(rGt.ok ? rGt.value : undefined, rTr.ok ? rTr.value : undefined, out, 0);
  for (let i = chainScratch.length - 2; i >= 0; i--) {
    const e = chainScratch[i] as EntityHandle;
    const trVal =
      e === entity ? t : (world.get(e, Transform) as { ok: boolean; value?: typeof t }).value;
    writePoseMatrixAt(undefined, trVal, ancScratch, 0);
    K.kernelMat4Multiply(out, ancScratch, out);
  }
  chainScratch.length = 0;
  return out;
}
const rc = <T extends { readonly name: string }>(w: World, c: T): T =>
  (w.components.resolve(c.name) as T | undefined) ?? c;
const fin = (v: unknown, fb?: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
const v3 = (
  a: ArrayLike<number>,
  x: number,
  y: number,
  z: number,
  o = 0,
): [number, number, number] => [a[o] ?? x, a[o + 1] ?? y, a[o + 2] ?? z];
function readCamComp<T>(
  world: World,
  row: { get<C>(c: C): unknown },
  effectsSource: EntityHandle | undefined,
  tok: unknown,
): T | undefined {
  if (effectsSource === undefined) return row.get(tok) as T | undefined;
  const r = world.get(effectsSource, tok as never);
  return r.ok ? (r.value as T) : undefined;
}
function extractLensAndPost(
  world: World,
  row: { get<C>(c: C): unknown },
  cam: Record<string, unknown> & {
    near: number;
    far: number;
    fov?: number;
    projection?: number;
    exposure: number;
    bloom: number;
    bloomThreshold: number;
    bloomIntensity: number;
    bloomRadius: number;
    exposureMode: number;
    compensationEv: number;
    temperature: number;
    tint: number;
    rangeEv?: ArrayLike<number>;
    rates?: ArrayLike<number>;
    bloomSmoothWidth?: number;
    bloomQuality?: number;
    postProcessing?: boolean;
  },
  w: number,
  h: number,
  effectsSource?: EntityHandle,
): Partial<K.KernelStandardCameraInput> {
  const out = K.buildCameraBasePostInput(
    {
      ...cam,
      isOrtho: cam.projection === camC.CAMERA_PROJECTION_ORTHOGRAPHIC,
      bloomQuality:
        fin(cam.bloomQuality) !== undefined
          ? camC.bloomQualityFromF32(cam.bloomQuality as number)
          : undefined,
    },
    readCamComp(world, row, effectsSource, rc(world, comp.MotionBlur)) as
      | { shutterAngle: number; maxRadiusPixels: number; sampleCount: number; targetFps: number }
      | undefined,
    readCamComp(world, row, effectsSource, rc(world, comp.DepthOfField)) as
      | (Partial<comp.DepthOfFieldData> & { focalLength?: number })
      | undefined,
    w,
    h,
    camC.BLOOM_ENABLED,
    camC.CAMERA_EXPOSURE_MODE_AUTO,
  );
  if (cam.postProcessing !== false) {
    const local = readCamComp<comp.LocalExposureData>(
      world,
      row,
      effectsSource,
      rc(world, comp.LocalExposure),
    );
    if (
      local &&
      (local.highlightContrastScale !== 1 ||
        local.shadowContrastScale !== 1 ||
        local.detailStrength !== 1)
    )
      out.localExposure = { ...local };
  }
  const [leRes, lfRes] = [
    comp.resolveLensEffects(
      readCamComp(world, row, effectsSource, rc(world, comp.LensEffects)) as never,
    ),
    comp.resolveLensFlare(
      readCamComp(world, row, effectsSource, rc(world, comp.LensFlare)) as never,
    ),
  ];
  if (leRes.ok && leRes.value)
    out.lensEffects = { ...leRes.value, vignetteColor: v3(leRes.value.vignetteColor, 0, 0, 0) };
  if (lfRes.ok && lfRes.value)
    out.lensFlare = { ...lfRes.value, tint: v3(lfRes.value.tint, 1, 1, 1) };
  return out as Partial<K.KernelStandardCameraInput>;
}
function resolveCameraClearColor(
  cc: camC.CameraData['clearColor'],
  defClear: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  return cc && cc.length >= 4 ? [cc[0] ?? 0, cc[1] ?? 0, cc[2] ?? 0, cc[3] ?? 1] : defClear;
}
function buildCameraInputFromRow(
  world: World,
  row: { readonly entity: EntityHandle; get<C>(c: C): unknown },
  cam: camC.CameraData,
  hasCameraView: boolean,
  pe: EntityHandle,
  gt: unknown,
  tr: unknown,
  aspect: number,
  w: number,
  h: number,
  defClear: readonly [number, number, number, number],
  effectsSource?: EntityHandle,
  defaultAntialias?: number,
): K.KernelStandardCameraInput {
  const post = extractLensAndPost(world, row as never, cam as never, w, h, effectsSource);
  const cw = resolveEntityWorldMatrix(world, pe, gt as never, tr as never);
  const view = K.kernelMat4Invert(cw, new Float32Array(16));
  const optics = K.buildKernelCameraOptics(
    { ...cam, isOrtho: cam.projection === camC.CAMERA_PROJECTION_ORTHOGRAPHIC },
    aspect,
    hasCameraView,
  );
  const clearColor = resolveCameraClearColor(cam.clearColor, defClear);
  const clipObj = K.buildCameraClipPlanesInput(
    comp.extractClippingPlanes(
      readCamComp(world, row, effectsSource, rc(world, comp.ClippingPlanes)) as never,
    ),
  );
  const validWp =
    typeof cam.whitePoint === 'number' && Number.isFinite(cam.whitePoint) && cam.whitePoint > 0;
  const resolvedAa = camC.resolveCameraAntialias(cam.antialias, defaultAntialias);
  const curve = camC.tonemapFromF32(cam.tonemap ?? camC.TONEMAP_FILMIC);
  return {
    viewProj: K.kernelMat4Multiply(optics.proj, view, new Float32Array(16)),
    view,
    ...optics,
    position: v3(cw, 0, 0, 0, 12),
    clearColor,
    exposure: post.autoExposure ? 1 : cam.exposure > 0 ? cam.exposure : 1,
    ...(validWp ? { whitePoint: cam.whitePoint } : {}),
    tonemap: curve === 'aces-filmic' ? 'aces' : curve,
    ...(cam.postProcessing === false ? { postProcessing: false } : {}),
    cullMask: cam.cullMask >>> 0 || 0xffff_ffff,
    ...clipObj,
    ...post,
    ...(resolvedAa === camC.ANTIALIAS_MSAA || resolvedAa === camC.ANTIALIAS_MSAA_FXAA
      ? { sampleCount: 4 as const }
      : {}),
    fxaa:
      cam.postProcessing !== false &&
      (resolvedAa === camC.ANTIALIAS_FXAA || resolvedAa === camC.ANTIALIAS_MSAA_FXAA),
    viewHistoryKey: `camera:${Number(row.entity)}`,
    historyVersion: cam.historyVersion ?? 0,
  };
}
function extractCamera(
  world: World,
  w: number,
  h: number,
  defClear: readonly [number, number, number, number],
  reqCam?: EntityHandle,
  defaultAntialias?: number,
): K.KernelStandardCameraInput {
  const camTok = rc(world, camC.Camera);
  const cvTok = rc(world, comp.CameraView);
  const actRaw = reqCam === undefined ? getActiveCamera(world) : undefined;
  const actEnt =
    actRaw && world.hasComponent(actRaw.entity as EntityHandle, camTok)
      ? (actRaw.entity as EntityHandle)
      : undefined;
  const actView = actRaw?.viewEntity as EntityHandle | undefined;
  const hasView =
    actEnt !== undefined &&
    actView !== undefined &&
    actView !== actEnt &&
    world.hasComponent(actView, camTok);
  const camEnt = reqCam ?? actEnt;
  const effectsSource = reqCam === undefined && hasView ? actView : undefined;
  const [aspect, selTarget] = [
    Math.max(w, 1) / Math.max(h, 1),
    camEnt ?? (getActiveCamera(world)?.entity as EntityHandle | undefined),
  ];
  let [selected, fallback, sawDisabled] = [
    undefined as K.KernelStandardCameraInput | undefined,
    undefined as K.KernelStandardCameraInput | undefined,
    false,
  ];
  const q = world.query({
    read: [camTok],
    optional: [
      cvTok,
      Transform,
      GlobalTransform,
      rc(world, comp.ClippingPlanes),
      rc(world, comp.LensEffects),
      rc(world, comp.LensFlare),
      rc(world, comp.LocalExposure),
      rc(world, comp.MotionBlur),
      rc(world, comp.DepthOfField),
    ],
  });
  if (q.ok)
    q.value.forEach((row) => {
      if (selected) return;
      const [cam, cv] = [row.get(camTok), row.get(cvTok)];
      if (camEnt === undefined && !cam.target && cv && !cv.enabled) {
        sawDisabled = true;
        return;
      }
      const isMatch = selTarget !== undefined ? row.entity === selTarget : !cam.target;
      if (!isMatch && (camEnt !== undefined || fallback !== undefined)) return;
      const effSrc = isMatch ? effectsSource : undefined;
      const effectiveCv = readCamComp(world, row, effSrc, cvTok);
      const built = buildCameraInputFromRow(
        world,
        row as never,
        cam,
        effectiveCv !== undefined,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
        aspect,
        w,
        h,
        defClear,
        effSrc,
        defaultAntialias,
      );
      if (isMatch) selected = built;
      else fallback = built;
    });
  if (selected ?? fallback) return (selected ?? fallback) as K.KernelStandardCameraInput;
  return K.buildFallbackKernelCamera(aspect, sawDisabled, defClear);
}
function readDirectLightFunction(
  world: World,
  entity: EntityHandle,
): K.LightFunctionSnapshot | undefined {
  const lfComp =
    (world.components.resolve(comp.LightFunction.name) as typeof comp.LightFunction | undefined) ??
    comp.LightFunction;
  if (!world.assets || !world.hasComponent(entity, lfComp)) return undefined;
  const read = world[worldRead];
  const rawMat = read.getFieldValue(entity, lfComp, 'material') as number | undefined;
  const matH = rawMat === undefined ? 0 : Math.round(Number(rawMat));
  if (!Number.isFinite(matH) || matH <= 0) return undefined;
  const store = runtimeAssets(world.assets);
  const reg = runtimeAssetRegistry(world.assets);
  return K.resolveKernelDirectLightFunctionSnapshot({
    entityNum: Number(entity),
    matH,
    resolved: store.resolveAsset(matH) as never,
    rawFields: {
      scale: readRenderArrayView(world, entity, lfComp, 'scale') as Float32Array | undefined,
      fadeDistance: read.getFieldValue(entity, lfComp, 'fadeDistance') as number | undefined,
      disabledBrightness: read.getFieldValue(entity, lfComp, 'disabledBrightness') as
        | number
        | undefined,
      uvMode: read.getFieldValue(entity, lfComp, 'uvMode') as number | undefined,
      anchor: readRenderArrayView(world, entity, lfComp, 'anchor') as Float32Array | undefined,
      rollDeg: read.getFieldValue(entity, lfComp, 'rollDeg') as number | undefined,
      rectConeAngleDeg: read.getFieldValue(entity, lfComp, 'rectConeAngleDeg') as
        | number
        | undefined,
    },
    getProjectionPasses: (mat) => reg.getMaterialProjectionForPayload(mat)?.passes,
    guidOf: (h) => reg.guidOf(h as AssetHandle<'material'>),
    isVideoHandle: (h) => {
      const r = store.resolveAsset(h as AssetHandle<'texture' | 'gpu-texture' | 'video'>);
      return r.ok && r.value.kind === 'video';
    },
    onError: (err) =>
      routeWorldError(world, err as never, { systemName: 'RenderSystem.extract (light-function)' }),
  });
}
function extractLights(
  world: World,
  camPos: readonly [number, number, number],
  defaultFilter?: 'pcfMobile3',
) {
  const [lights, byId] = [[] as K.KernelStandardLightInput[], new Map<number, number>()];
  let [lightModifiers, lightFunctionCandidates, nextId] = [
    undefined as LightMod[] | undefined,
    undefined as K.LightFunctionAtlasCandidate[] | undefined,
    1,
  ];
  const appendExtra = (
    light: K.KernelStandardLightInput,
    entity: EntityHandle,
    axisX?: ArrayLike<number>,
    axisY?: ArrayLike<number>,
    mod?: Omit<LightMod, 'lightId' | 'entity' | 'axisX' | 'axisY'>,
  ) => {
    lights.push(light);
    byId.set(light.id, Number(entity));
    if (!(light.intensity > 0) || light.lightingChannels === 0) return;
    const hasMod =
      mod !== undefined &&
      ((mod.iesHandle ?? 0) > 0 || (mod.textureHandle ?? 0) > 0 || (mod.rectRange ?? 0) > 0);
    if (hasMod) {
      lightModifiers ??= [];
      lightModifiers.push({ ...mod, lightId: light.id, entity: Number(entity), axisX, axisY });
    }
    const lf = readDirectLightFunction(world, entity);
    if (!lf) return;
    lightFunctionCandidates ??= [];
    lightFunctionCandidates.push({
      entityKey: light.id,
      sourceEntity: Number(entity),
      kind: light.kind === 'rect' ? 'rect-area' : light.kind,
      position: light.position,
      direction: light.kind === 'rect' ? undefined : light.direction,
      axisX,
      axisY,
      cosOuter: light.outerConeCos,
      range: light.kind === 'rect' ? light.rectRange : light.range,
      ...(light.kind === 'rect'
        ? {
            rectWidth: (light.range ?? 1) * 2,
            rectHeight: (light.rectHalfHeight?.[3] ?? 0.5) * 2,
          }
        : {}),
      lightFunction: lf,
    });
  };
  const dirQ = world.query({
    read: [comp.DirectionalLight],
    optional: [Transform, GlobalTransform],
  });
  if (dirQ.ok)
    dirQ.value.forEach((row) => {
      const gt = row.get(GlobalTransform);
      const tr = row.get(Transform);
      const m =
        gt !== undefined || tr !== undefined
          ? resolveEntityWorldMatrix(world, row.entity, gt, tr)
          : undefined;
      appendExtra(
        K.buildDirectionalLightKernelInput(
          nextId++,
          row.get(comp.DirectionalLight) as unknown as Record<string, unknown>,
          defaultFilter,
          Number(row.entity),
          m,
        ),
        row.entity,
      );
    });
  const ptQ = world.query({
    read: [comp.PointLight],
    optional: [Transform, GlobalTransform, comp.PointLightShadow],
  });
  if (ptQ.ok)
    ptQ.value.forEach((row) => {
      const m = resolveEntityWorldMatrix(
        world,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
      );
      const [pl, ps, id] = [row.get(comp.PointLight), row.get(comp.PointLightShadow), nextId++];
      appendExtra(
        K.buildPointLightKernelInput(
          id,
          m,
          pl as unknown as Record<string, unknown>,
          ps as unknown as Record<string, unknown> | undefined,
          Number(row.entity),
        ),
        row.entity,
        v3(m, 1, 0, 0),
        v3(m, 0, 1, 0, 4),
        { iesHandle: Number(pl.iesProfile) > 0 ? Number(pl.iesProfile) : undefined },
      );
    });
  const spQ = world.query({ read: [comp.SpotLight], optional: [Transform, GlobalTransform] });
  if (spQ.ok)
    spQ.value.forEach((row) => {
      const [m, sl, id] = [
        resolveEntityWorldMatrix(world, row.entity, row.get(GlobalTransform), row.get(Transform)),
        row.get(comp.SpotLight),
        nextId++,
      ];
      const [ck, ies] = [
        Number(sl.projector) > 0 ? Number(sl.projector) : Number(sl.cookie),
        Number(sl.iesProfile),
      ];
      appendExtra(
        K.buildSpotLightKernelInput(
          id,
          m,
          sl as unknown as Record<string, unknown>,
          Number(row.entity),
        ),
        row.entity,
        v3(m, 1, 0, 0),
        v3(m, 0, 1, 0, 4),
        {
          ...(ies > 0 ? { iesHandle: ies } : {}),
          ...(ck > 0 ? { textureHandle: ck } : {}),
          rollDeg: sl.rollDeg,
        },
      );
    });
  const rcQ = world.query({ read: [comp.RectAreaLight], optional: [GlobalTransform, Transform] });
  if (rcQ.ok)
    rcQ.value.forEach((row) => {
      const rect = row.get(comp.RectAreaLight);
      const vr = validateRectAreaLightData(rect);
      if (!vr.ok) {
        routeWorldError(world, vr.error, { systemName: 'KernelRenderHost.rect-area-light' });
        return;
      }
      const m = resolveEntityWorldMatrix(
        world,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
      );
      const [position, id] = [v3(m, 0, 0, 0, 12), nextId++];
      const f = buildRectAreaWorldFrame({
        center: position,
        axisX: v3(m, 1, 0, 0),
        axisY: v3(m, 0, 1, 0, 4),
        width: rect.width,
        height: rect.height,
      });
      const [rIes, rTex] = [Number(rect.iesProfile), Number(rect.sourceTexture)];
      appendExtra(
        {
          id,
          kind: 'rect',
          position,
          direction: [-(f.axisX[0] ?? 1), -(f.axisX[1] ?? 0), -(f.axisX[2] ?? 0)],
          rectHalfHeight: [f.axisY[0] ?? 0, f.axisY[1] ?? 1, f.axisY[2] ?? 0, f.halfHeight],
          color: K.resolveLightLinearColor(rect.color, rect.useTemperature, rect.temperature),
          intensity: rect.intensity,
          range: f.halfWidth,
          ...(Number.isFinite(rect.range) && rect.range > 0 ? { rectRange: rect.range } : {}),
          castShadow: Boolean(rect.castShadow),
          lightingChannels: rect.lightingChannels >>> 0,
          ...(Number.isFinite(rect.indirectLightingIntensity)
            ? { indirectLightingIntensity: Math.max(0, rect.indirectLightingIntensity) }
            : {}),
        },
        row.entity,
        f.axisX,
        f.axisY,
        {
          ...(rIes > 0 ? { iesHandle: rIes } : {}),
          ...(rTex > 0 ? { textureHandle: rTex } : {}),
          halfWidth: f.halfWidth,
          halfHeight: f.halfHeight,
          rectRange: Number.isFinite(rect.range) && rect.range > 0 ? rect.range : undefined,
        },
      );
    });
  const out = K.rankKernelLocalLights(lights, camPos);
  return {
    lights: out,
    lightEntities: out.map((l) => byId.get(l.id)),
    lightModifiers,
    lightFunctionCandidates,
  };
}
function extractFog(world: World): K.KernelStandardFogInput | undefined {
  let out: K.KernelStandardFogInput | undefined;
  const q = world.query({ read: [comp.Fog] });
  if (q.ok)
    q.value.forEach((row) => {
      if (out) return;
      const f = row.get(comp.Fog);
      out = {
        sourceEntity: Number(row.entity),
        mode:
          f.mode === comp.FogModeValue.linear
            ? 'linear'
            : f.mode === comp.FogModeValue.exp2
              ? 'exp2'
              : 'exp',
        color: v3(f.color, 0, 0, 0),
        density: f.density,
        heightFalloff: f.heightFalloff,
        near: f.near,
        far: f.far,
        maxOpacity: f.maxOpacity,
        skyOpacity: f.skyOpacity,
        sunScatter: f.sunScatter,
      };
    });
  return out;
}
export type ExtractedKernelWorldView = Omit<K.KernelStandardFrameInput, 'objects'> & {
  readonly lightEntities?: readonly (number | undefined)[];
  readonly lightModifiers?: readonly LightMod[];
  readonly lightFunctionCandidates?: readonly K.LightFunctionAtlasCandidate[];
};
export function extractWorldViewToKernel(
  world: World,
  options: ExtractWorldToKernelOptions,
  selection = K.selectKernelSkylight(world, comp),
  stableOrigin?: K.KernelStableViewOrigin,
): ExtractedKernelWorldView {
  const [width, height] = [Math.max(1, options.width | 0), Math.max(1, options.height | 0)];
  const baseCam = extractCamera(
    world,
    width,
    height,
    options.defaultClearColor ?? [0.05, 0.06, 0.08, 1],
    options.cameraEntity,
    options.defaultAntialias,
  );
  const cam =
    options.contactShadows === undefined
      ? baseCam
      : { ...baseCam, contactShadows: options.contactShadows };
  const raw = extractLights(world, cam.position, options.defaultDirectionalShadowFilter);
  const { camera, lights } = K.applyKernelPreViewTranslation(cam, raw.lights, stableOrigin);
  const { skylight } = selection;
  const fog = extractFog(world);
  return {
    width,
    height,
    camera,
    skylight,
    ...(fog ? { fog } : {}),
    ...(options.skybox ? { skybox: options.skybox } : {}),
    lights,
    lightEntities: raw.lightEntities,
    ...(raw.lightModifiers ? { lightModifiers: raw.lightModifiers } : {}),
    ...(raw.lightFunctionCandidates
      ? { lightFunctionCandidates: raw.lightFunctionCandidates }
      : {}),
    ...(options.readbackTicketId !== undefined
      ? { readbackTicketId: options.readbackTicketId }
      : {}),
    ...(options.userData !== undefined ? { userData: options.userData } : {}),
  };
}
export function extractWorldToKernelFrame(
  world: World,
  options: ExtractWorldToKernelOptions,
): K.KernelStandardFrameInput {
  const [view, objects] = [
    extractWorldViewToKernel(world, options),
    [] as K.KernelStandardRenderObjectInput[],
  ];
  const [mfTok, MeshRenderer, spTok] = [
    rc(world, comp.MeshFilter),
    rc(world, comp.MeshRenderer),
    rc(world, comp.ShadowParticipation),
  ];
  const q = world.query({
    read: [mfTok, MeshRenderer],
    optional: [Transform, GlobalTransform, spTok],
  });
  if (q.ok) {
    const [vis, pvt] = [resolveVisibility(world), view.camera.preViewTranslation];
    let overflowRowId = 0x100_0000_0000;
    q.value.forEach((row) => {
      if (vis.effective(row.entity) === 'hidden') return;
      const [mf, mr] = [row.get(mfTok), row.get(MeshRenderer)];
      const meshKey = Number(mf.assetHandle);
      const rawAssets = (
        world as { readonly assets?: { read?(h: unknown): { ok: boolean; value?: unknown } } }
      ).assets;
      const matKeys = K.resolveExtractSubmeshMaterialKeys(
        (rawAssets ? runtimeAssetRegistry(world.assets) : undefined) ?? rawAssets,
        mf.assetHandle,
        mr.materials,
      );
      if (!meshKey || !matKeys.length) return;
      const worldMatrix = resolveEntityWorldMatrix(
        world,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
      );
      if (pvt) {
        worldMatrix[12] = (worldMatrix[12] ?? 0) + pvt[0];
        worldMatrix[13] = (worldMatrix[13] ?? 0) + pvt[1];
        worldMatrix[14] = (worldMatrix[14] ?? 0) + pvt[2];
      }
      const sp = row.get(spTok);
      const [castShadow, receiveShadow, tint] = [
        sp ? sp.cast !== false : true,
        sp ? sp.receive !== false : true,
        K.kernelObjectTint(mr.tint),
      ];
      const eNum = Number(row.entity) >>> 0;
      for (let s = 0; s < matKeys.length; s++) {
        const materialKey = matKeys[s];
        if (materialKey)
          objects.push({
            entityId: s < 16 ? eNum * 16 + s : overflowRowId++,
            meshKey,
            submeshIndex: s,
            materialKey,
            worldMatrix,
            visible: true,
            castShadow,
            receiveShadow,
            frustumCulled: mr.frustumCulled !== false,
            ...(mr.rayTracingFarField === true ? { rayTracingFarField: true } : {}),
            layerMask: mr.renderLayers >>> 0 || 1,
            tint,
          });
      }
    });
  }
  return { ...view, objects };
}
export function extractLodCameraParams(
  world: World,
  cameraEntity?: EntityHandle,
): K.KernelLodCameraParams | undefined {
  const q = world.query({
    read: [camC.Camera],
    optional: [comp.CameraView, Transform, GlobalTransform],
  });
  if (!q.ok) return undefined;
  const target = cameraEntity ?? (getActiveCamera(world)?.entity as EntityHandle | undefined);
  let [picked, fallback] = [
    undefined as K.KernelLodCameraParams | undefined,
    undefined as K.KernelLodCameraParams | undefined,
  ];
  q.value.forEach((row) => {
    if (picked) return;
    const [cam, cv] = [row.get(camC.Camera), row.get(comp.CameraView)];
    if (cameraEntity === undefined && !cam.target && cv && !cv.enabled) return;
    const isMatch = target !== undefined ? row.entity === target : !cam.target;
    if (!isMatch && (cameraEntity !== undefined || fallback !== undefined)) return;
    const cw = resolveEntityWorldMatrix(
      world,
      row.entity,
      row.get(GlobalTransform),
      row.get(Transform),
    );
    const ortho = cam.projection === camC.CAMERA_PROJECTION_ORTHOGRAPHIC;
    const built: K.KernelLodCameraParams = {
      posX: cw[12] as number,
      posY: cw[13] as number,
      posZ: cw[14] as number,
      projection: ortho ? 'orthographic' : 'perspective',
      fov: cam.fov > 0 ? cam.fov : (60 * Math.PI) / 180,
      orthoHeight: Math.abs(cam.top - cam.bottom),
    };
    if (isMatch) picked = built;
    else fallback = built;
  });
  return picked ?? fallback;
}
