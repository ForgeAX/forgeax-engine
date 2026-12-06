// Scene SDF resource compilation and GPU composition state for the RenderFeature bridge.
// Extracts geometric MeshDistanceField instances directly from the ECS World and builds
// persistent KernelAssetApi buffers for GLOBAL_SDF_COMPOSE_WGSL without legacy scene coupling.

import type { World } from '@forgeax/engine-ecs';
import {
  MESH_GEOMETRIC_DISTANCE_FIELD_CODEC,
  validateMeshDistanceField,
} from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import type { BufferId, KernelAssetApi, ShaderProgramId } from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { Instances } from '../components/instances';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import type { RenderFeatureSceneSdfDescriptor } from '../features/plan';
import { GLOBAL_SDF_COMPOSE_WGSL, packGlobalSdfComposition } from '../raytracing/global-sdf';
import type { SdfMeshInstance } from '../raytracing/sdf-query';
import { writePoseMatrixAt } from './ecs-extract';

const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_BUF_STORAGE = 0x0080;

export const SCENE_SDF_HEADER_BYTES = 256;
const SCENE_SDF_VOXEL_BYTES = 16;
const SCENE_SDF_WORKGROUP_SIZE = 64;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

type AttachedDistanceField = NonNullable<MeshAsset['distanceField']>;
type GeometricCollisionField = AttachedDistanceField & {
  readonly policy: Exclude<
    AttachedDistanceField['policy'],
    { readonly kind: 'sampled-visibility' }
  >;
};

export interface CompiledSceneSdfResource {
  readonly name: string;
  readonly signature: string;
  readonly outputBuf: BufferId;
  readonly outputSize: number;
  readonly instancesBuf: BufferId;
  readonly fieldsBuf: BufferId;
  readonly boundsBuf: BufferId;
  readonly settingsBuf: BufferId;
  readonly composeShaderId: ShaderProgramId;
  readonly workgroups: number;
  needsCompose: boolean;
}

interface ExtractedWorldSdf {
  readonly instances: readonly SdfMeshInstance[];
  readonly errorBound: number;
  readonly signature: string;
}

function asUint8(data: ArrayBufferView): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function isGeometricCollisionField(field: AttachedDistanceField): field is GeometricCollisionField {
  if (field.policy.kind === 'sampled-visibility') return false;
  if (!validateMeshDistanceField(field).ok) return false;
  const artifact = field.artifact;
  if (artifact === undefined) return false;
  if (artifact.integrity.algorithm !== 'sha256') return false;
  if (!SHA256_DIGEST_RE.test(artifact.integrity.digest)) return false;
  const codec = artifact.assetCodec;
  return (
    codec.name === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.name &&
    codec.version === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.version &&
    codec.profile === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.profile
  );
}

function resolveEntityWorldMatrix(
  transform: {
    readonly pos: ArrayLike<number>;
    readonly quat: ArrayLike<number>;
    readonly scale: ArrayLike<number>;
  },
  globalTransform: { readonly world?: ArrayLike<number> | undefined } | undefined,
): Float32Array {
  const worldMat = new Float32Array(16);
  writePoseMatrixAt(globalTransform, transform, worldMat, 0);
  return worldMat;
}

function expandInstanceTransforms(
  worldMat: Float32Array,
  instances: { readonly transforms: Float32Array } | undefined,
): readonly Float32Array[] {
  if (instances === undefined) return [worldMat];
  const len = instances.transforms.length;
  if (len < 16 || len % 16 !== 0) return [];
  const count = len / 16;
  const out: Float32Array[] = [];
  for (let i = 0; i < count; i += 1) {
    const sub = instances.transforms.subarray(i * 16, (i + 1) * 16);
    out.push(mat4.multiply(mat4.create(), worldMat as never, sub as never));
  }
  return out;
}

function maxMatrixAxisScale(m: Float32Array): number {
  const sx = Math.hypot(m[0] ?? 0, m[1] ?? 0, m[2] ?? 0);
  const sy = Math.hypot(m[4] ?? 0, m[5] ?? 0, m[6] ?? 0);
  const sz = Math.hypot(m[8] ?? 0, m[9] ?? 0, m[10] ?? 0);
  return Math.max(sx, sy, sz);
}

