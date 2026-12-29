import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/assets-runtime';
import { defineSystem, type EntityHandle, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Atmosphere,
  BLOOM_ENABLED,
  Camera,
  DirectionalLight,
  Fog,
  perspective,
  Skylight,
  TONEMAP_ACES_FILMIC,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine/render';
import {
  cloudMaterialInstanceKind,
  cloudMaterialKind,
} from '@forgeax/engine/render/authoring';
import { Name, Transform } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';
import {
  CAMERA_PRESETS,
  type CameraPresetId,
  CLOUD_GUIDS,
  cloudPresetInputs,
  getCameraPreset,
  getSkyPreset,
  PACKAGE_IDS,
  SKY_PRESETS,
  type SkyPresetId,
  sunDirectionFromAngles,
} from './shared/presets.ts';

export type CloudShowcaseCommand =
  | { readonly type: 'preset'; readonly id: SkyPresetId }
  | { readonly type: 'camera'; readonly id: CameraPresetId }
  | { readonly type: 'sun'; readonly elevationDeg?: number; readonly azimuthDeg?: number }
  | { readonly type: 'coverage'; readonly bias: number }
  | { readonly type: 'windSpeed'; readonly scale: number }
  | { readonly type: 'windPause'; readonly paused: boolean }
  | { readonly type: 'samples'; readonly scale: number }
  | { readonly type: 'shadowMode'; readonly mode: 0 | 1 }
  | { readonly type: 'detail'; readonly enabled: boolean }
  | { readonly type: 'atmoShadow'; readonly strength: number }
  | { readonly type: 'lookDelta'; readonly dx: number; readonly dy: number }
  | { readonly type: 'requestState' };

export interface CloudShowcaseState {
  readonly presetId: SkyPresetId;
  readonly cameraId: CameraPresetId;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly coverageBias: number;
  readonly windSpeedScale: number;
  readonly windPaused: boolean;
  readonly viewSampleCountScale: number;
  readonly shadowMode: 0 | 1;
  readonly useDetail: boolean;
  readonly atmosphereShadowStrength: number;
  readonly cameraPos: readonly [number, number, number];
  readonly cameraYawDeg: number;
  readonly cameraPitchDeg: number;
  readonly materialGuid: string;
  readonly textureGuids: readonly string[];
}

interface KeyboardInput {
  readonly justPressedCode: (code: string) => boolean;
  readonly downCode: (code: string) => boolean;
}

function cameraQuatFromYawPitch(
  yawDeg: number,
  pitchDeg: number,
): [number, number, number, number] {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const qYaw = quat.fromAxisAngle(quat.create(), [0, 1, 0], yaw);
  const qPitch = quat.fromAxisAngle(quat.create(), [1, 0, 0], pitch);
  const out = quat.multiply(quat.create(), qYaw, qPitch);
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function computeFreeFlyDelta(
  kb: KeyboardInput,
  yawDeg: number,
  pitchDeg: number,
  dt: number,
): [number, number, number] | null {
  const fwd = (kb.downCode('KeyW') ? 1 : 0) - (kb.downCode('KeyS') ? 1 : 0);
  const strafe = (kb.downCode('KeyD') ? 1 : 0) - (kb.downCode('KeyA') ? 1 : 0);
  const up = (kb.downCode('KeyE') ? 1 : 0) - (kb.downCode('KeyQ') ? 1 : 0);
  if (fwd === 0 && strafe === 0 && up === 0) return null;
  const boost = kb.downCode('ShiftLeft') || kb.downCode('ShiftRight');
  const speed = (boost ? 900 : 220) * dt;
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const fx = -Math.sin(yaw) * Math.cos(pitch);
  const fy = Math.sin(pitch);
  const fz = -Math.cos(yaw) * Math.cos(pitch);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  return [(fx * fwd + rx * strafe) * speed, (fy * fwd + up) * speed, (fz * fwd + rz * strafe) * speed];
}

function pollPresetHotkeys(
  kb: KeyboardInput,
  onPreset: (id: SkyPresetId) => void,
  onCamera: (id: CameraPresetId) => void,
): void {
  for (let i = 0; i < SKY_PRESETS.length; i++) {
    if (kb.justPressedCode(`Digit${i + 1}`)) onPreset(SKY_PRESETS[i]!.id);
  }
  for (let i = 0; i < CAMERA_PRESETS.length; i++) {
    if (kb.justPressedCode(`F${i + 1}`)) onCamera(CAMERA_PRESETS[i]!.id);
  }
}

export const cloudShowcaseEngine: Plugin.Object<Record<string, never>> = {
  name: 'volumetric-clouds/engine',
  inject: ['world', 'assets', 'gameHost'],
  async apply(ctx) {
    const { world, assets, gameHost: host } = ctx;
    if (!assets) throw new Error('volumetric-clouds/engine requires assets');
    if (!host) throw new Error('volumetric-clouds/engine requires gameHost');

    host.setPointerLockAllowed?.(false);

    await ctx.effect(async function* () {
      const ray = (await assets.load(assets.parseGuid(CLOUD_GUIDS.material), cloudMaterialKind)).unwrap();
      yield () => assets.release(ray).unwrap();
      const beer = (await assets.load(assets.parseGuid(CLOUD_GUIDS.beerMaterial), cloudMaterialKind)).unwrap();
      yield () => assets.release(beer).unwrap();
      const initialPreset = getSkyPreset('golden-cumulus');
      const initial = cloudPresetInputs(initialPreset);
      const initialCamera = getCameraPreset(initialPreset.defaultCamera);
      type InstanceKey = keyof typeof CLOUD_GUIDS.instances;
      const loadInstance = async (key: InstanceKey) => {
        const guid = assets.parseGuid(CLOUD_GUIDS.instances[key]);
        return (await assets.load(guid, cloudMaterialInstanceKind)).unwrap();
      };
      const instances = new Map<InstanceKey, Awaited<ReturnType<typeof loadInstance>>>();
      for (const key of Object.keys(CLOUD_GUIDS.instances) as InstanceKey[]) {
        const handle = await loadInstance(key);
        yield () => assets.release(handle).unwrap();
        instances.set(key, handle);
      }
      const baseInstance = (key: InstanceKey) => assets.read(instances.get(key)!).unwrap();
      const base = baseInstance(initialPreset.instanceKey);
      const rayLive = assets.create(cloudMaterialInstanceKind, base).unwrap();
      yield () => assets.release(rayLive).unwrap();
      const beerLive = assets.create(cloudMaterialInstanceKind, { ...base, material: CLOUD_GUIDS.beerMaterial }).unwrap();
      yield () => assets.release(beerLive).unwrap();

      const state = {
        presetId: initialPreset.id as SkyPresetId,
        cameraId: initialCamera.id as CameraPresetId,
        sunElevationDeg: initialPreset.sunElevationDeg,
        sunAzimuthDeg: initialPreset.sunAzimuthDeg,
        coverageBias: initialPreset.layer.coverageBias,
        windSpeedScale: 1.0,
        windPaused: false,
        viewSampleCountScale: initialPreset.layer.viewSampleCountScale,
        shadowMode: 0 as 0 | 1,
        useDetail: true,
        atmosphereShadowStrength: initialPreset.layer.atmosphereShadowStrength,
        materialSeconds: 0,
        camPos: [...initialCamera.position] as [number, number, number],
        camYawDeg: initialCamera.yawDeg,
        camPitchDeg: initialCamera.pitchDeg,
        camFovDeg: initialCamera.fovDeg,
      };

      const spawned: EntityHandle[] = [];
      const track = (e: EntityHandle) => {
        spawned.push(e);
        return e;
      };
      yield () => {
        for (const e of spawned) world.despawn(e);
      };

      track(
        world
          .spawn(
            { component: Name, data: { value: 'Physical Atmosphere' } },
            { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: Atmosphere, data: { backgroundOnly: false } },
          )
          .unwrap(),
      );

      const skylightEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Physical Skylight' } },
            {
              component: Transform,
              data: { pos: [0, 200, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: Skylight, data: { intensity: initialPreset.skylightIntensity } },
          )
          .unwrap(),
      );

      const fogEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Atmospheric Height Fog' } },
            {
              component: Fog,
              data: {
                mode: 0,
                density: initialPreset.fogDensity,
                heightFalloff: initialPreset.fogHeightFalloff,
                color: [0.02, 0.025, 0.035],
              },
            },
          )
          .unwrap(),
      );

      const sunEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Key Sun' } },
            {
              component: DirectionalLight,
              data: {
                direction: sunDirectionFromAngles(state.sunElevationDeg, state.sunAzimuthDeg),
                color: [...initialPreset.sunColor],
                intensity: initialPreset.sunIntensity,
                ...initial.sun,
                castShadow: true,
                shadowDistance: 120,
              },
            },
          )
          .unwrap(),
      );

      const cloudEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Volumetric Cloud Layer' } },
            {
              component: VolumetricCloudLayer,
              data: {
                enabled: true,
                material: ray,
                materialInstance: rayLive,
                ...initial.shell,
              },
            },
            { component: VolumetricCloudRendering, data: { timeSeconds: 0 } },
          )
          .unwrap(),
      );

      const cameraEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Sky Camera' } },
            {
              component: Transform,
              data: {
                pos: [...state.camPos],
                quat: cameraQuatFromYawPitch(state.camYawDeg, state.camPitchDeg),
                scale: [1, 1, 1],
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({
                  fov: (state.camFovDeg * Math.PI) / 180,
                  aspect: 16 / 9,
                  near: 1.0,
                  far: 320_000,
                }),
                tonemap: TONEMAP_ACES_FILMIC,
                exposure: initialPreset.exposure,
                bloom: BLOOM_ENABLED,
                bloomThreshold: initialPreset.bloomThreshold,
                bloomIntensity: initialPreset.bloomIntensity,
              },
            },
          )
          .unwrap(),
      );

      const port = host.port ?? host.presentationPort;

      const snapshotState = (): CloudShowcaseState => ({
        presetId: state.presetId,
        cameraId: state.cameraId,
        sunElevationDeg: Math.round(state.sunElevationDeg * 10) / 10,
        sunAzimuthDeg: Math.round(state.sunAzimuthDeg * 10) / 10,
        coverageBias: Math.round(state.coverageBias * 100) / 100,
        windSpeedScale: Math.round(state.windSpeedScale * 100) / 100,
        windPaused: state.windPaused,
        viewSampleCountScale: Math.round(state.viewSampleCountScale * 100) / 100,
        shadowMode: state.shadowMode,
        useDetail: state.useDetail,
        atmosphereShadowStrength: Math.round(state.atmosphereShadowStrength * 100) / 100,
        cameraPos: [
          Math.round(state.camPos[0]),
          Math.round(state.camPos[1]),
          Math.round(state.camPos[2]),
        ],
        cameraYawDeg: Math.round(state.camYawDeg * 10) / 10,
        cameraPitchDeg: Math.round(state.camPitchDeg * 10) / 10,
        materialGuid: state.shadowMode === 0 ? CLOUD_GUIDS.material : CLOUD_GUIDS.beerMaterial,
        textureGuids: Object.values(assets.read(state.shadowMode === 0 ? rayLive : beerLive).unwrap().overrides)
          .filter((value): value is string => typeof value === 'string'),
      });

      const pushState = () => {
        port?.postMessage({ channel: 'cloud-state', state: snapshotState() });
      };

      const unregisterRead = host.gameProjection?.registerRead({
        id: 'volumetric-clouds.state',
        title: 'Volumetric Clouds Showcase State',
        description: 'Active sky preset, camera viewpoint, optical controls, and cloud readiness.',
        read: () => {
          const s = snapshotState();
          return { ...s, cameraPos: [...s.cameraPos], textureGuids: [...s.textureGuids] };
        },
      });
      if (unregisterRead !== undefined) yield unregisterRead;

      const syncCamera = () => {
        world
          .set(cameraEntity, Transform, {
            pos: [...state.camPos],
            quat: cameraQuatFromYawPitch(state.camYawDeg, state.camPitchDeg),
            scale: [1, 1, 1],
          })
          .unwrap();
        world
          .set(cameraEntity, Camera, { fov: (state.camFovDeg * Math.PI) / 180 })
          .unwrap();
      };

      const syncSun = () => {
        world
          .set(sunEntity, DirectionalLight, {
            direction: sunDirectionFromAngles(state.sunElevationDeg, state.sunAzimuthDeg),
          })
          .unwrap();
      };

      const syncMaterial = () => {
        const key = state.presetId === 'golden-cumulus' && !state.useDetail
          ? 'golden-cumulus-base' : getSkyPreset(state.presetId).instanceKey;
        const materialInstance = state.shadowMode === 0 ? rayLive : beerLive;
        assets.update(materialInstance, {
          overrides: { ...baseInstance(key).overrides, coverageBias: state.coverageBias, useDetail: state.useDetail },
        }).unwrap();
        world.set(cloudEntity, VolumetricCloudLayer, {
          material: state.shadowMode === 0 ? ray : beer, materialInstance,
        }).unwrap();
      };

      const applyCamera = (id: CameraPresetId) => {
        const c = getCameraPreset(id);
        state.cameraId = c.id;
        state.camPos = [...c.position];
        state.camYawDeg = c.yawDeg;
        state.camPitchDeg = c.pitchDeg;
        state.camFovDeg = c.fovDeg;
        syncCamera();
        world.set(cameraEntity, Camera, { historyVersion: world.get(cameraEntity, Camera).unwrap().historyVersion + 1 }).unwrap();
        pushState();
      };

      const applyPreset = (id: SkyPresetId, resetCam = false) => {
        const p = getSkyPreset(id);
        state.presetId = p.id;
        state.sunElevationDeg = p.sunElevationDeg;
        state.sunAzimuthDeg = p.sunAzimuthDeg;
        state.coverageBias = p.layer.coverageBias;
        state.viewSampleCountScale = p.layer.viewSampleCountScale;
        state.useDetail = baseInstance(p.instanceKey).overrides.useDetail === true;
        state.atmosphereShadowStrength = p.layer.atmosphereShadowStrength;
        const inputs = cloudPresetInputs(p);

        world
          .set(sunEntity, DirectionalLight, {
            direction: sunDirectionFromAngles(state.sunElevationDeg, state.sunAzimuthDeg),
            ...inputs.sun,
            color: [...p.sunColor],
            intensity: p.sunIntensity,
          })
          .unwrap();
        world.set(skylightEntity, Skylight, { intensity: p.skylightIntensity }).unwrap();
        world
          .set(fogEntity, Fog, { density: p.fogDensity, heightFalloff: p.fogHeightFalloff })
          .unwrap();
        world
          .set(cameraEntity, Camera, {
            exposure: p.exposure,
            bloomThreshold: p.bloomThreshold,
            bloomIntensity: p.bloomIntensity,
          })
          .unwrap();
        world.set(cloudEntity, VolumetricCloudLayer, inputs.shell).unwrap();
        syncMaterial();
        if (resetCam) applyCamera(p.defaultCamera);
        pushState();
      };

      const commandHandlers: {
        [K in CloudShowcaseCommand['type']]: (
          cmd: Extract<CloudShowcaseCommand, { readonly type: K }>,
        ) => void;
      } = {
        preset: (cmd) => applyPreset(cmd.id, false),
        camera: (cmd) => applyCamera(cmd.id),
        sun: (cmd) => {
          if (typeof cmd.elevationDeg === 'number') {
            state.sunElevationDeg = Math.max(2, Math.min(82, cmd.elevationDeg));
          }
          if (typeof cmd.azimuthDeg === 'number') {
            state.sunAzimuthDeg = Math.max(-180, Math.min(180, cmd.azimuthDeg));
          }
          syncSun();
          pushState();
        },
        coverage: (cmd) => {
          state.coverageBias = Math.max(-0.65, Math.min(0.45, cmd.bias));
          syncMaterial();
          pushState();
        },
        windSpeed: (cmd) => {
          state.windSpeedScale = Math.max(0, Math.min(5, cmd.scale));
          pushState();
        },
        windPause: (cmd) => {
          state.windPaused = cmd.paused;
          pushState();
        },
        samples: (cmd) => {
          state.viewSampleCountScale = Math.max(0.5, Math.min(2.5, cmd.scale));
          world
            .set(cloudEntity, VolumetricCloudLayer, {
              viewSampleCountScale: state.viewSampleCountScale,
            })
            .unwrap();
          pushState();
        },
        shadowMode: (cmd) => {
          state.shadowMode = cmd.mode;
          syncMaterial();
          pushState();
        },
        detail: (cmd) => {
          state.useDetail = cmd.enabled;
          syncMaterial();
          pushState();
        },
        atmoShadow: (cmd) => {
          state.atmosphereShadowStrength = Math.max(0, Math.min(1, cmd.strength));
          world.set(sunEntity, DirectionalLight, {
            cloudShadowOnAtmosphereStrength: state.atmosphereShadowStrength,
          }).unwrap();
          pushState();
        },
        lookDelta: (cmd) => {
          state.camYawDeg -= cmd.dx * 0.22;
          state.camPitchDeg = Math.max(-85, Math.min(85, state.camPitchDeg - cmd.dy * 0.22));
          syncCamera();
        },
        requestState: () => {
          pushState();
        },
      };

      const handleCommand = (cmd: CloudShowcaseCommand) => {
        const fn = commandHandlers[cmd.type] as (c: CloudShowcaseCommand) => void;
        fn(cmd);
      };

      if (port) {
        const onMsg = (event: MessageEvent) => {
          const data = event.data as { channel?: string; command?: CloudShowcaseCommand } | null;
          if (data?.channel === 'cloud-control' && data.command) handleCommand(data.command);
        };
        port.addEventListener?.('message', onMsg);
        port.start?.();
        yield () => port.removeEventListener?.('message', onMsg);
      }

      let lastTickMs = performance.now();
      let inspectTimer = 0;

      const cloudSimulationSystem = defineSystem({
        name: 'volumetric-clouds/sim',
        queries: [],
        fn: (world) => {
          const nowMs = performance.now();
          const clampedDt = Math.min(Math.max((nowMs - lastTickMs) / 1000, 0), 0.1);
          lastTickMs = nowMs;

          if (!state.windPaused && state.windSpeedScale > 0) {
            state.materialSeconds += clampedDt * state.windSpeedScale;
            world.set(cloudEntity, VolumetricCloudRendering, { timeSeconds: state.materialSeconds }).unwrap();
          }

          const kb = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)?.keyboard;
          if (kb) {
            pollPresetHotkeys(
              kb,
              (id) => applyPreset(id, false),
              (id) => applyCamera(id),
            );
            const delta = computeFreeFlyDelta(kb, state.camYawDeg, state.camPitchDeg, clampedDt);
            if (delta) {
              state.camPos[0] += delta[0];
              state.camPos[1] = Math.max(15, Math.min(18_000, state.camPos[1] + delta[1]));
              state.camPos[2] += delta[2];
              syncCamera();
            }
          }

          inspectTimer += clampedDt;
          if (inspectTimer >= 1.0) {
            inspectTimer = 0;
            pushState();
          }
        },
      });

      world.addSystem(Update, cloudSimulationSystem).unwrap();
      yield () => {
        world.removeSystem(Update, cloudSimulationSystem);
      };

      pushState();
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.engine,
  build: () =>
    ok({
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './engine.pack.ts', export: 'cloudShowcaseEngine' },
        config: {},
      },
    }),
});
