import { expect, it } from 'vitest';
import type { ProjectFacts } from '../../types.js';
import { wechatHostSource } from '../wechat.js';
import { generatedWechatConfiguration } from './configuration-host.fixture';

it('selects the scene budget in the WeChat host rather than the shared game scene', () => {
  const facts = { name: 'Game' } as ProjectFacts;
  const source = wechatHostSource(facts, '/native');
  expect(generatedWechatConfiguration(source).configured.sceneMaxRenderShortSide).toBe(720);
  expect(source).toContain('maxRenderShortSide: configured.sceneMaxRenderShortSide,');
  expect(source.indexOf('const plan =')).toBeLessThan(
    source.indexOf('const platform = createWechatPlatform'),
  );
  for (const maxRenderShortSide of [0, 480, 1080])
    expect(
      generatedWechatConfiguration(
        wechatHostSource(facts, '/native', false, { wechat: { maxRenderShortSide } }),
      ).configured.sceneMaxRenderShortSide,
    ).toBe(maxRenderShortSide);
});

it('adds bounded CPU profiling only to an explicit WeChat diagnostic build', () => {
  const facts = { name: 'Game' } as ProjectFacts;
  const ordinary = wechatHostSource(facts, '/native');
  const diagnostic = wechatHostSource(facts, '/native', false, {}, true);
  const frameTrace = wechatHostSource(facts, '/native', false, {}, false, true);

  expect(ordinary).not.toContain('profileStart');
  expect(ordinary).not.toContain('frameReceiptTraceStart');
  expect(diagnostic).toContain("import { createProfiler } from '@forgeax/engine/profiler'");
  expect(diagnostic).toContain('frameLimit: 180, eventLimit: 16384');
  expect(diagnostic).toContain(
    'profileState: () => ({ activeCaptureId: profiler.activeCaptureId()',
  );
  expect(diagnostic).toContain('execution: app?.execution.report()');
  expect(diagnostic.match(/\n {4}profiler,\n/g)).toHaveLength(2);
  expect(frameTrace).not.toContain("import { createProfiler } from '@forgeax/engine/profiler'");
  expect(frameTrace).toContain('frameReceiptTraceStart');
  expect(ordinary).not.toContain('createWechatFrameTrace');
  expect(frameTrace).toContain('trace = createWechatFrameTrace(platform, identity)');
  expect(frameTrace).not.toContain('wx.getPerformance().now()');
  expect(frameTrace).toContain("phase === 'ready' ? trace.start()");
  expect(frameTrace).toContain('frameReceiptTraceState: () => trace?.state()');
  expect(frameTrace).toContain('frameReceiptTraceStop: () => trace?.stop()');
  expect(frameTrace).toContain('trace.submitted(detail)');
  expect(frameTrace).toContain('trace.completed(detail)');
});

it('initializes the shared device module before constructing its Blitz document', () => {
  const source = wechatHostSource({ name: 'Game' } as ProjectFacts, '/native');
  expect(source).not.toContain('payload/wasm/ui.wasm');
  expect(source).not.toContain('paintGpu(');
  expect(source).not.toContain('gpuShaders');
  expect(source).toContain('native: nativeWgpu.UiDocument');
  expect(source).toContain('ui.paintIntoKernel(');
  expect(source.match(/initializeNativeWgpu\(/g)).toHaveLength(1);
  expect(source.indexOf('initializeNativeWgpu(')).toBeLessThan(
    source.indexOf('await createBlitzUi('),
  );
});
