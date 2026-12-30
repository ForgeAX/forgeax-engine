import { stat } from 'node:fs/promises';
import {
  createEngineWorkspaceRuntime,
  createEngineWorkspaceTools,
  ENGINE_WORKSPACE_STATE_TOPIC,
  ENGINE_WORKSPACE_TOOL_SOURCE,
  type EngineWorkspaceProvider,
  type EngineWorkspaceRuntime,
  snapshotEngineWorkspace,
} from '@forgeax/engine-app/workspace';
import type { Context } from '@forgeax/engine-plugin';
import {
  type ArtifactRef,
  type JsonValue,
  type ToolApi,
  type ToolContribution,
  type ToolExecutionContext,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { sha256 } from '@forgeax/engine-types';
import type { createWorkspaceSelection } from './backend-lifetime.js';
import { DEV_CATALOG_PUBLISHED_TOPIC } from './host/catalog-hot-reload.js';
import type { DevKitHostBinding } from './host-binding.js';
import { createProjectCatalogueTools } from './known-projects.js';
import { createOperationHistoryStore, createOperationHistoryTools } from './operation-history.js';
import { enhanceHistoryArtifactReadTools } from './tools/history-artifact-tool.js';
import { createWorkspaceDiagnosticsTools } from './workspace-diagnostics-tools.js';
import { createWorkspaceLiveTools } from './workspace-live-tools.js';
import { runningWorkspaceTarget } from './workspace-preparation.js';
import {
  createDevKitWorkspaceProvider,
  DevKitWorkspaceError,
  type DevKitWorkspaceProviderOptions,
} from './workspace-provider.js';
import { createWorkspaceThumbnails } from './workspace-thumbnails.js';

export const ENGINE_WORKSPACE_CALL_SERVICE = 'engine.workspace.call';
export const ENGINE_WORKSPACE_CAPABILITIES_SERVICE = 'engine.workspace.capabilities';

const WORKSPACE_EVIDENCE_OPERATIONS = new Set(['engine.target.pick', 'engine.target.capture']);
const DIAGNOSTICS_BUSY_CODES = new Set(['live-eval-running', 'capture-busy', 'run-capture-busy']);

type ActiveDiagnosticKind = 'rhi' | 'profile';

function prefixPnpmExec(command: unknown): unknown {
  if (typeof command !== 'string') return command;
  return command.startsWith('forgeax ') ? `pnpm exec ${command}` : command;
}

function enhancePreviewCaptureDescriptor(
  descriptor: ToolContribution['descriptor'],
): ToolContribution['descriptor'] {
  if (descriptor.id !== 'engine.preview.capture') return descriptor;
  const rawInput =
    descriptor.inputSchema &&
    typeof descriptor.inputSchema === 'object' &&
    !Array.isArray(descriptor.inputSchema)
      ? (descriptor.inputSchema as Record<string, JsonValue>)
      : {};
  const rawProps =
    rawInput.properties &&
    typeof rawInput.properties === 'object' &&
    !Array.isArray(rawInput.properties)
      ? (rawInput.properties as Record<string, JsonValue>)
      : {};
  const nextSchema: ToolJsonSchema = {
    ...(rawInput as ToolJsonSchema),
    type: 'object',
    properties: {
      ...(rawProps as Record<string, ToolJsonSchema>),
      includeImage: {
        type: 'boolean',
        description:
          'Return the inline data:image/png;base64 payload alongside the persisted history artifact reference (CLI defaults to false).',
      },
      output: {
        type: 'string',
        minLength: 1,
        description: 'Optional file path to write the captured PNG bytes on disk.',
      },
    },
  };
  return {
    ...descriptor,
    argsSchema: toolJsonSchema(nextSchema),
    inputSchema: nextSchema as unknown as JsonValue,
  };
}

function normalizeDiagnosticsStatusResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const record = result as { readonly ok?: unknown; readonly value?: unknown };
  if (record.ok !== true || !record.value || typeof record.value !== 'object') return result;
  const value = record.value as Record<string, unknown>;
  return {
    ...record,
    value: {
      ...value,
      ...(value.startProfileCommand === undefined
        ? {}
        : { startProfileCommand: prefixPnpmExec(value.startProfileCommand) }),
      ...(value.startRhiCommand === undefined
        ? {}
        : { startRhiCommand: prefixPnpmExec(value.startRhiCommand) }),
    },
  };
}

