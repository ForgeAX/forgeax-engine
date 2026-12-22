import type { EventEmitter } from 'node:events';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { type BackendHost, createBackendHost } from '@forgeax/engine-devkit/host/backend';
import {
  createHostAssembly,
  type HostAssembly,
  HostAssemblyError,
  validateHostAssembly,
} from '@forgeax/engine-devkit/host/protocol';
import {
  attachHostWebSocketServer,
  createHostTransport,
} from '@forgeax/engine-devkit/host/transport';
import type { HotUpdateOptions, InlineConfig, Plugin, PluginOption } from 'vite';
import { type WebSocket, WebSocketServer } from 'ws';
import type { BootstrapRoot, ProjectFacts } from './types.js';

export type DevKitWorkspacePage = NonNullable<DevKitHostBinding['workspace']> & {
  readonly assembly?: HostAssembly;
};

/** One resource server admits pages; revoking a page never closes the server. */
export class DevKitProjectPages {
  private readonly pages = new Map<string, DevKitWorkspacePage>();
  private readonly revoked = new Set<(page: DevKitWorkspacePage) => void>();
  prepareGame: (() => Promise<HostAssembly>) | undefined;

  register(page: DevKitWorkspacePage): () => void {
    if (this.pages.has(page.sessionId)) hostBindingError('workspace page already admitted');
    this.pages.set(page.sessionId, page);
    return () => {
      if (this.pages.get(page.sessionId) !== page) return;
      this.pages.delete(page.sessionId);
      for (const listener of this.revoked) listener(page);
    };
  }

  resolve(sessionId: string | null): DevKitWorkspacePage | undefined {
    return sessionId === null ? undefined : this.pages.get(sessionId);
  }

  onRevoke(listener: (page: DevKitWorkspacePage) => void): () => void {
    this.revoked.add(listener);
    return () => this.revoked.delete(listener);
  }
}

/** A project server borrows transport and authority; it never disposes the owner. */
export interface DevKitHostBinding {
  readonly authoringSourceChanged?: (sourcePath: string) => boolean | Promise<boolean>;
  readonly backend: BackendHost;
  readonly pages?: DevKitProjectPages;
  readonly frontendAssembly?: HostAssembly | undefined;
  readonly scenePreviewLighting?: true | undefined;
  readonly frontendModule?:
    | {
        readonly specifier: string;
        readonly export?: string;
        readonly prepare?: string;
      }
    | undefined;
  readonly workspace?: {
    readonly execution?: 'preview' | 'game';
    readonly sessionId: string;
    readonly targetId: string;
    readonly admissionToken: string;
  };
}

export function isWorkspacePreview(host: DevKitHostBinding | undefined): boolean {
  return host?.workspace !== undefined && host.workspace.execution !== 'game';
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    devkitHostBinding: DevKitHostBinding;
  }
}

export function hostBindingError(reason: string): never {
  throw new HostAssemblyError(
    'host-assembly-invalid',
    'one unambiguous project host binding',
    'bind one project session to the host',
    { reason },
  );
}

export function validateHostBinding(binding: DevKitHostBinding): void {
  if (binding.frontendAssembly) {
    const checked = validateHostAssembly(binding.frontendAssembly);
    if (!checked.ok) throw checked.error;
  }
  const externalRoot = (binding.frontendAssembly ?? binding.backend.assembly.current).root;
  if (binding.workspace?.execution !== 'game' && externalRoot && !binding.frontendModule)
    hostBindingError('an external frontend root requires an explicit immutable frontendModule');
  if (
    binding.frontendModule &&
    (!binding.frontendModule.specifier ||
      binding.frontendModule.export === '' ||
      binding.frontendModule.prepare === '')
  )
    hostBindingError('frontendModule requires nonempty specifier, export and prepare names');
  if (
    binding.workspace &&
    Object.values(binding.workspace).some((value) => typeof value !== 'string' || !value)
  )
    hostBindingError('workspace identity and admission token must be nonempty');
  if (
    binding.frontendAssembly === undefined &&
    binding.workspace?.execution !== 'game' &&
    binding.backend.context.get('devkitHostBinding') !== undefined
  )
    hostBindingError('backend already serves a project');
}

export async function assertHostBindingAdmission(
  facts: ProjectFacts,
  command: 'serve' | 'build',
  bootstrapRoot: BootstrapRoot,
  host: DevKitHostBinding | undefined,
): Promise<void> {
  if (host === undefined) return;
  if (command !== 'serve' || bootstrapRoot !== 'project-bootstrap')
    hostBindingError('host binding requires a main-thread project development server');
  validateHostBinding(host);
  const externalRoot = (host.frontendAssembly ?? host.backend.assembly.current).root;
  if (host.workspace === undefined && externalRoot && facts.roots.frontend)
    hostBindingError('compose external and project frontend roots explicitly before binding');
  await host.backend.context.get('devkitBackend')?.assertCurrent();
}

