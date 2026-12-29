import { definePlugin } from '@forgeax/engine-plugin/core';
import { createProfiler, type ProfilerOptions } from './profiler.js';

/** Opt-in CPU profiler capability plugin descriptor. */
export function profilerPlugin(options: ProfilerOptions = {}) {
  return definePlugin(
    {
      id: 'forgeax:profiler',
      displayName: 'CPU Profiler',
      realm: 'host',
      origin: 'engine',
      summary: 'Provides bounded CPU frame and schedule profiling when explicitly enabled.',
    },
    {
      name: 'profiler',
      provide: 'profiler',
      apply(ctx: { provide(key: string, value: unknown): void }) {
        ctx.provide('profiler', createProfiler(options));
      },
    },
  );
}
