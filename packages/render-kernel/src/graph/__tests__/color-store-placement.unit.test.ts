import { describe, expect, it, vi } from 'vitest';
import {
  CMD_BEGIN_RENDER_PASS,
  FrameRecorder,
  LOAD_OP_CLEAR,
  STORE_OP_DISCARD,
  STORE_OP_STORE,
} from '../../command-stream.js';
import type { TextureOrTempId } from '../../handles.js';
import { KernelRenderGraphBuilder } from '../builder.js';

interface DecodedRenderPass {
  readonly labelId: number;
  readonly colors: readonly {
    readonly texture: number;
    readonly resolveTarget: number;
    readonly loadOp: number;
    readonly storeOp: number;
  }[];
  readonly depth?: {
    readonly texture: number;
    readonly loadOp: number;
    readonly storeOp: number;
    readonly stencilLoadOp: number;
    readonly stencilStoreOp: number;
  };
}

function decodeRenderPasses(words: Uint32Array): DecodedRenderPass[] {
  const passes: DecodedRenderPass[] = [];
  for (let cursor = 0; cursor < words.length; ) {
    const hdr = words[cursor] as number;
    const op = hdr & 0xffff;
    const len = hdr >>> 16;
    if (op === CMD_BEGIN_RENDER_PASS) {
      const labelId = words[cursor + 1] as number;
      const meta = words[cursor + 2] as number;
      const colorCount = meta & 0xff;
      const hasDepth = ((meta >>> 8) & 1) !== 0;
      const colors: {
        texture: number;
        resolveTarget: number;
        loadOp: number;
        storeOp: number;
      }[] = [];
      for (let c = 0; c < colorCount; c++) {
        const base = cursor + 3 + c * 8;
        const ls = words[base + 3] as number;
        colors.push({
          texture: words[base] as number,
          resolveTarget: words[base + 1] as number,
          loadOp: ls & 0xff,
          storeOp: (ls >>> 8) & 0xff,
        });
      }
      let depth: DecodedRenderPass['depth'];
      if (hasDepth) {
        const base = cursor + 3 + colorCount * 8;
        const lsr = words[base + 2] as number;
        depth = {
          texture: words[base] as number,
          loadOp: lsr & 0xff,
          storeOp: (lsr >>> 8) & 0xff,
          stencilLoadOp: (lsr >>> 18) & 1,
          stencilStoreOp: (lsr >>> 19) & 1,
        };
      }
      passes.push({ labelId, colors, ...(depth === undefined ? {} : { depth }) });
    }
    cursor += len;
  }
  return passes;
}

