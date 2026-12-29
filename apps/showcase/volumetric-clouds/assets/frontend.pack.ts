import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import type { CloudShowcaseCommand, CloudShowcaseState } from './engine.pack.ts';
import {
  CAMERA_PRESETS,
  type CameraPresetId,
  PACKAGE_IDS,
  SKY_PRESETS,
  type SkyPresetId,
} from './shared/presets.ts';

const HUD_CSS = `
  #cloud-hud {
    position: absolute; top: 14px; right: 14px; width: 296px; max-height: calc(100vh - 28px);
    overflow-y: auto; padding: 12px 14px; border-radius: 12px;
    background: rgba(9, 14, 22, 0.76); backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.14); color: #eef3fa;
    font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42); pointer-events: auto; user-select: none;
  }
  #cloud-hud.hidden { display: none; }
  #cloud-hud h1 { margin: 0; font-size: 13px; font-weight: 700; letter-spacing: 0.02em; }
  #cloud-hud .sub { font-size: 10.5px; color: #9ab0c9; margin-top: 2px; }
  #cloud-hud .sec { margin-top: 10px; padding-top: 9px; border-top: 1px solid rgba(255,255,255,0.10); }
  #cloud-hud .sec-title { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #8da6c4; margin-bottom: 6px; font-weight: 600; }
  #cloud-hud .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
  #cloud-hud button {
    padding: 5px 7px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14);
    background: rgba(255,255,255,0.06); color: #e2ecf7; cursor: pointer;
    font: 500 11px/1.25 inherit; text-align: left; transition: background 0.15s, border-color 0.15s;
  }
  #cloud-hud button:hover { background: rgba(255,255,255,0.14); }
  #cloud-hud button.active { background: rgba(246, 179, 82, 0.24); border-color: rgba(246, 179, 82, 0.72); color: #fff6e6; }
  #cloud-hud .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; }
  #cloud-hud .row label { font-size: 11px; color: #cbd8e8; white-space: nowrap; }
  #cloud-hud .row span.val { font: 500 10.5px ui-monospace, Menlo, monospace; color: #ffd996; min-width: 44px; text-align: right; }
  #cloud-hud input[type="range"] { flex: 1; accent-color: #f6b352; height: 4px; cursor: pointer; }
  #cloud-hud .meta { font: 10.5px/1.5 ui-monospace, Menlo, monospace; color: #9db6d2; margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); white-space: pre-line; }
  #cloud-hud-toggle {
    position: absolute; top: 14px; right: 14px; padding: 5px 10px; border-radius: 8px;
    background: rgba(9, 14, 22, 0.72); border: 1px solid rgba(255,255,255,0.16);
    color: #eef3fa; font: 600 11px system-ui, sans-serif; cursor: pointer; pointer-events: auto;
    display: none;
  }
  #cloud-hud-toggle.visible { display: block; }
`;

function bindCanvasDragLook(
  canvas: unknown,
  send: (command: CloudShowcaseCommand) => void,
): (() => void) | null {
  if (!canvas || typeof canvas !== 'object' || !('setPointerCapture' in canvas)) return null;
  const htmlCanvas = canvas as HTMLCanvasElement;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  const onDown = (ev: Event) => {
    const e = ev as PointerEvent;
    if (e.button !== 0) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    htmlCanvas.setPointerCapture?.(e.pointerId);
  };
  const onMove = (ev: Event) => {
    if (!dragging) return;
    const e = ev as PointerEvent;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (dx !== 0 || dy !== 0) send({ type: 'lookDelta', dx, dy });
  };
  const onUp = (ev: Event) => {
    if (!dragging) return;
    const e = ev as PointerEvent;
    dragging = false;
    htmlCanvas.releasePointerCapture?.(e.pointerId);
  };

  htmlCanvas.addEventListener('pointerdown', onDown);
  htmlCanvas.addEventListener('pointermove', onMove);
  htmlCanvas.addEventListener('pointerup', onUp);
  htmlCanvas.addEventListener('pointercancel', onUp);
  return () => {
    htmlCanvas.removeEventListener('pointerdown', onDown);
    htmlCanvas.removeEventListener('pointermove', onMove);
    htmlCanvas.removeEventListener('pointerup', onUp);
    htmlCanvas.removeEventListener('pointercancel', onUp);
  };
}

