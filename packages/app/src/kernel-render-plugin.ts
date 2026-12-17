// Unified RenderKernel App plugin and `createKernelApp` host inside the Cordis realm.
// Supports standalone Native ECS (`KernelRenderHost.create`) and dual-frontend ECS + Three.js
// convergence (`KernelRenderHost.fromRenderer(threeRenderer.getKernelSceneRenderer())`) with
// zero dependency on legacy `packages/render/src/world/*` or `packages/render-graph`.

import { createWorldContext, World } from '@forgeax/engine-ecs';
import type { Context, Plugin } from '@forgeax/engine-plugin';
import { createDebugDrawSource, type DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import type { KernelRenderHost, KernelRenderWorldOptions } from '@forgeax/engine-render/kernel';
import { err, ok, type Result } from '@forgeax/engine-types';

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    kernelRenderHost?: KernelRenderHost;
  }
}

/** Stable plugin ID for the unified RenderKernel scene host service. */
export const KERNEL_RENDER_HOST_PLUGIN_ID = 'forgeax::kernel-render-host';

export type KernelRenderHostPluginOptions =
  | {
      /** Pre-built or borrowed `KernelRenderHost` (e.g. sharing a renderer with Three.js). */
      readonly host: KernelRenderHost;
      /** Whether plugin teardown should dispose `host` (defaults to `false` for borrowed hosts). */
      readonly ownsHost?: boolean | undefined;
    }
  | {
      /** Factory constructing the owned `KernelRenderHost` when the plugin activates. */
      readonly createHost: () => KernelRenderHost;
      /** Whether plugin teardown should dispose the created host (defaults to `true`). */
      readonly ownsHost?: boolean | undefined;
    };

/**
 * Installs `ctx.kernelRenderHost` in the App Cordis realm with deterministic teardown ownership.
 */
export function kernelRenderHostPlugin(options: KernelRenderHostPluginOptions): Plugin {
  return {
    name: KERNEL_RENDER_HOST_PLUGIN_ID,
    provide: 'kernelRenderHost',
    apply(ctx) {
      const host = 'host' in options ? options.host : options.createHost();
      const ownsHost = options.ownsHost ?? !('host' in options);
      ctx.provide('kernelRenderHost', host);
      if (ownsHost) {
        ctx.effect(() => () => host.dispose(), 'render/kernel-render-host');
      }
    },
  };
}

export interface KernelAppRendererLike {
  readonly host: KernelRenderHost;
  readonly assets?: ConstructorParameters<typeof World>[0] extends { readonly assets?: infer A }
    ? A
    : unknown;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  dispose(): void;
}

export interface CreateKernelAppOptions {
  /** Pre-built `KernelRenderHost` (standalone or attached via `KernelRenderHost.fromRenderer`). */
  readonly host?: KernelRenderHost | undefined;
  /** Optional `KernelRuntimeRenderer` from `@forgeax/engine-runtime` (`createKernelRenderer`). */
  readonly renderer?: KernelAppRendererLike | undefined;
  /** Whether `app.dispose()` should dispose `host`/`renderer` (defaults to `true`). */
  readonly ownsHost?: boolean | undefined;
  /** Optional pre-existing ECS `World` (creates a fresh world wired to `renderer.assets` when omitted). */
  readonly world?: World | undefined;
  /** Default viewport width in pixels for `render()` / `step()`. */
  readonly width?: number | undefined;
  /** Default viewport height in pixels for `render()` / `step()`. */
  readonly height?: number | undefined;
  /** Automatically bind a `@forgeax/engine-render/debug-draw` `DebugDrawSource` onto `DebugDrawKernelFeature` (default `true`). */
  readonly enableDebugDraw?: boolean | undefined;
  /** Optional extra Cordis plugins installed in the App context alongside `kernelRenderHostPlugin`. */
  readonly plugins?: readonly Plugin[] | undefined;
}

export interface KernelAppRenderOptions extends Partial<KernelRenderWorldOptions> {}

