import type { Plugin } from '@forgeax/engine-plugin/core';
import { definePlugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';
import {
  createEngineWorkspaceRuntime,
  type EngineWorkspaceProvider,
  type EngineWorkspaceRuntime,
} from './workspace';

export const WORKSPACE_PLUGIN_ID = 'forgeax.app.workspace';

const WORKSPACE_DESCRIPTOR: PluginDescriptor = {
  id: WORKSPACE_PLUGIN_ID,
  displayName: 'Engine Workspace',
  realm: 'host',
  tier: 'domain',
  origin: 'engine',
  summary: 'Host-side workspace runtime for project sessions, targets, and previews.',
};

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    engineWorkspace: EngineWorkspaceRuntime;
  }
}

function makeWorkspacePlugin(provider: EngineWorkspaceProvider): Plugin {
  return definePlugin(WORKSPACE_DESCRIPTOR, {
    name: WORKSPACE_PLUGIN_ID,
    provide: 'engineWorkspace',
    apply(ctx) {
      const runtime = createEngineWorkspaceRuntime(provider);
      ctx.provide('engineWorkspace', runtime);
      ctx.effect(() => () => runtime.dispose(), 'forgeax/engine-workspace-runtime');
    },
  });
}

/** Provides an `EngineWorkspaceRuntime` backed by `provider`, disposing it with its Fiber. */
export const workspacePlugin: (provider: EngineWorkspaceProvider) => Plugin =
  /*#__PURE__*/ definePlugin(WORKSPACE_DESCRIPTOR, makeWorkspacePlugin);