function busyHintForActiveDiagnostic(active: ActiveDiagnosticKind | undefined): {
  readonly activeOperation: string;
  readonly hint: string;
} {
  if (active === 'rhi') {
    return {
      activeOperation: 'rhi-capture',
      hint: 'Live RHI frame capture is currently running; wait for it to finish and retry.',
    };
  }
  if (active === 'profile') {
    return {
      activeOperation: 'profile-capture',
      hint: 'Live CPU profile capture is currently running; wait for it to finish and retry.',
    };
  }
  return {
    activeOperation: 'live-eval',
    hint: 'Another live dev capture or evaluation is currently running; wait for it to finish and retry.',
  };
}

function normalizeDiagnosticsFailure(
  result: unknown,
  active: ActiveDiagnosticKind | undefined,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const record = result as { readonly ok?: unknown; readonly error?: unknown };
  if (record.ok !== false || !record.error || typeof record.error !== 'object') return result;
  const error = record.error as {
    readonly code?: unknown;
    readonly hint?: unknown;
    readonly detail?: unknown;
  };
  const code = typeof error.code === 'string' ? error.code : '';
  const detail =
    error.detail && typeof error.detail === 'object' && !Array.isArray(error.detail)
      ? { ...(error.detail as Record<string, unknown>) }
      : {};
  if (DIAGNOSTICS_BUSY_CODES.has(code)) {
    delete detail.startCommand;
    const busy = busyHintForActiveDiagnostic(active);
    return {
      ...record,
      error: {
        ...error,
        hint: busy.hint,
        detail: { ...detail, busy: true, activeOperation: busy.activeOperation },
      },
    };
  }
  if (typeof detail.startCommand === 'string') {
    detail.startCommand = prefixPnpmExec(detail.startCommand);
    return { ...record, error: { ...error, detail } };
  }
  return result;
}

async function finalizeDirectPreviewCapture(
  projectRoot: string | undefined,
  args: unknown,
  caller: ToolExecutionContext['caller'],
  result: unknown,
): Promise<unknown> {
  // CLI callers via devkit-backend-client are already wrapped in operation-history.track().
  if (caller?.kind === 'cli' && caller.sourceId === 'devkit-backend-client') return result;
  if (!projectRoot || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (record.ok === false || typeof record.png !== 'string') return result;
  const input = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const explicitCompact = input.includeImage === false;
  const explicitOutput = typeof input.output === 'string' && input.output.trim().length > 0;
  if (!explicitCompact && !explicitOutput) return result;
  try {
    if (!(await stat(projectRoot)).isDirectory()) return result;
    const store = await createOperationHistoryStore(projectRoot);
    const trackArgs = {
      ...input,
      includeImage: !explicitCompact,
    };
    const terminal = await store.track('engine.preview.capture', trackArgs, async () => ({
      outcome: 'succeeded' as const,
      result: record,
      artifacts: [],
    }));
    return terminal.outcome === 'succeeded' ? terminal.result : result;
  } catch {
    return result;
  }
}

function extractWorkspaceEvidenceArtifacts(value: unknown): ArtifactRef[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const artifacts: ArtifactRef[] = [];
  if (typeof record.png === 'string' && record.png.startsWith('data:image/png;base64,')) {
    const bytes = Buffer.from(record.png.slice('data:image/png;base64,'.length), 'base64');
    artifacts.push({
      kind: 'png',
      uri: record.png,
      mediaType: 'image/png',
      digest: `sha256:${sha256(bytes)}`,
    });
  }
  const screenshot = record.screenshot;
  if (
    screenshot &&
    typeof screenshot === 'object' &&
    !Array.isArray(screenshot) &&
    typeof (screenshot as Record<string, unknown>).uri === 'string' &&
    typeof (screenshot as Record<string, unknown>).digest === 'string'
  ) {
    const shot = screenshot as Record<string, unknown>;
    artifacts.push({
      kind: 'png',
      uri: shot.uri as string,
      mediaType: typeof shot.mediaType === 'string' ? shot.mediaType : 'image/png',
      digest: shot.digest as string,
    });
  }
  return artifacts;
}

async function persistWorkspaceEvidence(
  projectRoot: string | undefined,
  operation: string,
  args: unknown,
  result: unknown,
): Promise<unknown> {
  if (
    !projectRoot ||
    !WORKSPACE_EVIDENCE_OPERATIONS.has(operation) ||
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result)
  )
    return result;
  const record = result as Record<string, unknown>;
  if (record.ok === false) return result;
  try {
    if (!(await stat(projectRoot)).isDirectory()) return result;
    const store = await createOperationHistoryStore(projectRoot);
    const artifacts = extractWorkspaceEvidenceArtifacts(record);
    let recordedId: string | undefined;
    await store.track(
      operation,
      args,
      async () => ({
        outcome: 'succeeded' as const,
        result: record,
        artifacts,
      }),
      (id) => {
        recordedId = id;
      },
    );
    return recordedId === undefined ? result : { ...record, evidenceOperationId: recordedId };
  } catch {
    return result;
  }
}