export interface KernelApp {
  readonly world: World;
  readonly host: KernelRenderHost;
  readonly context: Context;
  readonly debugDraw: DebugDrawSource | undefined;
  readonly frameCount: number;
  readonly elapsedSeconds: number;
  /** Advances frame clock, executes optional update callback, and renders one frame via `KernelRenderHost`. */
  step(
    dtSeconds: number,
    options?: KernelAppRenderOptions & { readonly onUpdate?: ((dt: number) => void) | undefined },
  ): ReturnType<KernelRenderHost['renderWorld']>;
  /** Renders the current ECS `World` via `KernelRenderHost` without advancing time. */
  render(options?: KernelAppRenderOptions): ReturnType<KernelRenderHost['renderWorld']>;
  dispose(): Promise<void>;
}

/**
 * Assembles a unified RenderKernel-backed `@forgeax/engine-app` host (ECS `World` + Cordis realm +
 * `DebugDrawSource` + `KernelRenderHost`) without touching legacy `packages/render/src/world/*`.
 */
export async function createKernelApp(
  options: CreateKernelAppOptions,
): Promise<Result<KernelApp, Error>> {
  const host = options.host ?? options.renderer?.host;
  if (host === undefined) {
    return err(new Error('createKernelApp requires either `host` or `renderer`'));
  }
  const renderer = options.renderer;
  const world =
    options.world ??
    new World(
      renderer?.assets !== undefined
        ? {
            assets: renderer.assets as NonNullable<
              NonNullable<ConstructorParameters<typeof World>[0]>['assets']
            >,
          }
        : undefined,
    );
  const ownsHost = options.ownsHost ?? true;

  let debugDraw: DebugDrawSource | undefined;
  if (options.enableDebugDraw !== false) {
    debugDraw = createDebugDrawSource();
    const bindRes = host.bindOverlayLineSource(debugDraw);
    if (!bindRes.ok) {
      debugDraw.destroy();
      return err(new Error(bindRes.error.message));
    }
  }

  let context: Context;
  try {
    context = await createWorldContext(world, [
      kernelRenderHostPlugin({ host, ownsHost: ownsHost && renderer === undefined }),
      ...(options.plugins ?? []),
    ]);
  } catch (cause) {
    debugDraw?.destroy();
    if (ownsHost) {
      if (renderer !== undefined) renderer.dispose();
      else host.dispose();
    }
    return err(cause instanceof Error ? cause : new Error(String(cause)));
  }

  const defaultWidth = Math.max(1, (options.width ?? renderer?.width ?? 640) | 0);
  const defaultHeight = Math.max(1, (options.height ?? renderer?.height ?? 360) | 0);
  let frameCount = 0;
  let elapsedSeconds = 0;
  let disposed = false;

  const renderFrame = (
    renderOpts?: KernelAppRenderOptions,
    dt?: number,
  ): ReturnType<KernelRenderHost['renderWorld']> => {
    frameCount += 1;
    return host.renderWorld(world, {
      width: renderOpts?.width ?? defaultWidth,
      height: renderOpts?.height ?? defaultHeight,
      ...(renderOpts?.skybox === undefined ? {} : { skybox: renderOpts.skybox }),
      ...(renderOpts?.readbackTicketId === undefined
        ? {}
        : { readbackTicketId: renderOpts.readbackTicketId }),
      ...(renderOpts?.userData === undefined ? {} : { userData: renderOpts.userData }),
      ...(renderOpts?.extraLights === undefined ? {} : { extraLights: renderOpts.extraLights }),
      ...(renderOpts?.mrtGBuffer === undefined ? {} : { mrtGBuffer: renderOpts.mrtGBuffer }),
      ...(renderOpts?.gbufferNormalMode === undefined
        ? {}
        : { gbufferNormalMode: renderOpts.gbufferNormalMode }),
      deltaSeconds: renderOpts?.deltaSeconds ?? dt ?? 0,
      elapsedSeconds: renderOpts?.elapsedSeconds ?? elapsedSeconds,
    });
  };

  return ok({
    world,
    host,
    context,
    debugDraw,
    get frameCount() {
      return frameCount;
    },
    get elapsedSeconds() {
      return elapsedSeconds;
    },
    step(dtSeconds, stepOpts) {
      const dt = Math.max(0, dtSeconds);
      elapsedSeconds += dt;
      stepOpts?.onUpdate?.(dt);
      return renderFrame(stepOpts, dt);
    },
    render(renderOpts) {
      return renderFrame(renderOpts, 0);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      debugDraw?.destroy();
      await context.fiber.dispose();
      if (ownsHost && renderer !== undefined) {
        renderer.dispose();
      }
    },
  });
}
