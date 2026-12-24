import { expectTypeOf } from 'vitest';
import type { SnakeSessionLifecycleState } from '../shared/protocol';
import type { SnakeClientSession } from '../shared/session';
import { createWebSocketSnakeConnector, type SnakeSocketConnector } from '../shared/transport';

const connector = createWebSocketSnakeConnector('ws://127.0.0.1:8787');
const session = {} as SnakeClientSession;

expectTypeOf(connector).toMatchTypeOf<SnakeSocketConnector>();
expectTypeOf<SnakeSocketConnector['connect']>().parameter(0).toEqualTypeOf<AbortSignal>();
expectTypeOf(connector.connect(new AbortController().signal)).resolves.toMatchTypeOf<unknown>();
expectTypeOf(session.getRecoverySnapshot().sessionId).toEqualTypeOf<number>();
expectTypeOf(session.getRecoverySnapshot().state).toMatchTypeOf<SnakeSessionLifecycleState>();
