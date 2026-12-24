export {
  buildStandardTopologyKey,
  computeMaterialRenderStateBits,
  packMaterialParams,
  packStandardViewTailUniforms,
} from '@forgeax/engine-shader/kernel-srp';

import type { KernelStandardCompositeFrameInput } from '@forgeax/engine-shader/kernel-srp';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, type TextureFormatCode } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { BufferId, DynamicTextureId } from '../handles.js';

export interface StandardUiOverlayUploadState {
  texId: DynamicTextureId | undefined;
  width: number;
  height: number;
  revision: number;
  active: boolean;
}

export function ensureStandardUiTarget(
  assets: KernelAssetApi,
  state: StandardUiOverlayUploadState,
  width: number,
  height: number,
): Result<DynamicTextureId, KernelError> {
  if (state.texId !== undefined) return ok(state.texId);
  const created = assets.createDynamicTexture({
    width,
    height,
    format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
    label: 'standard.ui-overlay',
  });
  if (created.ok) state.texId = created.value;
  return created;
}

export function uploadStandardUiOverlay(
  assets: KernelAssetApi,
  state: StandardUiOverlayUploadState,
  width: number,
  height: number,
  rgbaBytes: Uint8Array,
  revision?: number,
): Result<
  { readonly resized: boolean; readonly rev: number; readonly invalidated: boolean },
  KernelError
> {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const sameSizeExisting = state.texId !== undefined && state.width === w && state.height === h;
  const target = ensureStandardUiTarget(assets, state, w, h);
  if (!target.ok) return target;
  const rev = revision ?? state.revision + 1;
  let resized: boolean;
  if (sameSizeExisting && assets.uploadDynamicTextureAsync !== undefined) {
    const asyncRes = assets.uploadDynamicTextureAsync(target.value, rev, w, h, rgbaBytes);
    if (!asyncRes.ok) return asyncRes;
    resized = false;
  } else {
    const up = assets.uploadDynamicTexture(target.value, rev, w, h, rgbaBytes);
    if (!up.ok) return up;
    resized = up.value;
  }
  state.revision = rev;
  state.width = w;
  state.height = h;
  const invalidated = !state.active;
  state.active = true;
  return ok({ resized, rev, invalidated });
}

export interface StandardDebugLinesUploadState {
  buffer: BufferId | undefined;
  capacityBytes: number;
  vertexCount: number;
}

export function uploadStandardDebugLines(
  assets: KernelAssetApi,
  state: StandardDebugLinesUploadState,
  vertices: Float32Array,
  vertexCopyDstUsage: number,
): Result<{ readonly invalidated: boolean }, KernelError> {
  const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  if (state.buffer === undefined || bytes.byteLength > state.capacityBytes) {
    if (state.buffer !== undefined) assets.destroyBuffer(state.buffer);
    const cap = Math.max(4096, bytes.byteLength * 2);
    const created = assets.createBuffer(
      { size: cap, usage: vertexCopyDstUsage, label: 'standard.debug-lines' },
      bytes,
    );
    if (!created.ok) return created;
    state.buffer = created.value;
    state.capacityBytes = cap;
  } else {
    const w = assets.writeBuffer(state.buffer, 0, bytes);
    if (!w.ok) return w;
  }
  const hadLines = state.vertexCount > 0;
  state.vertexCount = Math.floor(vertices.length / 7);
  return ok({ invalidated: !hadLines && state.vertexCount > 0 });
}

export function requiresSynchronousReadback(input: KernelStandardCompositeFrameInput): boolean {
  return (
    input.readbackTicketId !== undefined ||
    input.hdrReadbackTicketId !== undefined ||
    input.ldrReadbackTicketId !== undefined ||
    input.visibleSurfaceReadbackTicketId !== undefined ||
    input.geometryRoutingReadbackTicketId !== undefined ||
    (input.snapshotCopies?.length ?? 0) > 0 ||
    (input.extraReadbacks?.length ?? 0) > 0
  );
}
