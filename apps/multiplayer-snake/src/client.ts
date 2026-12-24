import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import type { App } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createFrontendHost } from '@forgeax/engine-devkit/host/frontend';
import { createHostAssembly } from '@forgeax/engine-devkit/host/protocol';
import {
  connectHostWebSocket,
  type HostTransportClient,
} from '@forgeax/engine-devkit/host/transport';
import { defineSystem, type EntityHandle, Time, Update, type World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import type { Plugin } from '@forgeax/engine-plugin';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  orthographic,
  type Renderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { SNAKE_HOST_VERSION, snakeHostRoot } from './host';
import { type Direction, encodeCommand, encodeDirectionCommand } from './shared/commands';
import type { SnakeSessionSnapshot, SnakeSessionView } from './shared/protocol';
import { SNAKE_MOVE_INTERVAL_SECONDS } from './shared/rules';
import { SnakeClientResource, SnakeClientSession } from './shared/session';
import {
  createWebSocketSnakeConnector,
  type SnakeSocket,
  type SnakeSocketConnector,
} from './shared/transport';

interface GridGlideTrack {
  incarnation: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  elapsedSeconds: number;
}

/**
 * Game-owned grid glide for snake heads and body cells.
 * Consumes accepted authoritative coordinates and generation facts directly.
 */
class SnakeGridPresentation {
  readonly #tracks = new Map<number, GridGlideTrack>();
  #generation = -1;

  syncGeneration(epoch: number, generation: number): void {
    if (epoch < 0 || generation !== this.#generation) {
      this.#tracks.clear();
      this.#generation = epoch < 0 ? -1 : generation;
    }
  }

  accept(id: number, incarnation: number, x: number, y: number): void {
    const track = this.#tracks.get(id);
    if (track === undefined || track.incarnation !== incarnation) {
      this.#tracks.set(id, {
        incarnation,
        fromX: x,
        fromY: y,
        toX: x,
        toY: y,
        elapsedSeconds: SNAKE_MOVE_INTERVAL_SECONDS,
      });
      return;
    }
    if (track.toX === x && track.toY === y) return;
    const shown = this.#evaluate(track);
    const snap = Math.abs(x - track.toX) > 1 || Math.abs(y - track.toY) > 1;
    track.fromX = snap ? x : shown.x;
    track.fromY = snap ? y : shown.y;
    track.toX = x;
    track.toY = y;
    track.elapsedSeconds = snap ? SNAKE_MOVE_INTERVAL_SECONDS : 0;
  }

  advance(deltaSeconds: number): void {
    if (!(deltaSeconds > 0)) return;
    for (const track of this.#tracks.values()) {
      track.elapsedSeconds = Math.min(
        SNAKE_MOVE_INTERVAL_SECONDS,
        track.elapsedSeconds + deltaSeconds,
      );
    }
  }

  position(
    id: number,
    fallbackX: number,
    fallbackY: number,
  ): { readonly x: number; readonly y: number } {
    const track = this.#tracks.get(id);
    return track === undefined ? { x: fallbackX, y: fallbackY } : this.#evaluate(track);
  }

  prune(liveIds: ReadonlySet<number>): void {
    for (const id of this.#tracks.keys()) {
      if (!liveIds.has(id)) this.#tracks.delete(id);
    }
  }

  clear(): void {
    this.#tracks.clear();
    this.#generation = -1;
  }

  #evaluate(track: GridGlideTrack): { readonly x: number; readonly y: number } {
    const t = Math.min(1, track.elapsedSeconds / SNAKE_MOVE_INTERVAL_SECONDS);
    return {
      x: track.fromX + (track.toX - track.fromX) * t,
      y: track.fromY + (track.toY - track.fromY) * t,
    };
  }
}

export interface ReplicaRenderSinks {
  readonly stateTarget?: HTMLElement;
  readonly directionCommandEvidence?: DirectionCommandEvidence;
}

export interface ReplicatedSnake {
  readonly networkEntityId: number;
  readonly playerNetworkId: number;
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly score: number;
  readonly bodyLength: number;
  readonly direction: Direction;
  readonly color: number;
}

export type { SnakeSessionView };

export interface RenderSnake {
  readonly id: number;
  readonly position: readonly [number, number, number];
  readonly color: number;
}

