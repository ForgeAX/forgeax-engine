import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import {
  Agent,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { ViewWorkspaceBroker } from '@forgeax/view-workspace-core/broker';
import type { WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { resolveViewerFile } from '@forgeax/view-workspace-core/viewer-static';

export const ENGINE_PROXY_PREFIX = '/__forgeax/engine-proxy/';
export const PROXY_HOST_HEADER = 'x-forgeax-proxy-host';
export const BOOTSTRAP_HOP_HEADER = 'x-forgeax-bootstrap-hop';
export const PROXY_STATUS_HEADER = 'x-forgeax-proxy-status';
export const PROXY_HOP_HEADER = 'x-forgeax-proxy-hop';

const MAX_PROXY_HOPS = 2;

const PREFERRED_PORT_BASE = 41_000;
const PREFERRED_PORT_SPAN = 8_000;
const ENGINE_PROXY_PATH_RE = /^\/__forgeax\/engine-proxy\/([^/]+)(\/.*)?$/;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized.startsWith('127.')
  );
}

export function parseLoopbackOrigin(input: string | URL | undefined | null): URL | undefined {
  if (input === undefined || input === null || input === '') return undefined;
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!isLoopbackHostname(parsed.hostname)) return undefined;
  return new URL(parsed.origin);
}

export function encodeUpstreamTargetKey(origin: URL): string {
  const host = origin.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/[^a-z0-9]+/g, '-');
  const port = origin.port || (origin.protocol === 'https:' ? '443' : '80');
  return `${host}-${port}`;
}

export function derivePreferredViewPort(seed: string): number {
  const resolved = resolve(seed);
  const canonical = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
  const digest = createHash('sha256').update(canonical).digest();
  return PREFERRED_PORT_BASE + (digest.readUInt32BE(0) % PREFERRED_PORT_SPAN);
}

