/** Heavy per-tick fields kept in the receiver's per-sequence intent cache. */
const PAYLOAD_KEYS = [
  'parameterBlock',
  'canonicalPayload',
  'replayInput',
  'channelInputs',
  'recoveryContext',
] as const;
type PayloadKey = (typeof PAYLOAD_KEYS)[number];

export type VfxIntentReference<T> = Omit<T, PayloadKey> & { readonly payload: 'cached' };

export function isVfxIntentReference<T extends object>(
  intent: T | VfxIntentReference<T>,
): intent is VfxIntentReference<T> {
  return (intent as { readonly payload?: unknown }).payload === 'cached';
}

function referenceOf<T extends { readonly sequence: number }>(intent: T): VfxIntentReference<T> {
  const reference: Record<string, unknown> = { ...intent, payload: 'cached' };
  for (const key of PAYLOAD_KEYS) delete reference[key];
  return reference as VfxIntentReference<T>;
}

interface PublishableIntent {
  readonly sequence: number;
  readonly recoveryContext?: unknown;
  readonly player: number;
  readonly emitter: { readonly id: string };
}

const tickKey = (intent: PublishableIntent): string =>
  `${Number(intent.player)}:${intent.emitter.id}:${intent.sequence}`;

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function createVfxIntentPublication() {
  const sent = new Map<
    string,
    Map<
      string,
      { readonly sequence: number; readonly frame: number; readonly payloadVersion: number }
    >
  >();
  return {
    publish<T extends PublishableIntent>(
      session: string,
      intent: T,
      cacheable: boolean,
      frame: number,
    ): T | VfxIntentReference<T> {
      if (!cacheable) return intent;
      const ticks = getOrCreate(sent, session, () => new Map());
      const key = tickKey(intent);
      const version = intent.recoveryContext === undefined ? 0 : 1;
      if ((ticks.get(key)?.payloadVersion ?? -1) >= version) return referenceOf(intent);
      ticks.set(key, { sequence: intent.sequence, frame, payloadVersion: version });
      return intent;
    },
    forget(session: string, sequences: readonly number[]): void {
      const ticks = sent.get(session);
      if (ticks === undefined || sequences.length === 0) return;
      const missing = new Set(sequences);
      for (const [key, tick] of ticks) if (missing.has(tick.sequence)) ticks.delete(key);
    },
    reset(): void {
      sent.clear();
    },
    discard(frame: number): void {
      for (const ticks of sent.values())
        for (const [key, tick] of ticks) if (tick.frame === frame) ticks.delete(key);
    },
    retain(live: ReadonlyMap<string, ReadonlySet<string>>): void {
      for (const [session, ticks] of sent) {
        const queued = live.get(session);
        if (queued === undefined) sent.delete(session);
        else for (const key of ticks.keys()) if (!queued.has(key)) ticks.delete(key);
      }
    },
  };
}

export const retainedStreamKey = (
  runtime: number,
  generation: number,
  player: number,
  emitter: string,
): string => `${runtime}:${generation}:${Number(player)}:${emitter}`;

export function recordVfxMiss<T>(ledger: Map<number, T[]>, runtime: number, value: T): void {
  getOrCreate(ledger, runtime, () => []).push(value);
}

export function resolveRetainedIntent<I extends { readonly sequence: number }>(
  received: Map<string, { readonly sequence: number; readonly intent: I }>,
  resolution: {
    readonly liveRetained: Set<string>;
    readonly missingRetained: Map<number, string[]>;
  },
  entry: { readonly runtimeId: number; readonly renderGeneration: number },
  row: {
    readonly player: number;
    readonly emitter: { readonly id: string };
    readonly intentSequence: number;
    readonly intent?: I;
  },
  recent?: { find(key: string, sequence: number): I | undefined },
): I | undefined {
  const key = retainedStreamKey(
    entry.runtimeId,
    entry.renderGeneration,
    row.player,
    row.emitter.id,
  );
  resolution.liveRetained.add(key);
  if (row.intent !== undefined) {
    received.set(key, { sequence: row.intentSequence ?? row.intent.sequence, intent: row.intent });
    return row.intent;
  }
  const cached = received.get(key);
  if (cached !== undefined && cached.sequence === row.intentSequence) return cached.intent;
  const queued = recent?.find(key, row.intentSequence);
  if (queued !== undefined) return queued;
  recordVfxMiss(resolution.missingRetained, entry.runtimeId, key);
  return undefined;
}

export function publishQueuedIntents<S extends PublishableIntent, P extends PublishableIntent>(
  ledger: ReturnType<typeof createVfxIntentPublication>,
  sessions: Map<string, Set<string>>,
  session: string,
  intents: readonly S[],
  publish: (intent: S) => P,
  cacheable: (intent: S) => boolean,
  frame: number,
): (P | VfxIntentReference<P>)[] {
  const queued = getOrCreate(sessions, session, () => new Set());
  const published: (P | VfxIntentReference<P>)[] = [];
  for (const intent of intents) {
    const next = publish(intent);
    queued.add(tickKey(next));
    published.push(ledger.publish(session, next, cacheable(intent), frame));
  }
  return published;
}