function descriptorSignature(descriptor: RenderFeatureSceneSdfDescriptor): string {
  return JSON.stringify([
    descriptor.origin,
    descriptor.dimensions,
    descriptor.spacing,
    descriptor.maxDistance,
    descriptor.maxInstances,
    descriptor.maxFieldBytes,
  ]);
}

function extractWorldSdfInstances(
  world: World,
  descriptor: RenderFeatureSceneSdfDescriptor,
): ExtractedWorldSdf {
  const sigParts: string[] = [descriptorSignature(descriptor)];
  const instances: SdfMeshInstance[] = [];
  const fieldIds = new Map<object, number>();
  let errorBound = 0;

  const q = world.query({
    read: [MeshFilter, MeshRenderer, Transform],
    optional: [GlobalTransform, Visibility, Instances],
  });
  if (!q.ok) {
    return { instances, errorBound, signature: sigParts.join('|') };
  }

  const worldAssets = world.assets as
    | { readonly read?: (handle: number) => { readonly ok: boolean; readonly value?: unknown } }
    | undefined;
  const rows: {
    readonly entityKey: number;
    readonly field: GeometricCollisionField;
    readonly transforms: readonly Float32Array[];
  }[] = [];

  q.value.forEach((row) => {
    const vis = row.get(Visibility);
    if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
    const filter = row.get(MeshFilter);
    if (filter.assetHandle === 0) return;
    const assetRes = worldAssets?.read?.(filter.assetHandle);
    if (!assetRes?.ok) return;
    const mesh = assetRes.value as MeshAsset | undefined;
    if (mesh === undefined || mesh.kind !== 'mesh') return;
    const field = mesh.distanceField;
    if (field === undefined || !isGeometricCollisionField(field)) return;
    const worldMat = resolveEntityWorldMatrix(row.get(Transform), row.get(GlobalTransform));
    const transforms = expandInstanceTransforms(worldMat, row.get(Instances));
    if (transforms.length === 0) return;
    rows.push({ entityKey: Number(row.entity), field, transforms });
  });

  rows.sort((a, b) => a.entityKey - b.entityKey);

  for (const row of rows) {
    let geometryId = fieldIds.get(row.field);
    if (geometryId === undefined) {
      geometryId = fieldIds.size;
      fieldIds.set(row.field, geometryId);
    }
    for (const transform of row.transforms) {
      if (instances.length >= descriptor.maxInstances) break;
      const scale = maxMatrixAxisScale(transform);
      errorBound = Math.max(errorBound, row.field.policy.errorBound * scale);
      instances.push({
        instanceId: instances.length,
        geometryId,
        mask: 255,
        transform,
        field: row.field,
      });
      sigParts.push(
        `${row.entityKey}:${geometryId}:${row.field.meshDigest}:${Array.from(transform).join(',')}`,
      );
    }
  }

  return { instances, errorBound, signature: sigParts.join('|') };
}

/**
 * Manages GPU buffers and composition shaders for declarative `kind: 'scene-sdf'` resources
 * inside the `KernelRenderGraph` feature bridge.
 */
export class FeatureBridgeSceneSdfManager {
  readonly entries = new Map<string, CompiledSceneSdfResource>();
  private composeShaderId: ShaderProgramId | undefined;

  constructor(private readonly assets: KernelAssetApi) {}

  get(name: string): CompiledSceneSdfResource | undefined {
    return this.entries.get(name);
  }

  private ensureComposeShader(): ShaderProgramId | undefined {
    if (this.composeShaderId !== undefined) return this.composeShaderId;
    const reg = this.assets.registerShaderProgram({
      code: GLOBAL_SDF_COMPOSE_WGSL,
      computeEntryPoint: 'main',
      layoutFamilyId: 0,
      label: 'scene-sdf.compose',
    });
    if (!reg.ok) return undefined;
    this.composeShaderId = reg.value;
    return this.composeShaderId;
  }

  private createUploadedBuffer(
    label: string,
    data: ArrayBufferView,
    usage: number,
  ): BufferId | undefined {
    const bytes = asUint8(data);
    const size = Math.max(4, (bytes.byteLength + 3) & ~3);
    const created = this.assets.createBuffer({ label, size, usage }, bytes);
    return created.ok ? created.value : undefined;
  }

