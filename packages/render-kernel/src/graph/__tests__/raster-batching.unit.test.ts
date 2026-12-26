import { describe, expect, it, vi } from 'vitest';
import {
  bitsToF32,
  CMD_BEGIN_RENDER_PASS,
  CMD_DEF_BINDING_SET,
  CMD_END_RENDER_PASS,
  CMD_RHI_DRAW,
  CMD_SET_SCISSOR,
  CMD_SET_STENCIL_REF,
  CMD_SET_VIEWPORT,
  FrameRecorder,
} from '../../command-stream.js';
import type { BufferId, TextureOrTempId } from '../../handles.js';
import { KernelRenderGraphBuilder } from '../builder.js';
import * as rasterBatching from '../raster-batching.js';
import type { KernelGraphDepthAttachment, KernelGraphTextureViewHandle } from '../types.js';

interface TestFrame {
  readonly throwInPass?: string;
}

type BoundaryKind =
  | 'copy'
  | 'compute'
  | 'conditional'
  | 'clear'
  | 'dynamic-color-load'
  | 'depth-clear'
  | 'depth-omitted-load'
  | 'depth-read-only'
  | 'depth-discard-prev'
  | 'color-discard-prev'
  | 'auto-store'
  | 'stencil-omitted-load'
  | 'stencil-load';

function fixtureDepthAttachment(
  depth: KernelGraphTextureViewHandle,
  i: number,
  boundary: BoundaryKind | undefined,
): KernelGraphDepthAttachment<TestFrame> {
  if (i === 1 && boundary === 'depth-read-only') {
    return { target: depth, readOnly: true };
  }
  if (i === 1 && boundary === 'depth-omitted-load') {
    return { target: depth, storeOp: 'store', clearDepth: 0 };
  }
  const hasStencil = boundary === 'stencil-omitted-load' || boundary === 'stencil-load';
  const loadOp = i === 0 || (i === 1 && boundary === 'depth-clear') ? 'clear' : 'load';
  const storeOp =
    i === 0 && boundary === 'depth-discard-prev'
      ? 'discard'
      : i === 2 && boundary === 'auto-store'
        ? 'discard'
        : 'store';
  if (hasStencil) {
    return {
      target: depth,
      loadOp,
      storeOp,
      clearDepth: 0,
      ...(i === 0
        ? { stencilLoadOp: 'clear' as const, stencilStoreOp: 'store' as const, clearStencil: 0 }
        : i === 1 && boundary === 'stencil-omitted-load'
          ? { stencilStoreOp: 'store' as const }
          : { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }),
    };
  }
  return {
    target: depth,
    loadOp,
    storeOp,
    clearDepth: 0,
  };
}

