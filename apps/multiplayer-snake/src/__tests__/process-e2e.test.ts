import { createServer } from 'node:net';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { startAuthority } from '../../scripts/authority-e2e.mjs';
import { startChaosWebSocketProxy } from '../../scripts/chaos-websocket.mjs';
import { encodeCommand } from '../shared/commands';
import { decodeSnakePacket, type SnakeOwnedResources } from '../shared/protocol';
import { SnakeClientSession } from '../shared/session';
import {
  createWebSocketSnakeConnector,
  type SnakeSocket,
  type SnakeSocketConnector,
} from '../shared/transport';

declare function setImmediate(callback: () => void): unknown;
declare const process: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: { write(value: string): void };
};

async function receiveBaseline(
  session: SnakeClientSession,
  peers: readonly ReplicaClient[] = [],
): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (session.getRecoverySnapshot().state.kind !== 'active') {
    for (const peer of peers) peer.session.receiveEvents();
    session.receiveEvents();
    const snapshot = session.getRecoverySnapshot();
    if (snapshot.state.kind === 'failed') throw snapshot.state.error;
    if (Date.now() >= deadline)
      throw new Error('Initial SnakeClientSession baseline was not accepted');
    await yieldToTransport();
  }
}

it('the process authority waits for a frame ACK before publishing another frame', async () => {
  const authority = await startAuthority();
  let client: LegacyProcessClient | undefined;
  try {
    client = await connect(`ws://127.0.0.1:${authority.port}`, 77);
    const packets: { epoch: number; sequence: number }[] = [];
    const deadline = Date.now() + 5_000;
    while (packets.length === 0) {
      for (const event of client.socket.poll()) {
        if (event.kind !== 'message') continue;
        const decoded = decodeSnakePacket(event.data);
        if (decoded.ok && (decoded.value.kind === 'baseline' || decoded.value.kind === 'delta'))
          packets.push(decoded.value);
      }
      if (Date.now() >= deadline) throw new Error('authority did not publish after join');
      await yieldToTransport();
    }
    // Withhold the real ACK for several server ticks, below its 250 ms retry bound.
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const event of client.socket.poll()) {
      if (event.kind !== 'message') continue;
      const decoded = decodeSnakePacket(event.data);
      if (decoded.ok && (decoded.value.kind === 'baseline' || decoded.value.kind === 'delta'))
        packets.push(decoded.value);
    }
    expect(new Set(packets.map(({ epoch, sequence }) => `${epoch}:${sequence}`)).size).toBe(1);
  } finally {
    client?.session.dispose();
    await authority.kill();
  }
});

async function connect(
  url: string,
  sessionId: number,
  peers: readonly ReplicaClient[] = [],
): Promise<LegacyProcessClient> {
  const connector = createWebSocketSnakeConnector(url);
  const connected = await connector.connect(new AbortController().signal);
  if (!connected.ok) throw connected.error;
  const packets: PacketObservation[] = [];
  const observedSocket = observeSocket(connected.value, packets);
  const session = new SnakeClientSession({ socket: observedSocket, sessionId });
  await receiveBaseline(session, peers);
  const join = encodeCommand({ kind: 'join' });
  if (!join.ok) throw join.error;
  const joined = session.sendToAuthority(session.getRecoverySnapshot().sessionId, join.value);
  if (!joined.ok) throw joined.error;
  return {
    socket: observedSocket,
    session,
    packets,
  };
}

interface AuthorityObservation {
  readonly kind: 'authority-net-session';
  readonly epoch: number;
  readonly pendingPackets: number;
  readonly peerIds: readonly number[];
  readonly ownedResources?: { readonly ledgers: number };
}

interface AuthorityProcess {
  readonly process: { readonly exitCode: number | null };
  readonly port: number;
  readonly kill: () => Promise<void>;
  readonly observations: () => readonly AuthorityObservation[];
}

interface ReplicaClient {
  readonly socket: SnakeSocket;
  readonly session: SnakeClientSession;
}

interface LegacyProcessClient extends ReplicaClient {
  readonly packets: PacketObservation[];
}

interface PacketObservation {
  readonly kind: 'baseline' | 'delta';
  readonly epoch: number;
  readonly sequence: number;
}

interface SessionObservation {
  readonly state: string;
  readonly sessionId: number;
  readonly epoch: number;
  readonly sequence: number;
  readonly pendingPackets: number;
  readonly acknowledgedSequence: number;
  readonly reconnectAttempts: number;
  readonly ownedResources: SnakeOwnedResources;
}

