// GPU instancing buffer cache and synchronous WGSL shadow-pass helper for Three.js InstancedMesh
// and custom/hooked GLSL materials on RenderKernel direct mode.

import {
  type BufferId,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type KernelAssetApi,
  type KernelStandardCustomDrawTexture,
  type KernelStandardCustomShadowDraw,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BackSide,
  DoubleSide,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Texture,
} from 'three/src/Three.Core.js';
import type {
  DirectCustomAttrMeshEntry,
  DirectMeshEntry,
  ThreeDirectAssetCache,
} from './direct-asset-cache';

const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_VERTEX = 0x0020;

export interface DirectInstancedBufferEntry {
  readonly bufferId: BufferId;
  readonly count: number;
  readonly hasColor: boolean;
  readonly strideBytes: number;
}

interface CachedInstancedBuffer {
  bufferId: BufferId;
  capacityBytes: number;
  count: number;
  hasColor: boolean;
  matAttr: InstancedMesh['instanceMatrix'];
  matVersion: number;
  colAttr: InstancedMesh['instanceColor'];
  colVersion: number;
  staging?: Float32Array | undefined;
}

function packInstanceMatrixAndColor(
  matArr: ArrayLike<number>,
  colArr: ArrayLike<number>,
  count: number,
  prevStaging?: Float32Array,
): Float32Array {
  const neededFloats = count * 20;
  const out =
    prevStaging !== undefined && prevStaging.length >= neededFloats
      ? prevStaging
      : new Float32Array(neededFloats);
  for (let i = 0; i < count; i++) {
    const mBase = i * 16;
    const cBase = i * 3;
    const dBase = i * 20;
    for (let k = 0; k < 16; k++) out[dBase + k] = matArr[mBase + k] as number;
    out[dBase + 16] = colArr[cBase] as number;
    out[dBase + 17] = colArr[cBase + 1] as number;
    out[dBase + 18] = colArr[cBase + 2] as number;
    out[dBase + 19] = 1.0;
  }
  return out;
}

function packInstanceMatrixOnly(
  matArr: ArrayLike<number>,
  count: number,
  prevStaging?: Float32Array,
): { readonly bytes: Uint8Array; readonly staging: Float32Array | undefined } {
  const byteLength = count * 64;
  if (matArr instanceof Float32Array && matArr.byteLength >= byteLength) {
    return {
      bytes: new Uint8Array(matArr.buffer, matArr.byteOffset, byteLength),
      staging: prevStaging,
    };
  }
  const neededFloats = count * 16;
  const out =
    prevStaging !== undefined && prevStaging.length >= neededFloats
      ? prevStaging
      : new Float32Array(neededFloats);
  for (let i = 0; i < neededFloats; i++) out[i] = matArr[i] as number;
  return {
    bytes: new Uint8Array(out.buffer, out.byteOffset, byteLength),
    staging: out,
  };
}

export class DirectInstanceBufferCache {
  private readonly assetsApi: KernelAssetApi;
  private readonly entries = new Map<InstancedMesh, CachedInstancedBuffer>();

  constructor(assetsApi: KernelAssetApi) {
    this.assetsApi = assetsApi;
  }

