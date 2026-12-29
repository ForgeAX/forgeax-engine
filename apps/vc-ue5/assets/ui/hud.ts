import { subscribeBrowserFrameCompleted } from '@forgeax/engine/app';
import type { Plugin } from '@forgeax/engine/plugin';
import { mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import { summarizeSkyGpuPassTiming, type GpuPassTimingObservation } from '@forgeax/engine/render';
import {
  VC_UE_CHANNEL,
  type CloudDemoStateSnapshot,
} from '@forgeax-assets/ue-volumetric-clouds/demo/engine';
import { CLOUD_PRESETS } from '@forgeax-assets/ue-volumetric-clouds/demo/presets';
import { createEditor } from './editor.ts';

type Config = {
  readonly hud: string;
  readonly viewpoints: Record<string, string>;
  readonly thumbnails: Record<string, string>;
};
export const frontend: Plugin.Object<Config> = {
  name: 'vc-ue5/hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const { assets, gameHost } = ctx;
    const root = gameHost?.uiRoot;
    if (!assets || !gameHost || !root) throw Error('Missing UI host');
    const port = gameHost.presentationPort ?? gameHost.port;
    if (!port) throw Error('Missing CloudDemo message port');
    await ctx.effect(async function* () {
      const decoder = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => decoder.dispose();
      const loaded = (await assets.load(config.hud, uiAssetContribution.kind)).unwrap();
      yield () => assets.release(loaded).unwrap();
      let action = (_key: string) => {};
      const mounted = mountUi(assets.read(loaded).unwrap(), {
        root,
        layer: 50,
        onAction: (key) => action(key),
      });
      if (!mounted.ok) throw mounted.error;
      const ui = mounted.value;
      yield () => ui.dispose();
      const shadow = ui.host.shadowRoot!;
      const doc = root.ownerDocument,
        win = doc.defaultView!;
      const canvas = doc.querySelector('canvas')!;
      const part = <T extends HTMLElement = HTMLElement>(key: string) =>
        shadow.querySelector<T>('[data-ui-part="' + key + '"]')!;
      const text = (key: string, value: string) => {
        const e = part(key);
        if (e.textContent !== value) e.textContent = value;
      };
      const pressed = (e: HTMLElement, on: boolean) => e.setAttribute('aria-pressed', String(on));
      const post = (payload: Record<string, unknown>) =>
        port.postMessage({ channel: VC_UE_CHANNEL, ...payload });
      const command = (action: string, extra: Record<string, unknown> = {}) =>
        post({ action, ...extra });
      const blur = () => {
        (shadow.activeElement as HTMLElement | null)?.blur();
      };
      const editor = createEditor(shadow, post, config.thumbnails);
      const slider = part<HTMLInputElement>('time-slider');
      const panel = part('workbench-panel');
      let state: CloudDemoStateSnapshot | undefined;
      let lastTier = 2,
        collapsed = false,
        playing = false,
        speed = 1,
        lastPlay = 0;
      const setPlayback = (on: boolean) => {
        playing = on;
        lastPlay = performance.now();
        pressed(part('time-play-btn'), on);
        text('time-play-btn', on ? '暂停' : '自动播放');
      };
      const sample: number[] = [];
      const resetSample = () => {
        sample.length = 0;
        for (const k of ['cloud-main', 'cloud-total-ms', 'cloud-p50', 'cloud-budget']) text(k, '—');
      };
      const choices = part('scene-controls');
      const selectView = (name: string) => {
        for (const btn of choices.querySelectorAll('button'))
          pressed(btn, btn.dataset.view === name);
      };
      for (const [key, label] of Object.entries(config.viewpoints)) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.dataset.view = key;
        b.onclick = () => {
          resetSample();
          command('viewpoint', { key });
          selectView(key);
          blur();
        };
        choices.append(b);
      }
      selectView('wall');
      for (const spec of CLOUD_PRESETS) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.dataset.uiPart = 'preset-btn-' + spec.index;
        b.textContent = spec.code;
        b.title = spec.title;
        b.onclick = () => {
          command('select-preset', { index: spec.index });
          blur();
        };
        part('presets').append(b);
      }
      function release() {
        if (doc.pointerLockElement === canvas) doc.exitPointerLock();
      }
      async function lock() {
        if (doc.pointerLockElement) return;
        try {
          await canvas.requestPointerLock();
        } catch {
          text('cloud-status', '暂时无法锁定鼠标，可按住右键拖动。');
        }
      }
      action = (key) => {
        blur();
        if (key.startsWith('tab-')) {
          editor.switchTab(key.slice(4));
          return;
        }
        if (key.startsWith('tod-')) {
          resetSample();
          setPlayback(false);
          command('select-time-preset', { index: Number(key.slice(4)) });
          return;
        }
        if (key.startsWith('speed-')) {
          speed = Number(key.slice(6));
          for (const n of [0.5, 1, 2, 4]) pressed(part('time-speed-' + n), n === speed);
          return;
        }
        switch (key) {
          case 'toggle-time-play':
            setPlayback(!playing);
            return;
          case 'toggle-hud-collapse':
            collapsed = !collapsed;
            panel.hidden = collapsed;
            text('hud-collapse-toggle', collapsed ? '展开细节' : '收起细节');
            part('hud-collapse-toggle').setAttribute('aria-expanded', String(!collapsed));
            if (!collapsed) command('read-details');
            return;
          case 'toggle-layer-enabled':
            command('select-preset', { index: state?.preset.cloudEnabled ? 5 : lastTier });
            return;
          case 'cloud-reset':
            setPlayback(false);
            if (state?.cloudShapeLocked) command('toggle-cloud-lock');
            command('reset-detail');
            command('select-time-preset', { index: 1 });
            command('select-preset', { index: 2 });
            return;
          case 'reset-camera':
            selectView('wall');
            break;
        }
        command(key);
      };
      slider.oninput = () => {
        setPlayback(false);
        command('set-time', { hour: slider.valueAsNumber });
      };
      slider.onchange = blur;
      const stop = new AbortController(),
        signal = stop.signal;
      let right = false;
      canvas.addEventListener(
        'mousedown',
        (e) => {
          blur();
          right = e.button === 2;
        },
        { signal },
      );
      canvas.addEventListener(
        'click',
        (e) => {
          if (e.button === 0) void lock();
        },
        { signal },
      );
      canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
      win.addEventListener(
        'mouseup',
        (e) => {
          if (e.button === 2) right = false;
        },
        { signal },
      );
      win.addEventListener(
        'mousemove',
        (e) => {
          if (!(e.buttons & 2)) right = false;
          if ((right || doc.pointerLockElement === canvas) && (e.movementX || e.movementY)) {
            command('mouse-delta', { dx: e.movementX, dy: e.movementY });
          }
        },
        { signal },
      );
      canvas.addEventListener(
        'wheel',
        (e) => {
          if (e.deltaY) command('wheel', { steps: e.deltaY < 0 ? 1 : -1 });
        },
        { signal, passive: true },
      );
      win.addEventListener(
        'blur',
        () => {
          right = false;
          release();
        },
        { signal },
      );
      doc.addEventListener(
        'pointerlockchange',
        () => command('set-mouse-lock', { locked: doc.pointerLockElement === canvas }),
        { signal },
      );
      win.addEventListener(
        'keydown',
        (e) => {
          if (e.repeat || e.composedPath().includes(panel)) return;
          if (e.code === 'Escape') release();
          if (e.code === 'Tab') {
            e.preventDefault();
            if (doc.pointerLockElement === canvas) release();
            else void lock();
          }
          if (e.composedPath().includes(choices)) return;
          if (e.code === 'KeyR') {
            selectView('wall');
          }
          if (e.code === 'KeyG')
            part<HTMLDetailsElement>('gpu-info').open = !part<HTMLDetailsElement>('gpu-info').open;
        },
        { signal },
      );
      yield () => {
        stop.abort();
        release();
      };
      let lastFrame = -1;
      const ms = (v: number) => v.toFixed(2) + ' ms';
      function timing(t: GpuPassTimingObservation | undefined) {
        if (!t || !('frame' in t)) {
          for (const k of ['cloud-main', 'cloud-total-ms']) text(k, '—');
          return;
        }
        const frame = t.frame;
        if (frame.frameId === lastFrame) return;
        lastFrame = frame.frameId;
        const groups = summarizeSkyGpuPassTiming(frame);
        const main = groups.mainCloud;
        text('cloud-main', main.status === 'ready' ? ms(main.milliseconds) : '—');
        text(
          'cloud-total-ms',
          groups.cloud.status === 'ready' ? ms(groups.cloud.milliseconds) : '—',
        );
        if (main.status === 'ready') {
          sample.push(main.milliseconds);
          if (sample.length > 120) sample.shift();
          const sorted = sample.slice().sort((a, b) => a - b);
          text('cloud-p50', ms(sorted[Math.ceil(sorted.length * 0.5) - 1]));
          text('cloud-budget', ms(sorted[Math.ceil(sorted.length * 0.95) - 1]));
        }
        if (part<HTMLDetailsElement>('gpu-info').open) {
          const lines = ['#' + frame.frameId + ' · ' + sample.length + ' 个有效样本'];
          for (const [key, label] of [
            ['cloud-layer-trace', '追踪'],
            ['cloud-layer-transport', '重建'],
            ['cloud-layer-resolve', '合成'],
            ['water-slw-inner-color', '水面'],
            ['water-underwater-post', '水下'],
          ]) {
            const p = frame.passes.find((p) => p.passName === key);
            if (p)
              lines.push(
                label +
                  '  ' +
                  (p.status === 'measured' && p.durationNanoseconds > 0
                    ? ms(p.durationNanoseconds / 1e6)
                    : '—'),
              );
          }
          text('timings', lines.join('\n') + '\nGPU 时间区间可能重叠');
        }
      }
      function render(s: CloudDemoStateSnapshot) {
        if (state?.cameraMode === 'free-fly' && s.cameraMode !== 'free-fly') release();
        if (state?.activePresetIndex !== s.activePresetIndex) {
          resetSample();
          if (s.preset.cloudEnabled) lastTier = s.activePresetIndex;
          for (const spec of CLOUD_PRESETS)
            pressed(part('preset-btn-' + spec.index), spec.index === s.activePresetIndex);
        }
        state = s;
        ui.host.hidden = !s.hudVisible;
        if (!s.hudVisible) {
          blur();
          return;
        }
        part('frame-interval-row').hidden = !s.statUnitEnabled;
        if (shadow.activeElement !== slider) slider.value = String(s.timeOfDay);
        text('tier', s.preset.code + ' · ' + s.preset.screenPercentage + '%');
        text('speed', s.cameraMode === 'free-fly' ? s.flySpeedMps.toFixed(1) + ' m/s' : '环绕');
        text('active-time-badge', s.formattedTime + ' ' + s.activeSkyLighting.shortName);
        text(
          'time-header-text',
          '昼夜时间 ' + s.formattedTime + ' · ' + s.activeSkyLighting.cloudTypeName,
        );
        text('cloud-lock-btn', s.cloudShapeLocked ? '[L] 云形锁定' : '[L] 云形联动');
        pressed(part('cloud-lock-btn'), s.cloudShapeLocked);
        pressed(part('route'), s.cameraMode === 'figure8');
        for (let i = 0; i < 5; i++) pressed(part('tod-btn-' + i), i === s.nearestTimePresetIndex);
        text('layer-enabled', s.preset.cloudEnabled ? '云层：可见' : '云层：关闭');
        pressed(part('layer-enabled'), s.preset.cloudEnabled);
        if (!collapsed && !playing) command('read-details');
      }
      const receive = ({ data }: MessageEvent) => {
        if (data?.channel !== VC_UE_CHANNEL) return;
        if (data.type === 'state') render(data.state);
        if (data.type === 'details') editor.render(data.state);
        if (data.type === 'timing') timing(data.timings);
      };
      port.addEventListener?.('message', receive);
      port.start?.();
      command('request-state');
      yield () => port.removeEventListener?.('message', receive);
      let count = 0,
        lastCount = 0,
        last = performance.now(),
        lastRequest = 0;
      const unsubscribe = subscribeBrowserFrameCompleted(canvas, (frame) => {
        if (frame.presentation !== 'ready' || !state) return;
        const now = performance.now();
        count++;
        if (playing && now - lastPlay >= 50) {
          const dt = Math.min(0.25, (now - lastPlay) / 1000);
          lastPlay = now;
          command('set-time', { hour: (state.timeOfDay + dt * 0.25 * speed) % 24 });
        }
        if (!state.hudVisible) return;
        if (now - lastRequest >= 100) {
          lastRequest = now;
          command('read-timing');
          if (playing && !collapsed) command('read-details');
        }
        if (now - last >= 500) {
          text('output-size', canvas.width + ' × ' + canvas.height);
          text('frame', String(count));
          text('frame-interval', ms((now - last) / (count - lastCount)));
          text('fps', (((count - lastCount) * 1000) / (now - last)).toFixed(1));
          lastCount = count;
          last = now;
          if (!collapsed && !playing) command('read-details');
        }
      });
      yield unsubscribe;
    });
  },
};
