import { createReadStream } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { resolveViewerFile, viewerContentType } from '@forgeax/view-workspace-core/viewer-static';
import { installedEngineRoot, installedEngineVersion } from './engine-root.ts';
import {
  BOOTSTRAP_HOP_HEADER,
  createSameOriginProxyHandle,
  isProxiedRootHtmlRequest,
  isSpaHtmlNavigationCandidate,
  listenServerWithPreferredPort,
  parseEngineProxyPath,
  parseLoopbackOrigin,
  PROXY_HOST_HEADER,
  type ProxyUpstreamTarget,
} from './same-origin-proxy.ts';

export const VIEWER_BOOTSTRAP_PATH = '/__forgeax/view/bootstrap';

export function createViewerBootstrapPayload(env = process.env) {
  if (env.FORGEAX_VIEW_BOOTSTRAP_CONFIGURED !== '1') {
    const reason =
      env.FORGEAX_VIEW_BOOTSTRAP_REASON?.trim() ||
      'View workspace backend is not configured. Run forgeax backend start, then forgeax view start.';
    return Object.freeze({ configured: false, reason });
  }
  const token = env.FORGEAX_VIEW_WORKSPACE_TOKEN?.trim();
  const frontendEndpoint = env.FORGEAX_VIEW_FRONTEND_ENDPOINT?.trim();
  const endpoint = env.FORGEAX_VIEW_WORKSPACE_ENDPOINT?.trim();
  const frontendTicket = env.FORGEAX_VIEW_FRONTEND_TICKET?.trim();
  if (!token || !frontendEndpoint) {
    return Object.freeze({
      configured: false,
      reason: 'View workspace bootstrap env is incomplete.',
    });
  }
  return Object.freeze({
    configured: true,
    token,
    endpoint,
    frontendEndpoint,
    ...(frontendTicket === undefined ? {} : { frontendTicket }),
  });
}

/**
 * Serve the built React viewer and same-origin reverse proxy for Engine Vite/WS routes.
 */
