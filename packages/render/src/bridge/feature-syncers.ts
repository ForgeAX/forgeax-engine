import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readMutationEpoch, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import * as K from '@forgeax/engine-render-kernel';
import {
  type EcsLumenAutowireConfig,
  lumenOptionsFromStandardGi,
  standardGiFromLumenConfig,
} from '@forgeax/engine-render-kernel';
import { Children, GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { AMBIENT_OCCLUSION_INHERIT, AmbientOcclusion } from '../components/ambient-occlusion';
import * as camC from '../components/camera';
import * as comp from '../components/index';
import {
  EDITOR_ASSISTANCE_LIMITS,
  readEditorAssistance,
  readEditorAssistanceSource,
  type SubmittedEditorAssistanceFrame,
} from '../features/editor-assistance/state';
import { worldRenderResources } from '../resource-scope';
import { getActiveCamera } from '../systems/active-camera';
import { VolumetricFog } from '../volume/component';
import type { EcsFeatureSyncer, EcsSceneBridge } from './ecs-scene-bridge';

export {
  EMPTY_OIT_INELIGIBLE,
  resolveDirectionalShadowTargets,
  resolveKernelHwrtCapability,
} from '@forgeax/engine-render-kernel';
export { collectProjectedDecalInputs } from '../features/plan';
export type { EcsLumenAutowireConfig };
export { lumenOptionsFromStandardGi, standardGiFromLumenConfig };
export type EcsAmbientOcclusionInput = K.KernelAmbientOcclusionInput;
export type EcsAutowireHostAdapter = K.KernelAutowireHostAdapter<World>;
export type OitSubsurfaceSyncState = K.OitSubsurfaceSyncState;

const AUTOWIRE_COMPS: K.KernelAutowireComponents = {
  AmbientOcclusion,
  Atmosphere: comp.Atmosphere,
  Camera: camC.Camera,
  DirectionalLight: comp.DirectionalLight,
  PointLight: comp.PointLight,
  SpotLight: comp.SpotLight,
  Skylight: comp.Skylight,
  ScreenSpaceReflection: comp.ScreenSpaceReflection,
  VolumetricFog,
  Transform,
  GlobalTransform,
  antialiasTaa: camC.ANTIALIAS_TAA,
  antialiasTsr: camC.ANTIALIAS_TSR,
  antialiasSmaa: camC.ANTIALIAS_SMAA,
  exposureAuto: camC.CAMERA_EXPOSURE_MODE_AUTO,
  exposureAutoUe: camC.CAMERA_EXPOSURE_MODE_AUTO_UE,
  aoInherit: AMBIENT_OCCLUSION_INHERIT,
  getActiveCameraEntity: (w) => getActiveCamera(w as World)?.entity,
  onLightShaftError: (world, error) =>
    routeWorldError(world as World, error, { systemName: 'KernelRenderHost.light-shafts' }),
};

export class EcsAutowireSync extends K.KernelAutowireSync<World> {
  constructor(cfg?: EcsLumenAutowireConfig, defaultAerialQuality: 'rgb' | 'fast' = 'rgb') {
    super(AUTOWIRE_COMPS, cfg, defaultAerialQuality);
  }
}

export class EcsEnvSync extends K.KernelEnvSync {
  constructor() {
    super({
      Skylight: comp.Skylight,
      SkyboxBackground: comp.SkyboxBackground,
      Atmosphere: comp.Atmosphere,
    });
  }
}

export function createOitSubsurfaceFeatureSyncer(
  bridge: EcsSceneBridge<World>,
  getHandles: () => {
    readonly subsurface?: K.SubsurfaceScatterKernelFeatureHandle | undefined;
    readonly oit?: K.OitCompositeKernelFeatureHandle | undefined;
    readonly r16floatRenderable: boolean;
  },
  onState?: (s: OitSubsurfaceSyncState) => void,
): EcsFeatureSyncer<World> {
  return {
    id: 'render.oit-subsurface',
    order: 200,
    hasComponents(): boolean {
      return bridge.materialUse.materialCount > 0 || (bridge.assets?.materialCache.size ?? 0) > 0;
    },
    sync(ctx) {
      const cache = bridge.assets?.materialCache;
      if (!cache) return;
      const [h, mats] = [getHandles(), [...bridge.materialUse.materials()]];
      let wantsOit = false;
      const camQ = ctx.world.query({ read: [camC.Camera] });
      if (camQ.ok)
        camQ.value.forEach((r) => {
          if (
            ctx.world[worldRead].getFieldValue(r.entity, camC.Camera, 'transparency') ===
            camC.TRANSPARENCY_WEIGHTED_BLENDED
          )
            wantsOit = true;
        });
      const transparentFacts = [];
      for (const mh of mats) {
        const f = cache.read(ctx.world, mh as AssetHandle);
        if (f?.isTransparent) {
          transparentFacts.push({
            count: Math.max(1, bridge.materialUse.usersOfAnySlot(mh).size || 1),
            oitEligible: f.oitEligible,
            oitIneligibleReason: f.oitIneligibleReason,
            asset: f.asset,
          });
        }
      }
      const profiles = cache.collectSubsurfaceProfiles(ctx.world, mats);
      bridge.syncSubsurfaceProfileSlots(
        ctx.world,
        profiles.map((p) => p.key),
      );
      onState?.(
        K.computeOitAndSubsurfaceSyncState({
          profiles,
          transparentFacts,
          wantsOit,
          r16: h.r16floatRenderable,
          setSubsurface: (p) => h.subsurface?.setParams(p as never),
          setOit: (p) => h.oit?.setState(p),
        }),
      );
      cache.retainHandles(mats);
    },
  };
}

function extractEcsEditorAssistance(
  world: World,
  fallbackCam?: EntityHandle,
): K.EditorAssistanceSourceFrame<EntityHandle> | undefined {
  const res = worldRenderResources(world);
  return K.buildEditorAssistanceSourceFrame<EntityHandle>({
    input: readEditorAssistanceSource(world),
    fallbackCam,
    sourceIdentity: world.identity,
    sourceMutationEpoch: readMutationEpoch(world),
    limits: EDITOR_ASSISTANCE_LIMITS,
    isAlive: (e) => world.componentsOf(e).ok,
    getChildren: (e) => {
      const ch = world.get(e, Children);
      return ch.ok ? (Array.from(ch.value.entities) as unknown as readonly EntityHandle[]) : [];
    },
    getEntityAabbAndWorld: (e) => {
      const [mf, gt] = [world.get(e, comp.MeshFilter), world.get(e, GlobalTransform)];
      if (!mf.ok || !gt.ok) return undefined;
      const ma = res.resolveAsset(mf.value.assetHandle);
      return ma.ok && ma.value.kind === 'mesh' && ma.value.aabb
        ? { aabb: ma.value.aabb, world: gt.value.world }
        : undefined;
    },
  });
}

export class EcsEditorAssistanceSync {
  private readonly ctrl = new K.KernelEditorAssistanceController<EntityHandle>();
  constructor(
    private readonly getAttrWin: (
      m: MeshAsset,
      k: string,
    ) => K.KernelMeshAttributeWindowLike | undefined,
  ) {}
  setPublishedSource = (src: unknown, res?: (h: number, rev?: number) => MeshAsset | undefined) =>
    this.ctrl.setPublishedSource(src, res);
  getLastSubmitted = (): SubmittedEditorAssistanceFrame | undefined => this.ctrl.getLastSubmitted();
  dispose = (): void => this.ctrl.dispose();
  sync(
    world: World,
    host: {
      enableEditorAssistance: () => K.Result<K.EditorAssistanceOverlayFeatureHandle, K.KernelError>;
      setFeatureEnabled: (n: string, e: boolean) => boolean;
    },
    input: {
      readonly width: number;
      readonly height: number;
      readonly viewProjection: ArrayLike<number> | undefined;
      readonly frameId: number;
      readonly deviceGeneration?: number | undefined;
      readonly viewIdentity?: string | undefined;
      readonly cameraEntity?: EntityHandle | undefined;
    },
  ): void {
    const res = worldRenderResources(world);
    this.ctrl.applyFrame({
      localOn: readEditorAssistance(world)?.options.enabled === true,
      extractLocal: () => extractEcsEditorAssistance(world, input.cameraEntity),
      resolveLocalMesh: (h, rev) => {
        const r = res.resolveAsset(h as AssetHandle<'mesh'>, rev);
        return r.ok && r.value.kind === 'mesh' ? r.value : undefined;
      },
      getAttrWin: this.getAttrWin,
      host,
      ...input,
      freezeSubmitted: K.freezeSubmittedEditorAssistanceFrame,
    });
  }
}
