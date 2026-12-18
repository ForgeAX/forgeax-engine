import type { World } from '@forgeax/engine-ecs';
import { createServerWorld } from '../../server';
import { encodeCommand, type SnakeCommand } from '../../shared/commands';
import { SnakeAuthorityResource, SnakeClientSession } from '../../shared/session';
import {
  createMemorySocketPair,
  type SnakeServerEvent,
  type SnakeServerTransport,
  type SnakeSocket,
} from '../../shared/transport';

/** Real in-memory transports and direct Snake sessions; commands follow accepted baseline ACKs. */
export async function createMemorySnake(ids: readonly number[] = []) {
  const clients = new Map<
    number,
    {
      readonly host: SnakeSocket;
      readonly socket: SnakeSocket;
      readonly session: SnakeClientSession;
    }
  >();
  const injected: SnakeServerEvent[] = [];
  const sent: { peerId: number; data: Uint8Array }[] = [];
  const client = (id: number) => {
    const value = clients.get(id);
    if (value === undefined) throw new Error(`Unknown memory fixture peer ${id}`);
    return value;
  };
  const transport: SnakeServerTransport = {
    poll: () => {
      const events: SnakeServerEvent[] = [];
      for (const [id, value] of clients) {
        for (const ev of value.host.poll()) {
          if (ev.kind === 'open') events.push({ kind: 'peer-connected', connectionId: id });
          else if (ev.kind === 'close')
            events.push({ kind: 'peer-disconnected', connectionId: id });
          else events.push({ kind: 'message', connectionId: id, data: ev.data });
        }
      }
      return events.concat(injected.splice(0));
    },
    send: (connectionId, data) => {
      sent.push({ peerId: connectionId, data });
      return client(connectionId).host.send(data);
    },
    disconnect: (connectionId) => {
      clients.get(connectionId)?.host.close();
    },
    close: () => {
      for (const value of clients.values()) value.host.close();
    },
  };

  const server = await createServerWorld(transport);
  const authority = server.world.getResource(SnakeAuthorityResource);

  const connect = (id: number) => {
    if (clients.has(id)) throw new Error(`Duplicate memory fixture peer ${id}`);
    const [host, socket] = createMemorySocketPair();
    const session = new SnakeClientSession({ socket, sessionId: id });
    clients.set(id, { host, socket, session });
    session.receiveEvents();
  };

  const update = (delta = 1 / 60): ReturnType<World['update']> => {
    const result = server.world.update(delta);
    if (!result.ok) return result;
    for (const value of clients.values()) {
      const errors = value.session.receiveEvents();
      if (errors.length) throw errors[0];
    }
    const errors = authority.receiveEvents();
    if (errors.length) throw errors[0];
    return result;
  };

  const send = (id: number, data: Uint8Array) => {
    const session = client(id).session;
    return session.sendToAuthority(session.getRecoverySnapshot().sessionId, data);
  };

  const command = (id: number, cmd: SnakeCommand) => {
    const encoded = encodeCommand(cmd);
    if (!encoded.ok) throw encoded.error;
    send(id, encoded.value).unwrap();
  };

  for (const id of ids) connect(id);
  update().unwrap();

  return {
    server,
    client,
    sent,
    connect,
    update,
    send,
    command,
    inject: (event: SnakeServerEvent) => injected.push(event),
    async dispose() {
      for (const value of clients.values()) value.session.dispose();
      await server.host.dispose();
    },
  };
}
