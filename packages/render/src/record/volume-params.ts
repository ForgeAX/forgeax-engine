import type { Buffer, RhiDevice, RhiError } from '@forgeax/engine-rhi';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import { VOLUMETRIC_FOG_PARAMS_BYTES } from '../volume/resources';

export interface VolumetricFogParamsSlot {
  readonly slot: 0 | 1;
  readonly buffer: Buffer;
  readonly params: Float32Array;
}

export interface VolumetricFogParamsState {
  readonly slots: [VolumetricFogParamsSlot | null, VolumetricFogParamsSlot | null];
  pending: VolumetricFogParamsSlot | null;
  accepted: VolumetricFogParamsSlot | null;
}

export interface VolumetricFogParamsHost {
  readonly device: RhiDevice;
  readonly errorRegistry: { fire(error: RhiError): void };
}

export interface VolumetricFogParamsFrameState {
  volumetricFogParams: VolumetricFogParamsState;
}

export function emptyVolumetricFogParams(): VolumetricFogParamsState {
  return { slots: [null, null], pending: null, accepted: null };
}

/** Accept the pending slot; called only after its queue submission succeeded. */
export function promoteVolumetricFogParams(state: VolumetricFogParamsState): void {
  if (state.pending === null) return;
  state.accepted = state.pending;
  state.pending = null;
}

function nextVolumetricFogParamsSlot(state: VolumetricFogParamsState): 0 | 1 {
  const { accepted, pending } = state;
  if (pending !== null && pending.slot !== accepted?.slot) return pending.slot;
  return accepted?.slot === 0 ? 1 : 0;
}

function writableVolumeParams(
  host: VolumetricFogParamsHost,
  state: VolumetricFogParamsState,
): VolumetricFogParamsSlot | undefined {
  const slot = nextVolumetricFogParamsSlot(state);
  const existing = state.slots[slot];
  if (existing !== null) return existing;
  const created = host.device.createBuffer({
    label: `volumetric-fog-params-${slot}`,
    size: VOLUMETRIC_FOG_PARAMS_BYTES,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    mappedAtCreation: false,
  });
  if (!created.ok) {
    host.errorRegistry.fire(created.error);
    return undefined;
  }
  const next: VolumetricFogParamsSlot = {
    slot,
    buffer: created.value,
    params: new Float32Array(VOLUMETRIC_FOG_PARAMS_BYTES / 4),
  };
  state.slots[slot] = next;
  return next;
}

function uploadVolumeParams(
  host: VolumetricFogParamsHost,
  state: VolumetricFogParamsState,
  slot: VolumetricFogParamsSlot,
): Buffer | undefined {
  const written = host.device.queue.writeBuffer(slot.buffer, 0, slot.params);
  if (!written.ok) {
    host.errorRegistry.fire(written.error);
    return undefined;
  }
  state.pending = slot;
  return slot.buffer;
}

export function stageVolumetricFogParams(
  host: VolumetricFogParamsHost,
  frameState: VolumetricFogParamsFrameState,
  params: Float32Array,
): Buffer | undefined {
  const state = frameState.volumetricFogParams;
  const slot = writableVolumeParams(host, state);
  if (slot === undefined) return undefined;
  slot.params.set(params);
  return uploadVolumeParams(host, state, slot);
}