interface ProcessSessionClient {
  readonly socket: SnakeSocket;
  readonly session: SnakeClientSession;
  readonly initialSocket: SnakeSocket;
  readonly transport: {
    socket: SnakeSocket;
    replacementPacketStart?: number;
  };
  readonly connector: SnakeSocketConnector;
  readonly packets: PacketObservation[];
  readonly observations: SessionObservation[];
  replacementJoinSent: boolean;
}

function semanticState(client: ReplicaClient) {
  const latest = client.session.latestState;
  if (latest === undefined) return [];
  return latest.snakes
    .map((snake) => ({
      playerNetworkId: snake.playerNetworkId,
      x: snake.cells[0]?.x ?? 0,
      y: snake.cells[0]?.y ?? 0,
      score: snake.score,
    }))
    .sort((a, b) => a.playerNetworkId - b.playerNetworkId);
}

function playerIds(client: ReplicaClient) {
  return semanticState(client)
    .map((state) => state.playerNetworkId)
    .filter((playerNetworkId) => playerNetworkId !== 0)
    .sort((left, right) => left - right);
}

function waiting(client: ReplicaClient) {
  const session = client.session.latestState?.session;
  return session?.started === false && session.gameplayTick === 0;
}

function report(line: string): void {
  process.stdout.write(`${line}\n`);
}

function observeSocket(socket: SnakeSocket, packets: PacketObservation[]): SnakeSocket {
  return {
    poll: () => {
      const events = socket.poll();
      for (const event of events) {
        if (event.kind !== 'message') continue;
        const decoded = decodeSnakePacket(event.data);
        if (!decoded.ok || (decoded.value.kind !== 'baseline' && decoded.value.kind !== 'delta'))
          continue;
        packets.push({
          kind: decoded.value.kind,
          epoch: decoded.value.epoch,
          sequence: decoded.value.sequence,
        });
      }
      return events;
    },
    send: (data) => socket.send(data),
    close: () => socket.close(),
  };
}

async function connectSession(url: string): Promise<ProcessSessionClient> {
  const publicConnector = createWebSocketSnakeConnector(url);
  const initialResult = await publicConnector.connect(new AbortController().signal);
  if (!initialResult.ok) throw initialResult.error;
  const packets: PacketObservation[] = [];
  const transport: ProcessSessionClient['transport'] = {
    socket: observeSocket(initialResult.value, packets),
  };
  const connector: SnakeSocketConnector = {
    connect: async (signal) => {
      const result = await publicConnector.connect(signal);
      if (!result.ok) return result;
      transport.replacementPacketStart = packets.length;
      const socket = observeSocket(result.value, packets);
      transport.socket = socket;
      return ok(socket);
    },
  };
  const session = new SnakeClientSession({
    socket: transport.socket,
    connector,
    sessionId: 1,
    maxPendingPackets: 32,
    recovery: { reconnectDelaysMs: [0] },
  });
  await receiveBaseline(session);
  const sessionId = session.getRecoverySnapshot().sessionId;
  const join = encodeCommand({ kind: 'join' });
  if (!join.ok) throw join.error;
  const joined = session.sendToAuthority(sessionId, join.value);
  if (!joined.ok) throw joined.error;
  return {
    socket: transport.socket,
    session,
    initialSocket: transport.socket,
    transport,
    connector,
    packets,
    observations: [],
    replacementJoinSent: false,
  };
}

function observeSession(client: ProcessSessionClient): void {
  const snapshot = client.session.getRecoverySnapshot();
  const observation: SessionObservation = {
    state: snapshot.state.kind,
    sessionId: snapshot.sessionId,
    epoch: snapshot.epoch,
    sequence: snapshot.sequence,
    pendingPackets: snapshot.pendingPackets,
    acknowledgedSequence: snapshot.acknowledgedSequence,
    reconnectAttempts: snapshot.reconnectAttempts,
    ownedResources: snapshot.ownedResources,
  };
  const previous = client.observations.at(-1);
  if (JSON.stringify(previous) !== JSON.stringify(observation))
    client.observations.push(observation);
}

