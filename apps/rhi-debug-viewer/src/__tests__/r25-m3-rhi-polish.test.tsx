import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ok } from '@forgeax/engine-types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, ViewerPanels } from '../App';
import { EventBrowser, passSemanticLabel } from '../components/EventBrowser';
import { DrawCallViewer } from '../components/TextureViewer';
import { ViewerLocaleContext } from '../i18n';
import { SelectionProvider } from '../selection-context';
import { ViewerContext, type ViewerGpuTimingState } from '../viewer-context';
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

function modelWithNamedPassAndBindings(): ViewerModel {
  const resources: ViewerModel['resources'] = Array.from({ length: 40 }, (_, index) => ({
    resourceId: `buffer:${2960 + index}`,
    kind: 'buffer',
    origin: 'bootstrap',
    createEventIndex: null,
    destroyEventIndex: null,
    descriptor: { size: 2048, usage: 132, label: `uniform-${2960 + index}` },
    consumers:
      2960 + index === 2993 ? [{ eventIndex: 6, workIndex: 0, access: 'read' as const }] : [],
    lifecycle: {
      state: 'live',
      byteEstimate: { status: 'known', bytes: 2048, basis: 'buffer-descriptor' },
    },
  }));
  return {
    commands: [
      {
        eventIndex: 5,
        passIndex: 5,
        kind: 'beginRenderPass',
        category: 'pass',
        isWork: false,
        params: { desc: { label: 'standard-forward-opaque' } },
        group: [],
      },
      {
        eventIndex: 6,
        passIndex: 5,
        kind: 'drawIndexed',
        category: 'work',
        isWork: true,
        params: { indexCount: 468, instanceCount: 1 },
        group: ['opaque'],
      },
    ],
    resources,
    resourceLifecycle: makeEmptyResourceLifecycle(),
    unseededResources: [],
    works: [
      {
        workIndex: 0,
        eventIndex: 6,
        passIndex: 5,
        kind: 'drawIndexed',
        commandIndex: 1,
        drawCall: { indexCount: 468, instanceCount: 1 },
        pipeline: {
          status: 'available',
          pipelineHandleId: 'pipeline:opaque',
          kind: 'render',
          descriptor: { topology: 'triangle-list' },
          shaders: [],
        },
        bindings: [
          {
            groupIndex: 0,
            binding: 0,
            bindGroupId: 'bindGroup:2994',
            resourceId: 'buffer:2993',
            resourceKind: 'buffer',
            bufferOffset: 0,
            bufferSize: 2048,
            dynamicOffset: 2048,
            access: 'read',
          },
        ],
        vertexBuffers: [],
        indexBuffer: null,
        attachments: null,
      },
    ],
    passes: [
      {
        passIndex: 5,
        kind: 'render',
        beginEventIndex: 5,
        endEventIndex: 7,
        workIndices: [0],
        commandIndices: [0, 1],
        colorAttachmentViewHandleIds: [],
        colorAttachmentResolveViewHandleIds: [],
        colorAttachmentDepthSlices: [],
        depthStencilViewHandleId: null,
      },
      {
        passIndex: 6,
        kind: 'compute',
        beginEventIndex: 8,
        endEventIndex: 9,
        workIndices: [],
        commandIndices: [],
        colorAttachmentViewHandleIds: [],
        colorAttachmentResolveViewHandleIds: [],
        colorAttachmentDepthSlices: [],
        depthStencilViewHandleId: null,
      },
    ],
    events: [],
  };
}

