import { defineResource } from '@forgeax/engine-ecs';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  applySnakeDelta,
  DEFAULT_MAX_PENDING_PACKETS,
  decodeSnakePacket,
  encodeSnakePacket,
  isTerminalSnakeSessionState,
  type SnakePacket,
  type SnakeSessionLifecycleState,
  type SnakeSessionSnapshot,
  SnakeSyncError,
  type SnakeWorldState,
  sessionViewEqual,
  snakesEqual,
} from './protocol';
import type { SnakeServerTransport, SnakeSocket, SnakeSocketConnector } from './transport';

export interface InboundSnakeCommand {
  readonly sessionId: number;
  readonly data: Uint8Array;
}

export interface AuthorityPublicationEntry {
  readonly sessionId: number;
  readonly connectionId: number;
  readonly epoch: number;
  readonly sequence: number;
  readonly acknowledgedSequence: number;
  readonly pendingPackets: number;
}

interface PendingOutbound {
  readonly sequence: number;
  readonly bytes: Uint8Array;
  sentAtMs: number;
  retries: number;
}

interface BoundPeer {
  readonly connectionId: number;
  readonly sessionId: number;
  epoch: number;
  sequence: number;
  acknowledgedSequence: number;
  needsBaseline: boolean;
  lastState: SnakeWorldState | undefined;
  readonly pending: PendingOutbound[];
  queuedCommands: number;
}

export interface SnakeAuthorityOptions {
  readonly maxPeers?: number;
  readonly maxPendingPackets?: number;
  readonly maxCommandsPerPeer?: number;
  readonly ackRetryIntervalMs?: number;
  readonly maxAckRetries?: number;
}

export const SnakeAuthorityResource = defineResource<SnakeAuthorityHub>('snake-authority-hub');
export const SnakeClientResource = defineResource<SnakeClientSession>('snake-client-session');

/** Project-owned authoritative WebSocket sync hub for Multiplayer Snake. */
export class SnakeAuthorityHub {
  readonly #transport: SnakeServerTransport;
  readonly #maxPeers: number;
  readonly #maxPendingPackets: number;
  readonly #maxCommandsPerPeer: number;
  readonly #ackRetryIntervalMs: number;
  readonly #maxAckRetries: number;
  readonly #connections = new Set<number>();
  readonly #peersByConnection = new Map<number, BoundPeer>();
  readonly #connectionBySession = new Map<number, number>();
  readonly #lastEpochBySession = new Map<number, number>();
  readonly #commands: InboundSnakeCommand[] = [];
  #retired = false;

  constructor(transport: SnakeServerTransport, options: SnakeAuthorityOptions = {}) {
    this.#transport = transport;
    this.#maxPeers = options.maxPeers ?? 4;
    this.#maxPendingPackets = options.maxPendingPackets ?? DEFAULT_MAX_PENDING_PACKETS;
    this.#maxCommandsPerPeer = options.maxCommandsPerPeer ?? 32;
    this.#ackRetryIntervalMs = options.ackRetryIntervalMs ?? 250;
    this.#maxAckRetries = options.maxAckRetries ?? 4;
  }

