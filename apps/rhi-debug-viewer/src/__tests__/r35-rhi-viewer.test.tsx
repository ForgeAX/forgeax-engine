import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRhiDebugError } from '@forgeax/engine-rhi-debug';
import { err } from '@forgeax/engine-types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, ViewerPanels } from '../App';
import { ViewerLocaleContext } from '../i18n';
import { SelectionProvider } from '../selection-context';
import { ViewerContext } from '../viewer-context';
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

function modelWithMixedBindings(): ViewerModel {
  return {
    commands: [
      {
        eventIndex: 0,
        passIndex: 0,
        kind: 'beginRenderPass',
        category: 'pass',
        isWork: false,
        params: { desc: { label: 'standard-shadow-csm-0' } },
        group: [],
      },
      {
        eventIndex: 1,
        passIndex: 0,
        kind: 'drawIndexed',
        category: 'work',
        isWork: true,
        params: { indexCount: 36, instanceCount: 1 },
        group: [],
      },
    ],
    resources: [
      {
        resourceId: 'buffer:2992',
        kind: 'buffer',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { size: 2048, usage: 132, label: 'view-ring' },
        consumers: [{ eventIndex: 1, workIndex: 0, access: 'read' }],
        lifecycle: {
          state: 'live',
          byteEstimate: { status: 'known', bytes: 2048, basis: 'buffer-descriptor' },
        },
      },
      {
        resourceId: 'texture:24',
        kind: 'texture',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { size: { width: 4, height: 4 }, format: 'rgba8unorm', usage: 4 },
        consumers: [],
        lifecycle: {
          state: 'live',
          byteEstimate: { status: 'known', bytes: 64, basis: 'texture-tight-layout' },
        },
      },
      {
        resourceId: 'textureView:25',
        kind: 'texture-view',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { sourceHandleId: 'texture:24' },
        consumers: [{ eventIndex: 1, workIndex: 0, access: 'read' }],
        lifecycle: { state: 'live', byteEstimate: null },
      },
      {
        resourceId: 'sampler:36',
        kind: 'sampler',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { magFilter: 'linear' },
        consumers: [{ eventIndex: 1, workIndex: 0, access: 'read' }],
        lifecycle: { state: 'live', byteEstimate: null },
      },
      {
        resourceId: 'texture:694',
        kind: 'texture',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { size: { width: 128, height: 128 }, format: 'depth32float', usage: 20 },
        consumers: [{ eventIndex: 1, workIndex: 0, access: 'write' }],
        lifecycle: {
          state: 'live',
          byteEstimate: { status: 'known', bytes: 65536, basis: 'texture-tight-layout' },
        },
      },
      {
        resourceId: 'textureView:402064',
        kind: 'texture-view',
        origin: 'bootstrap',
        createEventIndex: null,
        destroyEventIndex: null,
        descriptor: { sourceHandleId: 'texture:694' },
        consumers: [{ eventIndex: 1, workIndex: 0, access: 'write' }],
        lifecycle: { state: 'live', byteEstimate: null },
      },
    ],
    resourceLifecycle: makeEmptyResourceLifecycle(),
    unseededResources: [],
    works: [
      {
        workIndex: 0,
        eventIndex: 1,
        passIndex: 0,
        kind: 'drawIndexed',
        commandIndex: 1,
        drawCall: { indexCount: 36, instanceCount: 1 },
        pipeline: {
          status: 'available',
          pipelineHandleId: 'renderPipeline:852',
          kind: 'render',
          descriptor: { topology: 'triangle-list' },
          shaders: [],
        },
        bindings: [
          {
            groupIndex: 0,
            binding: 0,
            bindGroupId: 'bindGroup:2993',
            resourceId: 'buffer:2992',
            resourceKind: 'buffer',
            bufferOffset: 0,
            bufferSize: 2048,
            dynamicOffset: 2048,
            access: 'read',
          },
          {
            groupIndex: 2,
            binding: 2,
            bindGroupId: 'bindGroup:402062',
            resourceId: 'textureView:25',
            resourceKind: 'textureView',
            bufferOffset: null,
            bufferSize: null,
            dynamicOffset: null,
            access: 'read',
          },
          {
            groupIndex: 2,
            binding: 3,
            bindGroupId: 'bindGroup:402062',
            resourceId: 'sampler:36',
            resourceKind: 'sampler',
            bufferOffset: null,
            bufferSize: null,
            dynamicOffset: null,
            access: 'read',
          },
        ],
        vertexBuffers: [],
        indexBuffer: null,
        attachments: {
          colorViewHandleIds: [],
          colorResolveViewHandleIds: [],
          colorDepthSlices: [],
          depthStencilViewHandleId: 'textureView:402064',
        },
      },
    ],
    passes: [
      {
        passIndex: 0,
        kind: 'render',
        beginEventIndex: 0,
        endEventIndex: 2,
        workIndices: [0],
        commandIndices: [0, 1],
        colorAttachmentViewHandleIds: [],
        colorAttachmentResolveViewHandleIds: [],
        colorAttachmentDepthSlices: [],
        depthStencilViewHandleId: 'textureView:402064',
      },
    ],
    events: [],
  };
}

