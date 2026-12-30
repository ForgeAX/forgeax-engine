import type {
  AssetDecoder,
  AssetDecoderInput,
  AssetDecoderLease,
  AssetKind,
  AssetLoadError,
  AssetPreparationContext,
  Result,
} from '@forgeax/engine-types';
import { AssetError, beginLoadTimeline, err, ok } from '@forgeax/engine-types';
import { adoptAssetData, copyAssetData } from './asset-data';
import { assetLoadCancelled } from './wait-for-asset.js';

interface DecoderEntry {
  readonly identity: symbol;
  readonly decoder: AssetDecoder<unknown>;
  readonly decode: (input: AssetDecoderInput<unknown>) => Promise<Result<unknown, AssetLoadError>>;
  references: number;
}

interface DecoderRegistryOptions {
  readonly scopeId?: string;
}

export class DecoderRegistry {
  /** Exact lease identity, including retirement followed by reinstalling the same decoder object. */
  identity(kind: string): symbol | undefined {
    return this.dispatch.get(kind)?.identity;
  }
  referencePolicy(kind: string): 'eager' | 'deferred' {
    return this.dispatch.get(kind)?.decoder.references ?? 'eager';
  }
  private readonly dispatch = new Map<string, DecoderEntry>();
  private readonly scopeId: string;
  private disposed = false;

  constructor(options: DecoderRegistryOptions = {}) {
    this.scopeId = options.scopeId ?? 'asset-runtime';
  }

  install<P, K extends string>(kind: AssetKind<P, K>, decoder: AssetDecoder<P>): AssetDecoderLease {
    if (this.disposed) throw new TypeError('asset runtime decoder registry is disposed');
    if (typeof kind.kind !== 'string' || kind.kind.trim().length === 0)
      throw new TypeError('asset decoder kind must be a non-empty string');
    if (typeof decoder.decode !== 'function')
      throw new TypeError(`asset decoder for "${kind.kind}" must provide decode(input)`);
    if (decoder.prepare !== undefined && typeof decoder.prepare !== 'function')
      throw new TypeError(
        `asset decoder for "${kind.kind}" must provide synchronous prepare(value, context)`,
      );
    if (decoder.validate !== undefined && typeof decoder.validate !== 'function')
      throw new TypeError(
        `asset decoder for "${kind.kind}" must provide synchronous validate(value)`,
      );
    if (decoder.onInstall !== undefined && typeof decoder.onInstall !== 'function')
      throw new TypeError(`asset decoder for "${kind.kind}" must provide synchronous onInstall()`);
    const normalizedDecoder = decoder as AssetDecoder<unknown>;
    const existing = this.dispatch.get(kind.kind);
    if (existing !== undefined) {
      if (existing.decoder !== normalizedDecoder)
        throw new TypeError(`duplicate decoder kind "${kind.kind}"`);
      decoder.onInstall?.();
      existing.references += 1;
      return this.createLease(kind.kind, existing);
    }
    decoder.onInstall?.();
    const identity = Symbol(kind.kind);
    const entry: DecoderEntry = {
      identity,
      decoder: normalizedDecoder,
      decode: (input) =>
        decoder.decode(input as AssetDecoderInput<P>) as Promise<Result<unknown, AssetLoadError>>,
      references: 1,
    };
    this.dispatch.set(kind.kind, entry);
    return this.createLease(kind.kind, entry);
  }

  private createLease(kind: string, entry: DecoderEntry): AssetDecoderLease {
    let released = false;
    return {
      kind,
      dispose: () => {
        if (released) return;
        released = true;
        entry.references -= 1;
        if (entry.references === 0 && this.dispatch.get(kind)?.identity === entry.identity)
          this.dispatch.delete(kind);
      },
    };
  }

  has<P, K extends string>(kind: AssetKind<P, K>): boolean {
    return this.dispatch.has(kind.kind);
  }

  decoder(kind: string): AssetDecoder<unknown> | undefined {
    return this.dispatch.get(kind)?.decoder;
  }

  uses<P>(kind: string, decoder: AssetDecoder<P>): boolean {
    return this.dispatch.get(kind)?.decoder === decoder;
  }

  canPrepare(kind: string): boolean {
    return this.dispatch.get(kind)?.decoder.prepare !== undefined;
  }

  /** The owner decoder's payload validation. A kind without one is refused, never admitted unchecked. */
  validate(kind: string, value: unknown): Result<unknown, AssetError> {
    const validate = this.disposed ? undefined : this.dispatch.get(kind)?.decoder.validate;
    if (validate === undefined)
      return err(
        new AssetError({
          code: 'asset-invalid-value',
          expected: `an installed decoder that validates kind "${kind}"`,
          hint: `install the owner decoder of kind "${kind}" before admitting its content`,
        }),
      );
    return validate(value);
  }