function prepareReplacementJoin(client: ProcessSessionClient): void {
  if (client.replacementJoinSent || client.transport.replacementPacketStart === undefined) return;
  if (client.transport.socket === client.initialSocket) return;
  const snapshot = client.session.getRecoverySnapshot();
  const join = encodeCommand({ kind: 'join' });
  if (!join.ok) throw join.error;
  const sent = client.session.sendToAuthority(snapshot.sessionId, join.value);
  if (sent.ok) client.replacementJoinSent = true;
}

async function pumpProcessUntil(
  clients: readonly ProcessSessionClient[],
  ready: () => boolean,
  diagnostic: () => unknown = () => undefined,
): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (!ready()) {
    for (const client of clients) client.session.receiveEvents();
    for (const client of clients) {
      prepareReplacementJoin(client);
      observeSession(client);
    }
    if (Date.now() > deadline) {
      report(
        `[m16-net] timeout: ${JSON.stringify({
          clients: clients.map((client) => ({
            session: client.session.getRecoverySnapshot(),
            packetTail: client.packets.slice(-5),
            observationTail: client.observations.slice(-5),
          })),
          authority: diagnostic(),
        })}`,
      );
      throw new Error('same-session process recovery timeout');
    }
    await yieldToTransport();
  }
}

async function pumpUntil(
  clients: LegacyProcessClient[],
  ready: () => boolean,
  diagnostic: () => unknown = () => undefined,
): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (!ready()) {
    for (const client of clients) client.session.receiveEvents();
    if (Date.now() > deadline) {
      report(
        `[m16-net] legacy timeout: ${JSON.stringify({
          clients: clients.map((client) => ({
            session: client.session.getRecoverySnapshot(),
            packetTail: client.packets.slice(-5),
          })),
          authority: diagnostic(),
        })}`,
      );
      throw new Error('process lifecycle timeout');
    }
    await yieldToTransport();
  }
}

function yieldToTransport(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

type ChaosClient = ProcessSessionClient | LegacyProcessClient;

function assertM17Control(name: string, condition: boolean, detail: string): void {
  if (!condition) {
    const prefix = process.env.M17_SABOTAGE === name ? 'm17-sabotage' : 'm17-control';
    throw new Error(`[${prefix}:${name}] ${detail}`);
  }
}

async function pumpChaosUntil(
  clients: readonly ChaosClient[],
  ready: () => boolean,
  diagnostic: () => unknown = () => undefined,
): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (!ready()) {
    for (const client of clients) client.session.receiveEvents();
    for (const client of clients) {
      if ('transport' in client) {
        prepareReplacementJoin(client);
        observeSession(client);
      }
    }
    if (Date.now() > deadline) {
      report(
        `[m17-net] timeout: ${JSON.stringify({
          clients: clients.map((client) => ({
            session: client.session.getRecoverySnapshot(),
            packetTail: client.packets.slice(-8),
            ...('transport' in client ? { observationTail: client.observations.slice(-8) } : {}),
          })),
          authority: diagnostic(),
        })}`,
      );
      throw new Error('M17 real WebSocket chaos timeout');
    }
    await yieldToTransport();
  }
}

