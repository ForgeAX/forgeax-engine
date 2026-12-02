/** Structural channel shared by load observers in DOM and native consumers. */
export interface LoadChannel {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
  /** Native Node channels must not keep their recording process alive. */
  unref?(): void;
}

type LoadChannelConstructor = new (name: string) => LoadChannel;

export const loadChannelConstructor = (): LoadChannelConstructor | undefined =>
  (globalThis as unknown as { BroadcastChannel?: LoadChannelConstructor }).BroadcastChannel;

export const isPageRealm = (): boolean =>
  typeof (globalThis as { document?: unknown }).document === 'object';

export const randomRealmId = (length = 10): string =>
  Math.random()
    .toString(36)
    .slice(2, 2 + length);

export function openLoadChannel(
  name: string,
  onMessage: (data: unknown, channel: LoadChannel) => void,
): LoadChannel | undefined {
  const Channel = loadChannelConstructor();
  if (Channel === undefined) return undefined;
  try {
    const channel = new Channel(name);
    channel.unref?.();
    channel.onmessage = (event) => onMessage(event.data, channel);
    return channel;
  } catch {
    return undefined;
  }
}