export interface DevKitWorkspacePluginOptions extends DevKitWorkspaceProviderOptions {
  readonly hostBinding: DevKitHostBinding;
  readonly provider?: EngineWorkspaceProvider;
  readonly selection?: ReturnType<typeof createWorkspaceSelection>;
  /** Restrict this workspace adapter to observing independent runs. */
  readonly runAccess?: 'control' | 'observe';
  readonly authorize?: (input: {
    readonly operation: string;
    readonly args: unknown;
    readonly caller: ToolExecutionContext['caller'];
    readonly signal: AbortSignal;
  }) => boolean | Promise<boolean>;
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspace: EngineWorkspaceRuntime;
    engineWorkspaceCatalog: { notePublished(): void };
  }
}

function attachPreparationError<T>(value: T, runtime: EngineWorkspaceRuntime): T {
  const rawPrep = runtime.project?.status?.preparation as
    | { readonly stage?: string; readonly error?: unknown }
    | undefined;
  if (rawPrep?.stage !== 'failed' || rawPrep.error === undefined) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (
    record.ok === true &&
    record.value !== undefined &&
    typeof record.value === 'object' &&
    record.value !== null &&
    !Array.isArray(record.value)
  ) {
    const patched = attachPreparationError(record.value, runtime);
    return patched === record.value ? value : ({ ...record, value: patched } as T);
  }
  const projectStatus = record.projectStatus;
  if (!projectStatus || typeof projectStatus !== 'object' || Array.isArray(projectStatus))
    return value;
  const statusRecord = projectStatus as Record<string, unknown>;
  const preparation = statusRecord.preparation;
  if (!preparation || typeof preparation !== 'object' || Array.isArray(preparation)) return value;
  const prepRecord = preparation as Record<string, unknown>;
  if (prepRecord.stage !== 'failed' || prepRecord.error !== undefined) return value;
  return {
    ...record,
    projectStatus: {
      ...statusRecord,
      preparation: {
        ...prepRecord,
        error: structuredClone(rawPrep.error),
      },
    },
  } as T;
}

