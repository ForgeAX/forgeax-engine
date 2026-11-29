import type { OutgoingHttpHeader, OutgoingHttpHeaders } from 'node:http';
import { sha256 } from '@forgeax/engine-types';
import type { Plugin, ViteDevServer } from 'vite';
import type { StartupCacheIdentity } from './startup-cache-source.js';

const inlineSourceMap = '\n//# sourceMappingURL=data:application/json;base64,';
const largeSourceMapBytes = 1024 * 1024;
const largeDependencyModuleChars = 4 * 1024 * 1024;

/** Serve generated modules and their transform maps from the current Vite graph. */
function deliverDevelopmentModules(server: ViteDevServer): void {
  const { base } = server.config;
  const { urlToModuleMap } = server.environments.client.moduleGraph;
  server.middlewares.use((request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost/');
    if (
      request.method !== 'GET' ||
      (url.search !== '' && !/^\?t=\d{13}$/.test(url.search)) ||
      !url.pathname.startsWith(base) ||
      !/\.m?js$/.test(url.pathname)
    ) {
      next();
      return;
    }
    const modulePath = url.pathname.slice(base.length - 1);
    const externalDependency = modulePath.startsWith('/@fs/') && modulePath.includes('/dist/');
    const transform = () => urlToModuleMap.get(modulePath)?.transformResult;
    // Private Chromium Workers can receive a partial cached body for a large
    // external module after a 304. Keep the transform in Vite, and send its
    // complete response to each realm without storing it in the browser cache.
    if (externalDependency && (transform()?.code.length ?? 0) >= largeDependencyModuleChars)
      delete request.headers['if-none-match'];
    const end = response.end;
    response.end = function (body: unknown, ...args: unknown[]) {
      if (
        externalDependency &&
        !this.headersSent &&
        (transform()?.code.length ?? 0) >= largeDependencyModuleChars
      )
        this.setHeader('Cache-Control', 'no-store');
      if (typeof body !== 'string' || body.length < largeSourceMapBytes || this.headersSent)
        return Reflect.apply(end, this, [body, ...args]);
      const comment = body.lastIndexOf(inlineSourceMap);
      if (
        comment < 0 ||
        body.indexOf('\n', comment + inlineSourceMap.length) !== -1 ||
        body.length - comment - inlineSourceMap.length < largeSourceMapBytes ||
        !transform()?.map?.mappings
      )
        return Reflect.apply(end, this, [body, ...args]);
      const code = `${body.slice(0, comment)}\n//# sourceMappingURL=${url.pathname}.map${url.search}\n`;
      this.removeHeader('Content-Length');
      return Reflect.apply(end, this, [code, ...args]);
    };
    next();
  });
}

/** Cache-only reset: never clear storage, cookies, settings, or Service Workers.
 * Browsers apply Clear-Site-Data on secure origins, including localhost. */
export function startupCacheHttp(): Plugin {
  const configure = (server: Pick<ViteDevServer, 'middlewares'>) => {
    server.middlewares.use((request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://localhost/');
      if (url.searchParams.get('forgeax-startup-cache-reset') === '1') {
        const writeHead = response.writeHead;
        response.writeHead = function (
          statusCode: number,
          statusMessage?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
          headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
        ) {
          this.setHeader('Clear-Site-Data', '"cache"');
          this.setHeader('Cache-Control', 'no-store');
          return Reflect.apply(writeHead, this, [statusCode, statusMessage, headers]);
        };
      }
      next();
    });
  };
  return {
    name: 'forgeax:startup-cache-http',
    configureServer(server) {
      configure(server);
      deliverDevelopmentModules(server);
    },
    configurePreviewServer: configure,
  };
}

/** Node generation owns hashing; the shared startup source also runs in browser tests. */
export function createStartupCacheIdentity(
  facts: Omit<StartupCacheIdentity, 'version'>,
): StartupCacheIdentity {
  const identity = {
    project: facts.project,
    game: facts.game,
    engine: facts.engine,
    ...(facts.revision === undefined ? {} : { revision: facts.revision }),
  };
  return {
    ...identity,
    version: sha256(JSON.stringify(identity)),
  };
}
