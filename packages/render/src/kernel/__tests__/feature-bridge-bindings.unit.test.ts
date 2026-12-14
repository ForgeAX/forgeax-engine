import type { KernelAssetApi, ShaderProgramId } from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { FeatureBridgeResourceRegistry } from '../feature-bridge-resources';

it.each([
  false,
  true,
])('uses the selected graphics entry points to resolve scene depth (sampled %s)', (sampled) => {
  const registry = new FeatureBridgeResourceRegistry({
    registerShaderProgram: () => ok(1 as ShaderProgramId),
  } as unknown as KernelAssetApi);
  const shader = `
    @group(0) @binding(0) var scene_depth: texture_depth_2d;
    fn sample_depth() -> f32 { return textureLoad(scene_depth, vec2<i32>(0), 0); }
    @vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(1.0); }
    @fragment fn fs_main() -> @location(0) vec4<f32> {
      return vec4<f32>(${sampled ? 'sample_depth()' : '1.0'});
    }`;
  registry.sync(
    [
      {
        scope: 'frame',
        resources: [
          {
            kind: 'graphics-program',
            name: 'sigil',
            program: { shader, vertexLayout: 'none', colorFormats: ['rgba8unorm'] },
          },
        ],
        passes: [],
      },
    ],
    { featureIdentity: 'vfx', defaultColorFormat: 'rgba8unorm' },
  );
  const program = registry.resolveGraphicsProgram('sigil');
  expect(program?.usesSceneDepthBinding).toBe(sampled);
  expect(program?.sceneDepthSlot).toBe(sampled ? 0 : undefined);
});