function fixture(boundary?: BoundaryKind) {
  const graph = new KernelRenderGraphBuilder<TestFrame>();
  const color = graph
    .createTexture('color', { format: 'rgba8unorm', width: 32, height: 16, sampleCount: 4 })
    .unwrap();
  const resolved = graph
    .createTexture('resolved', { format: 'rgba8unorm', width: 32, height: 16 })
    .unwrap();
  const copyDst = graph
    .createTexture('copy-dst', { format: 'rgba8unorm', width: 32, height: 16 })
    .unwrap();
  const view = graph.view(color, { baseMipLevel: 0, baseArrayLayer: 0 });
  const resolve = graph.view(resolved, { baseMipLevel: 0, baseArrayLayer: 0 });
  const depthFormat: GPUTextureFormat =
    boundary === 'stencil-omitted-load' || boundary === 'stencil-load'
      ? 'depth24plus-stencil8'
      : 'depth32float';
  const depth = graph.view(
    graph
      .createTexture('depth', { format: depthFormat, width: 32, height: 16, sampleCount: 4 })
      .unwrap(),
    { baseMipLevel: 0, baseArrayLayer: 0 },
  );
  const srcBuf = graph.importBuffer('src-buf', () => 1 as BufferId).unwrap();
  const dstBuf = graph.importBuffer('dst-buf', () => 2 as BufferId).unwrap();
  graph
    .addCopyBufferPass('initialize', {
      source: srcBuf,
      destination: dstBuf,
      byteLength: 16,
    })
    .unwrap();

  const events: string[] = [];
  const encoded: string[] = [];

  for (const [i, name] of ['sky', 'opaque', 'transparent'].entries()) {
    const middle = i === 1 ? boundary : undefined;
    const colorLoadOp =
      i === 0 || middle === 'clear'
        ? ('clear' as const)
        : middle === 'dynamic-color-load'
          ? () => 'load' as const
          : ('load' as const);
    const colorStoreOp =
      i === 0 && boundary === 'color-discard-prev'
        ? ('discard' as const)
        : boundary === 'auto-store'
          ? ('auto' as const)
          : ('store' as const);

    graph
      .addRasterPass(name, {
        ...(i === 0 ? { bufferReads: [dstBuf] } : {}),
        colorAttachments: [
          {
            target: view,
            resolveTarget: resolve,
            loadOp: colorLoadOp,
            storeOp: colorStoreOp,
            clearColor: [0.1, 0.2, 0.3, 1],
          },
        ],
        depthAttachment: fixtureDepthAttachment(depth, i, boundary),
        ...(middle === 'conditional' ? { when: () => true } : {}),
        prepare(_frame, resources) {
          events.push(`prepare:${name}`);
          const u = resources.writeUniform(new Float32Array([i, 0, 0, 1]));
          resources.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
        },
        encode(pass, frame) {
          events.push(`encode:${name}`);
          if (frame.throwInPass === name) {
            throw new Error(`batch recovery witness: ${name}`);
          }
          encoded.push(name);
          if (i === 0) {
            pass.setViewport(1, 2, 8, 4, 0.25, 0.75);
            pass.setScissor(1, 2, 8, 4);
            pass.setStencilReference(5);
          }
          pass.draw(3, 1, 0, 0);
        },
      })
      .unwrap();

    if (i === 1 && boundary === 'copy') {
      graph
        .addCopyTexturePass('observe', {
          source: resolve,
          destination: copyDst,
        })
        .unwrap();
    }
    if (i === 1 && boundary === 'compute') {
      graph
        .addComputePass('compute-barrier', {
          textureReads: [resolve],
          encode() {},
        })
        .unwrap();
    }
  }

  const compiled = graph.compile({ surfaceSize: { width: 32, height: 16 } }).unwrap();
  return { compiled, events, encoded };
}

interface DecodedCommand {
  readonly op: number;
  readonly words: number[];
}

function decodeCommands(stream: Uint32Array): DecodedCommand[] {
  const out: DecodedCommand[] = [];
  for (let cursor = 0; cursor < stream.length; ) {
    const hdr = stream[cursor] as number;
    const op = hdr & 0xffff;
    const len = hdr >>> 16;
    const words: number[] = [];
    for (let j = 1; j < len; j++) words.push(stream[cursor + j] as number);
    out.push({ op, words });
    cursor += len;
  }
  return out;
}

