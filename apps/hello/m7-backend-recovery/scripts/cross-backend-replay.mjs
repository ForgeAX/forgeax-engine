#!/usr/bin/env node
import { encodePng } from '@forgeax/engine-image/png';
import { readFile, writeFile } from 'node:fs/promises';
import { create as createDawn, globals as dawnGlobals } from 'upstream-webgpu';
import { PNG } from 'pngjs';
import { buildFrameModel, decodeTape, openReplay, requestReplayBackend } from '@forgeax/engine-rhi-debug';
import { teardownDawnInstance } from '../../../../scripts/lib/dawn-teardown.mjs';

function createStructuralReplayStubDevice() {
  const noopPass = {
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    draw() {},
    drawIndexed() {},
    drawIndirect() {},
    drawIndexedIndirect() {},
    dispatchWorkgroups() {},
    dispatchWorkgroupsIndirect() {},
    setViewport() {},
    setScissorRect() {},
    setBlendConstant() {},
    setStencilReference() {},
    beginOcclusionQuery() {},
    endOcclusionQuery() {},
    executeBundles() {},
    pushDebugGroup() {},
    popDebugGroup() {},
    insertDebugMarker() {},
    end() {},
  };
  return {
    features: new Set([
      'bgra8unorm-storage',
      'clip-distances',
      'depth-clip-control',
      'depth32float-stencil8',
      'dual-source-blending',
      'float32-blendable',
      'float32-filterable',
      'indirect-first-instance',
      'rg11b10ufloat-renderable',
      'shader-f16',
      'subgroups',
      'texture-compression-astc',
      'texture-compression-bc',
      'texture-compression-etc2',
      'timestamp-query',
    ]),
    limits: {
      maxColorAttachments: 8,
      maxSampledTexturesPerShaderStage: 64,
      maxSamplersPerShaderStage: 16,
      maxStorageBuffersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 8,
      maxUniformBuffersPerShaderStage: 12,
    },
    queue: {
      submit() {},
      writeBuffer() {},
      writeTexture() {},
      onSubmittedWorkDone: async () => undefined,
    },
    createBuffer: (desc) => ({
      size: desc.size,
      usage: desc.usage,
      destroy() {},
      mapAsync: async () => undefined,
      getMappedRange: () => new ArrayBuffer(desc.size),
      unmap() {},
    }),
    createTexture: (desc) => ({
      width: Array.isArray(desc.size) ? (desc.size[0] ?? 1) : desc.size.width,
      height: Array.isArray(desc.size) ? (desc.size[1] ?? 1) : (desc.size.height ?? 1),
      depthOrArrayLayers: Array.isArray(desc.size) ? (desc.size[2] ?? 1) : (desc.size.depthOrArrayLayers ?? 1),
      mipLevelCount: desc.mipLevelCount ?? 1,
      sampleCount: desc.sampleCount ?? 1,
      dimension: desc.dimension ?? '2d',
      format: desc.format,
      usage: desc.usage,
      createView: () => ({}),
      destroy() {},
    }),
    createSampler: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createQuerySet: () => ({ destroy() {} }),
    createCommandEncoder: () => ({
      beginRenderPass: () => noopPass,
      beginComputePass: () => noopPass,
      copyBufferToBuffer() {},
      copyBufferToTexture() {},
      copyTextureToBuffer() {},
      copyTextureToTexture() {},
      clearBuffer() {},
      resolveQuerySet() {},
      pushDebugGroup() {},
      popDebugGroup() {},
      insertDebugMarker() {},
      finish: () => ({}),
    }),
    createRenderBundleEncoder: () => ({ ...noopPass, finish: () => ({}) }),
    pushErrorScope() {},
    popErrorScope: async () => null,
    destroy() {},
  };
}

const [artifactPath, livePngPath] = process.argv.slice(2);
if (artifactPath === undefined) {
  throw new Error('usage: cross-backend-replay.mjs <artifactPath> [livePngPath]');
}

const decoded = decodeTape(new Uint8Array(await readFile(artifactPath)));
if (!decoded.ok) throw new Error(`decodeTape failed: ${decoded.error.code} (${decoded.error.hint})`);
const tape = decoded.value;
const model = buildFrameModel(tape);
const workIndex = model.works.findIndex((work) => {
  if (!work.kind.startsWith('draw')) return false;
  const pass = model.passes.find((candidate) => candidate.passIndex === work.passIndex);
  const begin = pass === undefined ? undefined : tape.events[pass.beginEventIndex];
  return (
    begin?.kind === 'beginRenderPass' &&
    begin.colorAttachmentViewHandleIds.some((candidate) => candidate !== undefined)
  );
});
const frameMarkCount = tape.events.filter((event) => event.kind === 'frameMark').length;
if (workIndex < 0 || frameMarkCount === 0) {
  throw new Error(`browser tape lacks dynamic evidence: works=${model.works.length} frameMarks=${frameMarkCount}`);
}
console.log(`[m7-backend] cross-backend selected colour workIndex=${workIndex}`);

