import { CheckList, defineFeature } from '../../lab/feature';
import { webgpuDevice } from './support/gpu';
import { bootWebgl2App } from './support/webgl2-app';

const BOOLEAN_CAPS = [
  'compute',
  'timestampQuery',
  'indirectDrawing',
  'storageBuffer',
  'storageTexture',
  'depthTextureLoad',
  'firstInstanceIndirect',
  'textureCompressionBc',
  'rgba16floatRenderable',
  'float32Filterable',
] as const;

export default defineFeature({
  title: 'RHI capability model',
  catalog: 'RHI capability model',
  kind: 'probe',
  summary:
    'Backend kind, features, limits, and optional operations are plain queryable data on the renderer; different backends answer the same questions with honest data.',
  expect:
    "All checks pass: renderer capabilities list backendKind plus boolean caps, WebGPU device limits are numbers, caps.textureCompressionBc mirrors the device feature set, and the WebGL2 backend answers the same fields with backendKind 'wgpu-webgl2'.",
  setup({ app }) {
    return {
      async checks() {
        const checks = new CheckList();
        const caps = app.renderer.inspect().capabilities;
        checks.ok(
          'renderer backendKind reported',
          typeof caps.backendKind === 'string',
          caps.backendKind,
        );
        for (const key of BOOLEAN_CAPS)
          checks.ok(`caps.${key} is boolean`, typeof caps[key] === 'boolean', String(caps[key]));
        checks.ok(
          'caps.maxColorAttachments >= 4',
          caps.maxColorAttachments >= 4,
          String(caps.maxColorAttachments),
        );

        const gpu = await webgpuDevice(checks);
        if (gpu !== undefined) {
          const { device } = gpu;
          try {
            const limits = device.limits;
            checks.ok(
              'device limits are numbers',
              typeof limits.maxBindGroups === 'number' &&
                typeof limits.maxStorageBufferBindingSize === 'number',
              `maxBindGroups=${limits.maxBindGroups} maxStorageBufferBindingSize=${limits.maxStorageBufferBindingSize}`,
            );
            checks.equal(
              'caps.textureCompressionBc mirrors adapter/device feature support',
              caps.textureCompressionBc,
              gpu.adapterFeatures.has('texture-compression-bc'),
            );
          } finally {
            device.destroy();
          }
        }

        const webgl2 = await bootWebgl2App();
        checks.ok('WebGL2 App booted', webgl2.ok, webgl2.ok ? undefined : webgl2.reason);
        if (webgl2.ok) {
          const webgl2Caps = webgl2.app.renderer.inspect().capabilities;
          checks.equal('WebGL2 backendKind', webgl2Caps.backendKind, 'wgpu-webgl2');
          checks.equal(
            'same cap fields across backends',
            Object.keys(webgl2Caps).sort(),
            Object.keys(caps).sort(),
          );
        }
        return checks.items;
      },
    };
  },
});
