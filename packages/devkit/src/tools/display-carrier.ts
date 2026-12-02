import type { Frame, Page } from 'playwright';

/** Identity owned by the Engine run service and echoed by a borrowed carrier. */
export interface BrowserCarrierRunIdentity {
  readonly serviceId: string;
  readonly runId: string;
}

/** Stable identity returned by a display carrier; never infer it from URL/page order. */
export interface BrowserCarrierTarget {
  readonly leaseId: string;
  readonly targetId: string;
  readonly kind: string;
  readonly surfaceId: string;
  readonly run: BrowserCarrierRunIdentity;
  readonly generation: number;
  readonly width: number;
  readonly height: number;
  readonly gpu: 'auto' | 'hardware' | 'software';
}

export interface BrowserCarrierRequest
  extends Pick<BrowserCarrierTarget, 'run' | 'generation' | 'gpu' | 'width' | 'height'> {
  readonly headless: boolean;
  readonly url: string;
}

export interface BrowserCarrierFallback {
  readonly carrier: 'private-browser';
  readonly fallbackReason: string;
  readonly message?: string;
}

export interface BrowserCarrierLeaseSelection {
  readonly carrier: 'borrowed';
  readonly target: BrowserCarrierTarget;
  readonly release: (reason?: string) => Promise<void>;
}

export type BrowserCarrierSelection = BrowserCarrierFallback | BrowserCarrierLeaseSelection;

export type BrowserExecutionTarget =
  | { readonly kind: 'page'; readonly ownerPage: Page; readonly realm: Page }
  | {
      readonly kind: 'frame';
      readonly ownerPage: Page;
      readonly realm: Frame;
      readonly surfaceSelector: string;
    };

export interface BrowserCarrierAttachment {
  readonly page: Page;
  readonly target: BrowserCarrierTarget;
  readonly execution: BrowserExecutionTarget;
  readonly close: (reason?: string) => Promise<void>;
}

export interface BrowserCarrierAcquireOptions {
  readonly signal?: AbortSignal;
  readonly releaseReason?: string;
}

export interface BrowserCarrierAcquireResult {
  readonly attachment?: BrowserCarrierAttachment;
  readonly fallbackReason?: string;
}

