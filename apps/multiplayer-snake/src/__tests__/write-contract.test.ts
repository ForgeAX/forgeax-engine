import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { afterEach, describe, expect, it } from 'vitest';
import { gridToWorldPosition, registerSnakePresentation } from '../client';
import clientSource from '../client.ts?raw';
import { createServerWorld } from '../server';
import serverSource from '../server.ts?raw';
import { encodeCommand } from '../shared/commands';
import { encodeSnakePacket, type SnakeWorldState } from '../shared/protocol';
import { SNAKE_MOVE_INTERVAL_SECONDS } from '../shared/rules';
import { SnakeClientSession } from '../shared/session';
import {
  createMemorySocketPair,
  type SnakeServerEvent,
  type SnakeServerTransport,
} from '../shared/transport';

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

function singlePeerTransport(
  hostSocket: ReturnType<typeof createMemorySocketPair>[0],
): SnakeServerTransport {
  return {
    poll: () => {
      const out: SnakeServerEvent[] = [];
      for (const ev of hostSocket.poll()) {
        if (ev.kind === 'open') out.push({ kind: 'peer-connected', connectionId: 1 });
        else if (ev.kind === 'close') out.push({ kind: 'peer-disconnected', connectionId: 1 });
        else out.push({ kind: 'message', connectionId: 1, data: ev.data });
      }
      return out;
    },
    send: (_id, data) => hostSocket.send(data),
    disconnect: () => hostSocket.close(),
    close: () => hostSocket.close(),
  };
}

describe('Snake direct presentation contract', () => {
  it('uses direct Snake session snapshots without @forgeax/engine-net or ECS projection', () => {
    expect(clientSource).toContain('getRecoverySnapshot');
    expect(clientSource).toContain('sendToAuthority');
    expect(clientSource).toContain('ownedResources');
    expect(clientSource).not.toContain('@forgeax/engine-net');
    expect(serverSource).toContain('getRecoverySnapshot');
    expect(serverSource).not.toContain('@forgeax/engine-net');
    expect(serverSource).not.toContain('projectGameState');
  });

  it('branches every session lifecycle and structured failure outcome', () => {
    expect(clientSource).toContain("case 'connecting'");
    expect(clientSource).toContain("case 'resyncing'");
    expect(clientSource).toContain("case 'active'");
    expect(clientSource).toContain("case 'recovering'");
    expect(clientSource).toContain("case 'failed'");
    expect(clientSource).toContain("case 'retired'");
    expect(clientSource).toContain('lastError');
    expect(clientSource).toContain('ownedResources');
  });

  it('maps grid up to visual up', () => {
    expect(gridToWorldPosition(12, 8)).toEqual([0, 0, 0]);
    expect(gridToWorldPosition(12, 7)).toEqual([0, 1, 0]);
    expect(gridToWorldPosition(12, 9)).toEqual([0, -1, 0]);
  });

  it('waits for an accepted baseline before sending one join for the active connection', () => {
    const world = new World({ assets: new AssetRegistry() });
    const [host, socket] = createMemorySocketPair();
    const session = new SnakeClientSession({ socket, sessionId: 7 });
    const stateTarget = { dataset: {}, textContent: '' } as unknown as HTMLElement;
    const sentPayloads: Uint8Array[] = [];
    const origSend = session.sendToAuthority.bind(session);
    session.sendToAuthority = (sid, data) => {
      const result = origSend(sid, data);
      if (result.ok) sentPayloads.push(data);
      return result;
    };

    registerSnakePresentation(world, session, { stateTarget });
    expect(world.update(1).ok).toBe(true);
    expect(sentPayloads).toHaveLength(0);

    const baselineState: SnakeWorldState = {
      tick: 0,
      session: {
        started: true,
        gameplayTick: 0,
        startedAtGameplayTick: 0,
        lastDirectionCommandPlayerNetworkId: 0,
        lastDirectionCommandGameplayTick: 0,
      },
      food: { x: 12, y: 8 },
      snakes: [],
    };
    host
      .send(
        encodeSnakePacket({
          kind: 'baseline',
          sessionId: 7,
          epoch: 0,
          sequence: 1,
          tick: 0,
          state: baselineState,
        }),
      )
      .unwrap();

    expect(world.update(1).ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    expect(stateTarget.dataset.joinSent).toBe('true');
    expect(world.update(1).ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    session.dispose();
  });

  it('applies a real batch then derives only local render components', async () => {
    const [hostSocket, clientSocket] = createMemorySocketPair();
    const authority = await createServerWorld(singlePeerTransport(hostSocket));
    disposals.push(() => authority.host.dispose());
    const world = new World({ assets: new AssetRegistry() });
    const session = new SnakeClientSession({ socket: clientSocket, sessionId: 1 });
    disposals.push(async () => session.dispose());
    const stateTarget = { dataset: {}, textContent: '' } as unknown as HTMLElement;
    const previousDocument = globalThis.document;
    let renderEntities: ReturnType<typeof registerSnakePresentation>;
    Reflect.deleteProperty(globalThis, 'document');
    try {
      renderEntities = registerSnakePresentation(world, session, { stateTarget });
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: previousDocument,
      });
    }

    authority.world.update(1 / 60).unwrap();
    world.update(1 / 60).unwrap();
    expect(session.getRecoverySnapshot().state.kind).toBe('active');
    const join = encodeCommand({ kind: 'join' });
    if (!join.ok) throw join.error;
    session.sendToAuthority(1, join.value).unwrap();
    authority.world.update(1 / 60).unwrap();
    world.update(1 / 60).unwrap();

    const snake = session.latestState?.snakes[0];
    expect(snake).toBeDefined();
    expect(snake?.playerNetworkId).toBe(1);
    expect(renderEntities.size).toBe(3);

    const headEntity = renderEntities.get((snake?.incarnationId ?? 0) * 1024);
    expect(headEntity).toBeDefined();
    if (headEntity !== undefined) {
      expect(world.get(headEntity, MeshRenderer).unwrap().materials).toHaveLength(1);
      expect(world.get(headEntity, MeshRenderer).unwrap().materials[0]).toBeGreaterThan(0);
    }

    hostSocket.close();
    expect(world.update(1 / 60).ok).toBe(true);
    expect(countRenderEntities(world)).toBe(0);
  });

  it('projects stable player identity separately from incarnation id', async () => {
    const [hostSocket, clientSocket] = createMemorySocketPair();
    const authority = await createServerWorld(singlePeerTransport(hostSocket));
    disposals.push(() => authority.host.dispose());
    const session = new SnakeClientSession({ socket: clientSocket, sessionId: 7 });
    disposals.push(async () => session.dispose());

    authority.world.update(1 / 60).unwrap();
    session.receiveEvents();
    const join = encodeCommand({ kind: 'join' });
    if (!join.ok) throw join.error;
    session.sendToAuthority(7, join.value).unwrap();
    authority.world.update(1 / 60).unwrap();
    session.receiveEvents();

    const snake = session.latestState?.snakes[0];
    expect(snake).toEqual(
      expect.objectContaining({
        playerNetworkId: 7,
        incarnationId: expect.any(Number),
      }),
    );
    expect(snake).not.toHaveProperty('color');
  });
});

