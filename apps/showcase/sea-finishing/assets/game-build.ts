import { readFile } from 'node:fs/promises';
import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';
import { locale, t } from './shared/i18n.ts';

type CameraConfig = typeof import('../configs/fp_camera_config.json');

// The host mounts this before the game modules load, including on device creation failure.
function startupFailureScreen() {
  return {
    html: `<section id="sea-startup-error" role="alert">
      <h2></h2><p hidden></p>
      <button type="button"></button>
      <details><summary></summary><pre></pre></details>
    </section>`,
    css: `
      #forgeax-fatal { background: #112e3e; padding: 20px; }
      #sea-startup-error { width: min(620px, 100%); background: #f6f0da; color: #244959;
        padding: 24px; box-sizing: border-box; overflow-wrap: anywhere; }
      #sea-startup-error h2 { font-size: 21px; margin: 0 0 16px; }
      #sea-startup-error button { background: #a54831; color: white; font: inherit;
        border: 0; padding: 10px 18px; cursor: pointer; }
      #sea-startup-error summary { margin-top: 16px; cursor: pointer; }
      #sea-startup-error pre { white-space: pre-wrap; max-height: 32vh; overflow: auto; }
    `,
    script: `
      const root = screen.root;
      const help = root.querySelector('p');
      const retry = root.querySelector('button');
      const retryKey = 'sea-finishing/adapter-retry:' + location.pathname;
      help.textContent = ${JSON.stringify(t('startup.gpuHelp'))};
      root.querySelector('summary').textContent = ${JSON.stringify(t('startup.details'))};
      retry.textContent = ${JSON.stringify(t('startup.retry'))};
      retry.onclick = () => {
        try { sessionStorage.removeItem(retryKey); } catch {}
        // A manual retry starts a new recovery cycle, even after a version change.
        const url = new URL(location.href);
        url.searchParams.delete('forgeax-startup-retry');
        history.replaceState(history.state, '', url);
        screen.reload();
      };
      let checked = false;
      let disposed = false;
      let recovering = false;
      const canRetry = () => !disposed && !recovering && root.checkVisibility();
      const waitForAdapter = async () => {
        if (!navigator.gpu || sessionStorage.getItem(retryKey)) return;
        // A GPU process restart can briefly leave both adapter requests empty.
        // Probe without creating a device or reloading until an adapter returns.
        for (const delay of [0, 1000, 2000, 4000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          if (!canRetry()) return;
          const adapter = await navigator.gpu.requestAdapter().catch(() => null);
          if (!adapter) continue;
          if (!canRetry()) return;
          sessionStorage.setItem(retryKey, '1');
          screen.reload();
          return;
        }
      };
      screen.subscribe(state => {
        recovering = state.recovery === 'retrying';
        if (state.phase === 'entered') {
          try { sessionStorage.removeItem(retryKey); } catch {}
        }
        if (state.phase !== 'failed') return;
        const currentFailure = state.diagnostics.split('App: game ')[1] ?? state.diagnostics;
        const adapterMissing = currentFailure.includes('kernel-wgpu-adapter-unavailable');
        root.querySelector('h2').textContent = adapterMissing ? ${JSON.stringify(t('startup.webgpuRequired'))} : state.message;
        root.querySelector('pre').textContent = state.diagnostics;
        help.hidden = !adapterMissing;
        if (!adapterMissing || checked || recovering) return;
        checked = true;
        // Give ForgeAX's own cache recovery priority.
        Promise.resolve().then(waitForAdapter).catch(() => {});
      });
      return () => { disposed = true; };
    `,
  };
}

export const build: Plugin.Object<{ readonly cameraConfigPath: string }> = {
  name: 'sea-finishing/build',
  provide: ['devkitAppOptions'],
  async apply(ctx, config) {
    // DevKit starts the build plugin from the project root.
    const camera = (JSON.parse(await readFile(config.cameraConfigPath, 'utf8')) as CameraConfig).default;
    const taskYield = camera.render_task_yield;
    const renderBackend = camera.render_backend;
    if (renderBackend !== 'webgpu' && renderBackend !== 'auto' && renderBackend !== 'webgl2') {
      throw new Error('Invalid fp_camera_config.render_backend');
    }
    if (taskYield !== 'none' && taskYield !== 'features') {
      throw new Error('Invalid fp_camera_config.render_task_yield');
    }
    ctx.provide('devkitAppOptions', {
      water: true,
      execution: { workers: { render: camera.render_worker } },
      renderTaskYield: taskYield,
      ...(renderBackend === 'webgpu' && {
        startupUi: { failure: startupFailureScreen() },
        loadingLabels: { lang: locale() },
      }),
      configuration: {
        settings: {
          execution: { renderPipelineCapacity: camera.render_pipeline_capacity as 2 | 3 | 4 },
          rendering: { renderBackend, view: { maxRenderShortSide: camera.max_render_short_side_px } },
        },
      },
    });
  },
};
