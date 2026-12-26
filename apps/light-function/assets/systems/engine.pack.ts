import type { GameProjectionValue } from '@forgeax/engine/app';
import { defineSystem, Update } from '@forgeax/engine/ecs';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  readLightFunctionAtlasSettings,
  readLightFunctionAtlasStats,
  type Renderer,
} from '@forgeax/engine/render';
import { worldDespawnScene } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';
import { guidText, PACKAGE_IDS, PLUGIN_KEYS, SCENE_REFS } from '../shared/asset-refs.ts';
import { installCameraController } from './camera-controller.ts';
import { createFixtureToggle } from './fixture-toggle.ts';
import { installGyroAnimation } from './gyro-animation.ts';
import { installLightFunctionController } from './light-function-controller.ts';
import {
  COURTYARD_COMMAND_CHANNEL,
  COURTYARD_STATE_CHANNEL,
  LIGHT_FUNCTION_GROUP_ORDER,
  parseAtlasFormat,
  parseCameraPresetId,
  parseLightGroupId,
  parseRenderPath,
  parseTimeSpeed,
  parseUvMode,
  type CourtyardCommand,
  type CourtyardHudState,
  type CourtyardHeroParamsState,
} from './protocol.ts';
import {
  SCENE_ENTITY_KEYS,
  resolveCourtyardEntity,
  tryResolveCourtyardEntity,
} from './scene-refs.ts';

function asProjection<T>(value: T): GameProjectionValue {
  return value as unknown as GameProjectionValue;
}

type HeroParamsInput = Partial<Record<keyof CourtyardHeroParamsState, unknown>>;

function parseHeroParams(input: HeroParamsInput): Partial<CourtyardHeroParamsState> {
  const logoUvMode = input.logoUvMode === undefined ? undefined : parseUvMode(input.logoUvMode);
  return {
    ...(logoUvMode === undefined ? {} : { logoUvMode }),
    ...(typeof input.logoScale === 'number' ? { logoScale: input.logoScale } : {}),
    ...(typeof input.logoRollDeg === 'number' ? { logoRollDeg: input.logoRollDeg } : {}),
    ...(typeof input.rectConeAngleDeg === 'number'
      ? { rectConeAngleDeg: input.rectConeAngleDeg }
      : {}),
    ...(typeof input.moonFadeDistance === 'number'
      ? { moonFadeDistance: input.moonFadeDistance }
      : {}),
    ...(typeof input.moonDisabledBrightness === 'number'
      ? { moonDisabledBrightness: input.moonDisabledBrightness }
      : {}),
    ...(typeof input.e7IesEnabled === 'boolean' ? { e7IesEnabled: input.e7IesEnabled } : {}),
    ...(typeof input.e7CookieEnabled === 'boolean'
      ? { e7CookieEnabled: input.e7CookieEnabled }
      : {}),
    ...(typeof input.e7LfEnabled === 'boolean' ? { e7LfEnabled: input.e7LfEnabled } : {}),
    ...(typeof input.stressTestEnabled === 'boolean'
      ? { stressTestEnabled: input.stressTestEnabled }
      : {}),
  };
}

function readCourtyardCommand(raw: unknown): CourtyardCommand | undefined {
  if (!raw || typeof raw !== 'object' || !('channel' in raw)) return undefined;
  if (raw.channel !== COURTYARD_COMMAND_CHANNEL) return undefined;
  return raw as unknown as CourtyardCommand;
}

