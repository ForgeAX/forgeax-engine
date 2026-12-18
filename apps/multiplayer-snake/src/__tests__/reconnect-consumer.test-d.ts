import { expectTypeOf } from 'vitest';
import type { createClientWithSocket } from '../client';
import type {
  SnakeSessionLifecycleState,
  SnakeSessionSnapshot,
  SnakeSyncError,
  SnakeSyncErrorCode,
} from '../shared/protocol';
import type { SnakeClientSession } from '../shared/session';

type ConsumerSessionSurface = {
  readonly session: SnakeClientSession;
  readonly sessionId: number;
  readonly getRecoverySnapshot: () => SnakeSessionSnapshot;
  readonly dispose: () => void;
};

type CommandDeliverySurface = {
  readonly sendToAuthority: (sessionId: number, data: Uint8Array) => unknown;
};

function lifecycleLabel(state: SnakeSessionLifecycleState): string {
  switch (state.kind) {
    case 'connecting':
      return state.kind;
    case 'resyncing':
      return `${state.kind}:${state.epoch}`;
    case 'active':
      return `${state.kind}:${state.epoch}:${state.sequence}`;
    case 'recovering':
      return `${state.kind}:${state.attempt}`;
    case 'failed':
      return `${state.kind}:${state.error.code}`;
    case 'retired':
      return `${state.kind}:${state.reason}`;
  }
}

function failureHint(code: SnakeSyncErrorCode): string {
  switch (code) {
    case 'connection-failed':
    case 'connection-closed':
    case 'send-failed':
    case 'already-closed':
    case 'decode-invalid-payload':
    case 'decode-limit-exceeded':
    case 'protocol-unsupported-version':
    case 'session-illegal-transition':
    case 'recovery-rejected':
    case 'recovery-exhausted':
    case 'ack-retry-exhausted':
    case 'session-capacity-exceeded':
      return code;
  }
}

expectTypeOf<
  Awaited<ReturnType<typeof createClientWithSocket>>
>().toMatchTypeOf<ConsumerSessionSurface>();
expectTypeOf<SnakeClientSession>().toMatchTypeOf<CommandDeliverySurface>();
expectTypeOf<SnakeSessionSnapshot['sessionId']>().toEqualTypeOf<number>();
expectTypeOf<SnakeSessionSnapshot['state']>().toEqualTypeOf<SnakeSessionLifecycleState>();
expectTypeOf<SnakeSyncError['code']>().toEqualTypeOf<SnakeSyncErrorCode>();
expectTypeOf(lifecycleLabel).parameter(0).toEqualTypeOf<SnakeSessionLifecycleState>();
expectTypeOf(failureHint).parameter(0).toEqualTypeOf<SnakeSyncErrorCode>();