function listenOnce(server: Server, host: string, port: number): Promise<void> {
  return new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function listenServerWithPreferredPort(
  server: Server,
  { host = '127.0.0.1', port, preferredPortSeed }: { host?: string; port?: number; preferredPortSeed?: string },
): Promise<void> {
  if (port !== undefined && port !== 0) {
    await listenOnce(server, host, port);
    return;
  }
  if (preferredPortSeed !== undefined && preferredPortSeed.trim() !== '') {
    const preferred = derivePreferredViewPort(preferredPortSeed);
    try {
      await listenOnce(server, host, preferred);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
    }
  }
  await listenOnce(server, host, 0);
}

export type ResolvedUpstreamRegistry = {
  readonly defaultOrigin?: URL;
  readonly targets: ReadonlyMap<string, URL>;
};

function normalizeExcludedOrigin(
  selfOrigin: string | (() => string | undefined) | undefined,
): string | undefined {
  const raw = typeof selfOrigin === 'function' ? selfOrigin() : selfOrigin;
  return parseLoopbackOrigin(raw)?.origin;
}

function collectStateUpstreams(
  state: WorkspaceState | undefined,
  targets: Map<string, URL>,
  setDefault: (origin: URL) => void,
  excludedOrigin?: string,
) {
  if (!state) return;
  const register = (rawUrl: string | undefined, keys: readonly (string | undefined)[], preferDefault = false) => {
    const origin = parseLoopbackOrigin(rawUrl);
    if (!origin || (excludedOrigin !== undefined && origin.origin === excludedOrigin)) return;
    targets.set(encodeUpstreamTargetKey(origin), origin);
    for (const key of keys) {
      if (key && key.trim() !== '') targets.set(key, origin);
    }
    if (preferDefault) setDefault(origin);
  };

  const doc =
    state.projectDocument ??
    (state.projectStatus && state.projectStatus.phase !== 'preparing' ? state.projectStatus.document : undefined);
  register(doc?.url, ['project', 'default', doc?.targetId, doc?.sessionId], true);
  register(state.projectTarget?.url, ['project', 'default', state.projectTarget?.targetId, state.projectTarget?.sessionId], true);
  if (state.projectStatus && 'target' in state.projectStatus && state.projectStatus.target) {
    register(
      state.projectStatus.target.url,
      ['project', 'default', state.projectStatus.target.targetId, state.projectStatus.target.sessionId],
      true,
    );
  }
  register(state.play?.target?.url, ['play', state.play?.target?.targetId, state.play?.target?.sessionId], false);
  if (Array.isArray(state.previews)) {
    for (const entry of state.previews) {
      register(entry?.target?.url, [entry?.target?.targetId, entry?.target?.sessionId], false);
    }
  }
  if (state.play?.target?.url) {
    const playOrigin = parseLoopbackOrigin(state.play.target.url);
    if (playOrigin && (excludedOrigin === undefined || playOrigin.origin !== excludedOrigin)) {
      setDefault(playOrigin);
    }
  }
}

type BrokerUpstreamSource = Pick<ViewWorkspaceBroker, 'snapshot' | 'pageSessions'> &
  Partial<Pick<ViewWorkspaceBroker, 'engine' | 'projectStatus' | 'projectTarget'>>;

function collectDirectBrokerUpstreams(
  broker: Pick<ViewWorkspaceBroker, 'snapshot'> &
    Partial<Pick<ViewWorkspaceBroker, 'engine' | 'projectStatus' | 'projectTarget'>>,
  targets: Map<string, URL>,
  setDefault: (origin: URL) => void,
  excludedOrigin?: string,
): boolean {
  let inspectedDirect = false;
  const register = (rawUrl: string | undefined, keys: readonly (string | undefined)[], preferDefault = false) => {
    const origin = parseLoopbackOrigin(rawUrl);
    if (!origin || (excludedOrigin !== undefined && origin.origin === excludedOrigin)) return;
    targets.set(encodeUpstreamTargetKey(origin), origin);
    for (const key of keys) {
      if (key && key.trim() !== '') targets.set(key, origin);
    }
    if (preferDefault) setDefault(origin);
  };

  const status = broker.projectStatus;
  if (status !== undefined) {
    inspectedDirect = true;
    if (status.phase !== 'preparing') {
      register(status.document?.url, ['project', 'default', status.document?.targetId, status.document?.sessionId], true);
      if ('target' in status && status.target) {
        register(status.target.url, ['project', 'default', status.target.targetId, status.target.sessionId], true);
      }
    }
  }
  const engine = broker.engine;
  if (engine !== undefined) {
    inspectedDirect = true;
    const playTarget = engine.play?.target;
    if (playTarget?.url) {
      register(playTarget.url, ['play', playTarget.targetId, playTarget.sessionId], false);
    }
    const previews = engine.previews ?? (engine.preview ? [engine.preview] : []);
    for (const entry of previews) {
      register(entry?.target?.url, [entry?.target?.targetId, entry?.target?.sessionId], false);
    }
    if (playTarget?.url) {
      const playOrigin = parseLoopbackOrigin(playTarget.url);
      if (playOrigin && (excludedOrigin === undefined || playOrigin.origin !== excludedOrigin)) {
        setDefault(playOrigin);
      }
    }
  }
  return inspectedDirect;
}

export function resolveBrokerUpstreamOrigins(
  broker: BrokerUpstreamSource | undefined,
  selfOrigin?: string | (() => string | undefined),
): ResolvedUpstreamRegistry {
  const excludedOrigin = normalizeExcludedOrigin(selfOrigin);
  const targets = new Map<string, URL>();
  let defaultOrigin: URL | undefined;
  const setDefault = (origin: URL) => {
    if (defaultOrigin === undefined) defaultOrigin = origin;
  };
  if (!broker) return { targets };
  const brokers = new Set<Pick<ViewWorkspaceBroker, 'snapshot'> & Partial<Pick<ViewWorkspaceBroker, 'engine' | 'projectStatus' | 'projectTarget'>>>([broker]);
  if (broker.pageSessions instanceof Map) {
    for (const session of broker.pageSessions.values()) {
      if (session?.broker) brokers.add(session.broker);
    }
  }
  for (const candidate of brokers) {
    try {
      if (!collectDirectBrokerUpstreams(candidate, targets, setDefault, excludedOrigin)) {
        collectStateUpstreams(candidate.snapshot(), targets, setDefault, excludedOrigin);
      }
    } catch {
      // Ignore transient snapshots during broker disposal.
    }
  }
  return { defaultOrigin, targets };
}

export function parseEngineProxyPath(pathname: string): { targetKey: string; upstreamPathname: string } | undefined {
  const match = ENGINE_PROXY_PATH_RE.exec(pathname);
  const rawKey = match?.[1];
  if (!rawKey) return undefined;
  try {
    const targetKey = decodeURIComponent(rawKey);
    if (!targetKey) return undefined;
    return { targetKey, upstreamPathname: match[2] || '/' };
  } catch {
    return undefined;
  }
}

export function isViewControlPath(pathname: string): boolean {
  return (
    pathname === '/__forgeax/view/bootstrap' ||
    pathname === '/__forgeax/view/health' ||
    pathname === '/__forgeax/view/launch' ||
    pathname === '/__forgeax/view-workspace'
  );
}

export function isProxiedRootHtmlRequest(url: URL): boolean {
  if (url.pathname !== '/' && url.pathname !== '/index.html') return false;
  if (url.searchParams.has('forgeaxWorkspace') || url.searchParams.has('html-proxy')) return true;
  if (
    url.pathname === '/index.html' &&
    (url.searchParams.has('direct') ||
      url.searchParams.has('import') ||
      url.searchParams.has('raw') ||
      url.searchParams.has('url'))
  ) {
    return true;
  }
  return false;
}

export function isSpaHtmlNavigationCandidate(request: IncomingMessage, url: URL): boolean {
  if ((request.method ?? 'GET').toUpperCase() !== 'GET') return false;
  if (url.searchParams.has('forgeaxWorkspace')) return false;
  const pathname = url.pathname;
  if (
    pathname.startsWith('/__forgeax') ||
    pathname.startsWith('/@vite') ||
    pathname.startsWith('/@fs') ||
    pathname.startsWith('/@id') ||
    pathname.startsWith('/node_modules/') ||
    pathname.startsWith('/.vite/') ||
    pathname === '/game.html' ||
    pathname === '/preview-batch.html'
  ) {
    return false;
  }
  const accept = String(request.headers.accept ?? '');
  if (!accept.includes('text/html')) return false;
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (lastSegment.includes('.') && !lastSegment.endsWith('.html')) return false;
  return true;
}

export type ProxyUpstreamTarget = {
  readonly origin: URL;
  readonly upstreamPath: string;
};

export type ProxyUpstreamResolver = (input: {
  readonly request: IncomingMessage;
  readonly url: URL;
  readonly targetKey?: string;
  readonly upstreamPathname: string;
}) => ProxyUpstreamTarget | undefined;

export function createBrokerUpstreamResolver(
  getBroker: () => Pick<ViewWorkspaceBroker, 'snapshot' | 'pageSessions'> | undefined,
  options: { readonly selfOrigin?: string | (() => string | undefined) } = {},
): ProxyUpstreamResolver {
  const lastKnownTargets = new Map<string, URL>();
  let lastKnownDefault: URL | undefined;
  return ({ request, url, targetKey, upstreamPathname }) => {
    const requestSelfOrigin = request.headers.host ? `http://${request.headers.host}` : undefined;
    const excludedOrigin = normalizeExcludedOrigin(options.selfOrigin ?? requestSelfOrigin);
    const registry = resolveBrokerUpstreamOrigins(getBroker(), excludedOrigin);
    for (const [key, origin] of registry.targets) {
      if (excludedOrigin === undefined || origin.origin !== excludedOrigin) {
        lastKnownTargets.set(key, origin);
      }
    }
    if (registry.defaultOrigin && (excludedOrigin === undefined || registry.defaultOrigin.origin !== excludedOrigin)) {
      lastKnownDefault = registry.defaultOrigin;
    }
    const workspaceTarget = url.searchParams.get('forgeaxWorkspaceTarget');
    const workspaceSession = url.searchParams.get('forgeaxWorkspaceSession');
    let refererTarget: string | null = null;
    let refererSession: string | null = null;
    let refererProxyKey: string | undefined;
    let refererIsPlay = false;
    const rawReferer = request.headers.referer;
    if (typeof rawReferer === 'string' && rawReferer.length > 0) {
      try {
        const refUrl = new URL(rawReferer);
        if (parseLoopbackOrigin(refUrl)) {
          refererTarget = refUrl.searchParams.get('forgeaxWorkspaceTarget');
          refererSession = refUrl.searchParams.get('forgeaxWorkspaceSession');
          refererProxyKey = parseEngineProxyPath(refUrl.pathname)?.targetKey;
          refererIsPlay =
            refUrl.pathname === '/game.html' ||
            refUrl.searchParams.get('forgeaxWorkspace') === 'game';
        }
      } catch {
        // Ignore malformed referer headers.
      }
    }
    const isPlayResource =
      refererIsPlay ||
      upstreamPathname === '/game.html' ||
      upstreamPathname === '/game-main.ts' ||
      upstreamPathname === '/game-execution-bootstrap.ts' ||
      url.searchParams.get('forgeaxWorkspace') === 'game';
    const lookup = (key: string | null | undefined) => {
      if (!key) return undefined;
      const live = registry.targets.get(key);
      if (live && (excludedOrigin === undefined || live.origin !== excludedOrigin)) return live;
      const cached = lastKnownTargets.get(key);
      if (cached && (excludedOrigin === undefined || cached.origin !== excludedOrigin)) return cached;
      return undefined;
    };
    const explicit =
      lookup(targetKey) ??
      lookup(workspaceTarget) ??
      lookup(workspaceSession) ??
      lookup(refererTarget) ??
      lookup(refererSession) ??
      lookup(refererProxyKey) ??
      (isPlayResource ? lookup('play') : undefined);
    const fallbackDefault =
      registry.defaultOrigin ??
      (lastKnownDefault && (excludedOrigin === undefined || lastKnownDefault.origin !== excludedOrigin)
        ? lastKnownDefault
        : undefined);
    const origin = explicit ?? (targetKey && targetKey !== 'default' && targetKey !== 'project' && targetKey !== 'play' ? undefined : fallbackDefault);
    if (!origin || (excludedOrigin !== undefined && origin.origin === excludedOrigin)) return undefined;
    return { origin, upstreamPath: `${upstreamPathname}${url.search}` };
  };
}

function connectHostOf(origin: URL): string {
  return origin.hostname.replace(/^\[(.*)\]$/, '$1');
}

function portOf(origin: URL): number {
  return origin.port ? Number(origin.port) : origin.protocol === 'https:' ? 443 : 80;
}

function filterRequestHeaders(
  headers: IncomingMessage['headers'],
  upstream: URL,
  { keepUpgrade = false }: { keepUpgrade?: boolean } = {},
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const connectionTokens = new Set<string>();
  const connectionHeader = headers.connection;
  if (typeof connectionHeader === 'string') {
    for (const token of connectionHeader.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) connectionTokens.add(normalized);
    }
  }
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!keepUpgrade && (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key))) continue;
    if (key === 'host') continue;
    if (key === 'origin' && typeof value === 'string') {
      out[key] = parseLoopbackOrigin(value) ? upstream.origin : value;
      continue;
    }
    if (key === 'referer' && typeof value === 'string') {
      try {
        const parsed = new URL(value);
        out[key] = parseLoopbackOrigin(parsed) ? `${upstream.origin}${parsed.pathname}${parsed.search}${parsed.hash}` : value;
      } catch {
        out[key] = value;
      }
      continue;
    }
    out[key] = value;
  }
  out.host = upstream.host;
  const previousHop = Number.parseInt(String(headers[PROXY_HOP_HEADER] ?? '0'), 10);
  out[PROXY_HOP_HEADER] = String((Number.isFinite(previousHop) && previousHop >= 0 ? previousHop : 0) + 1);
  return out;
}

