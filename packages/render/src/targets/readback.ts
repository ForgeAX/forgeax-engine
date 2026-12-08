import { textureReadbackLayout } from '@forgeax/engine-rhi';
import type { RenderError } from '../errors/render';
import type { RenderResult } from '../render-contract';
import { invalidTargetState, type RenderTarget, targetOperationFailed } from './contracts';

export interface RenderTargetReadbackReceipt {
  readonly frameId: number;
  readonly deviceGeneration: number;
}

interface RenderTargetReadbackTicketInput {
  readonly frameId?: number;
  deviceGeneration: number;
  readonly mipLevel: number;
  readonly layer?: number;
  readonly width: number;
  readonly height: number;
  readonly bytesPerPixel: number;
}

export interface RenderTargetReadbackTicket {
  readonly target: RenderTarget;
  frameId: number | undefined;
  deviceGeneration: number;
  readonly mipLevel: number;
  readonly layer?: number;
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly byteLength: number;
  consumed: boolean;
}

interface RenderTargetReadbackResult {
  readonly bytes: Uint8Array;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly mipLevel: number;
  readonly layer?: number;
}

const invalidTicket = (
  ticket: RenderTargetReadbackTicket,
  reason: 'uninitialized' | 'generation-mismatch' | 'destroyed',
) =>
  invalidTargetState({
    operation: 'readback',
    reason,
    state: reason === 'destroyed' ? 'destroyed' : 'active',
    generation: ticket.deviceGeneration,
  });

const readbackFailed = (generation: number, message: string) =>
  targetOperationFailed({
    operation: 'readback',
    stage: 'copy',
    generation,
    cause: new Error(message),
    recovery: 'retry',
  });

export function bindRenderTargetReadbackTicket(
  ticket: RenderTargetReadbackTicket,
  receipt: RenderTargetReadbackReceipt,
): RenderResult<void, RenderError> {
  if (ticket.consumed) return invalidTicket(ticket, 'destroyed');
  if (ticket.frameId !== undefined) return invalidTicket(ticket, 'generation-mismatch');
  ticket.frameId = receipt.frameId;
  ticket.deviceGeneration = receipt.deviceGeneration;
  return { ok: true, value: undefined };
}

export function createRenderTargetReadbackTicket(
  target: RenderTarget,
  input: RenderTargetReadbackTicketInput,
): RenderResult<RenderTargetReadbackTicket, RenderError> {
  if (
    (input.frameId !== undefined && (!Number.isInteger(input.frameId) || input.frameId < 0)) ||
    !Number.isInteger(input.deviceGeneration) ||
    input.deviceGeneration < 0 ||
    !Number.isInteger(input.mipLevel) ||
    input.mipLevel < 0 ||
    !Number.isInteger(input.width) ||
    input.width < 1 ||
    !Number.isInteger(input.height) ||
    input.height < 1 ||
    !Number.isInteger(input.bytesPerPixel) ||
    input.bytesPerPixel < 1
  )
    return readbackFailed(
      input.deviceGeneration,
      'readback dimensions and identity must be non-negative integers',
    );
  const { bytesPerRow, byteLength } = textureReadbackLayout(input.width, input.height, {
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: input.bytesPerPixel,
  });
  return {
    ok: true,
    value: {
      target,
      frameId: input.frameId,
      deviceGeneration: input.deviceGeneration,
      mipLevel: input.mipLevel,
      ...(input.layer === undefined ? {} : { layer: input.layer }),
      width: input.width,
      height: input.height,
      bytesPerRow,
      byteLength,
      consumed: false,
    },
  };
}

export function completeRenderTargetReadback(
  ticket: RenderTargetReadbackTicket,
  receipt: RenderTargetReadbackReceipt,
  bytes: Uint8Array,
): RenderResult<RenderTargetReadbackResult, RenderError> {
  if (ticket.consumed) return invalidTicket(ticket, 'destroyed');
  if (
    ticket.frameId === undefined ||
    receipt.frameId !== ticket.frameId ||
    receipt.deviceGeneration !== ticket.deviceGeneration
  )
    return invalidTicket(ticket, 'generation-mismatch');
  if (bytes.byteLength !== ticket.byteLength)
    return readbackFailed(
      ticket.deviceGeneration,
      `expected ${ticket.byteLength} bytes, received ${bytes.byteLength}`,
    );
  ticket.consumed = true;
  return {
    ok: true,
    value: {
      bytes,
      frameId: ticket.frameId,
      deviceGeneration: ticket.deviceGeneration,
      mipLevel: ticket.mipLevel,
      ...(ticket.layer === undefined ? {} : { layer: ticket.layer }),
    },
  };
}