  ensureBuffer(mesh: InstancedMesh): DirectInstancedBufferEntry | undefined {
    const count = Math.max(0, mesh.count | 0);
    if (count === 0) return undefined;
    const matAttr = mesh.instanceMatrix;
    const colAttr = mesh.instanceColor;
    const hasColor = colAttr !== null;
    const matVer = matAttr.version;
    const colVer = colAttr !== null ? colAttr.version : -1;
    const strideBytes = hasColor ? 80 : 64;

    const existing = this.entries.get(mesh);
    if (
      existing !== undefined &&
      existing.count === count &&
      existing.hasColor === hasColor &&
      existing.matAttr === matAttr &&
      existing.matVersion === matVer &&
      existing.colAttr === colAttr &&
      existing.colVersion === colVer
    ) {
      return { bufferId: existing.bufferId, count, hasColor, strideBytes };
    }

    let bytes: Uint8Array;
    let staging = existing?.staging;
    if (hasColor && colAttr !== null) {
      staging = packInstanceMatrixAndColor(matAttr.array, colAttr.array, count, staging);
      bytes = new Uint8Array(staging.buffer, staging.byteOffset, count * 80);
    } else {
      const packed = packInstanceMatrixOnly(matAttr.array, count, staging);
      bytes = packed.bytes;
      staging = packed.staging;
    }

    const neededBytes = Math.max(64, bytes.byteLength);
    if (existing !== undefined && existing.capacityBytes >= neededBytes) {
      const w = this.assetsApi.writeBuffer(existing.bufferId, 0, bytes);
      if (!w.ok) return undefined;
      existing.count = count;
      existing.hasColor = hasColor;
      existing.matAttr = matAttr;
      existing.matVersion = matVer;
      existing.colAttr = colAttr;
      existing.colVersion = colVer;
      existing.staging = staging;
      return { bufferId: existing.bufferId, count, hasColor, strideBytes };
    }

    if (existing !== undefined) {
      this.assetsApi.destroyBuffer(existing.bufferId);
      this.entries.delete(mesh);
    }
    const allocBytes = Math.max(
      neededBytes,
      existing !== undefined ? existing.capacityBytes * 2 : 0,
    );
    const created = this.assetsApi.createBuffer(
      {
        size: allocBytes,
        usage: GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST,
        label: `three.direct.inst.${mesh.id}`,
      },
      bytes,
    );
    if (!created.ok) return undefined;
    this.entries.set(mesh, {
      bufferId: created.value,
      capacityBytes: allocBytes,
      count,
      hasColor,
      matAttr,
      matVersion: matVer,
      colAttr,
      colVersion: colVer,
      staging,
    });
    return { bufferId: created.value, count, hasColor, strideBytes };
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.assetsApi.destroyBuffer(entry.bufferId);
    }
    this.entries.clear();
  }
}

export function maxVertexLocation(locations: Readonly<Record<string, number>>): number {
  let maxLoc = -1;
  for (const key in locations) {
    const loc = locations[key];
    if (loc !== undefined && loc > maxLoc) maxLoc = loc;
  }
  return maxLoc;
}

export function buildInstancedVertexSetup(
  baseLayouts: readonly GPUVertexBufferLayout[],
  baseLocations: Readonly<Record<string, number>>,
  hasColor: boolean,
): {
  readonly inputLocations: Record<string, number>;
  readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
} {
  const baseLoc = maxVertexLocation(baseLocations) + 1;
  const inputLocations: Record<string, number> = {
    ...baseLocations,
    _fxInstCol0: baseLoc,
    _fxInstCol1: baseLoc + 1,
    _fxInstCol2: baseLoc + 2,
    _fxInstCol3: baseLoc + 3,
    ...(hasColor ? { instanceColor: baseLoc + 4 } : {}),
  };
  const attributes: GPUVertexAttribute[] = [
    { shaderLocation: baseLoc, offset: 0, format: 'float32x4' },
    { shaderLocation: baseLoc + 1, offset: 16, format: 'float32x4' },
    { shaderLocation: baseLoc + 2, offset: 32, format: 'float32x4' },
    { shaderLocation: baseLoc + 3, offset: 48, format: 'float32x4' },
    ...(hasColor
      ? [{ shaderLocation: baseLoc + 4, offset: 64, format: 'float32x3' as const }]
      : []),
  ];
  const instanceLayout: GPUVertexBufferLayout = {
    arrayStride: hasColor ? 80 : 64,
    stepMode: 'instance',
    attributes,
  };
  return {
    inputLocations,
    vertexBufferLayouts: [...baseLayouts, instanceLayout],
  };
}

function buildCustomShadowWgsl(
  posLoc: number,
  uvLoc: number,
  instBaseLoc: number | undefined,
  hasAlphaTest: boolean,
): string {
  const instFields =
    instBaseLoc !== undefined
      ? `  @location(${instBaseLoc}) i0: vec4<f32>,\n  @location(${instBaseLoc + 1}) i1: vec4<f32>,\n  @location(${instBaseLoc + 2}) i2: vec4<f32>,\n  @location(${instBaseLoc + 3}) i3: vec4<f32>,\n`
      : '';
  const uvIn = hasAlphaTest ? `  @location(${uvLoc}) uv: vec2<f32>,\n` : '';
  const localPos =
    instBaseLoc !== undefined
      ? 'mat4x4<f32>(in.i0, in.i1, in.i2, in.i3) * vec4<f32>(in.position, 1.0)'
      : 'vec4<f32>(in.position, 1.0)';
  const bindings = hasAlphaTest
    ? '@group(0) @binding(1) var t_map: texture_2d<f32>;\n@group(0) @binding(2) var s_map: sampler;\n'
    : '';
  const outStruct = hasAlphaTest
    ? 'struct VsOut {\n  @builtin(position) pos: vec4<f32>,\n  @location(0) uv: vec2<f32>,\n};\n'
    : '';
  const vsReturn = hasAlphaTest
    ? `fn vs_main(in: VsIn) -> VsOut {\n  var out: VsOut;\n  out.pos = u.mvp * (${localPos});\n  out.uv = in.uv;\n  return out;\n}\n@fragment\nfn fs_main(in: VsOut) {\n  if (textureSample(t_map, s_map, in.uv).a < u.params.x) { discard; }\n}\n`
    : `fn vs_main(in: VsIn) -> @builtin(position) vec4<f32> {\n  return u.mvp * (${localPos});\n}\n`;
  return `struct ShadowUbo {\n  mvp: mat4x4<f32>,\n  params: vec4<f32>,\n};\n@group(0) @binding(0) var<uniform> u: ShadowUbo;\n${bindings}struct VsIn {\n  @location(${posLoc}) position: vec3<f32>,\n${uvIn}${instFields}};\n${outStruct}@vertex\n${vsReturn}`;
}

