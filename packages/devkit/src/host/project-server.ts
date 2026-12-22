import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { InlineConfig, ViteDevServer } from 'vite';
import { adoptProjectConfig, type DevKitHostBinding } from '../host-binding.js';
import { materializeViteDevPort } from '../loopback.js';
import { traceDevStartup } from '../startup-timing.js';
import type { BootstrapRoot, ProjectFacts } from '../types.js';

export interface ProjectViteServerHandle {
  readonly server: ViteDevServer;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

interface ProjectServerOptions {
  readonly port?: number;
  readonly strictPort?: boolean;
  readonly host?: DevKitHostBinding;
  readonly generatedRoot?: string;
  readonly bootstrapRoot?: BootstrapRoot;
  readonly viteCacheDir?: string;
  readonly tempCachePrefix?: string;
  readonly silent?: boolean;
  readonly forceOptimizeDeps?: boolean;
  readonly viewportDebugView?: boolean;
  readonly liveManaged?: boolean;
  readonly signal?: AbortSignal;
  readonly abortLabel?: string;
  readonly listen?: boolean;
  readonly beforeListen?: (server: ViteDevServer) => Promise<void>;
  readonly afterListen?: (server: ViteDevServer, port: number) => Promise<void>;
}

function checkServerAbort(options: ProjectServerOptions, stage: string): void {
  if (options.signal?.aborted)
    throw new Error(`${options.abortLabel ?? 'Vite project server'} aborted ${stage}`);
}

type ConfigureProject = typeof import('../host.js').createViteConfig;

async function configureProjectServer(
  configure: ConfigureProject,
  project: ProjectFacts,
  options: ProjectServerOptions,
  port: number,
): Promise<InlineConfig> {
  const server = { host: '127.0.0.1', port, strictPort: options.strictPort ?? true };
  return traceDevStartup('live-vite-config', () =>
    configure(project, 'serve', '/', {
      ...(options.bootstrapRoot === undefined
        ? { server }
        : { bootstrapRoot: options.bootstrapRoot }),
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.generatedRoot === undefined ? {} : { generatedRoot: options.generatedRoot }),
      ...(options.viewportDebugView === true ? { viewportDebugView: true } : {}),
      ...(options.liveManaged === true ? { liveManaged: true } : {}),
    }),
  );
}

async function listenProjectServer(
  server: ViteDevServer,
  port: number,
  options: ProjectServerOptions,
): Promise<Pick<ProjectViteServerHandle, 'port' | 'url'>> {
  checkServerAbort(options, 'before server listen');
  const loopback = (boundPort: number) => `http://127.0.0.1:${boundPort}/`;
  if (options.listen === false) return { port, url: loopback(port) };
  await options.beforeListen?.(server);
  await traceDevStartup('live-vite-listen', () =>
    server.listen(options.bootstrapRoot === undefined ? port : undefined),
  );
  const address = server.httpServer?.address();
  if (options.bootstrapRoot !== undefined && (address == null || typeof address === 'string'))
    throw new Error('Vite Browser Host did not expose a loopback TCP address');
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  await options.afterListen?.(server, boundPort);
  return { port: boundPort, url: server.resolvedUrls?.local?.[0] ?? loopback(boundPort) };
}

export async function openProjectViteServer(
  configure: ConfigureProject,
  project: ProjectFacts,
  options: ProjectServerOptions = {},
): Promise<ProjectViteServerHandle> {
  checkServerAbort(options, 'before configuration');
  const port = await materializeViteDevPort(options.port);
  const config = await configureProjectServer(configure, project, options, port);
  let tempCacheDir: string | undefined;
  let server: ViteDevServer | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await server?.close();
      } finally {
        if (tempCacheDir !== undefined) await rm(tempCacheDir, { recursive: true, force: true });
      }
    })());

  try {
    server = await traceDevStartup('live-vite-create', () =>
      adoptProjectConfig(config, async () => {
        checkServerAbort(options, 'before server creation');
        if (options.tempCachePrefix !== undefined)
          tempCacheDir = await mkdtemp(resolve(project.root, '.forgeax', options.tempCachePrefix));
        checkServerAbort(options, 'before server creation');
        const { createServer } = await import('vite');
        const cacheDir = tempCacheDir ?? options.viteCacheDir;
        return createServer({
          ...config,
          ...(cacheDir === undefined ? {} : { cacheDir }),
          ...(options.silent ? { logLevel: 'silent' } : {}),
          ...(options.forceOptimizeDeps
            ? { optimizeDeps: { ...config.optimizeDeps, force: true } }
            : {}),
          ...(options.bootstrapRoot === undefined
            ? {}
            : { server: { ...config.server, host: '127.0.0.1', port, strictPort: true } }),
        });
      }),
    );
    return { server, ...(await listenProjectServer(server, port, options)), close };
  } catch (cause) {
    await close().catch(() => undefined);
    throw cause;
  }
}