function createSliderRow(
  doc: Document,
  parent: HTMLElement,
  opts: {
    label: string;
    min: number;
    max: number;
    step: number;
    init: number;
    fmt: (v: number) => string;
    onInput: (v: number) => void;
  },
) {
  const row = doc.createElement('div');
  row.className = 'row';
  const lbl = doc.createElement('label');
  lbl.textContent = opts.label;
  const input = doc.createElement('input');
  input.type = 'range';
  input.min = String(opts.min);
  input.max = String(opts.max);
  input.step = String(opts.step);
  input.value = String(opts.init);
  const val = doc.createElement('span');
  val.className = 'val';
  val.textContent = opts.fmt(opts.init);
  input.addEventListener('input', () => {
    const n = Number(input.value);
    val.textContent = opts.fmt(n);
    opts.onInput(n);
  });
  row.append(lbl, input, val);
  parent.append(row);
  return {
    set(n: number) {
      input.value = String(n);
      val.textContent = opts.fmt(n);
    },
  };
}

function buildSection(doc: Document, title: string): HTMLDivElement {
  const sec = doc.createElement('div');
  sec.className = 'sec';
  const heading = doc.createElement('div');
  heading.className = 'sec-title';
  heading.textContent = title;
  sec.append(heading);
  return sec;
}

