// GPU Viewport Hit Proxy draw feeder for owned-kernel WebGPU devices.
// Uploads mesh position/index buffers on the kernel's WebGPU device and populates
// `ViewportHitCapture` draws so `@forgeax/engine-render`'s `createViewportHitRequests`
// and `createViewportHitProxy` execute real GPU rasterized, Reverse-Z depth-occluded
// entity picking without CPU ray-casting.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import {
  type BarrelDistortionMapping,
  MeshFilter,
  MeshRenderer,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import type { ViewportHitCapture } from '@forgeax/engine-render/internal';
import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  PipelineLayout,
  RenderPipeline,
  RenderPipelineDescriptor,
  RhiDevice,
  ShaderModule,
} from '@forgeax/engine-rhi';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialRenderState,
  MeshAsset,
} from '@forgeax/engine-types';

const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_STAGE_VERTEX = 0x1;
const UNIFORM_STRIDE_BYTES = 256;

const HIT_PROXY_VERTEX_WGSL = /* wgsl */ `
struct DrawUniform {
  mvp: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;

@vertex fn vs(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {
  return u_draw.mvp * vec4<f32>(position, 1.0);
}

@fragment fn fs_placeholder() -> @location(0) vec4<f32> {
  return vec4<f32>(1.0);
}
`;

interface CachedMeshGpuBuffers {
  readonly revision: number;
  readonly vertexBuffer: Buffer;
  readonly indexBuffer: Buffer | null;
  readonly indexFormat: 'uint16' | 'uint32';
  readonly drawCount: number;
}

function multiplyMat4(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  const a00 = a[0] ?? 1;
  const a01 = a[1] ?? 0;
  const a02 = a[2] ?? 0;
  const a03 = a[3] ?? 0;
  const a10 = a[4] ?? 0;
  const a11 = a[5] ?? 1;
  const a12 = a[6] ?? 0;
  const a13 = a[7] ?? 0;
  const a20 = a[8] ?? 0;
  const a21 = a[9] ?? 0;
  const a22 = a[10] ?? 1;
  const a23 = a[11] ?? 0;
  const a30 = a[12] ?? 0;
  const a31 = a[13] ?? 0;
  const a32 = a[14] ?? 0;
  const a33 = a[15] ?? 1;

  for (let col = 0; col < 4; col += 1) {
    const o = col * 4;
    const b0 = b[o] ?? 0;
    const b1 = b[o + 1] ?? 0;
    const b2 = b[o + 2] ?? 0;
    const b3 = b[o + 3] ?? 0;
    out[o] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[o + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[o + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[o + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
  return out;
}

function composeTrsMat4(
  out: Float32Array,
  pos: ArrayLike<number> | undefined,
  q: ArrayLike<number> | undefined,
  scale: ArrayLike<number> | undefined,
): Float32Array {
  const x = q?.[0] ?? 0;
  const y = q?.[1] ?? 0;
  const z = q?.[2] ?? 0;
  const w = q?.[3] ?? 1;
  const sx = scale?.[0] ?? 1;
  const sy = scale?.[1] ?? 1;
  const sz = scale?.[2] ?? 1;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = pos?.[0] ?? 0;
  out[13] = pos?.[1] ?? 0;
  out[14] = pos?.[2] ?? 0;
  out[15] = 1;
  return out;
}

function readMeshAsset(
  assets: AssetRegistry,
  handle: AssetHandle,
): { readonly mesh: MeshAsset; readonly revision: number } | undefined {
  const rev = assets.revision(handle);
  if (!rev.ok) return undefined;
  const snap = assets.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MeshAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'mesh') return undefined;
    return { mesh: readRes.value, revision: rev.value };
  } finally {
    snap.value.dispose();
  }
}

function readMaterialRenderState(
  assets: AssetRegistry,
  handle: AssetHandle | undefined,
): MaterialRenderState | undefined {
  if (handle === undefined || Number(handle) <= 0) return undefined;
  const snap = assets.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MaterialAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'material') return undefined;
    return readRes.value.passes?.[0]?.renderState;
  } finally {
    snap.value.dispose();
  }
}

export interface KernelGpuHitProxyFeeder {
  populate(
    world: World,
    assets: AssetRegistry,
    mapping: BarrelDistortionMapping | undefined,
    capture: ViewportHitCapture,
  ): void;
  dispose(): void;
}

