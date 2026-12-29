import type { Result } from '@forgeax/engine-types';

export { withCombinedSignal } from './abort.js';
export type { PlatformError, PlatformErrorCode } from './lifecycle.js';
export {
  createPlatformClock,
  createPlatformLifecycle,
  nowMs,
  platformError,
  releasePlatformResources,
} from './lifecycle.js';
export * from './storage.js';
export type {
  ServeTaskWorkerOptions,
  SliceJob,
  SliceModule,
  SliceOutcome,
  SliceRegistry,
  TaskClient,
  TaskPool,
  TaskPoolOptions,
  TaskPoolToWorkerMessage,
  TaskWorkerFactory,
  TaskWorkerLink,
  TaskWorkerListener,
  TaskWorkerToPoolMessage,
} from './task-pool.js';
export {
  createTaskClient,
  createTaskPool,
  defaultTaskWorkerCount,
  serveTaskClient,
  serveTaskWorker,
} from './task-pool.js';

import type { PlatformError } from './lifecycle.js';

export interface DisplayRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayFacts {
  /** Window and safe-area coordinates are logical pixels. */
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly safeArea: DisplayRect;
  /** Actual drawing-buffer dimensions, independently of logical window size. */
  readonly drawingWidth: number;
  readonly drawingHeight: number;
}

export type PlatformEvent =
  | { readonly kind: 'visibility'; readonly visible: boolean }
  | { readonly kind: 'display'; readonly display: DisplayFacts }
  | { readonly kind: 'memory-pressure'; readonly level: 'moderate' | 'critical' | 'unknown' }
  | { readonly kind: 'surface-lost'; readonly cause: unknown };

/** Idempotent release; native failures throw PlatformError with all cleanup causes. */
export type PlatformRelease = () => void;

export interface PlatformClock {
  /** Finite monotonic milliseconds in this realm's native time origin. */
  now(): Result<number, PlatformError>;
}

/** Host facts and native callbacks; App owns frame policy and World owns game time. */
export interface Platform extends PlatformClock {
  /** One future host callback. Its execution does not prove GPU completion. */
  requestFrame(callback: () => void): Result<PlatformRelease, PlatformError>;
  display(): Result<DisplayFacts, PlatformError>;
  visible(): boolean;
  subscribe(listener: (event: PlatformEvent) => void): Result<PlatformRelease, PlatformError>;
  /** Release this platform's native listeners and pending callbacks. */
  dispose(): void;
}

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the browser DOM platform adapter. */
export function browserPlatformPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.platform.browser',
      displayName: 'Browser Platform',
      realm: 'host',
      capabilities: ['dom'],
      origin: 'engine',
      summary: 'Browser lifecycle, clock, display facts, storage, and task-pool adapters.',
    },
    {
      name: 'platform-browser',
      apply() {
        // Adapter instances are constructed explicitly by the host bootstrap.
      },
    },
  );
}