describe('R2.5 M3 Item 6 — RHI Debug high-leverage polish', () => {
  afterEach(cleanup);

  it('displays pass semantic labels alongside pass index and falls back cleanly when unnamed', () => {
    const model = modelWithNamedPassAndBindings();
    const [pass5Model, pass6Model] = model.passes;
    expect(pass5Model).toBeDefined();
    expect(pass6Model).toBeDefined();
    if (!pass5Model || !pass6Model) return;
    expect(passSemanticLabel(pass5Model, model.commands, model.events)).toBe(
      'standard-forward-opaque',
    );
    expect(passSemanticLabel(pass6Model, model.commands, model.events)).toBeNull();

    const { container } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerPanels model={model} />
      </ViewerLocaleContext.Provider>,
    );
    const pass5 = container.querySelector('[data-forgeax-pass="5"]');
    expect(pass5?.textContent).toContain('Render pass #5');
    expect(pass5?.textContent).toContain('standard-forward-opaque');
    expect(pass5?.getAttribute('data-forgeax-pass-label')).toBe('standard-forward-opaque');

    const pass6 = container.querySelector('[data-forgeax-pass="6"]');
    expect(pass6?.textContent).toContain('Compute pass #6');
    expect(pass6?.getAttribute('data-forgeax-pass-label')).toBeNull();
  });

  it('clears mismatching resource filter and highlights/scrolls to clicked binding resource', async () => {
    const model = modelWithNamedPassAndBindings();
    const { container } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerPanels model={model} />
      </ViewerLocaleContext.Provider>,
    );
    fireEvent.click(container.querySelector('[data-forgeax-work-index="0"]') as HTMLElement);
    const filter = container.querySelector(
      '[data-forgeax-resource-inspector] input',
    ) as HTMLInputElement;
    fireEvent.change(filter, { target: { value: 'buffer:2960' } });
    expect(container.querySelector('[data-forgeax-resource-row="buffer:2993"]')).toBeNull();

    const bindingButton = container.querySelector(
      '[data-forgeax-binding="0:0"] button',
    ) as HTMLButtonElement;
    fireEvent.click(bindingButton);

    await waitFor(() => {
      const targetRow = container.querySelector('[data-forgeax-resource-row="buffer:2993"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow?.getAttribute('data-forgeax-selected')).toBe('true');
      expect(filter.value).toBe('');
    });
    expect(container.querySelector('[data-forgeax-resource-details="buffer:2993"]')).not.toBeNull();
  });

  it('shows staged live capture status feedback while capturing before tape arrives', async () => {
    let resolveCapture!: (value: { ok: false; code: string; hint: string }) => void;
    const onLiveCapture = vi.fn(
      () =>
        new Promise<{ ok: false; code: string; hint: string }>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    const { container } = render(<App locale="en" onLiveCapture={onLiveCapture} />);
    const captureBtn = screen.getByRole('button', { name: /capture live frame/i });
    fireEvent.click(captureBtn);

    await waitFor(() => {
      const stage = container.querySelector('[data-forgeax-live-capture-stage="capturing"]');
      expect(stage).not.toBeNull();
    });
    resolveCapture({ ok: false, code: 'live-not-running', hint: 'Start dev session' });
    await waitFor(() => {
      expect(container.querySelector('[data-forgeax-live-guidance="rhi"]')).not.toBeNull();
    });
  });

  it('keeps the .h-screen host hook while bounding .rhi-viewer.h-screen to container height', () => {
    const { container } = render(<App locale="en" />);
    const viewer = container.querySelector('.rhi-viewer');
    expect(viewer).not.toBeNull();
    expect(viewer?.className).toContain('h-screen');
    const globalsCss = readFileSync(resolve(import.meta.dirname, '../styles/globals.css'), 'utf8');
    expect(globalsCss).toMatch(
      /\.rhi-viewer\.h-screen\s*\{[^}]*height:\s*100%;[^}]*max-height:\s*100%;/s,
    );
  });

  it('surfaces GPU timing errors in EventBrowser while preserving DrawCallViewer canvas pixels', async () => {
    const model = modelWithNamedPassAndBindings();
    const putImageData = vi.fn();
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData,
    } as never);

    const inspectWork = vi.fn(async () =>
      ok({
        workIndex: 0,
        eventIndex: 6,
        passIndex: 5,
        attachment: {
          kind: 'texture' as const,
          resourceId: 'texture:1',
          format: 'rgba8unorm' as const,
          width: 2,
          height: 2,
          bytes: new Uint8Array(16).fill(255),
          provenance: {
            generation: 1,
            resourceId: 'texture:1',
            subresource: { mipLevel: 0, arrayLayer: 0, aspect: 'all' as const },
          },
        },
      }),
    );
    const readResource = vi.fn(async () =>
      ok({
        kind: 'buffer' as const,
        resourceId: 'buffer:2993',
        bytes: new Uint8Array(4),
        provenance: { generation: 1, resourceId: 'buffer:2993', subresource: null },
      }),
    );
    const measureGpuTiming = vi.fn();
    const renderWithTiming = (gpuTiming: ViewerGpuTimingState) => (
      <ViewerLocaleContext.Provider value="en">
        <ViewerContext.Provider
          value={{
            model,
            tape: null,
            inspectWork,
            readResource,
            capability: { kind: 'webgpu', message: 'ready' },
            gpuTiming,
            measureGpuTiming,
          }}
        >
          <SelectionProvider>
            <EventBrowser />
            <DrawCallViewer />
          </SelectionProvider>
        </ViewerContext.Provider>
      </ViewerLocaleContext.Provider>
    );

    try {
      const { container, rerender } = render(
        renderWithTiming({
          status: 'idle',
          tapeHasTimestamps: false,
          timing: null,
          error: null,
        }),
      );
      fireEvent.click(container.querySelector('[data-forgeax-work-index="0"]') as HTMLElement);
      await waitFor(() => {
        expect(container.querySelector('[data-forgeax-rt-canvas]')).not.toBeNull();
      });
      const initialPaints = putImageData.mock.calls.length;
      expect(initialPaints).toBeGreaterThan(0);

      rerender(
        renderWithTiming({
          status: 'error',
          tapeHasTimestamps: false,
          timing: null,
          error: 'Metal command buffer discarded',
        }),
      );
      expect(container.querySelector('[data-forgeax-frame-gpu-timing="error"]')).not.toBeNull();
      expect(container.querySelector('[data-forgeax-rt-canvas]')).not.toBeNull();
      expect(putImageData.mock.calls.length).toBeGreaterThan(initialPaints);
    } finally {
      getContext.mockRestore();
    }
  });
});
