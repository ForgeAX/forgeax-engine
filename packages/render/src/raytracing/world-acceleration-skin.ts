import { mat4 } from '@forgeax/engine-math';
import type {
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  RhiCommandEncoder,
  RhiDevice,
  RhiError,
  ShaderModule,
} from '@forgeax/engine-rhi';
import { type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { meshAttributeChannels } from '../publication/packed-rows-mesh';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { RenderSceneSlot } from '../scene/render-scene-types';
import type { SkinSceneFrame } from '../scene/skin-scene-inputs';
import type { PreparedWorldAcceleration } from './renderer-world-acceleration';
import { type RayReferenceError, rayReferenceFailure } from './scene';
import type { SceneFieldDeformingSource } from './scene-field-projection';

const STORAGE = 0x80;
const UNIFORM = 0x40;
const COPY_DST = 0x8;

/**
 * Portable WGSL compute shaders for zero-CPU-readback skinned BLAS refit:
 * 1. `skinDeformVertices`: linear blend skinning from bind-pose vertices + GPU joint palette
 *    directly into a `BLAS_INPUT | STORAGE` vertex buffer.
 * 2. `computeDeformedFaceNormals`: derives exact object-space unit triangle face normals
 *    directly into `WorldAcceleration.faceNormals` at the geometry's allocated slice.
 */
export const WORLD_SKIN_DEFORM_WGSL = `
struct SkinDeformParams {
  vertexCount: u32,
  triangleCount: u32,
  faceNormalOffset: u32,
  jointCount: u32,
}
@group(0) @binding(0) var<uniform> params: SkinDeformParams;
@group(0) @binding(1) var<storage, read> restPositions: array<f32>;
@group(0) @binding(2) var<storage, read> jointIndices: array<vec4u>;
@group(0) @binding(3) var<storage, read> jointWeights: array<vec4f>;
@group(0) @binding(4) var<storage, read> jointMatrices: array<mat4x4f>;
@group(0) @binding(5) var<storage, read_write> outPositions: array<f32>;

@compute @workgroup_size(64)
fn skinDeformVertices(@builtin(global_invocation_id) gid: vec3u) {
  let v = gid.x;
  if (v >= params.vertexCount) { return; }
  let base = v * 3u;
  let pos = vec4f(restPositions[base], restPositions[base + 1u], restPositions[base + 2u], 1.0);
  let ji = jointIndices[v];
  let jw = jointWeights[v];
  let maxJ = max(params.jointCount, 1u) - 1u;
  let j0 = min(ji.x, maxJ);
  let j1 = min(ji.y, maxJ);
  let j2 = min(ji.z, maxJ);
  let j3 = min(ji.w, maxJ);
  let wSum = jw.x + jw.y + jw.z + jw.w;
  var deformed = pos.xyz;
  if (wSum > 1e-6) {
    let invW = 1.0 / wSum;
    deformed =
      (jointMatrices[j0] * pos).xyz * (jw.x * invW) +
      (jointMatrices[j1] * pos).xyz * (jw.y * invW) +
      (jointMatrices[j2] * pos).xyz * (jw.z * invW) +
      (jointMatrices[j3] * pos).xyz * (jw.w * invW);
  }
  outPositions[base] = deformed.x;
  outPositions[base + 1u] = deformed.y;
  outPositions[base + 2u] = deformed.z;
}

@group(0) @binding(6) var<storage, read> indices: array<u32>;
@group(0) @binding(7) var<storage, read_write> faceNormals: array<vec4f>;

@compute @workgroup_size(64)
fn computeDeformedFaceNormals(@builtin(global_invocation_id) gid: vec3u) {
  let tri = gid.x;
  if (tri >= params.triangleCount) { return; }
  let i0 = indices[tri * 3u] * 3u;
  let i1 = indices[tri * 3u + 1u] * 3u;
  let i2 = indices[tri * 3u + 2u] * 3u;
  let p0 = vec3f(outPositions[i0], outPositions[i0 + 1u], outPositions[i0 + 2u]);
  let p1 = vec3f(outPositions[i1], outPositions[i1 + 1u], outPositions[i1 + 2u]);
  let p2 = vec3f(outPositions[i2], outPositions[i2 + 1u], outPositions[i2 + 2u]);
  let crossN = cross(p1 - p0, p2 - p0);
  let len = length(crossN);
  let unitN = select(vec3f(0.0, 1.0, 0.0), crossN / len, len > 1e-12);
  faceNormals[params.faceNormalOffset + tri] = vec4f(unitN, 0.0);
}
`;

export interface WorldSkinGeometryInput {
  readonly restPositions: Float32Array;
  readonly jointIndices: Uint16Array | Uint32Array;
  readonly jointWeights: Float32Array;
  readonly maxJoints: number;
}

export interface WorldSkinRefitTarget {
  readonly vertexBuffer: Buffer;
  readonly indexBuffer: Buffer;
  readonly faceNormals: Buffer;
  readonly faceNormalOffset: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export interface WorldSkinMeshBinding {
  readonly vertexCount: number;
  readonly maxJoints: number;
  /** Upload bone matrices (`jointCount * 16` f32s) and encode GPU skinning + normal update. */
  record(
    encoder: RhiCommandEncoder,
    target: WorldSkinRefitTarget,
    jointMatrices: Float32Array | Buffer,
    jointCount?: number,
  ): Result<void, RhiError | RayReferenceError>;
  dispose(): void;
}

export interface WorldSkinDeformer {
  createBinding(
    input: WorldSkinGeometryInput,
  ): Result<WorldSkinMeshBinding, RhiError | RayReferenceError>;
  dispose(): void;
}

/** Shared GPU compute pipelines for skinned BLAS refit (one instance per device). */
export function createWorldSkinDeformer(
  device: RhiDevice,
  module: ShaderModule,
): Result<WorldSkinDeformer, RhiError> {
  const skinLayout = device.createBindGroupLayout({
    label: 'world.skin.deform.bgl',
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      { binding: 1, visibility: 4, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: 4, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: 4, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: 4, buffer: { type: 'storage' } },
    ],
  });
  if (!skinLayout.ok) return skinLayout;
  const normalLayout = device.createBindGroupLayout({
    label: 'world.skin.normals.bgl',
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      { binding: 5, visibility: 4, buffer: { type: 'storage' } },
      { binding: 6, visibility: 4, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: 4, buffer: { type: 'storage' } },
    ],
  });
  if (!normalLayout.ok) return normalLayout;
  const skinPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [skinLayout.value] });
  if (!skinPipeLayout.ok) return skinPipeLayout;
  const normalPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [normalLayout.value] });
  if (!normalPipeLayout.ok) return normalPipeLayout;
  const skinPipeline = device.createComputePipeline({
    label: 'world.skin.deform',
    layout: skinPipeLayout.value,
    compute: { module, entryPoint: 'skinDeformVertices' },
  });
  if (!skinPipeline.ok) return skinPipeline;
  const normalPipeline = device.createComputePipeline({
    label: 'world.skin.normals',
    layout: normalPipeLayout.value,
    compute: { module, entryPoint: 'computeDeformedFaceNormals' },
  });
  if (!normalPipeline.ok) return normalPipeline;

  return ok(
    makeDeformer(
      device,
      skinLayout.value,
      normalLayout.value,
      skinPipeline.value,
      normalPipeline.value,
    ),
  );
}