export async function startViewerStaticServer({
  host = '127.0.0.1',
  port = 0,
  preferredPortSeed,
  proxyUpstream,
  staticRoot,
  env = process.env,
  waitForBootstrap = false,
  launcher,
}: {
  host?: string;
  port?: number;
  preferredPortSeed?: string;
  proxyUpstream?: string | URL;
  staticRoot?: string;
  env?: NodeJS.ProcessEnv;
  waitForBootstrap?: boolean;
  launcher?: (project?: string) => Promise<unknown>;
} = {}) {
  if (!staticRoot || typeof staticRoot !== 'string') {
    throw new TypeError('viewer static server requires staticRoot');
  }
  const engineRoot = installedEngineRoot();
  const engineVersion = installedEngineVersion();
  const installationPayload = (payload: Record<string, unknown>) => engineVersion === undefined ? payload : {
    ...payload,
    frontendConfig: { ...(payload.frontendConfig as object | undefined), engineVersion },
  };
  let bootstrapSource: URL | undefined;
  let bootstrapFailure: string | undefined;
  let preparing = waitForBootstrap;
  let directProxyUpstream = proxyUpstream === undefined ? undefined : parseLoopbackOrigin(proxyUpstream);
  if (proxyUpstream !== undefined && directProxyUpstream === undefined) {
    throw new TypeError('View engine proxy upstream must be a loopback HTTP endpoint');
  }
  let resolvedProxyHost: URL | undefined;
  const proxyTargets = new Map<string, URL>();
  const proxy = createSameOriginProxyHandle();
  let viewerOrigin = '';

  const json = (response: ServerResponse, status: number, payload: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(payload));
  };

  const setIsolationHeaders = (response: ServerResponse) => {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  };

  const serveSpa = (response: ServerResponse) => {
    const spa = resolveViewerFile(staticRoot, '/index.html');
    if (spa) {
      response.statusCode = 200;
      setIsolationHeaders(response);
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      createReadStream(spa).pipe(response);
      return true;
    }
    return false;
  };

  const resolveProxyTarget = (url: URL, explicitProxy?: { targetKey: string; upstreamPathname: string }): ProxyUpstreamTarget | undefined => {
    const hopOrigin = resolvedProxyHost ?? parseLoopbackOrigin(bootstrapSource);
    if (explicitProxy) {
      const registered = proxyTargets.get(explicitProxy.targetKey);
      if (registered) {
        return { origin: registered, upstreamPath: `${explicitProxy.upstreamPathname}${url.search}` };
      }
      if (
        directProxyUpstream &&
        (explicitProxy.targetKey === 'default' || explicitProxy.targetKey === 'project' || explicitProxy.targetKey === 'play')
      ) {
        return { origin: directProxyUpstream, upstreamPath: `${explicitProxy.upstreamPathname}${url.search}` };
      }
      if (hopOrigin) {
        // Forward the explicit proxy path to the downstream View Host so it can resolve targetKey.
        return { origin: hopOrigin, upstreamPath: `${url.pathname}${url.search}` };
      }
      return undefined;
    }
    const targetOrigin = directProxyUpstream ?? hopOrigin;
    if (!targetOrigin) return undefined;
    return { origin: targetOrigin, upstreamPath: `${url.pathname}${url.search}` };
  };

  const http = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/__forgeax/view/launch') {
      if (!launcher) { json(response, 404, { ok: false }); return; }
      const origin = request.headers.origin;
      const address = http.address();
      const serviceOrigin = typeof address === 'object' && address ? `http://${host}:${address.port}` : '';
      if (request.method !== 'POST' || (origin !== undefined && origin !== serviceOrigin) || request.headers['content-type'] !== 'application/json') {
        json(response, 403, { ok: false, error: { code: 'view-launch-denied', hint: 'Use this View service’s same-origin launcher.' } }); return;
      }
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of request) { length += chunk.length; if (length > 16_384) throw new TypeError('Launcher input is too large'); chunks.push(chunk); }
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'project') || (input.project !== undefined && (typeof input.project !== 'string' || !input.project.trim()))) throw new TypeError('Expected an optional project path');
          const result = await launcher(input.project);
          json(response, 200, result);
        } catch (cause) { json(response, 400, { ok: false, error: { code: 'view-launch-invalid', hint: cause instanceof Error ? cause.message : String(cause) } }); }
      })();
      return;
    }
    if (url.pathname === '/__forgeax/view/health') {
      response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    if (url.pathname === VIEWER_BOOTSTRAP_PATH) {
      if (bootstrapSource !== undefined) {
        void fetch(bootstrapSource, {
          cache: 'no-store',
          headers: { [BOOTSTRAP_HOP_HEADER]: '1' },
          signal: AbortSignal.timeout(10_000),
        }).then(async (upstream) => {
          const upstreamProxyHost = parseLoopbackOrigin(upstream.headers.get(PROXY_HOST_HEADER));
          if (upstreamProxyHost) resolvedProxyHost = upstreamProxyHost;
          const payload = await upstream.json();
          response.statusCode = upstream.status;
          response.setHeader('Content-Type', upstream.headers.get('Content-Type') ?? 'application/json; charset=utf-8');
          response.setHeader('Cache-Control', 'no-store');
          if (request.headers[BOOTSTRAP_HOP_HEADER] === '1') {
            const advertisedHost = upstreamProxyHost ?? resolvedProxyHost ?? parseLoopbackOrigin(bootstrapSource);
            if (advertisedHost) response.setHeader(PROXY_HOST_HEADER, advertisedHost.origin);
          }
          response.end(JSON.stringify(installationPayload({ ...payload, ...(launcher ? { launcher: true } : {}) })));
        }).catch((error: unknown) => {
          response.statusCode = 503;
          response.setHeader('Content-Type', 'application/json; charset=utf-8');
          response.setHeader('Cache-Control', 'no-store');
          preparing = false;
          response.end(JSON.stringify(installationPayload({ configured: false, phase: 'offline', ...(launcher ? { launcher: true } : {}), reason: error instanceof Error ? error.message : String(error) })));
        });
        return;
      }
      if (waitForBootstrap) {
        response.statusCode = preparing ? 503 : 200;
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        response.end(JSON.stringify(installationPayload({ configured: false, phase: preparing ? 'preparing' : 'offline', ...(launcher ? { launcher: true } : {}), reason: bootstrapFailure ?? 'Waiting for the Engine Host to apply View and publish its authenticated browser connection.' })));
        return;
      }
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      response.end(JSON.stringify(installationPayload(createViewerBootstrapPayload(env))));
      return;
    }

    const explicitProxy = parseEngineProxyPath(url.pathname);
    if (explicitProxy) {
      const target = resolveProxyTarget(url, explicitProxy);
      if (!target) {
        json(response, 503, { ok: false, error: { code: 'view-engine-proxy-no-upstream', hint: 'No Engine proxy upstream is registered.' } });
        return;
      }
      proxy.proxyHttp(request, response, target, { selfOrigin: viewerOrigin });
      return;
    }

    const isRootHtml = url.pathname === '/' || url.pathname === '/index.html';
    if (isProxiedRootHtmlRequest(url)) {
      const target = resolveProxyTarget(url);
      if (target) {
        proxy.proxyHttp(request, response, target, { selfOrigin: viewerOrigin });
        return;
      }
    }

    const filePath = resolveViewerFile(staticRoot, isRootHtml ? '/index.html' : url.pathname, engineRoot);
    if (filePath) {
      response.statusCode = 200;
      setIsolationHeaders(response);
      response.setHeader('Content-Type', viewerContentType(filePath));
      createReadStream(filePath).pipe(response);
      return;
    }

    const proxyTarget = resolveProxyTarget(url);
    if (proxyTarget) {
      proxy.proxyHttp(request, response, proxyTarget, {
        selfOrigin: viewerOrigin,
        onNoUpstream: () => isSpaHtmlNavigationCandidate(request, url) && serveSpa(response),
      });
      return;
    }

    if (serveSpa(response)) return;
    response.statusCode = 404;
    response.end('Not found');
  });

  http.on('upgrade', (request, socket, head) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      socket.destroy();
      return;
    }
    const explicitProxy = parseEngineProxyPath(url.pathname);
    const target = url.pathname === '/__forgeax/view-workspace'
      ? (() => {
          const hostOrigin = resolvedProxyHost ?? parseLoopbackOrigin(bootstrapSource);
          return hostOrigin ? { origin: hostOrigin, upstreamPath: `${url.pathname}${url.search}` } : undefined;
        })()
      : resolveProxyTarget(url, explicitProxy);
    if (!target) {
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
      }
      return;
    }
    proxy.proxyUpgrade(request, socket, head, target);
  });

  await listenServerWithPreferredPort(http, { host, port, preferredPortSeed });

  const address = http.address();
  const selectedPort = typeof address === 'object' && address !== null ? address.port : port;
  const loopbackHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  viewerOrigin = `http://${loopbackHost}:${selectedPort}`;
  const viewerUrl = `${viewerOrigin}/`;

  const close = async () => {
    proxy.dispose();
    await new Promise<void>((resolveClose) => {
      if (!http.listening) return resolveClose();
      http.close(() => resolveClose());
    });
  };

  return Object.freeze({
    host: loopbackHost,
    port: selectedPort,
    viewerUrl,
    bootstrapUrl: `${viewerOrigin}${VIEWER_BOOTSTRAP_PATH}`,
    server: http,
    launch: (project?: string) => launcher ? launcher(project) : Promise.reject(new Error('No View hosting launcher is mounted')),
    setBootstrapPreparing() { preparing = true; bootstrapSource = undefined; resolvedProxyHost = undefined; bootstrapFailure = undefined; },
    setBootstrapSource(source: string | URL) {
      const next = source instanceof URL ? new URL(source.href) : new URL(source);
      const hostname = next.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
      if (!['http:', 'https:'].includes(next.protocol) ||
          !['localhost', '127.0.0.1', '::1'].includes(hostname) && !hostname.startsWith('127.'))
        throw new TypeError('View bootstrap source must be a loopback Host endpoint');
      bootstrapSource = next;
      resolvedProxyHost = undefined;
      preparing = false;
    },
    setBootstrapFailure(message: string) {
      bootstrapFailure = message;
      bootstrapSource = undefined;
      resolvedProxyHost = undefined;
      preparing = false;
    },
    setProxyUpstream(origin: string | URL | undefined) {
      if (origin === undefined) {
        directProxyUpstream = undefined;
        return;
      }
      const parsed = parseLoopbackOrigin(origin);
      if (!parsed) throw new TypeError('View engine proxy upstream must be a loopback HTTP endpoint');
      directProxyUpstream = parsed;
    },
    registerProxyTarget(targetKey: string, origin: string | URL | undefined) {
      if (!targetKey || targetKey.trim() === '') throw new TypeError('Engine proxy targetKey must be non-empty');
      if (origin === undefined) {
        proxyTargets.delete(targetKey);
        return;
      }
      const parsed = parseLoopbackOrigin(origin);
      if (!parsed) throw new TypeError('View engine proxy upstream must be a loopback HTTP endpoint');
      proxyTargets.set(targetKey, parsed);
    },
    close,
  });
}