describe('native raster batching', () => {
  it('keeps a frame-gated color continuation on tile and omits all its work when inactive', () => {
    const graph = new KernelRenderGraphBuilder<boolean>();
    const color = graph
      .createTexture('scene', { format: 'rgba16float', width: 32, height: 16 })
      .unwrap();
    const events: string[] = [];
    const when = vi.fn((active: boolean) => active);
    graph
      .addRasterPass('sky', {
        colorAttachments: [{ target: color, loadOp: 'clear', storeOp: 'store' }],
        encode(pass) {
          events.push('sky');
          pass.draw(3);
        },
      })
      .unwrap();
    graph
      .addRasterPass('air', {
        colorAttachments: [{ target: color, loadOp: 'load', storeOp: 'store' }],
        when,
        allowEarlyWhen: true,
        prepare() {
          events.push('bind');
        },
        encode(pass) {
          events.push('air');
          pass.draw(3);
        },
      })
      .unwrap();
    const compiled = graph.compile({ surfaceSize: { width: 32, height: 16 } }).unwrap();
    for (const active of [true, false, true]) {
      const recorder = new FrameRecorder();
      const begin = vi.spyOn(recorder, 'beginRenderPass');
      const reset = vi.spyOn(recorder, 'setStencilReference');
      events.length = 0;
      when.mockClear();
      compiled.record(recorder, active);
      expect(begin).toHaveBeenCalledTimes(1);
      expect(when).toHaveBeenCalledTimes(1);
      expect(events).toEqual(active ? ['bind', 'sky', 'air'] : ['sky']);
      expect(compiled.getExecutedPassNames()).toEqual(active ? ['sky', 'air'] : ['sky']);
      expect(compiled.getLastMergedPassCount()).toBe(Number(active));
      expect(reset).toHaveBeenCalledTimes(Number(active));
      expect(begin.mock.calls[0]?.[0].labelId).toBe(active ? 1 : 2);
    }
  });

  it.each([
    'same',
    'explicit-store',
    'exported',
    'later-read',
    'changed',
    'sampled',
    'late',
  ] as const)('preserves the sky resolve when an optional MSAA draw is %s', (mode) => {
    const graph = new KernelRenderGraphBuilder<boolean>();
    const size = { width: 32, height: 16 };
    const format = 'rgba16float';
    const target = graph.createTexture('msaa', { ...size, format, sampleCount: 4 }).unwrap();
    const first =
      mode === 'exported'
        ? graph
            .importTexture('resolved', { ...size, format }, () => 101 as TextureOrTempId)
            .unwrap()
        : graph.createTexture('resolved', { ...size, format }).unwrap();
    const other = mode === 'changed' || mode === 'sampled';
    const second = other ? graph.createTexture('copy', { ...size, format }).unwrap() : first;
    graph
      .addRasterPass('sky', {
        colorAttachments: [
          {
            target,
            resolveTarget: first,
            loadOp: 'clear',
            storeOp: mode === 'explicit-store' ? 'store' : 'auto',
          },
        ],
        encode() {},
      })
      .unwrap();
    const draw = vi.fn();
    graph
      .addRasterPass('air', {
        colorAttachments: [{ target, resolveTarget: second, loadOp: 'load', storeOp: 'auto' }],
        when: (active) => active,
        allowEarlyWhen: mode !== 'late',
        reads: mode === 'sampled' ? [first] : [],
        encode: draw,
      })
      .unwrap();
    if (mode === 'later-read') {
      const out = graph.createTexture('out', { ...size, format }).unwrap();
      graph
        .addRasterPass('inspect', {
          reads: [target],
          colorAttachments: [{ target: out, loadOp: 'clear' }],
          encode() {},
        })
        .unwrap();
    }
    const compiled = graph.compile({ surfaceSize: size }).unwrap();
    for (const active of [true, false, true]) {
      const recorder = new FrameRecorder();
      const begin = vi.spyOn(recorder, 'beginRenderPass');
      draw.mockClear();
      compiled.record(recorder, active);
      const merge = mode === 'same' || mode === 'later-read';
      expect(begin).toHaveBeenCalledTimes(
        1 + Number(active && !merge) + Number(mode === 'later-read'),
      );
      expect(draw).toHaveBeenCalledTimes(Number(active));
      expect(begin.mock.calls[0]?.[0].colorAttachments[0]?.resolveTarget).toBeDefined();
      expect(begin.mock.calls[0]?.[0].colorAttachments[0]?.storeOp).toBe(
        mode === 'same' ? 'discard' : 'store',
      );
      expect(compiled.getExecutedPassNames()).toEqual([
        'sky',
        ...(active ? ['air'] : []),
        ...(mode === 'later-read' ? ['inspect'] : []),
      ]);
    }
  });

  it.each([
    'late',
    'head',
    'clear',
    'discard',
    'resolve',
    'depth',
  ] as const)('keeps the %s boundary for a conditional color pass', (boundary) => {
    const graph = new KernelRenderGraphBuilder<boolean>();
    const size = { width: 32, height: 16 };
    const color = graph
      .createTexture('scene', {
        ...size,
        format: 'rgba16float',
        sampleCount: boundary === 'resolve' ? 4 : 1,
      })
      .unwrap();
    const resolve = graph.createTexture('resolved', { ...size, format: 'rgba16float' }).unwrap();
    const depth = graph.createTexture('depth', { ...size, format: 'depth32float' }).unwrap();
    const when = vi.fn((active: boolean) => active);
    graph
      .addRasterPass('first', {
        colorAttachments: [{ target: color, loadOp: 'clear', storeOp: 'store' }],
        ...(boundary === 'depth'
          ? { depthAttachment: { target: depth, loadOp: 'clear' as const } }
          : {}),
        ...(boundary === 'head' ? { when, allowEarlyWhen: true } : {}),
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('second', {
        colorAttachments: [
          {
            target: color,
            loadOp: boundary === 'clear' ? 'clear' : 'load',
            storeOp: boundary === 'discard' ? 'discard' : 'store',
            ...(boundary === 'resolve' ? { resolveTarget: resolve } : {}),
          },
        ],
        ...(boundary === 'depth'
          ? { depthAttachment: { target: depth, loadOp: 'load' as const } }
          : {}),
        ...(boundary === 'head' ? {} : { when, allowEarlyWhen: boundary !== 'late' }),
        encode() {},
      })
      .unwrap();
    const compiled = graph.compile({ surfaceSize: size }).unwrap();
    for (const active of [true, false]) {
      const recorder = new FrameRecorder();
      const begin = vi.spyOn(recorder, 'beginRenderPass');
      compiled.record(recorder, active);
      expect(begin).toHaveBeenCalledTimes(active ? 2 : 1);
      expect(compiled.getLastMergedPassCount()).toBe(0);
      expect(compiled.getExecutedPassNames()).toEqual(
        active ? ['first', 'second'] : [boundary === 'head' ? 'second' : 'first'],
      );
    }
  });

  it('hands terminal grouping only consecutive compatible raster candidates', () => {
    const plan = vi.spyOn(rasterBatching, 'planRasterBatches');
    try {
      const f = fixture('copy');
      expect(plan.mock.lastCall?.[0]).toHaveLength(5);
      expect(plan.mock.lastCall?.[1]).toEqual([{ first: 1, end: 3, checkPlacement: true }]);

      const recorder = new FrameRecorder();
      const begin = vi.spyOn(recorder, 'beginRenderPass');
      f.compiled.record(recorder, {});
      expect(begin).toHaveBeenCalledTimes(2);
      expect(f.compiled.inspect().rasterBatches.map((b) => b.name)).toEqual([
        'sky + opaque',
        'transparent',
      ]);
      expect(begin.mock.calls.map(([d]) => d.labelId)).toEqual([2, 5]);
    } finally {
      plan.mockRestore();
    }
  });

  it('uses initial load/clear and final auto store, resolve, and depth storeOp for a merged batch', () => {
    const f = fixture('auto-store');
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    const end = vi.spyOn(recorder, 'endRenderPass');
    f.compiled.record(recorder, {});

    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    const desc = begin.mock.calls[0]?.[0];
    expect(desc?.labelId).toBe(2);
    const color = desc?.colorAttachments[0];
    expect(color?.loadOp).toBe('clear');
    expect(color?.clearColor).toEqual([0.1, 0.2, 0.3, 1]);
    expect(color?.resolveTarget).toBeDefined();
    expect(color?.storeOp).toBe('discard');
    expect(desc?.depthAttachment?.loadOp).toBe('clear');
    expect(desc?.depthAttachment?.storeOp).toBe('discard');

    const info = f.compiled.inspect();
    expect(info.rasterBatches).toHaveLength(1);
    expect(info.rasterBatches[0]?.name).toBe('sky + opaque + transparent');
    expect(info.rasterBatches[0]?.colorAttachments[0]?.storeOp).toBe('discard');
    expect(info.rasterBatches[0]?.depthAttachment?.storeOp).toBe('discard');
  });

  it('runs all member prepare() hooks before beginRenderPass and keeps CMD_DEF_BINDING_SET outside the pass', () => {
    const f = fixture();
    const recorder = new FrameRecorder();
    const origBegin = recorder.beginRenderPass.bind(recorder);
    const origEnd = recorder.endRenderPass.bind(recorder);
    vi.spyOn(recorder, 'beginRenderPass').mockImplementation((desc) => {
      f.events.push('beginRenderPass');
      origBegin(desc);
    });
    vi.spyOn(recorder, 'endRenderPass').mockImplementation(() => {
      f.events.push('endRenderPass');
      origEnd();
    });

    f.compiled.record(recorder, {});

    expect(f.events).toEqual([
      'prepare:sky',
      'prepare:opaque',
      'prepare:transparent',
      'beginRenderPass',
      'encode:sky',
      'encode:opaque',
      'encode:transparent',
      'endRenderPass',
    ]);
    expect(f.encoded).toEqual(['sky', 'opaque', 'transparent']);
    expect(f.compiled.getExecutedPassNames()).toEqual([
      'initialize',
      'sky',
      'opaque',
      'transparent',
    ]);

    const info = f.compiled.inspect();
    const batchId = info.passes[1]?.rasterBatch;
    expect(batchId).toBe(0);
    expect(info.passes[2]?.rasterBatch).toBe(batchId);
    expect(info.passes[3]?.rasterBatch).toBe(batchId);
    expect(info.passes.slice(1).map((p) => p.rasterBatchNames)).toEqual([
      ['sky', 'opaque', 'transparent'],
      ['sky', 'opaque', 'transparent'],
      ['sky', 'opaque', 'transparent'],
    ]);

    const cmds = decodeCommands(recorder.commandSlice);
    const firstBeginIdx = cmds.findIndex((c) => c.op === CMD_BEGIN_RENDER_PASS);
    const lastDefBgIdx = cmds.reduce(
      (last, c, idx) => (c.op === CMD_DEF_BINDING_SET ? idx : last),
      -1,
    );
    expect(firstBeginIdx).toBeGreaterThan(-1);
    expect(lastDefBgIdx).toBeGreaterThan(-1);
    expect(lastDefBgIdx).toBeLessThan(firstBeginIdx);
    expect(cmds.filter((c) => c.op === CMD_BEGIN_RENDER_PASS)).toHaveLength(1);
    expect(cmds.filter((c) => c.op === CMD_END_RENDER_PASS)).toHaveLength(1);
    expect(cmds.filter((c) => c.op === CMD_RHI_DRAW)).toHaveLength(3);
  });

  it('resets viewport, scissor, and stencil reference between logical members inside a merged batch', () => {
    const f = fixture();
    const recorder = new FrameRecorder();
    f.compiled.record(recorder, {});

    const cmds = decodeCommands(recorder.commandSlice);
    const beginIdx = cmds.findIndex((c) => c.op === CMD_BEGIN_RENDER_PASS);
    const endIdx = cmds.findIndex((c) => c.op === CMD_END_RENDER_PASS);
    const inner = cmds.slice(beginIdx + 1, endIdx);

    // sky sets custom viewport/scissor/stencil then draws; before opaque, defaults are restored.
    const drawIndices = inner
      .map((c, idx) => (c.op === CMD_RHI_DRAW ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(drawIndices).toHaveLength(3);

    const betweenSkyAndOpaque = inner.slice((drawIndices[0] as number) + 1, drawIndices[1]);
    expect(betweenSkyAndOpaque.map((c) => c.op)).toEqual([
      CMD_SET_VIEWPORT,
      CMD_SET_SCISSOR,
      CMD_SET_STENCIL_REF,
    ]);
    const vp = betweenSkyAndOpaque[0]?.words ?? [];
    expect([
      bitsToF32(vp[0] as number),
      bitsToF32(vp[1] as number),
      bitsToF32(vp[2] as number),
      bitsToF32(vp[3] as number),
      bitsToF32(vp[4] as number),
      bitsToF32(vp[5] as number),
    ]).toEqual([0, 0, 32, 16, 0, 1]);
    expect(betweenSkyAndOpaque[1]?.words).toEqual([0, 0, 32, 16]);
    expect(betweenSkyAndOpaque[2]?.words).toEqual([0]);

    const betweenOpaqueAndTransparent = inner.slice((drawIndices[1] as number) + 1, drawIndices[2]);
    expect(betweenOpaqueAndTransparent.map((c) => c.op)).toEqual([
      CMD_SET_VIEWPORT,
      CMD_SET_SCISSOR,
      CMD_SET_STENCIL_REF,
    ]);
  });

  it('resets viewport and scissor using the active mip dimensions for mip-level batches', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const chain = graph
      .createTexture('chain', { format: 'rgba8unorm', width: 64, height: 32, mipLevelCount: 3 })
      .unwrap();
    graph
      .addRasterPass('mip1-a', {
        colorAttachments: [{ target: chain, mipLevel: 1, loadOp: 'clear', storeOp: 'store' }],
        encode(pass) {
          pass.setScissor(0, 0, 2, 2);
          pass.draw(3);
        },
      })
      .unwrap();
    graph
      .addRasterPass('mip1-b', {
        colorAttachments: [{ target: chain, mipLevel: 1, loadOp: 'load', storeOp: 'store' }],
        encode(pass) {
          pass.draw(3);
        },
      })
      .unwrap();

    const compiled = graph.compile({ surfaceSize: { width: 64, height: 32 } }).unwrap();
    const recorder = new FrameRecorder();
    const setScissor = vi.spyOn(recorder, 'setScissor');
    const setViewport = vi.spyOn(recorder, 'setViewport');
    compiled.record(recorder, undefined);

    expect(compiled.inspect().rasterBatches).toHaveLength(1);
    expect(setViewport).toHaveBeenCalledWith(0, 0, 32, 16, 0, 1);
    expect(setScissor).toHaveBeenLastCalledWith(0, 0, 32, 16);
  });

  it.each([
    ['copy', 2],
    ['compute', 2],
    ['conditional', 3],
    ['clear', 2],
    ['dynamic-color-load', 2],
    ['depth-clear', 2],
    ['depth-omitted-load', 2],
    ['depth-read-only', 3],
    ['depth-discard-prev', 2],
    ['color-discard-prev', 2],
    ['stencil-omitted-load', 2],
    ['stencil-load', 1],
  ] as const)('enforces the %s boundary (%i GPU render passes)', (boundary, count) => {
    const f = fixture(boundary);
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    f.compiled.record(recorder, {});
    expect(begin).toHaveBeenCalledTimes(count);
    expect(f.compiled.inspect().rasterBatches).toHaveLength(count);
  });

  it('closes a failed batch via endRenderPass and recovers cleanly on the next frame', () => {
    const f = fixture();
    const recorder1 = new FrameRecorder();
    const end1 = vi.spyOn(recorder1, 'endRenderPass');
    expect(() => f.compiled.record(recorder1, { throwInPass: 'opaque' })).toThrow(
      'batch recovery witness: opaque',
    );
    expect(end1).toHaveBeenCalledTimes(1);

    const recorder2 = new FrameRecorder();
    const begin2 = vi.spyOn(recorder2, 'beginRenderPass');
    const end2 = vi.spyOn(recorder2, 'endRenderPass');
    f.compiled.record(recorder2, {});
    expect(begin2).toHaveBeenCalledTimes(1);
    expect(end2).toHaveBeenCalledTimes(1);
    expect(f.encoded).toEqual(['sky', 'sky', 'opaque', 'transparent']);
  });

  it('keeps a sampled alias of the next resolve allocation outside the native usage scope', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const color = graph.view(
      graph
        .createTexture('msaa', { format: 'rgba8unorm', width: 4, height: 4, sampleCount: 4 })
        .unwrap(),
      { baseMipLevel: 0 },
    );
    const texture = graph
      .createTexture('resolved', { format: 'rgba8unorm', width: 4, height: 4 })
      .unwrap();
    const seed = graph
      .importTexture(
        'seed',
        { format: 'rgba8unorm', width: 4, height: 4 },
        () => 7 as TextureOrTempId,
      )
      .unwrap();
    const resolve = graph.view(texture, { baseMipLevel: 0 });
    const alias = graph.view(texture, { baseMipLevel: 0 });

    graph
      .addCopyTexturePass('initialize', {
        source: seed,
        destination: resolve,
      })
      .unwrap();
    graph
      .addRasterPass('sample', {
        reads: [alias],
        colorAttachments: [{ target: color, loadOp: 'clear', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('resolve', {
        colorAttachments: [
          { target: color, resolveTarget: resolve, loadOp: 'load', storeOp: 'store' },
        ],
        encode() {},
      })
      .unwrap();

    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);
    expect(begin).toHaveBeenCalledTimes(2);
    expect(compiled.inspect().rasterBatches).toHaveLength(2);
  });

  it('splits passes when a member samples a depth attachment or another mip of a color attachment', () => {
    // 1. Read-only depth attachment + sampled depth in second pass cannot share a batch
    const g1 = new KernelRenderGraphBuilder<undefined>();
    const col1 = g1.createTexture('col1', { format: 'rgba8unorm', width: 8, height: 8 }).unwrap();
    const dep1 = g1.createTexture('dep1', { format: 'depth32float', width: 8, height: 8 }).unwrap();
    g1.addRasterPass('seed-depth', {
      colorAttachments: [],
      depthAttachment: { target: dep1, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
      encode() {},
    }).unwrap();
    g1.addRasterPass('pass-a', {
      colorAttachments: [{ target: col1, loadOp: 'clear', storeOp: 'store' }],
      depthAttachment: { target: dep1, readOnly: true },
      encode() {},
    }).unwrap();
    g1.addRasterPass('pass-b-samples-depth', {
      reads: [g1.view(dep1, { aspect: 'depth-only' })],
      colorAttachments: [{ target: col1, loadOp: 'load', storeOp: 'store' }],
      depthAttachment: { target: dep1, readOnly: true },
      encode() {},
    }).unwrap();
    const c1 = g1.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
    expect(c1.inspect().rasterBatches).toHaveLength(3);

    // 2. Mip reduction writing mip 1 while sampling mip 0 cannot merge with a subsequent mip 1 writer
    const g2 = new KernelRenderGraphBuilder<undefined>();
    const chain = g2
      .createTexture('chain', { format: 'r32float', width: 16, height: 16, mipLevelCount: 3 })
      .unwrap();
    g2.addRasterPass('mip0', {
      colorAttachments: [{ target: chain, mipLevel: 0, loadOp: 'clear', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    g2.addRasterPass('reduce-to-mip1', {
      reads: [g2.view(chain, { baseMipLevel: 0, mipLevelCount: 1 })],
      colorAttachments: [{ target: chain, mipLevel: 1, loadOp: 'clear', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    g2.addRasterPass('overlay-mip1', {
      colorAttachments: [{ target: chain, mipLevel: 1, loadOp: 'load', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    const c2 = g2.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
    expect(c2.inspect().rasterBatches).toHaveLength(3);
  });

  it('merges dynamic mipLevel callbacks only when both passes share the exact same callback reference', () => {
    const sharedMip = () => 0;
    const build = (sameFn: boolean) => {
      const graph = new KernelRenderGraphBuilder<undefined>();
      const tex = graph
        .createTexture('dyn-mip', { format: 'rgba8unorm', width: 8, height: 8, mipLevelCount: 2 })
        .unwrap();
      graph
        .addRasterPass('a', {
          colorAttachments: [
            { target: tex, mipLevel: sharedMip, loadOp: 'clear', storeOp: 'store' },
          ],
          encode() {},
        })
        .unwrap();
      graph
        .addRasterPass('b', {
          colorAttachments: [
            {
              target: tex,
              mipLevel: sameFn ? sharedMip : () => 0,
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
          encode() {},
        })
        .unwrap();
      return graph.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
    };

    expect(build(true).inspect().rasterBatches).toHaveLength(1);
    expect(build(false).inspect().rasterBatches).toHaveLength(2);
  });

  it('retains independent beginRenderPass descriptors per batch with zero cross-batch aliasing', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const texA = graph.createTexture('a', { format: 'rgba8unorm', width: 8, height: 8 }).unwrap();
    const texB = graph.createTexture('b', { format: 'rgba8unorm', width: 8, height: 8 }).unwrap();
    graph
      .addRasterPass('p0', {
        colorAttachments: [{ target: texA, loadOp: 'clear', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('p1', {
        colorAttachments: [{ target: texA, loadOp: 'load', storeOp: 'discard' }],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('p2', {
        colorAttachments: [{ target: texB, loadOp: 'clear', storeOp: 'store' }],
        encode() {},
      })
      .unwrap();

    const compiled = graph.compile({ surfaceSize: { width: 8, height: 8 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);

    expect(begin).toHaveBeenCalledTimes(2);
    expect(begin.mock.calls[0]?.[0]?.colorAttachments[0]?.storeOp).toBe('discard');
    expect(begin.mock.calls[1]?.[0]?.colorAttachments[0]?.storeOp).toBe('store');
    expect(begin.mock.calls[0]?.[0]).not.toBe(begin.mock.calls[1]?.[0]);
  });
});