function makeDeformer(
  device: RhiDevice,
  skinLayout: BindGroupLayout,
  normalLayout: BindGroupLayout,
  skinPipeline: ComputePipeline,
  normalPipeline: ComputePipeline,
): WorldSkinDeformer {
  const bindings = new Set<WorldSkinMeshBinding>();
  const makeBuffer = (label: string, size: number, usage: number) =>
    device.createBuffer({ label, size: Math.max(16, size), usage });

  return {
    createBinding(input) {
      const vertexCount = input.restPositions.length / 3;
      if (
        !Number.isInteger(vertexCount) ||
        vertexCount < 3 ||
        input.jointIndices.length !== vertexCount * 4 ||
        input.jointWeights.length !== vertexCount * 4 ||
        !Number.isSafeInteger(input.maxJoints) ||
        input.maxJoints < 1
      ) {
        return rayReferenceFailure(
          'world skin binding requires matched float32x3 positions and vec4 joint data',
        );
      }
      const jointU32 =
        input.jointIndices instanceof Uint32Array
          ? input.jointIndices
          : Uint32Array.from(input.jointIndices);
      const restBuf = makeBuffer(
        'world.skin.rest',
        input.restPositions.byteLength,
        STORAGE | COPY_DST,
      );
      const idxBuf = makeBuffer('world.skin.joints', jointU32.byteLength, STORAGE | COPY_DST);
      const wgtBuf = makeBuffer(
        'world.skin.weights',
        input.jointWeights.byteLength,
        STORAGE | COPY_DST,
      );
      const palBuf = makeBuffer('world.skin.palette', input.maxJoints * 64, STORAGE | COPY_DST);
      const paramBuf = makeBuffer('world.skin.params', 16, UNIFORM | COPY_DST);
      const created = [restBuf, idxBuf, wgtBuf, palBuf, paramBuf];
      const cleanup = () => {
        for (const r of created) if (r.ok) device.destroyBuffer(r.value);
      };
      if (!restBuf.ok) {
        cleanup();
        return restBuf;
      }
      if (!idxBuf.ok) {
        cleanup();
        return idxBuf;
      }
      if (!wgtBuf.ok) {
        cleanup();
        return wgtBuf;
      }
      if (!palBuf.ok) {
        cleanup();
        return palBuf;
      }
      if (!paramBuf.ok) {
        cleanup();
        return paramBuf;
      }
      for (const [buf, bytes] of [
        [restBuf.value, input.restPositions],
        [idxBuf.value, jointU32],
        [wgtBuf.value, input.jointWeights],
      ] as const) {
        const w = device.queue.writeBuffer(buf, 0, bytes);
        if (!w.ok) {
          cleanup();
          return w;
        }
      }
      const paramWords = new Uint32Array(4);
      const binding: WorldSkinMeshBinding = {
        vertexCount,
        maxJoints: input.maxJoints,
        record(encoder, target, jointMatrices, jointCount) {
          if (target.vertexCount !== vertexCount)
            return rayReferenceFailure('world skin refit target vertex count mismatch');
          let palette: Buffer;
          let activeJoints: number;
          if (jointMatrices instanceof Float32Array) {
            activeJoints = jointCount ?? Math.floor(jointMatrices.length / 16);
            if (activeJoints < 1 || activeJoints > input.maxJoints)
              return rayReferenceFailure('world skin joint palette exceeds binding maxJoints');
            const wrote = device.queue.writeBuffer(
              palBuf.value,
              0,
              jointMatrices.subarray(0, activeJoints * 16),
            );
            if (!wrote.ok) return wrote;
            palette = palBuf.value;
          } else {
            activeJoints = jointCount ?? input.maxJoints;
            palette = jointMatrices;
          }
          paramWords[0] = vertexCount;
          paramWords[1] = target.triangleCount;
          paramWords[2] = target.faceNormalOffset;
          paramWords[3] = activeJoints;
          const wp = device.queue.writeBuffer(paramBuf.value, 0, paramWords);
          if (!wp.ok) return wp;
          const skinGroup = device.createBindGroup({
            layout: skinLayout,
            entries: [
              { binding: 0, resource: { kind: 'buffer', value: { buffer: paramBuf.value } } },
              { binding: 1, resource: { kind: 'buffer', value: { buffer: restBuf.value } } },
              { binding: 2, resource: { kind: 'buffer', value: { buffer: idxBuf.value } } },
              { binding: 3, resource: { kind: 'buffer', value: { buffer: wgtBuf.value } } },
              { binding: 4, resource: { kind: 'buffer', value: { buffer: palette } } },
              { binding: 5, resource: { kind: 'buffer', value: { buffer: target.vertexBuffer } } },
            ],
          });
          if (!skinGroup.ok) return skinGroup;
          const normalGroup = device.createBindGroup({
            layout: normalLayout,
            entries: [
              { binding: 0, resource: { kind: 'buffer', value: { buffer: paramBuf.value } } },
              { binding: 5, resource: { kind: 'buffer', value: { buffer: target.vertexBuffer } } },
              { binding: 6, resource: { kind: 'buffer', value: { buffer: target.indexBuffer } } },
              { binding: 7, resource: { kind: 'buffer', value: { buffer: target.faceNormals } } },
            ],
          });
          if (!normalGroup.ok) return normalGroup;
          const p1 = encoder.beginComputePass({ label: 'world.skin.deform' });
          p1.setPipeline(skinPipeline);
          p1.setBindGroup(0, skinGroup.value);
          p1.dispatchWorkgroups(Math.ceil(vertexCount / 64));
          p1.end();
          const p2 = encoder.beginComputePass({ label: 'world.skin.normals' });
          p2.setPipeline(normalPipeline);
          p2.setBindGroup(0, normalGroup.value);
          p2.dispatchWorkgroups(Math.ceil(target.triangleCount / 64));
          p2.end();
          return ok(undefined);
        },
        dispose() {
          bindings.delete(binding);
          cleanup();
        },
      };
      bindings.add(binding);
      return ok(binding);
    },
    dispose() {
      for (const b of [...bindings]) b.dispose();
    },
  };
}

