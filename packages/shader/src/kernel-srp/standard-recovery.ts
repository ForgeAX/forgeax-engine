import type { SceneShaderSource } from '../kernel/forward-pass-variant.js';
// Optional CPU-side asset retention store enabling lossless GPU device-loss recovery
// for KernelStandardSceneRenderer without imposing memory overhead when disabled.

import type { KernelSamplerDesc } from './kernel-interfaces.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import type {
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardTextureInput,
  KernelTextureRegionUpdateInput,
} from './pipeline-types.js';

export interface RetainedCustomShader {
  readonly source?: SceneShaderSource;
  readonly code: string;
  readonly options: KernelStandardCustomShaderOptions;
  readonly derivedLazy?: boolean | undefined;
}

export interface RetainedMaterial {
  input: KernelStandardMaterialInput;
  readonly params: Float32Array;
}

export interface RetainedUiOverlay {
  readonly width: number;
  readonly height: number;
  readonly rgbaBytes: Uint8Array;
  readonly revision: number;
}

export interface RecoveryReplayTarget {
  registerCustomShader(
    key: KernelResourceKey,
    code: SceneShaderSource,
    options?: KernelStandardCustomShaderOptions,
  ): Result<unknown, KernelError>;
  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<unknown, KernelError>;
  ensureTexture(input: KernelStandardTextureInput): Result<unknown, KernelError>;
  ensureMesh(input: KernelStandardMeshInput): Result<unknown, KernelError>;
  ensureMaterialWithParams(
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<unknown, KernelError>;
  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    revision?: number,
  ): Result<boolean, KernelError>;
  setDebugLines(vertices: Float32Array | null): Result<void, KernelError>;
}

