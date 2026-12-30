import type { ReplayBenchmark } from '@forgeax/engine-rhi-debug';
import { ok } from '@forgeax/engine-types';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { EventBrowser } from '../components/EventBrowser';
import { PipelineState } from '../components/PipelineState';
import { DrawCallViewer } from '../components/TextureViewer';
import { ViewerLocaleContext } from '../i18n';
import enLocale from '../locales/en.json';
import zhLocale from '../locales/zh.json';
import { SelectionProvider } from '../selection-context';
import {
  classifyReadbackDomain,
  DEFAULT_TEXTURE_VIEW_STATE,
  pointerToTexelCoords,
  projectTexturePreview,
  readTexelSample,
} from '../texture-view-state';
import {
  benchmarkToFrameTiming,
  hasTbdrPassOverlap,
  ViewerContext,
  type ViewerGpuTimingState,
} from '../viewer-context';
import type { ViewerModel } from '../viewer-model';
import { makeEmptyResourceLifecycle } from './viewer-model-fixtures';

if (typeof globalThis.ResizeObserver === 'undefined') {
  class TestResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: TestResizeObserver });
}

function makeTimingStats(p50: number) {
  return {
    count: 5,
    min: p50 * 0.9,
    max: p50 * 1.1,
    mean: p50,
    p50,
    p95: p50 * 1.08,
    p99: p50 * 1.1,
    stddev: p50 * 0.05,
  };
}

function makeBenchmark(options: {
  unionMs: number;
  sumMs: number;
  isolate: boolean;
}): ReplayBenchmark {
  const unionNs = options.unionMs * 1_000_000;
  const sumNs = options.sumMs * 1_000_000;
  const envNs = Math.max(unionNs, options.unionMs * 1.05 * 1_000_000);
  const frame = {
    sum: makeTimingStats(sumNs),
    union: makeTimingStats(unionNs),
    envelope: makeTimingStats(envNs),
  };
  return {
    warmup: 2,
    repeat: 5,
    isolate: options.isolate,
    restore: { mode: 'steady', pipelineDepth: options.isolate ? 0 : 4 },
    timestampCoverage: { complete: true, missingPasses: [] },
    passes: [
      {
        passIndex: 0,
        kind: 'render',
        label: 'shadow-csm-0',
        workIndices: [0],
        gpu: makeTimingStats(1_200_000),
        skipped: false,
      },
      {
        passIndex: 1,
        kind: 'compute',
        label: 'cloud-layer-trace',
        workIndices: [1],
        gpu: makeTimingStats(4_500_000),
        skipped: false,
      },
    ],
    base: {
      frame,
      unionP50Interval: {
        confidence: 0.95,
        low: unionNs * 0.95,
        high: unionNs * 1.05,
        width: unionNs * 0.1,
      },
      drift: {
        slopePerSample: 0,
        relativeDrift: 0,
        firstHalfP50: unionNs,
        secondHalfP50: unionNs,
        halfShift: 0,
        lag1Autocorrelation: 0,
        stable: true,
      },
      samples: [{ sum: sumNs, union: unionNs, envelope: envNs }],
    },
  };
}