/** Disjoint ID base so dynamic skinned BLAS/TLAS entries never collide with static field IDs. */
const SKIN_ACCELERATION_ID_BASE = 0x4000_0000;

interface TrackedSkinnedSlot {
  readonly slot: number;
  readonly assetHandle: number;
  readonly assetRevision: number;
  readonly geometryId: number;
  readonly instanceId: number;
  readonly binding: WorldSkinMeshBinding;
  readonly palette: Float32Array;
  readonly jointCount: number;
  readonly lastTransform: Float32Array;
  lastSkinRevision: number;
}

export interface WorldSkinnedAccelerationTracker {
  readonly activeCount: () => number;
  sync(input: {
    readonly deforming: readonly SceneFieldDeformingSource[];
    readonly slotAt: (slot: number) => RenderSceneSlot | undefined;
    readonly skin: SkinSceneFrame | undefined;
    readonly sourceScope: RenderResourceScope;
  }): void;
  dispose(): void;
}

function decodeSkinWeights(raw: unknown, expectedLength: number): Float32Array | undefined {
  if (raw instanceof Float32Array && raw.length === expectedLength) return raw;
  if (raw instanceof Uint8Array && raw.length === expectedLength) {
    const out = new Float32Array(expectedLength);
    for (let i = 0; i < expectedLength; i++) out[i] = (raw[i] ?? 0) / 255;
    return out;
  }
  if (raw instanceof Uint16Array && raw.length === expectedLength) {
    const out = new Float32Array(expectedLength);
    for (let i = 0; i < expectedLength; i++) out[i] = (raw[i] ?? 0) / 65535;
    return out;
  }
  return undefined;
}

