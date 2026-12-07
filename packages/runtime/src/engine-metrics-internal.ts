import type { EngineMetrics } from '@forgeax/engine-types';

/** Creates an isolated runtime-owned EngineMetrics counter store. */
export function createEngineMetrics(): EngineMetrics {
  const counters = new Map<string, number>();
  return {
    increment(name: string): void {
      counters.set(name, (counters.get(name) ?? 0) + 1);
    },
    snapshot(): Readonly<Record<string, number>> {
      const out: Record<string, number> = {};
      for (const [k, v] of counters) out[k] = v;
      return Object.freeze(out);
    },
    reset(): void {
      counters.clear();
    },
  };
}