describe('multiplayer snake process E2E', () => {
  it.each([
    0, 1,
  ])('recovers authority startup when another process owns listener %s', async (offset) => {
    const occupied = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve, reject) => {
      occupied.once('listening', resolve);
      occupied.once('error', reject);
    });
    const address = occupied.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP listener');
    let authority: (AuthorityProcess & { startupAttempts: number }) | undefined;
    try {
      authority = (await startAuthority({
        port: address.port - offset,
      })) as unknown as AuthorityProcess & { startupAttempts: number };
      expect(authority.port + offset).not.toBe(address.port);
      expect(authority.startupAttempts).toBeGreaterThanOrEqual(2);
      expect(authority.startupAttempts).toBeLessThanOrEqual(3);
      expect(occupied.address()).toEqual(address);
    } finally {
      await authority?.kill();
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it.each([
    true,
    false,
  ])('bounds repeated real collisions and retains the occupied service (recover=%s)', async (recover) => {
    const occupied = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve, reject) => {
      occupied.once('listening', resolve);
      occupied.once('error', reject);
    });
    const address = occupied.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP listener');
    const retryBlocker = createServer();
    let authority: Awaited<ReturnType<typeof startAuthority>> | undefined;
    const random = Math.random;
    try {
      for (let port = 31_000; port < 31_100; port += 2) {
        try {
          await new Promise<void>((resolve, reject) => {
            retryBlocker.once('error', reject);
            retryBlocker.listen(port, '127.0.0.1', resolve);
          });
          break;
        } catch (error) {
          if ((error as { code?: string }).code !== 'EADDRINUSE') throw error;
        }
      }
      const retryAddress = retryBlocker.address();
      if (retryAddress === null || typeof retryAddress === 'string')
        throw new Error('bounded retry-listener admission failed');
      let fallbackCalls = 0;
      Math.random = () => {
        if (++fallbackCalls === 2 && recover) retryBlocker.close();
        return (retryAddress.port - 20_000) / 20_000;
      };
      if (recover) {
        authority = await startAuthority({ port: address.port });
        expect(authority.startupAttempts).toBe(3);
        expect(authority.port).toBe(retryAddress.port);
      } else {
        await expect(startAuthority({ port: address.port })).rejects.toMatchObject({
          code: expect.stringMatching(/^(EADDRINUSE|connection-failed)$/),
        });
        expect(retryBlocker.address()).toEqual(retryAddress);
      }
      expect(fallbackCalls).toBe(2);
      expect(occupied.address()).toEqual(address);
    } finally {
      Math.random = random;
      await authority?.kill();
      if (retryBlocker.listening)
        await new Promise<void>((resolve) => retryBlocker.close(() => resolve()));
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it('converges two real WebSocket clients across join, growth, death, respawn, late join, and disconnect', async () => {
    const authority = (await startAuthority()) as unknown as AuthorityProcess;
    const clients: Array<Awaited<ReturnType<typeof connect>>> = [];
    try {
      const url = `ws://127.0.0.1:${authority.port}`;
      clients.push(await connect(url, 1));
      clients.push(await connect(url, 2, clients));
      await pumpUntil(
        clients,
        () => clients.every(waiting),
        () => authority.observations().slice(-8),
      );
      for (const client of clients) {
        const ready = encodeCommand({ kind: 'ready' });
        if (!ready.ok) throw ready.error;
        const sent = client.session.sendToAuthority(
          client.session.getRecoverySnapshot().sessionId,
          ready.value,
        );
        if (!sent.ok) throw sent.error;
      }
      await pumpUntil(
        clients,
        () =>
          clients.every(
            (client) =>
              playerIds(client).length === 2 && (client.session.latestState?.tick ?? 0) > 0,
          ),
        () => authority.observations().slice(-8),
      );
      const first = clients[0];
      const second = clients[1];
      if (!first || !second) throw new Error('clients failed to connect');
      expect(first.session.latestState?.tick ?? 0).toBeGreaterThan(0);
      expect(semanticState(first)).toEqual(semanticState(second));

      const late = await connect(url, 3, clients);
      clients.push(late);
      await pumpUntil(
        clients,
        () => clients.every((client) => playerIds(client).length === 3),
        () => authority.observations().slice(-8),
      );
      expect(playerIds(late)).toEqual(playerIds(first));

      const removedClient = clients[1];
      if (removedClient === undefined) throw new Error('second client is missing');
      const removedPlayer = playerIds(removedClient).at(0);
      if (removedPlayer === undefined) throw new Error('second client has no live snake');
      removedClient.socket.close();
      for (let index = 0; index < 30; index += 1) {
        first.session.receiveEvents();
        late.session.receiveEvents();
        await yieldToTransport();
      }
      expect(
        playerIds(late).filter((playerNetworkId) => playerNetworkId !== removedPlayer),
      ).toEqual(playerIds(first).filter((playerNetworkId) => playerNetworkId !== removedPlayer));
    } finally {
      for (const client of clients) client.session.dispose();
      await authority.kill();
    }
  }, 180_000);

  it('recovers one SnakeClientSession across a real Node WebSocket replacement', async () => {
    const authority = (await startAuthority()) as unknown as AuthorityProcess;
    let primary: ProcessSessionClient | undefined;
    try {
      primary = await connectSession(`ws://127.0.0.1:${authority.port}`);
      const activePrimary = primary;
      observeSession(activePrimary);
      const originalConnector = activePrimary.connector;
      await pumpProcessUntil(
        [activePrimary],
        () => {
          const snapshot = activePrimary.session.getRecoverySnapshot();
          return (
            snapshot.state.kind === 'active' &&
            playerIds(activePrimary).length === 1 &&
            activePrimary.packets.some((packet) => packet.kind === 'baseline') &&
            activePrimary.packets.some((packet) => packet.kind === 'delta')
          );
        },
        () => authority.observations().slice(-8),
      );
      const initialSnapshot = activePrimary.session.getRecoverySnapshot();
      const initialOrdinal = activePrimary.session.connectionOrdinal;
      const initialSessionId = initialSnapshot.sessionId;
      const initialEpoch = initialSnapshot.epoch;
      activePrimary.transport.socket.close();

      await pumpProcessUntil(
        [activePrimary],
        () => {
          const snapshot = activePrimary.session.getRecoverySnapshot();
          const replacementStart = activePrimary.transport.replacementPacketStart;
          const replacementPackets =
            replacementStart === undefined ? [] : activePrimary.packets.slice(replacementStart);
          return (
            snapshot.state.kind === 'active' &&
            snapshot.sessionId === initialSessionId &&
            snapshot.epoch > initialEpoch &&
            activePrimary.session.connectionOrdinal > initialOrdinal &&
            replacementPackets.some((packet) => packet.kind === 'delta') &&
            semanticState(activePrimary).length === 1
          );
        },
        () => authority.observations().slice(-8),
      );

      const finalSnapshot = activePrimary.session.getRecoverySnapshot();
      const replacementStart = activePrimary.transport.replacementPacketStart;
      if (replacementStart === undefined)
        throw new Error('replacement connector call was not observed');
      const replacementPackets = activePrimary.packets.slice(replacementStart);
      const firstReplacementPacket = replacementPackets[0];
      expect(firstReplacementPacket?.kind).toBe('baseline');
      expect(firstReplacementPacket?.sequence).toBe(1);
      expect(firstReplacementPacket?.epoch).toBeGreaterThan(initialEpoch);
      const firstDeltaIndex = replacementPackets.findIndex((packet) => packet.kind === 'delta');
      expect(firstDeltaIndex).toBeGreaterThan(0);
      expect(
        replacementPackets.slice(0, firstDeltaIndex).every((packet) => packet.kind === 'baseline'),
      ).toBe(true);
      expect(finalSnapshot.state.kind).toBe('active');
      expect(finalSnapshot.sessionId).toBe(initialSessionId);
      expect(activePrimary.connector).toBe(originalConnector);
      expect(
        activePrimary.observations.some((observation) => observation.state === 'recovering'),
      ).toBe(true);
      expect(
        activePrimary.observations.some((observation) => observation.state === 'resyncing'),
      ).toBe(true);

      await pumpProcessUntil(
        [activePrimary],
        () =>
          authority
            .observations()
            .some(
              (observation) =>
                observation.kind === 'authority-net-session' &&
                observation.epoch >= finalSnapshot.epoch &&
                observation.pendingPackets === 0 &&
                observation.ownedResources?.ledgers === 0,
            ),
        () => authority.observations().slice(-8),
      );

      activePrimary.session.dispose();
      const disposed = activePrimary.session.getRecoverySnapshot();
      expect(disposed.state.kind).toBe('retired');
      expect(disposed.ownedResources).toEqual({
        pendingConnects: 0,
        timers: 0,
        ledgers: 0,
        callbacks: 0,
      });
      await authority.kill();
      expect(authority.process.exitCode).toBe(0);
    } finally {
      primary?.session.dispose();
      if (authority.process.exitCode === null) await authority.kill();
    }
  }, 30_000);

  it('M17 real WebSocket chaos gauntlet converges with bounded recovery and cleanup', async () => {
    const repeats = Number(process.env.M17_REPEATS ?? 3);
    const evidence: Array<Record<string, unknown>> = [];
    const readyCommand = encodeCommand({ kind: 'ready' });
    if (!readyCommand.ok) throw readyCommand.error;

    for (let repeat = 0; repeat < repeats; repeat += 1) {
      const authority = (await startAuthority()) as unknown as AuthorityProcess;
      const proxy = await startChaosWebSocketProxy({
        targetUrl: `ws://127.0.0.1:${authority.port}`,
        mode: process.env.M17_CHAOS_MODE ?? 'all',
        sabotage: process.env.M17_SABOTAGE ?? '',
        delayMs: 40,
      });
      const clients: ChaosClient[] = [];
      let primary: ProcessSessionClient | undefined;
      let observer: LegacyProcessClient | undefined;
      let late: LegacyProcessClient | undefined;
      try {
        primary = await connectSession(proxy.url);
        observer = await connect(proxy.url, 2, [primary]);
        const activePrimary = primary;
        const activeObserver = observer;
        clients.push(activePrimary, activeObserver);
        await pumpChaosUntil(
          clients,
          () => clients.every(waiting),
          () => ({ authority: authority.observations().slice(-8), proxy: proxy.snapshot() }),
        );
        for (const client of clients) {
          const sent = client.session.sendToAuthority(
            client.session.getRecoverySnapshot().sessionId,
            readyCommand.value,
          );
          if (!sent.ok) throw sent.error;
        }
        await pumpChaosUntil(
          clients,
          () =>
            clients.every((client) => {
              const snapshot = client.session.getRecoverySnapshot();
              return (
                snapshot.state.kind === 'active' &&
                playerIds(client).length === 2 &&
                client.packets.some((packet) => packet.kind === 'baseline') &&
                client.packets.some((packet) => packet.kind === 'delta')
              );
            }),
          () => ({ authority: authority.observations().slice(-8), proxy: proxy.snapshot() }),
        );
        const initialSnapshot = activePrimary.session.getRecoverySnapshot();
        const initialEpoch = initialSnapshot.epoch;
        const initialOrdinal = activePrimary.session.connectionOrdinal;

        const disconnected = proxy.disconnectSession(initialSnapshot.sessionId);
        if (!disconnected) {
          if (process.env.M17_SABOTAGE === 'm17-disconnect-recovery') {
            throw new Error(
              '[m17-sabotage:m17-disconnect-recovery] the disconnect control was intentionally suppressed',
            );
          }
          throw new Error('M17 proxy could not disconnect the primary session');
        }

        if (process.env.M17_SABOTAGE === 'm17-out-of-order-baseline') {
          await pumpChaosUntil(
            clients,
            () => activePrimary.session.getRecoverySnapshot().state.kind === 'failed',
            () => authority.observations().slice(-8),
          );
          const failed = activePrimary.session.getRecoverySnapshot();
          expect(failed.state.kind).toBe('failed');
          expect(failed.lastError?.code).toBe('session-illegal-transition');
          throw new Error(
            '[m17-sabotage:m17-out-of-order-baseline] new-epoch delta was delivered before baseline and was rejected structurally',
          );
        }

        await pumpChaosUntil(
          clients,
          () => {
            const snapshot = activePrimary.session.getRecoverySnapshot();
            const replacementStart = activePrimary.transport.replacementPacketStart;
            const replacementPackets =
              replacementStart === undefined ? [] : activePrimary.packets.slice(replacementStart);
            return (
              snapshot.state.kind === 'active' &&
              snapshot.epoch > initialEpoch &&
              replacementStart !== undefined &&
              replacementPackets.some((packet) => packet.kind === 'delta') &&
              playerIds(activePrimary).length === 2 &&
              playerIds(activeObserver).length === 2
            );
          },
          () => ({ authority: authority.observations().slice(-8), proxy: proxy.snapshot() }),
        );
        const replacementSnapshot = activePrimary.session.getRecoverySnapshot();
        const replacementStart = activePrimary.transport.replacementPacketStart;
        if (replacementStart === undefined)
          throw new Error('M17 replacement connector call is missing');
        const replacementPackets = activePrimary.packets.slice(replacementStart);
        const replacementEpoch = replacementSnapshot.epoch;
        const firstCurrentEpochIndex = replacementPackets.findIndex(
          (packet) => packet.epoch === replacementEpoch,
        );
        const firstCurrentEpochPacket = replacementPackets[firstCurrentEpochIndex];
        const firstCurrentEpochDelta = replacementPackets.findIndex(
          (packet) => packet.epoch === replacementEpoch && packet.kind === 'delta',
        );
        expect(firstCurrentEpochPacket?.kind).toBe('baseline');
        expect(firstCurrentEpochPacket?.sequence).toBe(1);
        expect(firstCurrentEpochDelta).toBeGreaterThan(firstCurrentEpochIndex);
        expect(
          replacementPackets
            .slice(firstCurrentEpochIndex, firstCurrentEpochDelta)
            .every((packet) => packet.kind === 'baseline'),
        ).toBe(true);
        expect(replacementPackets.some((packet) => packet.epoch < replacementEpoch)).toBe(true);
        expect(
          activePrimary.observations.some((observation) => observation.state === 'recovering'),
        ).toBe(true);
        expect(
          activePrimary.observations.some((observation) => observation.state === 'resyncing'),
        ).toBe(true);
        expect(activePrimary.session.connectionOrdinal).toBeGreaterThan(initialOrdinal);

        proxy.markLateJoin();
        late = await connect(proxy.url, 3, clients);
        const activeLate = late;
        clients.push(activeLate);
        await pumpChaosUntil(
          clients,
          () =>
            clients.every((client) => playerIds(client).length === 3) &&
            clients.every(
              (client) => client.session.getRecoverySnapshot().state.kind === 'active',
            ) &&
            activeLate.packets.some((packet) => packet.kind === 'delta') &&
            JSON.stringify(semanticState(activePrimary)) ===
              JSON.stringify(semanticState(activeObserver)) &&
            JSON.stringify(semanticState(activePrimary)) ===
              JSON.stringify(semanticState(activeLate)),
          () => authority.observations().slice(-8),
        );
        const lateDataPackets = activeLate.packets;
        expect(lateDataPackets[0]?.kind).toBe('baseline');
        expect(lateDataPackets[0]?.sequence).toBe(1);
        expect(lateDataPackets.some((packet) => packet.kind === 'delta')).toBe(true);
        expect(semanticState(activePrimary)).toEqual(semanticState(activeObserver));
        expect(semanticState(activePrimary)).toEqual(semanticState(activeLate));

        const assertBaselineFirstForEveryEpoch = (client: ChaosClient): boolean => {
          const packetsByEpoch = new Map<number, PacketObservation[]>();
          for (const packet of client.packets) {
            const packets = packetsByEpoch.get(packet.epoch) ?? [];
            packets.push(packet);
            packetsByEpoch.set(packet.epoch, packets);
          }
          return [...packetsByEpoch.values()].every((packets) => {
            const first = packets[0];
            if (first?.kind !== 'baseline' || first.sequence !== 1) return false;
            const firstDelta = packets.findIndex((packet) => packet.kind === 'delta');
            return firstDelta === -1 || firstDelta > 0;
          });
        };
        expect(clients.every(assertBaselineFirstForEveryEpoch)).toBe(true);

        const proxyEvidence = proxy.snapshot();
        const duplicateKeys = new Set(
          activePrimary.packets
            .reduce((counts, packet) => {
              const key = `${packet.epoch}:${packet.sequence}`;
              counts.set(key, (counts.get(key) ?? 0) + 1);
              return counts;
            }, new Map<string, number>())
            .entries(),
        );
        const duplicateWireIdentity = [...duplicateKeys].some(([, count]) => count > 1);
        const duplicateWireKeys = [...duplicateKeys]
          .filter(([, count]) => count > 1)
          .map(([key]) => key);
        const uniqueReplicaRows = clients.every((client) => {
          const players = semanticState(client).map((row) => row.playerNetworkId);
          return new Set(players).size === players.length;
        });
        const disconnectRecovery =
          proxyEvidence.controls.disconnect.delivered > 0 &&
          activePrimary.session.getRecoverySnapshot().epoch > initialEpoch &&
          activePrimary.observations.some((observation) => observation.state === 'recovering') &&
          activePrimary.observations.some((observation) => observation.state === 'resyncing');
        const duplicateExactlyOnce =
          proxyEvidence.controls.duplicate.copies > 0 && duplicateWireIdentity && uniqueReplicaRows;
        const staleOutOfOrder =
          proxyEvidence.controls['out-of-order'].staleReplayed > 0 &&
          replacementPackets.some((packet) => packet.epoch < replacementEpoch);
        const delayedDelivery =
          proxyEvidence.controls['delayed-delivery'].delayedFrames > 0 &&
          proxyEvidence.controls['delayed-delivery'].maxDelayMs >= proxyEvidence.delayMs;
        const lateJoinBaseline =
          proxyEvidence.controls['late-join'].observed > 0 &&
          lateDataPackets[0]?.kind === 'baseline' &&
          lateDataPackets[0]?.sequence === 1;
        assertM17Control(
          'm17-disconnect-recovery',
          disconnectRecovery,
          `proxy=${JSON.stringify(proxyEvidence.controls.disconnect)} lifecycle=${JSON.stringify(activePrimary.observations)}`,
        );
        assertM17Control(
          'm17-duplicate-exactly-once',
          duplicateExactlyOnce,
          `duplicate=${JSON.stringify(proxyEvidence.controls.duplicate)} uniqueReplicaRows=${uniqueReplicaRows} duplicateWireIdentity=${duplicateWireIdentity}`,
        );
        assertM17Control(
          'm17-out-of-order-baseline',
          staleOutOfOrder,
          `outOfOrder=${JSON.stringify(proxyEvidence.controls['out-of-order'])} replacementPackets=${JSON.stringify(replacementPackets)}`,
        );
        assertM17Control(
          'm17-delayed-delivery',
          delayedDelivery,
          `delayed=${JSON.stringify(proxyEvidence.controls['delayed-delivery'])}`,
        );
        assertM17Control(
          'm17-late-join-baseline',
          lateJoinBaseline,
          `lateJoin=${JSON.stringify(proxyEvidence.controls['late-join'])} packets=${JSON.stringify(lateDataPackets)}`,
        );

        const allSessionObservations = clients.flatMap((client) =>
          'transport' in client ? client.observations : [],
        );
        const maxPendingPackets = Math.max(
          ...allSessionObservations.map((observation) => observation.pendingPackets),
          ...authority.observations().map((observation) => observation.pendingPackets),
        );
        expect(maxPendingPackets).toBeLessThanOrEqual(replacementSnapshot.maxPendingPackets);
        await pumpChaosUntil(
          clients,
          () =>
            authority
              .observations()
              .some(
                (observation) =>
                  observation.peerIds.length === 3 &&
                  observation.pendingPackets === 0 &&
                  observation.ownedResources?.ledgers === 0,
              ),
          () => authority.observations().slice(-8),
        );
        const authorityObservations = authority.observations();
        const finalConvergence = semanticState(activePrimary);

        for (const client of clients) client.session.dispose();
        const clientCleanup = clients.map((client) => client.session.getRecoverySnapshot());
        await proxy.close();
        await authority.kill();
        const proxyCleanup = proxy.snapshot();
        expect(clientCleanup.every((snapshot) => snapshot.state.kind === 'retired')).toBe(true);
        expect(
          clientCleanup.every((snapshot) =>
            Object.values(snapshot.ownedResources).every((value) => value === 0),
          ),
        ).toBe(true);
        expect(proxyCleanup.resources).toMatchObject({
          connections: 0,
          upstreamSockets: 0,
          timers: 0,
          queuedFrames: 0,
          lateJoinPending: false,
          serverListening: false,
        });
        expect(authority.process.exitCode).toBe(0);
        evidence.push({
          repeat: repeat + 1,
          transport: 'real-node-websocket-process-via-chaos-proxy',
          controls: proxyEvidence.controls,
          replacementPackets,
          latePackets: lateDataPackets,
          acceptedMutationIdentities: {
            uniqueWireKeys: duplicateKeys.size,
            duplicateWireKeys,
            replicaRowsUnique: uniqueReplicaRows,
          },
          convergence: finalConvergence,
          maxPendingPackets,
          authorityPendingDrained: authorityObservations.some(
            (observation) =>
              observation.peerIds.length === 3 &&
              observation.pendingPackets === 0 &&
              observation.ownedResources?.ledgers === 0,
          ),
          cleanup: {
            clients: clientCleanup,
            proxy: proxyCleanup,
            authorityExitCode: authority.process.exitCode,
          },
        });
        report(`[m17-net] chaos matrix repeat ${repeat + 1}/${repeats}: PASS`);
      } finally {
        for (const client of clients) client.session.dispose();
        await proxy.close();
        if (authority.process.exitCode === null) await authority.kill();
      }
    }
    const compactCleanup = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') return value;
      const cleanup = value as Record<string, unknown>;
      const proxy = cleanup.proxy;
      if (proxy === null || typeof proxy !== 'object') return value;
      const snapshot = proxy as Record<string, unknown>;
      return {
        clients: cleanup.clients,
        authorityExitCode: cleanup.authorityExitCode,
        proxy: {
          ...snapshot,
          events: Array.isArray(snapshot.events) ? snapshot.events.slice(-16) : snapshot.events,
        },
      };
    };
    const stdoutEvidence = {
      repeats,
      cases: evidence.map((item) => ({
        ...item,
        cleanup: compactCleanup(item.cleanup),
      })),
    };
    report(`[m17-net] evidence: ${JSON.stringify(stdoutEvidence)}`);
    report('[m17-net] complete real-WebSocket chaos matrix repeats=3: PASS');
  }, 180_000);
});