export interface BrowserCarrierAdapter {
  readonly select: (
    request: BrowserCarrierRequest,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<BrowserCarrierSelection>;
  readonly attach: (
    selection: BrowserCarrierLeaseSelection,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<BrowserCarrierAttachment>;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';
const hasText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
function assertType(ok: boolean, message: string): asserts ok {
  if (!ok) throw new TypeError(message);
}

export function assertBrowserCarrierTarget(target: BrowserCarrierTarget): BrowserCarrierTarget {
  assertType(
    isObj(target) &&
      hasText(target.leaseId) &&
      hasText(target.targetId) &&
      hasText(target.kind) &&
      typeof target.surfaceId === 'string' &&
      /^[_A-Za-z][_A-Za-z0-9-]*$/.test(target.surfaceId),
    'browser carrier target identity and surfaceId must be valid',
  );
  assertType(
    isObj(target.run) && hasText(target.run.serviceId) && hasText(target.run.runId),
    'browser carrier run identity must be non-empty',
  );
  assertType(
    Number.isSafeInteger(target.generation) && target.generation >= 0,
    'browser carrier target generation must be non-negative',
  );
  assertType(
    Number.isSafeInteger(target.width) && target.width > 0,
    'browser carrier target width must be positive',
  );
  assertType(
    Number.isSafeInteger(target.height) && target.height > 0,
    'browser carrier target height must be positive',
  );
  assertType(
    target.gpu === 'auto' || target.gpu === 'hardware' || target.gpu === 'software',
    'browser carrier target GPU mode is invalid',
  );
  return target;
}

export function assertBrowserCarrierTargetMatch(
  expected: BrowserCarrierTarget,
  actual: BrowserCarrierTarget,
): BrowserCarrierTarget {
  assertBrowserCarrierTarget(expected);
  assertBrowserCarrierTarget(actual);
  assertType(
    expected.leaseId === actual.leaseId &&
      expected.targetId === actual.targetId &&
      expected.kind === actual.kind &&
      expected.surfaceId === actual.surfaceId &&
      expected.run.serviceId === actual.run.serviceId &&
      expected.run.runId === actual.run.runId &&
      expected.generation === actual.generation,
    'browser carrier attachment target does not match its selection',
  );
  return actual;
}

export function assertBrowserCarrierTargetForRequest(
  request: BrowserCarrierRequest,
  target: BrowserCarrierTarget,
): BrowserCarrierTarget {
  assertBrowserCarrierTarget(target);
  assertType(
    request.run.serviceId === target.run.serviceId &&
      request.run.runId === target.run.runId &&
      request.generation === target.generation,
    'browser carrier target does not match the requesting run generation',
  );
  assertType(
    request.gpu === 'auto' || target.gpu === request.gpu,
    'browser carrier target does not satisfy the requested GPU mode',
  );
  return target;
}

const EXECUTION_METHODS = ['goto', 'evaluate', 'locator', 'waitForFunction', 'waitForTimeout'];
const hasExecutionMethods = (value: unknown): value is Page | Frame =>
  isObj(value) && EXECUTION_METHODS.every((m) => typeof Reflect.get(value, m) === 'function');

export function assertBrowserCarrierAttachment(
  attachment: BrowserCarrierAttachment,
): BrowserCarrierAttachment {
  assertType(isObj(attachment), 'browser carrier attachment must be an object');
  assertType(
    hasExecutionMethods(attachment.page) && typeof attachment.close === 'function',
    'browser carrier attachment owner page or close handle is invalid',
  );
  const execution = attachment.execution;
  assertType(isObj(execution), 'browser carrier attachment execution realm is required');
  assertType(
    execution.ownerPage === attachment.page && hasExecutionMethods(execution.realm),
    'browser carrier execution realm is not owned by its attachment page',
  );
  if (execution.kind === 'page') {
    assertType(
      execution.realm === attachment.page,
      'browser carrier page execution must use its owner page',
    );
  } else if (execution.kind === 'frame') {
    assertType(
      typeof execution.realm.page === 'function' && execution.realm.page() === attachment.page,
      'browser carrier frame execution must belong to its owner page',
    );
    assertType(
      /^#[A-Za-z_][A-Za-z0-9_-]*$/.test(execution.surfaceSelector),
      'browser carrier frame surfaceSelector must be a stable id selector',
    );
    assertType(
      execution.surfaceSelector === `#${attachment.target.surfaceId}`,
      'browser carrier frame surfaceSelector does not match its target surfaceId',
    );
  } else {
    throw new TypeError('browser carrier execution kind is invalid');
  }
  return attachment;
}

export async function assertBrowserCarrierSurface(
  attachment: BrowserCarrierAttachment,
): Promise<void> {
  const execution = attachment.execution;
  if (execution.kind !== 'frame') return;
  const locator = attachment.page.locator(execution.surfaceSelector);
  assertType(
    (await locator.count()) === 1,
    'browser carrier frame surface must resolve to exactly one element',
  );
  const handle = await locator.elementHandle();
  assertType(handle !== null, 'browser carrier frame surface element is unavailable');
  try {
    const identity = await handle.evaluate((el) => ({ tagName: el.tagName, id: el.id }));
    assertType(identity.tagName === 'IFRAME', 'browser carrier frame surface must be an iframe');
    assertType(
      identity.id === attachment.target.surfaceId,
      'browser carrier frame surface identity does not match its target',
    );
    assertType(
      (await handle.contentFrame()) === execution.realm,
      'browser carrier frame surface does not own its execution realm',
    );
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

function throwIfBrowserCarrierAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('The browser carrier request was aborted');
  error.name = 'AbortError';
  throw error;
}

export async function acquireBrowserCarrierPage(
  carrier: BrowserCarrierAdapter,
  request: BrowserCarrierRequest,
  options: BrowserCarrierAcquireOptions = {},
): Promise<BrowserCarrierAcquireResult> {
  const releaseReason = options.releaseReason ?? 'engine-carrier-attach-failed';
  const callOpts = options.signal === undefined ? {} : { signal: options.signal };
  throwIfBrowserCarrierAborted(options.signal);
  const selection = await carrier.select(request, callOpts);
  if (options.signal?.aborted) {
    if (selection.carrier === 'borrowed')
      await selection.release(releaseReason).catch(() => undefined);
    throwIfBrowserCarrierAborted(options.signal);
  }
  if (selection.carrier === 'private-browser') return { fallbackReason: selection.fallbackReason };
  let attachmentClosed = false;
  let attached: BrowserCarrierAttachment | undefined;
  const closeAttached = async () => {
    if (attached === undefined || attachmentClosed) return;
    try {
      await attached.close(releaseReason);
      attachmentClosed = true;
    } catch {
      // Selection release below remains the best remaining cleanup.
    }
  };
  try {
    assertBrowserCarrierTargetForRequest(request, selection.target);
    attached = assertBrowserCarrierAttachment(await carrier.attach(selection, callOpts));
    if (options.signal?.aborted) {
      await closeAttached();
      throwIfBrowserCarrierAborted(options.signal);
    }
    assertBrowserCarrierTargetMatch(selection.target, attached.target);
    await assertBrowserCarrierSurface(attached);
    return { attachment: attached };
  } catch (error) {
    await closeAttached();
    if (!attachmentClosed) await selection.release(releaseReason).catch(() => undefined);
    throw error;
  }
}
