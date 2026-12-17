import { createHash } from 'node:crypto';
import type {
  ArtifactDescriptor,
  AssetCodec,
  ByteCache,
  CookProduct,
  Result,
} from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { canonicalJsonValueBase64 } from './internal-json.js';

export interface NativeCookFailure {
  readonly stage: 'native-cook';
  readonly code: 'native-cook-failed';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly guid: string; readonly producer: string };
  readonly recovery: {
    readonly action: string;
    readonly command?: string;
    readonly retryable: boolean;
  };
}

export interface NativeCookArtifact {
  readonly mediaType: string;
  readonly assetCodec?: AssetCodec;
  readonly bytes: Uint8Array;
}

export interface NativeCookDraft<P = unknown> {
  readonly guid: string;
  readonly payload: P;
  readonly refs: readonly string[];
  readonly artifacts: Readonly<Record<string, NativeCookArtifact>>;
  readonly inputFingerprint: string;
  readonly sourceDependencies?: readonly string[];
}

export interface NativeCookContext {
  /** Host store of this cooker kind, forwarded to producer caches that own their keys. */
  readonly cache?: ByteCache;
}

export interface NativeCookerRegistryOptions {
  /** Host DDC store per cooker key; absence (or undefined) cooks without a store. */
  readonly cache?: (cookerKey: string) => ByteCache | undefined;
}

export interface NativeCooker<P = unknown, I = unknown> {
  readonly key: string;
  /** Opt in only for reentrant, input-isolated cooking; absence keeps host admission serial. */
  readonly concurrency?: 'parallel';
  /** Material publication generation changes only validated record metadata. */
  readonly publicationGeneration?: 'metadata-only';
  /**
   * Upper bound (ms) of one cook. A host that runs cookers out of process uses it as the
   * cook's deadline instead of its default; absence keeps the host default.
   */
  readonly timeoutMs?: number;
  /** Stable pre-cook dependency identity required for Pack-level DDC reuse. */
  readonly cacheIdentity?: () => string | Promise<string>;
  /**
   * Narrows `cacheIdentity` to the sources one Pack product used. `of` reads that scope
   * from the product's outputs of this cooker's kind and returns `undefined` when an output
   * does not name its sources; `identity` is the cache identity for exactly one scope. A
   * product without a scope keeps the complete `cacheIdentity`.
   */
  readonly cacheScope?: {
    readonly of: (
      outputs: readonly Pick<NativeCookDraft, 'payload' | 'artifacts'>[],
    ) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
    readonly identity: (scope: readonly string[]) => string | Promise<string>;
  };
  readonly discover?: (input: unknown) => I | Promise<I>;
  cook(input: I, context?: NativeCookContext): NativeCookDraft<P> | Promise<NativeCookDraft<P>>;
}

export interface NativeCookTransactionSnapshot<P = unknown> {
  readonly draft: NativeCookDraft<P>;
  readonly generation: number;
}

export interface NativeCookTransactionOptions<P = unknown, I = unknown> {
  readonly key: string;
  readonly input: I;
  readonly previous?: NativeCookTransactionSnapshot<P>;
  readonly validate?: (draft: NativeCookDraft<P>) => string | undefined;
  readonly publish?: (draft: NativeCookDraft<P>, generation: number) => void | Promise<void>;
}

/** The accepted draft and generation are the sole snapshot, including after recovery. */
export type NativeCookTransactionResult<P = unknown> = NativeCookTransactionSnapshot<P> &
  (
    | { readonly status: 'committed' }
    | { readonly status: 'recovered'; readonly recoveryHint: string }
  );

function digestDraft<P>(draft: NativeCookDraft<P>): string {
  const bytes = JSON.stringify(
    canonicalJsonValueBase64({
      guid: draft.guid,
      payload: draft.payload,
      refs: draft.refs,
      artifacts: draft.artifacts,
    }),
  );
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function failure(
  key: string,
  detail: NativeCookFailure['detail'],
): Result<never, NativeCookFailure> {
  return err({
    stage: 'native-cook',
    code: 'native-cook-failed',
    expected: 'a registered native cooker to produce a complete draft',
    hint: 'register the cooker or repair its draft, then rerun recovery',
    detail,
    recovery: { action: `rerun native cooker ${key}`, retryable: true },
  });
}

function transactionFailure(key: string, reason: string): Result<never, NativeCookFailure> {
  return failure(key, { guid: 'unknown', producer: reason });
}

function thrownProducer(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error !== null && typeof error === 'object') {
    try {
      return JSON.stringify(error);
    } catch {
      return Object.prototype.toString.call(error);
    }
  }
  return String(error);
}

function recovered<P>(
  key: string,
  previous: NativeCookTransactionSnapshot<P>,
): NativeCookTransactionResult<P> {
  return {
    ...previous,
    status: 'recovered',
    recoveryHint: `repair ${key} and submit a new candidate generation`,
  };
}

/**
 * Completion tail of the last admitted cook per serial cooker key. The key is the
 * cooker identity the registry and its cache namespace use, so separately constructed
 * instances of one cooker, in any registry of the process, share one admission order.
 */
const exclusive = new Map<string, Promise<void>>();

/** Injectable build-time table for native authored Pack producers. */
export class NativeCookerRegistry {
  private readonly cookers = new Map<string, NativeCooker>();

  constructor(private readonly options: NativeCookerRegistryOptions = {}) {}

