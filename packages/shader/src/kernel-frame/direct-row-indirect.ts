// Direct-row 4BGL GPU indirect draw helper for passes that submit scene objects via
// `pass.drawIndexedIndirect` without relying on opt-in HZB occlusion culling.
//
// Each derived shader keeps the exact 4BGL pipeline layout, vertex layout, material bind
// group (including custom displacement/alpha layouts), and scene storage buffers, replacing
// `s_instance_rows[inst]` with direct `inst` indexing so `firstInstance = sceneRow` selects
// the object's `SceneObjectGpu` row directly in `group(2) binding(0) s_objects`.

import type {
  KernelAssetApi,
  KernelGraphRasterEncoder,
  KernelShaderProgramDesc,
} from './kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  MaterialId,
  MeshId,
  ShaderProgramId,
} from './kernel-primitives.js';
import {
  RENDER_STATE_DEPTH_COMPARE_HI,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_PLANNER_METADATA_MASK,
  RENDER_STATE_SEEDED_EQUAL,
} from './kernel-primitives.js';
import { OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE } from './scene-delta.js';
import { extractFrustumPlanes } from './shadow-cache.js';
import type { CachedMeshRecord } from './standard-renderer-resources.js';

const GPU_USAGE_INDIRECT_COPY_DST = 0x0100 | 0x0008;
const BGL_SLOT_VIEW = 0;
const BGL_SLOT_MATERIAL = 1;
const INDIRECT_STRIDE_WORDS = 5;
const INDIRECT_STRIDE_BYTES = INDIRECT_STRIDE_WORDS * 4;
const INITIAL_INDIRECT_CAPACITY = 1024;

const INDIRECT_DEPTH_COMPARE_MASK = (0x3 << 1) | RENDER_STATE_DEPTH_COMPARE_HI;

function resolveIndirectRenderStateBits(renderStateBits: number, seededDepth: boolean): number {
  let bits = renderStateBits;
  if (seededDepth && (bits & RENDER_STATE_DEPTH_WRITE) !== 0) {
    const cmp = ((bits >>> 1) & 0x3) | (((bits >>> 7) & 0x1) << 2);
    if (cmp !== 3) {
      if ((bits & RENDER_STATE_SEEDED_EQUAL) !== 0) {
        bits =
          (bits & ~(RENDER_STATE_DEPTH_WRITE | INDIRECT_DEPTH_COMPARE_MASK)) |
          RENDER_STATE_DEPTH_EQUAL;
      } else {
        const wasLegacyWriteOnly =
          (bits & ~RENDER_STATE_PLANNER_METADATA_MASK) === RENDER_STATE_DEPTH_WRITE;
        bits &= ~RENDER_STATE_DEPTH_WRITE;
        if (wasLegacyWriteOnly) {
          bits |= RENDER_STATE_DEPTH_GREATER_EQUAL;
        }
      }
    }
  }
  return (bits & ~RENDER_STATE_PLANNER_METADATA_MASK) >>> 0;
}

export interface DirectRowIndirectDrawOptions {
  readonly queueMin: number;
  readonly queueMax: number;
  readonly layerMask: number;
  readonly viewUniformOffset: number;
  readonly viewUniformLength: number;
  readonly extraBindings: BindingSetId | 0;
  readonly overrideShader?: ShaderProgramId | undefined;
  readonly passAttachmentId: number;
  readonly viewProj: Float32Array;
  readonly seededDepth?: boolean | undefined;
  readonly recordMainPassDraws?: boolean | undefined;
}

export interface DirectRowIndirectObjectInfo {
  readonly meshId: MeshId;
  readonly materialId: MaterialId;
  readonly submeshStart: number;
  readonly queue: number;
  readonly baseQueue?: number | undefined;
  readonly layerMask: number;
  readonly objFlags: number;
  readonly world: Float32Array;
  readonly offset: number;
  readonly shadowBoundsWorld?: Float32Array | undefined;
  readonly localBoundsMin: readonly [number, number, number];
  readonly localBoundsMax: readonly [number, number, number];
  readonly skinned: boolean;
}

export interface DirectRowIndirectMaterialMeta {
  readonly shaderProgramId: ShaderProgramId;
  readonly renderStateBits: number;
}

export interface DirectRowEncodedDrawSnapshot {
  readonly sceneRow: number;
  readonly meshId: MeshId;
  readonly materialId: MaterialId;
  readonly indexCount: number;
  readonly instanceCount: number;
  readonly firstIndex: number;
  readonly baseVertex: number;
  readonly byteOffset: number;
}

