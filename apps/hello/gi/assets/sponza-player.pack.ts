import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/devkit/plugin-build';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  ANTIALIAS_TSR,
  Camera,
  type CameraExposure,
  DirectionalLight,
  DirectionalShadowFilterValue,
  DynamicResolution,
  perspective,
  resolveDiffuseGiTier,
  skyEnvironmentFromSun,
  TONEMAP_UE_FILMIC,
} from '@forgeax/engine/render';
import { Transform, worldDespawnScene } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';
import {
  cameraOnPath,
  cameraTransform,
  spawnCamera,
  spawnLight,
  spawnSponzaSky,
} from '../src/build-scene.ts';
import {
  diffuseGiFor,
  type GiCamera,
  SPONZA,
  tierSceneFor,
  type Vec3,
} from '../src/scenes.ts';

const packageId = definePackageId('019fb37a-b02b-7a12-8b74-3c439f3a1e70');

type SponzaGiMode = 'off' | 'irradiance-field' | 'screen-probe';

interface DynamicGiFieldInspection {
  readonly traversal?: string;
  readonly traversalFallback?: unknown;
  readonly acceleration?: unknown;
}

interface DynamicGiInspection {
  readonly gather?: string;
  readonly state?: string;
  readonly submittedFrames?: number;
  readonly field?: DynamicGiFieldInspection;
  readonly traversal?: string;
  readonly traversalFallback?: unknown;
  readonly acceleration?: unknown;
}

interface SponzaGiInfo {
  readonly gather: string;
  readonly state: string;
  readonly traversal: string;
  readonly fallback: unknown;
  readonly acceleration: unknown;
  readonly submittedFrames: number;
}

function readGiInfoFromInspection(raw: unknown): SponzaGiInfo {
  if (typeof raw !== 'object' || raw === null || !('gather' in raw)) {
    return {
      gather: 'off',
      state: 'off',
      traversal: 'off',
      fallback: undefined,
      acceleration: undefined,
      submittedFrames: 0,
    };
  }
  const gi = raw as DynamicGiInspection;
  const submittedFrames = typeof gi.submittedFrames === 'number' ? gi.submittedFrames : 0;
  const state = typeof gi.state === 'string' ? gi.state : 'off';
  if (gi.gather === 'screen-probe') {
    return {
      gather: gi.gather,
      state,
      traversal: gi.field?.traversal ?? 'preparing',
      fallback: gi.field?.traversalFallback,
      acceleration: gi.field?.acceleration,
      submittedFrames,
    };
  }
  if (gi.gather === 'irradiance-field') {
    return {
      gather: gi.gather,
      state,
      traversal: gi.traversal ?? 'preparing',
      fallback: gi.traversalFallback,
      acceleration: gi.acceleration,
      submittedFrames,
    };
  }
  return {
    gather: gi.gather ?? 'off',
    state,
    traversal: 'baked',
    fallback: undefined,
    acceleration: undefined,
    submittedFrames,
  };
}

interface RoamCamera {
  origin: [number, number, number];
  yaw: number;
  pitch: number;
  readonly up: Vec3;
  readonly verticalFov: number;
}

function createRoamCamera(pose: GiCamera): RoamCamera {
  const dx = pose.target[0] - pose.origin[0];
  const dy = pose.target[1] - pose.origin[1];
  const dz = pose.target[2] - pose.origin[2];
  return {
    origin: [pose.origin[0], pose.origin[1], pose.origin[2]],
    yaw: Math.atan2(dx, dz),
    pitch: Math.atan2(dy, Math.hypot(dx, dz)),
    up: pose.up,
    verticalFov: pose.verticalFov,
  };
}

function roamCameraPose(camera: RoamCamera): GiCamera {
  const horizontal = Math.cos(camera.pitch);
  const target: Vec3 = [
    camera.origin[0] + Math.sin(camera.yaw) * horizontal,
    camera.origin[1] + Math.sin(camera.pitch),
    camera.origin[2] + Math.cos(camera.yaw) * horizontal,
  ];
  return {
    origin: camera.origin,
    target,
    up: camera.up,
    verticalFov: camera.verticalFov,
  };
}

function exposureForControls(automatic: boolean, ev: number): CameraExposure {
  const compensationEv = Math.max(-8, Math.min(8, ev));
  if (!automatic) return { kind: 'manual', multiplier: 2 ** compensationEv };
  return {
    kind: 'auto',
    adaptation: 'ue-eye-adaptation',
    fallback: 1,
    compensationEv: 1 + compensationEv,
    rangeEv: [-20, 10],
    rates: [3, 1],
  };
}