Object.assign(globalThis, dawnGlobals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
}
let dawnGpu = createDawn([]);
Object.defineProperty(globalThis.navigator, 'gpu', {
  value: dawnGpu,
  configurable: true,
  writable: true,
});
dawnGpu.getPreferredCanvasFormat = () => 'rgba8unorm';
let dawnBackend;
try {
  const backendResult = await requestReplayBackend(tape, dawnGpu);
  if (!backendResult.ok) {
    throw new Error(`Dawn backend failed: ${backendResult.error.code} (${backendResult.error.hint})`);
  }
  dawnBackend = backendResult.value;
  const dawnReplayResult = await openReplay(tape, dawnBackend);
  if (!dawnReplayResult.ok) {
    throw new Error(`Dawn openReplay failed: ${dawnReplayResult.error.code} (${dawnReplayResult.error.hint}): ${JSON.stringify(dawnReplayResult.error.detail)}`);
  }
  const dawnInspection = await dawnReplayResult.value.inspectWork(workIndex, ['pixels']);
  if (!dawnInspection.ok) {
    throw new Error(`Dawn replay inspectWork(${workIndex}) failed: ${dawnInspection.error.code} (${dawnInspection.error.hint})`);
  }
  const dawnReadback = dawnInspection.value.attachment;
  if (
    dawnReadback?.kind !== 'texture' ||
    dawnReadback.width === undefined ||
    dawnReadback.height === undefined
  ) {
    throw new Error(`Dawn replay produced no color attachment: ${JSON.stringify(dawnInspection.value)}`);
  }
  const dawnLitBytes = dawnReadback.bytes.reduce((count, byte) => count + (byte > 8 ? 1 : 0), 0);
  if (dawnReadback.width <= 0 || dawnReadback.height <= 0 || dawnLitBytes === 0) {
    throw new Error(
      `Dawn replay produced an empty render target: ${dawnReadback.width}x${dawnReadback.height} litBytes=${dawnLitBytes}`,
    );
  }
  let livePixelDelta;
  if (livePngPath !== undefined) {
    const livePng = PNG.sync.read(await readFile(livePngPath));
    if (livePng.width !== dawnReadback.width || livePng.height !== dawnReadback.height) {
      throw new Error(
        `Dawn/live dimensions differ: dawn=${dawnReadback.width}x${dawnReadback.height} live=${livePng.width}x${livePng.height}`,
      );
    }
    let totalDelta = 0;
    for (let index = 0; index < dawnReadback.bytes.length; index += 4) {
      totalDelta +=
        (Math.abs((livePng.data[index] ?? 0) - (dawnReadback.bytes[index] ?? 0)) +
          Math.abs((livePng.data[index + 1] ?? 0) - (dawnReadback.bytes[index + 1] ?? 0)) +
          Math.abs((livePng.data[index + 2] ?? 0) - (dawnReadback.bytes[index + 2] ?? 0))) /
        3;
    }
    livePixelDelta =
      dawnReadback.bytes.length === 0
        ? Number.POSITIVE_INFINITY
        : totalDelta / (dawnReadback.bytes.length / 4);
    await writeFile(
      `${livePngPath}.dawn.png`,
      encodePng(dawnReadback.width, dawnReadback.height, dawnReadback.bytes),
    );
    if (livePixelDelta > 0.1) {
      throw new Error(`Dawn/live pixel delta too large: ${livePixelDelta.toFixed(5)} > 0.1`);
    }
  }
  if (!(await dawnReplayResult.value.dispose()).ok) throw new Error('Dawn replay dispose failed');

  const stubDevice = createStructuralReplayStubDevice();
  const nullReplayResult = await openReplay(tape, stubDevice);
  if (!nullReplayResult.ok) {
    throw new Error(`stub openReplay failed: ${nullReplayResult.error.code} (${nullReplayResult.error.hint}): ${JSON.stringify(nullReplayResult.error.detail)}`);
  }
  const nullInspection = await nullReplayResult.value.inspectWork(workIndex);
  if (!nullInspection.ok) {
    throw new Error(`stub replay inspectWork(${workIndex}) failed: ${nullInspection.error.code} (${nullInspection.error.hint})`);
  }
  if (!(await nullReplayResult.value.dispose()).ok) throw new Error('stub replay dispose failed');

  console.log(
    `[m7-backend] same-scene cross-backend replay: PASS (browser .rhitape -> Dawn pixel readback + stub structural replay; events=${tape.events.length}, works=${model.works.length}, frameMarks=${frameMarkCount}, dawnRt=${dawnReadback.width}x${dawnReadback.height}, dawnLitBytes=${dawnLitBytes}, livePixelDelta=${livePixelDelta === undefined ? 'not-requested' : livePixelDelta.toFixed(5)})`,
  );
} finally {
  await teardownDawnInstance(
    dawnBackend === undefined ? [] : [dawnBackend.gpuDevice],
    () => {
      if (globalThis.navigator.gpu === dawnGpu) delete globalThis.navigator.gpu;
      dawnGpu = undefined;
    },
  );
}
