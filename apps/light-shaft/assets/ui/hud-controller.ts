import type { GameHost } from '@forgeax/engine/app';
import { mountUi, type UiAsset } from '@forgeax/engine/ui';
import {
  COMMAND_CHANNEL, STATE_CHANNEL, clamp, isAntialiasMode, isPreset,
  type AntialiasMode, type DemoCommand, type DemoStateSnapshot,
  type LightShaftInspection, type ScaleScenarioId, type Vec3,
} from '../systems/protocol.ts';

const color = (v: Vec3) => 'rgb(' + v.map(n => Math.round(n * 255)).join(',') + ')';

const consumerLabels: Record<string, string> = {
  atmosphere: '大气散射', analyticFog: '高度雾', volumetricFog: '体积雾',
};
const aaLabels: Record<AntialiasMode, string> = {
  taa: '主TAA',
  'temporal-upscaler': '主时域超分',
  fxaa: 'FXAA',
  msaa: '4xMSAA',
  none: '无AA',
};
const skipReasons: Record<string, string> = {
  disabled: '已关闭',
  'no-scattering-consumer': '无散射消费者 (0-Pass 裁剪)',
  'profile-disabled': '画质总开关已关闭',
  'post-disabled': '后处理已关闭',
  'direct-output': '直出模式跳过',
  'unsupported-view': '当前视图跳过',
  'no-eligible-light': '无有效方向光',
  'behind-camera': '太阳在相机后方',
};
const gpuStatuses: Record<string, string> = {
  'warming up': '预热中',
  'no measured passes': '暂无已测 Pass',
  'gpu-timing-not-enabled': '未启用 GPU 计时',
  unavailable: '暂不可用',
  'observation failed': '观测读取失败',
  'inspection unavailable': '检查不可用',
  partial: '部分',
  complete: '完整',
};

function stageStatus(status?: string) {
  return status === 'active' ? '运行中' : status === 'skipped' ? '已跳过' : '—';
}

function stageLines(stage?: LightShaftInspection['occlusion'] | LightShaftInspection['bloom']) {
  if (!stage) return '遥测暂不可用';
  const { extent, format, passNames, skipReason } = stage;
  const size = extent.width + ' × ' + extent.height;
  const lines = [[format, size, `${passNames.length} Pass`].join(' · ')];
  if ('consumers' in stage) {
    const list = Object.entries(stage.consumers).filter(([, on]) => on)
      .map(([name]) => consumerLabels[name] ?? name);
    lines.push(list.join(' · ') || '无活跃消费者');
  } else {
    lines.push(`${stage.activeLightCount} 盏光 · ${stage.exposureSource === 'auto' ? '自动曝光' : '手动曝光'}`);
  }
  if (skipReason) lines.push(skipReasons[skipReason] ?? skipReason);
  return lines.join('\n');
}

