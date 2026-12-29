import type { Plugin } from '@forgeax/engine-plugin/core';
import { definePlugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';
import {
  createToolPreviewHost,
  replayToolPreviewCapture,
  type ToolPreviewHost,
  type ToolPreviewHostOptions,
  toolPreviewSubjectDrawn,
} from './bootstrap';
import { fitToolPreviewCameraToAabb } from './framing';
import { createToolPreviewRecipe } from './recipe';

export const TOOL_PREVIEW_PLUGIN_ID = 'forgeax.app.tool-preview';

const TOOL_PREVIEW_DESCRIPTOR: PluginDescriptor = {
  id: TOOL_PREVIEW_PLUGIN_ID,
  displayName: 'Tool Preview',
  realm: 'host',
  tier: 'domain',
  capabilities: ['webgpu'],
  origin: 'engine',
  summary: 'Host-side WebGPU tool preview capture, camera framing, and tape replay service.',
};

export interface ToolPreviewService {
  readonly createHost: typeof createToolPreviewHost;
  readonly createRecipe: typeof createToolPreviewRecipe;
  readonly replayCapture: typeof replayToolPreviewCapture;
  readonly fitCameraToAabb: typeof fitToolPreviewCameraToAabb;
  readonly subjectDrawn: typeof toolPreviewSubjectDrawn;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    toolPreview?: ToolPreviewService;
  }
}

function makeToolPreviewPlugin(): Plugin {
  return definePlugin(TOOL_PREVIEW_DESCRIPTOR, {
    name: TOOL_PREVIEW_PLUGIN_ID,
    provide: 'toolPreview',
    apply(ctx) {
      const liveHosts = new Set<ToolPreviewHost>();
      const service: ToolPreviewService = {
        async createHost(options: ToolPreviewHostOptions) {
          const result = await createToolPreviewHost(options);
          if (result.ok) {
            const host = result.value;
            liveHosts.add(host);
            const originalDispose = host.dispose.bind(host);
            Object.assign(host, {
              async dispose() {
                liveHosts.delete(host);
                return originalDispose();
              },
            });
          }
          return result;
        },
        createRecipe: createToolPreviewRecipe,
        replayCapture: replayToolPreviewCapture,
        fitCameraToAabb: fitToolPreviewCameraToAabb,
        subjectDrawn: toolPreviewSubjectDrawn,
      };
      ctx.provide('toolPreview', service);
      ctx.effect(
        () => () => {
          const pending = [...liveHosts];
          liveHosts.clear();
          return Promise.all(pending.map((host) => host.dispose())).then(() => undefined);
        },
        'forgeax/tool-preview-hosts',
      );
    },
  });
}

/** Provides the opt-in Host tool-preview capture/replay service with Fiber-scoped host cleanup. */
export const toolPreviewPlugin: () => Plugin = /*#__PURE__*/ definePlugin(
  TOOL_PREVIEW_DESCRIPTOR,
  makeToolPreviewPlugin,
);
