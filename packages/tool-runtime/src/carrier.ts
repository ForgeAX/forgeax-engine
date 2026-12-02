import { validateRealmBootstrapPayload } from './capability.js';
import type { JsonValue, ToolTerminal } from './types.js';

export type CarrierPhase = CarrierState['state'];

export type CarrierErrorCode =
  | 'carrier-consumer-mismatch'
  | 'carrier-token-invalid'
  | 'carrier-offer-expired'
  | 'carrier-started'
  | 'carrier-exited'
  | 'carrier-lease-required'
  | 'carrier-payload-live-state'
  | 'carrier-descriptor-mismatch'
  | 'carrier-recipe-mismatch'
  | 'carrier-provider-exit'
  | 'carrier-capture-failed'
  | 'carrier-cleanup-failed';

export interface CarrierError {
  readonly code: CarrierErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CarrierOffer {
  readonly schemaVersion: '1.0.0';
  readonly projectId: string;
  readonly consumerId: string;
  readonly offerId: string;
  readonly endpoint: string;
  readonly bearerToken: string;
  readonly livenessToken: string;
  readonly expiresAt: number;
  readonly descriptorDigest?: string;
  readonly recipeDigest?: string;
  readonly state: 'offered';
}

export interface CarrierLease {
  readonly leaseId: string;
  readonly offerId: string;
  readonly consumerId: string;
  readonly state: 'leased';
}

export type CarrierState =
  | { readonly state: 'offered' | 'expired' | 'fallback' }
  | { readonly state: 'leased' | 'started' | 'exited'; readonly leaseId: string };

export interface CarrierStateMachine {
  readonly offer: CarrierOffer;
  readonly lease: {
    (request: CarrierLeaseRequest): CarrierResult<CarrierLease>;
    (leaseId: string, request: CarrierLeaseRequest): CarrierResult<CarrierLease>;
  };
  readonly started: (leaseId: string) => CarrierResult<CarrierState>;
  readonly exit: (leaseId: string) => CarrierResult<CarrierState>;
  readonly fallback: () => CarrierResult<CarrierState>;
  readonly snapshot: () => CarrierState;
}

export interface CarrierLeaseRequest {
  readonly consumerId: string;
  readonly bearerToken: string;
  readonly now: number;
  readonly descriptorDigest?: string;
  readonly recipeDigest?: string;
}

export type CarrierResult<T> =
  | { readonly ok: true; readonly value: T; readonly state: CarrierPhase }
  | { readonly ok: false; readonly error: CarrierError };

export interface CarrierStateMachineOptions {
  readonly projectId: string;
  readonly consumerId: string;
  readonly endpoint: string;
  readonly now: number;
  readonly ttlMs: number;
  readonly payload?: unknown;
  readonly descriptorDigest?: string;
  readonly recipeDigest?: string;
}

const token = (): string => crypto.randomUUID().replaceAll('-', '');

const fail = (
  code: CarrierErrorCode,
  expected: string,
  hint: string,
  detail: Readonly<Record<string, unknown>> = {},
): CarrierResult<never> => ({ ok: false, error: { code, expected, hint, detail } });

const LIVE_KEYS = new Set([
  'world',
  'renderer',
  'canvas',
  'ui',
  'profile',
  'liveHandle',
  'context',
  'fiber',
]);

function containsLiveKey(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((entry) => containsLiveKey(entry, seen));
  return Object.entries(value).some(([k, v]) => LIVE_KEYS.has(k) || containsLiveKey(v, seen));
}

function assertLoopbackHttp(endpoint: string, message: string): void {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname))
    throw new TypeError(message);
}

function assertLoopbackTransport(
  options: { readonly endpoint: string; readonly bearerToken: string },
  label: string,
): void {
  assertLoopbackHttp(options.endpoint, `${label} transport endpoint must be loopback HTTP`);
  if (options.bearerToken.length < 8) throw new TypeError(`${label} bearer token is too short`);
}

function validateOptions(options: CarrierStateMachineOptions): void {
  if (options.projectId.length === 0 || options.consumerId.length === 0)
    throw new TypeError('carrier projectId and consumerId must not be empty');
  assertLoopbackHttp(options.endpoint, 'carrier endpoint must be loopback HTTP');
  if (!Number.isFinite(options.now) || !Number.isFinite(options.ttlMs) || options.ttlMs <= 0)
    throw new TypeError('carrier clock and ttl must be finite and positive');
  if (containsLiveKey(options.payload)) throw new TypeError('carrier-payload-live-state');
}