function cloneArrayBufferView<T extends ArrayBufferView>(view: T): T {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
  if (view instanceof Uint8Array) return bytes as unknown as T;
  const bpe = (view as { readonly BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT;
  if (typeof bpe === 'number' && bpe > 0 && bytes.byteLength % bpe === 0) {
    const Ctor = view.constructor as new (buf: ArrayBuffer, offset: number, length: number) => T;
    return new Ctor(bytes.buffer, 0, bytes.byteLength / bpe);
  }
  return bytes as unknown as T;
}

export class KernelStandardRecoveryStore {
  readonly enabled: boolean;
  readonly meshes = new Map<KernelResourceKey, KernelStandardMeshInput>();
  readonly textures = new Map<KernelResourceKey, KernelStandardTextureInput>();
  readonly samplers = new Map<KernelResourceKey, KernelSamplerDesc>();
  readonly materials = new Map<KernelResourceKey, RetainedMaterial>();
  lastUiOverlay: RetainedUiOverlay | undefined;
  lastDebugLines: Float32Array | undefined;

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  saveMesh(input: KernelStandardMeshInput): void {
    if (!this.enabled) return;
    this.meshes.set(input.key, {
      ...input,
      vertices: input.vertices.length > 0 ? input.vertices.slice() : input.vertices,
      ...(input.splitVertexData !== undefined
        ? { splitVertexData: input.splitVertexData.slice() }
        : {}),
      ...(input.indices !== undefined ? { indices: input.indices.slice() } : {}),
    });
  }

  deleteMesh(key: KernelResourceKey): void {
    if (this.enabled) this.meshes.delete(key);
  }

  saveTexture(input: KernelStandardTextureInput): void {
    if (!this.enabled) return;
    this.textures.set(input.key, {
      ...input,
      ...(input.rgbaBytes !== undefined ? { rgbaBytes: input.rgbaBytes.slice() } : {}),
      ...(input.data !== undefined ? { data: cloneArrayBufferView(input.data) } : {}),
    });
  }

  deleteTexture(key: KernelResourceKey): void {
    if (this.enabled) this.textures.delete(key);
  }

  patchTextureRegion(
    key: KernelResourceKey,
    region: KernelTextureRegionUpdateInput,
    dstBytesPerRow: number,
    dstRowsPerImage: number,
    bytesPerBlock: number,
    blockWidth: number,
    blockHeight: number,
  ): void {
    if (!this.enabled) return;
    const saved = this.textures.get(key);
    if (saved === undefined) return;
    const dstView = saved.data ?? saved.rgbaBytes;
    if (dstView === undefined) return;
    const dstRaw =
      dstView instanceof Uint8Array
        ? dstView
        : new Uint8Array(dstView.buffer, dstView.byteOffset, dstView.byteLength);
    const [ox, oy, oz] = region.origin;
    const [w, h, d] = region.size;
    if (w <= 0 || h <= 0 || d <= 0) return;
    const copyRowBytes = Math.ceil(w / blockWidth) * bytesPerBlock;
    const copyBlockRows = Math.ceil(h / blockHeight);
    const srcOffset = region.offset ?? 0;
    const srcRowStride = region.bytesPerRow;
    const srcImageStride = srcRowStride * (region.rowsPerImage ?? copyBlockRows);
    const dstLayerStride = dstBytesPerRow * dstRowsPerImage;
    const dstColByte = Math.floor(ox / blockWidth) * bytesPerBlock;
    const dstStartRow = Math.floor(oy / blockHeight);
    for (let layer = 0; layer < d; layer++) {
      const dstLayerBase = (oz + layer) * dstLayerStride;
      const srcLayerBase = srcOffset + layer * srcImageStride;
      for (let row = 0; row < copyBlockRows; row++) {
        const dstPos = dstLayerBase + (dstStartRow + row) * dstBytesPerRow + dstColByte;
        const srcPos = srcLayerBase + row * srcRowStride;
        if (
          srcPos >= 0 &&
          srcPos + copyRowBytes <= region.data.byteLength &&
          dstPos >= 0 &&
          dstPos + copyRowBytes <= dstRaw.byteLength
        ) {
          dstRaw.set(region.data.subarray(srcPos, srcPos + copyRowBytes), dstPos);
        }
      }
    }
  }

  saveSampler(key: KernelResourceKey, desc: KernelSamplerDesc): void {
    if (this.enabled) this.samplers.set(key, desc);
  }

  deleteSampler(key: KernelResourceKey): void {
    if (this.enabled) this.samplers.delete(key);
  }

  saveMaterial(input: KernelStandardMaterialInput, params: Float32Array): void {
    if (!this.enabled) return;
    const copy = new Float32Array(params.length);
    copy.set(params);
    this.materials.set(input.key, { input, params: copy });
  }

  updateMaterial(input: KernelStandardMaterialInput, params: Float32Array): void {
    if (!this.enabled) return;
    const existing = this.materials.get(input.key);
    if (existing !== undefined) {
      existing.input = input;
      existing.params.set(params);
    } else {
      this.saveMaterial(input, params);
    }
  }

  deleteMaterial(key: KernelResourceKey): void {
    if (this.enabled) this.materials.delete(key);
  }

  saveUiOverlay(width: number, height: number, rgbaBytes: Uint8Array, revision: number): void {
    if (!this.enabled) return;
    const existing = this.lastUiOverlay;
    let copy: Uint8Array;
    if (existing !== undefined && existing.rgbaBytes.byteLength === rgbaBytes.byteLength) {
      copy = existing.rgbaBytes;
      copy.set(rgbaBytes);
    } else {
      copy = rgbaBytes.slice();
    }
    this.lastUiOverlay = { width, height, rgbaBytes: copy, revision };
  }

  clearUiOverlay(): void {
    this.lastUiOverlay = undefined;
  }

  saveDebugLines(vertices: Float32Array | null): void {
    if (!this.enabled) return;
    this.lastDebugLines = vertices === null ? undefined : vertices.slice();
  }

  replay(
    target: RecoveryReplayTarget,
    customShaders: ReadonlyMap<KernelResourceKey, RetainedCustomShader>,
    uiOverlayActive: boolean,
  ): Result<void, KernelError> {
    for (const [key, cs] of customShaders) {
      if (cs.derivedLazy === true) continue;
      const r = target.registerCustomShader(key, cs.source ?? cs.code, cs.options);
      if (!r.ok) return r;
    }
    for (const [key, desc] of this.samplers) {
      const r = target.ensureSampler(key, desc);
      if (!r.ok) return r;
    }
    for (const texInput of this.textures.values()) {
      const r = target.ensureTexture(texInput);
      if (!r.ok) return r;
    }
    for (const meshInput of this.meshes.values()) {
      const r = target.ensureMesh(meshInput);
      if (!r.ok) return r;
    }
    for (const mat of this.materials.values()) {
      const r = target.ensureMaterialWithParams(mat.input, mat.params);
      if (!r.ok) return r;
    }
    if (uiOverlayActive && this.lastUiOverlay !== undefined) {
      const ui = this.lastUiOverlay;
      const r = target.setUiOverlayRgba(ui.width, ui.height, ui.rgbaBytes, ui.revision);
      if (!r.ok) return r;
    }
    if (this.lastDebugLines !== undefined) {
      const r = target.setDebugLines(this.lastDebugLines);
      if (!r.ok) return r;
    }
    return ok(undefined);
  }

  clear(): void {
    this.meshes.clear();
    this.textures.clear();
    this.samplers.clear();
    this.materials.clear();
    this.lastUiOverlay = undefined;
    this.lastDebugLines = undefined;
  }
}
