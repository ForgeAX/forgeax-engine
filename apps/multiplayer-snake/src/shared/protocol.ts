import { err, ok, type Result } from '@forgeax/engine-types';
import { type Direction, MAX_COMMAND_BYTES } from './commands';
import type { GridCell, SnakeGameState } from './rules';

export const SNAKE_WIRE_MAGIC = 0x53; // 'S'
export const SNAKE_WIRE_VERSION = 1;
export const MAX_SNAKE_PACKET_BYTES = 8192;
export const MAX_SNAKES = 16;
export const MAX_CELLS_PER_SNAKE = 1024;
export const DEFAULT_MAX_PENDING_PACKETS = 32;

const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];

export type SnakeSyncErrorCode =
  | 'connection-failed'
  | 'connection-closed'
  | 'send-failed'
  | 'already-closed'
  | 'decode-invalid-payload'
  | 'decode-limit-exceeded'
  | 'protocol-unsupported-version'
  | 'session-illegal-transition'
  | 'recovery-rejected'
  | 'recovery-exhausted'
  | 'ack-retry-exhausted'
  | 'session-capacity-exceeded';

export class SnakeSyncError extends Error {
  readonly code: SnakeSyncErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(options: {
    readonly code: SnakeSyncErrorCode;
    readonly expected: string;
    readonly hint: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }) {
    super(`${options.code}: ${options.hint}`);
    this.name = 'SnakeSyncError';
    this.code = options.code;
    this.expected = options.expected;
    this.hint = options.hint;
    this.detail = options.detail ?? {};
  }
}

export function isSnakeSyncError(value: unknown): value is SnakeSyncError {
  return value instanceof SnakeSyncError;
}

export interface SnakeSessionView {
  readonly started: boolean;
  readonly gameplayTick: number;
  readonly startedAtGameplayTick: number;
  readonly lastDirectionCommandPlayerNetworkId: number;
  readonly lastDirectionCommandGameplayTick: number;
}

export interface SnakeSnapshotEntry {
  readonly playerNetworkId: number;
  readonly incarnationId: number;
  readonly direction: Direction;
  readonly score: number;
  readonly cells: readonly GridCell[];
}

export interface SnakeWorldState {
  readonly tick: number;
  readonly session: SnakeSessionView;
  readonly food: GridCell;
  readonly snakes: readonly SnakeSnapshotEntry[];
}

export type SnakePacket =
  | { readonly kind: 'session-open'; readonly sessionId: number; readonly epoch: number }
  | { readonly kind: 'session-resume'; readonly sessionId: number; readonly epoch: number }
  | {
      readonly kind: 'baseline';
      readonly sessionId: number;
      readonly epoch: number;
      readonly sequence: number;
      readonly tick: number;
      readonly state: SnakeWorldState;
    }
  | {
      readonly kind: 'delta';
      readonly sessionId: number;
      readonly epoch: number;
      readonly sequence: number;
      readonly tick: number;
      readonly session?: SnakeSessionView;
      readonly food?: GridCell;
      readonly snakes?: readonly SnakeSnapshotEntry[];
    }
  | {
      readonly kind: 'ack';
      readonly sessionId: number;
      readonly epoch: number;
      readonly sequence: number;
    }
  | {
      readonly kind: 'command';
      readonly sessionId: number;
      readonly epoch: number;
      readonly payload: Uint8Array;
    };

export type SnakeSessionLifecycleState =
  | { readonly kind: 'connecting'; readonly sessionId: number }
  | { readonly kind: 'resyncing'; readonly sessionId: number; readonly epoch: number }
  | {
      readonly kind: 'active';
      readonly sessionId: number;
      readonly epoch: number;
      readonly sequence: number;
    }
  | {
      readonly kind: 'recovering';
      readonly sessionId: number;
      readonly epoch: number;
      readonly attempt: number;
    }
  | { readonly kind: 'failed'; readonly sessionId: number; readonly error: SnakeSyncError }
  | {
      readonly kind: 'retired';
      readonly sessionId: number;
      readonly reason: 'disposed' | 'failed';
    };

