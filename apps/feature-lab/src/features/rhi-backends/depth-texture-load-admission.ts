import { CheckList, defineFeature } from '../../lab/feature';
import { shader, webgpuDevice } from './support/gpu';

const DEPTH_LOAD_SHADER = `
@group(0) @binding(0) var depthTex: texture_depth_2d;
@group(0) @binding(1) var<storage, read_write> outValue: array<f32>;
@compute @workgroup_size(1)
fn main() {
  outValue[0] = textureLoad(depthTex, vec2i(0, 0), 0);
}`;

export default defineFeature({
  title: 'Depth texture load admission',
  catalog: 'Depth texture load admission',
  kind: 'probe',
  summary:
    'Depth texture loads have an independent capability. Stock Renderer admission checks it before claiming the canvas; WebGPU Compatibility Mode can remain usable without it.',
  expect:
    'The renderer exposes a boolean depthTextureLoad, and a core WebGPU device compiles a depth textureLoad shader cleanly.',
  setup({ app }) {
    return {
      async checks() {
        const checks = new CheckList();
        checks.ok(
          'Renderer publishes depthTextureLoad',
          typeof app.renderer.inspect().capabilities.depthTextureLoad === 'boolean',
        );
        const gpu = await webgpuDevice(checks);
        if (gpu !== undefined) {
          try {
            const module = await shader(checks, gpu.device, DEPTH_LOAD_SHADER);
            checks.ok('Core device compiles depth textureLoad shader', module !== undefined);
          } finally {
            gpu.device.destroy();
          }
        }
        return checks.items;
      },
    };
  },
});