interface MutableShadowDraw {
  shader: ShaderProgramId;
  meshId: number;
  indexCount: number;
  vertexCount: number;
  isUint32Index: boolean;
  firstIndex: number;
  baseVertex: number;
  firstVertex: number;
  instanceCount?: number | undefined;
  firstInstance?: number | undefined;
  instanceBufferId?: BufferId | undefined;
  worldMatrix: ArrayLike<number>;
  params: [number, number, number, number];
  textures?: readonly KernelStandardCustomDrawTexture[] | undefined;
}

export class DirectCustomShadowHelper {
  private readonly assetsApi: KernelAssetApi;
  private readonly assetCache: ThreeDirectAssetCache;
  private readonly defaultSamplerId: SamplerId;
  private readonly shaders = new Map<string, ShaderProgramId>();
  private readonly drawPool: MutableShadowDraw[] = [];
  private readonly texPool: {
    slot: number;
    textureId: TextureId;
    samplerSlot: number;
    samplerId: SamplerId;
  }[][] = [];
  private cursor = 0;

  constructor(
    assetsApi: KernelAssetApi,
    assetCache: ThreeDirectAssetCache,
    defaultSamplerId: SamplerId,
  ) {
    this.assetsApi = assetsApi;
    this.assetCache = assetCache;
    this.defaultSamplerId = defaultSamplerId;
  }

  beginFrame(): void {
    this.cursor = 0;
  }