export function createCarrierStateMachine(
  options: CarrierStateMachineOptions,
): CarrierStateMachine {
  validateOptions(options);
  const offer: CarrierOffer = {
    schemaVersion: '1.0.0',
    projectId: options.projectId,
    consumerId: options.consumerId,
    offerId: `offer:${token()}`,
    endpoint: options.endpoint,
    bearerToken: token(),
    livenessToken: token(),
    expiresAt: options.now + options.ttlMs,
    ...(options.descriptorDigest === undefined
      ? {}
      : { descriptorDigest: options.descriptorDigest }),
    ...(options.recipeDigest === undefined ? {} : { recipeDigest: options.recipeDigest }),
    state: 'offered',
  };
  let state: CarrierState = { state: 'offered' };

  const leaseOffer = (
    requestOrId: CarrierLeaseRequest | string,
    maybeRequest?: CarrierLeaseRequest,
  ): CarrierResult<CarrierLease> => {
    const request = typeof requestOrId === 'string' ? maybeRequest : requestOrId;
    const requestedLeaseId = typeof requestOrId === 'string' ? requestOrId : undefined;
    if (request === undefined)
      return fail(
        'carrier-token-invalid',
        'a complete lease request',
        'Provide consumer identity, bearer token, and current time.',
      );
    if (state.state === 'started')
      return fail(
        'carrier-started',
        'a started carrier not to be retried',
        'Report one terminal failure and clean up the existing started lease.',
      );
    if (state.state === 'exited')
      return fail(
        'carrier-exited',
        'an exited carrier not to be retried',
        'Re-run the operation from a serialized snapshot instead of migrating live state.',
      );
    if (request.consumerId !== offer.consumerId)
      return fail(
        'carrier-consumer-mismatch',
        'the offer consumer identity to match',
        'Use the consumer identity that was authenticated for this project offer.',
        { expected: offer.consumerId, actual: request.consumerId },
      );
    if (request.bearerToken !== offer.bearerToken)
      return fail(
        'carrier-token-invalid',
        'the bearer token to match the ephemeral offer',
        'Request a fresh visible offer; never persist or guess bearer tokens.',
      );
    if (offer.descriptorDigest !== undefined && request.descriptorDigest !== offer.descriptorDigest)
      return fail(
        'carrier-descriptor-mismatch',
        'the descriptor digest to match the authenticated offer',
        'Refresh the descriptor and request a new visible offer before retrying.',
        { expected: offer.descriptorDigest, actual: request.descriptorDigest },
      );
    if (offer.recipeDigest !== undefined && request.recipeDigest !== offer.recipeDigest)
      return fail(
        'carrier-recipe-mismatch',
        'the recipe digest to match the authenticated offer',
        'Serialize the current snapshot and request a fresh visible offer before retrying.',
        { expected: offer.recipeDigest, actual: request.recipeDigest },
      );
    if (state.state === 'fallback')
      return fail(
        'carrier-lease-required',
        'an active offer before leasing',
        'Request a fresh offer after choosing fallback.',
      );
    if (state.state === 'expired' || request.now >= offer.expiresAt) {
      state = { state: 'expired' };
      return fail(
        'carrier-offer-expired',
        'the offer to be within its expiry window',
        'Fall back to the ordinary visible carrier before retrying.',
        { expiresAt: offer.expiresAt, now: request.now },
      );
    }
    if (
      requestedLeaseId !== undefined &&
      (state.state !== 'leased' || requestedLeaseId !== state.leaseId)
    )
      return fail(
        'carrier-token-invalid',
        'the lease id to match the authenticated offer',
        'Use the lease id returned by the first successful lease.',
      );
    const lease: CarrierLease = {
      leaseId: `lease:${token()}`,
      offerId: offer.offerId,
      consumerId: request.consumerId,
      state: 'leased',
    };
    state = { state: 'leased', leaseId: lease.leaseId };
    return { ok: true, value: lease, state: 'leased' };
  };

  const transition = (next: CarrierState): CarrierResult<CarrierState> => {
    state = next;
    return { ok: true, value: state, state: state.state };
  };

  return {
    offer,
    lease: leaseOffer,
    started: (leaseId) =>
      (state.state !== 'leased' && state.state !== 'started') || state.leaseId !== leaseId
        ? fail(
            'carrier-lease-required',
            'a valid lease before started',
            'Lease the authenticated offer before reporting provider started.',
          )
        : transition({ state: 'started', leaseId }),
    exit: (leaseId) =>
      state.state !== 'started' || state.leaseId !== leaseId
        ? fail(
            'carrier-lease-required',
            'a started lease before provider exit',
            'Provider exit is terminal only after started has been acknowledged.',
          )
        : transition({ state: 'exited', leaseId }),
    fallback: () =>
      state.state === 'started' || state.state === 'exited'
        ? fail(
            'carrier-started',
            'fallback to happen before provider started',
            'Do not retry or migrate a carrier after started; return its terminal failure.',
            { state: state.state },
          )
        : transition({ state: 'fallback' }),
    snapshot: () => state,
  };
}

export interface CarrierExecutionRequest {
  readonly leaseId: string;
  readonly descriptorDigest: string;
  readonly recipeDigest: string;
  readonly args: unknown;
}

