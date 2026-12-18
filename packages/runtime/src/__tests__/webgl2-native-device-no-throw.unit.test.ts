import { World } from '@forgeax/engine-ecs';
import { ExternalTextureInvalidError } from '@forgeax/engine-render';
import { describe, expect, it, vi } from 'vitest';
import {
  createKernelDynamicGeometryController,
  createKernelExternalTextureController,
} from '../kernel-compat-surface-helpers';

describe('WebGL2 nativeDevice guard (#4b)', () => {
  it('returns undefined from peekNativeDevice without constructing ExternalTextureInvalidError on every WebGL2 frame', () => {
    const errorSpy = vi.fn();
    const OrigError = Error;
    // Spy on ExternalTextureInvalidError construction via nativeDevice vs peekNativeDevice
    const registry = createKernelExternalTextureController({
      getGeneration: () => 1,
      getOwningKernelAssets: () => ({ nativeGpuDevice: () => undefined }) as never,
      isDeviceLost: () => false,
      onError: errorSpy,
    });

    expect(registry.peekNativeDevice()).toBeUndefined();

    // Public nativeDevice() method still returns structured ExternalTextureInvalidError when explicitly requested
    const publicRes = registry.nativeDevice();
    expect(publicRes.ok).toBe(false);
    if (!publicRes.ok) {
      expect(publicRes.error).toBeInstanceOf(ExternalTextureInvalidError);
      expect(publicRes.error).toBeInstanceOf(OrigError);
    }

    const nativeDeviceSpy = vi.spyOn(registry, 'nativeDevice');
    const peekSpy = vi.spyOn(registry, 'peekNativeDevice');
    const dynamicGeometry = createKernelDynamicGeometryController({
      getGeneration: () => 1,
      getAttachedWorld: () => undefined,
      getAssets: () => ({}) as never,
      getNativeDevice: () => registry.peekNativeDevice(),
      getRenderPath: () => 'forward',
    });

    const world = new World();
    for (let i = 0; i < 10; i++) {
      dynamicGeometry.warmWorldMeshes(world);
    }
    expect(peekSpy).toHaveBeenCalledTimes(10);
    expect(nativeDeviceSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