export function createLightShaftHud(asset: UiAsset, host: GameHost) {
  const root = host.uiRoot;
  const port = host.presentationPort ?? host.port;
  if (!root || !port) throw new Error('光轴界面需要 UI 根节点和消息端口');
  const mounted = mountUi(asset, { root, layer: 50 });
  if (!mounted.ok) throw mounted.error;
  const ui = mounted.value;
  const shadow = ui.host.shadowRoot;
  if (!shadow) {
    ui.dispose();
    throw new Error('光轴界面需要 Shadow DOM 根节点');
  }
  const find = (id: string) => shadow.querySelector<HTMLElement>('#' + id)!;
  const text = (id: string, value: string) => {
    const target = find(id);
    if (target.textContent !== value) target.textContent = value;
  };
  const buttons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button[data-ui-action]'));
  const inputs = Array.from(shadow.querySelectorAll<HTMLInputElement>('input[data-ui-setting]'));
  const statsPanel = shadow.querySelector<HTMLDetailsElement>('details.panel.stats');
  const passesPanel = shadow.querySelector<HTMLDetailsElement>('details.passes');
  const send = (cmd: DemoCommand) => port.postMessage({ channel: COMMAND_CHANNEL, ...cmd });
  const win = root.ownerDocument.defaultView;
  let state: DemoStateSnapshot;
  let comparing = false;

  const attachExtendedBridge = () => {
    const bridge = win?.__lightShaftDemo;
    if (!bridge) return;
    bridge.setAntialiasMode ??= (mode: AntialiasMode) => send({ kind: 'setAntialiasMode', mode });
    bridge.setRenderScale ??= (scale: number) => send({ kind: 'setRenderScale', scale });
    bridge.setScaleScenario ??= (scenario: ScaleScenarioId) =>
      send({ kind: 'setScaleScenario', scenario });
  };

  const syncGpuPanelOpen = () => {
    const open = (statsPanel?.open ?? true) && (passesPanel?.open ?? true);
    send({ kind: 'setGpuPanelOpen', open });
  };
  statsPanel?.addEventListener('toggle', syncGpuPanelOpen);
  passesPanel?.addEventListener('toggle', syncGpuPanelOpen);

  function isButtonActive(id: string): boolean {
    if (id === state.scene || id === String(state.preset)) return true;
    if (id === 'breathing') return state.breathingEnabled;
    if (id === 'compare') return state.abCompareHidden;
    return id.startsWith('aa:') && id.slice(3) === state.antialiasMode;
  }

  function renderButtons() {
    for (const button of buttons) {
      const id = button.dataset.uiAction!;
      const on = isButtonActive(id);
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
      if (id === 'path') button.textContent = state.renderPath === 'forward' ? '前向' : '延迟';
      if (id === 'mode') button.textContent = state.exposureMode === 'auto' ? '自动曝光' : '手动曝光';
    }
  }

  function readInputSetting(groups: Record<string, object>, group: string, key: string) {
    if (group === 'manualExposure') return state.manualExposure;
    if (group === 'renderScale') return state.renderScale;
    if (group === 'cameraTaaEnabled') return state.cameraTaaEnabled;
    return Reflect.get(groups[group], key);
  }

  function renderInputs() {
    const groups: Record<string, object> = {
      params: state.params,
      profile: state.profile,
      sun: state.sun,
      consumers: state.consumers,
      tint: state.params.bloomTint,
      override: state.params.lightShaftOverrideDirection,
    };
    for (const input of inputs) {
      const [group, key] = input.dataset.uiSetting!.split('.');
      const value = readInputSetting(groups, group!, key!);
      if (input.type === 'checkbox') {
        input.checked = Boolean(value);
      } else if (input.type === 'number') {
        if (!input.matches(':focus')) input.value = String(Number(Number(value).toFixed(3)));
      } else {
        if (!input.matches(':active')) input.value = String(value);
        const out = input.parentElement?.querySelector('output');
        if (out) out.textContent = String(Number(Number(value).toFixed(2)));
      }
    }
  }

  function formatDeviceBadge(backend: string | null, renderPath: string): string {
    const backendLabel = backend === 'webgpu' ? 'WebGPU' : backend === 'wgpu-webgl2' ? 'WebGL2' : backend;
    const aaBase = aaLabels[state.antialiasMode] ?? state.antialiasMode;
    const aaText = aaBase + (state.renderScale < 0.999 ? ` ${Math.round(state.renderScale * 100)}%` : '');
    return [
      backendLabel,
      renderPath === 'deferred' ? '延迟' : '前向',
      aaText,
      state.abCompareHidden ? 'B · 隐藏光轴' : 'A · 实时',
    ].filter(Boolean).join(' · ');
  }

  function renderGpuReadout() {
    const { lightShafts: ls, gpu, passCount } = state.telemetry;
    const shareSuffix = gpu.sharePercent == null ? '' : ' · ' + gpu.sharePercent.toFixed(1) + '%';
    text('total', gpu.lightShaftMs == null ? '—' : gpu.lightShaftMs.toFixed(3) + ' ms' + shareSuffix);
    const partialSuffix = gpu.status === 'partial' ? ' (部分)' : '';
    text('frame', gpu.frameGpuMs == null
      ? gpuStatuses[gpu.status] ?? '暂不可用'
      : '帧 GPU · ' + gpu.frameGpuMs.toFixed(2) + ' ms' + partialSuffix);
    text('memory', ls?.estimatedTransientBytes == null
      ? ''
      : (ls.estimatedTransientBytes / 1e6).toFixed(2) + ' MB 瞬态 · ' + passCount + ' 光轴 Pass');
    const passes = gpu.passes.length
      ? gpu.passes
      : [...(ls?.occlusion.passNames ?? []), ...(ls?.bloom.passNames ?? [])].map(name => ({ name, ms: null }));
    const lines = passes
      .map(({ name, ms }) => name.replace(/^light-shaft-/, '').padEnd(24) + (ms == null ? '—' : ms.toFixed(3)))
      .join('\n');
    text('passList', lines || (gpu.lightShaftMs === 0 ? '无光轴 Pass' : '暂无计时样本'));
  }

  function render() {
    find('hud').hidden = !state.hudVisible;
    if (!state.hudVisible) return;
    renderButtons();
    renderInputs();
    find('preview').style.backgroundColor = color(state.params.bloomTint);
    const { fps, backend, renderPath, lightShafts: ls } = state.telemetry;
    text('fps', fps == null ? '等待帧率' : fps.toFixed(1) + ' FPS');
    text('scene', (state.scene === 'alpine' ? '雪山针叶岭' : '玻璃中庭') + ' · 预设 ' + state.preset);
    text('device', formatDeviceBadge(backend, renderPath));
    find('error').hidden = !state.error;
    text('error', state.error ?? '');
    text('occStatus', stageStatus(ls?.occlusion.status));
    text('occ', stageLines(ls?.occlusion));
    text('bloomStatus', stageStatus(ls?.bloom.status));
    text('bloom', stageLines(ls?.bloom));
    renderGpuReadout();
  }

  const focusCanvas = () => {
    const canvas = host.canvas;
    if (canvas && 'focus' in canvas) canvas.focus({ preventScroll: true });
  };
  const release = () => {
    if (comparing) send({ kind: 'setAbCompareHidden', hidden: false });
    comparing = false;
  };
  for (const button of buttons) {
    const action = button.dataset.uiAction!;
    if (action === 'compare') {
      button.addEventListener('pointerdown', e => {
        button.setPointerCapture(e.pointerId);
        comparing = true;
        send({ kind: 'setAbCompareHidden', hidden: true });
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        button.addEventListener(type, release);
      }
    }
    button.addEventListener('click', () => {
      focusCanvas();
      const id = Number(action);
      if (isPreset(id)) send({ kind: 'setPreset', id, instant: false });
      else if (action === 'alpine' || action === 'atrium') send({ kind: 'setScene', scene: action });
      else if (action === 'hide') send({ kind: 'setHudVisible', visible: false });
      else if (action === 'breathing') send({ kind: 'setBreathing', enabled: !state.breathingEnabled });
      else if (action === 'path') send({ kind: 'setRenderPath', path: state.renderPath === 'forward' ? 'deferred' : 'forward' });
      else if (action === 'mode') send({ kind: 'setExposureMode', mode: state.exposureMode === 'auto' ? 'manual' : 'auto' });
      else if (action === 'resetOverride') send({ kind: 'setParams', patch: { lightShaftOverrideDirection: [0, 0, 0] } });
      else if (action.startsWith('aa:')) {
        const mode = action.slice(3);
        if (isAntialiasMode(mode)) send({ kind: 'setAntialiasMode', mode });
      } else if (action.startsWith('scenario:')) {
        const scenario = action.slice(9) as ScaleScenarioId;
        send({ kind: 'setScaleScenario', scenario });
      }
    });
  }
  for (const input of inputs) {
    const [group, key] = input.dataset.uiSetting!.split('.');
    input.addEventListener('input', () => {
      const value = input.type === 'checkbox' ? input.checked : input.valueAsNumber;
      if (input.type !== 'checkbox' && !Number.isFinite(Number(value))) return;
      const patch = { [key!]: value };
      switch (group) {
        case 'params': send({ kind: 'setParams', patch }); break;
        case 'consumers': send({ kind: 'setConsumers', patch }); break;
        case 'profile': send({ kind: 'setProfile', patch }); break;
        case 'sun': send({ kind: 'setSun', patch }); break;
        case 'cameraTaaEnabled': send({ kind: 'setCameraTaa', enabled: Boolean(value) }); break;
        case 'renderScale': send({ kind: 'setRenderScale', scale: Number(value) }); break;
        case 'manualExposure': send({ kind: 'setExposureMode', mode: 'manual', manualExposure: Number(value) }); break;
        case 'tint': {
          const tint: Vec3 = [...state.params.bloomTint];
          tint[Number(key)] = Number(value);
          send({ kind: 'setParams', patch: { bloomTint: tint } });
          break;
        }
        case 'override': {
          const vec: Vec3 = [...state.params.lightShaftOverrideDirection];
          vec[Number(key)] = clamp(Number(value), -1, 1);
          send({ kind: 'setParams', patch: { lightShaftOverrideDirection: vec } });
          break;
        }
      }
    });
    if (input.type !== 'number') {
      input.addEventListener('change', focusCanvas);
    }
  }
  const onMessage = (event: MessageEvent) => {
    if (event.data?.channel !== STATE_CHANNEL || !event.data.state) return;
    attachExtendedBridge();
    state = event.data.state;
    render();
  };
  win?.addEventListener('blur', release);
  port.addEventListener('message', onMessage);
  port.start();
  attachExtendedBridge();
  syncGpuPanelOpen();
  send({ kind: 'requestState' });
  return {
    dispose() {
      release();
      statsPanel?.removeEventListener('toggle', syncGpuPanelOpen);
      passesPanel?.removeEventListener('toggle', syncGpuPanelOpen);
      win?.removeEventListener('blur', release);
      port.removeEventListener('message', onMessage);
      ui.dispose();
    },
  };
}
