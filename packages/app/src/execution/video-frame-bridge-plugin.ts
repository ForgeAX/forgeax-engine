import {
  createVideoFrameEndpoint,
  installWorkerVideoSourceProvider,
  VIDEO_SOURCE_PROVIDER_KEY,
  type VideoFrameEndpoint,
} from '@forgeax/engine-assets-runtime';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';

/** Lazily wraps a Worker `videoPort`; one endpoint serves every realm of this Worker. */
const endpoints = new WeakMap<MessagePort, VideoFrameEndpoint>();

export function closeVideoFrameEndpoints(port: MessagePort): void {
  const endpoint = endpoints.get(port);
  if (endpoint === undefined) return;
  endpoints.delete(port);
  endpoint.close();
}

/**
 * Feed page-owned `<video>` frames into VideoAsset materials. A realm without
 * WebCodecs `VideoFrame` keeps no provider and reports why once.
 */
export function videoFrameBridgePlugin(port: MessagePort): Plugin {
  return definePlugin(
    {
      id: 'forgeax:video-frame-bridge',
      displayName: 'Video Frame Bridge',
      realm: 'world',
      tier: 'domain',
      capabilities: ['workers'],
      origin: 'engine',
      summary: 'Bridges page-owned HTMLVideoElement frames into worker VideoAsset materials.',
    },
    {
      name: 'video-frame-bridge',
      inject: ['world'],
      apply(ctx) {
        ctx.effect(() => {
          if (ctx.world.hasResource(VIDEO_SOURCE_PROVIDER_KEY)) return () => {};
          let endpoint = endpoints.get(port);
          if (endpoint === undefined) {
            endpoint = createVideoFrameEndpoint(port);
            endpoints.set(port, endpoint);
          }
          const installed = installWorkerVideoSourceProvider(ctx.world, endpoint);
          if (!installed.ok) {
            console.warn(`[forgeax] ${installed.error.code}: ${installed.error.hint}`);
            return () => {};
          }
          const provider = installed.value;
          return () => provider.dispose();
        }, 'execution/video-frame-bridge');
      },
    },
  );
}
