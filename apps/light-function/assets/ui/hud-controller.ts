import {
  FORGEAX_FRAME_COMPLETED_EVENT,
  subscribeBrowserFrameSubmitted,
  type BrowserFrameCompleted,
  type GameHost,
} from '@forgeax/engine/app';
import type { Renderer } from '@forgeax/engine/render';
import type { LightFunctionAtlasFormat } from '@forgeax/engine/types';
import { mountUi, type UiAsset, type UiInstance } from '@forgeax/engine/ui';
import {
  DEFAULT_CAMERA_ID,
  getCameraPreset,
  type CameraPresetId,
} from '../shared/scene-layout.ts';
import {
  COURTYARD_COMMAND_CHANNEL,
  COURTYARD_STATE_CHANNEL,
  DEFAULT_COURTYARD_LIGHTS_STATE,
  LIGHT_FUNCTION_GROUP_ORDER,
  parseAtlasFormat,
  parseCameraPresetId,
  parseLightGroupId,
  parseRenderPath,
  parseTimeSpeed,
  type CourtyardCommand,
  type CourtyardHeroParamsState,
  type CourtyardHudState,
  type CourtyardLightsState,
  type CourtyardRenderPath,
  type CourtyardTimeSpeed,
  type LightFunctionGroupId,
} from '../systems/protocol.ts';
import {
  completedFrameStats,
  isLightFunctionConsumerPassName,
  isLightFunctionPassName,
  observeCourtyardGpuTiming,
  type CourtyardGpuTimingEvidence,
  type TimingSourceFrame,
} from './gpu-timing-observer.ts';

export interface CourtyardWindowBridge {
  readonly setCamera: (
    preset: CameraPresetId | number | string,
    options?: { readonly instant?: boolean },
  ) => void;
  readonly setCameraPose: (
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    fovDeg?: number,
  ) => void;
  readonly setFixturesVisible: (visible: boolean) => void;
  readonly toggleFixtures: () => void;
  readonly setGyroPaused: (paused: boolean) => void;
  readonly toggleGyroPaused: () => void;
  readonly setFogEnabled: (enabled: boolean) => void;
  readonly setTimeSpeed: (speed: CourtyardTimeSpeed) => void;
  readonly setRenderPath: (renderPath: CourtyardRenderPath) => void;
  readonly setAtlasSettings: (patch: {
    readonly enabled?: boolean;
    readonly format?: LightFunctionAtlasFormat;
    readonly slotResolution?: number;
    readonly supersample?: boolean;
    readonly deferredUsesAtlas?: boolean;
    readonly debugPreview?: boolean;
  }) => void;
  readonly setHeroParams: (patch: Partial<CourtyardHeroParamsState>) => void;
  readonly setLightGroup: (
    groupId: LightFunctionGroupId,
    patch: Readonly<Record<string, unknown>>,
  ) => void;
  readonly getState: () => CourtyardHudState;
}

declare global {
  interface Window {
    __lightFunctionDemo?: CourtyardWindowBridge;
  }
}

const GROUP_CAMERA_FOCUS: Readonly<Record<LightFunctionGroupId, CameraPresetId>> = Object.freeze({
  D1: 'cam6',
  A1: 'cam2',
  A2: 'cam2',
  A3: 'cam1',
  B1: 'cam3',
  C1: 'cam4',
  C2: 'cam4',
  C3: 'cam4',
  E1_6: 'cam5',
  E7: 'cam5',
});

const TIMING_STATUS_ZH: ReadonlyMap<string, string> = new Map([
  ['warming-up', '预热中'],
  ['no-data', '无数据'],
  ['unavailable', '未启用'],
  ['failed', '查询失败'],
]);

function formatTimingStatus(status: string): string {
  return TIMING_STATUS_ZH.get(status) ?? '无数据';
}

const GROUP_CAMERA_FOCUS_MAP: ReadonlyMap<LightFunctionGroupId, CameraPresetId> = new Map(
  Object.entries(GROUP_CAMERA_FOCUS) as [LightFunctionGroupId, CameraPresetId][],
);

const DEFAULT_LIGHT_GROUP_MAP: ReadonlyMap<
  LightFunctionGroupId,
  Readonly<Record<string, unknown>>
> = new Map(
  Object.entries(DEFAULT_COURTYARD_LIGHTS_STATE) as [
    LightFunctionGroupId,
    Readonly<Record<string, unknown>>,
  ][],
);

function getLightGroupState(
  lights: CourtyardLightsState,
  groupId: LightFunctionGroupId,
): CourtyardLightsState[LightFunctionGroupId] {
  switch (groupId) {
    case 'D1':
      return lights.D1;
    case 'A1':
      return lights.A1;
    case 'A2':
      return lights.A2;
    case 'A3':
      return lights.A3;
    case 'B1':
      return lights.B1;
    case 'C1':
      return lights.C1;
    case 'C2':
      return lights.C2;
    case 'C3':
      return lights.C3;
    case 'E1_6':
      return lights.E1_6;
    case 'E7':
      return lights.E7;
  }
}

function withLightGroupState(
  lights: CourtyardLightsState,
  groupId: LightFunctionGroupId,
  nextGroup: Record<string, unknown>,
): CourtyardLightsState {
  const entries = new Map<string, unknown>(Object.entries(lights));
  entries.set(groupId, nextGroup);
  return Object.fromEntries(entries) as unknown as CourtyardLightsState;
}

function formatShortFormat(format: LightFunctionAtlasFormat): string {
  if (format === 'rgba16float') return 'HDR16F';
  if (format === 'r8unorm') return 'R8';
  return 'RGBA8';
}

