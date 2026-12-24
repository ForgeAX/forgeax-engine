import { type BackendHost, createBackendHost } from '@forgeax/engine-devkit/host/backend';
import {
  createHostAssembly,
  type HostActivationReport,
  type HostRootDescriptor,
} from '@forgeax/engine-devkit/host/protocol';
import {
  attachHostWebSocketServer,
  createHostTransport,
  type HostTransportServer,
} from '@forgeax/engine-devkit/host/transport';
import {
  defineResource,
  defineSystem,
  FixedTime,
  FixedUpdate,
  World,
  worldPlugin,
} from '@forgeax/engine-ecs';
import type { Context, Plugin } from '@forgeax/engine-plugin';
import { err, ok } from '@forgeax/engine-types';
import { type WebSocket, WebSocketServer } from 'ws';
import { snakeHostRoot } from './host';
import {
  decodeCommand,
  processCommands,
  processJoinCommands,
  processReadyCommands,
} from './shared/commands';
import {
  isTerminalSnakeSessionState,
  SnakeSyncError,
  snapshotSnakeGameState,
} from './shared/protocol';
import { SNAKE_MOVE_INTERVAL_SECONDS, type SnakeGameState, tickSimulation } from './shared/rules';
import { SnakeAuthorityHub, SnakeAuthorityResource } from './shared/session';
import type { SnakeServerEvent, SnakeServerTransport } from './shared/transport';

const SnakeGameResource = defineResource<SnakeGameState>('snake-game');

export interface SnakeServer {
  readonly world: World;
  readonly game: SnakeGameState;
  readonly authority: SnakeAuthorityHub;
  readonly pluginContext: Context;
  readonly host: BackendHost;
  readonly hostTransport: HostTransportServer;
  readonly activationReports: readonly HostActivationReport[];
}

/** The server plugin owns the simulation clock and its reversible timer. */
function snakeSimulationClockPlugin(): Plugin {
  return {
    name: 'snake:simulation-clock',
    inject: ['world'],
    apply(ctx) {
      const timer = setInterval(() => {
        const updated = ctx.world.update(1 / 60);
        if (updated.ok) return;
        console.error(`${updated.error.code}: ${updated.error.hint}`);
        clearInterval(timer);
      }, 1000 / 60);
      ctx.effect(() => () => clearInterval(timer), 'snake/simulation-clock');
    },
  };
}

function initialSnakeCells(index: number) {
  const y = 3 + index * 3;
  return [
    { x: 4, y },
    { x: 3, y },
    { x: 2, y },
  ];
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array)
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}