export interface SnakeOwnedResources {
  readonly pendingConnects: number;
  readonly timers: number;
  readonly ledgers: number;
  readonly callbacks: number;
}

export interface SnakeSessionSnapshot {
  readonly sessionId: number;
  readonly state: SnakeSessionLifecycleState;
  readonly epoch: number;
  readonly sequence: number;
  readonly pendingPackets: number;
  readonly maxPendingPackets: number;
  readonly acknowledgedSequence: number;
  readonly reconnectAttempts: number;
  readonly ownedResources: SnakeOwnedResources;
  readonly lastError?: SnakeSyncError;
}

export function isTerminalSnakeSessionState(state: SnakeSessionLifecycleState): boolean {
  return state.kind === 'failed' || state.kind === 'retired';
}

export function snapshotSnakeGameState(game: SnakeGameState): SnakeWorldState {
  const snakes: SnakeSnapshotEntry[] = [];
  for (const snake of game.snakes.values()) {
    if (snake.cells.length === 0) continue;
    snakes.push({
      playerNetworkId: snake.sessionId,
      incarnationId: snake.incarnationId ?? snake.sessionId,
      direction: snake.direction,
      score: snake.score,
      cells: snake.cells.map((cell) => ({ x: cell.x, y: cell.y })),
    });
  }
  snakes.sort((left, right) => left.playerNetworkId - right.playerNetworkId);
  return {
    tick: game.tick,
    session: {
      started: game.started ?? false,
      gameplayTick: game.gameplayTick ?? 0,
      startedAtGameplayTick: game.startedAtGameplayTick ?? 0,
      lastDirectionCommandPlayerNetworkId: game.lastDirectionCommandPlayerNetworkId ?? 0,
      lastDirectionCommandGameplayTick: game.lastDirectionCommandGameplayTick ?? 0,
    },
    food: { x: game.food.x, y: game.food.y },
    snakes,
  };
}

export function applySnakeDelta(
  current: SnakeWorldState,
  delta: Extract<SnakePacket, { readonly kind: 'delta' }>,
): SnakeWorldState {
  return {
    tick: delta.tick,
    session: delta.session ?? current.session,
    food: delta.food ?? current.food,
    snakes: delta.snakes ?? current.snakes,
  };
}

export function sessionViewEqual(a: SnakeSessionView, b: SnakeSessionView): boolean {
  return (
    a.started === b.started &&
    a.gameplayTick === b.gameplayTick &&
    a.startedAtGameplayTick === b.startedAtGameplayTick &&
    a.lastDirectionCommandPlayerNetworkId === b.lastDirectionCommandPlayerNetworkId &&
    a.lastDirectionCommandGameplayTick === b.lastDirectionCommandGameplayTick
  );
}

export function snakesEqual(
  a: readonly SnakeSnapshotEntry[],
  b: readonly SnakeSnapshotEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (
      left === undefined ||
      right === undefined ||
      left.playerNetworkId !== right.playerNetworkId ||
      left.incarnationId !== right.incarnationId ||
      left.direction !== right.direction ||
      left.score !== right.score ||
      left.cells.length !== right.cells.length
    )
      return false;
    for (let j = 0; j < left.cells.length; j++) {
      if (left.cells[j]?.x !== right.cells[j]?.x || left.cells[j]?.y !== right.cells[j]?.y)
        return false;
    }
  }
  return true;
}

const KIND_CODE = {
  'session-open': 1,
  'session-resume': 2,
  baseline: 3,
  delta: 4,
  ack: 5,
  command: 6,
} as const;

function snakesByteLength(snakes: readonly SnakeSnapshotEntry[]): number {
  let size = 1;
  for (const snake of snakes) size += 13 + snake.cells.length * 4;
  return size;
}

function writeSessionView(view: DataView, offset: number, session: SnakeSessionView): number {
  view.setUint8(offset, session.started ? 1 : 0);
  view.setUint32(offset + 1, session.gameplayTick >>> 0);
  view.setUint32(offset + 5, session.startedAtGameplayTick >>> 0);
  view.setUint32(offset + 9, session.lastDirectionCommandPlayerNetworkId >>> 0);
  view.setUint32(offset + 13, session.lastDirectionCommandGameplayTick >>> 0);
  return offset + 17;
}