  private resolveShadowShader(
    customLayout: DirectCustomAttrMeshEntry | undefined,
    instStrideBytes: number | undefined,
    hasAlphaTest: boolean,
    cullMode: 'none' | 'front' | 'back',
  ): ShaderProgramId | undefined {
    const slot0Key = customLayout !== undefined ? customLayout.layoutKey : 'std';
    const key = `${slot0Key}:${instStrideBytes ?? 0}:${hasAlphaTest ? 1 : 0}:${cullMode}`;
    const cached = this.shaders.get(key);
    if (cached !== undefined) return cached;

    const posLoc = customLayout?.inputLocations.position ?? 0;
    const uvLoc = customLayout?.inputLocations.uv ?? 2;
    const baseLayouts =
      customLayout !== undefined
        ? [customLayout.vertexBufferLayout]
        : KERNEL_VERTEX_LAYOUT_STANDARD;
    const instBaseLoc =
      instStrideBytes !== undefined
        ? (customLayout !== undefined ? maxVertexLocation(customLayout.inputLocations) : 3) + 1
        : undefined;
    const vertexBufferLayouts: GPUVertexBufferLayout[] =
      instStrideBytes !== undefined && instBaseLoc !== undefined
        ? [
            ...baseLayouts,
            {
              arrayStride: instStrideBytes,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: instBaseLoc, offset: 0, format: 'float32x4' },
                { shaderLocation: instBaseLoc + 1, offset: 16, format: 'float32x4' },
                { shaderLocation: instBaseLoc + 2, offset: 32, format: 'float32x4' },
                { shaderLocation: instBaseLoc + 3, offset: 48, format: 'float32x4' },
              ],
            },
          ]
        : [...baseLayouts];

    const code = buildCustomShadowWgsl(posLoc, uvLoc, instBaseLoc, hasAlphaTest);
    const reg = this.assetsApi.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      ...(hasAlphaTest ? { fragmentEntryPoint: 'fs_main' } : {}),
      layoutFamilyId: 0,
      vertexBufferLayouts,
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'less-equal',
        depthBias: 2,
        depthBiasSlopeScale: 2.0,
        depthBiasClamp: 0.0,
      },
      cullMode,
      label: `three.direct.custom-shadow.${key}`,
    });
    if (!reg.ok) return undefined;
    this.shaders.set(key, reg.value);
    return reg.value;
  }

  private acquireShadowDrawSlot(
    idx: number,
    shader: ShaderProgramId,
    worldMatrix: ArrayLike<number>,
  ): MutableShadowDraw {
    let draw = this.drawPool[idx];
    if (draw === undefined) {
      draw = {
        shader,
        meshId: 0,
        indexCount: 0,
        vertexCount: 0,
        isUint32Index: false,
        firstIndex: 0,
        baseVertex: 0,
        firstVertex: 0,
        worldMatrix,
        params: [0, 0, 0, 0],
      };
      this.drawPool[idx] = draw;
    }
    return draw;
  }

  private bindShadowAlphaTexture(
    idx: number,
    textureId: TextureId,
    mapObj: Texture,
  ): readonly KernelStandardCustomDrawTexture[] {
    let texArr = this.texPool[idx];
    if (texArr === undefined) {
      texArr = [
        {
          slot: 1,
          textureId,
          samplerSlot: 2,
          samplerId: this.defaultSamplerId,
        },
      ];
      this.texPool[idx] = texArr;
    }
    const slot = texArr[0] as {
      slot: number;
      textureId: TextureId;
      samplerSlot: number;
      samplerId: SamplerId;
    };
    slot.textureId = textureId;
    slot.samplerId = this.assetCache.ensureSamplerIdForTexture(mapObj) ?? this.defaultSamplerId;
    return texArr;
  }

  buildShadowDraw(
    mesh: Mesh,
    material: Material,
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    worldMatrix: ArrayLike<number>,
    customLayout: DirectCustomAttrMeshEntry | undefined,
    instanced: DirectInstancedBufferEntry | undefined,
  ): KernelStandardCustomShadowDraw | undefined {
    const sub = meshEntry.record.submeshes[submeshIndex] ?? meshEntry.record.submeshes[0];
    if (sub === undefined) return undefined;
    const depthMat =
      (mesh as { readonly customDepthMaterial?: Material | null }).customDepthMaterial ?? material;
    const alphaTest = typeof depthMat.alphaTest === 'number' ? depthMat.alphaTest : 0;
    const mapObj = (depthMat as { readonly map?: Texture | null }).map ?? undefined;
    const mapEntry =
      alphaTest > 0 && mapObj !== undefined ? this.assetCache.ensureTexture(mapObj) : undefined;
    const hasAlphaTest = alphaTest > 0 && mapEntry !== undefined;
    const cullMode: 'none' | 'front' | 'back' =
      depthMat.side === DoubleSide ? 'none' : depthMat.side === BackSide ? 'front' : 'back';

    const shader = this.resolveShadowShader(
      customLayout,
      instanced?.strideBytes,
      hasAlphaTest,
      cullMode,
    );
    if (shader === undefined) return undefined;

    const idx = this.cursor++;
    const draw = this.acquireShadowDrawSlot(idx, shader, worldMatrix);
    draw.shader = shader;
    draw.meshId = meshEntry.record.meshId;
    draw.indexCount = sub.indexCount;
    draw.vertexCount = sub.vertexCount;
    draw.isUint32Index = meshEntry.record.isUint32Index;
    draw.firstIndex = sub.firstIndex;
    draw.baseVertex = sub.baseVertex;
    draw.firstVertex = sub.firstVertex;
    draw.instanceCount = instanced?.count;
    draw.firstInstance = instanced !== undefined ? 0 : undefined;
    draw.instanceBufferId = instanced?.bufferId;
    draw.worldMatrix = worldMatrix;
    draw.params[0] = hasAlphaTest ? alphaTest : 0;
    draw.textures =
      hasAlphaTest && mapEntry !== undefined && mapObj !== undefined
        ? this.bindShadowAlphaTexture(idx, mapEntry.textureId, mapObj)
        : undefined;
    return draw as unknown as KernelStandardCustomShadowDraw;
  }

  dispose(): void {
    for (const id of this.shaders.values()) {
      this.assetsApi.destroyShaderProgram(id);
    }
    this.shaders.clear();
  }
}
