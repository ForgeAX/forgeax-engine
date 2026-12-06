import { KernelRenderGraphBuilder } from '@forgeax/engine/render-kernel';
import { defineFeature } from '../../lab/feature';

type EmptyFrame = Record<string, never>;

export default defineFeature({
  title: 'RenderGraph dependencies and barriers',
  catalog: 'RenderGraph dependencies and barriers',
  kind: 'headless',
  summary:
    'Pass dependencies and derived GPU texture usages are computed directly from declared resource accesses: RAW, WAR, and WAW edges appear in inspect() without a caller-owned ledger.',
  expect:
    "All checks pass: consume-x depends on seed-x (RAW), rewrite-x depends on seed-x and consume-x (WAR + WAW), and reading a never-written transient texture fails compile with 'kernel-pass-resource-conflict'.",
  async run(checks) {
    const graph = new KernelRenderGraphBuilder<EmptyFrame>();
    const x = graph.createTexture('x', { format: 'rgba8unorm', width: 4, height: 4 });
    const y = graph.createTexture('y', { format: 'rgba8unorm', width: 4, height: 4 });
    if (!x.ok || !y.ok) return void checks.ok('textures declared', false);

    graph.addRasterPass('seed-x', {
      colorAttachments: [{ target: x.value, loadOp: 'clear', storeOp: 'store' }],
      encode: () => undefined,
    });
    graph.addCopyTexturePass('consume-x', {
      source: x.value,
      destination: y.value,
    });
    graph.addCopyTexturePass('rewrite-x', {
      source: y.value,
      destination: x.value,
    });

    const compiled = graph.compile({ surfaceSize: { width: 4, height: 4 } });
    if (!compiled.ok) return void checks.ok('compile ok', false, compiled.error.code);
    const deps = compiled.value.inspect().dependencies;
    const hasEdge = (kind: 'RAW' | 'WAR' | 'WAW', resource: string, from: string, to: string) =>
      deps.some(
        (d) => d.kind === kind && d.resource === resource && d.fromPass === from && d.toPass === to,
      );

    checks.ok(
      'seed-x has no incoming dependency',
      !deps.some((d) => d.toPass === 'seed-x'),
      JSON.stringify(deps),
    );
    checks.ok('RAW: consume-x after seed-x on x', hasEdge('RAW', 'x', 'seed-x', 'consume-x'));
    checks.ok('RAW: rewrite-x after consume-x on y', hasEdge('RAW', 'y', 'consume-x', 'rewrite-x'));
    checks.ok('WAW: rewrite-x after seed-x on x', hasEdge('WAW', 'x', 'seed-x', 'rewrite-x'));
    checks.ok('WAR: rewrite-x after consume-x on x', hasEdge('WAR', 'x', 'consume-x', 'rewrite-x'));

    const broken = new KernelRenderGraphBuilder<EmptyFrame>();
    const never = broken.createTexture('never-written', {
      format: 'rgba8unorm',
      width: 4,
      height: 4,
    });
    const sink = broken.createTexture('sink', { format: 'rgba8unorm', width: 4, height: 4 });
    if (!never.ok || !sink.ok) return void checks.ok('textures declared', false);
    broken.addCopyTexturePass('read-only', {
      source: never.value,
      destination: sink.value,
    });
    const refused = broken.compile({ surfaceSize: { width: 4, height: 4 } });
    checks.ok('uninitialized read refused at compile', !refused.ok);
    if (!refused.ok) {
      checks.equal('refusal code', refused.error.code, 'kernel-pass-resource-conflict');
    }
  },
});