function decodeSkinIndices(
  raw: unknown,
  expectedLength: number,
): Uint16Array | Uint32Array | undefined {
  if ((raw instanceof Uint16Array || raw instanceof Uint32Array) && raw.length === expectedLength)
    return raw;
  if (raw instanceof Uint8Array && raw.length === expectedLength) return Uint16Array.from(raw);
  return undefined;
}

function matricesEqual(a: Float32Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Synchronizes animated skinned meshes (`SceneFieldRows.deforming`) into
 * `PreparedWorldAcceleration` dynamic BLAS entries with zero CPU readback.
 * Zero-cost fast path when no skinned entities exist in the scene.
 */
export function createWorldSkinnedAccelerationTracker(
  deformer: WorldSkinDeformer,
  acceleration: PreparedWorldAcceleration,
): WorldSkinnedAccelerationTracker {
  const tracked = new Map<number, TrackedSkinnedSlot>();
  const matScratch = mat4.create();
  const liveSlots = new Set<number>();

  const retireSlot = (slot: number): void => {
    const entry = tracked.get(slot);
    if (entry === undefined) return;
    tracked.delete(slot);
    acceleration.removeDynamic(entry.instanceId);
    entry.binding.dispose();
  };

  const admitSlot = (
    slot: number,
    row: RenderSceneSlot,
    mesh: MeshAsset,
    assetRevision: number,
    jointCount: number,
  ): TrackedSkinnedSlot | undefined => {
    const channels = meshAttributeChannels(mesh);
    const positions = channels.position;
    if (!(positions instanceof Float32Array) || positions.length < 9) return undefined;
    const expected = (positions.length / 3) * 4;
    const jointIndices = decodeSkinIndices(channels.skinIndex, expected);
    const jointWeights = decodeSkinWeights(channels.skinWeight, expected);
    if (jointIndices === undefined || jointWeights === undefined) return undefined;
    const binding = deformer.createBinding({
      restPositions: positions,
      jointIndices,
      jointWeights,
      maxJoints: jointCount,
    });
    if (!binding.ok) return undefined;
    const id = SKIN_ACCELERATION_ID_BASE + slot;
    const transform = Float32Array.from(row.snapshot.transform.world);
    const placed = acceleration.setDynamic(
      {
        instanceId: id,
        geometryId: id,
        mask: 255,
        transform,
        surfaceCoverage: 'opaque',
      },
      {
        geometryId: id,
        positions,
        indices: mesh.indices,
        dynamic: true,
      },
    );
    if (!placed.ok) {
      binding.value.dispose();
      return undefined;
    }
    const entry: TrackedSkinnedSlot = {
      slot,
      assetHandle: row.snapshot.assetHandle ?? 0,
      assetRevision,
      geometryId: id,
      instanceId: id,
      binding: binding.value,
      palette: new Float32Array(jointCount * 16),
      jointCount,
      lastTransform: transform,
      lastSkinRevision: -1,
    };
    tracked.set(slot, entry);
    return entry;
  };

  const syncSlot = (
    slot: number,
    row: RenderSceneSlot,
    skinFrame: NonNullable<SkinSceneFrame['current']>,
    sourceScope: RenderResourceScope,
  ): void => {
    const handle = row.snapshot.assetHandle;
    if (handle === undefined || row.snapshot.skinBinding === undefined) return;
    const jointCount = skinFrame.jointCount(slot);
    if (jointCount === undefined || jointCount < 1 || !skinFrame.available(slot)) return;
    const assetRevision = sourceScope.assetRevision(handle);
    const resolved = sourceScope.resolveAsset<MeshAsset>(handle);
    if (assetRevision === undefined || !resolved.ok || resolved.value.kind !== 'mesh') return;
    let entry = tracked.get(slot);
    if (
      entry !== undefined &&
      (entry.assetHandle !== handle ||
        entry.assetRevision !== assetRevision ||
        entry.jointCount !== jointCount)
    ) {
      retireSlot(slot);
      entry = undefined;
    }
    entry ??= admitSlot(slot, row, resolved.value, assetRevision, jointCount);
    if (entry === undefined) return;
    liveSlots.add(slot);
    if (!matricesEqual(entry.lastTransform, row.snapshot.transform.world)) {
      entry.lastTransform.set(row.snapshot.transform.world);
      acceleration.moveDynamic(entry.instanceId, entry.lastTransform);
    }
    if (entry.lastSkinRevision === skinFrame.inputRevision) return;
    for (let j = 0; j < jointCount; j++) {
      if (!skinFrame.matrix(slot, j, matScratch)) return;
      entry.palette.set(matScratch, j * 16);
    }
    const targetEntry = entry;
    acceleration.refitGeometryGpu(targetEntry.geometryId, (enc, target) =>
      targetEntry.binding.record(enc, target, targetEntry.palette, targetEntry.jointCount),
    );
    targetEntry.lastSkinRevision = skinFrame.inputRevision;
  };

  return {
    activeCount: () => tracked.size,
    sync({ deforming, slotAt, skin, sourceScope }) {
      if (deforming.length === 0 && tracked.size === 0) return;
      liveSlots.clear();
      const skinFrame = skin?.current;
      if (skinFrame?.readable) {
        for (const item of deforming) {
          const row = slotAt(item.slot);
          if (row !== undefined) syncSlot(item.slot, row, skinFrame, sourceScope);
        }
      }
      for (const slot of [...tracked.keys()]) {
        if (!liveSlots.has(slot)) retireSlot(slot);
      }
    },
    dispose() {
      for (const slot of [...tracked.keys()]) retireSlot(slot);
    },
  };
}

/**
 * Lazy renderer-side wrapper: compiles `WORLD_SKIN_DEFORM_WGSL` and allocates
 * pipelines ONLY when a scene actually contains skinned (`deforming`) entities.
 */
export function createLazyWorldSkinnedTracker(
  device: RhiDevice,
  acceleration: PreparedWorldAcceleration,
  compileShader: (label: string, code: string) => Promise<ShaderModule>,
): WorldSkinnedAccelerationTracker {
  let state: 'idle' | 'compiling' | 'ready' | 'failed' | 'disposed' = 'idle';
  let deformer: WorldSkinDeformer | undefined;
  let tracker: WorldSkinnedAccelerationTracker | undefined;
  return {
    activeCount: () => tracker?.activeCount() ?? 0,
    sync(input) {
      if (state === 'disposed' || state === 'failed') return;
      if (tracker !== undefined) {
        tracker.sync(input);
        return;
      }
      if (input.deforming.length === 0 || state === 'compiling') return;
      state = 'compiling';
      void compileShader('world.skin.deform', WORLD_SKIN_DEFORM_WGSL).then(
        (module) => {
          if (state !== 'compiling') return;
          const created = createWorldSkinDeformer(device, module);
          if (!created.ok) {
            state = 'failed';
            return;
          }
          deformer = created.value;
          tracker = createWorldSkinnedAccelerationTracker(deformer, acceleration);
          state = 'ready';
        },
        () => {
          if (state === 'compiling') state = 'failed';
        },
      );
    },
    dispose() {
      state = 'disposed';
      tracker?.dispose();
      deformer?.dispose();
      tracker = undefined;
      deformer = undefined;
    },
  };
}