function filterResponseHeaders(
  headers: IncomingMessage['headers'],
  upstream: URL,
  selfOrigin: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const connectionTokens = new Set<string>();
  const connectionHeader = headers.connection;
  if (typeof connectionHeader === 'string') {
    for (const token of connectionHeader.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) connectionTokens.add(normalized);
    }
  }
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key)) continue;
    if (key === PROXY_STATUS_HEADER || key === PROXY_HOST_HEADER) continue;
    if (key === 'location' && typeof value === 'string' && selfOrigin) {
      try {
        const parsed = new URL(value, upstream);
        out[key] = parsed.origin === upstream.origin ? `${selfOrigin}${parsed.pathname}${parsed.search}${parsed.hash}` : value;
      } catch {
        out[key] = value;
      }
      continue;
    }
    out[key] = value;
  }
  out['cross-origin-opener-policy'] = 'same-origin';
  out['cross-origin-embedder-policy'] = 'require-corp';
  out['cross-origin-resource-policy'] = 'same-origin';
  return out;
}

export type EngineProxyHandle = {
  proxyHttp(
    request: IncomingMessage,
    response: ServerResponse,
    target: ProxyUpstreamTarget,
    options?: {
      readonly selfOrigin?: string;
      readonly onNoUpstream?: () => boolean;
    },
  ): void;
  proxyUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: ProxyUpstreamTarget,
  ): void;
  dispose(): void;
};

