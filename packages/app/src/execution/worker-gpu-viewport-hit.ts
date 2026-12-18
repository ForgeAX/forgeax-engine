import type { RenderPublication } from '@forgeax/engine-runtime';
// Real WebGPU GPU viewport-hit proxy pass for split Render Worker KernelRenderHost.
// Warms up a lightweight `viewport-hit-proxy` render pipeline on the Render Worker's
// GPUDevice, renders 1-indexed entity IDs into an `r32uint` target inside a
// `viewport-hit-pass` render pass on demand, and reads back the picked pixel via an
// asynchronous `viewport-hit-readback` buffer so ordinary frames continue while mapping.

import { meshAttributeWindow } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import type { ViewportHitRequest, ViewportHitResult } from '@forgeax/engine-render';
import type { MeshAsset } from '@forgeax/engine-types';

type RenderPublicationMetadata = RenderPublication['metadata'];

const HIT_SHADER_WGSL = /* wgsl */ `
struct HitUniforms {
  mvp: mat4x4<f32>,
  entityId: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> u: HitUniforms;

@vertex
fn vs_main(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return u.mvp * vec4<f32>(pos, 1.0);
}

@fragment
fn fs_main() -> @location(0) u32 {
  return u.entityId;
}
`;

const UNIFORM_ALIGNMENT = 256;
const UNIFORM_STRIDE = 256;

export interface WorkerGpuHitMeshEntry {
  readonly entityKey: number;
  readonly meshSourceHandle: number;
  readonly mesh: MeshAsset;
  readonly worldMatrix: Float32Array;
}

export interface WorkerGpuHitSceneSnapshot {
  readonly metadata: RenderPublicationMetadata | undefined;
  readonly meshes: readonly WorkerGpuHitMeshEntry[];
  readonly frameId: number;
  readonly publicationRevision: number;
  readonly deviceGeneration: number;
}

export interface WorkerGpuViewportHitController {
  notifyFrameDrawn(frameId: number): void;
  invalidateMesh(sourceHandle: number): void;
  pick(request: ViewportHitRequest, signal?: AbortSignal): Promise<ViewportHitResult>;
  dispose(): void;
}

interface CachedGpuMeshBuffers {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer | undefined;
  readonly indexFormat: GPUIndexFormat | undefined;
  readonly drawCount: number;
}

interface FrameWaiter {
  readonly afterFrameId: number;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

function extractMeshPositions(mesh: MeshAsset): Float32Array | undefined {
  const posWin = meshAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count < 3) return undefined;
  const out = new Float32Array(posWin.count * 3);
  const { data, offset, stride } = posWin;
  for (let i = 0; i < posWin.count; i++) {
    const base = offset + i * stride;
    out[i * 3] = data[base] ?? 0;
    out[i * 3 + 1] = data[base + 1] ?? 0;
    out[i * 3 + 2] = data[base + 2] ?? 0;
  }
  return out;
}

function buildCameraViewProj(
  cam: RenderPublicationMetadata['cameras'][number],
  width: number,
  height: number,
): Float32Array | undefined {
  const view = mat4.create();
  if (mat4.invert(view, cam.world) === null) return undefined;
  const proj = mat4.create();
  const aspect =
    typeof cam.aspect === 'number' && Number.isFinite(cam.aspect) && cam.aspect > 0
      ? cam.aspect
      : Math.max(1, width) / Math.max(1, height);
  if (cam.projection === 'orthographic') {
    mat4.orthographic(
      proj,
      cam.orthoLeft ?? -1,
      cam.orthoRight ?? 1,
      cam.orthoBottom ?? -1,
      cam.orthoTop ?? 1,
      cam.near,
      cam.far,
    );
  } else {
    mat4.perspective(proj, cam.fov, aspect, cam.near, cam.far);
  }
  const viewProj = mat4.create();
  mat4.multiply(viewProj, proj, view);
  return viewProj;
}