export interface DirectionCommandEvidence {
  directionCommandSendCount: number;
  lastAttemptedDirection?: Direction;
  lastSendResult?: 'sent' | 'rejected';
}

export type SnakeCommandSession = Pick<
  SnakeClientSession,
  'getRecoverySnapshot' | 'sendToAuthority'
>;

interface SnakeClientPluginState {
  app?: App;
  world?: World;
  renderer?: Renderer;
  dispose?: () => void;
  session?: SnakeClientSession;
  sessionId?: number;
  directionCommandEvidence?: DirectionCommandEvidence;
}

/** Construct the Engine App inside the frontend host's plugin lifetime. */
function snakeAppPlugin(canvas: HTMLCanvasElement, state: SnakeClientPluginState): Plugin {
  return {
    name: 'snake:app',
    async apply(ctx) {
      const created = await createApp(canvas, { context: ctx.root }, forgeaxBundlerAdapter());
      if (!created.ok) throw created.error;
      state.app = created.value;
      state.world = created.value.world;
      state.renderer = created.value.renderer;
      ctx.effect(
        () => () => {
          void created.value.dispose();
        },
        'snake/app',
      );
    },
  };
}

interface SnakeClientPluginOptions {
  readonly socket: SnakeSocket;
  readonly connector?: SnakeSocketConnector;
  readonly hostTransport?: HostTransportClient;
  readonly state: SnakeClientPluginState;
  readonly stateTarget?: HTMLElement;
  readonly directionCommandEvidence: DirectionCommandEvidence;
}

let nextSnakeSessionId = 1;

function allocateSnakeSessionId(): number {
  const random = globalThis.crypto;
  const candidate =
    random === undefined
      ? nextSnakeSessionId
      : 1 + ((random.getRandomValues(new Uint32Array(1))[0] ?? 0) % 0x7fffffff);
  nextSnakeSessionId = candidate >= 0x7fffffff ? 1 : candidate + 1;
  return candidate;
}

/** Own the browser game capability and its WebSocket/App effects as one Fiber. */
function snakeClientPlugin(options: SnakeClientPluginOptions): Plugin {
  return {
    name: 'snake:client',
    inject: ['world'],
    async apply(ctx) {
      const world = ctx.world;
      const sessionId = allocateSnakeSessionId();
      const session = new SnakeClientSession({
        socket: options.socket,
        ...(options.connector === undefined ? {} : { connector: options.connector }),
        sessionId,
      });
      world.insertResource(SnakeClientResource, session);
      const lifecycleTarget = options.stateTarget;
      if (lifecycleTarget !== undefined) {
        lifecycleTarget.dataset.lifecycle = 'renderer-ready';
        lifecycleTarget.dataset.rendererReady = 'true';
      }
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 20] } },
          {
            component: Camera,
            data: orthographic({ left: -13, right: 13, bottom: -9, top: 9, near: 0.1, far: 100 }),
          },
        )
        .unwrap();
      const stateTarget =
        globalThis.document?.querySelector<HTMLElement>('[data-testid="snake-state"]') ?? undefined;
      const sinks: ReplicaRenderSinks = {
        ...(stateTarget === undefined ? {} : { stateTarget }),
        directionCommandEvidence: options.directionCommandEvidence,
      };
      registerSnakePresentation(world, session, sinks);
      const disposeKeyboard = installKeyboardInput(
        session,
        undefined,
        options.directionCommandEvidence,
      );
      options.state.session = session;
      options.state.sessionId = sessionId;
      options.state.directionCommandEvidence = options.directionCommandEvidence;
      ctx.effect(() => () => disposeKeyboard(), 'snake/client-input');
      let retired = false;
      const retire = (): void => {
        if (retired) return;
        retired = true;
        session.dispose();
        options.hostTransport?.close('snake client plugin disposed');
      };
      options.state.dispose = retire;
      ctx.effect(() => retire, 'snake/client-lifecycle');
    },
  };
}

