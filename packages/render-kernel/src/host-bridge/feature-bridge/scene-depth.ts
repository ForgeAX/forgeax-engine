import { RENDER_CORE_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-core';
import {
  type BufferId,
  type KernelAssetApi,
  type ShaderProgramId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  type TextureId,
} from '../../core-index.js';

const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
export const SCENE_DEPTH_RESOLUTION = 64;
const SCENE_DEPTH_WGSL = RENDER_WGSL_ASSETS['ecs/scene-depth/feature-scene-depth'];

export interface RawSceneDepthDraw {
  readonly meshKey: string;
  readonly positions: Float32Array;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly isUint32: boolean;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly modelMatrix: Float32Array;
}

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

export type SceneDepthCollector = (
  world: unknown,
  cullMask: number | undefined,
) => readonly RawSceneDepthDraw[];

export class FeatureBridgeSceneDepthManager {
  readonly entries = new Map<string, CompiledSceneDepthResource>();
  private shaderId: ShaderProgramId | undefined;
  private readonly meshCache = new Map<string, CachedDepthMeshBuffers>();

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly collectRawDraws?: SceneDepthCollector,
  ) {}

  get(name: string): CompiledSceneDepthResource | undefined {
    return this.entries.get(name);
  }

  private ensureShader(): ShaderProgramId | undefined {
    if (this.shaderId !== undefined) return this.shaderId;
    const reg = this.assets.registerShaderProgram({
      code: SCENE_DEPTH_WGSL,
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

  private ensureMesh(raw: RawSceneDepthDraw): CachedDepthMeshBuffers | undefined {
    const cached = this.meshCache.get(raw.meshKey);
    if (cached !== undefined) return cached;
    const posBytes = new Uint8Array(
      raw.positions.buffer,
      raw.positions.byteOffset,
      raw.positions.byteLength,
    );
    const vbRes = this.assets.createBuffer(
      {
        label: `feature.scene-depth.vb.${raw.meshKey}`,
        size: Math.max(4, (posBytes.byteLength + 3) & ~3),
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      },
      posBytes,
    );
    if (!vbRes.ok) return undefined;
    let indexBuf: BufferId | undefined;
    let indexCount = 0;
    if (raw.indices !== undefined && raw.indexCount > 0) {
      const idxBytes = new Uint8Array(
        raw.indices.buffer,
        raw.indices.byteOffset,
        raw.indices.byteLength,
      );
      const ibRes = this.assets.createBuffer(
        {
          label: `feature.scene-depth.ib.${raw.meshKey}`,
          size: Math.max(4, (idxBytes.byteLength + 3) & ~3),
          usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
        },
        idxBytes,
      );
      if (ibRes.ok) {
        indexBuf = ibRes.value;
        indexCount = raw.indexCount;
      }
    }
    const entry: CachedDepthMeshBuffers = {
      vertexBuf: vbRes.value,
      vertexCount: raw.vertexCount,
      indexBuf,
      indexCount,
      isUint32: raw.isUint32,
    };
    this.meshCache.set(raw.meshKey, entry);
    return entry;
  }

  sync(
    name: string,
    camera:
      | { readonly viewProjection: Float32Array; readonly cullMask?: number | undefined }
      | undefined,
    world: unknown,
  ): boolean {
    if (camera === undefined || world === undefined) return false;
    const shaderId = this.ensureShader();
    if (shaderId === undefined) return false;
    let created = false;
    let entry = this.entries.get(name);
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
    const rawDraws = this.collectRawDraws?.(world, camera.cullMask) ?? [];
    const draws: SceneDepthDrawItem[] = [];
    for (const raw of rawDraws) {
      const mesh = this.ensureMesh(raw);
      if (mesh !== undefined) draws.push({ mesh, model: raw.modelMatrix });
    }
    entry.draws = draws;
    return created;
  }

  pruneRemoved(activeNames?: ReadonlySet<string>): boolean {
    if (this.entries.size === 0) return false;
    let changed = false;
    for (const [name, entry] of this.entries) {
      if (!activeNames?.has(name)) {
        this.assets.destroyTexture(entry.textureId);
        this.entries.delete(name);
        changed = true;
      }
    }
    return changed;
  }

  dispose(): void {
    for (const entry of this.entries.values()) this.assets.destroyTexture(entry.textureId);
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
