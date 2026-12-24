import type { RuntimePackContent } from '@forgeax/engine-import';
import {
  attachBrowserInputBackend,
  type CanvasInputBoundary,
  createCanvasInputBoundary,
} from '@forgeax/engine-input';
import { decodePackData } from '@forgeax/engine-pack/runtime';
import { type Context, type Fiber, joinPluginFiber, type Plugin } from '@forgeax/engine-plugin';
import {
  defaultViewportOutputInspection,
  isViewportOutputMode,
  type ViewportOutputMode,
} from '@forgeax/engine-render';
import {
  type BrowserFrameCompleted,
  FORGEAX_FRAME_COMPLETED_EVENT,
  subscribeBrowserFrameSubmitted,
} from './browser-frame-signal';
import { syncCanvasDrawingBuffer } from './canvas-sizing';
import type { App } from './types';
import {
  createEngineWorkspaceAppPreview,
  createEngineWorkspaceAppTarget,
  ENGINE_WORKSPACE_COMMAND_TOPIC,
  type EngineWorkspaceAppTargetOptions,
  type EngineWorkspaceAsset,
  type EngineWorkspaceCameraInput,
  EngineWorkspaceError,
  type EngineWorkspacePreview,
  type EngineWorkspacePreviewDisplayOptions,
  type EngineWorkspaceProject,
  type EngineWorkspaceResourcePreviewOwner,
  type EngineWorkspaceTarget,
  engineWorkspaceResultService,
  inspectEngineWorkspaceAsset,
  projectEngineWorkspaceAssets,
  requireWorkspaceCapability,
  workspaceHintText,
} from './workspace';
import type { WorkspaceAssetFieldWrite } from './workspace-asset-authoring';
import { bindWorkspaceCameraEvents } from './workspace-camera-events';
import type { EngineWorkspaceAssistanceIntent } from './workspace-editor-assistance';
import type { MaterialPreviewMesh } from './workspace-material-preview';
import {
  disposeWorkspacePluginFiber,
  type EngineWorkspaceRuntimePackRequest,
  executeWorkspaceRuntimePack,
  releaseWorkspacePlugins,
} from './workspace-runtime-pack';
import type {
  OpenWorkspaceScenePreview,
  ScenePreviewLightingUpdate,
} from './workspace-scene-preview';
import {
  type EngineWorkspacePickGranularity,
  engineWorkspaceTargetToolsPlugin,
  workspacePickRequest,
} from './workspace-target-tools';

export interface EngineWorkspaceBrowserOptions {
  readonly input?: CanvasInputBoundary;
  /** Registered game reads from this native Play generation. */
  readonly gameReads?: () => Iterable<import('./game-context').GameReadDef>;
  readonly app: App;
  readonly surface?: HTMLElement;
  readonly initialAsset?: EngineWorkspaceAsset;
  readonly createPreviewApp?: (input: {
    context: Context;
    canvas: HTMLCanvasElement;
    asset: EngineWorkspaceAsset;
    targetId: string;
  }) => Promise<App>;
  readonly canvas: HTMLCanvasElement;
  readonly project: EngineWorkspaceProject;
  readonly target: EngineWorkspaceTarget;
  readonly transport: {
    request(service: string, payload: unknown): Promise<unknown>;
    subscribe(topic: string, listener: (value: unknown) => void): () => void;
    onDisconnect?(listener: () => void): () => void;
  };
  readonly openResourcePreview?: (
    input: Parameters<
      NonNullable<Parameters<typeof createEngineWorkspaceAppPreview>[0]['openResourcePreview']>
    >[0] & { canvas: HTMLCanvasElement },
  ) => Promise<EngineWorkspaceResourcePreviewOwner>;
  readonly openScenePreview?: OpenWorkspaceScenePreview;
}

type CommandInput = EngineWorkspaceCameraInput & {
  readonly intent?: EngineWorkspaceAssistanceIntent;
  readonly frameId?: number;
  readonly deviceGeneration?: number;
  readonly viewIdentity?: string;
  readonly preparation?: number;
  readonly fields?: readonly WorkspaceAssetFieldWrite[];
  readonly fieldWrite?: WorkspaceAssetFieldWrite;
  readonly content?: RuntimePackContent;
  readonly guid?: string;
  readonly worldId?: string;
  readonly request?: EngineWorkspaceRuntimePackRequest;
  readonly mode?: 'player' | 'observer' | ViewportOutputMode;
  readonly x?: number;
  readonly y?: number;
  readonly granularity?: EngineWorkspacePickGranularity;
  readonly previewOwner?: string;
  readonly options?: unknown;
  readonly previewTargetId?: string;
  readonly asset?: EngineWorkspaceAsset;
  readonly width?: number;
  readonly height?: number;
  readonly entityId?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly revision?: number;
  readonly display?: EngineWorkspacePreviewDisplayOptions;
  readonly lighting?: ScenePreviewLightingUpdate;
  readonly uvChannel?: number;
  readonly mesh?: MaterialPreviewMesh;
  readonly yaw?: number;
  readonly pitch?: number;
};
type ExecuteInput = CommandInput & { readonly signal: AbortSignal };
interface Command {
  readonly kind: 'command' | 'cancel';
  readonly id: string;
  readonly sessionId: string;
  readonly operation: string;
  readonly input: CommandInput;
}