export const cloudShowcaseFrontend: Plugin.Object<Record<string, never>> = {
  name: 'volumetric-clouds/frontend',
  inject: ['gameHost'],
  apply(ctx) {
    const host = ctx.gameHost;
    if (!host) throw new Error('volumetric-clouds/frontend requires gameHost');

    ctx.effect(function* () {
      const uiRoot = host.uiRoot;
      const doc = uiRoot?.ownerDocument ?? globalThis.document;
      const port = host.presentationPort ?? host.port;
      const send = (command: CloudShowcaseCommand) => {
        port?.postMessage({ channel: 'cloud-control', command });
      };

      const unbindDrag = bindCanvasDragLook(host.canvas, send);
      if (unbindDrag) yield unbindDrag;

      const style = doc.createElement('style');
      style.textContent = HUD_CSS;
      doc.head?.append(style);
      yield () => style.remove();

      const panel = doc.createElement('div');
      panel.id = 'cloud-hud';

      const reopenBtn = doc.createElement('button');
      reopenBtn.id = 'cloud-hud-toggle';
      reopenBtn.type = 'button';
      reopenBtn.textContent = 'Show Cloud Controls (H)';

      const hideFromQuery =
        new URLSearchParams(globalThis.location?.search ?? '').get('hideUi') === '1';
      let hudVisible = !hideFromQuery;
      let forceHideAll = hideFromQuery;
      const syncHudVisibility = () => {
        panel.classList.toggle('hidden', !hudVisible || forceHideAll);
        reopenBtn.classList.toggle('visible', !hudVisible && !forceHideAll);
      };
      reopenBtn.addEventListener('click', () => {
        hudVisible = true;
        syncHudVisibility();
      });

      const header = doc.createElement('div');
      header.style.cssText =
        'display:flex;align-items:flex-start;justify-content:space-between;gap:8px;';
      const titleBox = doc.createElement('div');
      const h1 = doc.createElement('h1');
      h1.textContent = 'ForgeAX Volumetric Clouds';
      const sub = doc.createElement('div');
      sub.className = 'sub';
      sub.textContent = 'GPU-baked 4-texture · Dual-HG · Multi-Scatter';
      titleBox.append(h1, sub);
      const hideBtn = doc.createElement('button');
      hideBtn.type = 'button';
      hideBtn.textContent = 'Hide (H)';
      hideBtn.style.cssText = 'padding:3px 7px;font-size:10px;text-align:center;';
      hideBtn.addEventListener('click', () => {
        hudVisible = false;
        syncHudVisibility();
      });
      header.append(titleBox, hideBtn);
      panel.append(header);

      const secPreset = buildSection(doc, 'Sky Presets (Keys 1-4)');
      const presetGrid = doc.createElement('div');
      presetGrid.className = 'grid2';
      const presetButtons = new Map<SkyPresetId, HTMLButtonElement>();
      for (let i = 0; i < SKY_PRESETS.length; i++) {
        const p = SKY_PRESETS[i]!;
        const b = doc.createElement('button');
        b.type = 'button';
        b.dataset.cloudPreset = p.id;
        b.textContent = `${i + 1} · ${p.label.replace(' Cumulus', '').replace(' Thin-Sheet', '')}`;
        b.title = p.subtitle;
        b.addEventListener('click', () => send({ type: 'preset', id: p.id }));
        presetButtons.set(p.id, b);
        presetGrid.append(b);
      }
      secPreset.append(presetGrid);
      panel.append(secPreset);

      const secCam = buildSection(doc, 'Camera Views (F1-F5 · Drag + WASD/QE)');
      const camGrid = doc.createElement('div');
      camGrid.className = 'grid2';
      const camButtons = new Map<CameraPresetId, HTMLButtonElement>();
      for (const c of CAMERA_PRESETS) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.dataset.cloudCamera = c.id;
        b.textContent = c.label;
        b.addEventListener('click', () => send({ type: 'camera', id: c.id }));
        camButtons.set(c.id, b);
        camGrid.append(b);
      }
      secCam.append(camGrid);
      panel.append(secCam);

      const secSliders = buildSection(doc, 'Atmosphere & Optics');
      const slSunEl = createSliderRow(doc, secSliders, {
        label: 'Sun Elev',
        min: 2,
        max: 75,
        step: 0.5,
        init: 10.5,
        fmt: (v) => `${v.toFixed(1)}°`,
        onInput: (v) => send({ type: 'sun', elevationDeg: v }),
      });
      const slSunAz = createSliderRow(doc, secSliders, {
        label: 'Sun Azim',
        min: -180,
        max: 180,
        step: 1,
        init: -26,
        fmt: (v) => `${v.toFixed(0)}°`,
        onInput: (v) => send({ type: 'sun', azimuthDeg: v }),
      });
      const slCov = createSliderRow(doc, secSliders, {
        label: 'Coverage',
        min: -0.55,
        max: 0.35,
        step: 0.02,
        init: -0.1,
        fmt: (v) => v.toFixed(2),
        onInput: (v) => send({ type: 'coverage', bias: v }),
      });
      const slWind = createSliderRow(doc, secSliders, {
        label: 'Wind',
        min: 0,
        max: 4,
        step: 0.1,
        init: 1.0,
        fmt: (v) => `${v.toFixed(1)}x`,
        onInput: (v) => send({ type: 'windSpeed', scale: v }),
      });
      const slSamples = createSliderRow(doc, secSliders, {
        label: 'Samples',
        min: 0.6,
        max: 2.2,
        step: 0.1,
        init: 1.8,
        fmt: (v) => `${v.toFixed(1)}x`,
        onInput: (v) => send({ type: 'samples', scale: v }),
      });
      const slAtmoSh = createSliderRow(doc, secSliders, {
        label: 'Atmo Shdw',
        min: 0,
        max: 1,
        step: 0.05,
        init: 0.85,
        fmt: (v) => v.toFixed(2),
        onInput: (v) => send({ type: 'atmoShadow', strength: v }),
      });
      panel.append(secSliders);

      const secFeat = buildSection(doc, 'Engine Pipeline Controls');
      const featGrid = doc.createElement('div');
      featGrid.className = 'grid2';
      const btnShadow = doc.createElement('button');
      btnShadow.type = 'button';
      const btnDetail = doc.createElement('button');
      btnDetail.type = 'button';
      const btnWindPause = doc.createElement('button');
      btnWindPause.type = 'button';
      const btnDiag = doc.createElement('button');
      btnDiag.type = 'button';
      featGrid.append(btnShadow, btnDetail, btnWindPause, btnDiag);
      secFeat.append(featGrid);
      panel.append(secFeat);

      const meta = doc.createElement('div');
      meta.className = 'meta';
      meta.textContent = 'Initializing volumetric cloud pipeline...';
      panel.append(meta);

      let latestState: CloudShowcaseState | undefined;

      btnShadow.addEventListener('click', () => {
        send({ type: 'shadowMode', mode: latestState?.shadowMode === 0 ? 1 : 0 });
      });
      btnDetail.addEventListener('click', () => {
        send({ type: 'detail', enabled: !(latestState?.useDetail ?? true) });
      });
      btnWindPause.addEventListener('click', () => {
        send({ type: 'windPause', paused: !(latestState?.windPaused ?? false) });
      });
      const renderer = host.renderer ?? ('renderer' in host.app ? host.app.renderer : undefined);
      let showTrace = false;
      btnDiag.textContent = 'Trace details';
      btnDiag.addEventListener('click', () => {
        showTrace = !showTrace;
        btnDiag.classList.toggle('active', showTrace);
        if (latestState) renderState(latestState);
      });

      const renderState = (s: CloudShowcaseState) => {
        latestState = s;
        for (const [id, b] of presetButtons) b.classList.toggle('active', id === s.presetId);
        for (const [id, b] of camButtons) b.classList.toggle('active', id === s.cameraId);
        slSunEl.set(s.sunElevationDeg);
        slSunAz.set(s.sunAzimuthDeg);
        slCov.set(s.coverageBias);
        slWind.set(s.windSpeedScale);
        slSamples.set(s.viewSampleCountScale);
        slAtmoSh.set(s.atmosphereShadowStrength);

        btnShadow.textContent = s.shadowMode === 0 ? 'Shadow: Raymarch' : 'Shadow: Beer Map';
        btnShadow.classList.toggle('active', s.shadowMode === 1);
        btnDetail.textContent = s.useDetail ? '3D Detail: ON' : '3D Detail: OFF';
        btnDetail.classList.toggle('active', s.useDetail);
        btnWindPause.textContent = s.windPaused ? 'Wind: Paused' : 'Wind: Live';
        btnWindPause.classList.toggle('active', !s.windPaused);
        const views = renderer?.inspect({ fields: ['cloudLayer'] }).cloudLayer;
        const view = Object.values(views ?? {}).find(v => v.materialGuid === s.materialGuid &&
          v.materialValues.useDetail === s.useDetail && s.textureGuids.every(guid => v.textures.some(t => t.guid === guid)));
        meta.dataset.material = view?.materialGuid ?? '';
        meta.dataset.viewFrame = view ? String(view.frame) : '';
        meta.textContent = [
          `Alt: ${s.cameraPos[1]} m  Yaw: ${s.cameraYawDeg}°  Pitch: ${s.cameraPitchDeg}°`,
          view ? `${view.path} · view ${view.viewId} #${view.frame} · ${view.traceSize.join('×')}`
            : renderer ? 'Waiting for matching cloud view' : 'Renderer inspection unavailable',
          ...(showTrace && view ? [
            `View samples ≤ ${view.sampleCountMax} · shadow ≤ ${view.shadowSampleCountMax}`,
            `History: ${view.historyUsed ? 'reused' : 'new'} · ${view.resetReasons.join(', ')}`,
            `Textures: ${view.textures.map(texture => texture.id).join(', ')}`,
            view.rasterReason ?? '',
          ] : []),
        ].join('\n');
      };

      const onKey = (e: KeyboardEvent) => {
        if (e.code === 'KeyH') {
          hudVisible = !hudVisible;
          syncHudVisibility();
        }
      };
      globalThis.window?.addEventListener('keydown', onKey);
      yield () => globalThis.window?.removeEventListener('keydown', onKey);

      if (port) {
        const onMsg = (event: MessageEvent) => {
          const data = event.data as {
            channel?: string;
            state?: CloudShowcaseState;
            visible?: boolean;
          } | null;
          if (data?.channel === 'cloud-state' && data.state) {
            renderState(data.state);
          } else if (data?.channel === 'cloud-hud-visibility' && typeof data.visible === 'boolean') {
            hudVisible = data.visible;
            forceHideAll = !data.visible;
            syncHudVisibility();
          }
        };
        port.addEventListener?.('message', onMsg);
        port.start?.();
        yield () => port.removeEventListener?.('message', onMsg);
      }

      if (uiRoot) {
        uiRoot.append(panel, reopenBtn);
        yield () => {
          panel.remove();
          reopenBtn.remove();
        };
      }
      syncHudVisibility();
      send({ type: 'requestState' });
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.frontend,
  build: () =>
    ok({
      'plugin/frontend': {
        kind: 'plugin',
        module: { specifier: './frontend.pack.ts', export: 'cloudShowcaseFrontend' },
        config: {},
      },
    }),
});