  receiveEvents(nowMs = Date.now()): SnakeSyncError[] {
    if (this.#retired) return [];
    for (const event of this.#transport.poll()) {
      if (event.kind === 'peer-connected') {
        this.#connections.add(event.connectionId);
        continue;
      }
      if (event.kind === 'peer-disconnected') {
        this.#removeConnection(event.connectionId);
        continue;
      }
      this.#handleMessage(event.connectionId, event.data);
    }
    for (const peer of [...this.#peersByConnection.values()]) {
      this.#serviceRetries(peer, nowMs);
    }
    return [];
  }

  drainCommands(): InboundSnakeCommand[] {
    for (const peer of this.#peersByConnection.values()) peer.queuedCommands = 0;
    return this.#commands.splice(0);
  }

  getSessionIds(): number[] {
    return [...this.#connectionBySession.keys()].sort((a, b) => a - b);
  }

  getConnectionIds(): number[] {
    return [...this.#connections].sort((a, b) => a - b);
  }

  requestBaselineForSession(sessionId: number): void {
    const connectionId = this.#connectionBySession.get(sessionId);
    if (connectionId === undefined) return;
    const peer = this.#peersByConnection.get(connectionId);
    if (peer === undefined) return;
    peer.epoch += 1;
    this.#lastEpochBySession.set(sessionId, peer.epoch);
    peer.sequence = 0;
    peer.acknowledgedSequence = 0;
    peer.pending.length = 0;
    peer.lastState = undefined;
    peer.needsBaseline = true;
  }

  publish(state: SnakeWorldState, nowMs = Date.now()): void {
    if (this.#retired) return;
    for (const peer of [...this.#peersByConnection.values()]) {
      if (!this.#serviceRetries(peer, nowMs)) continue;
      if (peer.pending.length >= this.#maxPendingPackets) continue;
      if (peer.needsBaseline) {
        peer.sequence = 1;
        peer.needsBaseline = false;
        peer.lastState = state;
        const bytes = encodeSnakePacket({
          kind: 'baseline',
          sessionId: peer.sessionId,
          epoch: peer.epoch,
          sequence: 1,
          tick: state.tick,
          state,
        });
        this.#sendTracked(peer, 1, bytes, nowMs);
        continue;
      }
      const prev = peer.lastState;
      if (prev === undefined) continue;
      const sessionChanged = !sessionViewEqual(prev.session, state.session);
      const foodChanged = prev.food.x !== state.food.x || prev.food.y !== state.food.y;
      const snakesChanged = !snakesEqual(prev.snakes, state.snakes);
      peer.sequence += 1;
      peer.lastState = state;
      const bytes = encodeSnakePacket({
        kind: 'delta',
        sessionId: peer.sessionId,
        epoch: peer.epoch,
        sequence: peer.sequence,
        tick: state.tick,
        ...(sessionChanged ? { session: state.session } : {}),
        ...(foodChanged ? { food: state.food } : {}),
        ...(snakesChanged ? { snakes: state.snakes } : {}),
      });
      this.#sendTracked(peer, peer.sequence, bytes, nowMs);
    }
  }

  getRecoverySnapshot(): SnakeSessionSnapshot {
    let pendingPackets = 0;
    let ledgers = 0;
    let maxEpoch = 0;
    let maxSequence = 0;
    let maxAck = 0;
    for (const peer of this.#peersByConnection.values()) {
      pendingPackets += peer.pending.length;
      if (peer.pending.length > 0) ledgers += 1;
      if (peer.epoch > maxEpoch) maxEpoch = peer.epoch;
      if (peer.sequence > maxSequence) maxSequence = peer.sequence;
      if (peer.acknowledgedSequence > maxAck) maxAck = peer.acknowledgedSequence;
    }
    return {
      sessionId: 0,
      state: this.#retired
        ? { kind: 'retired', sessionId: 0, reason: 'disposed' }
        : { kind: 'active', sessionId: 0, epoch: maxEpoch, sequence: maxSequence },
      epoch: maxEpoch,
      sequence: maxSequence,
      pendingPackets,
      maxPendingPackets: this.#maxPendingPackets,
      acknowledgedSequence: maxAck,
      reconnectAttempts: 0,
      ownedResources: {
        pendingConnects: 0,
        timers: 0,
        ledgers: this.#retired ? 0 : ledgers,
        callbacks: 0,
      },
    };
  }

  getPublicationSnapshot(): AuthorityPublicationEntry[] {
    return [...this.#peersByConnection.values()].map((peer) => ({
      sessionId: peer.sessionId,
      connectionId: peer.connectionId,
      epoch: peer.epoch,
      sequence: peer.sequence,
      acknowledgedSequence: peer.acknowledgedSequence,
      pendingPackets: peer.pending.length,
    }));
  }

  dispose(): void {
    if (this.#retired) return;
    this.#retired = true;
    this.#commands.length = 0;
    this.#peersByConnection.clear();
    this.#connectionBySession.clear();
    this.#connections.clear();
    this.#transport.close();
  }

  #removeConnection(connectionId: number): void {
    this.#connections.delete(connectionId);
    const peer = this.#peersByConnection.get(connectionId);
    if (peer !== undefined) {
      this.#peersByConnection.delete(connectionId);
      if (this.#connectionBySession.get(peer.sessionId) === connectionId) {
        this.#connectionBySession.delete(peer.sessionId);
      }
    }
  }

  #handleMessage(connectionId: number, data: Uint8Array): void {
    if (!this.#connections.has(connectionId)) return;
    const decoded = decodeSnakePacket(data);
    if (!decoded.ok) return;
    const packet = decoded.value;
    if (packet.kind === 'session-open' || packet.kind === 'session-resume') {
      this.#bindSession(
        connectionId,
        packet.sessionId,
        packet.epoch,
        packet.kind === 'session-resume',
      );
      return;
    }
    const peer = this.#peersByConnection.get(connectionId);
    if (peer === undefined || peer.sessionId !== packet.sessionId) return;
    if (packet.kind === 'ack') {
      if (packet.epoch !== peer.epoch) return;
      if (packet.sequence > peer.acknowledgedSequence) peer.acknowledgedSequence = packet.sequence;
      while (
        peer.pending.length > 0 &&
        (peer.pending[0]?.sequence ?? Infinity) <= packet.sequence
      ) {
        peer.pending.shift();
      }
      return;
    }
    if (packet.kind === 'command') {
      if (packet.epoch !== peer.epoch || peer.needsBaseline) return;
      if (peer.queuedCommands >= this.#maxCommandsPerPeer) return;
      peer.queuedCommands += 1;
      this.#commands.push({ sessionId: peer.sessionId, data: packet.payload });
    }
  }

  #bindSession(
    connectionId: number,
    sessionId: number,
    requestedEpoch: number,
    isResume: boolean,
  ): void {
    const existingConnection = this.#connectionBySession.get(sessionId);
    if (existingConnection !== undefined && existingConnection !== connectionId) {
      this.#removeConnection(existingConnection);
      this.#transport.disconnect(existingConnection);
    }
    if (
      !this.#connectionBySession.has(sessionId) &&
      this.#connectionBySession.size >= this.#maxPeers
    ) {
      return;
    }
    const previousEpoch = this.#lastEpochBySession.get(sessionId);
    const epoch =
      previousEpoch === undefined
        ? Math.max(0, requestedEpoch)
        : isResume
          ? Math.max(previousEpoch + 1, requestedEpoch)
          : Math.max(previousEpoch + 1, requestedEpoch);
    this.#lastEpochBySession.set(sessionId, epoch);
    const peer: BoundPeer = {
      connectionId,
      sessionId,
      epoch,
      sequence: 0,
      acknowledgedSequence: 0,
      needsBaseline: true,
      lastState: undefined,
      pending: [],
      queuedCommands: 0,
    };
    this.#peersByConnection.set(connectionId, peer);
    this.#connectionBySession.set(sessionId, connectionId);
  }

  #serviceRetries(peer: BoundPeer, nowMs: number): boolean {
    const oldest = peer.pending[0];
    if (oldest === undefined) return true;
    if (nowMs - oldest.sentAtMs < this.#ackRetryIntervalMs) return true;
    if (oldest.retries >= this.#maxAckRetries) {
      const connectionId = peer.connectionId;
      this.#removeConnection(connectionId);
      this.#transport.disconnect(connectionId);
      return false;
    }
    oldest.retries += 1;
    oldest.sentAtMs = nowMs;
    const resent = this.#transport.send(peer.connectionId, oldest.bytes);
    if (!resent.ok) {
      const connectionId = peer.connectionId;
      this.#removeConnection(connectionId);
      this.#transport.disconnect(connectionId);
      return false;
    }
    return true;
  }

  #sendTracked(peer: BoundPeer, sequence: number, bytes: Uint8Array, nowMs: number): void {
    const sent = this.#transport.send(peer.connectionId, bytes);
    if (!sent.ok) {
      const connectionId = peer.connectionId;
      this.#removeConnection(connectionId);
      this.#transport.disconnect(connectionId);
      return;
    }
    peer.pending.push({ sequence, bytes, sentAtMs: nowMs, retries: 0 });
  }
}

export interface SnakeRecoveryPolicy {
  readonly reconnectDelaysMs?: readonly number[];
  readonly deadlineMs?: number;
}

export interface SnakeClientSessionOptions {
  readonly socket?: SnakeSocket;
  readonly connector?: SnakeSocketConnector;
  readonly sessionId: number;
  readonly maxPendingPackets?: number;
  readonly recovery?: SnakeRecoveryPolicy;
}

export type SnakeRecoveryOutcome =
  | { readonly kind: 'started'; readonly sessionId: number }
  | { readonly kind: 'already-recovering'; readonly sessionId: number }
  | { readonly kind: 'rejected'; readonly error: SnakeSyncError };

const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [50, 100, 250, 500, 1000];
const DEFAULT_RECOVERY_DEADLINE_MS = 30_000;

/** Project-owned client sync session with stable sessionId, epoch resync, and bounded recovery. */
export class SnakeClientSession {
  readonly #sessionId: number;
  readonly #connector: SnakeSocketConnector | undefined;
  readonly #maxPendingPackets: number;
  readonly #reconnectDelaysMs: readonly number[];
  readonly #deadlineMs: number;
  #socket: SnakeSocket | undefined;
  #state: SnakeSessionLifecycleState;
  #epoch = 0;
  #sequence = 0;
  #generation = 0;
  #acknowledgedSequence = 0;
  #reconnectAttempts = 0;
  #recoveryAttempt = 0;
  #recoveryDeadlineAt = 0;
  #lastError: SnakeSyncError | undefined;
  #latestState: SnakeWorldState | undefined;
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingAbort: AbortController | undefined;
  #connectionOrdinal = 0;

  constructor(options: SnakeClientSessionOptions) {
    this.#sessionId = options.sessionId;
    this.#connector = options.connector;
    this.#maxPendingPackets = options.maxPendingPackets ?? DEFAULT_MAX_PENDING_PACKETS;
    this.#reconnectDelaysMs = options.recovery?.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.#deadlineMs = options.recovery?.deadlineMs ?? DEFAULT_RECOVERY_DEADLINE_MS;
    if (options.socket !== undefined) {
      this.#socket = options.socket;
      this.#connectionOrdinal = 1;
      this.#state = { kind: 'resyncing', sessionId: this.#sessionId, epoch: 0 };
      this.#sendControl('session-open', 0);
    } else {
      this.#state = { kind: 'connecting', sessionId: this.#sessionId };
    }
  }

  get sessionId(): number {
    return this.#sessionId;
  }

  get epoch(): number {
    return this.#epoch;
  }

  get generation(): number {
    return this.#generation;
  }

  get connectionOrdinal(): number {
    return this.#connectionOrdinal;
  }

  get latestState(): SnakeWorldState | undefined {
    return this.#latestState;
  }

  getRecoverySnapshot(): SnakeSessionSnapshot {
    return {
      sessionId: this.#sessionId,
      state: this.#state,
      epoch: this.#epoch,
      sequence: this.#sequence,
      pendingPackets: 0,
      maxPendingPackets: this.#maxPendingPackets,
      acknowledgedSequence: this.#acknowledgedSequence,
      reconnectAttempts: this.#reconnectAttempts,
      ownedResources: {
        pendingConnects: this.#pendingAbort === undefined ? 0 : 1,
        timers: this.#pendingTimer === undefined ? 0 : 1,
        ledgers: 0,
        callbacks: 0,
      },
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    };
  }

  recover(): SnakeRecoveryOutcome {
    if (isTerminalSnakeSessionState(this.#state)) {
      return {
        kind: 'rejected',
        error: new SnakeSyncError({
          code: 'recovery-rejected',
          expected: 'a live session',
          hint: `cannot recover a ${this.#state.kind} session`,
        }),
      };
    }
    if (this.#state.kind === 'recovering') {
      return { kind: 'already-recovering', sessionId: this.#sessionId };
    }
    if (this.#connector === undefined) {
      const error = new SnakeSyncError({
        code: 'recovery-rejected',
        expected: 'a configured WebSocket connector',
        hint: 'no connector was supplied for session recovery',
      });
      this.#fail(error);
      return { kind: 'rejected', error };
    }
    this.#closeCurrentSocket();
    this.#latestState = undefined;
    this.#sequence = 0;
    this.#recoveryAttempt = 1;
    this.#reconnectAttempts += 1;
    this.#recoveryDeadlineAt = Date.now() + this.#deadlineMs;
    this.#state = {
      kind: 'recovering',
      sessionId: this.#sessionId,
      epoch: this.#epoch,
      attempt: this.#recoveryAttempt,
    };
    this.#scheduleReconnectAttempt();
    return { kind: 'started', sessionId: this.#sessionId };
  }

  advanceRecovery(): void {
    if (this.#state.kind !== 'recovering') return;
    if (this.#pendingTimer !== undefined) {
      clearTimeout(this.#pendingTimer);
      this.#pendingTimer = undefined;
      this.#startConnectAttempt();
    }
  }

  sendToAuthority(sessionId: number, payload: Uint8Array): Result<void, SnakeSyncError> {
    if (
      sessionId !== this.#sessionId ||
      this.#state.kind !== 'active' ||
      this.#socket === undefined
    ) {
      return err(
        new SnakeSyncError({
          code: 'recovery-rejected',
          expected: 'an active session after accepting a baseline',
          hint: 'commands are rejected before an authoritative baseline is active',
          detail: { state: this.#state.kind },
        }),
      );
    }
    const bytes = encodeSnakePacket({
      kind: 'command',
      sessionId: this.#sessionId,
      epoch: this.#epoch,
      payload,
    });
    const sent = this.#socket.send(bytes);
    if (!sent.ok) {
      this.#lastError = sent.error;
      if (this.#connector !== undefined) this.recover();
      else this.#fail(sent.error);
      return sent;
    }
    return ok(undefined);
  }

  receiveEvents(): SnakeSyncError[] {
    if (isTerminalSnakeSessionState(this.#state) || this.#socket === undefined) return [];
    const errors: SnakeSyncError[] = [];
    const events = this.#socket.poll();
    for (const event of events) {
      if (isTerminalSnakeSessionState(this.#state)) break;
      if (event.kind === 'open') continue;
      if (event.kind === 'close') {
        this.#handleTransportDisconnect(event.reason);
        break;
      }
      const error = this.#applyWireMessage(event.data);
      if (error !== undefined) {
        errors.push(error);
        break;
      }
    }
    return errors;
  }

  dispose(): void {
    if (this.#state.kind === 'retired') return;
    this.#clearRecoveryHandles();
    this.#closeCurrentSocket();
    this.#latestState = undefined;
    this.#state = { kind: 'retired', sessionId: this.#sessionId, reason: 'disposed' };
  }

  #handleTransportDisconnect(reason?: string): void {
    this.#latestState = undefined;
    if (this.#connector !== undefined) {
      this.recover();
      return;
    }
    this.#fail(
      new SnakeSyncError({
        code: 'connection-closed',
        expected: 'an active WebSocket connection',
        hint: reason ?? 'transport closed without a reconnect connector',
      }),
    );
  }

  #applyWireMessage(data: Uint8Array): SnakeSyncError | undefined {
    const decoded = decodeSnakePacket(data);
    if (!decoded.ok) {
      this.#fail(decoded.error);
      return decoded.error;
    }
    const packet = decoded.value;
    if (packet.sessionId !== this.#sessionId) return undefined;
    if (packet.kind !== 'baseline' && packet.kind !== 'delta') return undefined;

    // Stale epoch frames are ignored cleanly without rolling back trusted state.
    if (packet.epoch < this.#epoch) return undefined;

    if (this.#state.kind === 'resyncing') {
      if (packet.kind !== 'baseline' || packet.sequence !== 1) {
        const error = new SnakeSyncError({
          code: 'session-illegal-transition',
          expected: 'a sequence-1 baseline before any delta for the active epoch',
          hint: `received ${packet.kind} (epoch=${packet.epoch}, seq=${packet.sequence}) while resyncing`,
          detail: { kind: packet.kind, epoch: packet.epoch, sequence: packet.sequence },
        });
        this.#fail(error);
        return error;
      }
      this.#acceptBaseline(packet);
      return undefined;
    }

    if (this.#state.kind !== 'active') return undefined;

    if (packet.epoch > this.#epoch) {
      if (packet.kind !== 'baseline' || packet.sequence !== 1) {
        const error = new SnakeSyncError({
          code: 'session-illegal-transition',
          expected: 'a sequence-1 baseline when advancing to a newer epoch',
          hint: `received ${packet.kind} (epoch=${packet.epoch}, seq=${packet.sequence}) without baseline`,
          detail: { kind: packet.kind, epoch: packet.epoch, sequence: packet.sequence },
        });
        this.#fail(error);
        return error;
      }
      this.#acceptBaseline(packet);
      return undefined;
    }

    // Same epoch: reject duplicate application idempotently (re-ACK so authority drains).
    if (packet.sequence <= this.#sequence) {
      this.#sendAck(packet.epoch, packet.sequence);
      return undefined;
    }

    if (packet.kind === 'baseline') {
      const error = new SnakeSyncError({
        code: 'session-illegal-transition',
        expected: 'a delta packet after an accepted baseline in the same epoch',
        hint: `unexpected baseline sequence ${packet.sequence} in epoch ${packet.epoch}`,
      });
      this.#fail(error);
      return error;
    }

    if (packet.sequence !== this.#sequence + 1 || this.#latestState === undefined) {
      const error = new SnakeSyncError({
        code: 'session-illegal-transition',
        expected: `delta sequence ${this.#sequence + 1}`,
        hint: `out-of-order delta sequence ${packet.sequence} in epoch ${packet.epoch}`,
      });
      this.#fail(error);
      return error;
    }

    this.#latestState = applySnakeDelta(this.#latestState, packet);
    this.#sequence = packet.sequence;
    this.#state = {
      kind: 'active',
      sessionId: this.#sessionId,
      epoch: this.#epoch,
      sequence: this.#sequence,
    };
    this.#sendAck(this.#epoch, this.#sequence);
    return undefined;
  }

  #acceptBaseline(packet: Extract<SnakePacket, { readonly kind: 'baseline' }>): void {
    this.#epoch = packet.epoch;
    this.#sequence = 1;
    this.#generation += 1;
    this.#latestState = packet.state;
    this.#state = {
      kind: 'active',
      sessionId: this.#sessionId,
      epoch: this.#epoch,
      sequence: 1,
    };
    this.#sendAck(this.#epoch, 1);
  }

  #sendAck(epoch: number, sequence: number): void {
    if (this.#socket === undefined) return;
    if (sequence > this.#acknowledgedSequence) this.#acknowledgedSequence = sequence;
    this.#socket.send(
      encodeSnakePacket({
        kind: 'ack',
        sessionId: this.#sessionId,
        epoch,
        sequence,
      }),
    );
  }

  #sendControl(kind: 'session-open' | 'session-resume', epoch: number): void {
    if (this.#socket === undefined) return;
    const sent = this.#socket.send(
      encodeSnakePacket({
        kind,
        sessionId: this.#sessionId,
        epoch,
      }),
    );
    if (!sent.ok && this.#connector !== undefined) {
      this.#lastError = sent.error;
      this.recover();
    }
  }

  #scheduleReconnectAttempt(): void {
    this.#clearRecoveryHandles();
    const delayIndex = Math.min(this.#recoveryAttempt - 1, this.#reconnectDelaysMs.length - 1);
    const delayMs = this.#reconnectDelaysMs[delayIndex] ?? 0;
    if (delayMs <= 0) {
      this.#pendingTimer = setTimeout(() => {
        this.#pendingTimer = undefined;
        this.#startConnectAttempt();
      }, 0);
      return;
    }
    this.#pendingTimer = setTimeout(() => {
      this.#pendingTimer = undefined;
      this.#startConnectAttempt();
    }, delayMs);
  }

  #startConnectAttempt(): void {
    if (this.#state.kind !== 'recovering' || this.#connector === undefined) return;
    const now = Date.now();
    if (now >= this.#recoveryDeadlineAt) {
      this.#fail(this.#exhaustedError());
      return;
    }
    const abort = new AbortController();
    this.#pendingAbort = abort;
    void this.#connector.connect(abort.signal).then((result) => {
      if (this.#pendingAbort === abort) this.#pendingAbort = undefined;
      if (this.#state.kind !== 'recovering' || abort.signal.aborted) {
        if (result.ok) result.value.close();
        return;
      }
      if (!result.ok) {
        this.#lastError = result.error;
        if (
          this.#recoveryAttempt >= this.#reconnectDelaysMs.length ||
          Date.now() >= this.#recoveryDeadlineAt
        ) {
          this.#fail(this.#exhaustedError());
          return;
        }
        this.#recoveryAttempt += 1;
        this.#reconnectAttempts += 1;
        this.#state = {
          kind: 'recovering',
          sessionId: this.#sessionId,
          epoch: this.#epoch,
          attempt: this.#recoveryAttempt,
        };
        this.#scheduleReconnectAttempt();
        return;
      }
      this.#socket = result.value;
      this.#connectionOrdinal += 1;
      this.#epoch += 1;
      this.#sequence = 0;
      this.#latestState = undefined;
      this.#state = {
        kind: 'resyncing',
        sessionId: this.#sessionId,
        epoch: this.#epoch,
      };
      this.#sendControl('session-resume', this.#epoch);
    });
  }

  #exhaustedError(): SnakeSyncError {
    return new SnakeSyncError({
      code: 'recovery-exhausted',
      expected: 'a reconnected WebSocket before recovery attempts or deadline expire',
      hint: 'inspect the endpoint failure and create a new session after exhaustion',
      detail: {
        attempts: this.#recoveryAttempt,
        maxAttempts: this.#reconnectDelaysMs.length,
        deadlineMs: this.#deadlineMs,
      },
    });
  }

  #fail(error: SnakeSyncError): void {
    this.#clearRecoveryHandles();
    this.#closeCurrentSocket();
    this.#latestState = undefined;
    this.#lastError = error;
    this.#state = { kind: 'failed', sessionId: this.#sessionId, error };
  }

  #clearRecoveryHandles(): void {
    if (this.#pendingTimer !== undefined) {
      clearTimeout(this.#pendingTimer);
      this.#pendingTimer = undefined;
    }
    if (this.#pendingAbort !== undefined) {
      const controller = this.#pendingAbort;
      this.#pendingAbort = undefined;
      controller.abort('session recovery superseded');
    }
  }

  #closeCurrentSocket(): void {
    if (this.#socket !== undefined) {
      const current = this.#socket;
      this.#socket = undefined;
      current.close();
    }
  }
}