export function composeBoundHostAssembly(
  binding: DevKitHostBinding,
  project: HostAssembly,
): HostAssembly {
  const current = binding.frontendAssembly ?? binding.backend.assembly.current;
  if (project.root && current.root)
    hostBindingError('compose roots through a native root plugin before binding');
  const root = project.root ?? current.root;
  return createHostAssembly({
    sessionGeneration: current.sessionGeneration + 1,
    ...(root ? { root } : {}),
    ...(current.config === undefined ? {} : { config: current.config }),
  });
}

export function servedHostAssembly(
  host: DevKitHostBinding | undefined,
  sessionGeneration = 1,
): HostAssembly {
  const projectAssembly = createHostAssembly({ sessionGeneration });
  return host && host.workspace?.execution !== 'game'
    ? composeBoundHostAssembly(host, projectAssembly)
    : projectAssembly;
}

export function sharedProjectPages(
  host: DevKitHostBinding | undefined,
  serving: boolean,
  preview: boolean,
): DevKitProjectPages | undefined {
  return serving && preview ? host?.pages : undefined;
}

export function sharedGameBinding(
  host: DevKitHostBinding | undefined,
  shared: boolean,
): DevKitHostBinding | undefined {
  if (!shared || !host) return undefined;
  return {
    backend: host.backend,
    workspace: {
      execution: 'game',
      sessionId: 'generated-game',
      targetId: 'generated-game',
      admissionToken: 'generated-game',
    },
    ...(host.frontendModule?.prepare ? { frontendModule: host.frontendModule } : {}),
  };
}

