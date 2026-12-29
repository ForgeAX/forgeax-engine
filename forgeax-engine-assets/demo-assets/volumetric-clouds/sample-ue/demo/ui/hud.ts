import type { Plugin } from '@forgeax/engine/plugin';
import { mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import { detailById, type DetailState } from '../details.ts';
import { type CloudDemoStateSnapshot, VC_UE_CHANNEL } from '../game.ts';
import { CLOUD_PRESETS } from '../presets.ts';
import { createDetails } from './details-panel.ts';
import { type LiveGpuTelemetry, monitorFrames, timingText } from './timing.ts';

export const frontend: Plugin.Object<{
  readonly hud: string;
  readonly title?: string;
  readonly routeLabel?: string;
  readonly viewpoints?: Record<string, string>;
  readonly fixture?: boolean;
}> = {
  name: 'vc-ue/hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const { assets, gameHost } = ctx;
    const root = gameHost?.uiRoot;
    if (!assets || !root) throw new Error('HUD requires uiRoot and assets.');
    const port = gameHost.presentationPort ?? gameHost.port;

    await ctx.effect(async function* () {
      const decoder = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => decoder.dispose();

      const loaded = (await assets.load(config.hud, uiAssetContribution.kind)).unwrap();
      yield () => assets.release(loaded).unwrap();

      let onActionHandler = (_action: string, _event: Event) => {};
      const mounted = mountUi(assets.read(loaded).unwrap(), {
        root,
        layer: 50,
        onAction: (action, event) => onActionHandler(action, event),
      });
      if (!mounted.ok) throw mounted.error;
      const ui = mounted.value;
      yield () => ui.dispose();

      const part = <T extends HTMLElement = HTMLElement>(key: string): T | null =>
        ui.host.shadowRoot?.querySelector<T>(`[data-ui-part="${key}"]`) ?? null;

      const doc = root.ownerDocument;
      const win = doc.defaultView;

      const autoBanner = part('auto-banner');
      const autoBannerText = part('auto-banner-text');
      const overlay = part('overlay');
      const editor = part('details');
      const presetList = part('preset-list');
      const detailStatus = part('detail-line-status');
      if (!overlay || !editor || !presetList || !detailStatus) {
        throw Error('The CloudDemo HUD is missing its controls or details panel.');
      }
      const fpsText = part('fps-text');
      const frameMsText = part('frame-ms-text');
      const cameraModeText = part('camera-mode-text');
      const timeHeaderText = part('time-header-text');
      const cloudLockBtn = part<HTMLButtonElement>('cloud-lock-btn');
      const timeSlider = part<HTMLInputElement>('time-slider');
      const todBtns = [0, 1, 2, 3, 4].map((i) => part<HTMLButtonElement>(`tod-btn-${i}`));
      const presetBtns = CLOUD_PRESETS.map((spec) => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'preset-btn';
        button.dataset.uiPart = `preset-btn-${spec.index}`;
        button.dataset.uiAction = `preset-${spec.index}`;
        const title = doc.createElement('div');
        title.className = 'preset-title';
        title.textContent = `[${spec.index}] ${spec.title}`;
        const summary = doc.createElement('div');
        summary.className = 'preset-sub';
        const material = spec.useOptimizedMaterial ? '优化实例' : '基准实例';
        summary.textContent = [
          spec.cloudEnabled ? material : '关闭云层',
          `${spec.screenPercentage}% TSR`,
          `sg=${spec.scalabilityLevel}`,
          spec.cloudEnabled ? `追踪上限 ${spec.tracingMaxDistanceKm} km` : '无云基线',
        ].join('  |  ');
        button.append(title, summary);
        presetList.append(button);
        return button;
      });
      const cameraToggleBtn = part<HTMLButtonElement>('camera-toggle-btn');
      const statGpuBtn = part<HTMLButtonElement>('stat-gpu-btn');
      const statUnitBtn = part<HTMLButtonElement>('stat-unit-btn');
      const mouseLockBtn = part<HTMLButtonElement>('mouse-lock-btn');
      const detailLine1 = part('detail-line-1');
      const detailLine2 = part('detail-line-2');
      const detailLine3 = part('detail-line-3');
      const detailLineShape = part('detail-line-shape');
      const statGpuCard = part('stat-gpu-card');
      const statGpuBody = part('stat-gpu-body');
      const passList = doc.createElement('details');
      const passCount = doc.createElement('summary');
      const passRows = doc.createElement('div');
      passList.hidden = true;
      passCount.style.cursor = 'pointer';
      passCount.style.pointerEvents = 'auto';
      passRows.className = 'stat-body';
      passRows.style.maxHeight = '35vh';
      passRows.style.overflow = 'auto';
      passRows.style.pointerEvents = 'auto';
      passList.append(passCount, passRows);
      statGpuCard?.append(passList);
      const statUnitCard = part('stat-unit-card');
      const statUnitBody = part('stat-unit-body');

      let latestState: CloudDemoStateSnapshot | undefined;
      const post = (payload: Record<string, unknown>) => {
        port?.postMessage({ channel: VC_UE_CHANNEL, ...payload });
      };

      const title = part('title');
      if (title && config.title) title.textContent = config.title;
      const routeLabel = config.routeLabel ?? '8字绕墙';
      const views = part('scene-controls');
      if (views && (config.viewpoints || config.fixture)) {
        views.hidden = false;
        const addView = (label: string, action: Record<string, unknown>) => {
          const button = doc.createElement('button');
          button.className = 'action-btn flex-1';
          button.type = 'button';
          button.textContent = label;
          button.onclick = () => {
            post(action);
            blurFocus();
          };
          views.append(button);
        };
        for (const [key, label] of Object.entries(config.viewpoints ?? {}))
          addView(label, { action: 'viewpoint', key });
        if (config.fixture) addView('[O] 遮挡物', { action: 'toggle-fixture' });
      }
      const updateDetails = createDetails(overlay, post);

      const blurFocus = () => {
        const active = ui.host.shadowRoot?.activeElement as HTMLElement | null;
        if (active && typeof active.blur === 'function') active.blur();
      };

      const canvas = doc.querySelector('canvas');
      const releaseMouse = () => {
        if (canvas && doc.pointerLockElement === canvas) doc.exitPointerLock();
      };
      const lockMouse = async () => {
        if (!canvas || doc.pointerLockElement) return;
        try {
          await canvas.requestPointerLock();
        } catch {
          // Browsers may refuse immediate re-lock after Esc. RMB drag stays available.
          if (mouseLockBtn) mouseLockBtn.textContent = '请按住右键拖动';
        }
      };

      onActionHandler = (action) => {
        if (action.startsWith('preset-')) {
          post({ action: 'select-preset', index: Number(action.slice('preset-'.length)) });
          blurFocus();
          return;
        }
        if (action.startsWith('tod-')) {
          post({ action: 'select-time-preset', index: Number(action.slice('tod-'.length)) });
          blurFocus();
          return;
        }
        if (action === 'toggle-mouse-lock') {
          if (doc.pointerLockElement === canvas) releaseMouse();
          else void lockMouse();
          blurFocus();
          return;
        }
        post({ action });
        blurFocus();
      };

      if (timeSlider) {
        const onSliderInput = () => {
          post({ action: 'set-time', hour: Number(timeSlider.value) });
        };
        timeSlider.addEventListener('input', onSliderInput);
        timeSlider.onchange = blurFocus;
        yield () => timeSlider.removeEventListener('input', onSliderInput);
      }

      if (canvas && win) {
        let rmbDown = false;
        const onMouseDown = (e: MouseEvent) => {
          blurFocus();
          if (e.button === 2) rmbDown = true;
        };
        const onClick = (e: MouseEvent) => {
          if (e.button === 0) void lockMouse();
        };
        const onBlur = () => {
          rmbDown = false;
          releaseMouse();
        };
        const onMouseUp = (e: MouseEvent) => {
          if (e.button === 2) rmbDown = false;
        };
        const onContextMenu = (e: MouseEvent) => e.preventDefault();
        const onMouseMove = (e: MouseEvent) => {
          if (!(e.buttons & 2)) rmbDown = false;
          if ((rmbDown || doc.pointerLockElement === canvas) && (e.movementX || e.movementY)) {
            post({ action: 'mouse-delta', dx: e.movementX, dy: e.movementY });
          }
        };
        const onWheel = (e: WheelEvent) => {
          if (e.deltaY !== 0) {
            post({ action: 'wheel', steps: e.deltaY < 0 ? 1 : -1 });
          }
        };
        const onKeyDown = (e: KeyboardEvent) => {
          if (e.code === 'Escape') releaseMouse();
          if (e.code === 'Tab' && !e.repeat && !e.composedPath().includes(editor)) {
            e.preventDefault();
            onActionHandler('toggle-mouse-lock', e);
          }
        };
        const onPointerLockChange = () => {
          post({ action: 'set-mouse-lock', locked: doc.pointerLockElement === canvas });
        };

        canvas.addEventListener('mousedown', onMouseDown);
        canvas.addEventListener('click', onClick);
        win.addEventListener('blur', onBlur);
        win.addEventListener('mouseup', onMouseUp);
        canvas.addEventListener('contextmenu', onContextMenu);
        win.addEventListener('mousemove', onMouseMove);
        canvas.addEventListener('wheel', onWheel, { passive: true });
        win.addEventListener('keydown', onKeyDown);
        doc.addEventListener('pointerlockchange', onPointerLockChange);
        yield () => {
          canvas.removeEventListener('mousedown', onMouseDown);
          canvas.removeEventListener('click', onClick);
          win.removeEventListener('blur', onBlur);
          win.removeEventListener('mouseup', onMouseUp);
          canvas.removeEventListener('contextmenu', onContextMenu);
          win.removeEventListener('mousemove', onMouseMove);
          canvas.removeEventListener('wheel', onWheel);
          win.removeEventListener('keydown', onKeyDown);
          doc.removeEventListener('pointerlockchange', onPointerLockChange);
          releaseMouse();
        };
      }

      const renderState = (s: CloudDemoStateSnapshot) => {
        if (latestState?.cameraMode === 'free-fly' && s.cameraMode !== 'free-fly') releaseMouse();
        const changed = latestState?.activePresetIndex !== s.activePresetIndex;
        if (changed || (!s.hudVisible && latestState?.hudVisible)) monitor?.invalidate();
        if (!s.hudVisible) blurFocus();
        overlay.hidden = !s.hudVisible;
        overlay.classList.toggle('with-stats', s.statGpuEnabled || s.statUnitEnabled);
        const sync =
          s.hudVisible &&
          (!latestState?.hudVisible ||
            changed ||
            (s.statGpuEnabled && !latestState.statGpuEnabled) ||
            (s.statUnitEnabled && !latestState.statUnitEnabled));
        latestState = s;
        if (sync && monitor) renderTelemetry(monitor.read());
        else if (sync) post({ action: 'read-details' });
        if (autoBanner && autoBannerText) {
          const hasBanner = s.autoDemoPhaseLabel.length > 0;
          autoBanner.hidden = !hasBanner;
          autoBannerText.textContent = s.autoDemoPhaseLabel;
        }

        if (cameraModeText) {
          if (s.cameraMode === 'fixed-pose') {
            cameraModeText.textContent = '固定机位';
            cameraModeText.style.color = '#59d9ff';
          } else if (s.cameraMode === 'figure8') {
            cameraModeText.textContent = routeLabel;
            cameraModeText.style.color = '#59d9ff';
          } else {
            cameraModeText.textContent =
              s.cameraMode === 'auto-demo-fly'
                ? '自动飞行'
                : `自由飞行 ${s.flySpeedMps.toFixed(1)} m/s`;
            cameraModeText.style.color = '#fab83d';
          }
        }

        if (timeHeaderText) {
          const lockSuffix = s.cloudShapeLocked ? ' (已锁定)' : '';
          timeHeaderText.textContent = `昼夜时间 ${s.formattedTime}  ·  ${s.activeCloudShape.cloudTypeName}${lockSuffix}`;
        }

        if (timeSlider && ui.host.shadowRoot?.activeElement !== timeSlider) {
          timeSlider.value = String(s.timeOfDay);
        }

        if (cloudLockBtn) {
          cloudLockBtn.textContent = s.cloudShapeLocked ? '[L] 已锁云形' : '[L] 云形联动';
          cloudLockBtn.className = `action-btn lock-btn ${s.cloudShapeLocked ? 'on-red' : 'on-green'}`;
        }

        todBtns.forEach((btn, i) => {
          if (!btn) return;
          btn.classList.toggle('active', s.nearestTimePresetIndex === i);
        });

        presetBtns.forEach((btn, i) => {
          if (!btn) return;
          btn.classList.remove('active', 'active-x0');
          if (s.activePresetIndex === i) {
            btn.classList.add(i === 0 ? 'active-x0' : 'active');
          }
        });

        if (cameraToggleBtn) {
          const manual = s.cameraMode === 'free-fly';
          const mode = {
            figure8: routeLabel,
            'fixed-pose': '固定机位',
            'auto-demo-fly': '自动飞行',
            'free-fly': '自由飞行',
          }[s.cameraMode];
          cameraToggleBtn.textContent = `[F] 当前：${mode} → 切${manual ? routeLabel : '自由飞行'}`;
          cameraToggleBtn.className = `action-btn flex-1 ${manual ? 'on-orange' : 'on-blue'}`;
        }

        if (statGpuBtn) {
          statGpuBtn.className = `action-btn flex-1 ${s.statGpuEnabled ? 'on-green' : ''}`;
        }
        if (statUnitBtn) {
          statUnitBtn.className = `action-btn flex-1 ${s.statUnitEnabled ? 'on-green' : ''}`;
        }
        if (mouseLockBtn) {
          mouseLockBtn.textContent = s.mouseLookLocked ? '[Tab] 解锁' : '[Tab] 锁鼠标';
          mouseLockBtn.className = `action-btn flex-1 ${s.mouseLookLocked ? 'on-orange' : ''}`;
        }

        if (statGpuCard) statGpuCard.hidden = !s.statGpuEnabled;
        if (statUnitCard) statUnitCard.hidden = !s.statUnitEnabled;
      };

      const renderDetails = (state: DetailState) => {
        const s = latestState;
        if (!s?.hudVisible) return;
        const view = s.preset.cloudEnabled ? state.view : undefined;
        updateDetails(view === state.view ? state : { ...state, view });
        const material = view?.materialValues;
        const texture = detailById
          .get('material.Noise_Texture3D')
          ?.choices?.find(([guid]) => guid === material?.Noise_Texture3D)?.[1];
        const shape = material?.Layout_CloudType;
        const label = !s.preset.cloudEnabled ? '已关闭云层' : '暂无已提交的云层视图';
        const vrt =
          view?.mode === 'direct'
            ? '直出'
            : `VRT ${view?.mode} / 上采样 ${view?.upsamplingMode ?? '—'}`;
        const fmt = (n: unknown) =>
          typeof n === 'number' && Number.isFinite(n) ? Number(n.toPrecision(6)) : '—';
        if (detailLine1)
          detailLine1.textContent = view
            ? `采样纹理 · ${texture ?? material?.Noise_Texture3D ?? '—'}`
            : label;
        if (detailLine2)
          detailLine2.textContent = view
            ? `${view.sceneSize.join('×')}  |  ${view.path}  |  ${vrt}  |  #${view.frame}`
            : '';
        if (detailLine3)
          detailLine3.textContent = view
            ? '主/影步数上限 ' +
              view.sampleCountMax +
              '/' +
              view.shadowSampleCountMax +
              '  |  视距 ' +
              fmt(Number(view.layer.traceLimitMeters) / 1000) +
              ' km  |  截断 ' +
              fmt(view.layer.stopTransmittance)
            : '';
        if (detailLineShape)
          detailLineShape.textContent = Array.isArray(shape)
            ? '层/高/卷/雨 ' +
              shape.map(fmt).join('/') +
              '  |  覆盖 ' +
              fmt(material?.Cloud_GlobalCoverage) +
              '  |  密度 ' +
              fmt(material?.Cloud_GlobalDensity)
            : '';
        const lighting = state.lighting;
        const gi =
          lighting?.gi === 'lumen-hwrt'
            ? 'Lumen HWRT'
            : lighting?.reason === 'backend-has-no-ray-query'
              ? 'GI 关闭 · 无光追查询'
              : 'GI 关闭';
        detailStatus.textContent = state.error
          ? '参数异常 · 展开参数查看'
          : s.preset.scalabilityLevel > 0 && lighting
            ? [
                gi,
                lighting.ao ? 'SSAO' : '',
                lighting.ssr === 'admitted' ? 'SSR' : `SSR ${lighting.ssr}`,
              ]
                .filter(Boolean)
                .join('  |  ')
            : '覆盖 ' +
              state.modified.length +
              ' 项  |  SkyDiv ' +
              s.preset.skyLightCloudDiv +
              '  |  SkyLuminance ' +
              s.activeSkyLighting.skyLuminance.map((n) => n.toFixed(2)).join('/');
      };

      const renderTelemetry = (tel: LiveGpuTelemetry) => {
        if (!latestState?.hudVisible) return;
        post({ action: 'read-timing' });
        post({ action: 'read-details' });
        if (fpsText) {
          fpsText.textContent = `${tel.fps?.toFixed(1) ?? '—'} FPS`;
          fpsText.style.color = !tel.fps
            ? '#ccdbe9'
            : tel.fps >= 58
              ? '#47eb7a'
              : tel.fps >= 42
                ? '#fad140'
                : '#ff5c52';
        }
        const frame = `${tel.frameMs?.toFixed(1) ?? '—'} ms`;
        const cloud = !latestState.preset.cloudEnabled
          ? '云关闭'
          : `云三项 ${tel.mainCloudMs === null ? '—' : `${tel.mainCloudMs.toFixed(2)} ms`}`;
        if (frameMsText) frameMsText.textContent = `帧 ${frame} | ${cloud}`;
        if (statGpuBody && latestState.statGpuEnabled) {
          statGpuBody.textContent = timingText(tel);
          passList.hidden = !tel.passes.length;
          passCount.textContent = `有效 Pass · ${tel.passes.length}`;
          passRows.textContent = tel.passes
            .map((p) => `${p.ms.toFixed(3).padStart(7)} ms  ${p.label}`)
            .join('\n');
        }
        if (statUnitBody && latestState.statUnitEnabled) {
          statUnitBody.textContent = `帧间隔 ${frame}\n${cloud}\n已显示 ${tel.completedFrames} 帧`;
        }
      };

      const monitor = canvas && monitorFrames(canvas, renderTelemetry);
      if (monitor) yield monitor.dispose;

      if (port) {
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.channel !== VC_UE_CHANNEL) return;
          if (ev.data.type === 'state') renderState(ev.data.state);
          if (ev.data.type === 'details') renderDetails(ev.data.state);
          if (ev.data.type === 'timing' && latestState?.hudVisible) {
            monitor?.receive(ev.data.timings, ev.data.reason);
          }
        };
        port.addEventListener?.('message', onMsg);
        port.start?.();
        post({ action: 'request-state' });
        yield () => port.removeEventListener?.('message', onMsg);
      }

      const hostWin = win as (Window & { __vcUeTelemetry?: () => LiveGpuTelemetry }) | null;
      if (hostWin && monitor) hostWin.__vcUeTelemetry = monitor.read;
      yield () => {
        if (hostWin) delete hostWin.__vcUeTelemetry;
      };
    });
  },
};
