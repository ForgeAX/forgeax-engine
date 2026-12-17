// In-process NativeBridge client with structured Result errors and browser/desktop mock registry.
import { err, ok, type Result } from '@forgeax/engine-types';
import type { NativeBridgeError, NativeBridgeEvent, NativeBridgeTransport } from './spi.js';

export type NativePluginMockHandler = (
  method: string,
  payload: unknown,
  transfer?: Uint8Array,
) => Promise<unknown> | unknown;

export class NativeBridge implements NativeBridgeTransport {
  private readonly mocks = new Map<string, NativePluginMockHandler>();
  private readonly listeners = new Set<(event: NativeBridgeEvent) => void>();

  constructor(private readonly upstream?: NativeBridgeTransport) {}

  /** Registers a development/desktop mock plugin so gameplay runs without mobile SDKs. */
  registerMock(plugin: string, handler: NativePluginMockHandler): () => void {
    this.mocks.set(plugin, handler);
    return () => {
      if (this.mocks.get(plugin) === handler) {
        this.mocks.delete(plugin);
      }
    };
  }

  /** Emits a synthetic OS -> JS event (used by tests and OS callbacks). */
  emit(event: NativeBridgeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  hasPlugin(plugin: string): boolean {
    return this.mocks.has(plugin) || (this.upstream?.hasPlugin(plugin) ?? false);
  }

  async invoke<T = unknown>(
    plugin: string,
    method: string,
    payload?: unknown,
    transfer?: Uint8Array,
  ): Promise<Result<T, NativeBridgeError>> {
    const mock = this.mocks.get(plugin);
    if (mock) {
      try {
        const value = (await mock(method, payload, transfer)) as T;
        return ok(value);
      } catch (cause) {
        return err({
          code: 'bridge-method-failed',
          plugin,
          method,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
    if (this.upstream?.hasPlugin(plugin)) {
      return this.upstream.invoke<T>(plugin, method, payload, transfer);
    }
    return err({
      code: 'bridge-plugin-unavailable',
      plugin,
      method,
      message: `NativeBridge plugin "${plugin}" is not registered on this host`,
    });
  }

  subscribe(listener: (event: NativeBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    const unsubUpstream = this.upstream?.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      unsubUpstream?.();
    };
  }
}