function syncSessionSnapshot(target: HTMLElement, snapshot: SnakeSessionSnapshot): void {
  target.dataset.sessionId = String(snapshot.sessionId);
  target.dataset.pendingPackets = String(snapshot.pendingPackets);
  target.dataset.ownedResources = JSON.stringify(snapshot.ownedResources);
  switch (snapshot.state.kind) {
    case 'connecting':
      target.dataset.lifecycle = 'connecting';
      break;
    case 'resyncing':
      target.dataset.lifecycle = 'resyncing';
      target.dataset.recoveryEpoch = String(snapshot.state.epoch);
      break;
    case 'active':
      target.dataset.lifecycle = 'active';
      target.dataset.recoveryEpoch = String(snapshot.state.epoch);
      target.dataset.recoverySequence = String(snapshot.state.sequence);
      break;
    case 'recovering':
      target.dataset.lifecycle = 'recovering';
      target.dataset.recoveryAttempt = String(snapshot.state.attempt);
      break;
    case 'failed':
      target.dataset.lifecycle = 'failed';
      target.dataset.errorCode = snapshot.state.error.code;
      target.dataset.errorHint = snapshot.state.error.hint;
      break;
    case 'retired':
      target.dataset.lifecycle = 'retired';
      target.dataset.retireReason = snapshot.state.reason;
      break;
  }
  if (snapshot.lastError !== undefined) {
    target.dataset.lastError = snapshot.lastError.code;
    target.dataset.lastErrorHint = snapshot.lastError.hint;
  }
}

/** The simulation grid grows downward; the orthographic world grows upward. */
export function gridToWorldPosition(x: number, y: number): [number, number, number] {
  return [x - 12, 8 - y, 0];
}

export function deriveReplicaRenderState(snakes: readonly ReplicatedSnake[]): RenderSnake[] {
  return snakes.map((snake) => ({
    id: snake.networkEntityId,
    position: [snake.x, snake.y, 0],
    color: snake.playerNetworkId % 2,
  }));
}

export function renderSnakeState(
  target: HTMLElement,
  tick: number,
  snakes: readonly ReplicatedSnake[],
  food?: { readonly x: number; readonly y: number },
  session?: SnakeSessionView,
  localPlayerNetworkId?: number,
): void {
  target.dataset.testid = 'snake-state';
  target.dataset.lifecycle = tick === 0 ? 'waiting' : tick === 1 ? 'gameplay-start' : 'gameplay';
  if (tick === 0) target.dataset.waitingTick = '0';
  if (tick > 0 && target.dataset.gameplayStartTick === undefined)
    target.dataset.gameplayStartTick = String(tick);
  target.textContent = JSON.stringify({
    tick,
    snakes: snakes.map(
      ({ networkEntityId, playerNetworkId, id, x, y, score, bodyLength, direction }) => ({
        id,
        networkEntityId,
        playerNetworkId,
        x,
        y,
        score,
        bodyLength,
        direction,
      }),
    ),
    ...(food === undefined ? {} : { food }),
    ...(session === undefined ? {} : { session }),
  });
  const status = globalThis.document?.querySelector<HTMLElement>('#round-status');
  const scoreboard = globalThis.document?.querySelector<HTMLElement>('#scoreboard');
  if (status !== null && status !== undefined) {
    status.textContent =
      session?.started === false
        ? 'Waiting for a second player…'
        : snakes.length === 0
          ? 'Round resetting…'
          : 'Round in progress';
  }
  if (scoreboard !== null && scoreboard !== undefined) {
    const localPlayer = snakes.find((snake) => snake.playerNetworkId === localPlayerNetworkId);
    scoreboard.replaceChildren(
      ...(localPlayer === undefined
        ? []
        : [
            Object.assign(document.createElement('span'), {
              className: localPlayer.color === 0 ? 'cyan' : 'orange',
              textContent: `You are P${localPlayer.playerNetworkId}`,
            }),
          ]),
      ...snakes.map((snake) => {
        const item = document.createElement('span');
        item.className = snake.color === 0 ? 'cyan' : 'orange';
        item.textContent = `P${snake.playerNetworkId}: ${snake.score}`;
        return item;
      }),
    );
  }
}

