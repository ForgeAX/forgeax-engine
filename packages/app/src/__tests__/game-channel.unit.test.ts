import { afterEach, describe, expect, it } from 'vitest';
import { defineGameChannel } from '../game-channel';

interface Hud {
  readonly health: number;
  readonly grounded: boolean;
}
type Command = { readonly kind: 'save' } | { readonly kind: 'rename'; readonly name: string };
const isCommand = (value: unknown): value is Command => {
  if (typeof value !== 'object' || value === null) return false;
  const command = value as { kind?: unknown; name?: unknown };
  return command.kind === 'save' || (command.kind === 'rename' && typeof command.name === 'string');
};
const HudChannel = defineGameChannel<Hud, Command>('test/hud', { command: isCommand });
const Other = defineGameChannel<{ readonly score: number }>('test/other');

const channels: MessageChannel[] = [];
function ports() {
  const channel = new MessageChannel();
  channels.push(channel);
  return { world: channel.port1, ui: channel.port2 };
}
afterEach(() => {
  for (const channel of channels.splice(0)) {
    channel.port1.close();
    channel.port2.close();
  }
});
/** MessagePort delivery is a task; two turns cover a request and its reply. */
const delivered = async () => {
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
};
function countStatePosts(port: MessagePort) {
  let count = 0;
  const original = port.postMessage.bind(port);
  port.postMessage = ((message: { kind?: string }) => {
    if (message.kind === 'state') count++;
    original(message);
  }) as MessagePort['postMessage'];
  return () => count;
}

describe('game channel', () => {
  it('posts state only when a field changed', async () => {
    const { world, ui } = ports();
    const posts = countStatePosts(world);
    const publisher = HudChannel.publish(world);
    const state = { health: 3, grounded: true };
    // No UI yet: nothing crosses the port.
    for (let frame = 0; frame < 100; frame++) publisher.set(state);
    await delivered();
    expect(posts()).toBe(0);
    const subscriber = HudChannel.subscribe(ui);
    const seen: Hud[] = [];
    subscriber.onState((state) => seen.push(state));
    for (let frame = 0; frame < 100; frame++) publisher.set(state);
    await delivered();
    expect(seen).toEqual([{ health: 3, grounded: true }]);
    // The caller may reuse its record: the publisher compares against its own copy.
    state.health = 2;
    publisher.set(state);
    publisher.set(state);
    await delivered();
    expect(seen).toEqual([
      { health: 3, grounded: true },
      { health: 2, grounded: true },
    ]);
    // One post answering the subscribe request, one for the change.
    expect(posts()).toBe(2);
    expect(subscriber.read()).toEqual({ health: 2, grounded: true });
  });

  it('distinguishes NaN, negative zero and a removed field', async () => {
    const { world, ui } = ports();
    const channel = defineGameChannel<Record<string, number>>('test/numbers');
    const publisher = channel.publish(world);
    const seen: Record<string, number>[] = [];
    channel.subscribe(ui).onState((state) => seen.push(state));
    await delivered();
    publisher.set({ a: Number.NaN, b: 0 });
    publisher.set({ a: Number.NaN, b: 0 });
    publisher.set({ a: Number.NaN, b: -0 });
    publisher.set({ a: Number.NaN });
    await delivered();
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual({ a: Number.NaN });
  });

  it('sends the current state to a UI that subscribes later', async () => {
    const { world, ui } = ports();
    const publisher = HudChannel.publish(world);
    publisher.set({ health: 1, grounded: false });
    await delivered();
    const late = HudChannel.subscribe(ui);
    expect(late.read()).toBeUndefined();
    await delivered();
    expect(late.read()).toEqual({ health: 1, grounded: false });
    const seen: Hud[] = [];
    late.onState((state) => seen.push(state));
    expect(seen).toEqual([{ health: 1, grounded: false }]);
  });

  it('delivers valid commands and counts rejected ones', async () => {
    const { world, ui } = ports();
    const publisher = HudChannel.publish(world);
    const subscriber = HudChannel.subscribe(ui);
    const received: Command[] = [];
    const release = publisher.onCommand((command) => received.push(command));
    subscriber.send({ kind: 'save' });
    subscriber.send({ kind: 'rename', name: 'slot' });
    ui.postMessage({ channel: 'test/hud', kind: 'command', value: { kind: 'rename', name: 7 } });
    ui.postMessage({ channel: 'test/hud', kind: 'command', value: null });
    ui.postMessage('not an envelope');
    await delivered();
    expect(received).toEqual([{ kind: 'save' }, { kind: 'rename', name: 'slot' }]);
    expect(publisher.rejectedCommands).toBe(2);
    release();
    subscriber.send({ kind: 'save' });
    await delivered();
    expect(received).toHaveLength(2);
  });

  it('delivers no command on a channel without a validator', async () => {
    const { world, ui } = ports();
    const publisher = Other.publish(world);
    const received: unknown[] = [];
    publisher.onCommand((command) => received.push(command));
    ui.postMessage({ channel: 'test/other', kind: 'command', value: { kind: 'save' } });
    await delivered();
    expect(received).toEqual([]);
    expect(publisher.rejectedCommands).toBe(1);
  });

  it('keeps channels on one port apart', async () => {
    const { world, ui } = ports();
    const hud = HudChannel.publish(world);
    const other = Other.publish(world);
    const hudSeen: Hud[] = [];
    const otherSeen: { score: number }[] = [];
    HudChannel.subscribe(ui).onState((state) => hudSeen.push(state));
    Other.subscribe(ui).onState((state) => otherSeen.push(state));
    await delivered();
    hud.set({ health: 3, grounded: true });
    other.set({ score: 9 });
    await delivered();
    expect(hudSeen).toEqual([{ health: 3, grounded: true }]);
    expect(otherSeen).toEqual([{ score: 9 }]);
  });

  it('stops delivery on dispose and leaves the borrowed port open', async () => {
    const { world, ui } = ports();
    const publisher = HudChannel.publish(world);
    const subscriber = HudChannel.subscribe(ui);
    const seen: Hud[] = [];
    const commands: Command[] = [];
    subscriber.onState((state) => seen.push(state));
    publisher.onCommand((command) => commands.push(command));
    subscriber.dispose();
    publisher.set({ health: 3, grounded: true });
    await delivered();
    expect(seen).toEqual([]);
    publisher.dispose();
    ui.postMessage({ channel: 'test/hud', kind: 'command', value: { kind: 'save' } });
    await delivered();
    expect(commands).toEqual([]);
    // The port still works for another owner.
    const again = HudChannel.subscribe(ui);
    HudChannel.publish(world).set({ health: 5, grounded: false });
    await delivered();
    expect(again.read()).toEqual({ health: 5, grounded: false });
  });
});
