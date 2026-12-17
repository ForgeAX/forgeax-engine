import {
  KernelRenderGraphBuilder,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureOrTempId,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

export const FORWARD_RESOLVE_CASES = [
  {
    reader: false,
    empty: true,
    conditional: false,
    imported: false,
    resolves: 1,
    automatic: false,
  },
  {
    reader: true,
    empty: false,
    conditional: false,
    imported: false,
    resolves: 2,
    automatic: false,
  },
  {
    reader: false,
    empty: false,
    conditional: true,
    imported: false,
    resolves: 1,
    automatic: false,
  },
  {
    reader: false,
    empty: false,
    conditional: false,
    imported: true,
    resolves: 3,
    automatic: false,
  },
  { reader: false, empty: true, conditional: false, imported: false, resolves: 1, automatic: true },
  { reader: true, empty: false, conditional: false, imported: false, resolves: 2, automatic: true },
  { reader: false, empty: false, conditional: true, imported: false, resolves: 1, automatic: true },
  { reader: false, empty: false, conditional: false, imported: true, resolves: 3, automatic: true },
] as const;

interface CapturedBeginRenderPass {
  readonly kind: 'beginRenderPass';
  readonly desc: {
    readonly label?: string;
    readonly colorAttachments?: readonly ({ readonly storeOp?: string } | null)[];
  };
  readonly colorAttachmentResolveTargetHandleIds?: readonly (string | null | undefined)[];
}

function expectResolvedPixels(pixels: Uint8Array, expected: readonly number[]): void {
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const offset = (y * 8 + x) * 4;
      expect(Array.from(pixels.subarray(offset, offset + 4))).toEqual(expected);
    }
  }
}

function assertRecordedResolveTape(
  bytes: Uint8Array,
  options: (typeof FORWARD_RESOLVE_CASES)[number],
): void {
  const tape = decodeTape(bytes).unwrap();
  const renderPasses = tape.events.filter(
    (event): event is CapturedBeginRenderPass & typeof event => event.kind === 'beginRenderPass',
  );
  const resolveCount = renderPasses.reduce(
    (count, pass) =>
      count +
      (pass.colorAttachmentResolveTargetHandleIds ?? []).filter(
        (id): id is string => typeof id === 'string',
      ).length,
    0,
  );
  expect(resolveCount).toBe(options.resolves);

  const stores = renderPasses.map((pass) => pass.desc.colorAttachments?.[0]?.storeOp);
  expect(stores).not.toContain('auto');
  expect(stores.at(-1)).toBe(options.automatic && !options.conditional ? 'discard' : 'store');
  expect(stores.slice(0, -1).every((store) => store === 'store')).toBe(true);
}

export async function verifyForwardResolvePlacement(
  options: (typeof FORWARD_RESOLVE_CASES)[number],
): Promise<void> {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const recording = kernelDeviceRecorder();
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: recording.observer,
  });
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  const deviceErrors: string[] = [];
  const offError = kernel.onDeviceError((message) => deviceErrors.push(message));
  const external = options.imported
    ? assets
        .createTexture({
          width: 8,
          height: 8,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: 0x11,
          label: 'test.forward-resolve-placement.external',
        })
        .unwrap()
    : undefined;
  try {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const color = graph
      .createTexture('scene-msaa', {
        width: 8,
        height: 8,
        format: 'rgba8unorm',
        sampleCount: 4,
      })
      .unwrap();
    const resolved =
      external === undefined
        ? graph
            .createTexture('scene-resolved', {
              width: 8,
              height: 8,
              format: 'rgba8unorm',
            })
            .unwrap()
        : graph
            .importTexture(
              'scene-resolved',
              { width: 8, height: 8, format: 'rgba8unorm' },
              () => external as TextureOrTempId,
            )
            .unwrap();

    const readbacks: { readonly ticketId: number; readonly expected: readonly number[] }[] = [];
    let nextTicket = 920;
    const copy = (name: string, expected: readonly number[]) => {
      const ticketId = nextTicket++;
      readbacks.push({ ticketId, expected });
      graph.addReadbackPass(name, { source: resolved, ticketId }).unwrap();
    };

    for (const [index, name] of (['sky', 'opaque', 'transparent'] as const).entries()) {
      graph
        .addRasterPass(name, {
          colorAttachments: [
            {
              target: color,
              resolveTarget: resolved,
              loadOp: index === 2 && options.empty ? 'load' : 'clear',
              storeOp: options.automatic ? 'auto' : 'store',
              clearColor:
                index === 0 ? [1, 0, 0, 1] : index === 1 ? [0.125, 0.25, 0.75, 1] : [0, 1, 0, 1],
            },
          ],
          ...(index === 2 && options.conditional ? { when: () => false } : {}),
          encode() {},
        })
        .unwrap();
      if (index === 1 && options.reader) copy('opaque-read', [32, 64, 191, 255]);
    }
    copy(
      'final-read',
      options.empty || options.conditional ? [32, 64, 191, 255] : [0, 255, 0, 255],
    );

    const compiled = graph.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
    kernel.setPassLabels(['', ...compiled.inspect().passes.map((p) => p.name)]);

    const capture = recording.recorder.captureFrame();
    (await recording.recorder.frameBoundary()).unwrap();
    compiled.execute(kernel, undefined).unwrap();
    const observed: { readonly pixels: Uint8Array; readonly expected: readonly number[] }[] = [];
    for (const { ticketId, expected } of readbacks) {
      const result = (await kernel.readbackTicket(ticketId)).unwrap();
      observed.push({ pixels: result.pixels.slice(), expected });
    }
    (await recording.recorder.frameBoundary()).unwrap();

    const captured = (await capture).unwrap();
    assertRecordedResolveTape(captured.bytes, options);

    for (const { pixels, expected } of observed) expectResolvedPixels(pixels, expected);
    expect(deviceErrors).toEqual([]);
  } finally {
    offError();
    if (external !== undefined) assets.destroyTexture(external);
    kernel.dispose();
    await recording.dispose();
  }
}
