import { afterEach, describe, expect, it } from 'vitest';
import { decodeSnakePacket } from '../shared/protocol';
import { SnakeAuthorityResource } from '../shared/session';
import { createMemorySnake } from './fixtures/memory-session';

const fixtures: Awaited<ReturnType<typeof createMemorySnake>>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

describe('Snake deterministic convergence', () => {
  it('converges ordered snake segments and cleans disconnected sessions', async () => {
    const memory = await createMemorySnake([2, 3]);
    fixtures.push(memory);
    const authority = memory.server;
    for (const id of [2, 3]) memory.command(id, { kind: 'join' });
    memory.update().unwrap();
    authority.game.snakes.set(2, {
      sessionId: 2,
      incarnationId: 100,
      direction: 'right',
      score: 2,
      cells: [
        { x: 5, y: 1 },
        { x: 4, y: 1 },
        { x: 3, y: 1 },
      ],
      respawnAt: null,
    });
    authority.world.getResource(SnakeAuthorityResource).requestBaselineForSession(2);
    const start = memory.sent.length;
    expect(memory.update(1 / 60).ok).toBe(true);
    const firstBatch = memory.sent
      .slice(start)
      .find((row) => row.peerId === 2 && packetKind(row.data) === 'baseline')?.data;
    expect(firstBatch).toBeDefined();
    if (firstBatch === undefined) return;
    const decoded = decodeSnakePacket(firstBatch).unwrap();
    expect(decoded.kind).toBe('baseline');
    if (decoded.kind !== 'baseline') return;
    const snake2 = decoded.state.snakes.find((entry) => entry.playerNetworkId === 2);
    expect(snake2?.cells).toEqual([
      { x: 5, y: 1 },
      { x: 4, y: 1 },
      { x: 3, y: 1 },
    ]);
    expect(memory.client(2).session.latestState?.snakes).toEqual(decoded.state.snakes);
    expect(memory.client(3).session.latestState?.snakes).toEqual(decoded.state.snakes);

    memory.client(2).host.close();
    expect(memory.update(1 / 60).ok).toBe(true);
    expect(authority.game.snakes.has(2)).toBe(false);
    expect(memory.client(2).session.latestState).toBeUndefined();
    expect(memory.client(3).session.latestState?.snakes.map((s) => s.playerNetworkId)).toEqual([3]);
  });

  it('publishes a late peer full baseline with the admitted roster', async () => {
    const memory = await createMemorySnake([2, 3]);
    fixtures.push(memory);
    for (const id of [2, 3]) memory.command(id, { kind: 'join' });
    memory.update().unwrap();
    const first = memory.sent
      .filter((row) => row.peerId === 2 && packetKind(row.data) === 'baseline')
      .at(-1)?.data;
    expect(playerIdsInBatch(first)).toEqual([2, 3]);
    const tickBefore = memory.client(2).session.latestState?.tick ?? 0;
    for (const id of [2, 3]) memory.command(id, { kind: 'ready' });
    memory.update(1).unwrap();
    expect(memory.client(2).session.latestState?.tick ?? 0).toBeGreaterThan(tickBefore);

    const start = memory.sent.length;
    memory.connect(4);
    memory.update().unwrap();
    const connectionBaseline = memory.sent
      .slice(start)
      .find((row) => row.peerId === 4 && packetKind(row.data) === 'baseline')?.data;
    expect(playerIdsInBatch(connectionBaseline)).toEqual([2, 3]);
    expect(memory.server.game.snakes.has(4)).toBe(false);
    memory.command(4, { kind: 'join' });
    memory.update().unwrap();
    const admittedBaseline = memory.sent
      .filter((row) => row.peerId === 4 && packetKind(row.data) === 'baseline')
      .at(-1)?.data;
    expect(playerIdsInBatch(admittedBaseline)).toEqual([2, 3, 4]);
    expect(
      memory
        .client(4)
        .session.latestState?.snakes.map((entry) => entry.playerNetworkId)
        .sort(),
    ).toEqual([2, 3, 4]);
  });
});

function playerIdsInBatch(bytes: Uint8Array | undefined): number[] {
  if (bytes === undefined) throw new Error('Missing baseline packet');
  const decoded = decodeSnakePacket(bytes).unwrap();
  if (decoded.kind !== 'baseline') throw new Error(`Expected baseline, got ${decoded.kind}`);
  return decoded.state.snakes.map((snake) => snake.playerNetworkId).sort((a, b) => a - b);
}

function packetKind(bytes: Uint8Array): string {
  const decoded = decodeSnakePacket(bytes);
  return decoded.ok ? decoded.value.kind : '';
}
