import type { GameProjectionValue } from '@forgeax/engine/app';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY, InputFrameStartScan } from '@forgeax/engine/input';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import type { Renderer } from '@forgeax/engine/render';
import { PropagateTransforms } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';
import { guidText, PACKAGE_IDS, PLUGIN_KEYS, SCENE_REFS } from '../shared/asset-refs.ts';
import { createDemoController, preloadScenes } from './light-shaft-demo-controller.ts';
import { installTelemetry } from './light-shaft-telemetry.ts';
import {
  COMMAND_CHANNEL, STATE_CHANNEL, isPreset,
  type DemoBridge, type DemoCommand, type DemoStateSnapshot, type SceneId,
} from './protocol.ts';

const STATE_BROADCAST_INTERVAL_MS = 500;

export const lightShaftEngine: Plugin.Object<Record<SceneId, string>> = {
  name: 'light-shaft/engine',
  inject: ['world', 'assets', 'gameHost'],
  async apply(ctx, config) {
    const world = ctx.world, assets = ctx.assets, host = ctx.gameHost;
    if (!assets || !host) throw new Error('Light Shaft Showcase requires assets and GameHost');
    const renderer = () => (ctx.get('renderer', false) as Renderer | undefined) ?? host.renderer;
    const loading = new AbortController();
    ctx.effect(() => () => loading.abort(), 'light-shaft/load');
    const scenes = await preloadScenes(assets, config, loading.signal);
    if (loading.signal.aborted) return scenes.dispose();

    await ctx.effect(async function* () {
      yield scenes.dispose;
      host.setPointerLockAllowed?.(false);
      const demo = createDemoController(world, assets, scenes, renderer);
      yield demo.dispose;
      const win = typeof window === 'undefined' ? undefined : window;
      demo.start(new URLSearchParams(win?.location.search));
      const telemetry = installTelemetry(host, renderer, demo.isGpuTimingsActive);
      yield telemetry.dispose;

      let lastSync = -Infinity;
      const getState = (): DemoStateSnapshot => {
        const state = demo.snapshot();
        return structuredClone({ ...state, telemetry: telemetry.read(state.renderPath) });
      };
      const broadcast = () => {
        lastSync = performance.now();
        host.port?.postMessage({ channel: STATE_CHANNEL, state: getState() });
      };
      const send = (cmd: DemoCommand) => {
        const wasHudVisible = demo.snapshot().hudVisible;
        const wasTimingsActive = demo.isGpuTimingsActive();
        demo.dispatch(cmd);
        const nowHudVisible = demo.snapshot().hudVisible;
        const nowTimingsActive = demo.isGpuTimingsActive();
        // Slider edits can arrive on every frame. Keep the last completed
        // sample on the 500 ms cadence. Recompilation invalidates it, while
        // switching cached graphs keeps it until the next sample arrives.
        if (cmd.kind !== 'setParams' && cmd.kind !== 'requestState' && cmd.kind !== 'setHudVisible' &&
            cmd.kind !== 'setGpuPanelOpen' && cmd.kind !== 'stepBreathingPhase') {
          telemetry.invalidate();
        } else if (!wasTimingsActive && nowTimingsActive) {
          telemetry.resumeTimings();
        }
        // Skip full structuredClone broadcasts while HUD is hidden unless visibility was toggled or explicitly requested.
        if (nowHudVisible || wasHudVisible || cmd.kind === 'requestState') {
          broadcast();
        }
      };
      const onMessage = (event: MessageEvent) => {
        if (event.data?.channel === COMMAND_CHANNEL) send(event.data);
      };
      host.port?.addEventListener('message', onMessage);
      host.port?.start();
      yield () => host.port?.removeEventListener('message', onMessage);

      if (host.gameProjection) {
        yield host.gameProjection.registerRead({
          id: 'light-shaft.state',
          title: 'Light Shaft Showcase',
          description: 'Scene, camera, sun, scattering, exposure, profile and GPU pass timings.',
          read: (): GameProjectionValue => getState() as unknown as GameProjectionValue,
        });
      }
      const bridge: DemoBridge = {
        getState,
        setPreset: (id, instant = true) => send({ kind: 'setPreset', id, instant }),
        setScene: scene => send({ kind: 'setScene', scene }),
        setCamera: (position, target, fovDeg) => send({ kind: 'setCamera', position, target, fovDeg }),
        setCameraTaa: enabled => send({ kind: 'setCameraTaa', enabled }),
        setParams: patch => send({ kind: 'setParams', patch }),
        setSun: patch => send({ kind: 'setSun', patch }),
        setProfile: patch => send({ kind: 'setProfile', patch }),
        setRenderPath: path => send({ kind: 'setRenderPath', path }),
        setExposureMode: (mode, manualExposure) => send({ kind: 'setExposureMode', mode, manualExposure }),
        setConsumers: patch => send({ kind: 'setConsumers', patch }),
        setAbCompareHidden: hidden => send({ kind: 'setAbCompareHidden', hidden }),
        setBreathing: enabled => send({ kind: 'setBreathing', enabled }),
        setHudVisible: visible => send({ kind: 'setHudVisible', visible }),
        setGpuPanelOpen: open => send({ kind: 'setGpuPanelOpen', open }),
        stepBreathingPhase: phaseRad => send({ kind: 'stepBreathingPhase', phaseRad }),
      };
      if (win) {
        win.__lightShaftDemo = bridge;
        yield () => {
          if (win.__lightShaftDemo === bridge) delete win.__lightShaftDemo;
        };
      }

      let alive = true, heldSpace = false, eDuration = 0;
      const system = defineSystem({
        name: 'light-shaft-controls',
        after: [InputFrameStartScan],
        before: [PropagateTransforms],
        queries: [],
        fn() {
          const time = world.getResource(Time);
          const dt = Math.min(0.1, Math.max(0, time.unscaledDelta || time.delta));
          const { keyboard: keys, focusReset } = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
          const state = demo.snapshot();
          for (let id = 1; id <= 5; id++) {
            if (isPreset(id) && (keys.justPressedCode('Digit' + id) || keys.justPressedCode('Numpad' + id))) {
              // Scene swaps change archetypes. Run them outside the ECS update.
              const preset = id;
              queueMicrotask(() => { if (alive) bridge.setPreset(preset, false); });
              break;
            }
          }
          const space = !focusReset && keys.downCode('Space');
          if (space !== heldSpace) bridge.setAbCompareHidden(heldSpace = space);
          if (keys.justPressedCode('KeyH')) bridge.setHudVisible(!state.hudVisible);
          if (keys.justPressedCode('KeyB')) bridge.setBreathing(!state.breathingEnabled);
          if (keys.justPressedCode('KeyF')) bridge.setRenderPath(state.renderPath === 'forward' ? 'deferred' : 'forward');
          // A short E tap toggles exposure. Hold E to fly upward.
          if (focusReset) eDuration = 0;
          else if (keys.downCode('KeyE')) eDuration += dt;
          else {
            if ((eDuration > 0 || keys.justPressedCode('KeyE')) && eDuration < 0.18) {
              bridge.setExposureMode(state.exposureMode === 'auto' ? 'manual' : 'auto');
            }
            eDuration = 0;
          }
          demo.tick(dt, eDuration >= 0.18);
          if (demo.snapshot().hudVisible) {
            const now = performance.now();
            if (now - lastSync >= STATE_BROADCAST_INTERVAL_MS) {
              broadcast();
            }
          }
        },
      });
      world.addSystem(Update, system).unwrap();
      yield () => {
        alive = false;
        world.removeSystem(Update, system).unwrap();
      };
      broadcast();
    }, 'light-shaft/engine');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.engine,
  name: 'Light Shaft Showcase / Engine',
  build: () => ok({
    [PLUGIN_KEYS.engineRoot]: {
      kind: 'plugin',
      module: { specifier: './engine.pack.ts', export: 'lightShaftEngine' },
      config: {
        alpine: { $asset: guidText(SCENE_REFS.alpine) },
        atrium: { $asset: guidText(SCENE_REFS.atrium) },
      },
    },
  }),
});
