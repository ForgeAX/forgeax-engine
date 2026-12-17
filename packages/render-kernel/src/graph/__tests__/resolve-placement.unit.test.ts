import { describe, expect, it, vi } from 'vitest';
import {
  CMD_BEGIN_RENDER_PASS,
  FrameRecorder,
  STORE_OP_DISCARD,
  STORE_OP_STORE,
} from '../../command-stream.js';
import type { TextureOrTempId } from '../../handles.js';
import { KernelRenderGraphBuilder } from '../builder.js';

function decodeColorResolveAndStore(words: Uint32Array): [boolean, 'store' | 'discard'][][] {
  const passes: [boolean, 'store' | 'discard'][][] = [];
  for (let cursor = 0; cursor < words.length; ) {
    const hdr = words[cursor] as number;
    const op = hdr & 0xffff;
    const len = hdr >>> 16;
    if (op === CMD_BEGIN_RENDER_PASS) {
      const meta = words[cursor + 2] as number;
      const colorCount = meta & 0xff;
      const row: [boolean, 'store' | 'discard'][] = [];
      for (let c = 0; c < colorCount; c++) {
        const base = cursor + 3 + c * 8;
        const resolveTarget = words[base + 1] as number;
        const storeOpBits = ((words[base + 3] as number) >>> 8) & 0xff;
        row.push([resolveTarget !== 0, storeOpBits === STORE_OP_DISCARD ? 'discard' : 'store']);
      }
      passes.push(row);
    }
    cursor += len;
  }
  return passes;
}

function fixture(
  options: {
    readAfterOpaque?: boolean;
    rasterReadAfterOpaque?: boolean;
    imported?: boolean;
    surface?: boolean;
    conditional?: boolean;
    aliasRead?: boolean;
  } = {},
) {
  const graph = new KernelRenderGraphBuilder<{ readonly transparent: boolean }>();
  const color = graph
    .createTexture('color-msaa', {
      format: 'rgba8unorm',
      width: 4,
      height: 4,
      sampleCount: 4,
    })
    .unwrap();
  const resolved = options.imported
    ? graph
        .importTexture(
          'color-resolved',
          { format: 'rgba8unorm', width: 4, height: 4 },
          () => 201 as TextureOrTempId,
        )
        .unwrap()
    : options.surface
      ? graph.importSurface('color-resolved', { format: 'rgba8unorm' }).unwrap()
      : graph
          .createTexture('color-resolved', { format: 'rgba8unorm', width: 4, height: 4 })
          .unwrap();
  const copyDst = graph
    .createTexture('copy-dst', { format: 'rgba8unorm', width: 4, height: 4 })
    .unwrap();
  const colorView = graph.view(color, { baseMipLevel: 0, baseArrayLayer: 0 });
  const resolvedView = graph.view(resolved, { baseMipLevel: 0, baseArrayLayer: 0 });

  for (const [index, name] of ['sky', 'opaque', 'transparent'].entries()) {
    graph
      .addRasterPass(name, {
        colorAttachments: [
          {
            target: colorView,
            resolveTarget: resolvedView,
            loadOp: index === 0 ? 'clear' : 'load',
            storeOp: 'store',
          },
        ],
        ...(index === 2 && options.conditional
          ? { when: (frame: { readonly transparent: boolean }) => frame.transparent }
          : {}),
        encode() {},
      })
      .unwrap();
    if (index === 1 && options.readAfterOpaque) {
      const sampled = options.aliasRead ? graph.view(resolved, { baseMipLevel: 0 }) : resolvedView;
      graph
        .addCopyTexturePass('opaque-observer', {
          source: sampled,
          destination: copyDst,
        })
        .unwrap();
    }
    if (index === 1 && options.rasterReadAfterOpaque) {
      const sampled = options.aliasRead ? graph.view(resolved, { baseMipLevel: 0 }) : resolvedView;
      graph
        .addRasterPass('opaque-raster-observer', {
          reads: [sampled],
          colorAttachments: [{ target: copyDst, loadOp: 'clear', storeOp: 'store' }],
          encode() {},
        })
        .unwrap();
    }
  }

  const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
  const run = (transparent = true) => {
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, { transparent });
    return {
      resolves: begin.mock.calls.map(
        ([descriptor]) => descriptor.colorAttachments[0]?.resolveTarget !== undefined,
      ),
      executed: [...compiled.getExecutedPassNames()],
      bytecode: decodeColorResolveAndStore(recorder.commandSlice),
    };
  };
  return { compiled, run };
}