function uploadMeshBuffers(device: GPUDevice, mesh: MeshAsset): CachedGpuMeshBuffers | undefined {
  const positions = extractMeshPositions(mesh);
  if (positions === undefined || positions.length < 9) return undefined;
  const vertexBytes = Math.ceil(positions.byteLength / 4) * 4;
  const vertexBuffer = device.createBuffer({
    label: 'viewport-hit-vertices',
    size: vertexBytes,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    vertexBuffer,
    0,
    positions.buffer,
    positions.byteOffset,
    positions.byteLength,
  );

  const rawIndices = mesh.indices;
  if (rawIndices instanceof Uint16Array || rawIndices instanceof Uint32Array) {
    if (rawIndices.length === 0) {
      vertexBuffer.destroy();
      return undefined;
    }
    const indexBytes = Math.ceil(rawIndices.byteLength / 4) * 4;
    const indexBuffer = device.createBuffer({
      label: 'viewport-hit-indices',
      size: indexBytes,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    const padded = new Uint8Array(indexBytes);
    padded.set(new Uint8Array(rawIndices.buffer, rawIndices.byteOffset, rawIndices.byteLength));
    device.queue.writeBuffer(indexBuffer, 0, padded);
    return {
      vertexBuffer,
      indexBuffer,
      indexFormat: rawIndices instanceof Uint32Array ? 'uint32' : 'uint16',
      drawCount: rawIndices.length,
    };
  }
  return {
    vertexBuffer,
    indexBuffer: undefined,
    indexFormat: undefined,
    drawCount: Math.floor(positions.length / 3),
  };
}

function createHitPipeline(device: GPUDevice): Promise<GPURenderPipeline> {
  const module = device.createShaderModule({
    label: 'viewport-hit-proxy-wgsl',
    code: HIT_SHADER_WGSL,
  });
  return device.createRenderPipelineAsync({
    label: 'viewport-hit-proxy',
    layout: 'auto',
    vertex: {
      module,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 12,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
        },
      ],
    },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{ format: 'r32uint' }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: {
      format: 'depth24plus',
      depthWriteEnabled: true,
      depthCompare: 'less',
    },
  });
}

function writeMvpUniforms(
  device: GPUDevice,
  viewProj: Float32Array,
  entries: readonly WorkerGpuHitMeshEntry[],
): { readonly buffer: GPUBuffer; readonly mvpCount: number } {
  const count = Math.max(1, entries.length);
  const bytes = new ArrayBuffer(count * UNIFORM_STRIDE);
  const mvp = mat4.create();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    mat4.multiply(mvp, viewProj, entry.worldMatrix);
    new Float32Array(bytes, i * UNIFORM_STRIDE, 16).set(mvp);
    new Uint32Array(bytes, i * UNIFORM_STRIDE + 64, 1)[0] = i + 1;
  }
  const buffer = device.createBuffer({
    label: 'viewport-hit-uniforms',
    size: count * UNIFORM_STRIDE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, bytes);
  return { buffer, mvpCount: entries.length };
}

function destroyCachedBuffers(cached: CachedGpuMeshBuffers): void {
  cached.vertexBuffer.destroy();
  cached.indexBuffer?.destroy();
}

export function createWorkerGpuViewportHitController(
  device: GPUDevice,
  getSnapshot: () => WorkerGpuHitSceneSnapshot,
): WorkerGpuViewportHitController {
  let disposed = false;
  const meshCache = new Map<number, CachedGpuMeshBuffers>();
  const waiters: FrameWaiter[] = [];
  const pipelinePromise = createHitPipeline(device).catch(() => undefined);

  let colorTexture: GPUTexture | undefined;
  let depthTexture: GPUTexture | undefined;
  let targetWidth = 0;
  let targetHeight = 0;

  const ensureTargets = (width: number, height: number): boolean => {
    if (colorTexture !== undefined && targetWidth === width && targetHeight === height) return true;
    colorTexture?.destroy();
    depthTexture?.destroy();
    colorTexture = device.createTexture({
      label: 'viewport-hit-color',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'r32uint',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    depthTexture = device.createTexture({
      label: 'viewport-hit-depth',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    targetWidth = width;
    targetHeight = height;
    return true;
  };

  const getOrUploadMesh = (entry: WorkerGpuHitMeshEntry): CachedGpuMeshBuffers | undefined => {
    const existing = meshCache.get(entry.meshSourceHandle);
    if (existing !== undefined) return existing;
    const uploaded = uploadMeshBuffers(device, entry.mesh);
    if (uploaded !== undefined) meshCache.set(entry.meshSourceHandle, uploaded);
    return uploaded;
  };

  const waitForFrameAfter = (afterFrameId: number, signal?: AbortSignal): Promise<void> => {
    if (getSnapshot().frameId > afterFrameId) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter: FrameWaiter = { afterFrameId, resolve, reject };
      waiters.push(waiter);
      const onAbort = () => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const encodeAndReadback = async (
    pipeline: GPURenderPipeline,
    viewProj: Float32Array,
    snapshot: WorkerGpuHitSceneSnapshot,
    width: number,
    height: number,
    px: number,
    py: number,
  ): Promise<number> => {
    ensureTargets(width, height);
    if (colorTexture === undefined || depthTexture === undefined) return 0;
    const { buffer: uniformBuffer } = writeMvpUniforms(device, viewProj, snapshot.meshes);
    const readback = device.createBuffer({
      label: 'viewport-hit-readback',
      size: UNIFORM_ALIGNMENT,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'viewport-hit-encoder' });
      const pass = encoder.beginRenderPass({
        label: 'viewport-hit-pass',
        colorAttachments: [
          {
            view: colorTexture.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        depthStencilAttachment: {
          view: depthTexture.createView(),
          depthClearValue: 1,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      pass.setPipeline(pipeline);
      const bindGroupLayout = pipeline.getBindGroupLayout(0);
      for (let i = 0; i < snapshot.meshes.length; i++) {
        const entry = snapshot.meshes[i];
        if (entry === undefined) continue;
        const buffers = getOrUploadMesh(entry);
        if (buffers === undefined) continue;
        const bindGroup = device.createBindGroup({
          layout: bindGroupLayout,
          entries: [
            {
              binding: 0,
              resource: { buffer: uniformBuffer, offset: i * UNIFORM_STRIDE, size: 80 },
            },
          ],
        });
        pass.setBindGroup(0, bindGroup);
        pass.setVertexBuffer(0, buffers.vertexBuffer);
        if (buffers.indexBuffer !== undefined && buffers.indexFormat !== undefined) {
          pass.setIndexBuffer(buffers.indexBuffer, buffers.indexFormat);
          pass.drawIndexed(buffers.drawCount);
        } else {
          pass.draw(buffers.drawCount);
        }
      }
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: colorTexture, origin: { x: px, y: py, z: 0 } },
        { buffer: readback, bytesPerRow: UNIFORM_ALIGNMENT, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const hitIndex = new Uint32Array(readback.getMappedRange(0, 4))[0] ?? 0;
      readback.unmap();
      return hitIndex;
    } finally {
      readback.destroy();
      uniformBuffer.destroy();
    }
  };

  return {
    notifyFrameDrawn(frameId: number) {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w !== undefined && frameId > w.afterFrameId) {
          waiters.splice(i, 1);
          w.resolve();
        }
      }
    },
    invalidateMesh(sourceHandle: number) {
      const existing = meshCache.get(sourceHandle);
      if (existing !== undefined) {
        destroyCachedBuffers(existing);
        meshCache.delete(sourceHandle);
      }
    },
    async pick(request: ViewportHitRequest, signal?: AbortSignal): Promise<ViewportHitResult> {
      if (disposed || signal?.aborted) return { kind: 'stale', reason: 'cancelled' };
      const pipeline = await pipelinePromise;
      if (disposed || signal?.aborted) return { kind: 'stale', reason: 'cancelled' };
      if (pipeline === undefined) return { kind: 'unavailable', reason: 'hit-pass' };
      try {
        await waitForFrameAfter(request.afterFrameId, signal);
      } catch {
        return { kind: 'stale', reason: 'cancelled' };
      }
      if (disposed || signal?.aborted) return { kind: 'stale', reason: 'cancelled' };
      const snapshot = getSnapshot();
      if (
        request.deviceGeneration !== undefined &&
        snapshot.deviceGeneration !== request.deviceGeneration
      ) {
        return { kind: 'stale', reason: 'device-generation' };
      }
      const cam = snapshot.metadata?.cameras[0];
      const width = Math.max(1, Math.round(request.width));
      const height = Math.max(1, Math.round(request.height));
      if (cam === undefined) return { kind: 'unavailable', reason: 'no-ready-frame' };
      if (
        !Number.isFinite(request.x) ||
        !Number.isFinite(request.y) ||
        request.x < 0 ||
        request.y < 0 ||
        request.x >= width ||
        request.y >= height
      ) {
        return {
          kind: 'miss',
          entity: null,
          frameId: snapshot.frameId,
          publicationRevision: snapshot.publicationRevision,
        };
      }
      const viewProj = buildCameraViewProj(cam, width, height);
      if (viewProj === undefined) return { kind: 'unavailable', reason: 'view-coverage' };
      const px = Math.floor(request.x);
      const py = Math.floor(request.y);
      const hitIndex = await encodeAndReadback(pipeline, viewProj, snapshot, width, height, px, py);
      if (disposed || signal?.aborted) return { kind: 'stale', reason: 'cancelled' };
      const afterReadback = getSnapshot();
      if (afterReadback.deviceGeneration !== snapshot.deviceGeneration) {
        return { kind: 'stale', reason: 'device-generation' };
      }
      if (hitIndex === 0) {
        return {
          kind: 'miss',
          entity: null,
          frameId: snapshot.frameId,
          publicationRevision: snapshot.publicationRevision,
        };
      }
      const matched = snapshot.meshes[hitIndex - 1];
      if (matched === undefined) {
        return {
          kind: 'miss',
          entity: null,
          frameId: snapshot.frameId,
          publicationRevision: snapshot.publicationRevision,
        };
      }
      return {
        kind: 'hit',
        entity: matched.entityKey,
        frameId: snapshot.frameId,
        publicationRevision: snapshot.publicationRevision,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const w of waiters.splice(0)) w.reject(new Error('disposed'));
      for (const buffers of meshCache.values()) destroyCachedBuffers(buffers);
      meshCache.clear();
      colorTexture?.destroy();
      depthTexture?.destroy();
      colorTexture = undefined;
      depthTexture = undefined;
    },
  };
}