  prepare(
    kind: string,
    value: unknown,
    context: AssetPreparationContext,
  ): Result<unknown, AssetError> {
    const entry = this.dispatch.get(kind);
    const prepare = entry?.decoder.prepare;
    const invalid = (expected: string) =>
      new AssetError({
        code: 'asset-invalid-value',
        expected,
        hint: 'install a live owner decoder with synchronous runtime preparation for this kind',
      });
    if (this.disposed || prepare === undefined)
      return err(invalid(`active runtime preparation for kind "${kind}"`));
    try {
      // Extension code may retain both its input and result. Neither can alias
      // accepted current content, including binary data unchanged by a patch.
      const result = prepare(copyAssetData(value), context);
      if (this.disposed || this.dispatch.get(kind) !== entry)
        return err(invalid(`the preparation lease for kind "${kind}" to remain active`));
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean')
        return err(invalid('synchronous preparation returning a Result'));
      return result.ok ? ok(copyAssetData(result.value)) : result;
    } catch (cause) {
      return err(
        cause instanceof AssetError ? cause : invalid('plain validated runtime asset data'),
      );
    }
  }

  load<P, K extends string>(
    kind: AssetKind<P, K>,
    input: AssetDecoderInput<P>,
  ): Promise<Result<P, AssetLoadError>> {
    return this.decode(kind, input);
  }

  loadByKind(
    kind: string,
    input: AssetDecoderInput<unknown>,
  ): Promise<Result<unknown, AssetLoadError>> {
    if (this.disposed) return Promise.resolve(err(disposedError(this.scopeId)));
    if (input.signal.aborted)
      return Promise.resolve(err(assetLoadCancelled(input.envelope.guid, 'decode')));
    const entry = this.dispatch.get(kind);
    return entry === undefined
      ? Promise.resolve(err(missingDecoderError(kind)))
      : this.decodeEntry(kind, entry, input);
  }

  async decode<P, K extends string>(
    kind: AssetKind<P, K>,
    input: AssetDecoderInput<P>,
  ): Promise<Result<P, AssetLoadError>> {
    return (await this.loadByKind(kind.kind, input)) as Result<P, AssetLoadError>;
  }

  private async decodeEntry(
    kind: string,
    entry: DecoderEntry,
    input: AssetDecoderInput<unknown>,
  ): Promise<Result<unknown, AssetLoadError>> {
    if (this.disposed) return err(disposedError(this.scopeId));
    if (input.signal.aborted) return err(assetLoadCancelled(input.envelope.guid, 'decode'));
    // The owner decoder span includes the artifact reads it awaits.
    const endDecode = beginLoadTimeline('decode', input.envelope.guid, { stage: 'asset', kind });
    try {
      const result = await entry.decode(input);
      endDecode(undefined, { ok: result.ok });
      if (this.disposed) return err(disposedError(this.scopeId));
      if (this.dispatch.get(kind)?.identity !== entry.identity)
        return err(supersededError(input.envelope.guid, kind));
      if (input.signal.aborted) return err(assetLoadCancelled(input.envelope.guid, 'decode'));
      // The decoder hands its output over; it becomes a frozen owner fact in place.
      return result.ok ? ok(adoptAssetData(result.value)) : result;
    } catch {
      endDecode(undefined, { ok: false });
      return err({
        code: 'asset-decode-failed',
        expected: `decoder for kind "${kind}" to return a Result`,
        hint: 'inspect the owner decoder and retry the current publication',
        detail: { guid: input.envelope.guid, kind },
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dispatch.clear();
  }
}

function missingDecoderError(kind: string): AssetLoadError {
  return {
    code: 'asset-decoder-missing',
    expected: `an active decoder for kind "${kind}"`,
    hint: 'install the owner decoder lease before loading this kind',
    detail: { kind },
  };
}

function disposedError(scopeId: string): AssetLoadError {
  return {
    code: 'asset-runtime-disposed',
    expected: 'an active asset runtime decoder scope',
    hint: 'obtain a new Registry from the current realm',
    detail: { scopeId },
  };
}

function supersededError(guid: string, kind: string): AssetLoadError {
  return {
    code: 'asset-superseded',
    expected: `the decoder lease for kind "${kind}" to remain current until decode completes`,
    hint: 'retry the current publication after reinstalling its owner decoder',
    detail: { guid, generation: 0 },
  };
}