export function registerSnakePresentation(
  world: World,
  session: SnakeClientSession,
  sinks: ReplicaRenderSinks = {},
): Map<number, EntityHandle> {
  const sceneAssets = world.assets;
  if (!(sceneAssets instanceof AssetRegistry))
    throw new Error('Scene requires its runtime asset owner');

  const primitiveCube = sceneAssets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
  const hasBrowserVisuals = sinks.stateTarget !== undefined && globalThis.document !== undefined;
  const hideBodyForVisualFalsification =
    globalThis.location?.search.includes('visual-sabotage=hide-body') ?? false;
  const renderEntities = new Map<number, EntityHandle>();
  const presentation = new SnakeGridPresentation();
  let localPlayerNetworkId: number | undefined;
  const snakeMaterials = [
    sceneAssets.create(Materials.unlit([0.13, 0.83, 0.93, 1])).unwrap(),
    sceneAssets.create(Materials.unlit([0.98, 0.45, 0.09, 1])).unwrap(),
  ] as const;
  const snakeBodyMaterials = [
    sceneAssets.create(Materials.unlit([0.05, 0.46, 0.54, 1])).unwrap(),
    sceneAssets.create(Materials.unlit([0.61, 0.24, 0.04, 1])).unwrap(),
  ] as const;
  const foodMaterial = sceneAssets.create(Materials.unlit([0.96, 0.23, 0.38, 1])).unwrap();
  const boundaryMaterial = sceneAssets.create(Materials.unlit([0.2, 0.27, 0.38, 1])).unwrap();
  let foodEntity: EntityHandle | undefined;
  let joinedConnectionOrdinal = -1;
  let readyConnectionOrdinal = -1;

  if (hasBrowserVisuals) {
    foodEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0], scale: [0.55, 0.55, 0.55] } },
        { component: MeshFilter, data: { assetHandle: primitiveCube } },
        { component: MeshRenderer, data: { materials: [foodMaterial] } },
      )
      .unwrap();
    for (const [pos, scale] of [
      [
        [0, -8.5, 0],
        [25, 0.2, 0.2],
      ],
      [
        [0, 8.5, 0],
        [25, 0.2, 0.2],
      ],
      [
        [-12.5, 0, 0],
        [0.2, 17, 0.2],
      ],
      [
        [12.5, 0, 0],
        [0.2, 17, 0.2],
      ],
    ] as const) {
      world
        .spawn(
          { component: Transform, data: { pos, scale } },
          { component: MeshFilter, data: { assetHandle: primitiveCube } },
          { component: MeshRenderer, data: { materials: [boundaryMaterial] } },
        )
        .unwrap();
    }
  }

  function announceToAuthority(
    recovery: SnakeSessionSnapshot,
    gameSession: SnakeSessionView | undefined,
  ): void {
    if (recovery.state.kind !== 'active') return;
    const ordinal = session.connectionOrdinal;
    if (joinedConnectionOrdinal !== ordinal) {
      const join = encodeCommand({ kind: 'join' });
      if (!join.ok) throw join.error;
      const sent = session.sendToAuthority(recovery.sessionId, join.value);
      if (sent.ok) {
        joinedConnectionOrdinal = ordinal;
        readyConnectionOrdinal = -1;
        if (sinks.stateTarget !== undefined) {
          sinks.stateTarget.dataset.lifecycle = 'join-sent';
          sinks.stateTarget.dataset.joinSent = 'true';
          sinks.stateTarget.dataset.waitingTick = '0';
        }
      }
    }
    if (gameSession?.started === false && readyConnectionOrdinal !== ordinal) {
      const ready = encodeCommand({ kind: 'ready' });
      if (!ready.ok) throw ready.error;
      const sent = session.sendToAuthority(recovery.sessionId, ready.value);
      if (sent.ok) readyConnectionOrdinal = ordinal;
    }
  }

  function clearRenderEntities(frameWorld: World): void {
    for (const [, entity] of renderEntities) frameWorld.despawn(entity).unwrap();
    renderEntities.clear();
    presentation.clear();
  }

  const presentationSystem = defineSystem({
    name: 'snake-state-presentation',
    queries: [],
    fn: (world) => {
      session.receiveEvents();
      const recovery = session.getRecoverySnapshot();
      if (sinks.stateTarget !== undefined) syncSessionSnapshot(sinks.stateTarget, recovery);
      const latest = session.latestState;
      announceToAuthority(recovery, latest?.session);

      if (latest === undefined) {
        clearRenderEntities(world);
        if (sinks.stateTarget !== undefined) {
          renderSnakeState(sinks.stateTarget, 0, [], undefined, undefined, localPlayerNetworkId);
          sinks.stateTarget.dataset.renderEntityCount = '0';
        }
        return;
      }

      if (hasBrowserVisuals && latest.session.started === false) {
        clearRenderEntities(world);
        if (sinks.stateTarget !== undefined) {
          renderSnakeState(
            sinks.stateTarget,
            latest.tick,
            [],
            latest.food,
            latest.session,
            localPlayerNetworkId,
          );
          sinks.stateTarget.dataset.renderEntityCount = '0';
        }
        return;
      }

      presentation.syncGeneration(session.epoch, session.generation);
      const liveIds = new Set<number>();
      const snakes: ReplicatedSnake[] = [];

      for (const snake of latest.snakes) {
        const head = snake.cells[0];
        if (head === undefined) continue;
        const headKey = snake.incarnationId * 1024;
        presentation.accept(headKey, snake.incarnationId, head.x, head.y);
        for (let i = 1; i < snake.cells.length; i++) {
          const cell = snake.cells[i];
          if (cell !== undefined) {
            presentation.accept(headKey + i, snake.incarnationId, cell.x, cell.y);
          }
        }
      }
      presentation.advance(world.getResource(Time).delta);

      for (const snake of latest.snakes) {
        const head = snake.cells[0];
        if (head === undefined) continue;
        const color = snake.playerNetworkId % 2;
        const headKey = snake.incarnationId * 1024;
        liveIds.add(headKey);
        snakes.push({
          id: snake.incarnationId,
          networkEntityId: snake.incarnationId,
          playerNetworkId: snake.playerNetworkId,
          x: head.x,
          y: head.y,
          score: snake.score,
          bodyLength: snake.cells.length,
          direction: snake.direction,
          color,
        });
        let headEntity = renderEntities.get(headKey);
        if (headEntity === undefined) {
          headEntity = world
            .spawn(
              { component: Transform, data: { pos: [0, 0, 0] } },
              { component: MeshFilter, data: { assetHandle: primitiveCube } },
              {
                component: MeshRenderer,
                data: { materials: [snakeMaterials[color] ?? snakeMaterials[0]] },
              },
            )
            .unwrap();
          renderEntities.set(headKey, headEntity);
        }
        const shownHead = presentation.position(headKey, head.x, head.y);
        world.set(headEntity, Transform, {
          pos: gridToWorldPosition(shownHead.x, shownHead.y),
        });

        if (!hideBodyForVisualFalsification) {
          for (let i = 1; i < snake.cells.length; i++) {
            const cell = snake.cells[i];
            if (cell === undefined) continue;
            const segKey = headKey + i;
            liveIds.add(segKey);
            let segEntity = renderEntities.get(segKey);
            if (segEntity === undefined) {
              segEntity = world
                .spawn(
                  { component: Transform, data: { pos: [0, 0, 0], scale: [0.9, 0.9, 0.9] } },
                  { component: MeshFilter, data: { assetHandle: primitiveCube } },
                  {
                    component: MeshRenderer,
                    data: { materials: [snakeBodyMaterials[color] ?? snakeBodyMaterials[0]] },
                  },
                )
                .unwrap();
              renderEntities.set(segKey, segEntity);
            }
            const shownSeg = presentation.position(segKey, cell.x, cell.y);
            world.set(segEntity, Transform, {
              pos: gridToWorldPosition(shownSeg.x, shownSeg.y),
              scale: [0.9, 0.9, 0.9],
            });
          }
        }
      }

      presentation.prune(liveIds);
      for (const [id, entity] of renderEntities) {
        if (!liveIds.has(id)) {
          world.despawn(entity).unwrap();
          renderEntities.delete(id);
        }
      }
      if (foodEntity !== undefined) {
        world
          .set(foodEntity, Transform, {
            pos: gridToWorldPosition(latest.food.x, latest.food.y),
            scale: [0.55, 0.55, 0.55],
          })
          .unwrap();
      }
      if (
        localPlayerNetworkId === undefined &&
        sinks.directionCommandEvidence?.lastSendResult === 'sent' &&
        latest.session.lastDirectionCommandPlayerNetworkId > 0
      ) {
        localPlayerNetworkId = latest.session.lastDirectionCommandPlayerNetworkId;
      }
      if (sinks.stateTarget !== undefined) {
        renderSnakeState(
          sinks.stateTarget,
          latest.tick,
          snakes,
          latest.food,
          latest.session,
          localPlayerNetworkId,
        );
        sinks.stateTarget.dataset.renderEntityCount = String(renderEntities.size);
      }
    },
  });

  world.addSystem(Update, presentationSystem);
  return renderEntities;
}