  private destroyEntryBuffers(entry: CompiledSceneSdfResource): void {
    this.assets.destroyBuffer(entry.outputBuf);
    this.assets.destroyBuffer(entry.instancesBuf);
    this.assets.destroyBuffer(entry.fieldsBuf);
    this.assets.destroyBuffer(entry.boundsBuf);
    this.assets.destroyBuffer(entry.settingsBuf);
  }

  sync(
    name: string,
    descriptor: RenderFeatureSceneSdfDescriptor,
    world: World | undefined,
  ): boolean {
    if (world === undefined) return false;
    const extracted = extractWorldSdfInstances(world, descriptor);
    const existing = this.entries.get(name);
    if (existing !== undefined && existing.signature === extracted.signature) {
      return false;
    }

    const packed = packGlobalSdfComposition(extracted.instances, {
      ...descriptor,
      coverageDistance: descriptor.maxDistance,
    });
    if (!packed.ok || packed.value.grid.dimensions.some((v) => v < 2)) {
      return false;
    }

    const composeShaderId = this.ensureComposeShader();
    if (composeShaderId === undefined) return false;

    const voxelCount = packed.value.voxelCount;
    const outputSize = SCENE_SDF_HEADER_BYTES + voxelCount * SCENE_SDF_VOXEL_BYTES;
    const storageUsage = GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC;
    const uniformUsage = GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC;

    const header = new Uint8Array(SCENE_SDF_HEADER_BYTES);
    header.set(packed.value.data.settings);
    new DataView(header.buffer).setFloat32(
      36,
      extracted.errorBound + Math.sqrt(3) * packed.value.grid.spacing,
      true,
    );

    const outRes = this.assets.createBuffer({
      label: 'scene-sdf.grid-and-voxels',
      size: outputSize,
      usage: storageUsage,
    });
    if (!outRes.ok) return false;
    this.assets.writeBuffer(outRes.value, 0, header);

    const instancesBuf = this.createUploadedBuffer(
      'scene-sdf.instances',
      packed.value.data.instances,
      storageUsage,
    );
    const fieldsBuf = this.createUploadedBuffer(
      'scene-sdf.fields',
      packed.value.data.fields,
      storageUsage,
    );
    const boundsBuf = this.createUploadedBuffer(
      'scene-sdf.bounds',
      packed.value.data.bounds,
      storageUsage,
    );
    const settingsBuf = this.createUploadedBuffer(
      'scene-sdf.settings',
      packed.value.data.settings,
      uniformUsage,
    );

    if (
      instancesBuf === undefined ||
      fieldsBuf === undefined ||
      boundsBuf === undefined ||
      settingsBuf === undefined
    ) {
      this.assets.destroyBuffer(outRes.value);
      if (instancesBuf !== undefined) this.assets.destroyBuffer(instancesBuf);
      if (fieldsBuf !== undefined) this.assets.destroyBuffer(fieldsBuf);
      if (boundsBuf !== undefined) this.assets.destroyBuffer(boundsBuf);
      if (settingsBuf !== undefined) this.assets.destroyBuffer(settingsBuf);
      return false;
    }

    if (existing !== undefined) {
      this.destroyEntryBuffers(existing);
    }

    this.entries.set(name, {
      name,
      signature: extracted.signature,
      outputBuf: outRes.value,
      outputSize,
      instancesBuf,
      fieldsBuf,
      boundsBuf,
      settingsBuf,
      composeShaderId,
      workgroups: Math.ceil(voxelCount / SCENE_SDF_WORKGROUP_SIZE),
      needsCompose: true,
    });
    return true;
  }

  pruneRemoved(activeNames: ReadonlySet<string>): boolean {
    let changed = false;
    for (const [name, entry] of this.entries) {
      if (!activeNames.has(name)) {
        this.destroyEntryBuffers(entry);
        this.entries.delete(name);
        changed = true;
      }
    }
    return changed;
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.destroyEntryBuffers(entry);
    }
    this.entries.clear();
    if (this.composeShaderId !== undefined) {
      this.assets.destroyShaderProgram(this.composeShaderId);
      this.composeShaderId = undefined;
    }
  }
}
