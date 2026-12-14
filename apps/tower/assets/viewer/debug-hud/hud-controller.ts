import type { GameHost } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  type UiAsset,
  type UiInstance,
  mountUi,
  uiAssetContribution,
} from '@forgeax/engine/ui';
import { UI_GUIDS, guidText } from '../../shared/asset-refs.ts';
import {
  CAMERA_BY_ID,
  DEFAULT_CAMERA_ID,
  type ReferenceCameraId,
  parseViewerQuery,
} from '../../shared/cameras.ts';
import {
  DEFAULT_LOOKDEV_STATE,
  FLOOR_BALANCE_PRESETS,
  type FloorBalancePresetId,
  type LookdevTonemapMode,
  type SanctuaryLookdevPatch,
  type SanctuaryLookdevState,
  mergeLookdevState,
  parseLookdevJson,
  serializeLookdevJson,
} from '../../shared/lookdev-contract.ts';
import { ROSE_DEFAULT_SATURATION } from '../../shared/rose-window-pattern.ts';
import {
  SANCTUARY_VIEWER_COMMAND_CHANNEL,
  SANCTUARY_VIEWER_STATE_CHANNEL,
  type SanctuaryViewerCommand,
  type SanctuaryViewerSnapshot,
  type SanctuaryViewerStateMessage,
} from '../viewer.pack.ts';

const LOOKDEV_STORAGE_KEY = 'astral-clocktower-lookdev-v3';

export interface AstralClocktowerWindowBridge {
  readonly getState: () => SanctuaryViewerSnapshot;
  readonly setCamera: (view: ReferenceCameraId | number | string) => void;
  readonly setCameraPose: (
    pos: readonly [number, number, number],
    target: readonly [number, number, number],
    fovDeg?: number,
  ) => void;
  readonly resetCamera: () => void;
  readonly setHudVisible: (visible: boolean) => void;
  readonly toggleHud: () => void;
  readonly setLightFunctionEnabled: (enabled: boolean) => void;
  readonly setLightFunctionPip: (debugPreview: boolean) => void;
  readonly setLightFunctionSaturation: (saturation: number) => void;
  readonly setClockworkPlaying: (playing: boolean) => void;
  readonly toggleClockworkPlaying: () => void;
  readonly setClockworkSpeed: (speed: number) => void;
  readonly setClockworkTime: (timeSec: number, pause?: boolean) => void;
  readonly setWaterVisible: (visible: boolean) => void;
  readonly setPlanarReflection: (patch: {
    readonly enabled?: boolean;
    readonly distortion?: number;
  }) => void;
  readonly setFogEnabled: (enabled: boolean) => void;
  readonly setCutaway: (patch: {
    readonly hideRoof?: boolean;
    readonly hideEastUpper?: boolean;
  }) => void;
  readonly patchLookdev: (patch: SanctuaryLookdevPatch) => void;
  readonly applyFloorPreset: (preset: FloorBalancePresetId) => void;
  readonly resetLookdev: () => void;
  readonly exportLookdevJson: () => string;
  readonly applyQuery: (search: string) => void;
}

declare global {
  interface Window {
    __astralClocktower?: AstralClocktowerWindowBridge;
  }
}