  register(cooker: NativeCooker): () => void {
    if (typeof cooker.key !== 'string' || cooker.key.length === 0)
      throw new TypeError('NativeCookerRegistry.register: key must be a non-empty string');
    if (typeof cooker.cook !== 'function')
      throw new TypeError(`NativeCookerRegistry.register: cooker ${cooker.key} must expose cook`);
    if (
      cooker.timeoutMs !== undefined &&
      (!Number.isFinite(cooker.timeoutMs) || cooker.timeoutMs <= 0)
    )
      throw new RangeError(
        `NativeCookerRegistry.register: cooker ${cooker.key} timeoutMs must be positive finite milliseconds`,
      );
    if (this.cookers.has(cooker.key)) throw new TypeError(`duplicate native cooker ${cooker.key}`);
    this.cookers.set(cooker.key, cooker);
    return () => {
      if (this.cookers.get(cooker.key) === cooker) this.cookers.delete(cooker.key);
    };
  }

  get(key: string): NativeCooker | undefined {
    return this.cookers.get(key);
  }

  registeredCookers(): readonly string[] {
    return [...this.cookers.keys()];
  }

  /**
   * Concurrent callers share one admission rule: a cooker without
   * `concurrency: 'parallel'` runs one cook at a time, in call order.
   */
  async runDraft<P = unknown, I = unknown>(
    key: string,
    input: I,
  ): Promise<Result<NativeCookDraft<P>, NativeCookFailure>> {
    const cooker = this.cookers.get(key) as NativeCooker<P, I> | undefined;
    if (cooker === undefined) return failure(key, { guid: 'unknown', producer: key });
    if (cooker.concurrency === 'parallel') return this.draft(key, cooker, input);
    const run = (exclusive.get(key) ?? Promise.resolve()).then(() =>
      this.draft(key, cooker, input),
    );
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    exclusive.set(key, tail);
    try {
      return await run;
    } finally {
      if (exclusive.get(key) === tail) exclusive.delete(key);
    }
  }

  private async draft<P, I>(
    key: string,
    cooker: NativeCooker<P, I>,
    input: I,
  ): Promise<Result<NativeCookDraft<P>, NativeCookFailure>> {
    let draft: NativeCookDraft<P>;
    try {
      const typedInput = cooker.discover === undefined ? input : await cooker.discover(input);
      const cache = this.options.cache?.(key);
      draft = await cooker.cook(typedInput, cache === undefined ? {} : { cache });
    } catch (error) {
      return failure(key, { guid: 'unknown', producer: thrownProducer(error) });
    }
    if (
      draft === null ||
      typeof draft !== 'object' ||
      typeof draft.guid !== 'string' ||
      draft.guid.length === 0 ||
      typeof draft.inputFingerprint !== 'string' ||
      draft.inputFingerprint.length === 0 ||
      !Array.isArray(draft.refs) ||
      draft.refs.some((ref) => typeof ref !== 'string') ||
      typeof draft.payload !== 'object' ||
      draft.payload === null ||
      typeof draft.artifacts !== 'object' ||
      draft.artifacts === null ||
      Object.entries(draft.artifacts).some(
        ([, artifact]) =>
          artifact === null ||
          typeof artifact !== 'object' ||
          typeof artifact.mediaType !== 'string' ||
          artifact.mediaType.length === 0 ||
          !(artifact.bytes instanceof Uint8Array),
      )
    )
      return failure(key, {
        guid: typeof draft?.guid === 'string' && draft.guid.length > 0 ? draft.guid : 'unknown',
        producer: key,
      });
    return ok(draft);
  }

  async run<P = unknown, I = unknown>(
    key: string,
    input: I,
  ): Promise<Result<CookProduct<P>, NativeCookFailure>> {
    const draftResult = await this.runDraft<P, I>(key, input);
    if (!draftResult.ok) return draftResult;
    const draft = draftResult.value;
    const digest = digestDraft(draft);
    const artifacts: Record<string, ArtifactDescriptor> = {};
    for (const [path, artifact] of Object.entries(draft.artifacts))
      artifacts[path] = {
        path,
        mediaType: artifact.mediaType,
        ...(artifact.assetCodec === undefined ? {} : { assetCodec: artifact.assetCodec }),
        byteLength: artifact.bytes.byteLength,
      };
    const receipt = {
      guid: draft.guid,
      origin: 'authoredPack' as const,
      status: 'succeeded' as const,
      inputFingerprint: draft.inputFingerprint,
      outputDigest: digest,
    };
    const product: CookProduct<P> = {
      guid: draft.guid,
      payload: draft.payload,
      refs: draft.refs,
      artifacts,
      digest,
      receipt,
    };
    return ok(product);
  }

  async runTransaction<P = unknown, I = unknown>(
    options: NativeCookTransactionOptions<P, I>,
  ): Promise<Result<NativeCookTransactionResult<P>, NativeCookFailure>> {
    const candidate = await this.runDraft<P, I>(options.key, options.input);
    if (!candidate.ok)
      return options.previous === undefined
        ? candidate
        : ok(recovered(options.key, options.previous));
    const generation = (options.previous?.generation ?? 0) + 1;
    try {
      const invalidReason = options.validate?.(candidate.value);
      if (invalidReason !== undefined)
        return options.previous === undefined
          ? transactionFailure(options.key, invalidReason)
          : ok(recovered(options.key, options.previous));
      await options.publish?.(candidate.value, generation);
    } catch (error) {
      return options.previous === undefined
        ? transactionFailure(options.key, thrownProducer(error))
        : ok(recovered(options.key, options.previous));
    }
    return ok({
      draft: candidate.value,
      generation,
      status: 'committed',
    });
  }
}