/** Assemble the browser-side Snake client over ordinary WebSocket. */
export async function createClient(canvas: HTMLCanvasElement, url: string, hostUrl: string) {
  const connector = createWebSocketSnakeConnector(url);
  const connected = await connector.connect(new AbortController().signal);
  if (!connected.ok) throw connected.error;
  const hostTransport = await connectHostWebSocket(hostUrl);
  return createClientWithSocket(canvas, connected.value, connector, {
    hostTransport,
  });
}

export async function createClientWithSocket(
  canvas: HTMLCanvasElement,
  socket: SnakeSocket,
  connector?: SnakeSocketConnector,
  options: {
    readonly hostTransport?: HostTransportClient;
  } = {},
) {
  const lifecycleTarget = globalThis.document?.querySelector<HTMLElement>(
    '[data-testid="snake-state"]',
  );
  if (lifecycleTarget !== null && lifecycleTarget !== undefined)
    lifecycleTarget.dataset.lifecycle = 'connecting';
  const stateTarget =
    globalThis.document?.querySelector<HTMLElement>('[data-testid="snake-state"]') ?? undefined;
  const directionCommandEvidence: DirectionCommandEvidence = { directionCommandSendCount: 0 };
  const pluginState: SnakeClientPluginState = {};
  const hostAssembly =
    options.hostTransport === undefined ? createHostAssembly({ root: snakeHostRoot() }) : undefined;
  const frontendHost = await createFrontendHost({
    startupPlugins: [snakeAppPlugin(canvas, pluginState)],
    resolveRoot: async (root) => {
      if (root.program !== 'snake:client' || root.codeRevision !== SNAKE_HOST_VERSION)
        throw new Error('snake frontend program/version mismatch');
      return snakeClientPlugin({
        socket,
        ...(connector === undefined ? {} : { connector }),
        ...(options.hostTransport === undefined ? {} : { hostTransport: options.hostTransport }),
        state: pluginState,
        ...(stateTarget === undefined ? {} : { stateTarget }),
        directionCommandEvidence,
      });
    },
    ...(hostAssembly === undefined ? {} : { assembly: hostAssembly }),
    ...(options.hostTransport === undefined ? {} : { transport: options.hostTransport }),
  });
  const session = pluginState.session;
  const sessionId = pluginState.sessionId;
  const app = pluginState.app;
  const world = pluginState.world;
  const renderer = pluginState.renderer;
  if (
    app === undefined ||
    world === undefined ||
    renderer === undefined ||
    session === undefined ||
    sessionId === undefined
  )
    throw new Error('snake: frontend host did not publish its App, World, renderer, and session');
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pluginState.dispose?.();
    void frontendHost.dispose();
  };
  return {
    app,
    world,
    renderer,
    session,
    sessionId,
    getRecoverySnapshot: () => session.getRecoverySnapshot(),
    dispose,
    directionCommandEvidence,
  };
}