export function createSameOriginProxyHandle(): EngineProxyHandle {
  const agent = new Agent({ keepAlive: true, maxSockets: 64 });
  const activeSockets = new Set<Duplex>();

  const trackSocket = (socket: Duplex) => {
    activeSockets.add(socket);
    const release = () => activeSockets.delete(socket);
    socket.once('close', release);
    socket.once('error', release);
  };

  const proxyHttp: EngineProxyHandle['proxyHttp'] = (request, response, target, options = {}) => {
    const upstream = target.origin;
    const selfOrigin = options.selfOrigin ?? (request.headers.host ? `http://${request.headers.host}` : '');
    const headers = filterRequestHeaders(request.headers, upstream);
    const method = request.method ?? 'GET';
    const upstreamReq = httpRequest(
      {
        agent,
        hostname: connectHostOf(upstream),
        port: portOf(upstream),
        method,
        path: target.upstreamPath,
        headers,
      },
      (upstreamRes) => {
        if (
          upstreamRes.headers[PROXY_STATUS_HEADER] === 'no-upstream' &&
          typeof options.onNoUpstream === 'function' &&
          options.onNoUpstream()
        ) {
          upstreamRes.resume();
          return;
        }
        const outHeaders = filterResponseHeaders(upstreamRes.headers, upstream, selfOrigin);
        if (upstreamRes.headers[PROXY_STATUS_HEADER] === 'no-upstream') {
          outHeaders[PROXY_STATUS_HEADER] = 'no-upstream';
        }
        response.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, outHeaders);
        upstreamRes.pipe(response);
        upstreamRes.on('error', () => {
          if (!response.destroyed) response.destroy();
        });
      },
    );

    const onError = (error: Error) => {
      if (!response.headersSent) {
        response.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
        response.end(
          JSON.stringify({
            ok: false,
            error: {
              code: 'view-engine-proxy-unreachable',
              hint: error.message || 'Engine proxy upstream is unreachable.',
            },
          }),
        );
      } else if (!response.destroyed) {
        response.destroy();
      }
    };

    upstreamReq.on('error', onError);
    response.on('close', () => {
      if (!response.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy();
    });

    if (method === 'GET' || method === 'HEAD') {
      upstreamReq.end();
    } else {
      request.pipe(upstreamReq);
      request.on('error', () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
      });
    }
  };

  const proxyUpgrade: EngineProxyHandle['proxyUpgrade'] = (request, clientSocket, head, target) => {
    const upstream = target.origin;
    const headers = filterRequestHeaders(request.headers, upstream, { keepUpgrade: true });
    trackSocket(clientSocket);

    const upstreamReq = httpRequest({
      hostname: connectHostOf(upstream),
      port: portOf(upstream),
      method: request.method ?? 'GET',
      path: target.upstreamPath,
      headers,
    });

    const destroyBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    };

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      trackSocket(upstreamSocket);
      let rawResponse = `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage ?? 'Switching Protocols'}\r\n`;
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        rawResponse += `${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}\r\n`;
      }
      rawResponse += '\r\n';
      clientSocket.write(rawResponse);
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);

      const closeAll = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };
      upstreamSocket.on('error', closeAll);
      clientSocket.on('error', closeAll);
      upstreamSocket.on('close', () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
      clientSocket.on('close', () => {
        if (!upstreamSocket.destroyed) upstreamSocket.end();
      });
    });

    upstreamReq.on('response', (upstreamRes) => {
      let rawResponse = `HTTP/1.1 ${upstreamRes.statusCode ?? 502} ${upstreamRes.statusMessage ?? 'Bad Gateway'}\r\n`;
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        rawResponse += `${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}\r\n`;
      }
      rawResponse += '\r\n';
      if (!clientSocket.destroyed) {
        clientSocket.write(rawResponse);
        upstreamRes.pipe(clientSocket);
      }
      upstreamRes.on('error', destroyBoth);
    });

    upstreamReq.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        clientSocket.destroy();
      }
    });
    clientSocket.on('error', destroyBoth);
    upstreamReq.end();
  };

  const dispose = () => {
    for (const socket of [...activeSockets]) {
      if (!socket.destroyed) socket.destroy();
    }
    activeSockets.clear();
    agent.destroy();
  };

  return { proxyHttp, proxyUpgrade, dispose };
}