function makeViewerModel(): ViewerModel {
  return {
    commands: [
      {
        eventIndex: 10,
        passIndex: 0,
        kind: 'beginRenderPass',
        category: 'pass',
        isWork: false,
        params: { desc: { label: 'shadow-csm-0' } },
        group: [],
      },
      {
        eventIndex: 11,
        passIndex: 0,
        kind: 'drawIndexed',
        category: 'work',
        isWork: true,
        params: { indexCount: 120, instanceCount: 1 },
        group: [],
      },
      {
        eventIndex: 20,
        passIndex: 1,
        kind: 'beginComputePass',
        category: 'pass',
        isWork: false,
        params: { desc: { label: 'cloud-layer-trace' } },
        group: [],
      },
      {
        eventIndex: 21,
        passIndex: 1,
        kind: 'dispatchWorkgroups',
        category: 'work',
        isWork: true,
        params: { workgroupCountX: 8, workgroupCountY: 8, workgroupCountZ: 1 },
        group: [],
      },
    ],
    resources: [
      {
        resourceId: 'texture:839',
        kind: 'texture',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { format: 'rgba16float', size: [2, 2, 1] },
        consumers: [{ eventIndex: 21, workIndex: 1, access: 'write' }],
        lifecycle: {
          state: 'live',
          byteEstimate: { status: 'known', bytes: 32, basis: 'texture-tight-layout' },
        },
      },
    ],
    resourceLifecycle: makeEmptyResourceLifecycle(),
    unseededResources: [],
    works: [
      {
        workIndex: 0,
        eventIndex: 11,
        passIndex: 0,
        kind: 'drawIndexed',
        commandIndex: 1,
        drawCall: { indexCount: 120, instanceCount: 1 },
        pipeline: {
          status: 'available',
          pipelineHandleId: 'renderPipeline:1',
          kind: 'render',
          descriptor: { topology: 'triangle-list' },
          shaders: [],
        },
        bindings: [],
        vertexBuffers: [],
        indexBuffer: null,
        attachments: null,
      },
      {
        workIndex: 1,
        eventIndex: 21,
        passIndex: 1,
        kind: 'dispatchWorkgroups',
        commandIndex: 3,
        drawCall: { workgroupCountX: 8, workgroupCountY: 8, workgroupCountZ: 1 },
        pipeline: {
          status: 'available',
          pipelineHandleId: 'computePipeline:2',
          kind: 'compute',
          descriptor: { layout: 'auto', veryLongKey: 'value' },
          shaders: [
            {
              stage: 'compute',
              moduleHandleId: 'shaderModule:9',
              entryPoint: 'main',
              source: '@compute @workgroup_size(1) fn main() {}',
            },
          ],
        },
        bindings: [
          {
            groupIndex: 0,
            binding: 0,
            bindGroupId: 'bindGroup:1',
            resourceId: 'texture:839',
            resourceKind: 'texture',
            bufferOffset: null,
            bufferSize: null,
            dynamicOffset: null,
            access: 'write',
          },
        ],
        vertexBuffers: [],
        indexBuffer: null,
        attachments: null,
      },
    ],
    passes: [
      {
        passIndex: 0,
        kind: 'render',
        beginEventIndex: 10,
        endEventIndex: 12,
        workIndices: [0],
        commandIndices: [0, 1],
        colorAttachmentViewHandleIds: [],
        colorAttachmentResolveViewHandleIds: [],
        colorAttachmentDepthSlices: [],
        depthStencilViewHandleId: null,
      },
      {
        passIndex: 1,
        kind: 'compute',
        beginEventIndex: 20,
        endEventIndex: 22,
        workIndices: [1],
        commandIndices: [2, 3],
        colorAttachmentViewHandleIds: [],
        colorAttachmentResolveViewHandleIds: [],
        colorAttachmentDepthSlices: [],
        depthStencilViewHandleId: null,
      },
    ],
    events: [],
  };
}