export interface AuthenticatedCarrierTransport {
  readonly endpoint: string;
  readonly connected: boolean;
  readonly lease: (request: CarrierLeaseRequest) => Promise<CarrierResult<CarrierLease>>;
  readonly started: (request: { readonly leaseId: string }) => Promise<CarrierResult<CarrierState>>;
  readonly execute: (request: CarrierExecutionRequest) => Promise<{
    readonly ok: true;
    readonly value: ToolTerminal<unknown>;
    readonly state: CarrierPhase;
  }>;
  readonly exit: (request: { readonly leaseId: string }) => Promise<CarrierResult<CarrierState>>;
  readonly close: () => void;
}

export interface AuthenticatedCarrierTransportOptions {
  readonly endpoint: string;
  readonly bearerToken: string;
}

export class CarrierTransportError extends Error {
  readonly code: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(error: {
    readonly code: string;
    readonly expected?: string;
    readonly hint?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }) {
    super(error.code);
    this.name = 'CarrierTransportError';
    this.code = error.code;
    if (error.expected !== undefined) this.expected = error.expected;
    if (error.hint !== undefined) this.hint = error.hint;
    if (error.detail !== undefined) this.detail = error.detail;
  }
}

const postJson = (
  url: string,
  bearerToken: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal === undefined ? {} : { signal }),
  });

export function createAuthenticatedCarrierTransport(
  options: AuthenticatedCarrierTransportOptions,
): AuthenticatedCarrierTransport {
  assertLoopbackTransport(options, 'carrier');
  let connected = true;
  async function request<T>(path: string, payload: unknown): Promise<T> {
    if (!connected)
      throw new CarrierTransportError({
        code: 'carrier-exited',
        expected: 'a connected carrier transport',
        hint: 'Request a fresh visible offer after provider exit.',
      });
    let response: Response;
    try {
      response = await postJson(`${options.endpoint}${path}`, options.bearerToken, payload);
    } catch (cause) {
      throw new CarrierTransportError({
        code: 'carrier-provider-exit',
        expected: 'the carrier provider to remain reachable',
        hint: 'Offer a fresh carrier; do not fallback after started.',
        detail: { cause: cause instanceof Error ? cause.message : String(cause) },
      });
    }
    const value: unknown = await response.json().catch(() => ({}));
    if (
      !response.ok ||
      typeof value !== 'object' ||
      value === null ||
      !('ok' in value) ||
      value.ok !== true
    ) {
      const errObj =
        typeof value === 'object' &&
        value !== null &&
        'error' in value &&
        typeof value.error === 'object' &&
        value.error !== null
          ? (value.error as Record<string, unknown>)
          : {
              code: 'carrier-provider-exit',
              expected: 'a successful carrier response',
              hint: 'Offer a fresh carrier and retry from a serialized snapshot.',
            };
      throw new CarrierTransportError({
        code: typeof errObj.code === 'string' ? errObj.code : 'carrier-provider-exit',
        ...(typeof errObj.expected === 'string' ? { expected: errObj.expected } : {}),
        ...(typeof errObj.hint === 'string' ? { hint: errObj.hint } : {}),
        ...(typeof errObj.detail === 'object' && errObj.detail !== null
          ? { detail: errObj.detail as Readonly<Record<string, unknown>> }
          : {}),
      });
    }
    return value as T;
  }
  return {
    endpoint: options.endpoint,
    get connected() {
      return connected;
    },
    lease: (payload) => request('/lease', payload),
    started: (payload) => request('/start', payload),
    execute: (payload) => request('/execute', payload),
    exit: (payload) => request('/exit', payload),
    close() {
      connected = false;
    },
  };
}

export interface ServiceWireRequest {
  readonly descriptorDigest: string;
  readonly recipeDigest: string;
  readonly args: JsonValue;
}

export type ServiceWireHandler = (
  request: ServiceWireRequest,
) => Promise<ToolTerminal<unknown>> | ToolTerminal<unknown>;

export interface AuthenticatedLoopbackTransport {
  readonly endpoint: string;
  readonly connected: boolean;
  readonly request: (
    request: ServiceWireRequest,
    bearerToken: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<ToolTerminal<unknown>>;
  readonly close: () => void;
}

export interface AuthenticatedLoopbackTransportOptions {
  readonly endpoint: string;
  readonly bearerToken: string;
}

export function createAuthenticatedLoopbackTransport(
  options: AuthenticatedLoopbackTransportOptions,
): AuthenticatedLoopbackTransport {
  assertLoopbackTransport(options, 'service');
  let connected = true;
  return {
    endpoint: options.endpoint,
    get connected() {
      return connected;
    },
    async request(request, bearerToken, requestOptions = {}) {
      if (!connected) throw new Error('service transport is disconnected');
      if (bearerToken !== options.bearerToken) throw new Error('service bearer token rejected');
      if (!validateRealmBootstrapPayload(request).ok)
        throw new Error('service request is not structured-clone safe');
      const response = await postJson(
        options.endpoint,
        bearerToken,
        request,
        requestOptions.signal,
      );
      const payload: unknown = await response.json();
      if (!response.ok) {
        const detail =
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String(payload.error)
            : `HTTP ${response.status}`;
        throw new Error(`service request failed: ${detail}`);
      }
      return payload as ToolTerminal<unknown>;
    },
    close() {
      connected = false;
    },
  };
}