export function createVfxIntentPayloads() {
  const sessions = new Map<number, { generation: number; ticks: Map<string, object> }>();
  return {
    begin(runtime: number, generation: number, published: readonly PublishableIntent[]): void {
      let session = sessions.get(runtime);
      if (session?.generation !== generation) {
        session = { generation, ticks: new Map() };
        sessions.set(runtime, session);
      }
      const live = new Set(published.map(tickKey));
      for (const key of session.ticks.keys()) if (!live.has(key)) session.ticks.delete(key);
    },
    resolve<T extends PublishableIntent>(
      runtime: number,
      intent: T | VfxIntentReference<T>,
    ): T | undefined {
      const ticks = sessions.get(runtime)?.ticks;
      const key = tickKey(intent);
      if (!isVfxIntentReference(intent)) {
        const payload: Record<string, unknown> = {};
        for (const field of PAYLOAD_KEYS)
          payload[field] = (intent as Record<string, unknown>)[field];
        const prior = ticks?.get(key) as Record<string, unknown> | undefined;
        if (payload.recoveryContext === undefined && prior?.recoveryContext !== undefined)
          payload.recoveryContext = prior.recoveryContext;
        ticks?.set(key, payload);
        return intent;
      }
      const payload = ticks?.get(key);
      if (payload === undefined) return undefined;
      const { payload: _cached, ...fields } = intent;
      return { ...fields, ...payload } as unknown as T;
    },
    retire(live: ReadonlySet<number>): void {
      for (const runtime of sessions.keys()) if (!live.has(runtime)) sessions.delete(runtime);
    },
  };
}

export function createQueuedIntentResolution<I>(
  missing: Map<number, number[]>,
  runtime: number,
  resolve: (published: PublishableIntent) => I | undefined,
) {
  const blocked = new Map<number, Set<string>>();
  return (published: PublishableIntent): I | undefined => {
    const player = Number(published.player);
    const streams = blocked.get(player);
    const intent = streams?.has(published.emitter.id) ? undefined : resolve(published);
    if (intent !== undefined) return intent;
    getOrCreate(blocked, player, () => new Set()).add(published.emitter.id);
    recordVfxMiss(missing, runtime, published.sequence);
    return undefined;
  };
}

export function createRecentQueuedIntents<I extends PublishableIntent>(depth = 8) {
  const streams = new Map<string, Map<number, I>>();
  const touched = new Set<string>();
  return {
    remember(
      entry: { readonly runtimeId: number; readonly renderGeneration: number },
      intent: I,
    ): void {
      const key = retainedStreamKey(
        entry.runtimeId,
        entry.renderGeneration,
        intent.player,
        intent.emitter.id,
      );
      touched.add(key);
      const recent = getOrCreate(streams, key, () => new Map());
      recent.set(intent.sequence, intent);
      if (recent.size > depth) recent.delete(recent.keys().next().value as number);
    },
    find(key: string, sequence: number): I | undefined {
      touched.add(key);
      return streams.get(key)?.get(sequence);
    },
    endFrame(): void {
      for (const key of streams.keys()) if (!touched.has(key)) streams.delete(key);
      touched.clear();
    },
  };
}

export function adoptSubmittedRetained(
  adopted: Map<string, number>,
  source: {
    readonly runtimeId: number;
    readonly renderGeneration: number;
    readonly retained: readonly {
      readonly player: number;
      readonly emitter: { readonly id: string };
      readonly intentSequence: number;
      readonly intent?: unknown;
    }[];
    readonly intents: readonly PublishableIntent[];
  },
  dispatched: readonly number[],
  missing: readonly string[],
): void {
  const key = (player: number, emitter: string) =>
    retainedStreamKey(source.runtimeId, source.renderGeneration, player, emitter);
  const live = new Set<string>();
  for (const row of source.retained) {
    const stream = key(row.player, row.emitter.id);
    live.add(stream);
    if (row.intent !== undefined) adopted.set(stream, row.intentSequence);
  }
  const published = new Set(dispatched);
  for (const intent of source.intents)
    if (published.has(intent.sequence)) {
      const stream = key(intent.player, intent.emitter.id);
      live.add(stream);
      if ((adopted.get(stream) ?? -1) < intent.sequence) adopted.set(stream, intent.sequence);
    }
  for (const stream of missing) adopted.delete(stream);
  const prefix = `${source.runtimeId}:`;
  for (const stream of adopted.keys())
    if (stream.startsWith(prefix) && !live.has(stream)) adopted.delete(stream);
}
