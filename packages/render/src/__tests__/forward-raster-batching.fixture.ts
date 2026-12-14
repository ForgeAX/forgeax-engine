import {
  KernelRenderGraphBuilder,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const BATCH_TEST_WGSL = /* wgsl */ `
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
  return vec4f(p[i], 0.75, 1);
}
@vertex fn translucent(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
  return vec4f(p[i], 0.5, 1);
}
struct OpaqueOut {
  @location(0) color: vec4f,
  @builtin(sample_mask) mask: u32,
};
@fragment fn sky() -> @location(0) vec4f { return vec4f(0,0,1,1); }
@fragment fn opaque() -> OpaqueOut { return OpaqueOut(vec4f(1,0,0,1), 3u); }
@fragment fn transparent() -> @location(0) vec4f { return vec4f(0,1,0,0.5); }
`;

interface CapturedBeginRenderPass {
  readonly kind: 'beginRenderPass';
  readonly desc: {
    readonly label?: string;
    readonly colorAttachments?: readonly ({ readonly storeOp?: string } | null)[];
  };
  readonly colorAttachmentResolveTargetHandleIds?: readonly (string | null | undefined)[];
}

export async function verifyRasterBatchPixels(sampleCount: 1 | 4): Promise<void> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const recording = kernelDeviceRecorder();
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: recording.observer,
  });
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  const deviceErrors: string[] = [];
  const offError = kernel.onDeviceError((message) => deviceErrors.push(message));
  try {
    const shaders = (['sky', 'opaque', 'transparent'] as const).map((entryPoint, i) =>
      assets
        .registerShaderProgram({
          code: BATCH_TEST_WGSL,
          vertexEntryPoint: i === 2 ? 'translucent' : 'vertex',
          fragmentEntryPoint: entryPoint,
          layoutFamilyId: 0,
          colorTargets: [
            {
              format: 'rgba8unorm',
              ...(i === 2
                ? {
                    blendState: {
                      color: {
                        operation: 'add',
                        srcFactor: 'src-alpha',
                        dstFactor: 'one-minus-src-alpha',
                      },
                      alpha: {
                        operation: 'add',
                        srcFactor: 'one',
                        dstFactor: 'one-minus-src-alpha',
                      },
                    },
                  }
                : {}),
            },
          ],
          sampleCount,
          depthStencil: {
            format: 'depth32float',
            depthCompare: i === 0 ? 'always' : 'greater',
            depthWriteEnabled: i === 1,
          },
          label: `test.forward-raster-batching.${entryPoint}.s${sampleCount}`,
        })
        .unwrap(),
    );

    const results: Uint8Array[] = [];
    for (const separated of [true, false]) {
      const graph = new KernelRenderGraphBuilder<undefined>();
      const color = graph
        .createTexture('scene', {
          width: 8,
          height: 8,
          format: 'rgba8unorm',
          sampleCount,
        })
        .unwrap();
      const resolved = graph
        .createTexture('resolved', {
          width: 8,
          height: 8,
          format: 'rgba8unorm',
        })
        .unwrap();
      const depth = graph
        .createTexture('depth', {
          width: 8,
          height: 8,
          format: 'depth32float',
          sampleCount,
        })
        .unwrap();

      for (const [i, name] of (['sky', 'opaque', 'transparent'] as const).entries()) {
        const shader = shaders[i];
        if (shader === undefined) throw new Error('every scene stage requires its shader');
        const attachResolve = sampleCount === 4 && (!separated || i === 2);
        graph
          .addRasterPass(name, {
            colorAttachments: [
              {
                target: color,
                ...(attachResolve ? { resolveTarget: resolved } : {}),
                loadOp: i === 0 ? 'clear' : 'load',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
            ],
            depthAttachment: {
              target: depth,
              clearDepth: 0,
              loadOp: i === 0 ? 'clear' : 'load',
              storeOp: 'store',
            },
            encode(pass) {
              pass.drawFullscreen(shader, 0);
              // The following logical writer must start with a full viewport/scissor.
              pass.setViewport(0, 0, 1, 1, 0, 1);
              pass.setScissor(0, 0, 1, 1);
            },
          })
          .unwrap();
        if (separated && i < 2) {
          // Materialize native pass boundaries without changing resolve placement,
          // shaders, attachments or the logical workload.
          graph.addComputePass(`separate-boundary-${i}`, { encode() {} }).unwrap();
        }
      }

      const ticketId = separated ? 901 : 902;
      graph
        .addReadbackPass('read', {
          source: sampleCount === 4 ? resolved : color,
          ticketId,
        })
        .unwrap();

      const compiled = graph.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
      const info = compiled.inspect();
      expect(info.rasterBatches.map((batch) => batch.name)).toEqual(
        separated ? ['sky', 'opaque', 'transparent'] : ['sky + opaque + transparent'],
      );
      kernel.setPassLabels(['', ...info.passes.map((p) => p.name)]);

      const capture = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      compiled.execute(kernel, undefined).unwrap();
      const pixels = (await kernel.readbackTicket(ticketId)).unwrap().pixels.slice();
      (await recording.recorder.frameBoundary()).unwrap();

      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const renderPasses = tape.events.filter(
        (event): event is CapturedBeginRenderPass & typeof event =>
          event.kind === 'beginRenderPass',
      );
      expect(renderPasses).toHaveLength(separated ? 3 : 1);
      const resolveCount = renderPasses.reduce(
        (count, pass) =>
          count +
          (pass.colorAttachmentResolveTargetHandleIds ?? []).filter(
            (id): id is string => typeof id === 'string',
          ).length,
        0,
      );
      expect(resolveCount).toBe(sampleCount === 4 ? 1 : 0);

      results.push(pixels);
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const offset = (y * 8 + x) * 4;
          expect(Array.from(pixels.subarray(offset, offset + 4))).toEqual(
            sampleCount === 4 ? [128, 64, 64, 255] : [255, 0, 0, 255],
          );
        }
      }
    }

    expect(results[1]).toEqual(results[0]);
    expect(deviceErrors).toEqual([]);
  } finally {
    offError();
    kernel.dispose();
    await recording.dispose();
  }
}
