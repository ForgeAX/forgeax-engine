import { AssetRegistry, selectMaterialPassProgram } from '@forgeax/engine-assets-runtime';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import { AssetGuid } from '@forgeax/engine-pack';
import { materialContribution } from '@forgeax/engine-render';
import {
  type BindingSetId,
  ensureKernelModuleReady,
  KernelRenderGraphBuilder,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  encodeTape,
  openReplay,
  type RecorderAttachment,
  replayDeviceRequest,
  tapeDigest,
} from '@forgeax/engine-rhi-debug';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import type { RuntimeAssetBinding } from '@forgeax/engine-types';
import { expect } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../../../shader-compiler/src/material/variant-context';
import { createDevImportTransport } from '../dev-import-transport';
import { compactTape } from './compact-tape.fixture';
import { describeReplayWork } from './replay-inspections.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

function perspectiveLookAtZ3(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovY * 0.5);
  const nf = 1 / (near - far);
  // Column-major WebGPU [0, 1] depth projection * translate(0, 0, -3).
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = far * nf;
  out[11] = -1;
  out[14] = far * near * nf - 3 * (far * nf);
  out[15] = 3;
  return out;
}

function packIdentityMat4(): Float32Array {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export async function verifyMaterialMrt(options: {
  binding: RuntimeAssetBinding;
  guid: string;
  shaderManifestUrl: string;
  save(name: string, bytes: Uint8Array): void | Promise<void>;
}) {
  const errors: unknown[] = [];
  const module = (await ensureKernelModuleReady({ backend: 'webgpu' })) as WasmWgpuKernelModule;
  let attached: RecorderAttachment | undefined;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: {
      async deviceCreated(device) {
        device.addEventListener('uncapturederror', (event) => {
          errors.push(event.error.message);
        });
        attached = (await attachGpuDeviceRecorder(device, {})).unwrap();
      },
    },
  });
  if (attached === undefined) throw new Error('missing kernel GPU device recorder');
  const recorder = attached;
  const replayDevices: GPUDevice[] = [];
  const assets = new AssetRegistry({
    importTransport: createDevImportTransport(options.binding),
    shaderRegistry: new ShaderRegistry({ prepareProgramCompiler: prepareShaderProgramCompiler }),
  });
  assets.installDecoder(materialContribution.kind, materialContribution.decoder);
  try {
    assets.configureRuntimeBinding(options.binding);
    const materialHandle = (
      await assets.load(renderValue(AssetGuid.parse(options.guid)), 'material')
    ).unwrap();
    const material = assets.read(materialHandle).unwrap();
    const materialPass = material.passes?.[0];
    expect(materialPass?.outputs).toHaveLength(4);
    const projection = assets.getMaterialProjection(materialHandle).unwrap();
    if (projection === undefined) throw new Error('missing MRT material projection');
    const selected = selectMaterialPassProgram(
      projection,
      'Forward',
      DEFAULT_MATERIAL_VARIANT_CONTEXT,
    );
    const artifact = assets.getMaterialArtifact(selected.specializationKey);
    if (artifact === undefined) throw new Error('missing cooked MRT WGSL artifact');
    const cookedWgsl = new TextDecoder().decode(artifact.bytes);
    const objectIdValue = Number(material.values?.objectId ?? 0);

    const box = createBoxGeometry(1.5, 1.5, 1.5).unwrap();
    const positions = box.attributes.position;
    const indices = box.indices;
    if (!(positions instanceof Float32Array) || indices === undefined) {
      throw new Error('missing box mesh positions/indices');
    }
    const meshId = kernel.assets
      .createMesh(
        {
          vertexLayoutId: 1,
          vertexCount: positions.length / 3,
          indexCount: indices.length,
          indexFormat: indices instanceof Uint32Array ? 'uint32' : 'uint16',
        },
        new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
        new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
      )
      .unwrap();

    // Match the exact cooked MRT outputs from the MaterialAsset.
    const outputs = materialPass?.outputs ?? [];
    const shaderId = kernel.assets
      .registerShaderProgram({
        code: cookedWgsl,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: [
          {
            arrayStride: 12,
            attributes: [{ format: 'float32x3', offset: 0, shaderLocation: 0 }],
          },
        ],
        colorTargets: outputs.map((out) => ({
          format: out.format as GPUTextureFormat,
          ...(out.blend === undefined ? {} : { blendState: out.blend as GPUBlendState }),
          ...(out.writeMask === undefined ? {} : { writeMask: out.writeMask }),
        })),
        depthStencil: {
          format: 'depth32float-stencil8',
          depthWriteEnabled: true,
          depthCompare: 'less-equal',
        },
        cullMode: 'none',
        label: 'material-mrt-cooked',
      })
      .unwrap();

    // Group 0: View UBO (1408 bytes, worldViewProj at offset 0).
    const viewUboF32 = new Float32Array(1408 / 4);
    viewUboF32.set(perspectiveLookAtZ3(Math.PI / 3, 1, 0.1, 10), 0);
    const viewUboBytes = new Uint8Array(viewUboF32.buffer);

    // Group 1: Material parameters UBO (objectId u32 at offset 0, 16-byte aligned).
    const matUboU32 = new Uint32Array(4);
    matUboU32[0] = objectIdValue >>> 0;
    const matUboBytes = new Uint8Array(matUboU32.buffer);

    // Group 2: Meshes storage buffer (Mesh struct in common.wgsl is 208 bytes; pad to 256).
    const meshDataF32 = new Float32Array(64);
    const idMat = packIdentityMat4();
    meshDataF32.set(idMat, 0);
    meshDataF32.set(idMat, 16);
    const meshesBufId = kernel.assets
      .createBuffer(
        { size: meshDataF32.byteLength, usage: 0x0080 | 0x0008, label: 'mrt-meshes' },
        new Uint8Array(meshDataF32.buffer),
      )
      .unwrap();

    interface MrtFrame {
      readonly ticketBase: number;
    }

    let nextTicket = 100;
    for (const extent of [32, 48]) {
      const builder = new KernelRenderGraphBuilder<MrtFrame>();
      const formats = ['rgba16float', 'r32uint', 'rgba8unorm', 'rgba16float'] as const;
      const colorHandles = formats.map((format, i) =>
        builder.createTexture(`mrt-${i}`, { format, width: extent, height: extent }).unwrap(),
      );
      const depthHandle = builder
        .createTexture('mrt-depth', {
          format: 'depth32float-stencil8',
          width: extent,
          height: extent,
        })
        .unwrap();

      let bg0: BindingSetId = 0 as BindingSetId;
      let bg1: BindingSetId = 0 as BindingSetId;
      let bg2: BindingSetId = 0 as BindingSetId;

      const [mrt0, mrt1, mrt2, mrt3] = colorHandles;
      if (mrt0 === undefined || mrt1 === undefined || mrt2 === undefined || mrt3 === undefined) {
        throw new Error('missing MRT color target handles');
      }

      builder
        .addRasterPass('material-mrt', {
          colorAttachments: [
            {
              target: mrt0,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0.125, 0.125, 0.125, 0],
            },
            {
              target: mrt1,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
            {
              target: mrt2,
              loadOp: 'clear',
              storeOp: 'store',
              // Preserve byte 128 through the masked attachment without placing
              // its clear value halfway between UNORM8 bytes 127 and 128.
              clearColor: [0, 0.25, 128 / 255, 1],
            },
            {
              target: mrt3,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          depthAttachment: {
            target: depthHandle,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 1.0,
          },
          prepare(_frame, res) {
            const viewSlice = res.writeUniform(viewUboBytes);
            bg0 = res
              .beginBindingSet()
              .bindUniformSlice(0, viewSlice.offset, viewSlice.length)
              .finish();
            const matSlice = res.writeUniform(matUboBytes);
            bg1 = res
              .beginBindingSet()
              .bindUniformSlice(0, matSlice.offset, matSlice.length)
              .finish();
            bg2 = res
              .beginBindingSet()
              .bindBuffer(0, meshesBufId, 0, meshDataF32.byteLength)
              .finish();
          },
          encode(pass) {
            pass.setShaderPipeline(shaderId);
            pass.setBindGroup(0, bg0);
            pass.setBindGroup(1, bg1);
            pass.setBindGroup(2, bg2);
            pass.setVertexBuffer(0, meshId);
            pass.setIndexBuffer(meshId, indices instanceof Uint32Array);
            pass.drawIndexed(indices.length, 1, 0, 0, 0);
          },
        })
        .unwrap();

      for (const [i, handle] of colorHandles.entries()) {
        builder
          .addReadbackPass(`mrt-readback-${i}`, {
            source: handle,
            ticketId: (frame) => frame.ticketBase + i,
          })
          .unwrap();
      }

      const compiled = builder.compile({ surfaceSize: { width: extent, height: extent } }).unwrap();
      const readback = kernel.readbackTicket?.bind(kernel);
      if (readback === undefined) throw new Error('RenderKernel readbackTicket unavailable');

      // Warm up one frame, then capture the next frame with RHI Debug.
      const warmBase = nextTicket;
      nextTicket += 4;
      compiled.execute(kernel, { ticketBase: warmBase }).unwrap();
      for (let i = 0; i < 4; i++) {
        (await readback(warmBase + i)).unwrap();
      }

      const ticketBase = nextTicket;
      nextTicket += 4;
      const capture = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      compiled.execute(kernel, { ticketBase }).unwrap();
      const live: Uint8Array[] = [];
      for (let i = 0; i < 4; i++) {
        const rb = (await readback(ticketBase + i)).unwrap();
        live.push(rb.pixels);
      }
      (await recorder.frameBoundary()).unwrap();
      const encoded = (await capture).unwrap();

      await options.save(`${extent}.rhitape`, compactTape(encoded).bytes);
      const tape = decodeTape(encoded.bytes).unwrap();
      const model = buildFrameModel(tape);
      const work = model.works.find(
        (item) =>
          item.attachments?.colorViewHandleIds.length === 4 &&
          (item.kind === 'draw' || item.kind === 'drawIndexed'),
      );
      if (work?.attachments === null || work === undefined) {
        throw new Error('MRT draw absent from real frame');
      }

      expect(errors).toEqual([]);
      expect(live).toHaveLength(4);
      const [colorPixels, idPixels, maskPixels, dataPixels] = live;
      if (!colorPixels || !idPixels || !maskPixels || !dataPixels) {
        throw new Error('missing live MRT attachment');
      }
      const center = (extent / 2) * extent + extent / 2;
      expect(
        [
          ...new Uint16Array(
            colorPixels.buffer,
            colorPixels.byteOffset,
            colorPixels.byteLength / 2,
          ).slice(center * 4, center * 4 + 4),
        ].map(halfFloat.f16ToF32),
      ).toEqual([0.375, 0.625, 0.875, 1]);
      expect(
        new Uint32Array(idPixels.buffer, idPixels.byteOffset, idPixels.byteLength / 4)[center],
      ).toBe(123456789);
      expect([...maskPixels.slice(center * 4, center * 4 + 4)]).toEqual([191, 64, 128, 255]);
      expect(
        [
          ...new Uint16Array(
            dataPixels.buffer,
            dataPixels.byteOffset,
            dataPixels.byteLength / 2,
          ).slice(center * 4, center * 4 + 4),
        ].map(halfFloat.f16ToF32),
      ).toEqual([-2, 0.125, 4, 1]);
      expect(
        new Uint32Array(idPixels.buffer, idPixels.byteOffset, idPixels.byteLength / 4)[0],
      ).toBe(0);

      for (const falsify of [false, true]) {
        const replayTape = falsify
          ? decodeTape(
              encodeTape(
                {
                  ...tape,
                  events: tape.events.map((event, index) =>
                    index === work.eventIndex
                      ? event.kind === 'drawIndexed'
                        ? { ...event, indexCount: 0 }
                        : event.kind === 'draw'
                          ? { ...event, vertexCount: 0 }
                          : event
                      : event,
                  ),
                },
                { compression: 'gzip' },
              ).unwrap(),
            ).unwrap()
          : tape;
        if (falsify) {
          await options.save(
            `${extent}-missing-draw.rhitape`,
            encodeTape(replayTape, { compression: 'gzip' }).unwrap(),
          );
        }
        const replayAdapter = (await webgpu.rhi.requestAdapter()).unwrap();
        const replayDevice = (
          await replayAdapter.requestDevice(
            replayDeviceRequest(replayTape, replayAdapter.features, replayAdapter.limits),
          )
        ).unwrap();
        const raw = webgpu._internal_getRawDevice(replayDevice);
        if (raw === undefined) throw new Error('missing replay device');
        replayDevices.push(raw);
        raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
        const replay = (
          await openReplay(replayTape, {
            device: replayDevice,
            createShaderModule: webgpu.createShaderModule,
          })
        ).unwrap();
        try {
          const inspection = describeReplayWork(work);
          if (!falsify) {
            await options.save(
              `${extent}-inspection.json`,
              new TextEncoder().encode(JSON.stringify(inspection, null, 2)),
            );
          }
          const reads = (
            await replay.readAtWorks(
              work.attachments.colorViewHandleIds.map((resourceId) => ({
                resourceId,
                workIndex: work.workIndex,
              })),
            )
          ).unwrap();
          for (const [index, result] of reads.entries()) {
            const pixels = result.unwrap();
            const expected = live[index];
            if (expected === undefined) throw new Error('missing reference pixels');
            if (falsify) expect([...pixels.bytes]).not.toEqual([...expected]);
            else expect([...pixels.bytes]).toEqual([...expected]);
          }
        } finally {
          (await replay.dispose()).unwrap();
        }
      }
      await options.save(
        `${extent}.json`,
        new TextEncoder().encode(
          JSON.stringify(
            {
              digest: tapeDigest(encoded.bytes),
              workIndex: work.workIndex,
              eventIndex: work.eventIndex,
              attachments: work.attachments,
              unseededResources: model.unseededResources,
              extent,
              colorBlend: [0.375, 0.625, 0.875, 1],
              objectId: 123456789,
              maskBytes: [191, 64, 128, 255],
              screenData: [-2, 0.125, 4, 1],
              liveReplayEqual: true,
              missingDrawFalsifier: true,
            },
            null,
            2,
          ),
        ),
      );
    }
    expect(errors).toEqual([]);
  } finally {
    kernel.dispose();
    assets.dispose();
    (await recorder.dispose()).unwrap();
    for (const dev of replayDevices) dev.destroy();
  }
}
