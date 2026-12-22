import { describe, expect, it, vi } from 'vitest';
import { snapshotClusterLodConsumers } from '../cluster-lod/cluster-lod-consumers.js';
import type { KernelGraphRasterPassDesc, KernelGraphTextureHandle } from '../kernel-interfaces.js';
import {
  ok,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_SEEDED_EQUAL,
} from '../kernel-primitives.js';
import { addOpaqueScenePass, addUnifiedDepthPrepass } from '../standard-graph-passes.js';
import { addGBufferPass } from '../standard-transmission-gbuffer-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function makePass(compact: boolean, atlas?: KernelGraphTextureHandle) {
  let pass!: KernelGraphRasterPassDesc<KernelStandardPipelineFrame>;
  const builder = {
    addRasterPass(_: string, desc: typeof pass) {
      pass = desc;
      return ok(undefined);
    },
  };
  const t = { format: 'rgba8unorm' } as KernelGraphTextureHandle;
  addGBufferPass(
    builder as unknown as Parameters<typeof addGBufferPass>[0],
    { normal: t, diffuse: t, metalRough: t, roughness: t, depth: { ...t, format: 'depth32float' } },
    compact,
    false,
    atlas,
  );
  return pass;
}

const draw = {
  rowSliceBuffer: 21,
  rowSliceByteOffset: 256,
  meshId: 3,
  materialId: 4,
  vertexLayoutId: 5,
  renderStateBits: RENDER_STATE_DEPTH_WRITE | RENDER_STATE_SEEDED_EQUAL,
  shaderProgramId: 6,
  selectedIndexBuffer: 7,
  fallbackIndexBuffer: 8,
  drawPairBuffer: 9,
  selectedDrawByteOffset: 40,
  fallbackDrawByteOffset: 60,
  baseQueue: 2001,
};

function record(
  pass: ReturnType<typeof makePass>,
  offset: number,
  draws: (typeof draw)[],
  seededDepth: boolean,
  writer: number | null = 13,
) {
  const bindBuffer = vi.fn();
  const bindTexture = vi.fn();
  const resources = { bindTexture, beginBindingSet: () => ({ bindBuffer, finish: () => 31 }) };
  const encoder = {
    drawRenderers: vi.fn(),
    setShaderPipeline: vi.fn(),
    setVertexBuffer: vi.fn(),
    setIndexBuffer: vi.fn(),
    setBindGroup: vi.fn(),
    drawIndexedIndirect: vi.fn(),
  };
  const frame = {
    supportsScene4Bgl: true,
    camera: {},
    geometryLane: 'direct',
    overrideShaderId: 0,
    customOpaqueDraws: [],
    customShadowQueues: [],
    skinnedObjectCount: 0,
    forwardScreenRoute: 'none',
    viewUniformOffset: offset,
    seededDepth,
    shaders: {
      depthPositionOnly: 1,
      depthPrepass: 2,
      pbrOpaque: 3,
      gbuffer: 11,
      gbufferCompact: 12,
      gbufferDecal: 41,
      gbufferCompactDecal: 42,
      gbufferDecalSkinned: 43,
      gbufferCompactDecalSkinned: 44,
    },
    customGBufferQueues:
      writer === null
        ? []
        : [
            { queue: 2001, shaderId: writer },
            { queue: 2001, shaderId: 14, skinned: true },
          ],
    clusterLodMainPlan: { draws },
  } as unknown as KernelStandardPipelineFrame;
  const res = resources as unknown as Parameters<typeof pass.encode>[2];
  pass.prepare?.(frame, res);
  pass.encode(encoder as unknown as Parameters<typeof pass.encode>[0], frame, res);
  return { ...encoder, bindBuffer, bindTexture };
}