/** Engine domain owner, independent of any product frontend or browser launcher. */
export const devKitWorkspacePlugin = {
  name: 'forgeax:devkit-workspace',
  inject: ['toolApi'],
  provide: ['engineWorkspace', 'engineWorkspaceForCaller', 'engineWorkspaceCatalog'],
  apply(ctx: Context, options: DevKitWorkspacePluginOptions) {
    const backend = options.hostBinding.backend;
    const api = ctx.get('toolApi') as ToolApi;
    let catalogEpoch = 0;
    let thumbnailEpoch = 0;
    const publish = () =>
      backend.transport.publish(
        ENGINE_WORKSPACE_STATE_TOPIC,
        attachPreparationError(
          {
            ...snapshotEngineWorkspace(runtime, catalogEpoch),
            thumbnailEpoch,
          },
          runtime,
        ),
      );
    const notePublished = () => {
      catalogEpoch += 1;
      backend.transport.publish(DEV_CATALOG_PUBLISHED_TOPIC, { catalogEpoch });
      thumbnails.refreshIfRequested();
      publish();
    };
    let lastThumbnailTargetUrl: string | undefined;
    let lastPlayActive = false;
    const syncThumbnailsForStatus = () => {
      const playActive = runtime.play !== undefined;
      if (lastPlayActive && !playActive) thumbnails.resumeDrain();
      lastPlayActive = playActive;
      const url = runningWorkspaceTarget(runtime.project)?.url;
      if (url === lastThumbnailTargetUrl) return;
      lastThumbnailTargetUrl = url;
      if (thumbnails.refreshIfRequested()) return;
      if (url !== undefined) {
        thumbnailEpoch++;
        publish();
      }
    };
    const runtime = createEngineWorkspaceRuntime(
      options.provider ??
        createDevKitWorkspaceProvider({
          ...options,
          onTargetChanged: async () => {
            const status = runtime.project?.status;
            const failedNativeCleanup = (cause: unknown): boolean => {
              if (cause === null || typeof cause !== 'object') return false;
              const detail = (cause as { readonly detail?: unknown }).detail;
              if (detail === null || typeof detail !== 'object') return false;
              const cleanup = (detail as { readonly cleanup?: unknown }).cleanup;
              return typeof cleanup === 'string' && cleanup !== 'unconfirmed';
            };
            const retired =
              (status?.phase === 'starting' && status.browserGeneration > 0) ||
              (status?.phase === 'failed' && !failedNativeCleanup(status.failure));
            const previews = retired ? runtime.previews : [];
            const play = retired ? runtime.play : undefined;
            publish();
            for (const preview of previews) {
              try {
                await runtime.closePreview(preview);
              } catch (error) {
                if (failedNativeCleanup(error)) throw error;
              }
            }
            if (play) {
              try {
                await runtime.stopPlay?.(play);
              } catch (error) {
                if (failedNativeCleanup(error)) throw error;
              }
            }
            if (retired) publish();
            syncThumbnailsForStatus();
            await options.onTargetChanged?.();
          },
        }),
    );
    const thumbnails = createWorkspaceThumbnails(runtime, () => {
      thumbnailEpoch++;
      publish();
    });
    const unsubscribeThumbnailsStatus = runtime.subscribeProjectStatus(() => {
      syncThumbnailsForStatus();
    });
    let saving = Promise.resolve();
    const saveSelection = (result: unknown) => {
      if (
        !options.selection ||
        (result && typeof result === 'object' && 'ok' in result && result.ok === false)
      )
        return Promise.resolve();
      const project = runtime.project?.project.root ?? null;
      const selection = options.selection;
      saving = saving.catch(() => {}).then(() => selection.write(project));
      return saving;
    };
    const forCaller = (caller?: ToolExecutionContext['caller'], targetId?: string) => {
      const source = caller?.kind === 'frontend' ? caller.sourceId : undefined;
      const projectPage = source?.startsWith('forgeax-workspace:');
      // The retained View Shell observes the backend-owned workspace.
      if (!projectPage && (!targetId || source === 'view-frontend')) return runtime;
      const status = runtime.project?.status;
      const accepted = status && status.phase !== 'preparing' ? status : undefined;
      const document = accepted?.document;
      if (projectPage)
        return document && source === `forgeax-workspace:${document.sessionId}:${document.targetId}`
          ? runtime
          : undefined;
      // Failed sessions keep their published identities for diagnostics.
      const targets = [
        document,
        accepted?.target,
        ...runtime.previews.map((preview) => preview.target),
        runtime.play?.target,
      ];
      return targets.some((target) => target?.targetId === targetId) ? runtime : undefined;
    };
    const diagnostics = createWorkspaceDiagnosticsTools((context) => {
      const callerRuntime = forCaller(context.caller);
      const root = callerRuntime?.project?.project.root;
      if (root === undefined) return undefined;
      return {
        root,
        play: callerRuntime?.play,
        canStartPlay: callerRuntime?.startPlay !== undefined,
      };
    });
    const activeDiagnosticsCapture = new Map<string, ActiveDiagnosticKind>();
    const activeAnalyzeRoots = new Set<string>();
    const executeAnalyzeRun = async (
      tool: ToolContribution,
      args: unknown,
      context: ToolExecutionContext,
      rootKey: string | undefined,
    ): Promise<unknown> => {
      if (rootKey !== undefined && activeAnalyzeRoots.has(rootKey)) {
        return {
          ok: false as const,
          error: {
            code: 'analyze-busy',
            expected: 'no concurrent modularity analysis for this project',
            hint: 'A modularity analysis is already running for this project; wait for it to finish or cancel it and retry.',
            detail: { busy: true, activeOperation: 'analyze', root: rootKey },
          },
        };
      }
      if (rootKey !== undefined) activeAnalyzeRoots.add(rootKey);
      try {
        return normalizeDiagnosticsFailure(await tool.execute(args, context), undefined);
      } finally {
        if (rootKey !== undefined) activeAnalyzeRoots.delete(rootKey);
      }
    };
    const executeDiagnosticsTool = async (
      tool: ToolContribution,
      args: unknown,
      context: ToolExecutionContext,
    ): Promise<unknown> => {
      if (tool.descriptor.id === 'engine.diagnostics.status') {
        return normalizeDiagnosticsStatusResult(await tool.execute(args, context));
      }
      const rootKey = forCaller(context.caller)?.project?.project.root;
      if (tool.descriptor.id === 'engine.diagnostics.analyze.run') {
        return executeAnalyzeRun(tool, args, context, rootKey);
      }
      if (tool.descriptor.id === 'engine.diagnostics.analyze.read') {
        return tool.execute(args, context);
      }
      const ownKind: ActiveDiagnosticKind | undefined =
        tool.descriptor.id === 'engine.diagnostics.rhi.capture'
          ? 'rhi'
          : tool.descriptor.id === 'engine.diagnostics.profile.capture'
            ? 'profile'
            : undefined;
      const existingActive =
        rootKey === undefined ? undefined : activeDiagnosticsCapture.get(rootKey);
      const ownsSlot =
        rootKey !== undefined && ownKind !== undefined && existingActive === undefined;
      if (ownsSlot) activeDiagnosticsCapture.set(rootKey, ownKind);
      try {
        const result = await tool.execute(args, context);
        return normalizeDiagnosticsFailure(result, existingActive);
      } finally {
        if (ownsSlot && activeDiagnosticsCapture.get(rootKey) === ownKind) {
          activeDiagnosticsCapture.delete(rootKey);
        }
      }
    };
    const handleLifecycleSideEffects = async (toolId: string, result: unknown): Promise<void> => {
      if (toolId === 'engine.project.open' || toolId === 'engine.project.close') {
        thumbnails.refreshIfRequested();
        await saveSelection(result);
        return;
      }
      if (toolId === 'engine.play.start' || toolId === 'engine.play.stop') {
        syncThumbnailsForStatus();
      }
    };
    const tools = [
      ...createEngineWorkspaceTools(runtime, publish),
      thumbnails.tool,
      ...createWorkspaceLiveTools(),
      ...enhanceHistoryArtifactReadTools(createOperationHistoryTools()),
      ...createProjectCatalogueTools(),
      ...diagnostics.tools,
    ].map((tool) => ({
      descriptor: enhancePreviewCaptureDescriptor(tool.descriptor),
      async execute(args: unknown, context: ToolExecutionContext) {
        const runAccessDenied = () =>
          tool.descriptor.id.startsWith('engine.run.') &&
          tool.descriptor.id !== 'engine.run.observe' &&
          (options.runAccess === 'observe' || context.caller?.kind === 'frontend');
        if (
          runAccessDenied() ||
          (options.authorize &&
            !(await options.authorize({
              operation: tool.descriptor.id,
              args,
              caller: context.caller,
              signal: context.signal,
            })))
        )
          return {
            ok: false as const,
            error: {
              code: 'engine-workspace-unauthorized',
              expected: 'an authorized Engine operation',
              hint: 'Use an admitted identity with permission for this target.',
            },
          };
        context.signal.throwIfAborted();
        if (tool.descriptor.id.startsWith('engine.history.')) {
          if (context.caller?.kind === 'frontend') {
            const source = context.caller.sourceId;
            const project =
              source === 'view-frontend' || source?.startsWith('forgeax-workspace:')
                ? forCaller(context.caller)?.project
                : undefined;
            if (!project)
              return {
                ok: false as const,
                error: {
                  code: 'engine-history-project-required',
                  expected: 'an admitted frontend project',
                  hint: 'Open a project before reading its operation history.',
                },
              };
            return tool.execute(
              { ...(args && typeof args === 'object' ? args : {}), root: project.project.root },
              context,
            );
          }
          return tool.execute(args, context);
        }
        if (
          ['engine.project.list', 'engine.project.register', 'engine.project.browse'].includes(
            tool.descriptor.id,
          )
        )
          return tool.execute(args, context);
        if (tool.descriptor.id.startsWith('engine.diagnostics.'))
          return executeDiagnosticsTool(tool, args, context);
        if (!tool.descriptor.id.startsWith('engine.run.')) {
          const input = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
          if (
            !forCaller(
              context.caller,
              typeof input.targetId === 'string' ? input.targetId : undefined,
            )
          )
            return {
              ok: false as const,
              error: {
                code: 'engine-workspace-target-mismatch',
                expected: 'an active admitted Engine session',
                hint: 'Refresh the workspace and use its exact target identity.',
              },
            };
        }
        const result = attachPreparationError(await tool.execute(args, context), runtime);
        await handleLifecycleSideEffects(tool.descriptor.id, result);
        if (tool.descriptor.id === 'engine.preview.capture') {
          return finalizeDirectPreviewCapture(
            runtime.project?.project.root,
            args,
            context.caller,
            result,
          );
        }
        if (WORKSPACE_EVIDENCE_OPERATIONS.has(tool.descriptor.id)) {
          return persistWorkspaceEvidence(
            runtime.project?.project.root,
            tool.descriptor.id,
            args,
            result,
          );
        }
        return result;
      },
    }));
    const provider = api.registerProvider({
      providerId: `engine-workspace:${ctx.fiber.uid}`,
      sourceId: ENGINE_WORKSPACE_TOOL_SOURCE,
      realm: 'host',
      module: '@forgeax/engine-devkit',
      fiberId: String(ctx.fiber.uid),
      tools,
    });
    // Project-scoped modeling inspection for workspace frontends (the View modeling
    // plugin); loaded lazily on first model.* call so a backend without modeling
    // work never imports the renderer or blocks startup cleanup.
    let disposed = false;
    let modelingProvidersPromise:
      | Promise<Map<string, ReturnType<ToolApi['registerProvider']>>>
      | undefined;
    const loadModelingProviders = (): Promise<
      Map<string, ReturnType<ToolApi['registerProvider']>>
    > => {
      if (modelingProvidersPromise === undefined) {
        modelingProvidersPromise = import('./workspace-modeling-tools.js').then(
          ({ createWorkspaceModelingTools }) => {
            const handles = new Map<string, ReturnType<ToolApi['registerProvider']>>();
            if (disposed) return handles;
            const byRealm = createWorkspaceModelingTools(
              (context) => forCaller(context.caller)?.project?.project,
            );
            for (const [realm, list] of byRealm) {
              const handle = api.registerProvider({
                providerId: `engine-workspace-modeling:${realm}:${ctx.fiber.uid}`,
                sourceId: ENGINE_WORKSPACE_TOOL_SOURCE,
                realm,
                module: '@forgeax/engine-devkit',
                fiberId: String(ctx.fiber.uid),
                tools: list,
              });
              for (const tool of list) handles.set(tool.descriptor.id, handle);
            }
            return handles;
          },
        );
      }
      return modelingProvidersPromise;
    };
    const capabilities = backend.transport.register(ENGINE_WORKSPACE_CAPABILITIES_SERVICE, () => ({
      apiVersion: runtime.apiVersion,
      operations: tools.map(
        ({ descriptor: { id, path, title, summary, inputSchema, outputSchema } }) => ({
          id,
          path,
          title,
          summary,
          inputSchema,
          outputSchema,
        }),
      ),
    }));
    const call = backend.transport.register(
      ENGINE_WORKSPACE_CALL_SERVICE,
      async ({ payload, caller, signal }) => {
        if (
          !payload ||
          typeof payload !== 'object' ||
          !('operation' in payload) ||
          typeof payload.operation !== 'string'
        )
          throw new TypeError('Engine workspace call requires an operation');
        const owner = payload.operation.startsWith('model.')
          ? ((await loadModelingProviders()).get(payload.operation) ?? provider)
          : provider;
        const terminal = await api.run(payload.operation, 'args' in payload ? payload.args : {}, {
          sourceId: ENGINE_WORKSPACE_TOOL_SOURCE,
          providerId: owner.owner.providerId,
          generation: owner.owner.generation,
          caller,
          signal,
        }).terminal;
        if (terminal.outcome === 'failed') {
          const failure = terminal.failure;
          const domainDetail =
            failure.code === 'tool-domain-failed' &&
            failure.detail &&
            typeof failure.detail === 'object'
              ? (failure.detail as { readonly code?: unknown; readonly payload?: unknown })
              : undefined;
          const domainCode =
            typeof domainDetail?.code === 'string' && domainDetail.code.length > 0
              ? domainDetail.code
              : failure.code;
          const payloadObj =
            domainDetail?.payload &&
            typeof domainDetail.payload === 'object' &&
            !Array.isArray(domainDetail.payload)
              ? (domainDetail.payload as Record<string, unknown>)
              : undefined;
          throw new DevKitWorkspaceError(domainCode, failure.expected, failure.hint, {
            ...(payloadObj ?? {}),
            ...(domainCode !== failure.code ? { code: domainCode } : {}),
            failure,
          });
        }
        return terminal.result;
      },
    );
    const disconnect = backend.transport.onClientDisconnect((caller) => {
      const opened = runtime.project;
      const target = runningWorkspaceTarget(opened);
      if (opened && target && runtime.runtimePack)
        void runtime
          .runtimePack({
            ...opened,
            targetId: target.targetId,
            worldId: target.worldId,
            connectionId: caller.connectionId,
            request: { operation: 'release' },
          })
          .catch(() => {})
          .finally(publish);
      for (const preview of [...runtime.previews, runtime.play])
        if (preview)
          void Promise.resolve()
            .then(() =>
              preview.revokeConnection?.({
                targetId: preview.target.targetId,
                connectionId: caller.connectionId,
              }),
            )
            .catch(() => {})
            .finally(publish);
    });
    ctx.provide('engineWorkspace', runtime);
    ctx.provide('engineWorkspaceForCaller', forCaller);
    ctx.provide('engineWorkspaceCatalog', { notePublished });
    ctx.effect(() => async () => {
      disposed = true;
      unsubscribeThumbnailsStatus();
      call();
      capabilities();
      disconnect();
      await provider.revoke('Engine workspace plugin disposed');
      if (modelingProvidersPromise !== undefined) {
        for (const handle of new Set(
          (await modelingProvidersPromise.catch(() => new Map())).values(),
        ))
          await handle.revoke('Engine workspace plugin disposed');
      }
      await diagnostics.dispose();
      await thumbnails.close();
      await runtime.dispose();
    });
  },
};