const KEY_DIRECTIONS: Readonly<Record<string, Direction>> = {
  ArrowUp: 'up',
  ArrowRight: 'right',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  w: 'up',
  d: 'right',
  s: 'down',
  a: 'left',
};

export function installKeyboardInput(
  session: SnakeCommandSession,
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  evidence: DirectionCommandEvidence = { directionCommandSendCount: 0 },
): () => void {
  const eventTarget = target ?? globalThis.window;
  if (eventTarget === undefined) return () => {};
  const listener = (event: KeyboardEvent): void => {
    const direction = KEY_DIRECTIONS[event.key];
    if (direction === undefined) {
      evidence.lastSendResult = 'rejected';
      return;
    }
    evidence.lastAttemptedDirection = direction;
    const snapshot = session.getRecoverySnapshot();
    if (snapshot.state.kind !== 'active') {
      evidence.lastSendResult = 'rejected';
      return;
    }
    const encoded = encodeDirectionCommand({ direction });
    if (encoded.ok) {
      const sent = session.sendToAuthority(snapshot.sessionId, encoded.value);
      if (sent.ok) {
        evidence.directionCommandSendCount += 1;
        evidence.lastSendResult = 'sent';
      } else evidence.lastSendResult = 'rejected';
    } else evidence.lastSendResult = 'rejected';
  };
  eventTarget.addEventListener('keydown', listener);
  return () => eventTarget.removeEventListener('keydown', listener);
}
