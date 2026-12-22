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
} from './pipeline-types.js';

export interface RetainedCustomShader {
  readonly source?: SceneShaderSource;
  readonly code: string;
  readonly options: KernelStandardCustomShaderOptions;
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
    if (this.enabled) this.meshes.set(input.key, input);
  }

  deleteMesh(key: KernelResourceKey): void {
    if (this.enabled) this.meshes.delete(key);
  }

  saveTexture(input: KernelStandardTextureInput): void {
    if (this.enabled) this.textures.set(input.key, input);
  }

  deleteTexture(key: KernelResourceKey): void {
    if (this.enabled) this.textures.delete(key);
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
