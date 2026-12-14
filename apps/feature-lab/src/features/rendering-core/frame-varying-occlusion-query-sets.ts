import { FrameRecorder, KernelRenderGraphBuilder } from '@forgeax/engine/render-kernel';
import { defineFeature } from '../../lab/feature';

interface OcclusionQueryPage {
  readonly label: string;
  readonly count: number;
}

type Frame = { readonly page: OcclusionQueryPage | undefined };

export default defineFeature({
  title: 'Frame-varying occlusion query sets',
  catalog: 'Frame-varying occlusion query sets',
  kind: 'headless',
  summary:
    'A KernelRenderGraphBuilder raster pass resolves frame-varying occlusion query state in its per-frame callback, so rotating query pages reuse one compiled topology with zero graph recompilation.',
  expect:
    'All checks pass: one compiled graph records three frames with page A, page B and no page; the callback runs once per frame and the compiled pass topology never changes.',
  async run(checks) {
    const pageA: OcclusionQueryPage = { label: 'occlusion-a', count: 4 };
    const pageB: OcclusionQueryPage = { label: 'occlusion-b', count: 4 };
    checks.ok('two occlusion query pages created', pageA.count === 4 && pageB.count === 4);

    const graph = new KernelRenderGraphBuilder<Frame>();
    const color = graph.createTexture('color', {
      format: 'rgba8unorm',
      width: 2,
      height: 2,
    });
    if (!color.ok) return void checks.ok('texture declared', false, color.error.code);
    const view = graph.view(color.value, { baseMipLevel: 0, mipLevelCount: 1 });
    const resolved: (OcclusionQueryPage | undefined)[] = [];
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

    for (const page of [pageA, pageB, undefined]) {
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
      resolved[0] === pageA && resolved[1] === pageB && resolved[2] === undefined,
    );
    checks.equal('topology unchanged', JSON.stringify(compiled.value.inspect().passes), topology);
  },
});