export function createKernelGpuHitProxyFeeder(
  gpuDevice: GPUDevice,
  rhiDevice: RhiDevice,
): KernelGpuHitProxyFeeder {
  let bgl: BindGroupLayout | undefined;
  let pipelineLayout: PipelineLayout | undefined;
  let basePipeline: RenderPipeline | undefined;
  let basePipelineDescriptor: RenderPipelineDescriptor | undefined;
  let uniformBuffer: Buffer | undefined;
  let uniformBindGroup: BindGroup | undefined;
  let uniformCapacity = 0;
  const meshCache = new Map<number, CachedMeshGpuBuffers>();
  const viewProjScratch = new Float32Array(16);
  const modelScratch = new Float32Array(16);

  function ensureBasePipeline(): RenderPipeline {
    if (basePipeline !== undefined) return basePipeline;
    const module = gpuDevice.createShaderModule({
      label: 'forgeax::kernel-hit-proxy-vs',
      code: HIT_PROXY_VERTEX_WGSL,
    }) as unknown as ShaderModule;
    bgl = rhiDevice
      .createBindGroupLayout({
        label: 'forgeax::kernel-hit-proxy-bgl',
        entries: [
          {
            binding: 0,
            visibility: GPU_STAGE_VERTEX,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 },
          },
        ],
      })
      .unwrap();
    pipelineLayout = rhiDevice
      .createPipelineLayout({
        label: 'forgeax::kernel-hit-proxy-layout',
        bindGroupLayouts: [bgl],
      })
      .unwrap();
    const descriptor: RenderPipelineDescriptor = {
      label: 'forgeax::kernel-hit-proxy-source',
      layout: pipelineLayout,
      vertex: {
        module,
        entryPoint: 'vs',
        buffers: [
          {
            arrayStride: 12,
            stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      fragment: {
        module,
        entryPoint: 'fs_placeholder',
        targets: [{ format: 'rgba8unorm' }],
      },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'greater',
      },
    };
    basePipeline = rhiDevice.createRenderPipeline(descriptor).unwrap();
    basePipelineDescriptor = descriptor;
    return basePipeline;
  }

  function ensureUniformCapacity(drawCount: number): {
    readonly buffer: Buffer;
    readonly bindGroup: BindGroup;
  } {
    const needed = Math.max(16, drawCount);
    if (
      uniformBuffer !== undefined &&
      uniformBindGroup !== undefined &&
      needed <= uniformCapacity
    ) {
      return { buffer: uniformBuffer, bindGroup: uniformBindGroup };
    }
    if (uniformBuffer !== undefined) {
      rhiDevice.destroyBuffer(uniformBuffer);
    }
    let nextCap = Math.max(16, uniformCapacity * 2);
    while (nextCap < needed) nextCap *= 2;
    uniformCapacity = nextCap;
    uniformBuffer = rhiDevice
      .createBuffer({
        label: 'forgeax::kernel-hit-proxy-uniforms',
        size: uniformCapacity * UNIFORM_STRIDE_BYTES,
        usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
      })
      .unwrap();
    if (bgl === undefined) ensureBasePipeline();
    uniformBindGroup = rhiDevice
      .createBindGroup({
        label: 'forgeax::kernel-hit-proxy-bg',
        layout: bgl as BindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: { kind: 'buffer', value: { buffer: uniformBuffer, offset: 0, size: 64 } },
          },
        ],
      })
      .unwrap();
    return { buffer: uniformBuffer, bindGroup: uniformBindGroup };
  }

  function ensureMeshBuffers(
    assets: AssetRegistry,
    handle: AssetHandle,
  ): CachedMeshGpuBuffers | undefined {
    const resolved = readMeshAsset(assets, handle);
    if (resolved === undefined) return undefined;
    const key = Number(handle);
    const cached = meshCache.get(key);
    if (cached !== undefined && cached.revision === resolved.revision) return cached;
    if (cached !== undefined) {
      rhiDevice.destroyBuffer(cached.vertexBuffer);
      if (cached.indexBuffer !== null) rhiDevice.destroyBuffer(cached.indexBuffer);
      meshCache.delete(key);
    }
    const positions = resolved.mesh.attributes?.position;
    let posFloats: Float32Array | undefined =
      positions instanceof Float32Array && positions.length >= 3 ? positions : undefined;
    if (posFloats === undefined && resolved.mesh.vertices instanceof Float32Array) {
      const verts = resolved.mesh.vertices;
      const count = Math.floor(verts.length / 12);
      if (count > 0) {
        posFloats = new Float32Array(count * 3);
        for (let i = 0; i < count; i += 1) {
          posFloats[i * 3] = verts[i * 12] ?? 0;
          posFloats[i * 3 + 1] = verts[i * 12 + 1] ?? 0;
          posFloats[i * 3 + 2] = verts[i * 12 + 2] ?? 0;
        }
      }
    }
    if (posFloats === undefined || posFloats.length < 3) return undefined;
    const posBytes = new Uint8Array(posFloats.buffer, posFloats.byteOffset, posFloats.byteLength);
    const alignedVertexBytes = Math.max(16, Math.ceil(posBytes.byteLength / 4) * 4);
    const vertexBuffer = rhiDevice
      .createBuffer({
        label: `forgeax::kernel-hit-proxy-vb:${key}`,
        size: alignedVertexBytes,
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      })
      .unwrap();
    rhiDevice.queue.writeBuffer(vertexBuffer, 0, posBytes).unwrap();

    let indexBuffer: Buffer | null = null;
    let indexFormat: 'uint16' | 'uint32' = 'uint16';
    let drawCount = Math.floor(posFloats.length / 3);
    const indices = resolved.mesh.indices;
    if (indices !== undefined && indices.length > 0) {
      indexFormat = indices instanceof Uint32Array ? 'uint32' : 'uint16';
      const idxRaw = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
      const alignedIdxBytes = Math.max(4, Math.ceil(idxRaw.byteLength / 4) * 4);
      const paddedIdx =
        alignedIdxBytes === idxRaw.byteLength
          ? idxRaw
          : (() => {
              const copy = new Uint8Array(alignedIdxBytes);
              copy.set(idxRaw);
              return copy;
            })();
      indexBuffer = rhiDevice
        .createBuffer({
          label: `forgeax::kernel-hit-proxy-ib:${key}`,
          size: alignedIdxBytes,
          usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
        })
        .unwrap();
      rhiDevice.queue.writeBuffer(indexBuffer, 0, paddedIdx).unwrap();
      drawCount = indices.length;
    }

    const entry: CachedMeshGpuBuffers = {
      revision: resolved.revision,
      vertexBuffer,
      indexBuffer,
      indexFormat,
      drawCount,
    };
    meshCache.set(key, entry);
    return entry;
  }

  return {
    populate(world, assets, mapping, capture) {
      const camera = mapping?.camera;
      if (camera === undefined) return;
      multiplyMat4(viewProjScratch, camera.projectionMatrix, camera.viewMatrix);
      const pipeline = ensureBasePipeline();
      if (basePipelineDescriptor !== undefined) {
        capture.registerSource(pipeline, {
          descriptor: basePipelineDescriptor,
          fragmentSource: HIT_PROXY_VERTEX_WGSL,
          fragmentEffects: undefined,
        });
      }
      const worldAssets =
        (world as { readonly assets?: AssetRegistry | undefined }).assets ?? assets;
      const query = world.query({
        read: [MeshFilter, MeshRenderer],
        optional: [Transform, GlobalTransform, Visibility],
      });
      if (!query.ok) return;

      const entries: {
        readonly entity: number;
        readonly mesh: CachedMeshGpuBuffers;
        readonly state: MaterialRenderState | undefined;
        readonly mvp: Float32Array;
      }[] = [];

      query.value.forEach((row) => {
        const vis = row.get(Visibility);
        if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
        const filter = row.get(MeshFilter);
        const renderer = row.get(MeshRenderer);
        if (filter.assetHandle === undefined || Number(filter.assetHandle) <= 0) return;
        const meshBuffers = ensureMeshBuffers(worldAssets, filter.assetHandle);
        if (meshBuffers === undefined || meshBuffers.drawCount <= 0) return;
        const globalTx = row.get(GlobalTransform);
        const localTx = row.get(Transform);
        const worldMat =
          globalTx?.world !== undefined && globalTx.world.length >= 16
            ? globalTx.world
            : composeTrsMat4(modelScratch, localTx?.pos, localTx?.quat, localTx?.scale);
        const mvp = new Float32Array(16);
        multiplyMat4(mvp, viewProjScratch, worldMat);
        const state = readMaterialRenderState(worldAssets, renderer.materials?.[0]);
        entries.push({
          entity: Number(row.entity),
          mesh: meshBuffers,
          state,
          mvp,
        });
      });

      if (entries.length === 0) return;
      const { buffer, bindGroup } = ensureUniformCapacity(entries.length);
      const staged = new Uint8Array(entries.length * UNIFORM_STRIDE_BYTES);
      for (let i = 0; i < entries.length; i += 1) {
        const item = entries[i];
        if (item === undefined) continue;
        staged.set(
          new Uint8Array(item.mvp.buffer, item.mvp.byteOffset, 64),
          i * UNIFORM_STRIDE_BYTES,
        );
        if (capture.warmup) {
          capture.recordPipeline({ pipeline, state: item.state });
        } else {
          capture.record({
            entity: item.entity,
            pipeline,
            state: item.state,
            bindings: [{ group: bindGroup, offsets: [i * UNIFORM_STRIDE_BYTES] }],
            vertex: item.mesh.vertexBuffer,
            indices:
              item.mesh.indexBuffer === null
                ? null
                : { buffer: item.mesh.indexBuffer, format: item.mesh.indexFormat },
            first: 0,
            count: item.mesh.drawCount,
            baseVertex: 0,
            instanceCount: 1,
            firstInstance: 0,
          });
        }
      }
      rhiDevice.queue.writeBuffer(buffer, 0, staged).unwrap();
    },
    dispose() {
      if (uniformBuffer !== undefined) {
        rhiDevice.destroyBuffer(uniformBuffer);
        uniformBuffer = undefined;
      }
      uniformBindGroup = undefined;
      uniformCapacity = 0;
      for (const cached of meshCache.values()) {
        rhiDevice.destroyBuffer(cached.vertexBuffer);
        if (cached.indexBuffer !== null) rhiDevice.destroyBuffer(cached.indexBuffer);
      }
      meshCache.clear();
      bgl = undefined;
      pipelineLayout = undefined;
      basePipeline = undefined;
      basePipelineDescriptor = undefined;
    },
  };
}