interface PreparedIndirectDraw {
  sceneRow: number;
  meshId: MeshId;
  materialId: MaterialId;
  shaderId: ShaderProgramId;
  renderStateBits: number;
  vertexLayoutId: number;
  isUint32Index: boolean;
  indexCount: number;
  firstIndex: number;
  baseVertex: number;
  byteOffset: number;
}

function worldAabbIntersectsFrustum(
  world: Float32Array,
  off: number,
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  planes24: Float32Array,
): boolean {
  const m0 = world[off] as number;
  const m1 = world[off + 1] as number;
  const m2 = world[off + 2] as number;
  const m4 = world[off + 4] as number;
  const m5 = world[off + 5] as number;
  const m6 = world[off + 6] as number;
  const m8 = world[off + 8] as number;
  const m9 = world[off + 9] as number;
  const m10 = world[off + 10] as number;
  const m12 = world[off + 12] as number;
  const m13 = world[off + 13] as number;
  const m14 = world[off + 14] as number;

  const cx = (bMin[0] + bMax[0]) * 0.5;
  const cy = (bMin[1] + bMax[1]) * 0.5;
  const cz = (bMin[2] + bMax[2]) * 0.5;
  const hx = (bMax[0] - bMin[0]) * 0.5;
  const hy = (bMax[1] - bMin[1]) * 0.5;
  const hz = (bMax[2] - bMin[2]) * 0.5;

  const wcx = m0 * cx + m4 * cy + m8 * cz + m12;
  const wcy = m1 * cx + m5 * cy + m9 * cz + m13;
  const wcz = m2 * cx + m6 * cy + m10 * cz + m14;

  const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
  const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
  const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;

  for (let p = 0; p < 24; p += 4) {
    const nx = planes24[p] as number;
    const ny = planes24[p + 1] as number;
    const nz = planes24[p + 2] as number;
    const d = planes24[p + 3] as number;
    const dist = nx * wcx + ny * wcy + nz * wcz + d;
    const radius = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
    if (dist + radius < 0) return false;
  }
  return true;
}

export class DirectRowIndirectDrawPool {
  private readonly shaderDescs = new Map<ShaderProgramId, KernelShaderProgramDesc>();
  private readonly directRowShaders = new Map<ShaderProgramId, ShaderProgramId>();
  private readonly slotByDrawKey = new Map<string, number>();
  private readonly lastMainDrawsByRow = new Map<number, DirectRowEncodedDrawSnapshot>();
  private readonly retiredBuffers: BufferId[] = [];
  private readonly frustumScratch = new Float32Array(24);
  private readonly viewDynScratch = new Uint32Array(2);
  private readonly prepared: PreparedIndirectDraw[] = [];
  private preparedCount = 0;

  private indirectBuf: BufferId | undefined;
  private indirectCapDraws = 0;
  private indirectWords = new Uint32Array(INITIAL_INDIRECT_CAPACITY * INDIRECT_STRIDE_WORDS);
  private slotCount = 0;
  private uploadedSlotCount = 0;
  private inBatch = false;

  constructor(private readonly assets: KernelAssetApi) {}