export const sponzaBuild: Plugin = {
  name: 'sponza-player-build',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      desktop: {
        width: 1920,
        height: 1080,
        presentMode: 'auto-no-vsync',
      },
      configuration: {
        settings: {
          rendering: {
            renderPath: 'deferred',
            ibl: false,
            ambientOcclusion: { enabled: false },
            diffuseGi: diffuseGiFor('irradiance-field', SPONZA)!,
          },
        },
      },
    });
  },
};

export const sponzaPlayer: Plugin.Object<{ readonly scene: string }> = {
  name: 'sponza-player',
  inject: ['world', 'gameHost'],
  async apply(ctx, config) {
    const host = ctx.gameHost!;
    const renderer = host.renderer;
    const world = ctx.world;

    await ctx.effect(async function* () {
      const scene = (
        await host.assets.load(host.assets.parseGuid(config.scene), 'scene', { usage: 'render' })
      ).unwrap();
      yield () => {
        host.assets.release(scene).unwrap();
      };
      const root = host.assets.instantiate(scene, world).unwrap();
      yield () => {
        worldDespawnScene(world, root).unwrap();
      };
      const light = spawnLight(world, SPONZA.light);
      // Use crisp, texel-snapped 2048px 4-cascade CSM with smooth 4x4 tent PCF
      // by default (world-locked, zero screen-space dither noise); HWRT soft
      // shadows remain available via the G toggle.
      world
        .set(light, DirectionalLight, {
          mapSize: 2048,
          cascadeCount: 4,
          shadowDistance: 36,
          splitLambda: 0.75,
          shadowFilter: DirectionalShadowFilterValue.pcfSoft,
        })
        .unwrap();
      yield () => {
        world.despawn(light).unwrap();
      };
      const sky = spawnSponzaSky(world);
      yield () => {
        world.despawn(sky).unwrap();
      };

      const size = host.drawingBufferSize?.();
      const aspect = size && size.height > 0 ? size.width / size.height : 16 / 9;
      const camera = spawnCamera(world, SPONZA.camera, aspect, ANTIALIAS_TSR);
      yield () => {
        world.despawn(camera).unwrap();
      };
      // Keep native 1080p strictly at 100% TSR; only adapt down to 1080p internal
      // when the output exceeds 1080p (e.g. 4K borderless fullscreen).
      let drsEnabled = true;
      let lastDrsHeight = size?.height ?? 1080;
      const minScaleFor = (height: number) =>
        drsEnabled ? Math.min(1.0, Math.max(0.5, 1080 / Math.max(height, 1))) : 1.0;
      world
        .addComponent(camera, {
          component: DynamicResolution,
          data: { minScale: minScaleFor(lastDrsHeight), maxScale: 1.0, targetGpuMs: 14.5 },
        })
        .unwrap();
      const applyDrs = () => {
        const currentHeight = host.drawingBufferSize?.()?.height ?? lastDrsHeight;
        lastDrsHeight = currentHeight;
        world
          .set(camera, DynamicResolution, {
            minScale: minScaleFor(currentHeight),
            maxScale: 1.0,
            targetGpuMs: 14.5,
          })
          .unwrap();
      };

      let mode: SponzaGiMode = 'screen-probe';
      let hardwareRayTracing = true;
      let hwrtShadows = false;
      let reflections = true;
      let automaticExposure = true;
      let exposureEv = 0;
      let autoOrbit = false;
      let roam = createRoamCamera(SPONZA.camera);

      const applyExposure = () => {
        const currentSize = host.drawingBufferSize?.();
        const currentAspect =
          currentSize && currentSize.height > 0 ? currentSize.width / currentSize.height : aspect;
        const proj = perspective({
          fov: SPONZA.camera.verticalFov,
          aspect: currentAspect,
          exposure: exposureForControls(automaticExposure, exposureEv),
        });
        world
          .set(camera, Camera, {
            exposureMode: proj.exposureMode,
            exposure: proj.exposure,
            compensationEv: proj.compensationEv,
            rangeEv: proj.rangeEv,
            rates: proj.rates,
            tonemap: TONEMAP_UE_FILMIC,
            antialias: ANTIALIAS_TSR,
          })
          .unwrap();
      };
      applyExposure();

      const sponzaEnvironment = skyEnvironmentFromSun(
        SPONZA.light.direction,
        SPONZA.light.color,
        SPONZA.light.intensity,
      );
      const baseProfile = (() => {
        if (renderer === undefined) return undefined;
        const { diffuseGi: _gi, ...rest } = renderer.inspect().profile;
        return rest;
      })();

      const applyProfile = () => {
        if (renderer === undefined || baseProfile === undefined) return;
        if (mode === 'off') {
          renderer.setProfile(baseProfile);
          return;
        }
        const tier = mode === 'screen-probe' ? 'epic' : 'medium';
        const tierScene = {
          ...tierSceneFor(SPONZA),
          environment: sponzaEnvironment,
          ...(reflections ? { reflections: true } : {}),
        };
        const resolved = resolveDiffuseGiTier(
          tier,
          tierScene,
          renderer.inspect().capabilities,
        );
        if (!resolved.ok) return;
        const diffuseGi = resolved.value.profile.diffuseGi;
        const profile = { ...baseProfile, ...resolved.value.profile };
        if (diffuseGi === undefined || !('field' in diffuseGi)) {
          renderer.setProfile(profile);
          return;
        }
        renderer.setProfile({
          ...profile,
          diffuseGi: {
            ...diffuseGi,
            field: {
              ...diffuseGi.field,
              hardwareRayTracing,
              hardwareRayTracedShadows: hwrtShadows,
            },
          },
        });
      };
      applyProfile();

      const readGiInfo = () =>
        readGiInfoFromInspection(renderer?.inspect({ fields: ['diffuseGi'] }).diffuseGi);

      // Mount interactive HUD and control panel into the host-owned UI root.
      let syncUi = () => {};
      let observeHudFrame = (_nowMs: number) => {};
      let showHudToast = (_message: string, _durationMs?: number) => {};
      let lastHudStatus = '';
      let frameCounter = 0;
      const recentTrail: Array<{
        readonly frame: number;
        readonly dt: number;
        readonly origin: readonly [number, number, number];
        readonly yaw: number;
        readonly pitch: number;
        readonly keys: readonly string[];
      }> = [];
      let captureBusy = false;

      const triggerCaseCapture = (trigger: string) => {
        if (!host.caseCapture || captureBusy) return;
        captureBusy = true;
        const pose = roamCameraPose(roam);
        const gi = readGiInfo();
        const drs = renderer?.inspect({ fields: ['dynamicResolution'] }).dynamicResolution;
        const drsPct =
          drs?.extent?.scale !== undefined ? `${Math.round(drs.extent.scale * 100)}%` : '100%';
        const yawDeg = (roam.yaw * 180) / Math.PI;
        const pitchDeg = (roam.pitch * 180) / Math.PI;
        const [cx, cy, cz] = roam.origin;
        const dims = host.drawingBufferSize?.();
        const summaryLine = `ForgeaX Case | pos=(${cx.toFixed(2)}, ${cy.toFixed(2)}, ${cz.toFixed(2)}) yaw=${yawDeg.toFixed(1)}deg pitch=${pitchDeg.toFixed(1)}deg | GI=${mode}(${gi.traversal}) Shadows=${hwrtShadows ? 'hwrt' : 'csm'} TSR=${drsPct}`;
        const data: Record<string, unknown> = {
          trigger,
          frame: frameCounter,
          camera: {
            origin: [...roam.origin],
            target: [...pose.target],
            up: [...SPONZA.camera.up],
            verticalFov: SPONZA.camera.verticalFov,
            yawRadians: roam.yaw,
            pitchRadians: roam.pitch,
            yawDegrees: Number(yawDeg.toFixed(3)),
            pitchDegrees: Number(pitchDeg.toFixed(3)),
          },
          settings: {
            mode,
            hardwareRayTracing,
            hwrtShadows,
            reflections,
            drsEnabled,
            traversal: gi.traversal,
            fallback: gi.fallback,
            automaticExposure,
            exposureEv,
          },
          window: {
            width: dims?.width ?? 0,
            height: dims?.height ?? 0,
            fullscreen: host.fullscreen?.read() ?? false,
          },
          dynamicResolution: drs,
          hudStatus: lastHudStatus,
          recentTrail: recentTrail.slice(-90),
        };
        void host.caseCapture
          .capture({ summaryLine, data })
          .then((result) => {
            if (result.ok) {
              showHudToast(
                result.copiedToClipboard
                  ? `Saved ${result.caseId} · copied to clipboard`
                  : `Saved ${result.caseId}`,
                4500,
              );
            } else {
              showHudToast(`Capture failed: ${result.error ?? 'unknown error'}`, 4500);
            }
          })
          .catch((error: unknown) => {
            showHudToast(
              `Capture failed: ${error instanceof Error ? error.message : String(error)}`,
              4500,
            );
          })
          .finally(() => {
            captureBusy = false;
          });
      };

      const uiRoot = host.uiRoot;
      if (uiRoot !== undefined) {
        const doc = uiRoot.ownerDocument;
        const style = doc.createElement('style');
        style.textContent = `
#sponza-hud-panel{position:fixed;left:18px;top:18px;width:392px;padding:14px;background:rgba(18,32,51,0.92);border:1px solid #405674;border-radius:12px;color:#edf3ff;font-family:"Noto Sans SC Variable",system-ui,sans-serif;font-size:13px;z-index:1000;pointer-events:auto}
#sponza-hud-panel[data-collapsed="true"]{width:auto;padding:0;background:transparent;border:0;pointer-events:none}
#sponza-hud-panel[data-collapsed="true"] button{pointer-events:auto}
#sponza-hud-panel[data-collapsed="true"] h1,#sponza-hud-panel[data-collapsed="true"] #sponza-hud-body{display:none}
#sponza-hud-panel h1{font-size:17px;margin:0}
#sponza-hud-panel p{margin:6px 0;line-height:1.4;color:#bbcce2}
#sponza-hud-panel .hdr{display:flex;align-items:center;justify-content:space-between;gap:8px}
#sponza-hud-panel .row{display:flex;gap:6px;margin:6px 0;flex-wrap:wrap}
#sponza-hud-panel button{background:#24384f;color:#edf3ff;border:1px solid #57718f;border-radius:6px;padding:7px 10px;font-family:inherit;font-size:12px;cursor:pointer}
#sponza-hud-panel button[aria-pressed="true"]{background:#23665c;border-color:#85e0cb;color:#ffffff}
#sp-capture-quick{background:#1f4f47;border-color:#68cdb6;color:#ffffff}
#sponza-hud-toast{margin-top:8px;padding:5px 10px;border-radius:6px;background:rgba(20,56,48,0.92);border:1px solid #68cdb6;color:#e8fff9;font-size:12px;line-height:16px;pointer-events:none}
#sponza-hud-toast[data-hidden="true"]{display:none}
#sponza-hud-status{position:fixed;right:12px;bottom:10px;padding:4px 9px;border-radius:5px;background:rgba(10,16,26,0.62);color:#eef4ff;font-family:"Noto Sans SC Variable",system-ui,sans-serif;font-size:12px;line-height:16px;pointer-events:none;z-index:1000}
#sponza-hud-traversal{color:#9edbcf;font-size:12px}
#sponza-hud-pose{color:#d6e6ff;font-size:12px}
`;
        doc.head.appendChild(style);
        const container = doc.createElement('div');
        container.innerHTML = `
<div id="sponza-hud-panel" data-collapsed="true">
  <div class="hdr">
    <h1>Sponza · ForgeAX HWRT</h1>
    <div class="row" style="margin:0">
      <button id="sp-toggle-panel" type="button" aria-expanded="false">Show controls</button>
      ${host.fullscreen ? '<button id="sp-fullscreen-quick" type="button">Fullscreen (F11)</button>' : ''}
      ${host.caseCapture ? '<button id="sp-capture-quick" type="button">Capture (F9)</button>' : ''}
    </div>
  </div>
  <div id="sponza-hud-toast" data-hidden="true"></div>
  <div id="sponza-hud-body">
    <p>GI mode</p>
    <div class="row">
      <button id="sp-gi-off" type="button">1 · Off</button>
      <button id="sp-gi-field" type="button">2 · Irradiance Field</button>
      <button id="sp-gi-probe" type="button">3 · Screen Probe</button>
    </div>
    <div class="row">
      <button id="sp-hwrt" type="button">H · Hardware RT ON</button>
      <button id="sp-shadows" type="button">G · HWRT Shadows OFF (CSM)</button>
      <button id="sp-refl" type="button">L · Reflections ON</button>
      <button id="sp-drs" type="button">T · DRS Auto</button>
    </div>
    <p id="sponza-hud-traversal">Tracing: preparing…</p>
    <div class="row">
      <button id="sp-exp-auto" type="button">F · Auto EV</button>
      <button id="sp-exp-down" type="button">[ · EV −</button>
      <button id="sp-exp-up" type="button">] · EV +</button>
    </div>
    <div class="row">
      <button id="sp-reset" type="button">R · Reset</button>
      <button id="sp-orbit" type="button">C · Auto Orbit</button>
      ${host.fullscreen ? '<button id="sp-fullscreen" type="button">F11 · Fullscreen</button>' : ''}
      ${host.caseCapture ? '<button id="sp-capture-case" type="button">P / F9 · Capture case</button><button id="sp-open-cases" type="button">Open cases</button>' : ''}
    </div>
    <p id="sponza-hud-pose">Cam --</p>
    <p>WASD move · Q/E down/up · Shift faster · Hold RMB + drag or Arrows look · F9/P Capture · F11 Fullscreen</p>
  </div>
</div>
<div id="sponza-hud-status">ForgeAX HWRT · Preparing…</div>`;
        uiRoot.appendChild(container);
        yield () => {
          container.remove();
          style.remove();
        };

        const byId = (id: string) => doc.getElementById(id);
        const panel = byId('sponza-hud-panel');
        const togglePanel = byId('sp-toggle-panel');
        const toastEl = byId('sponza-hud-toast');
        const statusBar = byId('sponza-hud-status');
        const traversalEl = byId('sponza-hud-traversal');
        const poseEl = byId('sponza-hud-pose');
        let toastUntilMs = 0;

        showHudToast = (message: string, durationMs = 4500) => {
          if (!toastEl) return;
          toastEl.textContent = message;
          toastEl.setAttribute('data-hidden', 'false');
          toastUntilMs = performance.now() + durationMs;
        };

        const toggleFullscreen = () => {
          if (!host.fullscreen) return;
          host.fullscreen.set(!host.fullscreen.read());
          syncUi();
        };

        togglePanel?.addEventListener('click', () => {
          if (!panel || !togglePanel) return;
          const expanded = togglePanel.getAttribute('aria-expanded') !== 'true';
          panel.setAttribute('data-collapsed', String(!expanded));
          togglePanel.setAttribute('aria-expanded', String(expanded));
          togglePanel.textContent = expanded ? 'Hide controls' : 'Show controls';
        });
        byId('sp-fullscreen-quick')?.addEventListener('click', toggleFullscreen);
        byId('sp-fullscreen')?.addEventListener('click', toggleFullscreen);
        byId('sp-capture-quick')?.addEventListener('click', () => triggerCaseCapture('button'));
        byId('sp-capture-case')?.addEventListener('click', () => triggerCaseCapture('button'));
        byId('sp-open-cases')?.addEventListener('click', () => {
          void host.caseCapture?.openFolder();
        });
        byId('sp-gi-off')?.addEventListener('click', () => {
          mode = 'off';
          applyProfile();
          syncUi();
        });
        byId('sp-gi-field')?.addEventListener('click', () => {
          mode = 'irradiance-field';
          applyProfile();
          syncUi();
        });
        byId('sp-gi-probe')?.addEventListener('click', () => {
          mode = 'screen-probe';
          applyProfile();
          syncUi();
        });
        byId('sp-hwrt')?.addEventListener('click', () => {
          hardwareRayTracing = !hardwareRayTracing;
          applyProfile();
          syncUi();
        });
        byId('sp-shadows')?.addEventListener('click', () => {
          hwrtShadows = !hwrtShadows;
          applyProfile();
          syncUi();
        });
        byId('sp-refl')?.addEventListener('click', () => {
          reflections = !reflections;
          applyProfile();
          syncUi();
        });
        byId('sp-drs')?.addEventListener('click', () => {
          drsEnabled = !drsEnabled;
          applyDrs();
          syncUi();
        });
        byId('sp-exp-auto')?.addEventListener('click', () => {
          automaticExposure = !automaticExposure;
          applyExposure();
          syncUi();
        });
        byId('sp-exp-down')?.addEventListener('click', () => {
          exposureEv = Math.max(-8, exposureEv - 0.5);
          applyExposure();
          syncUi();
        });
        byId('sp-exp-up')?.addEventListener('click', () => {
          exposureEv = Math.min(8, exposureEv + 0.5);
          applyExposure();
          syncUi();
        });
        byId('sp-reset')?.addEventListener('click', () => {
          autoOrbit = false;
          roam = createRoamCamera(SPONZA.camera);
          world.set(camera, Transform, cameraTransform(roamCameraPose(roam))).unwrap();
          syncUi();
        });
        byId('sp-orbit')?.addEventListener('click', () => {
          autoOrbit = !autoOrbit;
          syncUi();
        });

        const setToggleButton = (id: string, pressed: boolean, label: string) => {
          const btn = byId(id);
          if (!btn) return;
          btn.setAttribute('aria-pressed', String(pressed));
          btn.textContent = label;
        };

        const formatTraversalLabel = (traversal: string) => {
          if (mode === 'off') return 'Tracing: GI off';
          const engineLabel =
            traversal === 'ray-query'
              ? 'Hardware Ray Query'
              : traversal === 'global-sdf'
                ? 'Software Global SDF'
                : traversal;
          const shadowLabel = hwrtShadows && traversal === 'ray-query' ? 'HWRT Soft' : 'CSM';
          return `Actual: ${engineLabel} · Shadows: ${shadowLabel}`;
        };

        let lastUiKey = '';
        syncUi = () => {
          const traversal = readGiInfo().traversal;
          const isFs = host.fullscreen?.read() ?? false;
          const key = `${mode}|${hardwareRayTracing}|${hwrtShadows}|${reflections}|${drsEnabled}|${automaticExposure}|${exposureEv.toFixed(1)}|${autoOrbit}|${isFs}|${traversal}`;
          if (key === lastUiKey) return;
          lastUiKey = key;
          byId('sp-gi-off')?.setAttribute('aria-pressed', String(mode === 'off'));
          byId('sp-gi-field')?.setAttribute('aria-pressed', String(mode === 'irradiance-field'));
          byId('sp-gi-probe')?.setAttribute('aria-pressed', String(mode === 'screen-probe'));
          setToggleButton('sp-hwrt', hardwareRayTracing, hardwareRayTracing ? 'H · Hardware RT ON' : 'H · Hardware RT OFF');
          setToggleButton('sp-shadows', hwrtShadows && hardwareRayTracing, hwrtShadows ? 'G · HWRT Shadows ON' : 'G · HWRT Shadows OFF (CSM)');
          setToggleButton('sp-refl', reflections, reflections ? 'L · Reflections ON' : 'L · Reflections OFF');
          setToggleButton('sp-drs', drsEnabled, drsEnabled ? 'T · DRS Auto' : 'T · TSR 100%');
          setToggleButton(
            'sp-exp-auto',
            automaticExposure,
            `F · ${automaticExposure ? 'Auto' : 'Manual'} (${exposureEv >= 0 ? '+' : ''}${exposureEv.toFixed(1)} EV)`,
          );
          byId('sp-orbit')?.setAttribute('aria-pressed', String(autoOrbit));
          setToggleButton('sp-fullscreen-quick', isFs, isFs ? 'Exit Fullscreen (F11)' : 'Fullscreen (F11)');
          setToggleButton('sp-fullscreen', isFs, isFs ? 'F11 · Windowed' : 'F11 · Fullscreen');
          if (traversalEl) traversalEl.textContent = formatTraversalLabel(traversal);
        };

        const formatHudResolution = (
          dims: { readonly width: number; readonly height: number } | undefined,
          extent:
            | {
                readonly scale?: number;
                readonly internalWidth: number;
                readonly internalHeight: number;
                readonly outputWidth: number;
                readonly outputHeight: number;
              }
            | undefined,
        ) => {
          if (extent !== undefined) {
            const pct = Math.round((extent.scale ?? 1) * 100);
            const scaled =
              extent.internalWidth !== extent.outputWidth ||
              extent.internalHeight !== extent.outputHeight;
            return scaled
              ? `${extent.internalWidth}×${extent.internalHeight}→${extent.outputWidth}×${extent.outputHeight} (TSR ${pct}%)`
              : `${extent.outputWidth}×${extent.outputHeight} (TSR ${pct}%)`;
          }
          return dims && dims.width > 0 ? `${dims.width}×${dims.height}` : '';
        };

        let fpsSince: number | undefined;
        let fpsPrev: number | undefined;
        let fpsCount = 0;
        let fpsMaxGap = 0;
        observeHudFrame = (nowMs: number) => {
          if (toastEl && toastUntilMs > 0 && nowMs >= toastUntilMs) {
            toastEl.setAttribute('data-hidden', 'true');
            toastUntilMs = 0;
          }
          if (fpsSince === undefined || fpsPrev === undefined) {
            fpsSince = nowMs;
            fpsPrev = nowMs;
            fpsCount = 0;
            fpsMaxGap = 0;
            return;
          }
          fpsCount += 1;
          fpsMaxGap = Math.max(fpsMaxGap, nowMs - fpsPrev);
          fpsPrev = nowMs;
          const elapsed = nowMs - fpsSince;
          if (elapsed < 1000) return;
          const fps = (fpsCount * 1000) / elapsed;
          const maxGap = Math.round(fpsMaxGap);
          const drs = renderer?.inspect({ fields: ['dynamicResolution'] })?.dynamicResolution;
          const traversal = readGiInfo().traversal;
          const dims = host.drawingBufferSize?.();
          if (dims && dims.height > 0 && dims.height !== lastDrsHeight) applyDrs();
          const resText = formatHudResolution(dims, drs?.extent);
          const modeLabel =
            traversal === 'ray-query'
              ? hwrtShadows
                ? 'HWRT + Shadows'
                : 'HWRT + CSM'
              : String(traversal);
          lastHudStatus = `ForgeAX Sponza · ${modeLabel} · ${fps.toFixed(1)} FPS (${maxGap} ms max gap)${resText ? ` · ${resText}` : ''} · F9 Capture · F11 Fullscreen`;
          if (statusBar) statusBar.textContent = lastHudStatus;
          if (poseEl) {
            const [x, y, z] = roam.origin;
            poseEl.textContent = `Cam (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}) · yaw ${((roam.yaw * 180) / Math.PI).toFixed(1)}° · pitch ${((roam.pitch * 180) / Math.PI).toFixed(1)}°`;
          }
          syncUi();
          fpsSince = nowMs;
          fpsCount = 0;
          fpsMaxGap = 0;
        };
        syncUi();
      }

      const handleModeHotkeys = (kb: { justPressedCode(code: string): boolean }) => {
        if (kb.justPressedCode('Digit1')) {
          mode = 'off';
          applyProfile();
          syncUi();
        } else if (kb.justPressedCode('Digit2')) {
          mode = 'irradiance-field';
          applyProfile();
          syncUi();
        } else if (kb.justPressedCode('Digit3')) {
          mode = 'screen-probe';
          applyProfile();
          syncUi();
        }
        if (kb.justPressedCode('KeyH')) {
          hardwareRayTracing = !hardwareRayTracing;
          applyProfile();
          syncUi();
        }
        if (kb.justPressedCode('KeyG')) {
          hwrtShadows = !hwrtShadows;
          applyProfile();
          syncUi();
        }
        if (kb.justPressedCode('KeyL')) {
          reflections = !reflections;
          applyProfile();
          syncUi();
        }
        if (kb.justPressedCode('KeyT')) {
          drsEnabled = !drsEnabled;
          applyDrs();
          syncUi();
        }
      };

      const handleCameraAndCaptureHotkeys = (kb: { justPressedCode(code: string): boolean }) => {
        if (kb.justPressedCode('KeyF')) {
          automaticExposure = !automaticExposure;
          applyExposure();
          syncUi();
        }
        if (kb.justPressedCode('BracketLeft')) {
          exposureEv = Math.max(-8, exposureEv - 0.5);
          applyExposure();
          syncUi();
        }
        if (kb.justPressedCode('BracketRight')) {
          exposureEv = Math.min(8, exposureEv + 0.5);
          applyExposure();
          syncUi();
        }
        if (kb.justPressedCode('KeyR')) {
          autoOrbit = false;
          roam = createRoamCamera(SPONZA.camera);
          world.set(camera, Transform, cameraTransform(roamCameraPose(roam))).unwrap();
          syncUi();
        }
        if (kb.justPressedCode('KeyC')) {
          autoOrbit = !autoOrbit;
          syncUi();
        }
        if (kb.justPressedCode('F9') || kb.justPressedCode('KeyP')) {
          triggerCaseCapture(kb.justPressedCode('F9') ? 'F9' : 'KeyP');
        }
      };

      const recordRoamTrail = (dt: number, kb: { downCode(code: string): boolean }) => {
        const activeKeys: string[] = [];
        for (const code of [
          'KeyW',
          'KeyA',
          'KeyS',
          'KeyD',
          'KeyQ',
          'KeyE',
          'ShiftLeft',
          'ArrowLeft',
          'ArrowRight',
          'ArrowUp',
          'ArrowDown',
        ]) {
          if (kb.downCode(code)) activeKeys.push(code);
        }
        recentTrail.push({
          frame: frameCounter,
          dt: Number(dt.toFixed(4)),
          origin: [
            Number(roam.origin[0].toFixed(3)),
            Number(roam.origin[1].toFixed(3)),
            Number(roam.origin[2].toFixed(3)),
          ],
          yaw: Number(roam.yaw.toFixed(4)),
          pitch: Number(roam.pitch.toFixed(4)),
          keys: activeKeys,
        });
        if (recentTrail.length > 90) recentTrail.shift();
      };

      const controlsSystem = defineSystem({
        name: 'sponza-player-controls',
        queries: [],
        fn: () => {
          const currentHeight = host.drawingBufferSize?.()?.height ?? 0;
          if (currentHeight > 0 && currentHeight !== lastDrsHeight) applyDrs();
          const time = world.getResource(Time);
          const dt = Math.min(Math.max(Number.isFinite(time.delta) ? time.delta : 0, 0), 0.05);
          const input = world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
            ? world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
            : undefined;

          if (input !== undefined) {
            const kb = input.keyboard;
            handleModeHotkeys(kb);
            handleCameraAndCaptureHotkeys(kb);

            frameCounter += 1;
            const forward = Number(kb.downCode('KeyW')) - Number(kb.downCode('KeyS'));
            const strafe = Number(kb.downCode('KeyD')) - Number(kb.downCode('KeyA'));
            const vertical = Number(kb.downCode('KeyE')) - Number(kb.downCode('KeyQ'));
            const yawArrow = Number(kb.downCode('ArrowLeft')) - Number(kb.downCode('ArrowRight'));
            const pitchArrow = Number(kb.downCode('ArrowUp')) - Number(kb.downCode('ArrowDown'));
            const rmb = input.mouse.button(2);
            const lookX = rmb ? input.mouse.movementDelta.x : 0;
            const lookY = rmb ? input.mouse.movementDelta.y : 0;
            const moved =
              (forward | strafe | vertical | yawArrow | pitchArrow) !== 0 ||
              lookX !== 0 ||
              lookY !== 0;

            if (moved) {
              autoOrbit = false;
              roam.yaw += yawArrow * 1.5 * dt - lookX * 0.003;
              roam.pitch = Math.max(-1.35, Math.min(1.35, roam.pitch + pitchArrow * 1.2 * dt - lookY * 0.003));
              const len = Math.hypot(forward, strafe, vertical);
              if (len > 0) {
                const fast = kb.downCode('ShiftLeft') || kb.downCode('ShiftRight');
                const speed = (fast ? 9 : 3) * dt;
                const f = forward / len;
                const s = strafe / len;
                const v = vertical / len;
                roam.origin[0] += (Math.sin(roam.yaw) * f - Math.cos(roam.yaw) * s) * speed;
                roam.origin[1] += v * speed;
                roam.origin[2] += (Math.cos(roam.yaw) * f + Math.sin(roam.yaw) * s) * speed;
              }
              world.set(camera, Transform, cameraTransform(roamCameraPose(roam))).unwrap();
              recordRoamTrail(dt, kb);
            }
          }

          if (autoOrbit) {
            const pose = cameraOnPath(
              SPONZA.camera,
              SPONZA.cameraAlt,
              (1 - Math.cos(time.elapsed * 0.25)) / 2,
            );
            world.set(camera, Transform, cameraTransform(pose)).unwrap();
          }
        },
      });
      world.addSystem(Update, controlsSystem).unwrap();
      yield () => {
        world.removeSystem(Update, controlsSystem).unwrap();
      };

      if (renderer === undefined) return;
      let observations = 0;
      let qualified = false;
      yield renderer.subscribe((event) => {
        if (event.kind !== 'frame-submitted') return;
        observeHudFrame(performance.now());
        if (qualified || ++observations % 30 !== 0) return;
        const gi = readGiInfo();
        if (
          gi.gather === 'off' ||
          gi.state !== 'ready' ||
          gi.submittedFrames < 60 ||
          gi.traversal === 'preparing'
        )
          return;
        qualified = true;
        console.info(
          '[forgeax.sponza.gi]',
          JSON.stringify({
            gather: gi.gather,
            traversal: gi.traversal,
            fallback: gi.fallback,
            acceleration: gi.acceleration,
            submittedFrames: gi.submittedFrames,
          }),
        );
      });
    }, 'sponza-player/scene');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId,
  build: () =>
    ok({
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './sponza-player.pack.ts', export: 'sponzaBuild' },
      },
      'plugin/sponza': {
        kind: 'plugin',
        module: { specifier: './sponza-player.pack.ts', export: 'sponzaPlayer' },
        config: { scene: { $asset: SPONZA.sceneGuid } },
      },
    }),
});
