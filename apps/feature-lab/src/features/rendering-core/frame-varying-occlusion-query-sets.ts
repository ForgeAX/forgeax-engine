import { FrameRecorder, KernelRenderGraphBuilder } from '@forgeax/engine/render-kernel';
import type { QuerySet } from '@forgeax/engine/rhi';
import { rhi } from '@forgeax/engine/rhi-debug/null-adapter';
import { defineFeature } from '../../lab/feature';

type Frame = { readonly page: QuerySet | undefined };

export default defineFeature({
  title: 'Frame-varying occlusion query sets',
  catalog: 'Frame-varying occlusion query sets',
  kind: 'headless',
  summary:
    'A KernelRenderGraphBuilder raster pass resolves frame-varying occlusion query state in its per-frame callback, so rotating query pages reuse one compiled topology with zero graph recompilation.',
  expect:
    'All checks pass: one compiled graph records three frames with page A, page B and no page; the callback runs once per frame and the compiled pass topology never changes.',
  async run(checks) {
    const adapter = await rhi.requestAdapter();
    if (!adapter.ok) return void checks.ok('requestAdapter ok', false, adapter.error.code);
    const device = await adapter.value.requestDevice();
    if (!device.ok) return void checks.ok('requestDevice ok', false, device.error.code);
    const pageA = device.value.createQuerySet({ type: 'occlusion', count: 4 });
    const pageB = device.value.createQuerySet({ type: 'occlusion', count: 4 });
    checks.ok('two occlusion query pages created', pageA.ok && pageB.ok);
    if (!pageA.ok || !pageB.ok) return;

    const graph = new KernelRenderGraphBuilder<Frame>();
    const color = graph.createTexture('color', {
      format: 'rgba8unorm',
      width: 2,
      height: 2,
    });
    if (!color.ok) return void checks.ok('texture declared', false, color.error.code);
    const view = graph.view(color.value, { baseMipLevel: 0, mipLevelCount: 1 });
    const resolved: (QuerySet | undefined)[] = [];
    graph.addRasterPass('occlusion-draw', {
      colorAttachments: [{ target: view, loadOp: 'clear', storeOp: 'store' }],
      prepare: (frame) => {
        resolved.push(frame.page);
      },
      encode: (pass) => pass.draw(3),
    });
    const compiled = graph.compile({ surfaceSize: { width: 2, height: 2 } });
    if (!compiled.ok) return void checks.ok('compile ok', false, compiled.error.code);
    const topology = JSON.stringify(compiled.value.inspect().passes);
    const recorder = new FrameRecorder();

    for (const page of [pageA.value, pageB.value, undefined]) {
      recorder.reset();
      compiled.value.record(recorder, { page });
      checks.ok(
        `record with ${page === undefined ? 'no page' : 'a page'}`,
        recorder.commandWordLength > 0,
      );
    }
    checks.equal('callback ran once per execute', resolved.length, 3);
    checks.ok(
      'page A then page B then none',
      resolved[0] === pageA.value && resolved[1] === pageB.value && resolved[2] === undefined,
    );
    checks.equal('topology unchanged', JSON.stringify(compiled.value.inspect().passes), topology);
  },
});
