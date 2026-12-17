import {
  type BufferId,
  CMD_COPY_BUFFER,
  CMD_DISPATCH,
  CMD_RHI_DRAW_INDIRECT,
  FrameRecorder,
  KernelRenderGraphBuilder,
  type ShaderProgramId,
} from '@forgeax/engine/render-kernel';
import { defineFeature } from '../../lab/feature';

interface TypedGraphFrame {
  readonly seedBuffer: BufferId;
  readonly indirectBuffer: BufferId;
  readonly computeShader: ShaderProgramId;
}

function countRecordedOpcodes(words: Uint32Array): Map<number, number> {
  const counts = new Map<number, number>();
  let cursor = 0;
  while (cursor < words.length) {
    const header = words[cursor] ?? 0;
    const opcode = header & 0xffff;
    const len = header >>> 16;
    if (len === 0) break;
    counts.set(opcode, (counts.get(opcode) ?? 0) + 1);
    cursor += len;
  }
  return counts;
}

export default defineFeature({
  title: 'Typed RenderGraph',
  catalog: 'Typed RenderGraph',
  kind: 'headless',
  summary:
    'KernelRenderGraphBuilder declares typed imported buffers, a transient texture and subresource view plus copy-buffer/compute/raster passes, compiles an immutable graph, and records bytecode into FrameRecorder.',
  expect:
    'All checks pass: compile succeeds, inspect() lists the three passes with their kinds, record() emits copy/dispatch/draw-indirect opcodes into one FrameRecorder, and a duplicate pass name is refused.',
  async run(checks) {
    const graph = new KernelRenderGraphBuilder<TypedGraphFrame>();
    const seedSrc = graph.importBuffer('seed-src', (frame) => frame.seedBuffer);
    const data = graph.importBuffer('data', (frame) => frame.indirectBuffer);
    const color = graph.createTexture('color', {
      format: 'rgba8unorm',
      width: 4,
      height: 4,
    });
    checks.ok('typed resources declared', seedSrc.ok && data.ok && color.ok);
    if (!seedSrc.ok || !data.ok || !color.ok) return;
    const view = graph.view(color.value, { baseMipLevel: 0, mipLevelCount: 1 });

    const seed = graph.addCopyBufferPass('seed', {
      source: seedSrc.value,
      destination: data.value,
      byteLength: 16,
    });
    const simulate = graph.addComputePass('simulate', {
      bufferWrites: [data.value],
      textureWrites: [color.value],
      encode: (pass, frame) => pass.dispatch(frame.computeShader, 0, 0, 0, 1),
    });
    const draw = graph.addRasterPass('draw', {
      bufferReads: [data.value],
      colorAttachments: [{ target: view, loadOp: 'load', storeOp: 'store' }],
      encode: (pass, _frame, resources) => {
        pass.drawIndirect(resources.buffer(data.value), 0);
      },
    });
    checks.ok('copy/compute/raster passes declared', seed.ok && simulate.ok && draw.ok);

    const duplicate = graph.addComputePass('simulate', { encode: () => undefined });
    checks.ok('duplicate pass name refused', !duplicate.ok);
    if (!duplicate.ok)
      checks.equal('duplicate code', duplicate.error.code, 'kernel-handle-invalid');

    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } });
    if (!compiled.ok) return void checks.ok('compile ok', false, compiled.error.code);
    checks.ok('compile ok', true);
    const passes = compiled.value.inspect().passes.map((pass) => `${pass.name}:${pass.kind}`);
    checks.equal('inspect() pass kinds', passes, [
      'seed:copy-buffer',
      'simulate:compute',
      'draw:raster',
    ]);

    const recorder = new FrameRecorder();
    compiled.value.record(recorder, {
      seedBuffer: 1 as BufferId,
      indirectBuffer: 2 as BufferId,
      computeShader: 1 as ShaderProgramId,
    });
    const opcodes = countRecordedOpcodes(recorder.commandSlice);
    checks.equal('copy-buffer recorded once', opcodes.get(CMD_COPY_BUFFER), 1);
    checks.equal('compute dispatch recorded once', opcodes.get(CMD_DISPATCH), 1);
    checks.equal('draw-indirect recorded once', opcodes.get(CMD_RHI_DRAW_INDIRECT), 1);
  },
});
