import type { World } from '@forgeax/engine-ecs';
import { type KernelSceneSource, ok } from '@forgeax/engine-render-kernel';
import type { AssetHandle, MaterialAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { renderMaterialContext } from '../../extract/material-context';
import { Materials } from '../../index';
import { EcsAssetSync } from '../ecs-asset-sync';

const MATERIAL = 30;

const program = (key: string, backend: string, capability: string) => ({
  specializationKey: key,
  address: 'direct',
  context: { backend, capability, pass: 'shadow' },
});

/** Prewarmed cooked ShadowCaster artifact keys for one material on one device. */
function prewarmed(
  device: Parameters<typeof renderMaterialContext>[0],
  programs: readonly ReturnType<typeof program>[],
): string[] {
  const asset = {
    ...Materials.standard({ baseColor: [1, 1, 1, 1] }),
    passes: [{ name: 'ShadowCaster', renderState: { tags: { LightMode: 'ShadowCaster' } } }],
  } as unknown as MaterialAsset;
  const registerCustomShader = vi.fn(() => ok(undefined));
  const source = {
    registerCustomShader,
    ensureMaterial: vi.fn(() => ok(undefined)),
    removeMaterial: vi.fn(),
  } as unknown as KernelSceneSource;
  const assets = {
    revision: () => ({ ok: true, value: 1 }) as const,
    snapshot: () =>
      ({
        ok: true,
        value: {
          read<T>() {
            return { ok: true, value: asset as T } as const;
          },
          dispose() {},
        },
      }) as const,
    getMaterialProjectionForPayload: () => ({ passes: [{ name: 'ShadowCaster', programs }] }),
    getMaterialArtifact: (key: string) => ({
      source: `@vertex fn vs_${key.replaceAll('-', '_')}() -> @builtin(position) vec4f { return vec4f(); }`,
    }),
  };
  const world = { assets, getResource: () => undefined } as unknown as World;
  const sync = new EcsAssetSync(
    source,
    undefined,
    undefined,
    renderMaterialContext(device).materialContext,
  );
  sync.ensureMaterial(world, MATERIAL as AssetHandle);
  return registerCustomShader.mock.calls.map((call) => (call as unknown[])[0] as string);
}

const webgl2 = { backendKind: 'wgpu-webgl2', storageBuffer: false } as const;
const webgpu = { backendKind: 'webgpu', storageBuffer: true } as const;
const both = [
  program('gpu-shadow', 'webgpu', 'storage-buffer'),
  program('gl-shadow', 'webgl2', 'uniform-fallback'),
];

// A WebGL2 device has no vertex-stage storage buffers: compiling the WebGPU program fails
// validation on the first submit and stops the game (game-3d on Linux WebKitGTK and on
// Chrome without WebGPU).
it('prewarms the ShadowCaster program the device compiles', () => {
  expect(prewarmed(webgl2, both)).toEqual(['ecs.shadow:gl-shadow:vs_gl_shadow']);
  expect(prewarmed(webgpu, both)).toEqual(['ecs.shadow:gpu-shadow:vs_gpu_shadow']);
});

it('prewarms nothing when no program was cooked for the device', () => {
  expect(prewarmed(webgl2, [program('gpu-shadow', 'webgpu', 'storage-buffer')])).toEqual([]);
});