describe('R7-1 diagnostics truthfulness and responsiveness', () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
  });

  it('keeps EN and ZH viewer locale keys completely synchronized', () => {
    const enKeys = Object.keys(enLocale).sort();
    const zhKeys = Object.keys(zhLocale).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it('detects TBDR overlap and maps ReplayBenchmark union p50 as authoritative frame timing', () => {
    expect(hasTbdrPassOverlap(215.44, 8.94)).toBe(true);
    expect(hasTbdrPassOverlap(9.5, 8.94)).toBe(false);
    expect(hasTbdrPassOverlap(100, 0)).toBe(false);

    const bench = makeBenchmark({ unionMs: 8.94, sumMs: 99.96, isolate: false });
    const projected = benchmarkToFrameTiming(bench);
    expect(projected.totalGpuNanoseconds).toBeCloseTo(8_940_000, 0);
    expect(projected.passes[0]?.gpuNanoseconds).toBe(1_200_000);
    expect(projected.passes[1]?.gpuNanoseconds).toBe(4_500_000);
  });

  it('shows Union timing, TBDR overlap warning, Re-measure, filter, sort-by-GPU, and nowrap durations', () => {
    const model = makeViewerModel();
    const benchmark = makeBenchmark({ unionMs: 8.94, sumMs: 99.96, isolate: false });
    const measureGpuTiming = vi.fn();
    const setIsolatePasses = vi.fn();
    const gpuTiming: ViewerGpuTimingState = {
      status: 'ready',
      tapeHasTimestamps: true,
      benchmark,
      timing: benchmarkToFrameTiming(benchmark),
      isolate: false,
      error: null,
    };

    const { container, rerender } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerContext.Provider
          value={{
            model,
            tape: null,
            inspectWork: async () =>
              ok({ workIndex: 0, eventIndex: 11, passIndex: 0, attachment: undefined }),
            readResource: async () =>
              ok({
                kind: 'buffer',
                resourceId: 'b',
                bytes: new Uint8Array(),
                provenance: { generation: 1, resourceId: 'b', subresource: null },
              }),
            capability: { kind: 'webgpu', message: 'ready' },
            gpuTiming,
            isolatePasses: false,
            setIsolatePasses,
            measureGpuTiming,
          }}
        >
          <SelectionProvider>
            <EventBrowser />
          </SelectionProvider>
        </ViewerContext.Provider>
      </ViewerLocaleContext.Provider>,
    );

    expect(
      container.querySelector('[data-forgeax-frame-gpu-timing="ready"]')?.textContent,
    ).toContain('8.94 ms');
    expect(container.querySelector('[data-forgeax-tbdr-overlap="true"]')).not.toBeNull();
    const durationBadges = Array.from(container.querySelectorAll('[data-forgeax-pass-gpu-ns]'));
    expect(durationBadges.length).toBe(2);
    for (const badge of durationBadges) {
      expect(badge.className).toContain('whitespace-nowrap');
      expect(badge.className).toContain('shrink-0');
    }

    fireEvent.click(container.querySelector('[data-forgeax-sort-gpu]') as HTMLButtonElement);
    const orderedPasses = Array.from(container.querySelectorAll('[data-forgeax-pass]')).map((el) =>
      el.getAttribute('data-forgeax-pass'),
    );
    expect(orderedPasses).toEqual(['1', '0']);

    fireEvent.change(container.querySelector('[data-forgeax-pass-filter]') as HTMLInputElement, {
      target: { value: 'cloud' },
    });
    expect(
      Array.from(container.querySelectorAll('[data-forgeax-pass]')).map((el) =>
        el.getAttribute('data-forgeax-pass'),
      ),
    ).toEqual(['1']);

    fireEvent.click(container.querySelector('[data-forgeax-isolate-passes]') as HTMLInputElement);
    expect(setIsolatePasses).toHaveBeenCalledWith(true);

    const isolatedBench = makeBenchmark({ unionMs: 9.0, sumMs: 9.0, isolate: true });
    rerender(
      <ViewerLocaleContext.Provider value="en">
        <ViewerContext.Provider
          value={{
            model,
            tape: null,
            inspectWork: async () =>
              ok({ workIndex: 0, eventIndex: 11, passIndex: 0, attachment: undefined }),
            readResource: async () =>
              ok({
                kind: 'buffer',
                resourceId: 'b',
                bytes: new Uint8Array(),
                provenance: { generation: 1, resourceId: 'b', subresource: null },
              }),
            capability: { kind: 'webgpu', message: 'ready' },
            gpuTiming: {
              ...gpuTiming,
              benchmark: isolatedBench,
              timing: benchmarkToFrameTiming(isolatedBench),
              isolate: true,
            },
            isolatePasses: true,
            setIsolatePasses,
            measureGpuTiming,
          }}
        >
          <SelectionProvider>
            <EventBrowser />
          </SelectionProvider>
        </ViewerContext.Provider>
      </ViewerLocaleContext.Provider>,
    );
    expect(container.querySelector('[data-forgeax-tbdr-overlap]')).toBeNull();
  });

  it('prevents mid-word wraps and places WGSL shaders above collapsible pipelineDescriptor JSON', () => {
    const model = makeViewerModel();
    const { container } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerContext.Provider
          value={{
            model,
            tape: null,
            inspectWork: async () =>
              ok({ workIndex: 1, eventIndex: 21, passIndex: 1, attachment: undefined }),
            readResource: async () =>
              ok({
                kind: 'buffer',
                resourceId: 'b',
                bytes: new Uint8Array(),
                provenance: { generation: 1, resourceId: 'b', subresource: null },
              }),
            capability: { kind: 'webgpu', message: 'ready' },
          }}
        >
          <SelectionProvider>
            <EventBrowser />
            <PipelineState />
          </SelectionProvider>
        </ViewerContext.Provider>
      </ViewerLocaleContext.Provider>,
    );

    fireEvent.click(container.querySelector('[data-forgeax-work-index="1"]') as HTMLElement);
    expect(container.querySelector('[data-forgeax-shader-jump]')).not.toBeNull();
    const shaderSection = container.querySelector('[data-forgeax-shader-source]') as HTMLElement;
    const descriptor = container.querySelector('[data-forgeax-pipeline-descriptor]') as HTMLElement;
    expect(
      shaderSection.compareDocumentPosition(descriptor) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(descriptor.closest('details')).not.toBeNull();
    expect(container.querySelector('.break-all')).toBeNull();
  });

  it('computes hover texel coordinates (with contain letterboxing), reads RGBA/float values, and labels readback domain', async () => {
    expect(classifyReadbackDomain('rgba16float')).toBe('linear-hdr');
    expect(classifyReadbackDomain('depth32float')).toBe('depth-stencil');
    expect(classifyReadbackDomain('r32uint')).toBe('integer');
    expect(classifyReadbackDomain('bgra8unorm')).toBe('unorm-srgb');

    // 2x1 image letterboxed inside a 200x200 box -> content spans y=[50,150]
    expect(
      pointerToTexelCoords({
        clientX: 150,
        clientY: 100,
        rect: { left: 0, top: 0, width: 200, height: 200 },
        imageWidth: 2,
        imageHeight: 1,
        objectFitContain: true,
      }),
    ).toEqual({ x: 1, y: 0 });
    expect(
      pointerToTexelCoords({
        clientX: 10,
        clientY: 10,
        rect: { left: 0, top: 0, width: 200, height: 200 },
        imageWidth: 2,
        imageHeight: 1,
        objectFitContain: true,
      }),
    ).toBeNull();

    const rgbaBytes = new Uint8Array([10, 20, 30, 255, 200, 100, 50, 255]);
    const preview = projectTexturePreview(
      { format: 'rgba8unorm', width: 2, height: 1, bytes: rgbaBytes, aspect: 'all' },
      DEFAULT_TEXTURE_VIEW_STATE,
    );
    expect(preview).not.toBeNull();
    if (!preview) return;
    expect(readTexelSample(preview, 1, 0).rgba8).toEqual([200, 100, 50, 255]);

    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: vi.fn(),
    } as never);
    try {
      const model = makeViewerModel();
      const { container } = render(
        <ViewerLocaleContext.Provider value="en">
          <ViewerContext.Provider
            value={{
              model,
              tape: null,
              inspectWork: async () =>
                ok({
                  workIndex: 1,
                  eventIndex: 21,
                  passIndex: 1,
                  attachment: {
                    kind: 'texture' as const,
                    resourceId: 'texture:839',
                    format: 'rgba8unorm' as const,
                    width: 2,
                    height: 1,
                    bytes: rgbaBytes,
                    provenance: {
                      generation: 1,
                      resourceId: 'texture:839',
                      subresource: { mipLevel: 0, arrayLayer: 0, aspect: 'all' as const },
                    },
                  },
                }),
              readResource: async () =>
                ok({
                  kind: 'buffer',
                  resourceId: 'b',
                  bytes: new Uint8Array(),
                  provenance: { generation: 1, resourceId: 'b', subresource: null },
                }),
              capability: { kind: 'webgpu', message: 'ready' },
            }}
          >
            <SelectionProvider>
              <EventBrowser />
              <DrawCallViewer />
            </SelectionProvider>
          </ViewerContext.Provider>
        </ViewerLocaleContext.Provider>,
      );
      fireEvent.click(container.querySelector('[data-forgeax-work-index="1"]') as HTMLElement);
      await waitFor(() => {
        expect(container.querySelector('[data-forgeax-rt-canvas]')).not.toBeNull();
      });
      const canvas = container.querySelector('[data-forgeax-rt-canvas]') as HTMLCanvasElement;
      canvas.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 200,
        height: 100,
        right: 200,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const moveEvent = new MouseEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        clientX: 150,
        clientY: 50,
      });
      fireEvent(canvas, moveEvent);
      await waitFor(() => {
        expect(container.querySelector('[data-forgeax-texel-info]')?.textContent).toContain(
          '(1, 0)',
        );
        expect(container.querySelector('[data-forgeax-texel-info]')?.textContent).toContain(
          '200, 100, 50, 255',
        );
      });
      expect(
        container
          .querySelector('[data-forgeax-readback-domain]')
          ?.getAttribute('data-forgeax-readback-domain'),
      ).toContain('attachment:unorm-srgb');
      fireEvent.pointerLeave(canvas);
      await waitFor(() => {
        expect(container.querySelector('[data-forgeax-texel-info]')?.textContent).toContain(
          'first texel',
        );
      });
    } finally {
      getContext.mockRestore();
    }
  });

  it('switches to tabbed narrow workspace below 768px and renders diagnostics status pill and collapsed CLI fallback', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const { container } = render(
      <App
        locale="en"
        diagnosticsStatus={{ playRunning: true, rhiCapture: false, source: 'view-play' }}
        onLiveCapture={async () => ({
          ok: false,
          code: 'play-rhi-capture-disabled',
          hint: 'Restart Play with RHI capture.',
          canArmPlayRhi: true,
          playRunning: true,
          startCommand: 'pnpm exec forgeax dev start --rhi-capture true',
        })}
        onArmPlayRhiAndCapture={async () => ({
          ok: false,
          code: 'capture-busy',
          hint: 'Busy',
          busy: true,
        })}
      />,
    );
    expect(container.querySelector('[data-forgeax-workspace="narrow-tabs"]')).not.toBeNull();
    expect(container.querySelector('[data-forgeax-narrow-tabs]')).not.toBeNull();
    expect(
      container.querySelector('[data-forgeax-diagnostics-status="running-off"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-forgeax-compare-tape]')).not.toBeNull();

    fireEvent.click(
      container.querySelector('[data-forgeax-live-capture="rhi"]') as HTMLButtonElement,
    );
    await waitFor(() => {
      const guidance = container.querySelector('[data-forgeax-live-guidance="rhi"]');
      expect(guidance).not.toBeNull();
      expect(guidance?.querySelector('details')).not.toBeNull();
    });
  });
});
