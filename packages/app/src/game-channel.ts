// @forgeax/engine-app -- typed state and command channel between a game World and
// its UI, over the MessagePort pair the Host already provides (`GameHost.port` in
// the World realm, `presentationPort ?? port` in the UI realm).
//
// The World publishes one flat state record and receives validated commands; the
// UI receives state and sends commands. State values are structured-cloneable;
// nested values compare by reference. Nothing is posted until a UI subscribes; it
// is then sent the current state, and afterwards only states with a changed field.

/** Minimal port surface; both ends of a MessageChannel and a Worker port satisfy it. */
export interface GameChannelPort {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  start?(): void;
}

export interface GameChannelPublisher<State extends object, Command> {
  /**
   * Publish the current state. Posts only to a subscribed UI, and only when a
   * field differs from the last state. The record is copied, so the caller may reuse one object.
   */
  set(state: State): void;
  /** Receive commands that passed the channel's validator. Returns the unsubscribe. */
  onCommand(listener: (command: Command) => void): () => void;
  /** Commands dropped because they failed validation (diagnostic). */
  readonly rejectedCommands: number;
  /** Stop listening. The port is borrowed and stays open. */
  dispose(): void;
}

export interface GameChannelSubscriber<State extends object, Command> {
  /** Latest state received, if any. */
  read(): State | undefined;
  /** Called with the current state (if any) and on every change. Returns the unsubscribe. */
  onState(listener: (state: State) => void): () => void;
  send(command: Command): void;
  /** Stop listening. The port is borrowed and stays open. */
  dispose(): void;
}

export interface GameChannel<State extends object, Command> {
  readonly name: string;
  /** World side: one publisher per port. */
  publish(port: GameChannelPort): GameChannelPublisher<State, Command>;
  /** UI side. */
  subscribe(port: GameChannelPort): GameChannelSubscriber<State, Command>;
}

export interface GameChannelOptions<Command> {
  /**
   * Accepts a command received from the UI realm. Commands cross a realm boundary
   * as untyped data, so a channel without a validator delivers none.
   */
  readonly command?: (value: unknown) => value is Command;
}

type Envelope =
  | { readonly channel: string; readonly kind: 'state'; readonly value: object }
  | { readonly channel: string; readonly kind: 'command'; readonly value: unknown }
  | { readonly channel: string; readonly kind: 'subscribe' };

function envelope(name: string, data: unknown): Envelope | undefined {
  if (data === null || typeof data !== 'object') return undefined;
  const message = data as Partial<Envelope>;
  return message.channel === name && typeof message.kind === 'string'
    ? (message as Envelope)
    : undefined;
}

function listen(port: GameChannelPort, receive: (event: MessageEvent) => void): () => void {
  port.addEventListener('message', receive);
  port.start?.();
  return () => port.removeEventListener('message', receive);
}

/**
 * Declare one channel, shared by the World plugin and the UI plugin of a game.
 *
 * ```ts
 * export const Hud = defineGameChannel<{ health: number }, { kind: 'pause' }>('my-game/hud', {
 *   command: (value): value is { kind: 'pause' } =>
 *     typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'pause',
 * });
 * // World plugin:  const hud = Hud.publish(host.port);  hud.set({ health });
 * // UI plugin:     const hud = Hud.subscribe(host.presentationPort ?? host.port);
 * ```
 */
export function defineGameChannel<State extends object, Command = never>(
  name: string,
  options: GameChannelOptions<Command> = {},
): GameChannel<State, Command> {
  return {
    name,
    publish(port) {
      const listeners = new Set<(command: Command) => void>();
      let last: Record<string, unknown> | undefined;
      let lastCount = 0;
      let rejectedCommands = 0;
      let subscribed = false;
      const post = () => {
        if (subscribed && last !== undefined)
          port.postMessage({ channel: name, kind: 'state', value: last });
      };
      const release = listen(port, (event) => {
        const message = envelope(name, event.data);
        if (message?.kind === 'subscribe') {
          subscribed = true;
          post();
        }
        if (message?.kind !== 'command') return;
        if (options.command?.(message.value) !== true) {
          rejectedCommands++;
          return;
        }
        for (const listener of listeners) listener(message.value);
      });
      return {
        set(state) {
          let changed = last === undefined;
          let count = 0;
          for (const key in state) {
            count++;
            if (!changed && !Object.is(last?.[key], (state as Record<string, unknown>)[key]))
              changed = true;
          }
          if (!changed && count === lastCount) return;
          lastCount = count;
          last = { ...(state as Record<string, unknown>) };
          post();
        },
        onCommand(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        get rejectedCommands() {
          return rejectedCommands;
        },
        dispose() {
          release();
          listeners.clear();
        },
      };
    },
    subscribe(port) {
      const listeners = new Set<(state: State) => void>();
      let current: State | undefined;
      const release = listen(port, (event) => {
        const message = envelope(name, event.data);
        if (message?.kind !== 'state') return;
        current = message.value as State;
        for (const listener of listeners) listener(current);
      });
      port.postMessage({ channel: name, kind: 'subscribe' });
      return {
        read: () => current,
        onState(listener) {
          listeners.add(listener);
          if (current !== undefined) listener(current);
          return () => {
            listeners.delete(listener);
          };
        },
        send(command) {
          port.postMessage({ channel: name, kind: 'command', value: command });
        },
        dispose() {
          release();
          listeners.clear();
        },
      };
    },
  };
}
