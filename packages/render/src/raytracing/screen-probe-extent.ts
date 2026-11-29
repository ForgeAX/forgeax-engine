import type { Buffer, RhiDevice, Texture } from '@forgeax/engine-rhi';
import { ResidencyLifetime } from '../device/residency-lifetime';
import type { FieldReceiverGpuSource } from './field-receiver-texture';
import type { ScreenProbeExtent } from './renderer-screen-probe';
import { type ScreenProbeLayout, screenProbeAllocationSizes } from './screen-probe-plan';
import { screenProbeReceiverDescriptor } from './screen-probe-receiver-source';

function createRoughHistoryTexture(
  device: RhiDevice,
  label: string,
  width: number,
  height: number,
  ownedTextures: Texture[],
) {
  const descriptor = {
    label,
    size: { width, height },
    format: 'rgba16float' as const,
    usage: 4 | 8,
  };
  const texture = device.createTexture(descriptor).unwrap();
  ownedTextures.push(texture);
  const view = device.createTextureView(texture, { dimension: '2d' }).unwrap();
  return { texture, view, descriptor };
}

/** Allocate one complete replacement before retiring its predecessor. Failed
 * buffer/texture/view creation releases every partial success immediately. */
export function createScreenProbeExtent(
  device: RhiDevice,
  layout: ScreenProbeLayout,
  paidRoot: boolean,
  source: FieldReceiverGpuSource | undefined,
  screenDepthHistory = false,
  roughSpecularHistory = false,
): ScreenProbeExtent {
  const sizes = screenProbeAllocationSizes(
    layout,
    device.limits.maxStorageBufferBindingSize,
    paidRoot,
    source?.bytes,
    screenDepthHistory,
    roughSpecularHistory,
  );
  const created: Buffer[] = [];
  const createdTextures: Texture[] = [];
  const destroy = () => {
    for (const buffer of created) device.destroyBuffer(buffer);
    for (const tex of createdTextures) device.destroyTexture(tex);
  };
  try {
    const buffers = Object.fromEntries(
      Object.entries(sizes)
        .filter(([slot]) => slot !== 'receiverSource')
        .map(([slot, size]) => {
          const buffer = device
            .createBuffer({ label: `screen-probe.${slot}`, size, usage: 128 | 12 })
            .unwrap();
          created.push(buffer);
          return [slot, { buffer, size }];
        }),
    ) as ScreenProbeExtent['buffers'] &
      Pick<ScreenProbeExtent, 'rootRequests' | 'previousScreenDepth' | 'roughOutput'>;
    const receiverSource =
      source === undefined
        ? undefined
        : (() => {
            const descriptor = screenProbeReceiverDescriptor(source);
            const texture = device.createTexture(descriptor).unwrap();
            createdTextures.push(texture);
            return {
              texture,
              view: device.createTextureView(texture, { dimension: '2d' }).unwrap(),
              descriptor,
              bytes: source.bytes,
            };
          })();
    const roughHistory =
      buffers.roughOutput === undefined
        ? undefined
        : {
            roughOutput: buffers.roughOutput,
            roughHistoryTexA: createRoughHistoryTexture(
              device,
              'screen-probe.roughHistoryTexA',
              layout.width,
              layout.height,
              createdTextures,
            ),
            roughHistoryTexB: createRoughHistoryTexture(
              device,
              'screen-probe.roughHistoryTexB',
              layout.width,
              layout.height,
              createdTextures,
            ),
          };
    return {
      layout,
      buffers,
      ...(buffers.rootRequests === undefined ? {} : { rootRequests: buffers.rootRequests }),
      ...(buffers.previousScreenDepth === undefined
        ? {}
        : { previousScreenDepth: buffers.previousScreenDepth }),
      ...(roughHistory ?? {}),
      ...(receiverSource === undefined ? {} : { receiverSource }),
      lifetime: new ResidencyLifetime(destroy),
    };
  } catch (cause) {
    destroy();
    throw cause;
  }
}