const ISOLATED_CHILD_SERVICES = [
  'world',
  'renderer',
  'assets',
  'levels',
  'pluginPrograms',
  'runtimePacks',
  'input',
  'renderFeatureHost',
  'audio',
  'physics',
  'engineWorkspaceTargetTools',
  'engineWorkspacePresentation',
] as const;

const READ_ONLY_OPERATIONS = new Set([
  'describe',
  'scene.tree.get',
  'entity.inspect',
  'preview.texture.get',
  'preview.material.get',
  'camera.get',
  'preview.display.get',
  'preview.lighting.get',
  'target.pick',
  'viewport.output.get',
]);

function workspaceCommandFailure(cause: unknown): EngineWorkspaceError {
  if (cause instanceof EngineWorkspaceError) return cause;
  if (cause !== null && typeof cause === 'object') {
    const value = cause as Record<string, unknown>;
    const code = typeof value.code === 'string' ? value.code : 'engine-workspace-browser-failure';
    const expected =
      typeof value.expected === 'string' ? value.expected : 'The workspace command to complete';
    const hint =
      typeof value.hint === 'string'
        ? value.hint
        : typeof value.message === 'string'
          ? value.message
          : `Inspect the structured ${code} failure details.`;
    const detail =
      value.detail !== null && typeof value.detail === 'object'
        ? (value.detail as Readonly<Record<string, unknown>>)
        : {};
    return new EngineWorkspaceError(code, expected, hint, detail);
  }
  return new EngineWorkspaceError(
    'engine-workspace-browser-failure',
    'The workspace command to complete',
    String(cause),
  );
}

