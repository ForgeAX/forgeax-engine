import type { ImportError } from '@forgeax/engine-types';
import type { UiAsset, UiInstance } from '../asset.js';
import type { UiError, UiResult } from '../errors.js';
import { uiError, uiPreviewLoadFailed } from '../errors.js';
import { mountUi } from '../mount.js';

export interface UiPreviewRect {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

export type UiPreviewAssetReadResult =
  | UiResult<UiAsset>
  | { readonly ok: false; readonly error: ImportError };

export interface UiPreviewScenarioReady {
  readonly parts: Readonly<Record<string, Element>>;
  readonly ready: true;
}

export interface UiPreviewScenarioContext {
  readonly instance: UiInstance;
  readonly signal: AbortSignal;
}

export interface UiPreviewScenario {
  readonly requiredParts: readonly string[];
  readonly prepare: (
    context: UiPreviewScenarioContext,
  ) => UiResult<UiPreviewScenarioReady> | Promise<UiResult<UiPreviewScenarioReady>>;
}

export interface UiPreviewAssetChanged {
  readonly guids: readonly string[];
  readonly sourcePath: string;
  readonly revision: number;
}

export type UiPreviewAssetChangeSubscription = (
  listener: (change: UiPreviewAssetChanged) => Promise<UiResult<UiInstance | null>>,
) => () => void;

export type UiPreviewState = 'loading' | 'mounted' | 'rebuilding' | 'failed' | 'disposed';

export interface UiPreviewSessionOptions {
  readonly guid: string;
  /** Bind the host's existing source read; the UI owns no asset cache or invalidation. */
  readonly readAsset: (guid: string) => Promise<UiPreviewAssetReadResult>;
  readonly root: HTMLElement;
  readonly rect: UiPreviewRect;
  readonly layer?: number;
  readonly onAction?: (name: string, event: Event) => void;
  readonly scenario?: UiPreviewScenario;
  readonly scenarioTimeoutMs?: number;
}

export interface UiPreviewSession {
  readonly guid: string;
  readonly state: UiPreviewState;
  readonly instance: UiInstance | null;
  open(): Promise<UiResult<UiInstance>>;
  rebuild(): Promise<UiResult<UiInstance>>;
  retry(): Promise<UiResult<UiInstance>>;
  handleAssetChanged(change: UiPreviewAssetChanged): Promise<UiResult<UiInstance | null>>;
  subscribeToAssetChanges(subscribe: UiPreviewAssetChangeSubscription): () => void;
  dispose(): UiResult<void>;
}

function loadFailureMessage(loadError: UiError | ImportError): string {
  if ('message' in loadError.detail) return loadError.detail.message;
  if (loadError instanceof Error) return loadError.message;
  return 'preview asset failed to load';
}

function validRect(rect: UiPreviewRect): boolean {
  return (
    Number.isFinite(rect.x ?? 0) &&
    Number.isFinite(rect.y ?? 0) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function applyRect(instance: UiInstance, rect: UiPreviewRect): void {
  const style = instance.host.style;
  style.inset = 'auto';
  style.left = `${rect.x ?? 0}px`;
  style.top = `${rect.y ?? 0}px`;
  style.width = `${rect.width}px`;
  style.height = `${rect.height}px`;
}

async function prepareScenario(
  scenario: UiPreviewScenario,
  instance: UiInstance,
  timeoutMs: number,
): Promise<UiResult<UiPreviewScenarioReady>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = Promise.resolve(scenario.prepare({ instance, signal: instance.signal }));
    const timeout = new Promise<UiResult<UiPreviewScenarioReady>>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            uiError(
              'preview-scenario-timeout',
              `scenario did not become ready within ${timeoutMs}ms`,
            ),
          ),
        timeoutMs,
      );
    });
    const result = await Promise.race([pending, timeout]);
    if (!result.ok) return result;
    for (const part of scenario.requiredParts) {
      if (!(part in result.value.parts) || !result.value.parts[part])
        return uiError(
          'preview-scenario-missing-part',
          `scenario did not provide required part: ${part}`,
        );
    }
    if (!result.value.ready)
      return uiError('preview-scenario-failed', 'scenario did not report ready');
    return result;
  } catch (cause) {
    return uiError(
      'preview-scenario-failed',
      cause instanceof Error ? cause.message : String(cause),
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createUiPreviewSession(options: UiPreviewSessionOptions): UiPreviewSession {
  let state: UiPreviewState = 'loading';
  let current: UiInstance | null = null;
  let generation = 0;
  const timeoutMs = options.scenarioTimeoutMs ?? 5000;
  const unsubscribers: Array<() => void> = [];
  const stale = () => uiError('preview-stale-completion', 'an older preview generation completed');
  const disposed = () => uiError('preview-disposed', 'preview session is disposed');
  const fail = (code: UiError['code'], message: string) => {
    state = 'failed';
    return uiError(code, message);
  };

  const run = async (token: number): Promise<UiResult<UiInstance>> => {
    if (token !== generation) return stale();
    if (typeof document === 'undefined' || typeof AbortController === 'undefined')
      return fail('invalid-environment', 'DOM APIs are unavailable');
    if (!(options.root instanceof HTMLElement))
      return fail('invalid-root', 'root is not an HTMLElement');
    if (!validRect(options.rect))
      return fail('invalid-preview-rect', 'rect width and height must be positive finite numbers');
    const loaded = await options.readAsset(options.guid);
    if (token !== generation) return stale();
    if (!loaded.ok) {
      state = 'failed';
      const diagnostics =
        'diagnostics' in loaded.error.detail ? loaded.error.detail.diagnostics : undefined;
      return uiPreviewLoadFailed(loadFailureMessage(loaded.error), options.guid, diagnostics);
    }
    const mounted = mountUi(loaded.value, {
      root: options.root,
      layer: options.layer ?? 0,
      ...(options.onAction ? { onAction: options.onAction } : {}),
    });
    if (!mounted.ok) {
      state = 'failed';
      return mounted;
    }
    const instance = mounted.value;
    applyRect(instance, options.rect);
    if (token !== generation) {
      instance.dispose();
      return stale();
    }
    if (options.scenario) {
      const prepared = await prepareScenario(options.scenario, instance, timeoutMs);
      if (token !== generation) {
        instance.dispose();
        return stale();
      }
      if (!prepared.ok) {
        instance.dispose();
        state = 'failed';
        return prepared;
      }
    }
    current = instance;
    state = 'mounted';
    return { ok: true, value: instance };
  };

  const session: UiPreviewSession = {
    guid: options.guid,
    get state() {
      return state;
    },
    get instance() {
      return current;
    },
    async open() {
      if (state === 'disposed') return disposed();
      if (state === 'mounted' && current) return { ok: true, value: current };
      if (state !== 'loading')
        return uiError('preview-invalid-transition', `open is not valid from ${state}`);
      return run(++generation);
    },
    async rebuild() {
      if (state === 'disposed') return disposed();
      current?.dispose();
      current = null;
      state = 'rebuilding';
      return run(++generation);
    },
    async retry() {
      if (state === 'disposed') return disposed();
      if (state !== 'failed')
        return uiError('preview-invalid-transition', `retry is not valid from ${state}`);
      state = 'loading';
      return run(++generation);
    },
    async handleAssetChanged(change) {
      if (state === 'disposed') return disposed();
      const target = options.guid.toLowerCase();
      if (!change.guids.some((guid) => guid.toLowerCase() === target))
        return { ok: true, value: current };
      return session.rebuild();
    },
    subscribeToAssetChanges(subscribe) {
      let active = true;
      const unsubscribe = subscribe(async (change) => {
        if (!active || state === 'disposed') return { ok: true, value: current };
        return session.handleAssetChanged(change);
      });
      const stop = (): void => {
        if (!active) return;
        active = false;
        unsubscribe();
        const index = unsubscribers.indexOf(stop);
        if (index >= 0) unsubscribers.splice(index, 1);
      };
      unsubscribers.push(stop);
      return stop;
    },
    dispose() {
      if (state === 'disposed') return { ok: true, value: undefined };
      generation++;
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      current?.dispose();
      current = null;
      state = 'disposed';
      return { ok: true, value: undefined };
    },
  };
  return session;
}