function formatMemoryShort(bytes: number): string {
  if (bytes <= 0) return '0.0M';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(bytes < 512 * 1024 ? 2 : 1)}M`;
}

function formatSliderValue(groupId: LightFunctionGroupId, field: string, value: number): string {
  switch (field) {
    case 'fadeDistance':
    case 'scale':
      if (groupId === 'D1') return `${Math.round(value)}m`;
      return `${value.toFixed(2)}×`;
    case 'rollDeg':
    case 'rectConeAngleDeg':
      return `${Math.round(value)}°`;
    case 'driftSpeed':
      return `${value.toFixed(1)}×`;
    case 'hdrBoost':
    case 'gain':
      return `${value.toFixed(2)}×`;
    case 'intensity':
      if (groupId === 'D1') return value.toFixed(2);
      if (groupId === 'C1' || groupId === 'C3') return value.toFixed(1);
      return `${Math.round(value)}`;
    case 'disabledBrightness':
    case 'minBrightness':
    case 'spinSpeed':
    case 'flowSpeed':
    case 'curveSpeed':
      return value.toFixed(2);
    case 'scanSpeed':
      return value.toFixed(1);
    default:
      return String(value);
  }
}

function renderToggle(
  button: HTMLButtonElement | null,
  pill: HTMLElement | null,
  active: boolean,
  activeLabel: string,
  inactiveLabel: string,
): void {
  if (!button || !pill) return;
  button.classList.toggle('active', active);
  button.setAttribute('aria-pressed', String(active));
  pill.textContent = active ? activeLabel : inactiveLabel;
}

function cloneDefaultLights(): CourtyardLightsState {
  return {
    D1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.D1 },
    A1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A1 },
    A2: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A2 },
    A3: { ...DEFAULT_COURTYARD_LIGHTS_STATE.A3 },
    B1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.B1 },
    C1: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C1 },
    C2: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C2 },
    C3: { ...DEFAULT_COURTYARD_LIGHTS_STATE.C3 },
    E1_6: { ...DEFAULT_COURTYARD_LIGHTS_STATE.E1_6 },
    E7: { ...DEFAULT_COURTYARD_LIGHTS_STATE.E7 },
  };
}

function resolveHostRenderer(
  host: Pick<GameHost, 'renderer' | 'app'>,
): Renderer | undefined {
  if (host.renderer) return host.renderer;
  const appObj = host.app as { renderer?: Renderer } | undefined;
  return appObj?.renderer;
}

export async function createCourtyardHud(
  asset: UiAsset,
  host: Pick<GameHost, 'uiRoot' | 'port' | 'presentationPort' | 'canvas' | 'renderer' | 'app'>,
): Promise<UiInstance> {
  const root = host.uiRoot;
  if (!root) {
    throw new Error('light-function-courtyard UI requires GameHost.uiRoot in the presentation realm');
  }
  const mounted = mountUi(asset, { root, layer: 50 });
  if (!mounted.ok) throw mounted.error;
  const ui = mounted.value;

  const releases: (() => void)[] = [() => ui.dispose()];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const failures: unknown[] = [];
    for (const release of releases.reverse()) {
      try {
        release();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Courtyard HUD disposal failed');
    }
  };

  try {
    const shadow = ui.host.shadowRoot;
    const doc = root.ownerDocument;
    const port = host.presentationPort ?? host.port;
    const initialPreset = getCameraPreset(DEFAULT_CAMERA_ID);

    let state: CourtyardHudState = {
      activeCamera: DEFAULT_CAMERA_ID,
      lastPreset: DEFAULT_CAMERA_ID,
      fixturesVisible: true,
      gyroPaused: false,
      fogEnabled: true,
      timeSpeed: 1,
      renderPath: 'deferred',
      cameraPosition: initialPreset.position,
      cameraTarget: initialPreset.target,
      gyroOuterDeg: 0,
      gyroInnerDeg: 0,
      frameCount: 0,
      atlas: {
        enabled: true,
        format: 'rgba8unorm',
        edgeSize: 4,
        slotResolution: 128,
        atlasResolution: 512,
        atlasMemoryBytes: 512 * 512 * 4,
        maxSlots: 16,
        activeLights: 0,
        uniqueSlots: 0,
        deduplicatedCount: 0,
        evictedCount: 0,
        screenSpaceCount: 0,
        supersample: false,
        deferredUsesAtlas: true,
        degraded: false,
        debugPreview: false,
        slotLabels: [],
      },
      hero: {
        logoUvMode: 'clamp',
        logoScale: 0.58,
        logoRollDeg: 0,
        rectConeAngleDeg: 0,
        moonFadeDistance: 32,
        moonDisabledBrightness: 0.45,
        e7IesEnabled: true,
        e7CookieEnabled: true,
        e7LfEnabled: true,
        stressTestEnabled: false,
      },
      lights: cloneDefaultLights(),
    };

    const send = (command: CourtyardCommand) => {
      port?.postMessage({ channel: COURTYARD_COMMAND_CHANNEL, ...command });
    };

    const q = <T extends Element>(selector: string) => shadow?.querySelector<T>(selector) ?? null;
    const qAll = <T extends Element>(selector: string) =>
      Array.from(shadow?.querySelectorAll<T>(selector) ?? []);

    // Left panel elements
    const activeLabel = q<HTMLElement>('[data-ui-slot="active-label"]');
    const miniTelemetry = q<HTMLElement>('[data-ui-slot="mini-telemetry"]');
    const telemetryBadge = q<HTMLElement>('[data-ui-slot="telemetry-badge"]');
    const frameLabel = q<HTMLElement>('[data-ui-part="frame"]');
    const fpsLabel = q<HTMLElement>('[data-ui-part="fps"]');
    const timingRows = {
      cpu: q<HTMLElement>('[data-ui-part="cpu-frame"]'),
      frame: q<HTMLElement>('[data-ui-part="gpu-frame"]'),
      p50: q<HTMLElement>('[data-ui-part="gpu-p50"]'),
      lf: q<HTMLElement>('[data-ui-part="gpu-lf"]'),
      lfLighting: q<HTMLElement>('[data-ui-part="gpu-lf-lighting"]'),
      lfP95: q<HTMLElement>('[data-ui-part="gpu-lf-p95"]'),
      passes: q<HTMLElement>('[data-ui-part="gpu-raw"]'),
    };
    const passDetails = q<HTMLDetailsElement>('[data-ui-part="gpu-details"]');
    const passList = q<HTMLElement>('[data-ui-part="gpu-passes"]');

    // PiP elements
    const pipOverlay = q<HTMLElement>('[data-ui-part="atlas-pip-overlay"]');
    const pipTelemetry = q<HTMLElement>('[data-ui-slot="pip-telemetry"]');
    const pipFormat = q<HTMLElement>('[data-ui-slot="pip-format"]');
    const pipCounts = q<HTMLElement>('[data-ui-slot="pip-counts"]');
    const atlasCells = qAll<HTMLButtonElement>('.atlas-cell[data-slot]');

    // Right panel global elements
    const controlDock = q<HTMLElement>('[data-ui-part="control-dock"]');
    const atlasBadge = q<HTMLElement>('[data-ui-slot="atlas-badge"]');
    const cameraSummary = q<HTMLElement>('[data-ui-slot="camera-summary"]');
    const atlasSummary = q<HTMLElement>('[data-ui-slot="atlas-summary"]');
    const sceneSummary = q<HTMLElement>('[data-ui-slot="scene-summary"]');
    const lightsOnCount = q<HTMLElement>('[data-ui-slot="lights-on-count"]');

    const camButtons = qAll<HTMLButtonElement>('button.cam-btn[data-cam]');
    const formatButtons = qAll<HTMLButtonElement>('button.seg-btn[data-format]');
    const slotResButtons = qAll<HTMLButtonElement>('button.seg-btn[data-slot-res]');
    const supersampleButtons = qAll<HTMLButtonElement>('button.seg-btn[data-supersample]');
    const deferredLfButtons = qAll<HTMLButtonElement>('button.seg-btn[data-deferred-lf]');
    const laneButtons = qAll<HTMLButtonElement>('button.seg-btn[data-lane]');
    const speedButtons = qAll<HTMLButtonElement>('button.seg-btn[data-speed]');

    const lfMasterBtn = q<HTMLButtonElement>('[data-ui-part="toggle-lf-master"]');
    const lfMasterPill = q<HTMLElement>('[data-ui-slot="lf-master-pill"]');
    const atlasPipBtn = q<HTMLButtonElement>('[data-ui-part="toggle-atlas-pip"]');
    const atlasPipPill = q<HTMLElement>('[data-ui-slot="atlas-pip-pill"]');
    const stressBtn = q<HTMLButtonElement>('[data-ui-part="toggle-stress"]');
    const stressPill = q<HTMLElement>('[data-ui-slot="stress-pill"]');

    const fixturesBtn = q<HTMLButtonElement>('[data-ui-part="toggle-fixtures"]');
    const fixturesPill = q<HTMLElement>('[data-ui-slot="fixtures-pill"]');
    const fogBtn = q<HTMLButtonElement>('[data-ui-part="toggle-fog"]');
    const fogPill = q<HTMLElement>('[data-ui-slot="fog-pill"]');
    const gyroBtn = q<HTMLButtonElement>('[data-ui-part="toggle-gyro"]');
    const gyroPill = q<HTMLElement>('[data-ui-slot="gyro-pill"]');

    const collectGroupDrawerElements = () => {
      // Per-texture drawer elements (pre-indexed via static selectors; no dynamic querySelector)
      const groupDrawers = new Map<LightFunctionGroupId, HTMLDetailsElement>();
      for (const drawer of qAll<HTMLDetailsElement>('details.texture-drawer[data-group]')) {
        const id = parseLightGroupId(drawer.dataset.group);
        if (id) groupDrawers.set(id, drawer);
      }
      const groupDots = new Map<LightFunctionGroupId, HTMLElement>();
      for (const dot of qAll<HTMLElement>('[data-group-dot]')) {
        const id = parseLightGroupId(dot.dataset.groupDot);
        if (id) groupDots.set(id, dot);
      }
      const groupSlotBadges = new Map<LightFunctionGroupId, HTMLElement>();
      for (const badge of qAll<HTMLElement>('[data-group-slot]')) {
        const id = parseLightGroupId(badge.dataset.groupSlot);
        if (id) groupSlotBadges.set(id, badge);
      }
      const groupValReadouts = new Map<string, HTMLElement>();
      for (const readout of qAll<HTMLElement>('[data-group-val]')) {
        const key = readout.dataset.groupVal;
        if (key) groupValReadouts.set(key, readout);
      }
      const groupPills = new Map<string, HTMLElement>();
      for (const pill of qAll<HTMLElement>('[data-group-pill]')) {
        const key = pill.dataset.groupPill;
        if (key) groupPills.set(key, pill);
      }
      return { groupDrawers, groupDots, groupSlotBadges, groupValReadouts, groupPills };
    };
    const { groupDrawers, groupDots, groupSlotBadges, groupValReadouts, groupPills } =
      collectGroupDrawerElements();

    const groupToggles = qAll<HTMLButtonElement>('[data-group-toggle]');
    const groupFocusButtons = qAll<HTMLButtonElement>('[data-group-focus]');
    const groupSegButtons = qAll<HTMLButtonElement>('[data-group-seg]');
    const groupSliders = qAll<HTMLInputElement>('input[data-group-slider]');
    const groupChecks = qAll<HTMLInputElement>('input[data-group-check]');

    const sanitizeGroupPatch = (
      groupId: LightFunctionGroupId,
      patch: Readonly<Record<string, unknown>>,
    ): Record<string, unknown> => {
      const defaults = DEFAULT_LIGHT_GROUP_MAP.get(groupId);
      const allowedKeys = defaults ? new Set(Object.keys(defaults)) : new Set<string>();
      const safe = new Map<string, unknown>();
      for (const [key, value] of Object.entries(patch)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (allowedKeys.has(key)) safe.set(key, value);
      }
      return Object.fromEntries(safe);
    };

    const applyOptimisticLightGroup = (
      groupId: LightFunctionGroupId,
      patch: Readonly<Record<string, unknown>>,
    ) => {
      const safePatch = sanitizeGroupPatch(groupId, patch);
      const currentGroup = getLightGroupState(state.lights, groupId) as Record<string, unknown>;
      const nextGroup = { ...currentGroup, ...safePatch };
      const nextLights = withLightGroupState(state.lights, groupId, nextGroup);
      state = {
        ...state,
        lights: nextLights,
        hero: {
          ...state.hero,
          logoUvMode: nextLights.A3.uvMode,
          logoScale: nextLights.A3.scale,
          logoRollDeg: nextLights.A3.rollDeg,
          rectConeAngleDeg: nextLights.C1.rectConeAngleDeg,
          moonFadeDistance: nextLights.D1.fadeDistance,
          moonDisabledBrightness: nextLights.D1.disabledBrightness,
          e7IesEnabled: nextLights.E7.iesEnabled,
          e7CookieEnabled: nextLights.E7.cookieEnabled,
          e7LfEnabled: nextLights.E7.lfEnabled,
        },
      };
    };

    const flashTimers = new Map<LightFunctionGroupId, number>();
    const openGroupDrawer = (groupId: LightFunctionGroupId) => {
      const drawer = groupDrawers.get(groupId);
      if (!drawer) return;
      drawer.open = true;
      drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      drawer.classList.add('flash-highlight');
      const prevTimer = flashTimers.get(groupId);
      const win = doc.defaultView;
      if (prevTimer !== undefined) win?.clearTimeout(prevTimer);
      if (win) {
        const timer = win.setTimeout(() => {
          drawer.classList.remove('flash-highlight');
          flashTimers.delete(groupId);
        }, 700);
        flashTimers.set(groupId, timer);
      }
    };
    releases.push(() => {
      const win = doc.defaultView;
      for (const timer of flashTimers.values()) win?.clearTimeout(timer);
      flashTimers.clear();
    });

    const renderGlobalSelections = () => {
      for (const button of camButtons) {
        const isActive = button.dataset.cam === state.activeCamera;
        button.classList.toggle('active', isActive);
        button.setAttribute('aria-pressed', String(isActive));
      }
      for (const button of formatButtons) {
        button.classList.toggle('active', button.dataset.format === state.atlas.format);
      }
      for (const button of slotResButtons) {
        button.classList.toggle(
          'active',
          Number(button.dataset.slotRes) === state.atlas.slotResolution,
        );
      }
      for (const button of supersampleButtons) {
        button.classList.toggle(
          'active',
          (button.dataset.supersample === '1') === state.atlas.supersample,
        );
      }
      for (const button of deferredLfButtons) {
        const wantsAtlas = button.dataset.deferredLf === 'atlas';
        button.classList.toggle('active', wantsAtlas === state.atlas.deferredUsesAtlas);
      }
      for (const button of laneButtons) {
        button.classList.toggle('active', button.dataset.lane === state.renderPath);
      }
      for (const button of speedButtons) {
        button.classList.toggle('active', Number(button.dataset.speed) === state.timeSpeed);
      }

      if (activeLabel) {
        if (state.activeCamera === 'free') {
          activeLabel.textContent = '自由漫游 · 鼠标旋转 / WASD 飞行';
        } else {
          const preset = getCameraPreset(state.activeCamera);
          activeLabel.textContent = `视角 ${preset.index} · ${preset.titleZh.replace(/^图 \d+ /, '')}`;
        }
      }
      if (cameraSummary) {
        if (state.activeCamera === 'free') {
          cameraSummary.textContent = '自由漫游 · 键 1–6';
        } else {
          const preset = getCameraPreset(state.activeCamera);
          cameraSummary.textContent = `视角 ${preset.index} · 键 1–6`;
        }
      }
    };

    const renderAtlasSummary = (
      atlas: CourtyardHudState['atlas'],
      shortFmt: string,
      memShort: string,
    ) => {
      const dedupText = atlas.deduplicatedCount > 0 ? ` (去重-${atlas.deduplicatedCount})` : '';
      const evictText = atlas.evictedCount > 0 ? ` · 淘汰${atlas.evictedCount}` : '';
      const screenText = atlas.screenSpaceCount > 0 ? ` · 屏幕${atlas.screenSpaceCount}` : '';
      const degradeText = atlas.degraded ? ' · 低配' : '';

      if (miniTelemetry) {
        miniTelemetry.textContent = atlas.enabled
          ? `${shortFmt} · ${memShort} · ${atlas.activeLights}灯→${atlas.uniqueSlots}槽${dedupText}${screenText}${evictText}${degradeText}`
          : '光函数图集已关闭（0 次烘焙）';
      }

      const badgeText = atlas.degraded
        ? '低配降级'
        : atlas.evictedCount > 0
          ? `淘汰 ${atlas.evictedCount}`
          : atlas.enabled
            ? `${atlas.uniqueSlots}/${atlas.maxSlots} 槽`
            : '已关闭';
      if (atlasBadge) atlasBadge.textContent = badgeText;
      if (telemetryBadge) telemetryBadge.textContent = badgeText;

      if (atlasSummary) {
        const laneZh = state.renderPath === 'forward' ? '前向' : '延迟';
        const speedZh = state.timeSpeed === 0 ? '暂停' : `${state.timeSpeed}×`;
        atlasSummary.textContent = `${shortFmt} · ${laneZh} · ${speedZh}`;
      }
    };

    const renderSceneSummary = () => {
      if (sceneSummary) {
        const onCount =
          (state.fixturesVisible ? 1 : 0) +
          (state.fogEnabled ? 1 : 0) +
          (!state.gyroPaused ? 1 : 0);
        sceneSummary.textContent = `${onCount}/3 开启`;
      }
    };

    const renderAtlasPreview = (
      atlas: CourtyardHudState['atlas'],
      shortFmt: string,
      memShort: string,
    ) => {
      renderToggle(lfMasterBtn, lfMasterPill, atlas.enabled, '开', '关');
      renderToggle(atlasPipBtn, atlasPipPill, atlas.debugPreview, '开', '关');
      if (pipOverlay) {
        pipOverlay.hidden = !atlas.debugPreview;
      }
      if (controlDock) {
        controlDock.classList.toggle('pip-open', atlas.debugPreview);
      }
      if (pipFormat) {
        pipFormat.textContent = `${shortFmt} · ${memShort}`;
      }
      if (pipCounts) {
        pipCounts.textContent = `${atlas.activeLights}灯→${atlas.uniqueSlots}槽${atlas.deduplicatedCount > 0 ? `(-${atlas.deduplicatedCount})` : ''}${atlas.evictedCount > 0 ? `!${atlas.evictedCount}` : ''}`;
      }
      if (pipTelemetry) {
        pipTelemetry.classList.toggle('warn', atlas.evictedCount > 0 || atlas.degraded);
      }
    };

    const renderAtlasSlots = (slotLabels: CourtyardHudState['atlas']['slotLabels']) => {
      const bySlot = new Map(slotLabels.map((entry) => [entry.slotIndex, entry]));
      for (const cell of atlasCells) {
        const idx = Number(cell.dataset.slot);
        const tag = cell.querySelector<HTMLElement>('.slot-tag');
        const entry = bySlot.get(idx);
        cell.classList.toggle('occupied', entry !== undefined);
        const groupId = entry?.groupId;
        cell.classList.toggle('clickable', groupId !== undefined);
        if (groupId !== undefined) {
          cell.dataset.groupId = groupId;
          cell.title = `点击展开右侧「${entry!.label}」参数窗口`;
        } else {
          delete cell.dataset.groupId;
          cell.title = entry ? `槽 ${idx}：${entry.label}` : `槽 ${idx}：空闲`;
        }
        if (tag) {
          tag.textContent = entry
            ? entry.lightCount > 1
              ? `${entry.label}×${entry.lightCount}`
              : entry.label
            : '';
        }
      }
    };

    const renderSceneToggles = () => {
      renderToggle(stressBtn, stressPill, state.hero.stressTestEnabled, '开', '关');
      renderToggle(fixturesBtn, fixturesPill, state.fixturesVisible, '显示', '隐藏');
      renderToggle(fogBtn, fogPill, state.fogEnabled, '开启', '关闭');
      renderToggle(gyroBtn, gyroPill, !state.gyroPaused, '运行中', '已暂停');
    };

    const renderLightGroupSummaries = (atlas: CourtyardHudState['atlas']) => {
      const slotByGroup = new Map<LightFunctionGroupId, number>();
      for (const entry of atlas.slotLabels) {
        if (entry.groupId !== undefined && !slotByGroup.has(entry.groupId)) {
          slotByGroup.set(entry.groupId, entry.slotIndex);
        }
      }

      // Per-group summary status dots, live slot badges, and active light count
      let activeLightGroups = 0;
      for (const id of LIGHT_FUNCTION_GROUP_ORDER) {
        const g = getLightGroupState(state.lights, id);
        if (g.lightEnabled) activeLightGroups += 1;
        const dot = groupDots.get(id);
        if (dot) dot.classList.toggle('on', g.lightEnabled);

        const badge = groupSlotBadges.get(id);
        if (badge) {
          const slotIdx = slotByGroup.get(id);
          if (!atlas.enabled || !g.lfEnabled) {
            badge.textContent = '未用';
            badge.className = 'slot-badge off';
          } else if (slotIdx !== undefined) {
            badge.textContent = `槽${slotIdx}`;
            badge.className = 'slot-badge';
          } else if (atlas.evictedCount > 0) {
            badge.textContent = '淘汰';
            badge.className = 'slot-badge evicted';
          } else {
            badge.textContent = '待分配';
            badge.className = 'slot-badge off';
          }
        }
      }
      if (lightsOnCount) {
        lightsOnCount.textContent = `${activeLightGroups}/${LIGHT_FUNCTION_GROUP_ORDER.length} 亮灯`;
      }
    };

      const readGroupField = (groupId: LightFunctionGroupId, field: string): unknown =>
        new Map(Object.entries(getLightGroupState(state.lights, groupId))).get(field);

    const renderLightGroupToggles = () => {
      for (const btn of groupToggles) {
        const [rawGroup, field] = (btn.dataset.groupToggle ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) continue;
        const on = Boolean(readGroupField(groupId, field));
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', String(on));
        if (field === 'videoPlaying') {
          const pill = groupPills.get(`${groupId}:videoPlaying`);
          if (pill) pill.textContent = on ? '播放中' : '已暂停';
        } else if (field === 'lightEnabled') {
          btn.textContent = groupId === 'E1_6' ? (on ? '6灯：开' : '6灯：关') : on ? '灯光：开' : '灯光：关';
        } else if (field === 'lfEnabled') {
          btn.textContent =
            groupId === 'E1_6' ? (on ? '共享LF：开' : '共享LF：关') : on ? '光函数：开' : '光函数：关';
        }
      }
    };

    const renderLightGroupSegments = () => {
      for (const btn of groupSegButtons) {
        const [rawGroup, field, expectedVal] = (btn.dataset.groupSeg ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field || expectedVal === undefined) continue;
        const active = String(readGroupField(groupId, field)) === expectedVal;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    };

    const renderLightGroupSliders = () => {
      for (const input of groupSliders) {
        const [rawGroup, field] = (input.dataset.groupSlider ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) continue;
        const value = readGroupField(groupId, field);
        if (typeof value !== 'number') continue;
        if (shadow?.activeElement !== input) {
          input.value = String(value);
        }
        const readout = groupValReadouts.get(`${groupId}:${field}`);
        if (readout) {
          readout.textContent = formatSliderValue(groupId, field, value);
        }
      }
    };

    const renderLightGroupChecks = () => {
      for (const input of groupChecks) {
        const [rawGroup, field] = (input.dataset.groupCheck ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) continue;
        input.checked = Boolean(readGroupField(groupId, field));
      }
    };

    const render = () => {
      renderGlobalSelections();
      const atlas = state.atlas;
      const shortFmt = formatShortFormat(atlas.format);
      const memShort = formatMemoryShort(atlas.atlasMemoryBytes);
      renderAtlasSummary(atlas, shortFmt, memShort);
      renderSceneSummary();
      renderAtlasPreview(atlas, shortFmt, memShort);
      renderAtlasSlots(atlas.slotLabels);
      renderSceneToggles();
      renderLightGroupSummaries(atlas);
      renderLightGroupToggles();
      renderLightGroupSegments();
      renderLightGroupSliders();
      renderLightGroupChecks();
    };

    const releaseButtonFocus = (el: HTMLElement) => {
      el.blur();
      ui.host.blur();
      const canvas = doc.querySelector<HTMLElement>('canvas');
      canvas?.focus?.({ preventScroll: true });
    };

    const bind = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement | null,
      type: K,
      handler: (ev: HTMLElementEventMap[K]) => void,
    ) => {
      if (!el) return;
      el.addEventListener(type, handler);
      releases.push(() => el.removeEventListener(type, handler));
    };

    // Global camera preset buttons
    for (const button of camButtons) {
      bind(button, 'click', () => {
        releaseButtonFocus(button);
        const presetId = parseCameraPresetId(button.dataset.cam);
        if (presetId === undefined) return;
        state = { ...state, activeCamera: presetId, lastPreset: presetId };
        render();
        send({ kind: 'setCamera', presetId, instant: false });
      });
    }

    // Atlas PiP clickable slot -> open matching texture drawer
    for (const cell of atlasCells) {
      bind(cell, 'click', () => {
        releaseButtonFocus(cell);
        const groupId = parseLightGroupId(cell.dataset.groupId);
        if (groupId !== undefined) {
          openGroupDrawer(groupId);
        }
      });
    }

    // Global toggles & segmented controls
    bind(lfMasterBtn, 'click', () => {
      releaseButtonFocus(lfMasterBtn!);
      const enabled = !state.atlas.enabled;
      state = { ...state, atlas: { ...state.atlas, enabled } };
      render();
      send({ kind: 'setAtlasSettings', enabled });
    });

    bind(atlasPipBtn, 'click', () => {
      releaseButtonFocus(atlasPipBtn!);
      const debugPreview = !state.atlas.debugPreview;
      state = { ...state, atlas: { ...state.atlas, debugPreview } };
      render();
      send({ kind: 'setAtlasSettings', debugPreview });
    });

    const bindAtlasSettingsControls = () => {
      for (const button of formatButtons) {
        bind(button, 'click', () => {
          releaseButtonFocus(button);
          const format = parseAtlasFormat(button.dataset.format);
          if (format === undefined) return;
          state = { ...state, atlas: { ...state.atlas, format } };
          render();
          send({ kind: 'setAtlasSettings', format });
        });
      }

      for (const button of slotResButtons) {
        bind(button, 'click', () => {
          releaseButtonFocus(button);
          const slotResolution = Number(button.dataset.slotRes);
          if (!Number.isFinite(slotResolution) || slotResolution < 32) return;
          state = { ...state, atlas: { ...state.atlas, slotResolution } };
          render();
          send({ kind: 'setAtlasSettings', slotResolution });
        });
      }

      for (const button of supersampleButtons) {
        bind(button, 'click', () => {
          releaseButtonFocus(button);
          const supersample = button.dataset.supersample === '1';
          state = { ...state, atlas: { ...state.atlas, supersample } };
          render();
          send({ kind: 'setAtlasSettings', supersample });
        });
      }

      for (const button of deferredLfButtons) {
        bind(button, 'click', () => {
          releaseButtonFocus(button);
          const deferredUsesAtlas = button.dataset.deferredLf === 'atlas';
          state = { ...state, atlas: { ...state.atlas, deferredUsesAtlas } };
          render();
          send({ kind: 'setAtlasSettings', deferredUsesAtlas });
        });
      }
    };
    bindAtlasSettingsControls();

    for (const button of laneButtons) {
      bind(button, 'click', () => {
        releaseButtonFocus(button);
        const renderPath = parseRenderPath(button.dataset.lane);
        if (renderPath === undefined) return;
        state = { ...state, renderPath };
        render();
        send({ kind: 'setRenderPath', renderPath });
      });
    }

    for (const button of speedButtons) {
      bind(button, 'click', () => {
        releaseButtonFocus(button);
        const speed = parseTimeSpeed(Number(button.dataset.speed));
        if (speed === undefined) return;
        state = { ...state, timeSpeed: speed };
        render();
        send({ kind: 'setTimeSpeed', speed });
      });
    }

    bind(stressBtn, 'click', () => {
      releaseButtonFocus(stressBtn!);
      const stressTestEnabled = !state.hero.stressTestEnabled;
      state = { ...state, hero: { ...state.hero, stressTestEnabled } };
      render();
      send({ kind: 'setHeroParams', stressTestEnabled });
    });

    bind(fixturesBtn, 'click', () => {
      releaseButtonFocus(fixturesBtn!);
      state = { ...state, fixturesVisible: !state.fixturesVisible };
      render();
      send({ kind: 'toggleFixtures' });
    });

    bind(fogBtn, 'click', () => {
      releaseButtonFocus(fogBtn!);
      const fogEnabled = !state.fogEnabled;
      state = { ...state, fogEnabled };
      render();
      send({ kind: 'setFogEnabled', enabled: fogEnabled });
    });

    bind(gyroBtn, 'click', () => {
      releaseButtonFocus(gyroBtn!);
      state = { ...state, gyroPaused: !state.gyroPaused };
      render();
      send({ kind: 'toggleGyroPaused' });
    });

    // Per-texture drawer bindings
    const makeGroupPatch = (
      groupId: LightFunctionGroupId,
      field: string,
      value: unknown,
    ): Record<string, unknown> | undefined => {
      if (field === '__proto__' || field === 'constructor' || field === 'prototype') {
        return undefined;
      }
      const defaults = DEFAULT_LIGHT_GROUP_MAP.get(groupId);
      if (!defaults || !Object.prototype.hasOwnProperty.call(defaults, field)) {
        return undefined;
      }
      return Object.fromEntries([[field, value]]);
    };

    for (const btn of groupToggles) {
      bind(btn, 'click', () => {
        releaseButtonFocus(btn);
        const [rawGroup, field] = (btn.dataset.groupToggle ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) return;
        const currentValue = new Map(Object.entries(getLightGroupState(state.lights, groupId))).get(
          field,
        );
        const nextVal = !Boolean(currentValue);
        const patch = makeGroupPatch(groupId, field, nextVal);
        if (!patch) return;
        applyOptimisticLightGroup(groupId, patch);
        render();
        send({ kind: 'setLightGroup', groupId, patch });
      });
    }

    for (const btn of groupFocusButtons) {
      bind(btn, 'click', () => {
        releaseButtonFocus(btn);
        const groupId = parseLightGroupId(btn.dataset.groupFocus);
        if (!groupId) return;
        const presetId = GROUP_CAMERA_FOCUS_MAP.get(groupId) ?? 'cam1';
        state = { ...state, activeCamera: presetId, lastPreset: presetId };
        render();
        send({ kind: 'setCamera', presetId, instant: false });
      });
    }

    for (const btn of groupSegButtons) {
      bind(btn, 'click', () => {
        releaseButtonFocus(btn);
        const [rawGroup, field, rawVal] = (btn.dataset.groupSeg ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field || rawVal === undefined) return;
        const parsedVal = field === 'curvePreset' ? Number(rawVal) : rawVal;
        const patch = makeGroupPatch(groupId, field, parsedVal);
        if (!patch) return;
        applyOptimisticLightGroup(groupId, patch);
        render();
        send({ kind: 'setLightGroup', groupId, patch });
      });
    }

    for (const input of groupSliders) {
      bind(input, 'input', () => {
        const [rawGroup, field] = (input.dataset.groupSlider ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) return;
        const val = Number(input.value);
        if (!Number.isFinite(val)) return;
        const patch = makeGroupPatch(groupId, field, val);
        if (!patch) return;
        applyOptimisticLightGroup(groupId, patch);
        render();
        send({ kind: 'setLightGroup', groupId, patch });
      });
    }

    for (const input of groupChecks) {
      bind(input, 'change', () => {
        const [rawGroup, field] = (input.dataset.groupCheck ?? '').split(':');
        const groupId = parseLightGroupId(rawGroup);
        if (!groupId || !field) return;
        const patch = makeGroupPatch(groupId, field, Boolean(input.checked));
        if (!patch) return;
        applyOptimisticLightGroup(groupId, patch);
        render();
        send({ kind: 'setLightGroup', groupId, patch });
      });
    }

    // ========================================================================
    // Left Panel: Completed Frames, FPS, CPU Frame Time & GPU Pass Timing
    // ========================================================================
    const frameStats = completedFrameStats();
    let latestReady: BrowserFrameCompleted | undefined;
    let acceptTimingEpoch = () => {};

    const projectedFrame = () =>
      latestReady
        ? {
            frameId: latestReady.frameId,
            deviceGeneration: latestReady.deviceGeneration,
            worldIdentity: latestReady.worldIdentity ?? null,
          }
        : null;

    const acceptCompletedFrame = (frame: BrowserFrameCompleted) => {
      const sample = frameStats.accept(frame, performance.now());
      if (!sample) return;
      const previous = latestReady;
      latestReady = frame;
      if (
        previous &&
        (previous.worldIdentity !== frame.worldIdentity ||
          previous.deviceGeneration !== frame.deviceGeneration)
      ) {
        acceptTimingEpoch();
      }
      if (frameLabel) {
        frameLabel.textContent = `#${frame.frameId}`;
        frameLabel.dataset.count = String(sample.count);
        frameLabel.dataset.deviceGeneration = String(frame.deviceGeneration);
        frameLabel.dataset.worldIdentity = frame.worldIdentity ?? '';
      }
      if (fpsLabel) {
        fpsLabel.textContent = sample.fps === undefined ? '预热中' : sample.fps.toFixed(1);
      }
    };

    const onFrameCompleted = (event: Event) => {
      const canvas = host.canvas;
      if (canvas !== undefined && event.composedPath()[0] === canvas) {
        acceptCompletedFrame((event as CustomEvent<BrowserFrameCompleted>).detail);
      }
    };
    const subscribeCompletedFrames = () => {
      doc.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onFrameCompleted, true);
      releases.push(() => {
        doc.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onFrameCompleted, true);
      });

      const initialCanvas = host.canvas;
      if (
        initialCanvas instanceof HTMLCanvasElement &&
        initialCanvas.forgeaxFrameProgress?.completed
      ) {
        acceptCompletedFrame(initialCanvas.forgeaxFrameProgress.completed);
      }
      return initialCanvas;
    };

    const initialCanvas = subscribeCompletedFrames();

    const writeTimingRow = (
      output: HTMLElement | null | undefined,
      sourceFrame: TimingSourceFrame | null,
      status: string,
      text: string,
      reason?: string | null,
    ) => {
      if (!output) return;
      const display = sourceFrame ? `${text} · #${sourceFrame.frameId}` : text;
      if (output.textContent !== display) output.textContent = display;
      output.dataset.status = status;
      output.dataset.frameId = sourceFrame ? String(sourceFrame.frameId) : '';
      output.title = reason ?? '';
    };

    const gpuTimingUrlEnabled = (() => {
      try {
        const search = doc.defaultView?.location?.search ?? '';
        return new URLSearchParams(search).get('forgeax-gpu-pass-timing') === '1';
      } catch {
        return false;
      }
    })();

    let shownObservation: NonNullable<CourtyardGpuTimingEvidence['raw']>['observation'] | undefined;
    const renderGpuFrameTiming = (
      { sourceFrame, frameTiming }: CourtyardGpuTimingEvidence,
      optInHint: string | null,
    ) => {
      writeTimingRow(
        timingRows.frame,
        sourceFrame,
        frameTiming.status,
        frameTiming.milliseconds === null
          ? formatTimingStatus(frameTiming.status)
          : `${frameTiming.milliseconds.toFixed(2)} ms`,
        frameTiming.milliseconds !== null
          ? frameTiming.partial
            ? '此帧已测 GPU Pass 最早开始至最晚结束（部分内部 Pass 未测）'
            : '此帧最早 GPU Pass 开始至最晚 GPU Pass 结束'
          : (optInHint ?? frameTiming.reason),
      );

      writeTimingRow(
        timingRows.p50,
        sourceFrame,
        frameTiming.status,
        frameTiming.p50Milliseconds === null
          ? formatTimingStatus(frameTiming.status)
          : `${frameTiming.p50Milliseconds.toFixed(2)} ms`,
        frameTiming.p50Milliseconds !== null
          ? `最近 ${frameTiming.sampleCount} 个有效 GPU 帧样本的中位数`
          : (optInHint ?? frameTiming.reason),
      );
    };

    const renderLightFunctionTiming = (
      { sourceFrame, lfBake, lfLighting }: CourtyardGpuTimingEvidence,
      optInHint: string | null,
    ) => {
      writeTimingRow(
        timingRows.lf,
        sourceFrame,
        lfBake.status,
        lfBake.status === 'ready' && lfBake.milliseconds !== null
          ? `${lfBake.milliseconds.toFixed(2)} ms`
          : formatTimingStatus(lfBake.status),
        lfBake.status === 'ready'
          ? `光函数图集烘焙 Pass 并集（${lfBake.matchedNames.join(' + ') || '无'}，共 ${lfBake.passCount} 个 Pass）`
          : (optInHint ?? lfBake.reason),
      );

      writeTimingRow(
        timingRows.lfLighting,
        sourceFrame,
        lfLighting.status,
        lfLighting.status === 'ready' && lfLighting.milliseconds !== null
          ? `${lfLighting.milliseconds.toFixed(2)} ms`
          : formatTimingStatus(lfLighting.status),
        lfLighting.status === 'ready'
          ? `消费光函数图集的光照 Pass 并集（${lfLighting.matchedNames.join(' + ')}，共 ${lfLighting.passCount} 个 Pass）`
          : (optInHint ?? lfLighting.reason),
      );

      writeTimingRow(
        timingRows.lfP95,
        sourceFrame,
        lfBake.p95Status,
        lfBake.p95Milliseconds !== null
          ? `P95 ${lfBake.p95Milliseconds.toFixed(2)} ms`
          : lfBake.p95Status === 'warming-up' && lfBake.sampleCount > 0
            ? `预热中 ${lfBake.sampleCount}/${lfBake.minimumSamples}`
            : formatTimingStatus(lfBake.p95Status),
        lfBake.p95Milliseconds !== null
          ? `光函数烘焙单项预算：最近 ${lfBake.sampleCount} 个有效帧（#${lfBake.firstFrameId} 至 #${sourceFrame?.frameId}）的 P95`
          : (optInHint ?? lfBake.reason),
      );
    };

    const renderGpuPassTimings = (
      { sourceFrame, raw, rawStatus }: CourtyardGpuTimingEvidence,
      optInHint: string | null,
    ) => {
      const observation = raw?.observation;
      const timed = observation && 'frame' in observation ? observation.frame : undefined;
      const rawReason =
        observation && 'reason' in observation
          ? observation.reason.code
          : observation?.status === 'failed'
            ? observation.error.code
            : (optInHint ?? raw?.reason);
      writeTimingRow(
        timingRows.passes,
        sourceFrame,
        rawStatus,
        timed
          ? `${timed.measuredPassCount}/${timed.executedPassCount} 个`
          : formatTimingStatus(rawStatus),
        rawReason,
      );

      if (passDetails) passDetails.hidden = !timed;
      if (passList && observation !== shownObservation) {
        shownObservation = observation;
        passList.replaceChildren(
          ...(timed?.passes ?? []).map((pass) => {
            const entry = doc.createElement('li');
            entry.dataset.passIndex = String(pass.executionIndex);
            entry.dataset.status = pass.status;
            if (isLightFunctionPassName(pass.passName)) {
              entry.classList.add('pass-lf');
            } else if (isLightFunctionConsumerPassName(pass.passName)) {
              entry.classList.add('pass-lf-consumer');
            }
            const view = pass.viewId === undefined ? '' : `（视图 ${pass.viewId}）`;
            entry.textContent = `${pass.passName}${view}：${
              pass.status === 'measured'
                ? `${(pass.durationNanoseconds / 1e6).toFixed(3)} ms`
                : '未测量'
            }`;
            if (pass.status === 'unmeasured') entry.title = pass.reason.code;
            return entry;
          }),
        );
      }
    };

    const renderGpuEvidence = (evidence: CourtyardGpuTimingEvidence) => {
      const optInHint = !gpuTimingUrlEnabled
        ? '在 URL 添加 ?forgeax-gpu-pass-timing=1 启用逐 Pass GPU 计时'
        : null;
      renderGpuFrameTiming(evidence, optInHint);
      renderLightFunctionTiming(evidence, optInHint);
      renderGpuPassTimings(evidence, optInHint);
    };

    const renderer = resolveHostRenderer(host);
    const gpuObserver = observeCourtyardGpuTiming(renderer, undefined, (reason) => {
      const status = reason === 'epoch-changed' ? 'warming-up' : 'unavailable';
      for (const output of Object.values(timingRows)) {
        writeTimingRow(output, null, status, formatTimingStatus(status), reason);
      }
      if (passDetails) passDetails.hidden = true;
      shownObservation = undefined;
      passList?.replaceChildren();
    });
    acceptTimingEpoch = () => {
      const frame = projectedFrame();
      if (frame) gpuObserver.acceptCompletedEpoch(frame);
    };

    const stopSubmitted =
      initialCanvas instanceof HTMLCanvasElement
        ? subscribeBrowserFrameSubmitted(initialCanvas, gpuObserver.submit)
        : undefined;

    const refreshTiming = () => {
      const frame = projectedFrame();
      const evidence = gpuObserver.read(frame);
      renderGpuEvidence(evidence);

      const activeCanvas = host.canvas;
      const submitted =
        activeCanvas instanceof HTMLCanvasElement
          ? activeCanvas.forgeaxFrameProgress?.submitted
          : undefined;
      const cpuMs = submitted?.renderDrawCpuMs;
      if (
        frame &&
        submitted &&
        cpuMs !== undefined &&
        Number.isFinite(cpuMs) &&
        cpuMs >= 0 &&
        (renderer === undefined || renderer.state() === 'alive') &&
        submitted.worldIdentity === frame.worldIdentity &&
        submitted.deviceGeneration === frame.deviceGeneration
      ) {
        writeTimingRow(
          timingRows.cpu,
          {
            frameId: submitted.frameId,
            deviceGeneration: submitted.deviceGeneration,
            worldIdentity: frame.worldIdentity,
            graphGeneration: submitted.graphGeneration ?? null,
          },
          'ready',
          `${cpuMs.toFixed(2)} ms`,
          'CPU 执行单帧渲染的耗时',
        );
      } else {
        const status = !frame ? 'warming-up' : 'unavailable';
        writeTimingRow(timingRows.cpu, null, status, formatTimingStatus(status));
      }
    };

    refreshTiming();
    const timingPoll = doc.defaultView?.setInterval(refreshTiming, 500);
    releases.push(() => {
      if (timingPoll !== undefined) doc.defaultView?.clearInterval(timingPoll);
      stopSubmitted?.();
      gpuObserver.dispose();
    });

    const subscribeToEngineState = () => {
      if (!port) return;
      const onMessage = (event: MessageEvent) => {
        if (event.origin && doc.defaultView && event.origin !== doc.defaultView.location.origin) {
          return;
        }
        const payload = event.data as { channel?: unknown; state?: CourtyardHudState } | undefined;
        if (!payload || payload.channel !== COURTYARD_STATE_CHANNEL || !payload.state) return;
        state = payload.state;
        render();
      };
      port.addEventListener('message', onMessage);
      port.start();
      releases.push(() => port.removeEventListener('message', onMessage));
      send({ kind: 'requestState' });
    };

    subscribeToEngineState();

    // Deterministic global bridge for browser automation & QA scripts.
    const win = doc.defaultView;
    if (win) {
      const bridge: CourtyardWindowBridge = {
        setCamera: (preset, options) => {
          const presetId = parseCameraPresetId(preset);
          if (presetId === undefined) throw new Error(`Unknown camera preset: ${String(preset)}`);
          const instant = options?.instant !== false;
          state = { ...state, activeCamera: presetId, lastPreset: presetId };
          render();
          send({ kind: 'setCamera', presetId, instant });
        },
        setCameraPose: (position, target, fovDeg) => {
          state = { ...state, activeCamera: 'free', cameraPosition: position, cameraTarget: target };
          render();
          send({ kind: 'setCameraPose', position, target, fovDeg });
        },
        setFixturesVisible: (visible) => {
          state = { ...state, fixturesVisible: visible };
          render();
          send({ kind: 'setFixturesVisible', visible });
        },
        toggleFixtures: () => {
          state = { ...state, fixturesVisible: !state.fixturesVisible };
          render();
          send({ kind: 'toggleFixtures' });
        },
        setGyroPaused: (paused) => {
          state = { ...state, gyroPaused: paused };
          render();
          send({ kind: 'setGyroPaused', paused });
        },
        toggleGyroPaused: () => {
          state = { ...state, gyroPaused: !state.gyroPaused };
          render();
          send({ kind: 'toggleGyroPaused' });
        },
        setFogEnabled: (enabled) => {
          state = { ...state, fogEnabled: enabled };
          render();
          send({ kind: 'setFogEnabled', enabled });
        },
        setTimeSpeed: (speed) => {
          state = { ...state, timeSpeed: speed };
          render();
          send({ kind: 'setTimeSpeed', speed });
        },
        setRenderPath: (renderPath) => {
          state = { ...state, renderPath };
          render();
          send({ kind: 'setRenderPath', renderPath });
        },
        setAtlasSettings: (patch) => {
          state = {
            ...state,
            atlas: {
              ...state.atlas,
              ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
              ...(patch.format === undefined ? {} : { format: patch.format }),
              ...(patch.slotResolution === undefined
                ? {}
                : { slotResolution: patch.slotResolution }),
              ...(patch.supersample === undefined ? {} : { supersample: patch.supersample }),
              ...(patch.deferredUsesAtlas === undefined
                ? {}
                : { deferredUsesAtlas: patch.deferredUsesAtlas }),
              ...(patch.debugPreview === undefined ? {} : { debugPreview: patch.debugPreview }),
            },
          };
          render();
          send({ kind: 'setAtlasSettings', ...patch });
        },
        setHeroParams: (patch) => {
          state = { ...state, hero: { ...state.hero, ...patch } };
          render();
          send({ kind: 'setHeroParams', ...patch });
        },
        setLightGroup: (groupId, patch) => {
          const validGroupId = parseLightGroupId(groupId);
          if (!validGroupId) return;
          const safePatch = sanitizeGroupPatch(validGroupId, patch);
          applyOptimisticLightGroup(validGroupId, safePatch);
          render();
          send({ kind: 'setLightGroup', groupId: validGroupId, patch: safePatch });
        },
        getState: () => state,
      };
      win.__lightFunctionDemo = bridge;
      releases.push(() => {
        if (win.__lightFunctionDemo === bridge) {
          delete win.__lightFunctionDemo;
        }
      });
    }

    render();

    return {
      host: ui.host,
      signal: ui.signal,
      resourceUrl: ui.resourceUrl,
      dispose,
    };
  } catch (cause) {
    try {
      dispose();
    } catch (cleanupCause) {
      throw new AggregateError([cause, cleanupCause], 'Courtyard HUD initialization failed');
    }
    throw cause;
  }
}