function writeSnakes(
  view: DataView,
  offset: number,
  snakes: readonly SnakeSnapshotEntry[],
): number {
  view.setUint8(offset, snakes.length);
  let cursor = offset + 1;
  for (const snake of snakes) {
    view.setUint32(cursor, snake.playerNetworkId >>> 0);
    view.setUint32(cursor + 4, snake.incarnationId >>> 0);
    const dir = DIRECTIONS.indexOf(snake.direction);
    view.setUint8(cursor + 8, dir === -1 ? 1 : dir);
    view.setUint16(cursor + 9, Math.min(0xffff, Math.max(0, snake.score)));
    view.setUint16(cursor + 11, snake.cells.length);
    cursor += 13;
    for (const cell of snake.cells) {
      view.setInt16(cursor, cell.x);
      view.setInt16(cursor + 2, cell.y);
      cursor += 4;
    }
  }
  return cursor;
}

export function encodeSnakePacket(packet: SnakePacket): Uint8Array {
  let byteLength = 11;
  if (packet.kind === 'ack') {
    byteLength = 15;
  } else if (packet.kind === 'command') {
    byteLength = 11 + packet.payload.byteLength;
  } else if (packet.kind === 'baseline') {
    byteLength = 19 + 17 + 4 + snakesByteLength(packet.state.snakes);
  } else if (packet.kind === 'delta') {
    byteLength =
      20 +
      (packet.session === undefined ? 0 : 17) +
      (packet.food === undefined ? 0 : 4) +
      (packet.snakes === undefined ? 0 : snakesByteLength(packet.snakes));
  }
  const bytes = new Uint8Array(byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, SNAKE_WIRE_MAGIC);
  view.setUint8(1, SNAKE_WIRE_VERSION);
  view.setUint8(2, KIND_CODE[packet.kind]);
  view.setUint32(3, packet.sessionId >>> 0);
  view.setUint32(7, packet.epoch >>> 0);

  if (packet.kind === 'session-open' || packet.kind === 'session-resume') return bytes;
  if (packet.kind === 'ack') {
    view.setUint32(11, packet.sequence >>> 0);
    return bytes;
  }
  if (packet.kind === 'command') {
    bytes.set(packet.payload, 11);
    return bytes;
  }
  view.setUint32(11, packet.sequence >>> 0);
  view.setUint32(15, packet.tick >>> 0);
  if (packet.kind === 'baseline') {
    let cursor = writeSessionView(view, 19, packet.state.session);
    view.setInt16(cursor, packet.state.food.x);
    view.setInt16(cursor + 2, packet.state.food.y);
    cursor += 4;
    writeSnakes(view, cursor, packet.state.snakes);
    return bytes;
  }
  let mask = 0;
  if (packet.session !== undefined) mask |= 1;
  if (packet.food !== undefined) mask |= 2;
  if (packet.snakes !== undefined) mask |= 4;
  view.setUint8(19, mask);
  let cursor = 20;
  if (packet.session !== undefined) cursor = writeSessionView(view, cursor, packet.session);
  if (packet.food !== undefined) {
    view.setInt16(cursor, packet.food.x);
    view.setInt16(cursor + 2, packet.food.y);
    cursor += 4;
  }
  if (packet.snakes !== undefined) writeSnakes(view, cursor, packet.snakes);
  return bytes;
}

function invalidPayload(reason: string): SnakeSyncError {
  return new SnakeSyncError({
    code: 'decode-invalid-payload',
    expected: 'a valid binary multiplayer-snake wire packet',
    hint: reason,
    detail: { reason },
  });
}

