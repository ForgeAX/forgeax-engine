import type { MeshAsset } from '@forgeax/engine-types';
import type { BufferId, KernelAssetApi, ShaderProgramId } from '../../core-index.js';
import type { RenderFeatureSceneSdfDescriptor } from '../contracts/index.js';
import { getGlobalSdfComposeWgsl, packGlobalSdfComposition } from '../global-sdf/global-sdf.js';
import {
  MESH_GEOMETRIC_DISTANCE_FIELD_CODEC,
  validateMeshDistanceField,
} from '../global-sdf/sdf-geom-helpers.js';
import type { SdfMeshInstance } from '../global-sdf/sdf-query.js';

const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_BUF_STORAGE = 0x0080;

export const SCENE_SDF_HEADER_BYTES = 256;
const SCENE_SDF_VOXEL_BYTES = 16;
const SCENE_SDF_WORKGROUP_SIZE = 64;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

type AttachedDistanceField = NonNullable<MeshAsset['distanceField']>;
export type GeometricCollisionField = AttachedDistanceField & {
  readonly policy: Exclude<
    AttachedDistanceField['policy'],
    { readonly kind: 'sampled-visibility' }
  >;
};

export interface RawWorldSdfRow {
  readonly entityKey: number;
  readonly mesh: MeshAsset;
  readonly transforms: readonly Float32Array[];
}

export type SceneSdfRowExtractor = (world: unknown) => readonly RawWorldSdfRow[];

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

function asUint8(data: ArrayBufferView): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function isGeometricCollisionField(
  field: AttachedDistanceField,
): field is GeometricCollisionField {
  if (field.policy.kind === 'sampled-visibility' || !validateMeshDistanceField(field).ok)
    return false;
  const art = field.artifact;
  if (!art || art.integrity.algorithm !== 'sha256' || !SHA256_DIGEST_RE.test(art.integrity.digest))
    return false;
  const c = art.assetCodec;
  return (
    c.name === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.name &&
    c.version === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.version &&
    c.profile === MESH_GEOMETRIC_DISTANCE_FIELD_CODEC.profile
  );
}

function maxMatrixAxisScale(m: Float32Array): number {
  return Math.max(
    Math.hypot(Number(m[0]), Number(m[1]), Number(m[2])),
    Math.hypot(Number(m[4]), Number(m[5]), Number(m[6])),
    Math.hypot(Number(m[8]), Number(m[9]), Number(m[10])),
  );
}

function extractSdfFromRows(
  rawRows: readonly RawWorldSdfRow[],
  descriptor: RenderFeatureSceneSdfDescriptor,
): {
  readonly instances: readonly SdfMeshInstance[];
  readonly errorBound: number;
  readonly signature: string;
} {
  const sigParts: string[] = [
    JSON.stringify([
      descriptor.origin,
      descriptor.dimensions,
      descriptor.spacing,
      descriptor.maxDistance,
      descriptor.maxInstances,
      descriptor.maxFieldBytes,
    ]),
  ];
  const instances: SdfMeshInstance[] = [];
  const fieldIds = new Map<object, number>();
  let errorBound = 0;
  const validRows = rawRows
    .filter(
      (r) =>
        r.mesh.distanceField !== undefined &&
        isGeometricCollisionField(r.mesh.distanceField) &&
        r.transforms.length > 0,
    )
    .sort((a, b) => a.entityKey - b.entityKey);
  for (const row of validRows) {
    const field = row.mesh.distanceField as GeometricCollisionField;
    let geometryId = fieldIds.get(field);
    if (geometryId === undefined) {
      geometryId = fieldIds.size;
      fieldIds.set(field, geometryId);
    }
    for (const transform of row.transforms) {
      if (instances.length >= descriptor.maxInstances) break;
      errorBound = Math.max(errorBound, field.policy.errorBound * maxMatrixAxisScale(transform));
      instances.push({ instanceId: instances.length, geometryId, mask: 255, transform, field });
      sigParts.push(
        `${row.entityKey}:${geometryId}:${field.meshDigest}:${Array.from(transform).join(',')}`,
      );
    }
  }
  return { instances, errorBound, signature: sigParts.join('|') };
}

export class FeatureBridgeSceneSdfManager {
  readonly entries = new Map<string, CompiledSceneSdfResource>();
  private composeShaderId: ShaderProgramId | undefined;

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly extractRows?: SceneSdfRowExtractor,
  ) {}

  get(name: string): CompiledSceneSdfResource | undefined {
    return this.entries.get(name);
  }

  private ensureComposeShader(): ShaderProgramId | undefined {
    if (this.composeShaderId !== undefined) return this.composeShaderId;
    const reg = this.assets.registerShaderProgram({
      code: getGlobalSdfComposeWgsl(),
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
    const created = this.assets.createBuffer(
      { label, size: Math.max(4, (bytes.byteLength + 3) & ~3), usage },
      bytes,
    );
    return created.ok ? created.value : undefined;
  }

  private destroyEntryBuffers(entry: CompiledSceneSdfResource): void {
    this.assets.destroyBuffer(entry.outputBuf);
    this.assets.destroyBuffer(entry.instancesBuf);
    this.assets.destroyBuffer(entry.fieldsBuf);
    this.assets.destroyBuffer(entry.boundsBuf);
    this.assets.destroyBuffer(entry.settingsBuf);
  }

  sync(name: string, descriptor: RenderFeatureSceneSdfDescriptor, world: unknown): boolean {
    if (world === undefined) return false;
    const extracted = extractSdfFromRows(this.extractRows?.(world) ?? [], descriptor);
    const existing = this.entries.get(name);
    if (existing !== undefined && existing.signature === extracted.signature) return false;
    const packed = packGlobalSdfComposition(extracted.instances, {
      ...descriptor,
      coverageDistance: descriptor.maxDistance,
    });
    if (!packed.ok || packed.value.grid.dimensions.some((v) => v < 2)) return false;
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
    if (!instancesBuf || !fieldsBuf || !boundsBuf || !settingsBuf) {
      this.assets.destroyBuffer(outRes.value);
      for (const b of [instancesBuf, fieldsBuf, boundsBuf, settingsBuf])
        if (b !== undefined) this.assets.destroyBuffer(b);
      return false;
    }
    if (existing !== undefined) this.destroyEntryBuffers(existing);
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
    for (const entry of this.entries.values()) this.destroyEntryBuffers(entry);
    this.entries.clear();
    if (this.composeShaderId !== undefined) {
      this.assets.destroyShaderProgram(this.composeShaderId);
      this.composeShaderId = undefined;
    }
  }
}