export async function hostFrontendModuleAlias(
  binding: DevKitHostBinding | undefined,
): Promise<{ readonly find: string; readonly replacement: string } | undefined> {
  const specifier = binding?.frontendModule?.specifier;
  const packageRoot = binding?.backend.context.get('devkitBackend')?.hostPackageRoot;
  if (
    specifier === undefined ||
    packageRoot === undefined ||
    specifier.startsWith('.') ||
    isAbsolute(specifier) ||
    specifier.includes(':')
  )
    return undefined;
  try {
    return {
      find: specifier,
      replacement: await realpath(
        createRequire(resolve(packageRoot, 'package.json')).resolve(specifier),
      ),
    };
  } catch (cause) {
    hostBindingError(
      `host package cannot resolve frontend module ${specifier} from ${packageRoot}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

export async function notifyAuthoringSourceChange(
  host: DevKitHostBinding | undefined,
  context: HotUpdateOptions,
  resolvedPath: string,
): Promise<boolean | undefined> {
  const notify = host?.authoringSourceChanged;
  if (notify === undefined) return undefined;
  if (context.type !== 'delete') {
    try {
      await context.read();
    } catch (cause) {
      let missing = false;
      if (typeof cause === 'object' && cause !== null) {
        try {
          missing = Reflect.get(cause, 'code') === 'ENOENT';
        } catch {}
      }
      if (!missing) throw cause;
    }
  }
  return notify.call(host, resolvedPath);
}

export type LiveProjectRefreshResult =
  | { readonly kind: 'refreshed'; readonly inputPaths: readonly string[] }
  | { readonly kind: 'restart-required'; readonly reason: string };

export function preparedProjectSession(config: {
  readonly plugins?: readonly PluginOption[] | undefined;
}) {
  return config.plugins
    ?.flat()
    .find(
      (plugin) =>
        plugin &&
        typeof plugin === 'object' &&
        'name' in plugin &&
        plugin.name === 'forgeax:project-session',
    ) as
    | {
        inputPaths(): readonly string[];
        disposeUnadopted(): Promise<void>;
        refreshInPlace?(): Promise<LiveProjectRefreshResult>;
      }
    | undefined;
}

export async function adoptProjectConfig<T>(
  config: InlineConfig,
  adopt: () => Promise<T>,
  isAdopted?: () => boolean,
): Promise<T> {
  try {
    return await adopt();
  } catch (cause) {
    if (isAdopted?.()) throw cause;
    try {
      await preparedProjectSession(config)?.disposeUnadopted();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Project server admission and cleanup failed');
    }
    throw cause;
  }
}

function validWorkspaceUpgrade(
  url: URL,
  workspace: DevKitWorkspacePage | undefined,
  hasPages: boolean,
): boolean {
  if (hasPages && !workspace) return false;
  if (!workspace) return true;
  return (
    url.searchParams.get('forgeaxWorkspaceSession') === workspace.sessionId &&
    url.searchParams.get('forgeaxWorkspaceTarget') === workspace.targetId &&
    url.searchParams.get('forgeaxWorkspaceToken') === workspace.admissionToken
  );
}

export function devKitHostBridge(
  binding?: DevKitHostBinding,
  assemblyInput?: HostAssembly | (() => Promise<HostAssembly>),
): Plugin & { releaseForRestart(): Promise<void> } {
  let dispose: ((restore?: boolean) => Promise<void>) | undefined;
  return {
    async releaseForRestart() {
      await dispose?.(false);
    },
    name: 'forgeax:devkit-backend-host',
    async configureServer(server) {
      const assembly =
        typeof assemblyInput === 'function'
          ? await assemblyInput()
          : (assemblyInput ??
            (binding
              ? composeBoundHostAssembly(binding, createHostAssembly())
              : createHostAssembly()));
      if (binding) validateHostBinding(binding);
      const http = server.httpServer as EventEmitter | null;
      if (!http) return;
      const projected =
        binding?.frontendAssembly !== undefined || binding?.workspace?.execution === 'game';
      const previous = binding?.backend.assembly.current;
      const transport = binding?.backend.transport ?? createHostTransport();
      const backend = binding?.backend ?? (await createBackendHost({ assembly, transport }));
      if (binding && previous && !projected)
        await backend.update(assembly, { expectedRevision: previous.revision });
      const published = backend.assembly.current.revision;
      const sockets = new Set<() => void>();
      const socketServer = new WebSocketServer({ noServer: true });
      const workspaceSockets = new Map<string, WebSocket>();
      let admitting: HostAssembly | undefined;
      const projections = new Map<string, () => void>();
      const removeConnect = transport.onClientConnect((caller) => {
        if (admitting)
          projections.set(
            caller.connectionId,
            backend.bindProjection(caller, { assembly: admitting }),
          );
      });
      const removeDisconnect = transport.onClientDisconnect((caller) => {
        projections.get(caller.connectionId)?.();
        projections.delete(caller.connectionId);
      });
      const removeRevoke = binding?.pages?.onRevoke((page) => {
        workspaceSockets.get(page.sessionId)?.close();
        workspaceSockets.delete(page.sessionId);
      });
      const resolveWorkspace = (url: URL): DevKitWorkspacePage | undefined =>
        binding?.pages
          ? binding.pages.resolve(url.searchParams.get('forgeaxWorkspaceSession'))
          : binding?.workspace;
      socketServer.on(
        'connection',
        (socket: WebSocket, request: import('node:http').IncomingMessage) => {
          const workspace = resolveWorkspace(new URL(request.url ?? '/', 'http://localhost'));
          if (workspace) {
            workspaceSockets.get(workspace.sessionId)?.close();
            workspaceSockets.set(workspace.sessionId, socket);
            socket.once('close', () => {
              if (workspaceSockets.get(workspace.sessionId) === socket)
                workspaceSockets.delete(workspace.sessionId);
            });
          }
          admitting = workspace?.assembly ?? (projected ? assembly : undefined);
          let release: () => void;
          try {
            release = attachHostWebSocketServer(
              socket,
              transport,
              workspace
                ? {
                    kind: 'frontend',
                    sourceId: `forgeax-workspace:${workspace.sessionId}:${workspace.targetId}`,
                  }
                : {},
            );
          } finally {
            admitting = undefined;
          }
          sockets.add(release);
          socket.once('close', () => sockets.delete(release));
        },
      );
      const upgrade = (
        request: import('node:http').IncomingMessage,
        socket: import('node:stream').Duplex,
        head: Buffer,
      ) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname !== '/__forgeax/host') return;
        if (!validWorkspaceUpgrade(url, resolveWorkspace(url), Boolean(binding?.pages))) {
          socket.destroy();
          return;
        }
        socketServer.handleUpgrade(request, socket, head, (client) =>
          socketServer.emit('connection', client, request),
        );
      };
      http.on('upgrade', upgrade);
      const marker =
        binding && !projected
          ? backend.context.plugin({
              apply(ctx) {
                ctx.provide('devkitHostBinding', binding);
              },
            }).ctx.fiber
          : undefined;
      let disposed = false;
      const removeBackendDispose = binding?.backend.subscribeDispose(() => dispose?.(false));
      dispose = async (restore = true) => {
        if (disposed) return;
        disposed = true;
        http.off('upgrade', upgrade);
        removeBackendDispose?.();
        removeRevoke?.();
        removeConnect();
        removeDisconnect();
        for (const release of projections.values()) release();
        projections.clear();
        for (const release of sockets) release();
        sockets.clear();
        socketServer.close();
        await marker?.dispose();
        if (!binding) await backend.dispose();
        else if (
          !projected &&
          restore &&
          previous &&
          backend.assembly.current.revision === published
        )
          await backend.update(
            { ...previous, sessionGeneration: backend.assembly.current.sessionGeneration + 1 },
            { expectedRevision: published },
          );
      };
      http.once('close', () => void dispose?.());
    },
    async closeBundle() {
      await dispose?.();
    },
  };
}