describe('native color resolve placement', () => {
  it('resolves an unobserved MSAA color chain only after its last writer', () => {
    const f = fixture();
    const res = f.run();
    expect(res.resolves).toEqual([true]);
    expect(res.bytecode).toEqual([[[true, 'store']]]);
    const info = f.compiled.inspect();
    expect(info.passes[0]?.colorAttachments?.[0]?.resolveOmitted).toBe(true);
    expect(info.passes[0]?.colorAttachments?.[0]?.resolveTarget).toBeUndefined();
    expect(info.passes[1]?.colorAttachments?.[0]?.resolveOmitted).toBe(true);
    expect(info.passes[1]?.colorAttachments?.[0]?.resolveTarget).toBeUndefined();
    expect(info.passes[2]?.colorAttachments?.[0]?.resolveOmitted).toBe(false);
    expect(info.passes[2]?.colorAttachments?.[0]?.resolveTarget).toBe('color-resolved');
    expect(info.rasterBatches).toHaveLength(1);
    expect(info.rasterBatches[0]?.name).toBe('sky + opaque + transparent');
  });

  it.each([
    false,
    true,
  ])('retains the opaque result for an intermediate copy reader (alias=%s)', (aliasRead) => {
    const f = fixture({ readAfterOpaque: true, aliasRead });
    const res = f.run();
    expect(res.resolves).toEqual([true, true]);
    const info = f.compiled.inspect();
    expect(info.passes[0]?.colorAttachments?.[0]?.resolveOmitted).toBe(true);
    expect(info.passes[1]?.colorAttachments?.[0]?.resolveOmitted).toBe(false);
    expect(info.rasterBatches.map((b) => b.name)).toEqual(['sky + opaque', 'transparent']);
  });

  it.each([
    false,
    true,
  ])('retains the opaque result for an intermediate raster reader (alias=%s)', (aliasRead) => {
    const f = fixture({ rasterReadAfterOpaque: true, aliasRead });
    const res = f.run();
    expect(res.resolves).toEqual([true, false, true]);
    const info = f.compiled.inspect();
    expect(info.passes[0]?.colorAttachments?.[0]?.resolveOmitted).toBe(true);
    expect(info.passes[1]?.colorAttachments?.[0]?.resolveOmitted).toBe(false);
  });

  it('preserves the preceding result when the final writer is conditional', () => {
    const f = fixture({ conditional: true });
    const skipped = f.run(false);
    expect(skipped.resolves).toEqual([true]);
    expect(skipped.executed).toEqual(['sky', 'opaque']);

    const ran = f.run(true);
    expect(ran.resolves).toEqual([true, true]);
    expect(ran.executed).toEqual(['sky', 'opaque', 'transparent']);
  });

  it('retains resolve publication to imported textures', () => {
    const f = fixture({ imported: true });
    const res = f.run();
    expect(res.resolves).toEqual([true, true, true]);
    const info = f.compiled.inspect();
    expect(info.passes.every((p) => p.colorAttachments?.[0]?.resolveOmitted === false)).toBe(true);
    expect(info.rasterBatches).toHaveLength(3);
  });

  it('retains resolve publication to surface textures', () => {
    const f = fixture({ surface: true });
    const res = f.run();
    expect(res.resolves).toEqual([true, true, true]);
    expect(f.compiled.inspect().rasterBatches).toHaveLength(3);
  });

  it('does not elide a prior resolve when the later pass resolves a different array layer', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const color = graph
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
      .addRasterPass('layer-0', {
        colorAttachments: [
          {
            target: graph.view(color, { baseArrayLayer: 0 }),
            resolveTarget: graph.view(resolved, { baseArrayLayer: 0 }),
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        encode() {},
      })
      .unwrap();
    graph
      .addRasterPass('layer-1', {
        colorAttachments: [
          {
            target: graph.view(color, { baseArrayLayer: 1 }),
            resolveTarget: graph.view(resolved, { baseArrayLayer: 1 }),
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        encode() {},
      })
      .unwrap();
    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);
    expect(
      begin.mock.calls.map(([d]) => d.colorAttachments[0]?.resolveTarget !== undefined),
    ).toEqual([true, true]);
    expect(compiled.inspect().passes[0]?.colorAttachments?.[0]?.resolveOmitted).toBe(false);
  });

  it('places each resolve and store independently when one of three outputs is observed', () => {
    const graph = new KernelRenderGraphBuilder<undefined>();
    const targets = [0, 1, 2].map((index) => {
      const samples = graph
        .createTexture(`samples-${index}`, {
          format: 'rgba8unorm',
          sampleCount: 4,
        })
        .unwrap();
      const resolved = graph
        .createTexture(`resolved-${index}`, {
          format: 'rgba8unorm',
        })
        .unwrap();
      return {
        target: graph.view(samples, { baseMipLevel: 0 }),
        resolveTarget: graph.view(resolved, { baseMipLevel: 0 }),
      };
    });
    const observed = targets[2];
    if (observed === undefined) throw new Error('Missing observed output');
    const copyDst = graph.createTexture('observed-copy', { format: 'rgba8unorm' }).unwrap();

    for (const loadOp of ['clear', 'load'] as const) {
      if (loadOp === 'load') {
        graph
          .addCopyTexturePass('observe-third', {
            source: observed.resolveTarget,
            destination: copyDst,
          })
          .unwrap();
      }
      graph
        .addRasterPass(loadOp, {
          colorAttachments: targets.map((views) => ({ ...views, loadOp, storeOp: 'auto' })),
          encode() {},
        })
        .unwrap();
    }

    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } }).unwrap();
    const recorder = new FrameRecorder();
    const begin = vi.spyOn(recorder, 'beginRenderPass');
    compiled.record(recorder, undefined);

    const expected = [
      [
        [false, 'store'],
        [false, 'store'],
        [true, 'store'],
      ],
      [
        [true, 'discard'],
        [true, 'discard'],
        [true, 'discard'],
      ],
    ];
    expect(
      begin.mock.calls.map(([descriptor]) =>
        descriptor.colorAttachments.map((color) => [
          color.resolveTarget !== undefined,
          color.storeOp,
        ]),
      ),
    ).toEqual(expected);
    expect(decodeColorResolveAndStore(recorder.commandSlice)).toEqual(expected);

    const info = compiled.inspect();
    expect(info.passes[0]?.colorAttachments?.map((c) => [c.resolveOmitted, c.storeOp])).toEqual([
      [true, 'store'],
      [true, 'store'],
      [false, 'store'],
    ]);
    expect(info.passes[2]?.colorAttachments?.map((c) => [c.resolveOmitted, c.storeOp])).toEqual([
      [false, 'discard'],
      [false, 'discard'],
      [false, 'discard'],
    ]);
    expect(info.passes[2]?.autoDiscardedAttachments).toEqual([
      'samples-0',
      'samples-1',
      'samples-2',
    ]);
  });
});

// Keep STORE_OP_STORE referenced in type/value assertions when decoding bytecode.
void STORE_OP_STORE;