export const courtyardEngine: Plugin.Object<{ readonly scene: string }> = {
  name: 'light-function-courtyard/engine',
  inject: ['world', 'assets', 'gameHost'],
  async apply(ctx, config) {
    const world = ctx.world;
    const assets = ctx.assets;
    const host = ctx.gameHost;
    if (!assets) {
      throw new Error('light-function-courtyard/engine requires assets');
    }

    const loading = new AbortController();
    ctx.effect(() => () => loading.abort(), 'light-function-courtyard/scene-load');

    const loaded = await assets.load(assets.parseGuid(config.scene), 'scene', {
      usage: 'render',
      signal: loading.signal,
    });
    if (loading.signal.aborted) {
      if (loaded.ok) assets.release(loaded.value).unwrap();
      return;
    }
    if (!loaded.ok) throw loaded.error;

    await ctx.effect(async function* () {
      const sceneHandle = loaded.value;
      yield () => {
        assets.release(sceneHandle).unwrap();
      };

      // Architectural showcase uses click-drag orbit + clickable HUD rather than pointer lock.
      host?.setPointerLockAllowed?.(false);

      const sceneRoot = assets.instantiate(sceneHandle, world).unwrap();
      yield () => {
        worldDespawnScene(world, sceneRoot).unwrap();
      };

      const cameraEntity = resolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.camera);
      const gyroOuter = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.gyroOuterRing);
      const gyroInner = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.gyroInnerRing);
      const gyroCore = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.gyroCoreHub);

      const fixtures = createFixtureToggle(world, sceneRoot);
      const gyro = installGyroAnimation(world, gyroOuter, gyroInner, gyroCore);
      yield () => gyro.dispose();

      const lf = await installLightFunctionController(
        world,
        assets,
        host,
        sceneRoot,
        () => ctx.get('renderer', false) as Renderer | undefined,
      );
      yield () => lf.dispose();

      const camera = installCameraController(
        world,
        cameraEntity,
        () => fixtures.toggleVisible(),
        () => gyro.togglePaused(),
      );
      yield () => camera.dispose();

      let frameCount = 0;

      const buildHudState = (): CourtyardHudState => ({
        activeCamera: camera.getActiveCamera(),
        lastPreset: camera.getLastPreset(),
        fixturesVisible: fixtures.isVisible(),
        gyroPaused: gyro.isPaused(),
        fogEnabled: lf.getFogEnabled(),
        timeSpeed: lf.getTimeSpeed(),
        renderPath: lf.getRenderPath(),
        cameraPosition: camera.getPosition(),
        cameraTarget: camera.getTarget(),
        gyroOuterDeg: gyro.getOuterAngleDeg(),
        gyroInnerDeg: gyro.getInnerAngleDeg(),
        frameCount,
        atlas: lf.getAtlasTelemetry(),
        hero: lf.getHeroParams(),
        lights: lf.getLightsState(),
      });

      let lastSentKey = '';
      const computeDiscreteKey = (): string => {
        const settings = readLightFunctionAtlasSettings(world);
        const stats = readLightFunctionAtlasStats(world);
        return `${camera.getActiveCamera()}|${camera.getLastPreset()}|${fixtures.isVisible()}|${gyro.isPaused()}|${lf.getFogEnabled()}|${lf.getTimeSpeed()}|${lf.getRenderPath()}|${settings.enabled}|${settings.format}|${settings.slotResolution}|${settings.supersample}|${settings.deferredUsesAtlas}|${settings.debugPreview}|${stats.activeLights}|${stats.uniqueSlots}|${stats.deduplicatedCount}|${stats.evictedCount}|${stats.screenSpaceCount}|${stats.degraded}|${lf.getHeroParams().stressTestEnabled}`;
      };

      const broadcastState = () => {
        lastSentKey = computeDiscreteKey();
        host?.port?.postMessage({
          channel: COURTYARD_STATE_CHANNEL,
          state: buildHudState(),
        });
      };

      const selectCameraPreset = (cmd: Extract<CourtyardCommand, { kind: 'setCamera' }>) => {
        const presetId = parseCameraPresetId(cmd.presetId);
        if (presetId !== undefined) {
          camera.selectPreset(presetId, cmd.instant === true);
          broadcastState();
        }
      };

      const setCameraPose = (cmd: Extract<CourtyardCommand, { kind: 'setCameraPose' }>) => {
        if (
          Array.isArray(cmd.position) &&
          cmd.position.length === 3 &&
          Array.isArray(cmd.target) &&
          cmd.target.length === 3
        ) {
          camera.setPose(cmd.position, cmd.target, cmd.fovDeg);
          broadcastState();
        }
      };

      const setAtlasSettings = (cmd: Extract<CourtyardCommand, { kind: 'setAtlasSettings' }>) => {
        const format = cmd.format === undefined ? undefined : parseAtlasFormat(cmd.format);
        lf.setAtlasSettings({
          ...(typeof cmd.enabled === 'boolean' ? { enabled: cmd.enabled } : {}),
          ...(format === undefined ? {} : { format }),
          ...(typeof cmd.slotResolution === 'number' && Number.isFinite(cmd.slotResolution)
            ? { slotResolution: cmd.slotResolution }
            : {}),
          ...(typeof cmd.supersample === 'boolean' ? { supersample: cmd.supersample } : {}),
          ...(typeof cmd.deferredUsesAtlas === 'boolean'
            ? { deferredUsesAtlas: cmd.deferredUsesAtlas }
            : {}),
          ...(typeof cmd.debugPreview === 'boolean' ? { debugPreview: cmd.debugPreview } : {}),
        });
        broadcastState();
      };

      const setLightGroup = (cmd: Extract<CourtyardCommand, { kind: 'setLightGroup' }>) => {
        const groupId = parseLightGroupId(cmd.groupId);
        if (groupId !== undefined && cmd.patch && typeof cmd.patch === 'object') {
          lf.setLightGroup(groupId, cmd.patch);
          broadcastState();
        }
      };

      const handleCommand = (raw: unknown) => {
        const cmd = readCourtyardCommand(raw);
        if (cmd === undefined) return;
        switch (cmd.kind) {
          case 'setCamera':
            selectCameraPreset(cmd);
            break;
          case 'setCameraPose':
            setCameraPose(cmd);
            break;
          case 'setFixturesVisible':
            if (typeof cmd.visible === 'boolean') {
              fixtures.setVisible(cmd.visible);
              broadcastState();
            }
            break;
          case 'toggleFixtures':
            fixtures.toggleVisible();
            broadcastState();
            break;
          case 'setGyroPaused':
            if (typeof cmd.paused === 'boolean') {
              gyro.setPaused(cmd.paused);
              broadcastState();
            }
            break;
          case 'toggleGyroPaused':
            gyro.togglePaused();
            broadcastState();
            break;
          case 'setFogEnabled':
            if (typeof cmd.enabled === 'boolean') {
              lf.setFogEnabled(cmd.enabled);
              broadcastState();
            }
            break;
          case 'setTimeSpeed': {
            const speed = parseTimeSpeed(cmd.speed);
            if (speed !== undefined) {
              lf.setTimeSpeed(speed);
              broadcastState();
            }
            break;
          }
          case 'setRenderPath': {
            const path = parseRenderPath(cmd.renderPath);
            if (path !== undefined) {
              lf.setRenderPath(path);
              broadcastState();
            }
            break;
          }
          case 'setAtlasSettings':
            setAtlasSettings(cmd);
            break;
          case 'setHeroParams':
            lf.setHeroParams(parseHeroParams(cmd));
            broadcastState();
            break;
          case 'setLightGroup':
            setLightGroup(cmd);
            break;
          case 'requestState':
            broadcastState();
            break;
        }
      };

      const onPortMessage = (event: MessageEvent) => {
        if (event.origin && typeof location !== 'undefined' && event.origin !== location.origin) {
          return;
        }
        handleCommand(event.data);
      };
      host?.port?.addEventListener('message', onPortMessage);
      host?.port?.start();
      yield () => {
        host?.port?.removeEventListener('message', onPortMessage);
      };

      const syncSystem = defineSystem({
        name: 'courtyard-hud-sync',
        queries: [],
        fn: () => {
          frameCount += 1;
          const discreteKey = computeDiscreteKey();
          if (discreteKey !== lastSentKey) {
            broadcastState();
          }
        },
      });
      world.addSystem(Update, syncSystem).unwrap();
      yield () => world.removeSystem(Update, syncSystem).unwrap();

      // Play / automation projection seam (used by `forgeax project play` & QA/smoke scripts)
      const registrar = host?.gameProjection;
      if (registrar !== undefined) {
        yield registrar.registerRead({
          id: 'courtyard.state',
          title: 'Nighttime Light Function Courtyard state',
          description:
            'Active camera, fixtures, gyro, fog, time speed, render path, Light Function Atlas telemetry, and hero parameters.',
          read: (): GameProjectionValue => asProjection(buildHudState()),
        });

        yield registrar.registerAction({
          id: 'courtyard.setCamera',
          title: 'Switch courtyard camera preset',
          description: 'Switch camera to cam1..cam6 (instant by default for deterministic capture).',
          argsSchema: {
            type: 'object',
            properties: {
              preset: { type: 'string', enum: ['cam1', 'cam2', 'cam3', 'cam4', 'cam5', 'cam6'] },
              instant: { type: 'boolean' },
            },
            required: ['preset'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const presetId = parseCameraPresetId(obj.preset ?? obj.id ?? obj.camera);
            if (presetId === undefined) {
              throw new Error(`Invalid camera preset: ${String(obj.preset)}`);
            }
            const instant = obj.instant !== false;
            camera.selectPreset(presetId, instant);
            broadcastState();
            const s = buildHudState();
            return asProjection({
              activeCamera: s.activeCamera,
              cameraPosition: [...s.cameraPosition],
              cameraTarget: [...s.cameraTarget],
            });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setCameraPose',
          title: 'Set arbitrary courtyard camera pose',
          description:
            'Snap camera directly to an exact world position, look target, and optional vertical FOV in degrees.',
          argsSchema: {
            type: 'object',
            properties: {
              position: { type: 'array', items: { type: 'number' } },
              target: { type: 'array', items: { type: 'number' } },
              fovDeg: { type: 'number' },
            },
            required: ['position', 'target'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const pos = obj.position;
            const tgt = obj.target;
            if (
              !Array.isArray(pos) ||
              pos.length !== 3 ||
              !pos.every((n) => typeof n === 'number' && Number.isFinite(n)) ||
              !Array.isArray(tgt) ||
              tgt.length !== 3 ||
              !tgt.every((n) => typeof n === 'number' && Number.isFinite(n))
            ) {
              throw new Error(
                'courtyard.setCameraPose requires finite 3-element position and target arrays',
              );
            }
            const fovDeg = typeof obj.fovDeg === 'number' ? obj.fovDeg : undefined;
            camera.setPose(
              [pos[0] as number, pos[1] as number, pos[2] as number],
              [tgt[0] as number, tgt[1] as number, tgt[2] as number],
              fovDeg,
            );
            broadcastState();
            const s = buildHudState();
            return asProjection({
              activeCamera: s.activeCamera,
              cameraPosition: [...s.cameraPosition],
              cameraTarget: [...s.cameraTarget],
            });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setFixturesVisible',
          title: 'Toggle light fixture shells',
          argsSchema: {
            type: 'object',
            properties: { visible: { type: 'boolean' } },
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            if (typeof obj.visible === 'boolean') fixtures.setVisible(obj.visible);
            else fixtures.toggleVisible();
            broadcastState();
            return asProjection({ fixturesVisible: fixtures.isVisible() });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setGyroPaused',
          title: 'Pause or resume gyro sculpture animation',
          argsSchema: {
            type: 'object',
            properties: { paused: { type: 'boolean' } },
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            if (typeof obj.paused === 'boolean') gyro.setPaused(obj.paused);
            else gyro.togglePaused();
            broadcastState();
            return asProjection({
              gyroPaused: gyro.isPaused(),
              gyroOuterDeg: gyro.getOuterAngleDeg(),
              gyroInnerDeg: gyro.getInnerAngleDeg(),
            });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setAtlasSettings',
          title: 'Configure Light Function Atlas settings',
          argsSchema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              format: { type: 'string', enum: ['rgba8unorm', 'r8unorm', 'rgba16float'] },
              debugPreview: { type: 'boolean' },
            },
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const format = obj.format === undefined ? undefined : parseAtlasFormat(obj.format);
            lf.setAtlasSettings({
              ...(typeof obj.enabled === 'boolean' ? { enabled: obj.enabled } : {}),
              ...(format === undefined ? {} : { format }),
              ...(typeof obj.debugPreview === 'boolean' ? { debugPreview: obj.debugPreview } : {}),
            });
            broadcastState();
            return asProjection(lf.getAtlasTelemetry());
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setRenderPath',
          title: 'Switch Deferred vs Forward render lane',
          argsSchema: {
            type: 'object',
            properties: { renderPath: { type: 'string', enum: ['deferred', 'forward'] } },
            required: ['renderPath'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const path = parseRenderPath(obj.renderPath);
            if (path === undefined) {
              throw new Error(`Invalid renderPath: ${String(obj.renderPath)}`);
            }
            lf.setRenderPath(path);
            broadcastState();
            return asProjection({ renderPath: lf.getRenderPath() });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setTimeSpeed',
          title: 'Set simulation time scale (0, 0.25, 1, 2)',
          argsSchema: {
            type: 'object',
            properties: { speed: { type: 'number', enum: [0, 0.25, 1, 2] } },
            required: ['speed'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const speed = parseTimeSpeed(obj.speed);
            if (speed === undefined) {
              throw new Error(`Invalid timeSpeed: ${String(obj.speed)}`);
            }
            lf.setTimeSpeed(speed);
            broadcastState();
            return asProjection({ timeSpeed: lf.getTimeSpeed() });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setFogEnabled',
          title: 'Toggle atmospheric night fog',
          argsSchema: {
            type: 'object',
            properties: { enabled: { type: 'boolean' } },
            required: ['enabled'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            if (typeof obj.enabled === 'boolean') lf.setFogEnabled(obj.enabled);
            broadcastState();
            return asProjection({ fogEnabled: lf.getFogEnabled() });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setHeroParams',
          title: 'Update hero Light Function parameters and stress test toggle',
          argsSchema: {
            type: 'object',
            properties: {
              logoUvMode: { type: 'string', enum: ['clamp', 'repeat'] },
              logoScale: { type: 'number' },
              logoRollDeg: { type: 'number' },
              rectConeAngleDeg: { type: 'number' },
              moonFadeDistance: { type: 'number' },
              moonDisabledBrightness: { type: 'number' },
              e7IesEnabled: { type: 'boolean' },
              e7CookieEnabled: { type: 'boolean' },
              e7LfEnabled: { type: 'boolean' },
              stressTestEnabled: { type: 'boolean' },
            },
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            lf.setHeroParams(parseHeroParams(obj));
            broadcastState();
            return asProjection({ hero: lf.getHeroParams(), atlas: lf.getAtlasTelemetry() });
          },
        });

        yield registrar.registerAction({
          id: 'courtyard.setLightGroup',
          title: 'Update per-texture Light Function & light parameters',
          argsSchema: {
            type: 'object',
            properties: {
              groupId: { type: 'string', enum: [...LIGHT_FUNCTION_GROUP_ORDER] },
              patch: { type: 'object' },
            },
            required: ['groupId', 'patch'],
          },
          run: (args): GameProjectionValue => {
            const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
            const groupId = parseLightGroupId(obj.groupId);
            if (groupId === undefined) {
              throw new Error(`Invalid light group: ${String(obj.groupId)}`);
            }
            if (!obj.patch || typeof obj.patch !== 'object') {
              throw new Error('courtyard.setLightGroup requires a patch object');
            }
            lf.setLightGroup(groupId, obj.patch as Record<string, unknown>);
            broadcastState();
            return asProjection({
              lights: lf.getLightsState(),
              atlas: lf.getAtlasTelemetry(),
            });
          },
        });
      }

      broadcastState();
    }, 'light-function-courtyard/engine');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.engine,
  name: 'Light Function Courtyard / Engine',
  build: () =>
    ok({
      [PLUGIN_KEYS.engineRoot]: {
        kind: 'plugin',
        module: { specifier: './engine.pack.ts', export: 'courtyardEngine' },
        config: {
          scene: { $asset: guidText(SCENE_REFS.courtyard) },
        },
      },
    }),
});
