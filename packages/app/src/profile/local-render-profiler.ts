import type { Profiler, RecorderSession } from '@forgeax/engine-profiler';
import { RENDER_PHASE_CATALOG, type Renderer } from '@forgeax/engine-render';

const PASS_PHASE_PREFIX = 'record/graph-execute/pass/';
const MAX_KNOWN_PASS_LABELS = 128;

interface ProfilerSessionLike extends RecorderSession {
  readonly detail: 'owner' | 'passes' | 'nested';
}

interface ProfilerLike {
  registerPhaseCatalog?: Profiler['registerPhaseCatalog'];
  activeSession?: () => RecorderSession | undefined;
}

interface MutableEncoder {
  beginRenderPass?: (...args: unknown[]) => unknown;
  beginComputePass?: (...args: unknown[]) => unknown;
  finish?: (...args: unknown[]) => unknown;
}

interface MutablePass {
  end?: () => void;
}

interface MutableQueue {
  submit?: (...args: unknown[]) => unknown;
  writeBuffer?: (...args: unknown[]) => unknown;
  writeTexture?: (...args: unknown[]) => unknown;
}

function sanitizePassLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined;
  const trimmed = label.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, 64).replace(/[^a-zA-Z0-9._:/-]+/g, '-');
}

function tryAssignMethod<T extends object, K extends keyof T>(target: T, key: K, fn: T[K]): void {
  try {
    target[key] = fn;
  } catch {
    // Non-writable host object; skip instrumentation silently.
  }
}

export interface LocalRenderProfilerHandle {
  readonly wrapDeviceObserver: <
    T extends
      | {
          deviceCreated(device: GPUDevice): void | Promise<void>;
          frameSubmitted?(): void;
          deviceRetired?(reason: string): void;
          readonly journalBudgetBytes?: number | undefined;
          journalCreated?(
            read: () =>
              | { readonly ok: true; readonly bytes: Uint8Array }
              | { readonly ok: false; readonly reason: string },
          ): void;
        }
      | undefined,
  >(
    inner: T,
  ) => NonNullable<T>;
  readonly wrapRenderer: (renderer: Renderer) => Renderer;
}

/**
 * Lightweight local-mode `render/*` profiler hook.
 * Outside an active `detail: 'nested'` capture during `renderer.draw`, each
 * wrapper returns immediately after one boolean check with zero allocations.
 */