describe('Forward auxiliary GBuffer cluster draws', () => {
  it.each([
    false,
    true,
  ])('binds the projected atlas only for built-in writers (compact=%s)', (compact) => {
    const atlas = { id: 54, format: 'rgba16float' } as KernelGraphTextureHandle;
    const pass = makePass(compact, atlas);
    expect(pass.reads).toEqual([atlas]);
    const view = record(pass, 0, [draw, { ...draw, baseQueue: 2000 }], true);
    expect(view.bindTexture).toHaveBeenCalledWith(expect.anything(), 2, atlas);
    const shader = compact ? 42 : 41;
    expect(view.setShaderPipeline.mock.calls.map((c) => c[0])).toEqual([13, shader, 13, shader]);
    expect(view.drawRenderers).toHaveBeenCalledWith(
      expect.objectContaining({ overrideShader: shader, extraBindings: 31 }),
    );
    const custom = view.drawRenderers.mock.calls.find(([d]) => d.overrideShader === 13);
    expect(custom).toBeDefined();
    expect(custom?.[0].extraBindings).toBeUndefined();
    const plain = makePass(compact);
    expect(plain.reads ?? []).toHaveLength(0);
    expect(record(plain, 0, [draw], true).bindTexture).not.toHaveBeenCalled();
  });

  it('discards removed writers and rebinds replacements on the same queue', () => {
    const pass = makePass(false);
    for (const writer of [13, null, 23]) {
      const view = record(pass, 0, [draw], true, writer);
      expect(view.setShaderPipeline).toHaveBeenCalledWith(
        writer ?? 11,
        RENDER_STATE_DEPTH_EQUAL,
        3,
        5,
      );
    }
  });

  it.each([
    false,
    true,
  ])('uses current rows, material writers and paired cuts (compact=%s)', (compact) => {
    const pass = makePass(compact);
    const a = record(pass, 256, [draw], true);
    expect(a.drawIndexedIndirect.mock.calls).toEqual([
      [9, 40],
      [9, 60],
    ]);
    expect(a.bindBuffer).toHaveBeenCalledWith(0, 21, 256);
    expect(a.setIndexBuffer.mock.calls.map((c) => c[0])).toEqual([7, 8]);
    expect(a.setShaderPipeline).toHaveBeenCalledWith(
      13,
      RENDER_STATE_DEPTH_EQUAL,
      compact ? 4 : 3,
      5,
    );
    expect(a.setBindGroup.mock.calls[0]?.[2][0]).toBe(256);
    const empty = record(pass, 0, [], false);
    expect(empty.drawRenderers).toHaveBeenCalled();
    expect(empty.drawIndexedIndirect).not.toHaveBeenCalled();
    expect(empty.bindBuffer).not.toHaveBeenCalled();
    const b = record(
      pass,
      512,
      [{ ...draw, baseQueue: 2000, rowSliceBuffer: 32, drawPairBuffer: 33 }],
      false,
    );
    expect(b.bindBuffer).toHaveBeenCalledWith(0, 32, 256);
    expect(b.drawIndexedIndirect.mock.calls).toEqual([
      [33, 40],
      [33, 60],
    ]);
    expect(b.setBindGroup.mock.calls[0]?.[2][0]).toBe(512);
    expect(b.setShaderPipeline).toHaveBeenCalledWith(
      compact ? 12 : 11,
      RENDER_STATE_DEPTH_WRITE,
      compact ? 4 : 3,
      5,
    );
  });
});

it('tracks only encoded halves of each main pair across depth, forward and GBuffer', () => {
  const passes: ReturnType<typeof makePass>[] = [];
  const builder = {
    addRasterPass(_: string, pass: ReturnType<typeof makePass>) {
      passes.push(pass);
      return ok(undefined);
    },
  } as unknown as Parameters<typeof addUnifiedDepthPrepass>[0];
  const depth = { format: 'depth32float' } as KernelGraphTextureHandle;
  const hdr = { format: 'rgba16float' } as KernelGraphTextureHandle;
  addUnifiedDepthPrepass(builder, 'depth', depth).unwrap();
  addOpaqueScenePass(
    builder,
    [hdr],
    undefined,
    false,
    depth,
    undefined,
    false,
    false,
    false,
    false,
  ).unwrap();
  passes.push(makePass(false));
  const first = {
    ...draw,
    encodedConsumers: 0,
    objectId: 42,
    sceneRow: 3,
    selectedDrawByteOffset: 0,
    fallbackDrawByteOffset: 20,
  };
  const second = {
    ...draw,
    encodedConsumers: 0,
    objectId: 43,
    sceneRow: 4,
    fallbackIndexBuffer: 0,
  };
  const snapshot = () => [...snapshotClusterLodConsumers([second, first] as never).values()][0];
  const cold = snapshot();
  for (const pass of passes) {
    const encoded = record(pass, 0, [second, first], true);
    expect(encoded.drawIndexedIndirect.mock.calls).toEqual([
      [9, 40],
      [9, 0],
      [9, 20],
    ]);
  }
  const families = ['depth', 'forward', 'gbuffer'];
  expect(cold?.[0]?.selectedPasses).toEqual([]);
  expect(snapshot()).toMatchObject([
    { objectId: 42, selectedPasses: families, fallbackPasses: families },
    { objectId: 43, selectedPasses: families, fallbackPasses: [] },
  ]);
});