export type AttachSameOriginProxyOptions = {
  readonly resolveUpstream: ProxyUpstreamResolver;
  readonly staticRoot?: string;
  readonly engineRoot?: string;
  readonly selfOrigin?: () => string | undefined;
  readonly workspaceWsPath?: string;
};

/**
 * Intercept non-View HTTP requests and WebSocket upgrades on a View Host
 * `http.Server` (such as `startViewHostServer().server`) and forward them to
 * the active Engine Vite server under the View Shell's exact origin.
 */
export function attachSameOriginEngineProxy(
  server: Server,
  options: AttachSameOriginProxyOptions,
): () => void {
  const handle = createSameOriginProxyHandle();
  const workspaceWsPath = options.workspaceWsPath ?? '/__forgeax/view-workspace';
  const existingRequestListeners = server.listeners('request') as Array<
    (request: IncomingMessage, response: ServerResponse) => void
  >;
  server.removeAllListeners('request');

  const writeNoUpstream = (response: ServerResponse, status = 404) => {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      [PROXY_STATUS_HEADER]: 'no-upstream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    response.end(
      JSON.stringify({
        ok: false,
        error: {
          code: 'view-engine-proxy-no-upstream',
          hint: 'No active Engine project server is registered for same-origin proxying.',
        },
      }),
    );
  };

  const writeProxyLoopError = (response: ServerResponse, status: number, code: string, hint: string) => {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    response.end(JSON.stringify({ ok: false, error: { code, hint } }));
  };

  const isSelfLoopTarget = (request: IncomingMessage, target: ProxyUpstreamTarget): boolean => {
    const configuredSelf = parseLoopbackOrigin(options.selfOrigin?.())?.origin;
    const hostSelf = request.headers.host ? parseLoopbackOrigin(`http://${request.headers.host}`)?.origin : undefined;
    return target.origin.origin === configuredSelf || target.origin.origin === hostSelf;
  };

  const forwardExisting = (request: IncomingMessage, response: ServerResponse) => {
    for (const listener of existingRequestListeners) {
      listener.call(server, request, response);
    }
  };

  const onRequest = (request: IncomingMessage, response: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      forwardExisting(request, response);
      return;
    }

    const hopCount = Number.parseInt(String(request.headers[PROXY_HOP_HEADER] ?? '0'), 10);
    if (Number.isFinite(hopCount) && hopCount >= MAX_PROXY_HOPS) {
      writeProxyLoopError(
        response,
        508,
        'view-engine-proxy-loop',
        'Same-origin engine proxy detected a recursive forwarding loop.',
      );
      return;
    }

    if (url.pathname === '/__forgeax/view/bootstrap') {
      const selfOrigin = options.selfOrigin?.();
      if (selfOrigin && request.headers[BOOTSTRAP_HOP_HEADER] === '1') {
        response.setHeader(PROXY_HOST_HEADER, selfOrigin);
      }
      forwardExisting(request, response);
      return;
    }

    if (isViewControlPath(url.pathname) || url.pathname === '/favicon.ico') {
      forwardExisting(request, response);
      return;
    }

    const explicitProxy = parseEngineProxyPath(url.pathname);
    if (explicitProxy) {
      const target = options.resolveUpstream({
        request,
        url,
        targetKey: explicitProxy.targetKey,
        upstreamPathname: explicitProxy.upstreamPathname,
      });
      if (!target) {
        writeNoUpstream(response, 503);
        return;
      }
      if (isSelfLoopTarget(request, target)) {
        writeProxyLoopError(
          response,
          502,
          'view-engine-proxy-self-loop',
          'Refused to proxy an Engine request back to the View Host origin.',
        );
        return;
      }
      handle.proxyHttp(request, response, target, { selfOrigin: options.selfOrigin?.() });
      return;
    }

    const isRootHtml = url.pathname === '/' || url.pathname === '/index.html';
    if (isRootHtml && !isProxiedRootHtmlRequest(url)) {
      forwardExisting(request, response);
      return;
    }

    if (!isRootHtml && options.staticRoot && resolveViewerFile(options.staticRoot, url.pathname, options.engineRoot)) {
      forwardExisting(request, response);
      return;
    }

    const target = options.resolveUpstream({
      request,
      url,
      upstreamPathname: url.pathname,
    });
    if (target) {
      if (isSelfLoopTarget(request, target)) {
        writeProxyLoopError(
          response,
          502,
          'view-engine-proxy-self-loop',
          'Refused to proxy an Engine request back to the View Host origin.',
        );
        return;
      }
      handle.proxyHttp(request, response, target, { selfOrigin: options.selfOrigin?.() });
      return;
    }

    if (options.staticRoot && isSpaHtmlNavigationCandidate(request, url)) {
      forwardExisting(request, response);
      return;
    }

    writeNoUpstream(response, 404);
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      return;
    }
    if (url.pathname === workspaceWsPath) return;

    const hopCount = Number.parseInt(String(request.headers[PROXY_HOP_HEADER] ?? '0'), 10);
    if (Number.isFinite(hopCount) && hopCount >= MAX_PROXY_HOPS) {
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
      }
      return;
    }

    const explicitProxy = parseEngineProxyPath(url.pathname);
    const target = options.resolveUpstream({
      request,
      url,
      ...(explicitProxy ? { targetKey: explicitProxy.targetKey } : {}),
      upstreamPathname: explicitProxy ? explicitProxy.upstreamPathname : url.pathname,
    });
    if (!target || isSelfLoopTarget(request, target)) {
      if (!socket.destroyed) {
        socket.write(
          target
            ? 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
            : 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        socket.destroy();
      }
      return;
    }
    handle.proxyUpgrade(request, socket, head, target);
  };

  server.on('request', onRequest);
  server.on('upgrade', onUpgrade);
  const onClose = () => handle.dispose();
  server.once('close', onClose);

  return () => {
    server.off('request', onRequest);
    server.off('upgrade', onUpgrade);
    server.off('close', onClose);
    for (const listener of existingRequestListeners) {
      server.on('request', listener);
    }
    handle.dispose();
  };
}