export function createLocalRenderProfiler(
  rawProfiler: unknown,
): LocalRenderProfilerHandle | undefined {
  const profiler = rawProfiler as ProfilerLike | undefined;
  if (profiler === undefined || typeof profiler.activeSession !== 'function') return undefined;

  const knownPassLabels = new Set<string>();
  const declaredByCapture = new Map<string, ReadonlySet<string>>();
  let discoveredFrames = 0;
  let activeCaptureId: string | undefined;
  let activeSession: ProfilerSessionLike | undefined;
  let openChildDepth = 0;

  try {
    profiler.registerPhaseCatalog?.('render', RENDER_PHASE_CATALOG, () => {
      const dynamic: string[] = [];
      for (const label of knownPassLabels) dynamic.push(`${PASS_PHASE_PREFIX}${label}`);
      return dynamic;
    });
  } catch {
    // Already registered or unsupported profiler stub.
  }

  const getActiveDeclaredSet = (session: ProfilerSessionLike): ReadonlySet<string> => {
    const existing = declaredByCapture.get(session.captureId);
    if (existing !== undefined) return existing;
    const set = new Set<string>(RENDER_PHASE_CATALOG);
    for (const label of knownPassLabels) set.add(`${PASS_PHASE_PREFIX}${label}`);
    if (declaredByCapture.size > 4) declaredByCapture.clear();
    declaredByCapture.set(session.captureId, set);
    return set;
  };

  const openChildPhase = (phase: string): boolean => {
    const session = activeSession;
    if (session === undefined) return false;
    const res = session.beginPhase('render', phase);
    if (!res.ok) return false;
    openChildDepth += 1;
    return true;
  };

  const closeChildPhase = (opened: boolean): void => {
    if (!opened || activeSession === undefined || openChildDepth <= 0) return;
    openChildDepth -= 1;
    try {
      activeSession.endPhase();
    } catch {
      // Observational only.
    }
  };

  const rememberPassLabel = (descriptor: unknown): string | undefined => {
    const rawLabel =
      descriptor !== null && typeof descriptor === 'object'
        ? (descriptor as { readonly label?: unknown }).label
        : undefined;
    const label = sanitizePassLabel(rawLabel);
    if (label !== undefined && knownPassLabels.size < MAX_KNOWN_PASS_LABELS) {
      knownPassLabels.add(label);
    }
    return label;
  };

  const resolvePassPhase = (descriptor: unknown): string | undefined => {
    const label = rememberPassLabel(descriptor);
    const session = activeSession;
    if (session === undefined) return undefined;
    const declared = getActiveDeclaredSet(session);
    if (label !== undefined) {
      const named = `${PASS_PHASE_PREFIX}${label}`;
      if (declared.has(named)) return named;
    }
    return declared.has('record/graph-execute') ? 'record/graph-execute' : undefined;
  };

  const instrumentPass = (pass: unknown, opened: boolean): unknown => {
    if (!opened || pass === null || typeof pass !== 'object') return pass;
    const mutable = pass as MutablePass;
    const origEnd = mutable.end;
    if (typeof origEnd !== 'function') {
      closeChildPhase(opened);
      return pass;
    }
    let ended = false;
    tryAssignMethod(mutable, 'end', () => {
      try {
        return origEnd.call(pass);
      } finally {
        if (!ended) {
          ended = true;
          closeChildPhase(opened);
        }
      }
    });
    return pass;
  };

  const runWithChildPhase = <T>(phase: string, fn: () => T): T => {
    const opened = activeSession !== undefined && openChildPhase(phase);
    try {
      return fn();
    } finally {
      closeChildPhase(opened);
    }
  };

  const instrumentEncoder = (encoder: unknown): unknown => {
    if (encoder === null || typeof encoder !== 'object') return encoder;
    const mutable = encoder as MutableEncoder;
    const origRender = mutable.beginRenderPass;
    if (typeof origRender === 'function') {
      tryAssignMethod(mutable, 'beginRenderPass', (descriptor: unknown, ...rest: unknown[]) => {
        const phase = resolvePassPhase(descriptor);
        const opened = phase !== undefined && openChildPhase(phase);
        try {
          return instrumentPass(origRender.call(encoder, descriptor, ...rest), opened);
        } catch (error) {
          closeChildPhase(opened);
          throw error;
        }
      });
    }
    const origCompute = mutable.beginComputePass;
    if (typeof origCompute === 'function') {
      tryAssignMethod(mutable, 'beginComputePass', (descriptor: unknown, ...rest: unknown[]) => {
        const phase = resolvePassPhase(descriptor);
        const opened = phase !== undefined && openChildPhase(phase);
        try {
          return instrumentPass(origCompute.call(encoder, descriptor, ...rest), opened);
        } catch (error) {
          closeChildPhase(opened);
          throw error;
        }
      });
    }
    const origFinish = mutable.finish;
    if (typeof origFinish === 'function') {
      tryAssignMethod(mutable, 'finish', (...args: unknown[]) =>
        runWithChildPhase('submission/finish', () => origFinish.call(encoder, ...args)),
      );
    }
    return encoder;
  };

  const wrappedDevices = new WeakSet<object>();

  const instrumentDevice = (device: GPUDevice): void => {
    if (wrappedDevices.has(device)) return;
    wrappedDevices.add(device);
    const dev = device as unknown as {
      createCommandEncoder?: (...args: unknown[]) => unknown;
      queue?: MutableQueue;
    };
    const origCreate = dev.createCommandEncoder;
    if (typeof origCreate === 'function') {
      tryAssignMethod(dev, 'createCommandEncoder', (...args: unknown[]) => {
        const created = origCreate.call(device, ...args);
        if (activeSession === undefined && discoveredFrames >= 2) return created;
        return instrumentEncoder(created);
      });
    }
    const queue = dev.queue;
    if (queue === undefined || queue === null) return;
    const origSubmit = queue.submit;
    if (typeof origSubmit === 'function') {
      tryAssignMethod(queue, 'submit', (...args: unknown[]) =>
        runWithChildPhase('submission/submit', () => origSubmit.call(queue, ...args)),
      );
    }
    const origWriteBuffer = queue.writeBuffer;
    if (typeof origWriteBuffer === 'function') {
      tryAssignMethod(queue, 'writeBuffer', (...args: unknown[]) =>
        runWithChildPhase('record/uploads', () => origWriteBuffer.call(queue, ...args)),
      );
    }
    const origWriteTexture = queue.writeTexture;
    if (typeof origWriteTexture === 'function') {
      tryAssignMethod(queue, 'writeTexture', (...args: unknown[]) =>
        runWithChildPhase('record/uploads', () => origWriteTexture.call(queue, ...args)),
      );
    }
  };

  return {
    wrapDeviceObserver(inner) {
      return {
        ...(inner ?? {}),
        async deviceCreated(device: GPUDevice) {
          await inner?.deviceCreated(device);
          instrumentDevice(device);
        },
        frameSubmitted() {
          if (discoveredFrames < 2) discoveredFrames += 1;
          inner?.frameSubmitted?.();
        },
        ...(inner?.deviceRetired === undefined ? {} : { deviceRetired: inner.deviceRetired }),
        ...(inner?.journalBudgetBytes === undefined
          ? {}
          : { journalBudgetBytes: inner.journalBudgetBytes }),
        ...(inner?.journalCreated === undefined ? {} : { journalCreated: inner.journalCreated }),
      } as NonNullable<typeof inner>;
    },
    wrapRenderer(renderer) {
      const rawDraw = renderer.draw.bind(renderer);
      const rawDispose = renderer.dispose.bind(renderer);
      return new Proxy(renderer, {
        get(target, prop, receiver) {
          if (prop === 'draw') {
            return (input: Parameters<Renderer['draw']>[0]) => {
              const session = profiler.activeSession?.() as ProfilerSessionLike | undefined;
              if (session === undefined || session.detail !== 'nested') {
                const res = rawDraw(input);
                if (discoveredFrames < 2) discoveredFrames += 1;
                return res;
              }
              activeCaptureId = session.captureId;
              activeSession = session;
              openChildDepth = 0;
              const recordOpen = session.beginPhase('render', 'record').ok;
              try {
                return rawDraw(input);
              } finally {
                while (openChildDepth > 0) closeChildPhase(true);
                if (recordOpen) {
                  try {
                    session.endPhase();
                  } catch {}
                }
                if (activeCaptureId === session.captureId) {
                  activeCaptureId = undefined;
                  activeSession = undefined;
                }
              }
            };
          }
          if (prop === 'dispose') {
            return () => {
              activeSession = undefined;
              openChildDepth = 0;
              return rawDispose();
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}