function readPreviewRhiWindow(canvas: HTMLCanvasElement, targetId: string, worldIdentity: string) {
  const encoded = canvas.dataset?.forgeaxPreviewRhiWindow;
  if (encoded === undefined || encoded.length > 65_536) return undefined;
  try {
    const parsed = JSON.parse(encoded) as { targetId?: unknown; worldIdentity?: unknown } | null;
    return parsed?.targetId === targetId && parsed.worldIdentity === worldIdentity
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function pickSummaryError(error: { code: string; expected: string; hint: string } | undefined) {
  return error === undefined
    ? undefined
    : { code: error.code, expected: error.expected, hint: error.hint };
}

function captureTimeoutDetail(
  app: App,
  canvas: HTMLCanvasElement,
  targetId: string,
  state: {
    frameFloor: number;
    submittedFrame: number;
    readyCompletedFrame: number;
    presented: boolean;
    errors: readonly unknown[];
  },
) {
  const ins = app.renderer.inspect();
  const rhiCapture = readPreviewRhiWindow(canvas, targetId, app.world.identity);
  return {
    ...(rhiCapture === undefined ? {} : { rhiCapture }),
    targetId,
    worldIdentity: app.world.identity,
    ...state,
    extent: { width: canvas.width, height: canvas.height },
    renderer: {
      state: ins.state,
      surface: ins.surface,
      frame: ins.frame,
      environment: ins.environment,
      recovery: ins.recovery,
      iblBinding: ins.iblBinding,
      featureGraph: ins.featureGraph,
      meshMaterialBindings: ins.meshMaterialBindings?.map(
        ({ worldIdentity, entityKey, bindings, diagnostics, residency }) => ({
          worldIdentity,
          entityKey,
          bindings,
          diagnostics: diagnostics.map(({ code, slotIndex, handle }) => ({
            code,
            slotIndex,
            handle,
          })),
          residency: residency.map(({ readiness, samplers, textures, preparationFailure }) => ({
            readiness,
            samplers,
            textures,
            preparationFailure: pickSummaryError(preparationFailure),
          })),
        }),
      ),
      featureDiagnostics: ins.featureDiagnostics?.map(({ identity, status, latestError }) => ({
        identity,
        status,
        latestError: pickSummaryError(latestError),
      })),
    },
    execution: app.execution.report(),
    errors: state.errors.slice(),
  };
}

function requireEntityId(input: ExecuteInput): string {
  if (typeof input.entityId !== 'string') throw new TypeError('An entity reference is required');
  return input.entityId;
}

/** Owns browser command handling and tools; borrows the existing App and Host. */
const workspaceBrowserCommandsPlugin: Plugin.Object<EngineWorkspaceBrowserOptions> = {
  name: 'forgeax:workspace-browser-commands',
  inject: ['world', 'engineWorkspaceTargetTools'],
  provide: ['engineWorkspacePresentation'],
  async apply(ctx, options) {
    const { app, canvas, target, project, transport, openResourcePreview } = options;
    if (app.world !== ctx.world) throw new Error('Workspace tools require the actual App World');
    const targetTools = ctx.engineWorkspaceTargetTools;
    if (!targetTools) throw new Error('Workspace target tools are unavailable');

    const children = new Map<
      string,
      { dispose: () => Promise<void>; surface: HTMLElement; context: Context }
    >();
    let preview: EngineWorkspacePreview | undefined;
    let disposed = false;
    let workspaceClosed = false;
    let previewOwner: string | undefined;
    let started = false;
    let presented = true;
    let failure: EngineWorkspaceError | undefined;
    let queue = Promise.resolve();
    let unsubscribe = () => {};
    let removeCameraEvents: (() => Promise<void>) | undefined;
    const pending = new Map<string, { controller: AbortController; completion: Promise<void> }>();
    const errors: unknown[] = [];
    let submittedFrame = 0;
    let readyCompleted: BrowserFrameCompleted | undefined;
    let frameFloor = 0;

    if (options.surface)
      ctx.provide('engineWorkspacePresentation', {
        resolveTarget: (targetId) => {
          if (disposed || workspaceClosed) return undefined;
          if (targetId === target.targetId) return preview;
          return children
            .get(targetId)
            ?.context.get('engineWorkspacePresentation', false)
            ?.resolveTarget?.(targetId);
        },
        createSurface: (input) =>
          input?.target?.targetId && input.target.targetId !== target.targetId
            ? children.get(input.target.targetId)?.surface
            : options.surface,
      });
    if (!options.input && app.input?.setInputAllowed)
      ctx.effect(() => {
        app.input?.setInputAllowed?.(false);
        return () => app.input?.setInputAllowed?.(true);
      });
    const onDisconnect = transport.onDisconnect?.bind(transport);
    if (onDisconnect)
      ctx.effect(() =>
        onDisconnect(() => {
          workspaceClosed = true;
          for (const { controller } of pending.values()) controller.abort();
          void releaseWorkspacePlugins(ctx).catch((cause) => {
            failure = workspaceCommandFailure(cause);
          });
        }),
      );
    if (typeof canvas.addEventListener === 'function')
      ctx.effect(() => {
        const removeSubmitted = subscribeBrowserFrameSubmitted(canvas, (frame) => {
          submittedFrame = frame.frameId;
        });
        const completed = (event: Event) => {
          const frame = (event as CustomEvent<BrowserFrameCompleted>).detail;
          if (frame.presentation === 'ready' && frame.frameId > (readyCompleted?.frameId ?? 0))
            readyCompleted = frame;
        };
        canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, completed);
        return () => {
          removeSubmitted();
          canvas.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, completed);
        };
      });
    if (!options.input && typeof IntersectionObserver === 'function')
      ctx.effect(() => {
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry || disposed) return;
          presented = entry.isIntersecting;
          if (!started || !preview || failure) return;
          (presented ? app.resume() : app.pause()).unwrap();
        });
        observer.observe(canvas);
        return () => observer.disconnect();
      });

    const assertAvailable = () => {
      if (disposed || workspaceClosed)
        throw new EngineWorkspaceError(
          'engine-workspace-session-closed',
          'The workspace plugin must remain active',
        );
      if (failure) throw failure;
    };
    const closePreview = async () => {
      if (started) app.pause().unwrap();
      const old = preview;
      await old?.close?.({ targetId: target.targetId });
      if (preview === old) {
        preview = undefined;
        previewOwner = undefined;
      }
    };
    const send = async (payload: unknown) => {
      if (!disposed)
        await transport
          .request(engineWorkspaceResultService(target.targetId), payload)
          .catch(() => {});
    };
    const removeErrors = app.onError((error) => {
      if (errors.length === 32) errors.shift();
      errors.push({
        code: error.code,
        hint: error.hint,
        ...('detail' in error ? { detail: error.detail } : {}),
      });
      if (failure || disposed || app.world.execution.health !== 'poisoned') return;
      const hint = workspaceHintText(error.hint, error.expected);
      failure = new EngineWorkspaceError(
        error.code,
        error.expected,
        hint,
        'detail' in error ? { ...error.detail } : {},
      );
      app.pause();
      void send({
        kind: 'failed',
        id: target.sessionId,
        sessionId: target.sessionId,
        targetId: target.targetId,
        error: {
          code: error.code,
          expected: error.expected,
          hint,
          ...('detail' in error ? { detail: error.detail } : {}),
        },
      });
    });

    ctx.effect(() => async () => {
      disposed = true;
      unsubscribe();
      removeErrors();
      const requests = [...pending.values()];
      for (const { controller } of requests) controller.abort();
      try {
        await Promise.all(requests.map(({ completion }) => completion));
        await removeCameraEvents?.();
        for (const child of children.values()) await child.dispose();
        children.clear();
        await closePreview();
      } finally {
        if (!options.initialAsset)
          canvas.ownerDocument.documentElement.removeAttribute('data-forgeax-workspace-ready');
      }
    });

    const active = (input: CommandInput): EngineWorkspacePreview => {
      assertAvailable();
      if (input?.targetId !== target.targetId || !preview || input.previewOwner !== previewOwner)
        throw new EngineWorkspaceError(
          'engine-workspace-target-stale',
          'The current browser target and preview owner',
        );
      return preview;
    };
    const requireCap = <T>(
      input: CommandInput,
      select: (owner: EngineWorkspacePreview) => T | undefined,
      expected: string,
    ): T => {
      const value = select(active(input));
      requireWorkspaceCapability(value, expected);
      return value;
    };
    const requireTools = (input: CommandInput) =>
      requireCap(input, (o) => o.tools, 'The target tools plugin must be active');
    const afterPresentationChange = async (completion: unknown) => {
      const result = await completion;
      frameFloor = submittedFrame;
      return result;
    };

    const captureTimeoutMs = () => (readyCompleted === undefined ? 30_000 : 10_000);

    const capture: NonNullable<EngineWorkspacePreview['capture']> = async (input) => {
      assertAvailable();
      const current = preview;
      if (!current)
        throw new EngineWorkspaceError('engine-workspace-preview-required', 'An open preview');
      const width = input.width ?? current.target.width;
      const height = input.height ?? current.target.height;
      if (width !== current.target.width || height !== current.target.height)
        throw new Error(
          'Engine workspace capture dimensions must match the active target dimensions',
        );
      const deadline = Date.now() + captureTimeoutMs();
      while (
        !readyCompleted ||
        readyCompleted.frameId <= frameFloor ||
        (readyCompleted.displayMapping !== undefined &&
          (readyCompleted.displayMapping.width !== canvas.width ||
            readyCompleted.displayMapping.height !== canvas.height))
      ) {
        assertAvailable();
        input.signal?.throwIfAborted();
        if (!options.input && !presented) {
          const step = app.stepFrame(0);
          if (
            !step.ok &&
            (step.error.code !== 'app-frame-step-invalid' || step.error.detail.reason !== 'credit')
          )
            throw step.error;
        }
        if (Date.now() >= deadline) {
          const detail = captureTimeoutDetail(app, canvas, target.targetId, {
            frameFloor,
            submittedFrame,
            readyCompletedFrame: readyCompleted?.frameId ?? 0,
            presented,
            errors,
          });
          throw new EngineWorkspaceError(
            'engine-workspace-browser-failure',
            'A new ready frame from the requested Engine preview',
            `Engine workspace did not complete a new ready frame before capture: ${JSON.stringify(detail)}`,
            detail,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      const frameId = readyCompleted.frameId;
      const png = canvas.toDataURL('image/png');
      if (!png.startsWith('data:image/png'))
        throw new Error('Engine workspace canvas returned an invalid PNG');
      frameFloor = frameId;
      const camera = readyCompleted.displayMapping?.camera;
      const viewportOutputMode = targetTools.viewportOutput
        ? (await targetTools.viewportOutput.get()).effectiveMode
        : undefined;
      return {
        targetId: target.targetId,
        worldId: readyCompleted.worldIdentity ?? app.world.identity,
        frameId,
        deviceGeneration: readyCompleted.deviceGeneration,
        width: canvas.width,
        height: canvas.height,
        png,
        objectIdentityAvailable: false as const,
        objectIdentityUnavailableReason: 'capture-image-has-no-hit-data' as const,
        ...(readyCompleted.configurationRevision === undefined
          ? {}
          : { configurationRevision: readyCompleted.configurationRevision }),
        ...(viewportOutputMode === undefined ? {} : { viewportOutputMode }),
        ...(camera === undefined
          ? {}
          : {
              camera: {
                projection: camera.projection,
                far: camera.far,
                viewMatrix: Array.from(camera.viewMatrix),
                projectionMatrix: Array.from(camera.projectionMatrix),
              },
            }),
        ...(errors.length ? { errors: errors.slice() } : {}),
      };
    };

    const resize: NonNullable<EngineWorkspaceAppTargetOptions['resize']> = ({ width, height }) => {
      const dpr = Math.max(1, canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1);
      canvas.style.width = `${width / dpr}px`;
      canvas.style.height = `${height / dpr}px`;
      syncCanvasDrawingBuffer(canvas, { width, height });
      frameFloor = submittedFrame;
    };

    const openInlinePreview = async (
      input: ExecuteInput,
      childId: string,
      signal: AbortSignal,
    ): Promise<unknown> => {
      if (!options.createPreviewApp || !input.asset)
        throw new EngineWorkspaceError(
          'engine-workspace-capability-unavailable',
          'Independent inline preview assembly',
        );
      const asset = input.asset;
      if (children.has(childId)) throw new Error('Preview identity is already allocated');
      const surface = canvas.ownerDocument.createElement('div');
      const childCanvas = canvas.ownerDocument.createElement('canvas');
      const { url: _url, ...parentTarget } = target;
      const childTarget = {
        ...parentTarget,
        targetId: childId,
        width: input.width ?? target.width,
        height: input.height ?? target.height,
      };
      childCanvas.width = childTarget.width;
      childCanvas.height = childTarget.height;
      surface.append(childCanvas);
      let opened: unknown;
      let childApp: App | undefined;
      let childBrowser: Fiber | undefined;
      const create = options.createPreviewApp;
      const childPlugin: Plugin = {
        name: 'forgeax:workspace-inline-preview',
        async apply(childContext) {
          const parking = canvas.ownerDocument.createElement('div');
          parking.hidden = true;
          parking.append(surface);
          canvas.ownerDocument.body.append(parking);
          childContext.effect(() => () => {
            surface.remove();
            parking.remove();
          });
          childApp = await create({
            context: childContext,
            canvas: childCanvas,
            asset,
            targetId: childId,
          });
          childBrowser = await childContext.plugin(engineWorkspaceBrowserPlugin, {
            app: childApp,
            canvas: childCanvas,
            surface,
            target: { ...childTarget, worldId: childApp.world.identity },
            project,
            initialAsset: asset,
            ...(openResourcePreview ? { openResourcePreview } : {}),
            transport: {
              async request(_service: string, payload: unknown) {
                const value = payload as Record<string, unknown>;
                if (value.kind === 'ready') {
                  opened = value.preview;
                  return {};
                }
                return transport.request(engineWorkspaceResultService(target.targetId), value);
              },
              subscribe(topic: string, listener: (value: unknown) => void) {
                return transport.subscribe(topic, (value) => {
                  const command = value as Command;
                  if (
                    command?.kind === 'cancel' ||
                    (command?.input?.targetId === childId && command.operation !== 'closePreview')
                  )
                    listener(value);
                });
              },
            },
          });
          await childBrowser.await();
        },
      };
      const scope = ISOLATED_CHILD_SERVICES.reduce((s, name) => s.isolate(name), ctx);
      const dispose = await ctx.effect(async function* () {
        const fiber = scope.plugin(childPlugin);
        yield joinPluginFiber(fiber);
        yield async () => {
          await childBrowser?.dispose();
          await childApp?.dispose();
        };
        await fiber.await();
        signal.throwIfAborted();
        if (!opened) throw new Error('Inline preview did not publish its target');
      });
      if (!childBrowser) throw new Error('Inline preview did not publish its browser owner');
      children.set(childId, { dispose, surface, context: childBrowser.ctx });
      return opened;
    };

    const openTargetPreview = async (
      command: Command,
      input: ExecuteInput,
      signal: AbortSignal,
    ) => {
      if (options.input)
        throw new EngineWorkspaceError(
          'engine-workspace-operation-unavailable',
          'Asset previews belong to the editing target',
        );
      if (!app.assets || !input.asset)
        throw new TypeError('Workspace requires an asset and AssetRegistry');
      const width = input.width ?? target.width;
      const height = input.height ?? target.height;
      if (![width, height].every((v) => Number.isSafeInteger(v) && v > 0))
        throw new TypeError('Invalid target extent');
      await closePreview();
      signal.throwIfAborted();
      errors.length = 0;
      await resize({ targetId: target.targetId, width, height });
      const next = await createEngineWorkspaceAppPreview({
        app,
        assets: app.assets,
        asset: input.asset,
        project,
        target: { ...target, width, height },
        capture,
        resize,
        tools: targetTools,
        ...(options.openScenePreview ? { openScenePreview: options.openScenePreview } : {}),
        ...(openResourcePreview === undefined
          ? {}
          : { openResourcePreview: (req) => openResourcePreview({ ...req, canvas }) }),
      });
      try {
        assertAvailable();
        signal.throwIfAborted();
        (started ? app.resume() : app.start()).unwrap();
        started = true;
        if (!presented) app.pause().unwrap();
        preview = next;
        previewOwner = command.id;
        frameFloor = submittedFrame;
        return {
          previewOwner,
          target: next.target,
          asset: next.asset,
          assetBinding: next.assetBinding,
          ...(next.lighting ? { lighting: true } : {}),
        };
      } catch (error) {
        await next.close?.();
        throw error;
      }
    };

    const requireTexture = (input: ExecuteInput) => {
      const texture = active(input).texture;
      if (!texture) throw new Error('Texture preview controls are unavailable');
      return texture;
    };
    const requireDisplay = (input: ExecuteInput) =>
      requireCap(input, (o) => o.display, 'A resource preview display plugin');
    const requireMaterial = (input: ExecuteInput) =>
      requireCap(input, (o) => o.material, 'A material preview target');
    const requireLighting = (input: ExecuteInput) =>
      requireCap(input, (o) => o.lighting, 'An interactive scene preview lighting owner');

    type OpHandler = (
      input: ExecuteInput,
      command: Command,
      onInstalled?: (fiber: Fiber) => void,
    ) => unknown;

    const operations: Record<string, OpHandler> = {
      describe: () => ({ project, target }),
      async listAssets() {
        if (!app.assets) throw new Error('Engine workspace requires AssetRegistry');
        return projectEngineWorkspaceAssets((await app.assets.enumerateCatalog()).unwrap());
      },
      inspectAsset: (input) => {
        if (!app.assets || !input.guid)
          throw new Error('Asset inspection requires an AssetRegistry and GUID');
        return inspectEngineWorkspaceAsset(app.assets, input.guid, input.signal);
      },
      async runtimePack(input, _cmd, onInstalled) {
        if (input.targetId !== target.targetId || input.worldId !== app.world.identity)
          throw new EngineWorkspaceError(
            'engine-workspace-target-stale',
            'The actual App World and target',
          );
        if (!input.request) throw new TypeError('A runtime Pack request is required');
        const result = await executeWorkspaceRuntimePack(
          ctx,
          app,
          input.request,
          input.signal,
          input.connectionId,
        );
        if (result.installed) onInstalled?.(result.installed);
        return result.value;
      },
      openPreview: (input, command) =>
        input.previewTargetId && input.previewTargetId !== target.targetId
          ? openInlinePreview(input, input.previewTargetId, input.signal)
          : openTargetPreview(command, input, input.signal),
      async closePreview(input) {
        const child = input.targetId ? children.get(input.targetId) : undefined;
        if (child && input.targetId) {
          await child.dispose();
          if (children.get(input.targetId) === child) children.delete(input.targetId);
          return { closed: true, targetId: input.targetId };
        }
        if (input.previewOwner !== previewOwner) return { closed: false, stale: true };
        await closePreview();
        return { closed: true, targetId: target.targetId };
      },
      async 'authoring.write'(input) {
        const owner = active(input);
        if (!owner.writeAssetField || !input.fieldWrite)
          throw new TypeError('This target has no asset authoring capability');
        await owner.writeAssetField(input.fieldWrite);
        return { applied: true };
      },
      async 'authoring.prepare'(input) {
        const owner = active(input);
        if (!owner.prepareAssetContent || !input.content)
          throw new TypeError('This target has no author generation capability');
        return owner.prepareAssetContent(
          decodePackData(input.content) as RuntimePackContent,
          input.signal,
        );
      },
      async 'authoring.commit'(input) {
        const owner = active(input);
        if (
          !owner.commitAssetContent ||
          typeof input.preparation !== 'number' ||
          !Array.isArray(input.fields)
        )
          throw new TypeError('This target has no prepared author content');
        await owner.commitAssetContent(
          input.preparation,
          input.fields as WorkspaceAssetFieldWrite[],
        );
        return null;
      },
      'target.control': (input) => {
        if (input.mode !== 'player' && input.mode !== 'observer')
          throw new TypeError('Invalid control mode');
        return requireCap(
          input,
          (o) => o.setControl,
          'Game input control tools',
        )({
          ...input,
          mode: input.mode,
        });
      },
      async resize(input) {
        if (typeof input.width !== 'number' || typeof input.height !== 'number')
          throw new TypeError('Workspace resize requires output dimensions');
        return {
          target: await active(input).resize?.({
            ...input,
            width: input.width,
            height: input.height,
          }),
        };
      },
      capture: (input) => active(input).capture?.(input),
      'camera.get': (input) => active(input).getCamera(input),
      'camera.begin': (input) => active(input).beginCameraInteraction?.(input),
      'camera.update': (input) => afterPresentationChange(active(input).updateCameraDraft?.(input)),
      'camera.commit': (input) => afterPresentationChange(active(input).commitCamera?.(input)),
      'camera.abort': (input) =>
        afterPresentationChange(active(input).abortCameraInteraction?.(input)),
      'camera.revoke': (input) => {
        if (typeof input.connectionId !== 'string')
          throw new TypeError('A connection identity is required');
        return active(input).revokeConnection?.({
          targetId: input.targetId,
          connectionId: input.connectionId,
        });
      },
      'target.pick': (input) => {
        if (
          typeof input.x !== 'number' ||
          typeof input.y !== 'number' ||
          !Number.isFinite(input.x) ||
          !Number.isFinite(input.y)
        )
          throw new TypeError('Picking requires finite output pixels');
        const pick = requireTools(input).pick;
        requireWorkspaceCapability(pick, 'Display picking tools');
        return pick(workspacePickRequest({ ...input, x: input.x, y: input.y }, input.signal));
      },
      'target.assistance': (input) => {
        if (input.intent === undefined) throw new TypeError('An editor assistance intent');
        const assistance = requireTools(input).assistance;
        requireWorkspaceCapability(assistance, 'Editor assistance tools');
        return assistance({
          intent: input.intent,
          ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        });
      },
      'entity.highlight': (input) =>
        requireTools(input).highlight?.(input.entityId ? { entityId: input.entityId } : {}) ?? {
          available: false,
        },
      'scene.tree.get': (input) => requireTools(input).tree(input),
      'entity.inspect': (input) =>
        requireTools(input).inspect({ entityId: requireEntityId(input), signal: input.signal }),
      'entity.focus': (input) => requireTools(input).focus({ entityId: requireEntityId(input) }),
      'viewport.output.get': (input) => {
        const vp = requireTools(input).viewportOutput;
        return vp ? vp.get() : defaultViewportOutputInspection();
      },
      'viewport.output.set': (input) => {
        if (!isViewportOutputMode(input.mode))
          throw new TypeError(`Unsupported viewport output mode: ${String(input.mode)}`);
        const vp = requireTools(input).viewportOutput;
        requireWorkspaceCapability(vp, 'Viewport output visualization tools');
        const result = vp.set({ mode: input.mode });
        frameFloor = submittedFrame;
        return result;
      },
      'preview.lighting.get': (input) => requireLighting(input).get(input.signal),
      'preview.lighting.set': (input) =>
        afterPresentationChange(requireLighting(input).set(input.lighting ?? {}, input.signal)),
      'preview.texture.get': (input) => requireTexture(input).get(),
      'preview.texture.set': (input) =>
        afterPresentationChange(requireTexture(input).set(input.options)),
      'preview.display.get': (input) =>
        requireDisplay(input).get(
          input.uvChannel === undefined ? undefined : { uvChannel: input.uvChannel },
        ),
      'preview.display.set': (input) =>
        afterPresentationChange(requireDisplay(input).set(input.display ?? {})),
      'preview.material.get': (input) => requireMaterial(input).get(),
      'preview.material.set': (input) =>
        afterPresentationChange(requireMaterial(input).set(input.mesh as MaterialPreviewMesh)),
      'preview.material.rotate': (input) =>
        afterPresentationChange(
          requireMaterial(input).rotate({ yaw: input.yaw as number, pitch: input.pitch as number }),
        ),
      'preview.material.reset': (input) => afterPresentationChange(requireMaterial(input).reset()),
    };

    const execute = async (
      command: Command,
      signal: AbortSignal,
      onInstalled?: (fiber: Fiber) => void,
    ): Promise<unknown> => {
      if (command.operation === 'closeWorkspace') {
        workspaceClosed = true;
        if (failure?.detail.cleanup === 'failed' || failure?.detail.cleanup === 'timeout')
          throw failure;
        await releaseWorkspacePlugins(ctx);
        return { cleanup: 'completed' };
      }
      assertAvailable();
      signal.throwIfAborted();
      const handler = operations[command.operation];
      if (!handler)
        throw new EngineWorkspaceError(
          'engine-workspace-operation-unavailable',
          'An installed workspace operation',
        );
      return handler({ ...command.input, signal }, command, onInstalled);
    };

    if (options.input) {
      preview = createEngineWorkspaceAppTarget({
        app,
        target,
        tools: targetTools,
        capture,
        resize,
      });
      previewOwner = target.sessionId;
      removeCameraEvents = bindWorkspaceCameraEvents(canvas, options.input, preview);
    }

    unsubscribe = transport.subscribe(ENGINE_WORKSPACE_COMMAND_TOPIC, (value) => {
      if (!value || typeof value !== 'object') return;
      const command = value as Command;
      if (disposed || command.sessionId !== target.sessionId || typeof command.id !== 'string')
        return;
      if (command.kind === 'cancel') {
        pending.get(command.id)?.controller.abort();
        return;
      }
      if (command.kind !== 'command' || pending.has(command.id)) return;
      if (
        command.input?.targetId &&
        command.input.targetId !== target.targetId &&
        !(command.operation === 'closePreview' && children.has(command.input.targetId))
      )
        return;
      const controller = new AbortController();
      const run = async () => {
        let installed: Fiber | undefined;
        try {
          const result = await execute(command, controller.signal, (fiber) => {
            installed = fiber;
          });
          if (controller.signal.aborted && previewOwner === command.id) await closePreview();
          controller.signal.throwIfAborted();
          if (command.operation === 'entity.inspect') active(command.input);
          await send({
            kind: 'result',
            id: command.id,
            sessionId: target.sessionId,
            targetId: target.targetId,
            ok: true,
            value: result,
          });
          controller.signal.throwIfAborted();
        } catch (cause) {
          let reported = cause;
          if (installed) {
            try {
              await disposeWorkspacePluginFiber(installed);
            } catch (cleanup) {
              reported = cleanup;
            }
          }
          const error = workspaceCommandFailure(reported);
          if (error.detail.cleanup === 'failed' || error.detail.cleanup === 'timeout')
            failure = error;
          await send({
            kind: 'result',
            id: command.id,
            sessionId: target.sessionId,
            targetId: target.targetId,
            ok: false,
            error: {
              code: error.code,
              expected: error.expected,
              hint: error.hint,
              ...('detail' in error ? { detail: error.detail } : {}),
            },
          });
        } finally {
          pending.delete(command.id);
        }
      };
      const readOnly = READ_ONLY_OPERATIONS.has(command.operation);
      const completion = (readOnly ? Promise.resolve() : queue).then(run, run);
      pending.set(command.id, { controller, completion });
      if (!readOnly) queue = completion;
    });

    let opened: unknown;
    if (options.initialAsset)
      opened = await execute(
        {
          kind: 'command',
          id: target.targetId,
          sessionId: target.sessionId,
          operation: 'openPreview',
          input: {
            targetId: target.targetId,
            asset: options.initialAsset,
            width: target.width,
            height: target.height,
          },
        },
        new AbortController().signal,
      );
    canvas.ownerDocument.documentElement.dataset.forgeaxWorkspaceReady = 'true';
    await send({
      kind: 'ready',
      id: target.sessionId,
      sessionId: target.sessionId,
      targetId: target.targetId,
      project,
      target,
      ...(opened ? { preview: opened } : {}),
    });
  },
};

/** Native child Fibers publish tools before activating their command consumer. */
export const engineWorkspaceBrowserPlugin: Plugin.Object<EngineWorkspaceBrowserOptions> = {
  name: 'forgeax:workspace-browser',
  inject: ['world'],
  async apply(ctx, options) {
    await ctx.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: options.target.targetId,
      ...(typeof options.canvas.addEventListener === 'function'
        ? { display: { canvas: options.canvas, app: options.app } }
        : {}),
      ...(options.input ? { input: options.input } : {}),
      ...(options.input && options.gameReads ? { gameReads: options.gameReads } : {}),
      ...(options.app.observation === undefined ? {} : { observation: options.app.observation }),
    });
    await ctx.plugin(workspaceBrowserCommandsPlugin, options);
  },
};

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspaceInput?: CanvasInputBoundary;
  }
}

/** Owns the one physical game input backend before App borrows its game view. */
export const engineWorkspaceInputPlugin: Plugin.Object<{ canvas: HTMLCanvasElement }> = {
  name: 'forgeax:workspace-input',
  provide: ['engineWorkspaceInput'],
  apply(ctx, { canvas }) {
    const remove = attachBrowserInputBackend(canvas);
    ctx.effect(() => remove);
    const boundary = createCanvasInputBoundary(remove.backend);
    boundary.grantGame();
    ctx.provide('engineWorkspaceInput', boundary);
  },
};
