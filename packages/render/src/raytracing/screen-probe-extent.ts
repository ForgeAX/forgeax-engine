import type { Buffer, RhiDevice, Texture, TextureDescriptor } from '@forgeax/engine-rhi';
import { ResidencyLifetime } from '../device/residency-lifetime';
import type { FieldReceiverGpuSource } from './field-receiver-texture';
import { type ScreenProbeLayout, screenProbeAllocationSizes } from './screen-probe-plan';
import { screenProbeReceiverDescriptor } from './screen-probe-receiver-source';

type SizeLedger = Omit<ReturnType<typeof screenProbeAllocationSizes>, 'receiverSource'>;
type BufferAllocation = { readonly buffer: Buffer; readonly size: number };
type BufferAllocations = { [Slot in keyof SizeLedger]: BufferAllocation };
type OptionalBufferSlot = 'rootRequests' | 'previousScreenDepth' | 'roughOutput';

export type ScreenProbeExtent = ReturnType<typeof createScreenProbeExtent>;

/** Allocate one complete replacement before retiring its predecessor. Failed
 * buffer/texture/view creation releases every partial success immediately. */
export function createScreenProbeExtent(
  device: RhiDevice,
  layout: ScreenProbeLayout,
  paidRoot: boolean,
  source: FieldReceiverGpuSource | undefined,
  screenDepthHistory = false,
  roughSpecularHistory = false,
) {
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
    const buffers = {} as BufferAllocations;
    for (const [name, size] of Object.entries(sizes)) {
      if (name === 'receiverSource') continue;
      const buffer = device
        .createBuffer({ label: `screen-probe.${name}`, size, usage: 128 | 12 })
        .unwrap();
      created.push(buffer);
      buffers[name as keyof SizeLedger] = { buffer, size };
    }
    const texture2d = <D extends TextureDescriptor>(descriptor: D) => {
      const texture = device.createTexture(descriptor).unwrap();
      createdTextures.push(texture);
      const view = device.createTextureView(texture, { dimension: '2d' }).unwrap();
      return { texture, view, descriptor };
    };
    const receiverSource =
      source === undefined
        ? undefined
        : {
            ...texture2d(screenProbeReceiverDescriptor(source)),
            bytes: source.bytes,
          };
    const roughTexture = (label: string) =>
      texture2d({
        label,
        size: { width: layout.width, height: layout.height },
        format: 'rgba16float' as const,
        usage: 4 | 8,
      });
    const roughHistory =
      buffers.roughOutput === undefined
        ? undefined
        : {
            roughOutput: buffers.roughOutput,
            roughHistoryTexA: roughTexture('screen-probe.roughHistoryTexA'),
            roughHistoryTexB: roughTexture('screen-probe.roughHistoryTexB'),
          };
    return {
      layout,
      buffers: buffers as Readonly<Omit<BufferAllocations, OptionalBufferSlot>>,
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