function readSessionView(view: DataView, offset: number): Result<SnakeSessionView, SnakeSyncError> {
  if (offset + 17 > view.byteLength) return err(invalidPayload('truncated session view'));
  const flags = view.getUint8(offset);
  if (flags > 1) return err(invalidPayload('invalid session flags'));
  return ok({
    started: flags === 1,
    gameplayTick: view.getUint32(offset + 1),
    startedAtGameplayTick: view.getUint32(offset + 5),
    lastDirectionCommandPlayerNetworkId: view.getUint32(offset + 9),
    lastDirectionCommandGameplayTick: view.getUint32(offset + 13),
  });
}

function readSnakes(
  view: DataView,
  offset: number,
): Result<{ readonly snakes: SnakeSnapshotEntry[]; readonly nextOffset: number }, SnakeSyncError> {
  if (offset + 1 > view.byteLength) return err(invalidPayload('truncated snake count'));
  const count = view.getUint8(offset);
  if (count > MAX_SNAKES) {
    return err(
      new SnakeSyncError({
        code: 'decode-limit-exceeded',
        expected: `at most ${MAX_SNAKES} snakes`,
        hint: 'snake count exceeded declared protocol bound',
        detail: { limit: 'maxSnakes', actual: count, maximum: MAX_SNAKES },
      }),
    );
  }
  let cursor = offset + 1;
  const snakes: SnakeSnapshotEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (cursor + 13 > view.byteLength) return err(invalidPayload('truncated snake entry'));
    const playerNetworkId = view.getUint32(cursor);
    const incarnationId = view.getUint32(cursor + 4);
    const dirCode = view.getUint8(cursor + 8);
    const direction = DIRECTIONS[dirCode];
    if (direction === undefined) return err(invalidPayload('invalid snake direction'));
    const score = view.getUint16(cursor + 9);
    const cellCount = view.getUint16(cursor + 11);
    cursor += 13;
    if (cellCount > MAX_CELLS_PER_SNAKE) {
      return err(
        new SnakeSyncError({
          code: 'decode-limit-exceeded',
          expected: `at most ${MAX_CELLS_PER_SNAKE} cells per snake`,
          hint: 'cell count exceeded declared protocol bound',
          detail: { limit: 'maxCellsPerSnake', actual: cellCount, maximum: MAX_CELLS_PER_SNAKE },
        }),
      );
    }
    if (cursor + cellCount * 4 > view.byteLength)
      return err(invalidPayload('truncated snake cells'));
    const cells: GridCell[] = [];
    for (let j = 0; j < cellCount; j++) {
      cells.push({ x: view.getInt16(cursor), y: view.getInt16(cursor + 2) });
      cursor += 4;
    }
    snakes.push({ playerNetworkId, incarnationId, direction, score, cells });
  }
  return ok({ snakes, nextOffset: cursor });
}

