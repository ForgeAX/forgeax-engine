import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { type KernelError, ok, type Result } from '@forgeax/engine-render-kernel';
import { KernelWaterSystems } from '../kernel-water';

/** A kernel host that renders water, with its water systems readable by the test. */
export type WaterKernelRenderHost = KernelRenderHost & {
  readonly waterSystems: KernelWaterSystems;
};

export function createWaterKernelHost(
  kernel: Parameters<typeof KernelRenderHost.create>[0],
  options: Parameters<typeof KernelRenderHost.create>[1] = {},
): Result<WaterKernelRenderHost, KernelError> {
  let waterSystems: KernelWaterSystems | undefined;
  const created = KernelRenderHost.create(kernel, {
    ...options,
    water: (host) => {
      waterSystems = new KernelWaterSystems(host);
      return waterSystems;
    },
  });
  if (!created.ok) return created;
  return ok(Object.assign(created.value, { waterSystems: waterSystems as KernelWaterSystems }));
}