function createInitialSnapshot(search: string): SanctuaryViewerSnapshot {
  const q = parseViewerQuery(search);
  const cam = CAMERA_BY_ID[q.view] ?? CAMERA_BY_ID[DEFAULT_CAMERA_ID];
  const initialLookdev = mergeLookdevState(DEFAULT_LOOKDEV_STATE, {
    lfSaturation: q.lfSat ?? ROSE_DEFAULT_SATURATION,
    waterVisible: q.water,
    planarEnabled: q.planar,
    fogEnabled: q.fog,
    godRaysVisible: q.fog,
  });
  return {
    viewId: cam.id,
    viewLabel: cam.label,
    cameraPos: [cam.pos[0], cam.pos[1], cam.pos[2]],
    cameraTarget: [cam.target[0], cam.target[1], cam.target[2]],
    fovDeg: cam.fovDeg,
    hudVisible: q.hud,
    clockwork: {
      playing: q.clock === 'play',
      speed: 1,
      timeSec: q.clockTime ?? 0,
      cyclePhase: 0,
      hourAngleRad: 0,
      minuteAngleRad: 0,
      innerRingAngleRad: 0,
      gearAnglesRad: [0, 0, 0, 0],
      resolvedEntities: 0,
    },
    lightFunction: {
      enabled: q.lf,
      debugPreview: q.lfPip,
      saturation: q.lfSat ?? ROSE_DEFAULT_SATURATION,
      atlasFormat: 'rgba8unorm',
      activeLights: 0,
      uniqueSlots: 0,
      deduplicatedCount: 0,
    },
    water: {
      visible: q.water,
      planarEnabled: q.planar,
      planarDistortion: initialLookdev.planarDistortion,
    },
    atmosphere: {
      fogEnabled: q.fog,
      godRaysVisible: q.fog,
    },
    cutaway: {
      hideRoof: q.cutawayRoof ?? cam.cutaway.hideRoof,
      hideEastUpper: q.cutawayEastUpper ?? cam.cutaway.hideEastUpper,
    },
    lookdev: initialLookdev,
  };
}

function setPressed(el: Element | null, active: boolean): void {
  if (el) el.setAttribute('aria-pressed', active ? 'true' : 'false');
}

function setText(el: Element | null, value: string): void {
  if (el) el.textContent = value;
}

function formatAtlasLabel(lf: SanctuaryViewerSnapshot['lightFunction']): string {
  const fmt =
    lf.atlasFormat === 'rgba16float'
      ? 'HDR16F'
      : lf.atlasFormat === 'r8unorm'
        ? 'R8'
        : 'RGBA8';
  return `${fmt} · ${lf.activeLights}L→${lf.uniqueSlots}S`;
}

function formatLookdevNumber(key: string, value: number): string {
  if (key === 'roseSpotIntensity' || key === 'eastLancetIntensity' || key === 'temperature') {
    return String(Math.round(value));
  }
  if (key === 'fogDensity' || key === 'grainIntensity') {
    return value.toFixed(3);
  }
  if (
    key === 'roseSpotOuterConeDeg' ||
    key === 'vaultBounceIntensity' ||
    key === 'clockworkFillIntensity' ||
    key === 'dofFocusDistance' ||
    key === 'dofFStop'
  ) {
    return value.toFixed(1);
  }
  return value.toFixed(2);
}

const VIEW_LABEL_ZH: Readonly<Record<ReferenceCameraId, string>> = Object.freeze({
  master: '01 主全景视角',
  overhead: '02 俯视布局',
  player: '03 玩家视角',
  cutaway: '04 剖面视图',
  'glass-closeup': '05 圆盘特写',
  'rgb-projection': '06 彩光投影',
  'clockwork-shadow': '07 齿轮投影',
  'water-reflection': '08 水洼反射',
});

function formatTonemapBadge(mode: LookdevTonemapMode): string {
  if (mode === 'agx') return 'AgX';
  if (mode === 'ue-filmic') return 'UE电影';
  if (mode === 'neutral') return '中性';
  return 'ACES';
}

function formatFloorPresetBadge(preset: SanctuaryLookdevState['floorPreset']): string {
  if (preset === 'dry-illumination') return '纯干石照射';
  if (preset === 'mixed-puddles') return '干湿混合';
  if (preset === 'wet-mirror') return '大面积积水';
  return '自定义';
}