export function decodeSnakePacket(bytes: Uint8Array): Result<SnakePacket, SnakeSyncError> {
  if (bytes.byteLength > MAX_SNAKE_PACKET_BYTES) {
    return err(
      new SnakeSyncError({
        code: 'decode-limit-exceeded',
        expected: `at most ${MAX_SNAKE_PACKET_BYTES} bytes`,
        hint: 'packet exceeded maximum wire size',
        detail: {
          limit: 'maxPacketBytes',
          actual: bytes.byteLength,
          maximum: MAX_SNAKE_PACKET_BYTES,
        },
      }),
    );
  }
  if (bytes.byteLength < 11) return err(invalidPayload('packet shorter than 11-byte header'));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== SNAKE_WIRE_MAGIC)
    return err(invalidPayload('invalid snake packet magic byte'));
  const version = view.getUint8(1);
  if (version !== SNAKE_WIRE_VERSION) {
    return err(
      new SnakeSyncError({
        code: 'protocol-unsupported-version',
        expected: `protocol version ${SNAKE_WIRE_VERSION}`,
        hint: `unsupported snake wire version ${version}`,
        detail: { version, expectedVersion: SNAKE_WIRE_VERSION },
      }),
    );
  }
  const kindCode = view.getUint8(2);
  const sessionId = view.getUint32(3);
  const epoch = view.getUint32(7);
  if (sessionId === 0) return err(invalidPayload('sessionId must be a positive integer'));

  if (kindCode === 1 || kindCode === 2) {
    if (bytes.byteLength !== 11)
      return err(invalidPayload('session control frame has trailing bytes'));
    return ok({ kind: kindCode === 1 ? 'session-open' : 'session-resume', sessionId, epoch });
  }
  if (kindCode === 5) {
    if (bytes.byteLength !== 15) return err(invalidPayload('ack frame must be exactly 15 bytes'));
    const sequence = view.getUint32(11);
    if (sequence === 0) return err(invalidPayload('ack sequence must be positive'));
    return ok({ kind: 'ack', sessionId, epoch, sequence });
  }
  if (kindCode === 6) {
    const payloadLength = bytes.byteLength - 11;
    if (payloadLength < 1 || payloadLength > MAX_COMMAND_BYTES) {
      return err(
        payloadLength > MAX_COMMAND_BYTES
          ? new SnakeSyncError({
              code: 'decode-limit-exceeded',
              expected: `at most ${MAX_COMMAND_BYTES} command bytes`,
              hint: 'command payload exceeded maximum size',
              detail: {
                limit: 'maxCommandBytes',
                actual: payloadLength,
                maximum: MAX_COMMAND_BYTES,
              },
            })
          : invalidPayload('empty command payload'),
      );
    }
    return ok({
      kind: 'command',
      sessionId,
      epoch,
      payload: bytes.slice(11),
    });
  }
  if (kindCode === 3) {
    if (bytes.byteLength < 41) return err(invalidPayload('baseline frame truncated'));
    const sequence = view.getUint32(11);
    if (sequence === 0) return err(invalidPayload('baseline sequence must be positive'));
    const tick = view.getUint32(15);
    const sessionResult = readSessionView(view, 19);
    if (!sessionResult.ok) return sessionResult;
    const food = { x: view.getInt16(36), y: view.getInt16(38) };
    const snakesResult = readSnakes(view, 40);
    if (!snakesResult.ok) return snakesResult;
    if (snakesResult.value.nextOffset !== bytes.byteLength)
      return err(invalidPayload('baseline frame has trailing bytes'));
    return ok({
      kind: 'baseline',
      sessionId,
      epoch,
      sequence,
      tick,
      state: {
        tick,
        session: sessionResult.value,
        food,
        snakes: snakesResult.value.snakes,
      },
    });
  }
  if (kindCode === 4) {
    if (bytes.byteLength < 20) return err(invalidPayload('delta frame truncated'));
    const sequence = view.getUint32(11);
    if (sequence === 0) return err(invalidPayload('delta sequence must be positive'));
    const tick = view.getUint32(15);
    const mask = view.getUint8(19);
    if ((mask & ~7) !== 0) return err(invalidPayload('delta changeMask has unsupported bits'));
    let cursor = 20;
    let session: SnakeSessionView | undefined;
    let food: GridCell | undefined;
    let snakes: SnakeSnapshotEntry[] | undefined;
    if ((mask & 1) !== 0) {
      const parsed = readSessionView(view, cursor);
      if (!parsed.ok) return parsed;
      session = parsed.value;
      cursor += 17;
    }
    if ((mask & 2) !== 0) {
      if (cursor + 4 > bytes.byteLength) return err(invalidPayload('truncated delta food'));
      food = { x: view.getInt16(cursor), y: view.getInt16(cursor + 2) };
      cursor += 4;
    }
    if ((mask & 4) !== 0) {
      const parsed = readSnakes(view, cursor);
      if (!parsed.ok) return parsed;
      snakes = parsed.value.snakes;
      cursor = parsed.value.nextOffset;
    }
    if (cursor !== bytes.byteLength) return err(invalidPayload('delta frame has trailing bytes'));
    return ok({
      kind: 'delta',
      sessionId,
      epoch,
      sequence,
      tick,
      ...(session === undefined ? {} : { session }),
      ...(food === undefined ? {} : { food }),
      ...(snakes === undefined ? {} : { snakes }),
    });
  }
  return err(invalidPayload(`unknown snake wire packet kind ${kindCode}`));
}