describe('R3.5 RHI Debug Viewer fixes', () => {
  afterEach(cleanup);

  it('wraps long replay-event-failed JSON details without horizontal clipping', async () => {
    const model = modelWithMixedBindings();
    const replayError = createRhiDebugError('replay-event-failed', {
      eventIndex: -638,
      kind: 'createTextureView',
      stage: 'lookup',
      cause: 'resource texture:702 is not a texture',
    });
    const inspectWork = vi.fn(async () => err(replayError));
    const readResource = vi.fn(async () => err(replayError));

    const { container } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerContext.Provider
          value={{
            model,
            tape: null,
            inspectWork,
            readResource,
            capability: { kind: 'webgpu', message: 'ready' },
          }}
        >
          <SelectionProvider>
            <ViewerPanels model={model} inspectWork={inspectWork} readResource={readResource} />
          </SelectionProvider>
        </ViewerContext.Provider>
      </ViewerLocaleContext.Provider>,
    );

    fireEvent.click(container.querySelector('[data-forgeax-work-index="0"]') as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector('[data-forgeax-readback-detail]')).not.toBeNull();
    });
    const detailNode = container.querySelector('[data-forgeax-readback-detail]') as HTMLElement;
    expect(detailNode.className).toContain('forgeax-error-detail');
    expect(detailNode.textContent).toContain('resource texture:702 is not a texture');

    const globalsCss = readFileSync(resolve(import.meta.dirname, '../styles/globals.css'), 'utf8');
    expect(globalsCss).toMatch(
      /\.forgeax-error-detail\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/s,
    );
  });

  it('shows explicit Inspect buttons consistently for buffer, sampler, and textureView bindings', async () => {
    const model = modelWithMixedBindings();
    const { container } = render(
      <ViewerLocaleContext.Provider value="en">
        <ViewerPanels model={model} />
      </ViewerLocaleContext.Provider>,
    );
    fireEvent.click(container.querySelector('[data-forgeax-work-index="0"]') as HTMLElement);

    const bufferInspect = container.querySelector(
      '[data-forgeax-binding-inspect="buffer:2992"]',
    ) as HTMLButtonElement | null;
    const textureInspect = container.querySelector(
      '[data-forgeax-binding-inspect="textureView:25"]',
    ) as HTMLButtonElement | null;
    const samplerInspect = container.querySelector(
      '[data-forgeax-binding-inspect="sampler:36"]',
    ) as HTMLButtonElement | null;

    expect(bufferInspect).not.toBeNull();
    expect(textureInspect).not.toBeNull();
    expect(samplerInspect).not.toBeNull();

    fireEvent.click(bufferInspect as HTMLButtonElement);
    await waitFor(() => {
      const selected = container.querySelector(
        '[data-forgeax-resource-row="buffer:2992"][data-forgeax-selected="true"]',
      );
      expect(selected).not.toBeNull();
    });
  });

  it('omits dev-start instructions when live RHI capture reports a concurrent busy operation', async () => {
    const onLiveCapture = vi.fn(async () => ({
      ok: false as const,
      code: 'live-eval-running',
      hint: 'Live CPU profile capture is currently running; wait for it to finish and retry.',
      busy: true,
    }));
    const { container } = render(<App locale="en" onLiveCapture={onLiveCapture} />);
    fireEvent.click(screen.getByRole('button', { name: /capture live frame/i }));

    await waitFor(() => {
      const banner = container.querySelector('[data-forgeax-live-guidance="rhi"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('live-eval-running');
      expect(banner?.textContent).not.toContain('dev start');
      expect(banner?.querySelector('.forgeax-inline-command')).toBeNull();
    });
  });
});
