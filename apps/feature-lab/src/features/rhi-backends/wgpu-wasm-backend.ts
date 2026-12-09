import { CheckList, defineFeature } from '../../lab/feature';
import { bootWebgl2App, submittedFrames } from './support/webgl2-app';

export default defineFeature({
  title: 'wgpu WASM backend',
  catalog: 'wgpu WASM backend',
  kind: 'probe',
  summary:
    'The renderer runs inside the Rust wgpu+naga WASM kernel, which requests and owns its device. The probe boots a second App on its WebGL2 backend (bottom-right inset).',
  expect: "All checks pass: the second App renders frames and reports backendKind 'wgpu-webgl2'.",
  async setup({ hud }) {
    const booted = await bootWebgl2App();
    hud.status(
      booted.ok
        ? 'second App running on the WebGL2 kernel (inset)'
        : `WebGL2 kernel boot failed: ${booted.reason}`,
    );
    return {
      async checks() {
        const checks = new CheckList();
        checks.ok(
          'App boots on the WebGL2 kernel',
          booted.ok,
          booted.ok ? undefined : booted.reason,
        );
        if (!booted.ok) return checks.items;
        const frames = await submittedFrames(booted.app, 10);
        checks.ok('wgpu App submits frames', frames >= 10, `frames=${frames}`);
        checks.equal(
          'wgpu App backendKind',
          booted.app.renderer.inspect().capabilities.backendKind,
          'wgpu-webgl2',
        );
        return checks.items;
      },
    };
  },
});