function readStoredSlots(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(LOOKDEV_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, string> | null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredSlot(slot: 'A' | 'B', jsonText: string): boolean {
  try {
    const slots = readStoredSlots();
    slots[slot] = jsonText;
    globalThis.localStorage?.setItem(LOOKDEV_STORAGE_KEY, JSON.stringify(slots));
    return true;
  } catch {
    return false;
  }
}

/**
 * Mounts the collapsible dark-gothic Lookdev Inspector HUD (`UI_GUIDS.debugHud`) into `host.uiRoot`,
 * bridges commands & live state over `host.presentationPort ?? host.port`, forwards URL
 * query parameters to the Engine realm (Worker-safe), and registers `window.__astralClocktower`.
 */
export function createSanctuaryDebugHud(asset: UiAsset, host: GameHost): UiInstance {
  if (!host.uiRoot) {
    throw new Error('Astral Clocktower debug HUD requires GameHost.uiRoot in frontend realm');
  }

  const port = host.presentationPort ?? host.port;
  const pageSearch =
    typeof globalThis.location?.search === 'string' ? globalThis.location.search : '';
  let state: SanctuaryViewerSnapshot = createInitialSnapshot(pageSearch);
  let toastText = '就绪 · 拖动滑块实时生效';

  const sendCommand = (cmd: SanctuaryViewerCommand): void => {
    port?.postMessage(cmd);
  };

  let render: () => void = () => {};

  const setToast = (msg: string): void => {
    toastText = msg;
    render();
  };

  const getLookdev = (): SanctuaryLookdevState => state.lookdev ?? DEFAULT_LOOKDEV_STATE;

  const applyLocalPatch = (patch: SanctuaryLookdevPatch): void => {
    const nextLookdev = mergeLookdevState(getLookdev(), patch);
    state = {
      ...state,
      lookdev: nextLookdev,
      water: {
        visible: nextLookdev.waterVisible,
        planarEnabled: nextLookdev.planarEnabled,
        planarDistortion: nextLookdev.planarDistortion,
      },
      atmosphere: {
        fogEnabled: nextLookdev.fogEnabled,
        godRaysVisible: nextLookdev.godRaysVisible,
      },
      lightFunction: {
        ...state.lightFunction,
        saturation: nextLookdev.lfSaturation,
      },
    };
    render();
    sendCommand({
      channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
      kind: 'patch-lookdev',
      patch,
    });
  };

  const applyLocalFloorPreset = (preset: FloorBalancePresetId): void => {
    const spec = FLOOR_BALANCE_PRESETS[preset];
    if (!spec) return;
    const nextLookdev = mergeLookdevState(getLookdev(), spec.patch);
    state = {
      ...state,
      lookdev: nextLookdev,
      water: {
        visible: nextLookdev.waterVisible,
        planarEnabled: nextLookdev.planarEnabled,
        planarDistortion: nextLookdev.planarDistortion,
      },
    };
    toastText = `地面预设：${formatFloorPresetBadge(preset)}`;
    render();
    sendCommand({
      channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
      kind: 'apply-floor-preset',
      preset,
    });
  };

  const applyViewerAction = (action: string): boolean => {
    switch (action) {
      case 'open-hud':
        state = { ...state, hudVisible: true };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-hud-visible',
          visible: true,
        });
        return true;
      case 'close-hud':
        state = { ...state, hudVisible: false };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-hud-visible',
          visible: false,
        });
        return true;
      case 'reset-camera':
        sendCommand({ channel: SANCTUARY_VIEWER_COMMAND_CHANNEL, kind: 'reset-camera' });
        return true;
      case 'toggle-lf-enabled':
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-lf-enabled',
          enabled: !state.lightFunction.enabled,
        });
        return true;
      case 'toggle-lf-pip':
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-lf-pip',
          debugPreview: !state.lightFunction.debugPreview,
        });
        return true;
      case 'toggle-clock-play':
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'toggle-clock-playing',
        });
        return true;
      case 'toggle-water-visible':
        applyLocalPatch({ waterVisible: !getLookdev().waterVisible });
        return true;
      case 'toggle-planar-enabled':
        applyLocalPatch({ planarEnabled: !getLookdev().planarEnabled });
        return true;
      case 'toggle-fog-enabled':
        applyLocalPatch({ fogEnabled: !getLookdev().fogEnabled });
        return true;
      case 'toggle-cutaway-roof':
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-cutaway',
          hideRoof: !state.cutaway.hideRoof,
        });
        return true;
      case 'toggle-cutaway-east':
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-cutaway',
          hideEastUpper: !state.cutaway.hideEastUpper,
        });
        return true;
    }
    return false;
  };

  const applyLookdevPresetAction = (action: string): void => {
    switch (action) {
      case 'save-slot-a':
        setToast(
          writeStoredSlot('A', serializeLookdevJson(getLookdev()))
            ? '已保存当前参数到槽位 A'
            : '槽位 A 保存失败（浏览器限制）',
        );
        break;
      case 'save-slot-b':
        setToast(
          writeStoredSlot('B', serializeLookdevJson(getLookdev()))
            ? '已保存当前参数到槽位 B'
            : '槽位 B 保存失败（浏览器限制）',
        );
        break;
      case 'load-slot-a': {
        const raw = readStoredSlots().A;
        const patch = raw ? parseLookdevJson(raw) : undefined;
        if (patch) {
          toastText = '已读取槽位 A 参数';
          applyLocalPatch(patch);
        } else {
          setToast('槽位 A 暂无存档');
        }
        break;
      }
      case 'load-slot-b': {
        const raw = readStoredSlots().B;
        const patch = raw ? parseLookdevJson(raw) : undefined;
        if (patch) {
          toastText = '已读取槽位 B 参数';
          applyLocalPatch(patch);
        } else {
          setToast('槽位 B 暂无存档');
        }
        break;
      }
      case 'copy-lookdev-json': {
        const json = serializeLookdevJson(getLookdev());
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard
            .writeText(json)
            .then(() => setToast('已复制参数 JSON 到剪贴板'))
            .catch(() => setToast('剪贴板受限，可调用 __astralClocktower.exportLookdevJson()'));
        } else {
          setToast('可调用 __astralClocktower.exportLookdevJson() 导出');
        }
        break;
      }
      case 'reset-lookdev':
        state = {
          ...state,
          lookdev: DEFAULT_LOOKDEV_STATE,
          water: {
            visible: DEFAULT_LOOKDEV_STATE.waterVisible,
            planarEnabled: DEFAULT_LOOKDEV_STATE.planarEnabled,
            planarDistortion: DEFAULT_LOOKDEV_STATE.planarDistortion,
          },
          atmosphere: {
            fogEnabled: DEFAULT_LOOKDEV_STATE.fogEnabled,
            godRaysVisible: DEFAULT_LOOKDEV_STATE.godRaysVisible,
          },
        };
        toastText = '已重置全部渲染与后处理参数';
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'reset-lookdev',
        });
        break;
    }
  };

  const mounted = mountUi(asset, {
    root: host.uiRoot,
    layer: 50,
    onAction: (action) => {
      if (!applyViewerAction(action)) applyLookdevPresetAction(action);
    },
  });
  if (!mounted.ok) throw mounted.error;
  const ui = mounted.value;
  const shadow = ui.host.shadowRoot;

  const installShadowHud = (shadow: ShadowRoot): void => {
    const openPill = shadow.querySelector<HTMLButtonElement>('[data-ui-part="btn-open-hud"]');
    const drawer = shadow.querySelector<HTMLElement>('[data-ui-part="hud-drawer"]');
    const activeViewEl = shadow.querySelector('[data-ui-slot="active-view"]');
    const coordsEl = shadow.querySelector('[data-ui-slot="camera-coords"]');
    const atlasEl = shadow.querySelector('[data-ui-slot="atlas-telemetry"]');
    const lfSatReadout = shadow.querySelector('[data-ui-slot="lf-sat-readout"]');
    const lfEnabledBtn = shadow.querySelector('[data-ui-part="toggle-lf-enabled"]');
    const lfEnabledPill = shadow.querySelector('[data-ui-slot="lf-enabled-pill"]');
    const lfPipBtn = shadow.querySelector('[data-ui-part="toggle-lf-pip"]');
    const lfPipPill = shadow.querySelector('[data-ui-slot="lf-pip-pill"]');
    const clockTimeReadout = shadow.querySelector('[data-ui-slot="clock-time-readout"]');
    const clockPlayBtn = shadow.querySelector('[data-ui-part="toggle-clock-play"]');
    const clockPlayPill = shadow.querySelector('[data-ui-slot="clock-play-pill"]');
    const waterBtn = shadow.querySelector('[data-ui-part="toggle-water-visible"]');
    const waterPill = shadow.querySelector('[data-ui-slot="water-pill"]');
    const planarBtn = shadow.querySelector('[data-ui-part="toggle-planar-enabled"]');
    const planarPill = shadow.querySelector('[data-ui-slot="planar-pill"]');
    const fogBtn = shadow.querySelector('[data-ui-part="toggle-fog-enabled"]');
    const fogPill = shadow.querySelector('[data-ui-slot="fog-pill"]');
    const roofBtn = shadow.querySelector('[data-ui-part="toggle-cutaway-roof"]');
    const roofPill = shadow.querySelector('[data-ui-slot="cutaway-roof-pill"]');
    const eastBtn = shadow.querySelector('[data-ui-part="toggle-cutaway-east"]');
    const eastPill = shadow.querySelector('[data-ui-slot="cutaway-east-pill"]');
    const floorPresetBadge = shadow.querySelector('[data-ui-slot="floor-preset-badge"]');
    const tonemapBadge = shadow.querySelector('[data-ui-slot="tonemap-badge"]');
    const toastEl = shadow.querySelector('[data-ui-slot="lookdev-toast"]');

    const camButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-cam]'));
    const satButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-sat]'));
    const speedButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-speed]'));
    const timeButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-time]'));
    const floorPresetButtons = Array.from(
      shadow.querySelectorAll<HTMLButtonElement>('button[data-floor-preset]'),
    );
    const tonemapButtons = Array.from(
      shadow.querySelectorAll<HTMLButtonElement>('button[data-tonemap]'),
    );
    const accHeaders = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-acc]'));
    const lookdevSliders = Array.from(
      shadow.querySelectorAll<HTMLInputElement>('input[data-lookdev]'),
    );
    const lookdevVals = new Map<string, Element>();
    for (const el of shadow.querySelectorAll('[data-lookdev-val]')) {
      const key = el.getAttribute('data-lookdev-val');
      if (key) lookdevVals.set(key, el);
    }
    const lookdevToggles = Array.from(
      shadow.querySelectorAll<HTMLButtonElement>('button[data-lookdev-toggle]'),
    );
    const lookdevPills = new Map<string, Element>();
    for (const el of shadow.querySelectorAll('[data-lookdev-pill]')) {
      const key = el.getAttribute('data-lookdev-pill');
      if (key) lookdevPills.set(key, el);
    }

    for (const head of accHeaders) {
      head.addEventListener(
        'click',
        () => {
          const id = head.dataset.acc;
          if (!id) return;
          const body = shadow.querySelector<HTMLElement>(`[data-acc-body="${id}"]`);
          const expanded = head.getAttribute('aria-expanded') === 'true';
          const nextExpanded = !expanded;
          head.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
          if (body) {
            if (nextExpanded) body.removeAttribute('hidden');
            else body.setAttribute('hidden', '');
          }
        },
        { signal: ui.signal },
      );
    }

    for (const btn of camButtons) {
      btn.addEventListener(
        'click',
        () => {
          const camId = btn.dataset.cam;
          if (!camId) return;
          sendCommand({
            channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
            kind: 'set-camera',
            view: camId,
          });
        },
        { signal: ui.signal },
      );
    }

    for (const btn of satButtons) {
      btn.addEventListener(
        'click',
        () => {
          const sat = Number(btn.dataset.sat);
          if (!Number.isFinite(sat)) return;
          applyLocalPatch({ lfSaturation: sat });
        },
        { signal: ui.signal },
      );
    }

    for (const btn of speedButtons) {
      btn.addEventListener(
        'click',
        () => {
          const speed = Number(btn.dataset.speed);
          if (!Number.isFinite(speed)) return;
          sendCommand({
            channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
            kind: 'set-clock-speed',
            speed,
          });
        },
        { signal: ui.signal },
      );
    }

    for (const btn of timeButtons) {
      btn.addEventListener(
        'click',
        () => {
          const timeSec = Number(btn.dataset.time);
          if (!Number.isFinite(timeSec)) return;
          sendCommand({
            channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
            kind: 'set-clock-time',
            timeSec,
            pause: true,
          });
        },
        { signal: ui.signal },
      );
    }

    for (const btn of floorPresetButtons) {
      btn.addEventListener(
        'click',
        () => {
          const preset = btn.dataset.floorPreset as FloorBalancePresetId | undefined;
          if (!preset) return;
          const spec = FLOOR_BALANCE_PRESETS[preset];
          if (!spec) return;
          // Patch only numeric material/water weights (avoid adding/removing PlanarReflection
          // mid-frame so switching presets stays zero-stutter at 60 FPS).
          applyLocalPatch({
            floorRoughness: spec.patch.floorRoughness,
            puddleCoverage: spec.patch.puddleCoverage,
            puddleEdgeWidth: spec.patch.puddleEdgeWidth,
            waterReflectionBoost: spec.patch.waterReflectionBoost,
          });
        },
        { signal: ui.signal },
      );
    }

    for (const btn of tonemapButtons) {
      btn.addEventListener(
        'click',
        () => {
          const mode = btn.dataset.tonemap as LookdevTonemapMode | undefined;
          if (!mode) return;
          applyLocalPatch({ tonemap: mode });
        },
        { signal: ui.signal },
      );
    }

    for (const slider of lookdevSliders) {
      slider.addEventListener(
        'input',
        () => {
          const key = slider.dataset.lookdev as keyof SanctuaryLookdevState | undefined;
          const value = Number(slider.value);
          if (!key || !Number.isFinite(value)) return;
          applyLocalPatch({ [key]: value } as SanctuaryLookdevPatch);
        },
        { signal: ui.signal },
      );
    }

    for (const btn of lookdevToggles) {
      btn.addEventListener(
        'click',
        () => {
          const key = btn.dataset.lookdevToggle as keyof SanctuaryLookdevState | undefined;
          if (!key) return;
          const current = Boolean(getLookdev()[key]);
          applyLocalPatch({ [key]: !current } as SanctuaryLookdevPatch);
        },
        { signal: ui.signal },
      );
    }

    const renderViewerReadouts = (ld: SanctuaryLookdevState): void => {
      if (openPill) {
        if (state.hudVisible) openPill.setAttribute('hidden', '');
        else openPill.removeAttribute('hidden');
      }

      if (drawer) {
        if (state.hudVisible) {
          drawer.removeAttribute('hidden');
          drawer.removeAttribute('inert');
          drawer.setAttribute('aria-hidden', 'false');
        } else {
          drawer.setAttribute('hidden', '');
          drawer.setAttribute('inert', '');
          drawer.setAttribute('aria-hidden', 'true');
        }
      }

      setText(activeViewEl, VIEW_LABEL_ZH[state.viewId] ?? state.viewLabel);
      setText(
        coordsEl,
        `${state.cameraPos[0].toFixed(1)}, ${state.cameraPos[1].toFixed(1)}, ${state.cameraPos[2].toFixed(1)}`,
      );
      setText(atlasEl, formatAtlasLabel(state.lightFunction));

      for (const btn of camButtons) {
        setPressed(btn, btn.dataset.cam === state.viewId);
      }

      setPressed(lfEnabledBtn, state.lightFunction.enabled);
      setText(lfEnabledPill, state.lightFunction.enabled ? '开' : '关');
      setPressed(lfPipBtn, state.lightFunction.debugPreview);
      setText(lfPipPill, state.lightFunction.debugPreview ? '开' : '关');
      setText(lfSatReadout, `饱和 ${ld.lfSaturation.toFixed(2)}`);
      for (const btn of satButtons) {
        const target = Number(btn.dataset.sat);
        setPressed(btn, Math.abs(target - ld.lfSaturation) < 0.015);
      }

      setPressed(clockPlayBtn, state.clockwork.playing);
      setText(clockPlayPill, state.clockwork.playing ? '运转' : '暂停');
      setText(clockTimeReadout, `${state.clockwork.timeSec.toFixed(1)} 秒`);
      for (const btn of speedButtons) {
        const target = Number(btn.dataset.speed);
        setPressed(btn, Math.abs(target - state.clockwork.speed) < 0.01);
      }
      for (const btn of timeButtons) {
        const target = Number(btn.dataset.time);
        setPressed(
          btn,
          !state.clockwork.playing && Math.abs(target - state.clockwork.timeSec) < 0.05,
        );
      }
    };

    const renderLookdevPresets = (ld: SanctuaryLookdevState): void => {
      setPressed(waterBtn, ld.waterVisible);
      setText(waterPill, ld.waterVisible ? '开' : '关');
      setPressed(planarBtn, ld.planarEnabled);
      setText(planarPill, ld.planarEnabled ? '开' : '关');

      setPressed(fogBtn, ld.fogEnabled);
      setText(fogPill, ld.fogEnabled ? '开' : '关');
      setPressed(roofBtn, state.cutaway.hideRoof);
      setText(roofPill, state.cutaway.hideRoof ? '开' : '关');
      setPressed(eastBtn, state.cutaway.hideEastUpper);
      setText(eastPill, state.cutaway.hideEastUpper ? '开' : '关');

      setText(floorPresetBadge, formatFloorPresetBadge(ld.floorPreset));
      for (const btn of floorPresetButtons) {
        setPressed(btn, btn.dataset.floorPreset === ld.floorPreset);
      }

      setText(tonemapBadge, formatTonemapBadge(ld.tonemap));
      for (const btn of tonemapButtons) {
        setPressed(btn, btn.dataset.tonemap === ld.tonemap);
      }
    };

    const renderNumericControls = (ld: SanctuaryLookdevState): void => {
      for (const slider of lookdevSliders) {
        const key = slider.dataset.lookdev as keyof SanctuaryLookdevState | undefined;
        if (!key) continue;
        const val = ld[key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          const formatted = formatLookdevNumber(key, val);
          if (slider.value !== String(val)) {
            slider.value = String(val);
          }
          setText(lookdevVals.get(key) ?? null, formatted);
        }
        if (key === 'planarDistortion') slider.disabled = !ld.planarEnabled;
        else if (key === 'ssrMaxRoughness') slider.disabled = !ld.ssrEnabled;
        else if (key === 'bloomThreshold' || key === 'bloomIntensity' || key === 'bloomRadius') {
          slider.disabled = !ld.bloomEnabled;
        } else if (key === 'aoIntensity' || key === 'aoRadius') {
          slider.disabled = !ld.aoEnabled;
        } else if (key === 'dofFocusDistance' || key === 'dofFStop') {
          slider.disabled = !ld.dofEnabled;
        }
      }
    };

    render = () => {
      const ld = state.lookdev ?? DEFAULT_LOOKDEV_STATE;
      renderViewerReadouts(ld);
      renderLookdevPresets(ld);
      renderNumericControls(ld);

      for (const btn of lookdevToggles) {
        const key = btn.dataset.lookdevToggle as keyof SanctuaryLookdevState | undefined;
        if (!key) continue;
        const active = Boolean(ld[key]);
        setPressed(btn, active);
        setText(lookdevPills.get(key) ?? null, active ? '开' : '关');
      }

      setText(toastEl, toastText);
    };

    render();
  };

  if (shadow) installShadowHud(shadow);

  let queryForwarded = false;
  const forwardPageQueryOnce = (): void => {
    if (queryForwarded || pageSearch.length === 0) return;
    queryForwarded = true;
    sendCommand({
      channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
      kind: 'apply-query',
      search: pageSearch,
    });
  };

  if (port) {
    const onMessage = (event: MessageEvent): void => {
      const msg = event.data as Partial<SanctuaryViewerStateMessage> | null;
      if (
        msg &&
        msg.channel === SANCTUARY_VIEWER_STATE_CHANNEL &&
        msg.kind === 'snapshot' &&
        msg.state
      ) {
        state = msg.state;
        render();
        // Ensure Worker realm receives page query params even if frontend booted before engine.
        forwardPageQueryOnce();
      }
    };
    port.addEventListener('message', onMessage, { signal: ui.signal });
    port.start();
    if (pageSearch.length > 0) {
      sendCommand({
        channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
        kind: 'apply-query',
        search: pageSearch,
      });
    } else {
      sendCommand({
        channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
        kind: 'request-snapshot',
      });
    }
  }

  // Register deterministic `window.__astralClocktower` bridge for capture & playthrough scripts.
  if (typeof window !== 'undefined') {
    const bridge: AstralClocktowerWindowBridge = {
      getState: () => state,
      setCamera: (view) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-camera',
          view: String(view),
        }),
      setCameraPose: (pos, target, fovDeg) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-camera-pose',
          pos,
          target,
          fovDeg,
        }),
      resetCamera: () =>
        sendCommand({ channel: SANCTUARY_VIEWER_COMMAND_CHANNEL, kind: 'reset-camera' }),
      setHudVisible: (visible) => {
        state = { ...state, hudVisible: Boolean(visible) };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-hud-visible',
          visible: Boolean(visible),
        });
      },
      toggleHud: () => {
        const next = !state.hudVisible;
        state = { ...state, hudVisible: next };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-hud-visible',
          visible: next,
        });
      },
      setLightFunctionEnabled: (enabled) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-lf-enabled',
          enabled: Boolean(enabled),
        }),
      setLightFunctionPip: (debugPreview) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-lf-pip',
          debugPreview: Boolean(debugPreview),
        }),
      setLightFunctionSaturation: (saturation) => applyLocalPatch({ lfSaturation: saturation }),
      setClockworkPlaying: (playing) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-clock-playing',
          playing: Boolean(playing),
        }),
      toggleClockworkPlaying: () =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'toggle-clock-playing',
        }),
      setClockworkSpeed: (speed) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-clock-speed',
          speed,
        }),
      setClockworkTime: (timeSec, pause = true) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-clock-time',
          timeSec,
          pause,
        }),
      setWaterVisible: (visible) => applyLocalPatch({ waterVisible: Boolean(visible) }),
      setPlanarReflection: (patch) =>
        applyLocalPatch({
          ...(patch.enabled !== undefined ? { planarEnabled: Boolean(patch.enabled) } : {}),
          ...(patch.distortion !== undefined ? { planarDistortion: patch.distortion } : {}),
        }),
      setFogEnabled: (enabled) =>
        applyLocalPatch({ fogEnabled: Boolean(enabled), godRaysVisible: Boolean(enabled) }),
      setCutaway: (patch) =>
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'set-cutaway',
          hideRoof: patch.hideRoof,
          hideEastUpper: patch.hideEastUpper,
        }),
      patchLookdev: (patch) => applyLocalPatch(patch),
      applyFloorPreset: (preset) => applyLocalFloorPreset(preset),
      resetLookdev: () => {
        state = { ...state, lookdev: DEFAULT_LOOKDEV_STATE };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'reset-lookdev',
        });
      },
      exportLookdevJson: () => serializeLookdevJson(getLookdev()),
      applyQuery: (search) => {
        const parsed = parseViewerQuery(search);
        state = { ...state, hudVisible: parsed.hud };
        render();
        sendCommand({
          channel: SANCTUARY_VIEWER_COMMAND_CHANNEL,
          kind: 'apply-query',
          search,
        });
      },
    };
    window.__astralClocktower = bridge;
    ui.signal.addEventListener(
      'abort',
      () => {
        if (window.__astralClocktower === bridge) {
          delete window.__astralClocktower;
        }
      },
      { once: true },
    );
  }

  return ui;
}

/**
 * Ready-to-mount frontend plugin for `assets/game.pack.ts` (`PLUGIN_GUIDS.frontend`).
 * Installs the UI asset decoder lease, loads `UI_GUIDS.debugHud`, and mounts the HUD.
 */
export const sanctuaryDebugHudPlugin: Plugin.Object<{ readonly hud?: string }> = {
  name: 'astral-clocktower/debug-hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost;
    if (!host) {
      throw new Error('astral-clocktower/debug-hud requires GameHost');
    }
    const hudGuid = config.hud ?? guidText(UI_GUIDS.debugHud);

    await ctx.effect(async function* () {
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(hudGuid, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      yield () => assets.release(loaded.value).unwrap();

      const ui = createSanctuaryDebugHud(assets.read(loaded.value).unwrap(), host);
      yield () => ui.dispose();
    }, 'astral-clocktower/debug-hud');
  },
};