/** Ordinary ws WebSocketServer wrapped as a bounded SnakeServerTransport. */
export async function listenSnakeWebSocketServer(
  port: number,
  options: { readonly host?: string; readonly maxPeers?: number } = {},
): Promise<{ readonly transport: SnakeServerTransport; readonly port: number }> {
  const host = options.host ?? '127.0.0.1';
  const maxQueuedEvents = 512;
  const maxQueuedBytes = 4 * 1024 * 1024;
  const wsServer = new WebSocketServer({ host, port, perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      wsServer.off('error', onError);
      resolve();
    };
    const onError = (cause: Error) => {
      wsServer.off('listening', onListening);
      reject(cause);
    };
    wsServer.once('listening', onListening);
    wsServer.once('error', onError);
  });

  const address = wsServer.address();
  const boundPort = address && typeof address !== 'string' ? address.port : port;
  const sockets = new Map<number, WebSocket>();
  const events: SnakeServerEvent[] = [];
  let queuedBytes = 0;
  let nextConnectionId = 1;
  let closed = false;

  wsServer.on('connection', (socket) => {
    if (closed) {
      socket.close();
      return;
    }
    const connectionId = nextConnectionId++;
    sockets.set(connectionId, socket);
    events.push({ kind: 'peer-connected', connectionId });

    const drop = () => {
      if (!sockets.delete(connectionId)) return;
      events.push({ kind: 'peer-disconnected', connectionId });
    };

    socket.on('message', (data, isBinary) => {
      if (closed || !sockets.has(connectionId)) return;
      if (!isBinary) {
        socket.close(1003, 'binary frames required');
        drop();
        return;
      }
      const bytes = toBytes(data);
      if (bytes === undefined) {
        socket.close(1003, 'invalid frame');
        drop();
        return;
      }
      if (events.length >= maxQueuedEvents || queuedBytes + bytes.byteLength > maxQueuedBytes) {
        socket.close(1008, 'inbound queue limit exceeded');
        drop();
        return;
      }
      queuedBytes += bytes.byteLength;
      events.push({ kind: 'message', connectionId, data: new Uint8Array(bytes) });
    });
    socket.on('close', drop);
    socket.on('error', () => {
      drop();
      try {
        socket.terminate();
      } catch {
        // Ignore already closed socket.
      }
    });
  });

  const transport: SnakeServerTransport = {
    poll() {
      queuedBytes = 0;
      return events.splice(0);
    },
    send(connectionId, data) {
      if (closed) {
        return err(
          new SnakeSyncError({
            code: 'already-closed',
            expected: 'an open server transport',
            hint: 'server transport is closed',
          }),
        );
      }
      const socket = sockets.get(connectionId);
      if (socket === undefined || socket.readyState !== 1) {
        return err(
          new SnakeSyncError({
            code: 'connection-closed',
            expected: 'an open client socket',
            hint: `connection ${connectionId} is not open`,
          }),
        );
      }
      try {
        socket.send(data, { binary: true });
        return ok(undefined);
      } catch (cause) {
        return err(
          new SnakeSyncError({
            code: 'send-failed',
            expected: 'writable client socket',
            hint: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      }
    },
    disconnect(connectionId) {
      const socket = sockets.get(connectionId);
      if (socket === undefined) return;
      sockets.delete(connectionId);
      try {
        socket.close(1000, 'disconnected by authority');
      } catch {
        // Ignore close error on broken socket.
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets.values()) {
        try {
          socket.close(1000, 'server shutting down');
        } catch {
          // Ignore close error.
        }
      }
      sockets.clear();
      events.length = 0;
      queuedBytes = 0;
      try {
        wsServer.close();
      } catch {
        // Listener may already be closed.
      }
    },
  };

  return { transport, port: boundPort };
}

interface SnakeServerState {
  game?: SnakeGameState;
  world?: World;
  authority?: SnakeAuthorityHub;
}

function configureSnakeServer(
  world: World,
  transport: SnakeServerTransport,
): { readonly game: SnakeGameState; readonly authority: SnakeAuthorityHub } {
  const authority = new SnakeAuthorityHub(transport, {
    maxPeers: 4,
    maxPendingPackets: 32,
    ackRetryIntervalMs: 250,
    maxAckRetries: 6,
  });
  const game: SnakeGameState = {
    tick: 0,
    started: false,
    gameplayTick: 0,
    nextId: 1,
    snakes: new Map(),
    food: { x: 12, y: 8 },
    width: 24,
    height: 16,
    maxPeers: 4,
    seed: 1,
    movementAccumulatorSeconds: SNAKE_MOVE_INTERVAL_SECONDS,
    movementIntervalSeconds: SNAKE_MOVE_INTERVAL_SECONDS,
  };
  world.insertResource(SnakeAuthorityResource, authority);
  world.insertResource(SnakeGameResource, game);
  const readySessions = new Set<number>();

  const fixedTickSystem = defineSystem({
    name: 'snake-fixed-tick',
    queries: [],
    fn: (world) => {
      const hub = world.getResource(SnakeAuthorityResource);
      const activeGame = world.getResource(SnakeGameResource);
      const fixedDeltaSeconds = world.getResource(FixedTime).delta;
      if (isTerminalSnakeSessionState(hub.getRecoverySnapshot().state)) return;

      hub.receiveEvents();
      const wasStarted = activeGame.started;
      const commandMessages = hub.drainCommands();
      const connectedSessions = new Set(hub.getSessionIds());

      for (const sessionId of [...readySessions]) {
        if (!connectedSessions.has(sessionId)) readySessions.delete(sessionId);
      }

      const joined = new Set(activeGame.snakes.keys());
      for (const sessionId of processJoinCommands(commandMessages, connectedSessions))
        joined.add(sessionId);
      for (const sessionId of processReadyCommands(commandMessages, connectedSessions))
        readySessions.add(sessionId);
      for (const sessionId of [...joined]) {
        if (!connectedSessions.has(sessionId)) joined.delete(sessionId);
      }
      for (const sessionId of [...activeGame.snakes.keys()]) {
        if (!joined.has(sessionId)) activeGame.snakes.delete(sessionId);
      }

      for (const sessionId of joined) {
        if (activeGame.snakes.has(sessionId)) continue;
        if (activeGame.snakes.size >= activeGame.maxPeers) continue;
        activeGame.snakes.set(sessionId, {
          sessionId,
          incarnationId: activeGame.nextId++,
          direction: 'right',
          score: 0,
          cells: initialSnakeCells(activeGame.snakes.size),
          respawnAt: null,
        });
        hub.requestBaselineForSession(sessionId);
      }

      if (!activeGame.started && readySessions.size >= 2) {
        activeGame.started = true;
        activeGame.startedAtGameplayTick = activeGame.gameplayTick ?? 0;
      }

      const directions = new Map(
        [...activeGame.snakes.values()].map((snake) => [snake.sessionId, snake.direction]),
      );
      const directionMessages = commandMessages.filter((message) => {
        const decoded = decodeCommand(message.data);
        return decoded.ok && !('kind' in decoded.value);
      });
      for (const [sessionId, direction] of processCommands(directionMessages, directions)) {
        const snake = activeGame.snakes.get(sessionId);
        if (snake === undefined) continue;
        snake.direction = direction;
        activeGame.lastDirectionCommandPlayerNetworkId = sessionId;
        activeGame.lastDirectionCommandGameplayTick = activeGame.gameplayTick ?? 0;
      }

      if (wasStarted) tickSimulation(activeGame, fixedDeltaSeconds);
      hub.publish(snapshotSnakeGameState(activeGame));
    },
  });

  world.addSystem(FixedUpdate, fixedTickSystem);
  return { game, authority };
}

function snakeServerPlugin(
  transport: SnakeServerTransport,
  state: SnakeServerState,
  withClock: boolean,
): Plugin {
  return {
    name: 'snake:server',
    async apply(ctx) {
      const world = new World();
      await ctx.plugin(worldPlugin(world));
      const { game, authority } = configureSnakeServer(world, transport);
      state.world = world;
      state.game = game;
      state.authority = authority;
      ctx.effect(
        () => () => {
          authority.dispose();
        },
        'snake/authority-hub',
      );
      if (withClock) await ctx.plugin(snakeSimulationClockPlugin());
    },
  };
}

/** Keep the host socket listener inside the backend Host Fiber lifetime. */
function snakeHostSocketPlugin(
  socketServer: WebSocketServer,
  transport: HostTransportServer,
): Plugin {
  return {
    name: 'snake:host-websocket',
    apply(ctx) {
      const socketDisposers = new Set<() => void>();
      const onConnection = (socket: WebSocket): void => {
        const dispose = attachHostWebSocketServer(socket, transport);
        socketDisposers.add(dispose);
        socket.once('close', () => socketDisposers.delete(dispose));
      };
      ctx.effect(() => {
        socketServer.on('connection', onConnection);
        return () => {
          socketServer.off('connection', onConnection);
          for (const dispose of socketDisposers) dispose();
          socketDisposers.clear();
          try {
            socketServer.close();
          } catch {
            // The process entry may have closed the listener first.
          }
        };
      }, 'snake/host-websocket');
    },
  };
}

export async function createServerWorld(
  transport: SnakeServerTransport,
  options: {
    readonly withClock?: boolean;
    readonly hostTransport?: HostTransportServer;
    readonly hostSocketServer?: WebSocketServer;
    readonly root?: HostRootDescriptor;
  } = {},
): Promise<SnakeServer> {
  const state: SnakeServerState = {};
  const activationReports: HostActivationReport[] = [];
  const hostTransport = options.hostTransport ?? createHostTransport();
  const host = await createBackendHost({
    assembly: createHostAssembly({ root: options.root ?? snakeHostRoot() }),
    transport: hostTransport,
    startupPlugins: [
      snakeServerPlugin(transport, state, options.withClock ?? false),
      ...(options.hostSocketServer === undefined
        ? []
        : [snakeHostSocketPlugin(options.hostSocketServer, hostTransport)]),
    ],
    onActivationReport: (report) => {
      activationReports.push(report);
    },
  });
  if (state.world === undefined || state.game === undefined || state.authority === undefined)
    throw new Error('snake: server plugin did not publish its World, game state, and authority');
  return {
    world: state.world,
    game: state.game,
    authority: state.authority,
    pluginContext: host.context,
    host,
    hostTransport,
    activationReports,
  };
}

export async function startServer(
  port: number,
  { withClock = true }: { readonly withClock?: boolean } = {},
) {
  const hostTransport = createHostTransport();
  const hostPort = port + 1;
  const hostSocketServer = new WebSocketServer({ host: '127.0.0.1', port: hostPort });
  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      hostSocketServer.off('error', onError);
      resolve();
    };
    const onError = (error: Error) => {
      hostSocketServer.off('listening', onListening);
      reject(error);
    };
    hostSocketServer.once('listening', onListening);
    hostSocketServer.once('error', onError);
  });
  let listened: { readonly transport: SnakeServerTransport; readonly port: number };
  try {
    listened = await listenSnakeWebSocketServer(port, { maxPeers: 4 });
  } catch (error) {
    await new Promise<void>((resolve) => hostSocketServer.close(() => resolve()));
    throw error;
  }
  let server: SnakeServer;
  try {
    server = await createServerWorld(listened.transport, {
      withClock,
      hostTransport,
      hostSocketServer,
    });
  } catch (error) {
    listened.transport.close();
    hostSocketServer.close();
    hostTransport.close('snake backend startup failed');
    throw error;
  }
  return {
    ...server,
    port: listened.port,
    hostPort,
    close: () => server.host.dispose(),
  };
}