function fixture(
  options: {
    store?: 'auto' | 'store' | 'discard';
    imported?: boolean;
    diagnostic?: boolean;
    consumer?: boolean;
    alias?: boolean;
    sampledConsumer?: boolean;
    readbackConsumer?: boolean;
    intermediateSampledRead?: boolean;
    conditional?: boolean;
    conditionalFirstPass?: boolean;
    resolve?: boolean;
    chain?: boolean;
    singleSample?: boolean;
  } = {},
) {
  const graph = new KernelRenderGraphBuilder<undefined>();
  const sampleCount = options.singleSample ? (1 as const) : (4 as const);
  const source = options.imported
    ? graph
        .importTexture(
          'source',
          { format: 'rgba8unorm', width: 4, height: 4, sampleCount },
          () => 101 as TextureOrTempId,
        )
        .unwrap()
    : graph
        .createTexture('source', {
          format: 'rgba8unorm',
          width: 4,
          height: 4,
          sampleCount,
          ...(options.diagnostic ? { usage: 0x01 } : {}),
        })
        .unwrap();
  const resolved = graph
    .createTexture('resolved', { format: 'rgba8unorm', width: 4, height: 4 })
    .unwrap();
  const scratch = graph
    .createTexture('scratch', { format: 'rgba8unorm', width: 4, height: 4 })
    .unwrap();
  const sourceView = graph.view(source, { baseMipLevel: 0, baseArrayLayer: 0 });
  const resolvedView = graph.view(resolved, { baseMipLevel: 0, baseArrayLayer: 0 });
  const count = options.chain || options.conditionalFirstPass ? 3 : 1;

  for (let index = 0; index < count; index++) {
    graph
      .addRasterPass(`scene-${index}`, {
        colorAttachments: [
          {
            target: sourceView,
            ...(options.resolve === false ? {} : { resolveTarget: resolvedView }),
            loadOp: index === 0 ? 'clear' : 'load',
            storeOp: options.store ?? 'auto',
          },
        ],
        ...(options.conditional || (options.conditionalFirstPass && index === 0)
          ? { when: () => true }
          : {}),
        encode() {},
      })
      .unwrap();
    if (options.intermediateSampledRead && index === 0 && count > 1) {
      graph
        .addRasterPass('mid-sample-msaa', {
          reads: [sourceView],
          colorAttachments: [{ target: scratch, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        })
        .unwrap();
    }
  }

  if (options.consumer) {
    const view = options.alias ? graph.view(source, { baseMipLevel: 0 }) : sourceView;
    const copyDst = graph
      .createTexture('copy-dst', { format: 'rgba8unorm', width: 4, height: 4, sampleCount })
      .unwrap();
    graph
      .addCopyTexturePass('observe-samples', {
        source: view,
        destination: copyDst,
      })
      .unwrap();
  }
  if (options.sampledConsumer) {
    graph
      .addRasterPass('sample-msaa', {
        reads: [sourceView],
        colorAttachments: [{ target: scratch, loadOp: 'clear', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();
  }
  if (options.readbackConsumer) {
    graph
      .addReadbackPass('readback-samples', {
        source: sourceView,
        ticketId: 1,
      })
      .unwrap();
  }

  const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
  const recorder = new FrameRecorder();
  const begin = vi.spyOn(recorder, 'beginRenderPass');
  compiled.record(recorder, undefined);
  const stores = begin.mock.calls
    .filter(([descriptor]) => descriptor.colorAttachments[0] !== undefined)
    .map(([descriptor]) => descriptor.colorAttachments[0]?.storeOp);
  const decoded = decodeRenderPasses(recorder.commandSlice);
  return { compiled, stores, decoded };
}

describe('resolved color attachment store placement', () => {
  it.each([false, true])('discards automatic dead MSAA samples (chain=%s)', (chain) => {
    const f = fixture({ chain });
    expect(f.stores).toEqual(['discard']);
    expect(f.decoded).toHaveLength(1);
    expect(f.decoded[0]?.colors[0]?.loadOp).toBe(LOAD_OP_CLEAR);
    expect(f.decoded[0]?.colors[0]?.storeOp).toBe(STORE_OP_DISCARD);
    expect(f.decoded[0]?.colors[0]?.resolveTarget).not.toBe(0);

    const info = f.compiled.inspect();
    expect(info.rasterBatches).toHaveLength(1);
    expect(info.rasterBatches[0]?.colorAttachments[0]?.storeOp).toBe('discard');
    const lastPass = info.passes[info.passes.length - 1];
    expect(lastPass?.autoDiscardedAttachments).toEqual(['source']);
  });

  it('auto-discards multi-pass MSAA chain when only the final pass declares resolve + storeOp auto', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const msaa = graph
      .createTexture('msaa-color', { format: 'rgba16float', width: 8, height: 8, sampleCount: 4 })
      .unwrap();
    const resolved = graph
      .createTexture('hdr-color', { format: 'rgba16float', width: 8, height: 8 })
      .unwrap();
    graph
      .addRasterPass('sky', {
        colorAttachments: [{ target: msaa, loadOp: 'clear', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('opaque', {
        colorAttachments: [{ target: msaa, loadOp: 'load', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('transparent', {
        colorAttachments: [
          { target: msaa, resolveTarget: resolved, loadOp: 'load', storeOp: 'auto' },
        ],
        encode() {},
      })
      .unwrap();

    const compiled = graph.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);

    expect(begin).toHaveBeenCalledTimes(1);
    const color = begin.mock.calls[0]?.[0]?.colorAttachments[0];
    expect(color?.loadOp).toBe('clear');
    expect(color?.storeOp).toBe('discard');
    expect(color?.resolveTarget).toBeDefined();

    const info = compiled.inspect();
    expect(info.rasterBatches).toHaveLength(1);
    expect(info.rasterBatches[0]?.name).toBe('sky + opaque + transparent');
    expect(info.passes[2]?.autoDiscardedAttachments).toEqual(['msaa-color']);
  });

  it.each([
    { imported: true },
    { diagnostic: true },
    { consumer: true },
    { consumer: true, alias: true },
    { readbackConsumer: true },
    { conditional: true },
    { resolve: false },
    { store: 'store' as const },
    { singleSample: true },
  ])('preserves samples for an ownership or consumer boundary: %j', (options) => {
    const f = fixture(options);
    expect(f.stores).toEqual(['store']);
    expect(f.decoded[0]?.colors[0]?.storeOp).toBe(STORE_OP_STORE);
  });

  it('preserves samples when the first clear pass is conditional', () => {
    const f = fixture({ conditionalFirstPass: true });
    // scene-0 is conditional so firstClear is never recorded; scene-1 + scene-2 merge,
    // and scene-2 keeps storeOp: 'store' because firstClear is unset.
    expect(f.stores).toEqual(['store', 'store']);
    expect(f.compiled.inspect().passes[2]?.autoDiscardedAttachments).toEqual([]);
  });

  it('preserves MSAA samples when sampled later or between passes', () => {
    const after = fixture({ sampledConsumer: true });
    expect(after.decoded[0]?.colors[0]?.storeOp).toBe(STORE_OP_STORE);
    expect(after.compiled.inspect().passes[0]?.autoDiscardedAttachments).toEqual([]);

    const mid = fixture({ chain: true, intermediateSampledRead: true });
    const msaaPasses = mid.compiled.inspect().passes.filter((p) => p.name.startsWith('scene-'));
    expect(msaaPasses.every((p) => p.autoDiscardedAttachments.length === 0)).toBe(true);
    expect(msaaPasses.every((p) => p.colorAttachments?.[0]?.storeOp === 'store')).toBe(true);
  });

  it('does not auto-discard when the resolved layer differs from the firstClear layer', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const msaa = graph
      .createTexture('msaa-array', {
        format: 'rgba8unorm',
        width: 4,
        height: 4,
        sampleCount: 4,
        arrayLayerCount: 2,
      })
      .unwrap();
    const resolved = graph
      .createTexture('resolved-array', {
        format: 'rgba8unorm',
        width: 4,
        height: 4,
        arrayLayerCount: 2,
      })
      .unwrap();
    graph
      .addRasterPass('clear-layer-0', {
        colorAttachments: [
          {
            target: graph.view(msaa, { baseArrayLayer: 0 }),
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('resolve-layer-1', {
        colorAttachments: [
          {
            target: graph.view(msaa, { baseArrayLayer: 1 }),
            resolveTarget: graph.view(resolved, { baseArrayLayer: 1 }),
            loadOp: 'clear',
            storeOp: 'auto',
          },
        ],
        encode() {},
      })
      .unwrap();
    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
    const info = compiled.inspect();
    expect(info.passes[1]?.colorAttachments?.[0]?.storeOp).toBe('store');
    expect(info.passes[1]?.autoDiscardedAttachments).toEqual([]);
  });

  it('preserves an explicit discard without marking it auto-discarded', () => {
    const f = fixture({ store: 'discard' });
    expect(f.stores).toEqual(['discard']);
    expect(f.decoded[0]?.colors[0]?.storeOp).toBe(STORE_OP_DISCARD);
    expect(f.compiled.inspect().passes[0]?.autoDiscardedAttachments).toEqual([]);
  });

  it('preserves explicit depthAttachment storeOp and stencilStoreOp through merged batches', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const color = graph
      .createTexture('color', { format: 'rgba8unorm', width: 4, height: 4 })
      .unwrap();
    const depth = graph
      .createTexture('depth', { format: 'depth24plus-stencil8', width: 4, height: 4 })
      .unwrap();
    graph
      .addRasterPass('opaque', {
        colorAttachments: [{ target: color, loadOp: 'clear', storeOp: 'store' }],
        depthAttachment: {
          target: depth,
          loadOp: 'clear',
          storeOp: 'store',
          clearDepth: 0,
          stencilLoadOp: 'clear',
          stencilStoreOp: 'store',
          clearStencil: 0,
        },
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('transparent', {
        colorAttachments: [{ target: color, loadOp: 'load', storeOp: 'store' }],
        depthAttachment: {
          target: depth,
          loadOp: 'load',
          storeOp: 'discard',
          stencilLoadOp: 'load',
          stencilStoreOp: 'discard',
        },
        encode() {},
      })
      .unwrap();

    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);

    expect(begin).toHaveBeenCalledTimes(1);
    const desc = begin.mock.calls[0]?.[0];
    expect(desc?.depthAttachment?.loadOp).toBe('clear');
    expect(desc?.depthAttachment?.storeOp).toBe('discard');
    expect(desc?.depthAttachment?.stencilLoadOp).toBe('clear');
    expect(desc?.depthAttachment?.stencilStoreOp).toBe('discard');

    const decoded = decodeRenderPasses(recorder.commandSlice);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.depth?.loadOp).toBe(LOAD_OP_CLEAR);
    expect(decoded[0]?.depth?.storeOp).toBe(STORE_OP_DISCARD);
    expect(decoded[0]?.depth?.stencilStoreOp).toBe(1);

    const info = compiled.inspect();
    expect(info.rasterBatches).toHaveLength(1);
    expect(info.rasterBatches[0]?.depthAttachment?.storeOp).toBe('discard');
    expect(info.rasterBatches[0]?.depthAttachment?.stencilStoreOp).toBe('discard');
  });
});
