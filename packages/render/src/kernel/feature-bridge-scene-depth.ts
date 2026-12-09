// Scene-depth capture manager for RenderFeature `{ kind: 'scene-depth' }` declarations.
// Extracts visible world meshes directly from the ECS World and renders a dedicated Reverse-Z
// depth-only raster pass from the feature's explicit simulation camera before feature compute passes.

import type { World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import {
  type BufferId,
  type KernelAssetApi,
  type ShaderProgramId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { Instances } from '../components/instances';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import type { RenderFeatureExtractView } from '../features/types';
import { writePoseMatrixAt } from './ecs-extract';

const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

const SCENE_DEPTH_RESOLUTION = 64;

const FEATURE_SCENE_DEPTH_WGSL = /* wgsl */ `
struct SceneDepthUniforms {
  viewProj: mat4x4<f32>,
  model: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> u: SceneDepthUniforms;

@vertex
fn vs_main(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {
  return u.viewProj * (u.model * vec4<f32>(position, 1.0));
}
`;

export interface CachedDepthMeshBuffers {
  readonly vertexBuf: BufferId;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
}

export interface SceneDepthDrawItem {
  readonly mesh: CachedDepthMeshBuffers;
  readonly model: Float32Array;
}

export interface CompiledSceneDepthResource {
  readonly name: string;
  readonly textureId: TextureId;
  readonly width: number;
  readonly height: number;
  readonly shaderId: ShaderProgramId;
  viewProjection: Float32Array;
  draws: readonly SceneDepthDrawItem[];
}

function asUint8(data: ArrayBufferView): Uint8Array {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function extractPositionsFloat32(mesh: MeshAsset): Float32Array | undefined {
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count <= 0) return undefined;
  const out = new Float32Array(posWin.count * 3);
  const { data, offset, stride, count } = posWin;
  for (let i = 0; i < count; i += 1) {
    const base = offset + i * stride;
    out[i * 3] = data[base] ?? 0;
    out[i * 3 + 1] = data[base + 1] ?? 0;
    out[i * 3 + 2] = data[base + 2] ?? 0;
  }
  return out;
}

function expandInstanceMatrices(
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

export class FeatureBridgeSceneDepthManager {
  private readonly entries = new Map<string, CompiledSceneDepthResource>();
  private readonly meshCache = new Map<number, CachedDepthMeshBuffers>();
  private shaderId: ShaderProgramId | undefined;

  constructor(private readonly assets: KernelAssetApi) {}

  get(name: string): CompiledSceneDepthResource | undefined {
    return this.entries.get(name);
  }

  private ensureShader(): ShaderProgramId | undefined {
    if (this.shaderId !== undefined) return this.shaderId;
    const reg = this.assets.registerShaderProgram({
      code: FEATURE_SCENE_DEPTH_WGSL,
      vertexEntryPoint: 'vs_main',
      layoutFamilyId: 0,
      vertexBufferLayouts: [
        {
          arrayStride: 12,
          stepMode: 'vertex',
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
        },
      ],
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'greater-equal',
      },
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      label: 'feature.scene-depth.shader',
    });
    if (!reg.ok) return undefined;
    this.shaderId = reg.value;
    return this.shaderId;
  }

  private resolveMeshBuffers(world: World, handle: number): CachedDepthMeshBuffers | undefined {
    const cached = this.meshCache.get(handle);
    if (cached !== undefined) return cached;
    const worldAssets = world.assets as
      | { readonly read?: (h: number) => { readonly ok: boolean; readonly value?: MeshAsset } }
      | undefined;
    const readRes = worldAssets?.read?.(handle);
    if (!readRes?.ok || readRes.value === undefined || readRes.value.kind !== 'mesh') {
      return undefined;
    }
    const mesh = readRes.value;
    const positions = extractPositionsFloat32(mesh);
    if (positions === undefined || positions.length === 0) return undefined;
    const posBytes = asUint8(positions);
    const vRes = this.assets.createBuffer(
      {
        size: Math.max(4, (posBytes.byteLength + 3) & ~3),
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
        label: `feature.scene-depth.vb.${handle}`,
      },
      posBytes,
    );
    if (!vRes.ok) return undefined;

    let indexBuf: BufferId | undefined;
    let indexCount = 0;
    let isUint32 = false;
    if (mesh.indices !== undefined && mesh.indices.length > 0) {
      isUint32 = mesh.indices instanceof Uint32Array;
      const idxBytes = asUint8(mesh.indices);
      const iRes = this.assets.createBuffer(
        {
          size: Math.max(4, (idxBytes.byteLength + 3) & ~3),
          usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
          label: `feature.scene-depth.ib.${handle}`,
        },
        idxBytes,
      );
      if (iRes.ok) {
        indexBuf = iRes.value;
        indexCount = mesh.indices.length;
      }
    }

    const rec: CachedDepthMeshBuffers = {
      vertexBuf: vRes.value,
      vertexCount: positions.length / 3,
      indexBuf,
      indexCount,
      isUint32,
    };
    this.meshCache.set(handle, rec);
    return rec;
  }

  private collectDraws(
    world: World | undefined,
    cullMask: number | undefined,
  ): readonly SceneDepthDrawItem[] {
    if (world === undefined) return [];
    const q = world.query({
      read: [MeshFilter, MeshRenderer, Transform],
      optional: [GlobalTransform, Visibility, Instances],
    });
    if (!q.ok) return [];
    const mask = cullMask ?? 0xffff_ffff;
    const draws: SceneDepthDrawItem[] = [];
    q.value.forEach((row) => {
      const vis = row.get(Visibility);
      if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
      const renderer = row.get(MeshRenderer);
      const layerMask = renderer.renderLayers ?? 0xffff_ffff;
      if ((layerMask & mask) === 0) return;
      const filter = row.get(MeshFilter);
      const meshBufs = this.resolveMeshBuffers(world, filter.assetHandle);
      if (meshBufs === undefined) return;
      const worldMat = new Float32Array(16);
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), worldMat, 0);
      const mats = expandInstanceMatrices(worldMat, row.get(Instances));
      for (const model of mats) {
        draws.push({ mesh: meshBufs, model });
      }
    });
    return draws;
  }

  sync(
    name: string,
    camera: NonNullable<RenderFeatureExtractView['selectedView']>,
    world: World | undefined,
  ): boolean {
    const shaderId = this.ensureShader();
    if (shaderId === undefined) return false;
    let entry = this.entries.get(name);
    let created = false;
    if (entry === undefined) {
      const texRes = this.assets.createTexture({
        width: SCENE_DEPTH_RESOLUTION,
        height: SCENE_DEPTH_RESOLUTION,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT,
        usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_TEXTURE_BINDING,
        label: `feature.scene-depth.${name}`,
      });
      if (!texRes.ok) return false;
      entry = {
        name,
        textureId: texRes.value,
        width: SCENE_DEPTH_RESOLUTION,
        height: SCENE_DEPTH_RESOLUTION,
        shaderId,
        viewProjection: new Float32Array(camera.viewProjection),
        draws: [],
      };
      this.entries.set(name, entry);
      created = true;
    } else {
      entry.viewProjection = new Float32Array(camera.viewProjection);
    }
    entry.draws = this.collectDraws(world, camera.cullMask);
    return created;
  }

  pruneRemoved(activeNames: ReadonlySet<string>): boolean {
    let changed = false;
    for (const [name, entry] of this.entries) {
      if (!activeNames.has(name)) {
        this.assets.destroyTexture(entry.textureId);
        this.entries.delete(name);
        changed = true;
      }
    }
    return changed;
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.assets.destroyTexture(entry.textureId);
    }
    this.entries.clear();
    for (const mesh of this.meshCache.values()) {
      this.assets.destroyBuffer(mesh.vertexBuf);
      if (mesh.indexBuf !== undefined) this.assets.destroyBuffer(mesh.indexBuf);
    }
    this.meshCache.clear();
    if (this.shaderId !== undefined) {
      this.assets.destroyShaderProgram(this.shaderId);
      this.shaderId = undefined;
    }
  }
}
