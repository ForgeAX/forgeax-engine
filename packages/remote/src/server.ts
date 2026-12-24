// @forgeax/engine-remote/src/server — in-process remote eval server.
//
// Wire format: JSON-RPC 2.0 with two methods:
//   - introspect()  -> OpenRPC L2 subset doc
//   - eval({script}) -> eval the script against world/renderer/assets
//
// Lifecycle:
//   startServer({ port, host?, world, renderer?, assets? })
//     -> Promise<Result<ConsoleHandle, RemoteError>>
//
// The sandbox layer is dismantled — eval is full-access (route B).

import { err, ok, type Result } from '@forgeax/engine-types';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import { REMOTE_ERROR_CODE_TO_JSONRPC, REMOTE_ERROR_MESSAGES, RemoteError } from './errors';
import { type ExecuteContext, executeScript } from './execute';
import {
  buildIntrospectDoc,
  isExecutionRoot,
  isProfilerRoot,
  type RemoteRootValues,
} from './introspect';

export type { ComponentIntrospectionDescriptor } from './introspect';
export type { Result };

export type ConsoleHandle = {
  readonly port: number;
  readonly close: () => Promise<void>;
};

export type StartServerOptions = Omit<RemoteRootValues, 'renderer' | 'assets'> &
  Pick<ExecuteContext, 'importModule'> & {
    readonly port: number;
    readonly host?: string;
    readonly renderer?: unknown;
    readonly assets?: unknown;
  };

type JsonRpcRequest = {
  jsonrpc?: unknown;
  method?: unknown;
  params?: unknown;
  id?: unknown;
};

type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: number | string | null;
} & ({ result: unknown } | { error: JsonRpcError });

function inspectorErrorToJsonRpc(e: RemoteError): JsonRpcError {
  return {
    code: REMOTE_ERROR_CODE_TO_JSONRPC[e.code],
    message: REMOTE_ERROR_MESSAGES[e.code],
    data: e.toJSON(),
  };
}

const respondError = (
  id: number | string | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

const respondOk = (id: number | string | null, result: unknown): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  result,
});

const rpcId = (v: unknown): number | string | null =>
  typeof v === 'number' || typeof v === 'string' || v === null ? v : null;

async function handleEnvelope(
  raw: string,
  ctx: {
    readonly roots: RemoteRootValues;
    readonly importModule: ExecuteContext['importModule'];
    readonly host: string;
    readonly port: number;
  },
): Promise<JsonRpcResponse | null> {
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(raw) as JsonRpcRequest;
  } catch {
    return respondError(null, -32700, 'Parse error');
  }
  const id = rpcId(parsed.id);
  if (typeof parsed.method !== 'string') return respondError(id, -32600, 'Invalid Request');
  const isNotification = !('id' in parsed);

  let response: JsonRpcResponse;
  if (parsed.method === 'introspect') {
    response = respondOk(id, buildIntrospectDoc(ctx.host, ctx.port, ctx.roots));
  } else if (parsed.method === 'eval') {
    const script = (parsed.params as { script?: unknown } | undefined)?.script;
    if (typeof script !== 'string') {
      response = respondError(id, -32602, 'Invalid params: eval requires { script: string }');
    } else {
      const result = await executeScript(script, {
        ...ctx.roots,
        ...(ctx.importModule === undefined ? {} : { importModule: ctx.importModule }),
      });
      response = result.ok
        ? respondOk(id, result.value)
        : { jsonrpc: '2.0', id, error: inspectorErrorToJsonRpc(result.error) };
    }
  } else {
    response = respondError(id, -32601, `Method not found: ${parsed.method}`);
  }

  return isNotification ? null : response;
}

/**
 * Start the remote eval WebSocket server.
 */
export function startServer(opts: StartServerOptions): Promise<Result<ConsoleHandle, RemoteError>> {
  return new Promise<Result<ConsoleHandle, RemoteError>>((resolve) => {
    const host = opts.host ?? '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost') {
      console.warn(
        `[@forgeax/engine-remote] WARNING: binding on non-loopback host '${host}'. P0 trusts localhost only.`,
      );
    }
    const wss = new WebSocketServer({
      host,
      port: opts.port,
      path: '/inspector',
      maxPayload: 1 << 20,
      perMessageDeflate: false,
    });

    let currentRoots: RemoteRootValues | undefined = {
      world: opts.world,
      renderer: opts.renderer ?? {},
      assets: opts.assets ?? {},
      ...(opts.rhiCapture === undefined ? {} : { rhiCapture: opts.rhiCapture }),
      ...(isProfilerRoot(opts.profiler) ? { profiler: opts.profiler } : {}),
      ...(isExecutionRoot(opts.execution) ? { execution: opts.execution } : {}),
      ...(opts.simulation === undefined ? {} : { simulation: opts.simulation }),
      ...(opts.plugins === undefined ? {} : { plugins: opts.plugins }),
      ...(opts.introspection === undefined || opts.introspection.length === 0
        ? {}
        : { introspection: opts.introspection }),
    };
    let currentImportModule = opts.importModule;
    let settled = false;
    let closed = false;
    let closePromise: Promise<void> | undefined;
    let boundPort = opts.port;

    wss.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) {
        console.error('[@forgeax/engine-remote] post-startup error:', e);
        return;
      }
      settled = true;
      currentRoots = undefined;
      currentImportModule = undefined;
      const errno = e.code ?? 'unknown';
      resolve(
        err(
          new RemoteError({
            code: 'server-startup-failed',
            expected: 'server starts successfully on requested port',
            hint:
              errno === 'EADDRINUSE'
                ? `port ${opts.port} is already in use; lsof -i :${opts.port} or pick a different port`
                : `listen failed with errno ${errno}; check host '${host}' on this machine; port=${opts.port}`,
          }),
        ),
      );
    });

    wss.on('connection', (ws: WebSocket) => {
      if (closed || currentRoots === undefined) {
        ws.terminate();
        return;
      }
      ws.on('message', (raw) => {
        if (closed || currentRoots === undefined) return;
        const rootsSnapshot = currentRoots;
        const importModuleSnapshot = currentImportModule;
        const text = typeof raw === 'string' ? raw : raw.toString();
        handleEnvelope(text, {
          roots: rootsSnapshot,
          importModule: importModuleSnapshot,
          host,
          port: boundPort,
        })
          .then((response) => {
            if (!closed && response !== null && ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify(response));
            }
          })
          .catch((e: unknown) => {
            if (!closed && ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify(respondError(null, -32603, `Internal error: ${String(e)}`)));
            }
          });
      });
    });

    wss.on('listening', () => {
      if (settled) {
        return;
      }
      settled = true;
      const address = wss.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      boundPort = port;
      const handle: ConsoleHandle = {
        port,
        close: () => {
          if (closePromise !== undefined) return closePromise;
          closed = true;
          currentRoots = undefined;
          currentImportModule = undefined;
          closePromise = new Promise<void>((closeResolve) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(() => closeResolve());
          });
          return closePromise;
        },
      };
      resolve(ok(handle));
    });
  });
}