function countRenderEntities(world: World): number {
  let count = 0;
  const query = world.query({ with: [Transform, MeshFilter, MeshRenderer] }).unwrap();
  for (const _row of query) count += 1;
  return count;
}

describe('Multiplayer Snake presentation glide', () => {
  it('glides a head between accepted cells and snaps on respawn or new epoch baseline', () => {
    const [host, socket] = createMemorySocketPair();
    const session = new SnakeClientSession({ socket, sessionId: 1 });
    const world = new World({ assets: new AssetRegistry() });
    const renderEntities = registerSnakePresentation(world, session);

    const makeState = (x: number, incarnationId = 1): SnakeWorldState => ({
      tick: 1,
      session: {
        started: true,
        gameplayTick: 1,
        startedAtGameplayTick: 0,
        lastDirectionCommandPlayerNetworkId: 0,
        lastDirectionCommandGameplayTick: 0,
      },
      food: { x: 12, y: 8 },
      snakes: [
        {
          playerNetworkId: 1,
          incarnationId,
          direction: 'right',
          score: 0,
          cells: [{ x, y: 8 }],
        },
      ],
    });

    const headX = () => {
      const entity = [...renderEntities.values()][0];
      if (entity === undefined) throw new Error('head was not derived');
      return Number((world.get(entity, Transform).unwrap().pos as ArrayLike<number>)[0]);
    };
    const frame = () => {
      world.update(SNAKE_MOVE_INTERVAL_SECONDS / 4).unwrap();
      return headX();
    };

    host
      .send(
        encodeSnakePacket({
          kind: 'baseline',
          sessionId: 1,
          epoch: 0,
          sequence: 1,
          tick: 1,
          state: makeState(4),
        }),
      )
      .unwrap();
    expect(frame()).toBe(gridToWorldPosition(4, 8)[0]);

    host
      .send(
        encodeSnakePacket({
          kind: 'delta',
          sessionId: 1,
          epoch: 0,
          sequence: 2,
          tick: 2,
          snakes: makeState(5).snakes,
        }),
      )
      .unwrap();
    expect([frame(), frame(), frame(), frame(), frame()]).toEqual(
      [-7.75, -7.5, -7.25, -7, -7].map((x) => expect.closeTo(x, 6)),
    );

    // Respawn / teleport further than 1 cell snaps immediately without sweeping across the board.
    host
      .send(
        encodeSnakePacket({
          kind: 'delta',
          sessionId: 1,
          epoch: 0,
          sequence: 3,
          tick: 3,
          snakes: makeState(20, 2).snakes,
        }),
      )
      .unwrap();
    expect(frame()).toBe(gridToWorldPosition(20, 8)[0]);

    // Fresh baseline at a new epoch snaps immediately without gliding across epochs.
    host
      .send(
        encodeSnakePacket({
          kind: 'baseline',
          sessionId: 1,
          epoch: 1,
          sequence: 1,
          tick: 4,
          state: makeState(21, 2),
        }),
      )
      .unwrap();
    expect(frame()).toBe(gridToWorldPosition(21, 8)[0]);
    expect(session.generation).toBe(2);
    session.dispose();
  });
});