  /** Wraps `KernelAssetApi` so lazy shader registrations are captured for direct-row derivation. */
  wrapAssets(base: KernelAssetApi): KernelAssetApi {
    return new Proxy(base, {
      get: (target, prop, receiver) => {
        if (prop === 'registerShaderProgram') {
          return (desc: KernelShaderProgramDesc) => {
            const res = target.registerShaderProgram(desc);
            if (res.ok) this.recordShaderDesc(res.value, desc);
            return res;
          };
        }
        if (prop === 'destroyShaderProgram') {
          return (id: ShaderProgramId) => {
            this.deleteShaderDesc(id);
            return target.destroyShaderProgram(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  recordShaderDesc(id: ShaderProgramId, desc: KernelShaderProgramDesc): void {
    this.shaderDescs.set(id, desc);
  }

  deleteShaderDesc(id: ShaderProgramId): void {
    this.shaderDescs.delete(id);
    const derived = this.directRowShaders.get(id);
    if (derived !== undefined) {
      this.assets.destroyShaderProgram(derived);
      this.directRowShaders.delete(id);
    }
  }

  beginBatch(): void {
    this.destroyRetiredBuffers();
    this.inBatch = true;
    this.slotCount = 0;
    this.uploadedSlotCount = 0;
    this.slotByDrawKey.clear();
  }

  endBatch(): void {
    this.inBatch = false;
    this.slotCount = 0;
    this.uploadedSlotCount = 0;
    this.slotByDrawKey.clear();
  }

  beginView(): void {
    this.lastMainDrawsByRow.clear();
    this.slotByDrawKey.clear();
    if (!this.inBatch) {
      this.destroyRetiredBuffers();
      this.slotCount = 0;
      this.uploadedSlotCount = 0;
    }
  }

  private getDirectRowShader(shaderId: ShaderProgramId): ShaderProgramId | undefined {
    const cached = this.directRowShaders.get(shaderId);
    if (cached !== undefined) return cached;
    const desc = this.shaderDescs.get(shaderId);
    if (desc === undefined || !desc.code.includes('s_instance_rows[inst]')) return undefined;
    const patchedCode = desc.code.replaceAll('s_instance_rows[inst]', 'inst');
    const reg = this.assets.registerShaderProgram({
      ...desc,
      code: patchedCode,
      label: `${desc.label ?? 'standard'}.direct-row`,
    });
    if (!reg.ok) return undefined;
    this.directRowShaders.set(shaderId, reg.value);
    return reg.value;
  }

  private ensureIndirectCapacity(neededDraws: number): BufferId | undefined {
    if (this.indirectBuf !== undefined && neededDraws <= this.indirectCapDraws) {
      return this.indirectBuf;
    }
    let nextCap = Math.max(INITIAL_INDIRECT_CAPACITY, this.indirectCapDraws);
    while (nextCap < neededDraws) nextCap *= 2;
    if (this.indirectWords.length < nextCap * INDIRECT_STRIDE_WORDS) {
      const nextWords = new Uint32Array(nextCap * INDIRECT_STRIDE_WORDS);
      nextWords.set(this.indirectWords.subarray(0, this.slotCount * INDIRECT_STRIDE_WORDS));
      this.indirectWords = nextWords;
    }
    const created = this.assets.createBuffer({
      size: nextCap * INDIRECT_STRIDE_BYTES,
      usage: GPU_USAGE_INDIRECT_COPY_DST,
      label: 'kernel.4bgl.direct-row-indirect',
    });
    if (!created.ok) return undefined;
    if (this.indirectBuf !== undefined) {
      if (this.inBatch) {
        this.retiredBuffers.push(this.indirectBuf);
      } else {
        this.assets.destroyBuffer(this.indirectBuf);
      }
    }
    this.indirectBuf = created.value;
    this.indirectCapDraws = nextCap;
    // Upload full active prefix into the new buffer so any reused slots are valid.
    this.uploadedSlotCount = 0;
    return this.indirectBuf;
  }

  private allocateDrawSlot(
    indexCount: number,
    firstIndex: number,
    baseVertex: number,
    sceneRow: number,
  ): number {
    const key = `${indexCount}:${firstIndex}:${baseVertex}:${sceneRow}`;
    const existing = this.slotByDrawKey.get(key);
    if (existing !== undefined) return existing;
    const slotIndex = this.slotCount;
    const needed = slotIndex + 1;
    if (this.indirectWords.length < needed * INDIRECT_STRIDE_WORDS) {
      let nextCap = Math.max(INITIAL_INDIRECT_CAPACITY, this.indirectCapDraws || 1);
      while (nextCap < needed) nextCap *= 2;
      const nextWords = new Uint32Array(nextCap * INDIRECT_STRIDE_WORDS);
      nextWords.set(this.indirectWords.subarray(0, slotIndex * INDIRECT_STRIDE_WORDS));
      this.indirectWords = nextWords;
    }
    const base = slotIndex * INDIRECT_STRIDE_WORDS;
    this.indirectWords[base] = indexCount >>> 0;
    this.indirectWords[base + 1] = 1;
    this.indirectWords[base + 2] = firstIndex >>> 0;
    this.indirectWords[base + 3] = (baseVertex | 0) >>> 0;
    this.indirectWords[base + 4] = sceneRow >>> 0;
    const byteOffset = slotIndex * INDIRECT_STRIDE_BYTES;
    this.slotByDrawKey.set(key, byteOffset);
    this.slotCount = needed;
    return byteOffset;
  }

  encodeDraws(
    pass: KernelGraphRasterEncoder,
    opts: DirectRowIndirectDrawOptions,
    rowToObjectId: ArrayLike<number>,
    resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined,
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>,
  ): boolean {
    if (
      this.assets.sceneCulling !== undefined &&
      !this.assets.sceneCulling.supportsIndirectDraws()
    ) {
      return false;
    }

    const rowCount = rowToObjectId.length;
    if (rowCount === 0) return true;

    if (
      !this.collectPreparedRows(opts, rowToObjectId, resolveObject, meshesById, materialMetaById)
    ) {
      return false;
    }

    if (this.preparedCount === 0) return true;

    // Shader registration can grow WASM memory and detach the borrowed scene rows.
    // Finish reading them before resolving any cold shader in the slot pass.
    for (let i = 0; i < this.preparedCount; i++) {
      const entry = this.prepared[i] as PreparedIndirectDraw;
      const directShaderId = this.getDirectRowShader(entry.shaderId);
      if (directShaderId === undefined) return false;
      entry.shaderId = directShaderId;
      entry.byteOffset = this.allocateDrawSlot(
        entry.indexCount,
        entry.firstIndex,
        entry.baseVertex,
        entry.sceneRow,
      );
    }

    const buf = this.ensureIndirectCapacity(this.slotCount);
    if (buf === undefined) return false;

    if (this.slotCount > this.uploadedSlotCount) {
      const startWord = this.uploadedSlotCount * INDIRECT_STRIDE_WORDS;
      const wordCount = (this.slotCount - this.uploadedSlotCount) * INDIRECT_STRIDE_WORDS;
      const bytes = new Uint8Array(
        this.indirectWords.buffer,
        this.indirectWords.byteOffset + startWord * 4,
        wordCount * 4,
      );
      this.assets.writeBuffer(buf, this.uploadedSlotCount * INDIRECT_STRIDE_BYTES, bytes);
      this.uploadedSlotCount = this.slotCount;
    }

    // Bind 4BGL Group 0 (View UBO + optional shadow/scene extraBindings) once for the draw list.
    this.viewDynScratch[0] = opts.viewUniformOffset >>> 0;
    this.viewDynScratch[1] = 0;
    pass.setBindGroup(BGL_SLOT_VIEW, opts.extraBindings as BindingSetId, this.viewDynScratch);

    let curShader = -1;
    let curState = -1;
    let curLayout = -1;
    let curMat = -1;
    let curMesh = -1;

    for (let i = 0; i < this.preparedCount; i++) {
      const d = this.prepared[i] as PreparedIndirectDraw;
      if (
        d.shaderId !== curShader ||
        d.renderStateBits !== curState ||
        d.vertexLayoutId !== curLayout
      ) {
        curShader = d.shaderId;
        curState = d.renderStateBits;
        curLayout = d.vertexLayoutId;
        pass.setShaderPipeline(
          d.shaderId,
          d.renderStateBits,
          opts.passAttachmentId,
          d.vertexLayoutId,
        );
      }
      if (d.materialId !== curMat) {
        curMat = d.materialId;
        pass.setBindGroup(BGL_SLOT_MATERIAL, d.materialId as unknown as BindingSetId);
      }
      if (d.meshId !== curMesh) {
        curMesh = d.meshId;
        pass.setVertexBuffer(0, d.meshId, 0);
        pass.setIndexBuffer(d.meshId, d.isUint32Index, 0, false);
      }
      pass.drawIndexedIndirect(buf, d.byteOffset);
    }

    // Record actual main-view opaque GBuffer/forward draws for R1 inventory accounting.
    if (opts.recordMainPassDraws === true) {
      for (let i = 0; i < this.preparedCount; i++) {
        const d = this.prepared[i] as PreparedIndirectDraw;
        this.lastMainDrawsByRow.set(d.sceneRow, {
          sceneRow: d.sceneRow,
          meshId: d.meshId,
          materialId: d.materialId,
          indexCount: d.indexCount,
          instanceCount: 1,
          firstIndex: d.firstIndex,
          baseVertex: d.baseVertex,
          byteOffset: d.byteOffset,
        });
      }
    }

    return true;
  }

  private collectPreparedRows(
    opts: DirectRowIndirectDrawOptions,
    rowToObjectId: ArrayLike<number>,
    resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined,
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>,
  ): boolean {
    extractFrustumPlanes(opts.viewProj, this.frustumScratch);
    this.preparedCount = 0;
    const rowCount = rowToObjectId.length;
    for (let sceneRow = 0; sceneRow < rowCount; sceneRow++) {
      const objectId = rowToObjectId[sceneRow];
      if (!objectId) continue;
      const obj = resolveObject(objectId);
      if (obj === undefined || !this.isRowVisibleInPass(obj, opts)) continue;
      if (!this.appendPreparedRow(sceneRow, obj, opts, meshesById, materialMetaById)) {
        return false;
      }
    }
    return true;
  }

  private isRowVisibleInPass(
    obj: DirectRowIndirectObjectInfo,
    opts: DirectRowIndirectDrawOptions,
  ): boolean {
    if ((obj.objFlags & OBJ_FLAG_VISIBLE) === 0) return false;
    if (obj.queue < opts.queueMin || obj.queue > opts.queueMax) return false;
    if ((obj.layerMask & opts.layerMask) === 0) return false;
    if ((obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0) return true;
    return worldAabbIntersectsFrustum(
      obj.world,
      obj.offset,
      obj.localBoundsMin,
      obj.localBoundsMax,
      this.frustumScratch,
    );
  }

  private appendPreparedRow(
    sceneRow: number,
    obj: DirectRowIndirectObjectInfo,
    opts: DirectRowIndirectDrawOptions,
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>,
  ): boolean {
    const mesh = meshesById.get(obj.meshId);
    const matMeta = materialMetaById.get(obj.materialId);
    if (mesh === undefined || matMeta === undefined) return false;
    const sub = mesh.submeshes[obj.submeshStart];
    const indexCount = sub !== undefined ? sub.indexCount : mesh.indexCount;
    if (indexCount <= 0) return false;
    const baseShaderId =
      opts.overrideShader !== undefined && opts.overrideShader !== 0
        ? opts.overrideShader
        : matMeta.shaderProgramId;
    let entry = this.prepared[this.preparedCount];
    if (entry === undefined) {
      entry = {
        sceneRow: 0,
        meshId: obj.meshId,
        materialId: obj.materialId,
        shaderId: baseShaderId,
        renderStateBits: 0,
        vertexLayoutId: 1,
        isUint32Index: false,
        indexCount: 0,
        firstIndex: 0,
        baseVertex: 0,
        byteOffset: 0,
      };
      this.prepared[this.preparedCount] = entry;
    }
    entry.sceneRow = sceneRow;
    entry.meshId = obj.meshId;
    entry.materialId = obj.materialId;
    entry.shaderId = baseShaderId;
    entry.renderStateBits = resolveIndirectRenderStateBits(
      matMeta.renderStateBits,
      opts.seededDepth === true,
    );
    entry.vertexLayoutId = mesh.skinned ? 2 : 1;
    entry.isUint32Index = mesh.isUint32Index;
    entry.indexCount = indexCount;
    entry.firstIndex = sub !== undefined ? sub.firstIndex : 0;
    entry.baseVertex = sub !== undefined ? sub.baseVertex : 0;
    this.preparedCount += 1;
    return true;
  }

  private destroyRetiredBuffers(): void {
    for (let i = 0; i < this.retiredBuffers.length; i++) {
      const id = this.retiredBuffers[i];
      if (id !== undefined) this.assets.destroyBuffer(id);
    }
    this.retiredBuffers.length = 0;
  }

  beginFrame(): void {
    this.lastMainDrawsByRow.clear();
  }

  getLastMainDrawsBySceneRow(): ReadonlyMap<number, DirectRowEncodedDrawSnapshot> {
    return this.lastMainDrawsByRow;
  }

  resetForRecovery(): void {
    this.lastMainDrawsByRow.clear();
    this.shaderDescs.clear();
    this.directRowShaders.clear();
    this.slotByDrawKey.clear();
    this.retiredBuffers.length = 0;
    this.indirectBuf = undefined;
    this.indirectCapDraws = 0;
    this.slotCount = 0;
    this.uploadedSlotCount = 0;
    this.inBatch = false;
  }

  dispose(): void {
    this.destroyRetiredBuffers();
    if (this.indirectBuf !== undefined) {
      this.assets.destroyBuffer(this.indirectBuf);
      this.indirectBuf = undefined;
    }
    for (const derived of this.directRowShaders.values()) {
      this.assets.destroyShaderProgram(derived);
    }
    this.directRowShaders.clear();
    this.shaderDescs.clear();
    this.slotByDrawKey.clear();
    this.indirectCapDraws = 0;
    this.slotCount = 0;
    this.uploadedSlotCount = 0;
    this.inBatch = false;
  }
}
