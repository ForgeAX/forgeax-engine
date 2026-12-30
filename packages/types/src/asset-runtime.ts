import type { AssetEnvelopeV2 } from './asset.js';
import type { AssetError } from './asset-error-contracts.js';
import type { AssetLoadError } from './asset-errors.js';
import type { AssetHandle } from './asset-handle.js';
import type { ArtifactDescriptor, Asset, SampledTextureAsset } from './index.js';
import type { Result } from './result.js';

/** The built-in kind vocabulary is derived from the authoritative Asset union. */
export type BuiltinAssetKind = Asset['kind'];

/** The ordered built-in vocabulary. A caller owns its list, including the public Pack manifest. */
export function builtinAssetKinds() {
  const kinds = [
    'plugin',
    'mesh',
    'material',
    'scene',
    'texture',
    'texture-generator',
    'gpu-texture',
    'equirect',
    'sampler',
    'font',
    'render-pipeline',
    'video',
    'skeleton',
    'cloth',
    'flesh',
    'skin',
    'animation-clip',
    'animation-graph',
    'audio',
    'particle-effect',
    'subsurface-profile',
    'ies-profile',
    'terrain',
    'navigation-mesh',
    'world',
    'water-body',
    'water-zone',
    'water-wave-set',
    'water-simulation-recipe',
  ] as const satisfies readonly BuiltinAssetKind[];
  return kinds satisfies Exclude<BuiltinAssetKind, (typeof kinds)[number]> extends never
    ? typeof kinds
    : never;
}

let admittedKinds: ReadonlySet<string> | undefined;

/** Custom decoder payloads never select built-in admission by their optional kind field. */
export function isBuiltinAssetKind(kind: string): kind is BuiltinAssetKind {
  admittedKinds ??= new Set(builtinAssetKinds());
  return admittedKinds.has(kind);
}

export type BuiltinAssetPayload<K extends BuiltinAssetKind> = Extract<Asset, { kind: K }>;

declare const assetKindPayload: unique symbol;

/** A host kind token binds its payload type to both decoder installation and load. */
export interface AssetKind<P, K extends string = string> {
  readonly kind: K;
  readonly [assetKindPayload]: (value: P) => P;
}

export type AssetKindPayload<K> = K extends AssetKind<infer P, string> ? P : never;
export type BuiltinAssetKindToken<K extends BuiltinAssetKind> = AssetKind<
  BuiltinAssetPayload<K>,
  K
>;

/** Only verified, device-neutral input is visible to a decoder. */
export interface AssetArtifactReader {
  /** Admit a validated descriptor without reading its streaming body. */
  locate?(descriptor: ArtifactDescriptor): string | undefined;
  /**
   * The session's resident bytes for a program module, filled once per digest.
   * Readers that must observe their storage, such as admission, leave it out.
   */
  program?(descriptor: ArtifactDescriptor): Promise<Result<Uint8Array, AssetLoadError>>;
  read(descriptor: ArtifactDescriptor): Promise<Result<Uint8Array, AssetLoadError>>;
}

export interface AssetDecoderInput<P> {
  readonly envelope: AssetEnvelopeV2<P>;
  readonly artifacts: AssetArtifactReader;
  readonly signal: AbortSignal;
}

export interface AssetDecoder<P> {
  readonly references?: 'eager' | 'deferred';
  /**
   * Optional idempotent realm-local hook installer executed whenever this decoder
   * is registered on an AssetRegistry (for example, domain asset validation or
   * payload preparers needed when runtime/published assets arrive without `decode`).
   */
  onInstall?(): void;
  decode(input: AssetDecoderInput<P>): Promise<AssetDecoderResult<P>>;
  /** Synchronous runtime admission. The returned value is captured before commit. */
  prepare?(value: P, context: AssetPreparationContext): Result<P, AssetError>;
  /**
   * The payload checks of `decode` for content that arrives without a Pack envelope,
   * returning the normalized value. It reads no other asset. A Registry requires it for a
   * built-in kind whose validator belongs to the decoder's package.
   */
  validate?(value: P): Result<P, AssetError>;
}

/** References visited by preparation become the accepted content's owned dependencies. */
export interface AssetPreparationContext {
  reference<K extends string>(
    value: string | AssetHandle<K>,
    kind: K,
  ): Result<AssetHandle<K>, AssetError>;
  /** Validate sampler contracts without copying pixel bytes or generator programs. */
  textureDescriptor(
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): Result<Pick<SampledTextureAsset, 'shape' | 'format' | 'colorSpace' | 'mips'>, AssetError>;
  /** An explicit detached read; it cannot mutate the candidate dependency. */
  read<K extends string, P>(handle: AssetHandle<K, P>): Result<P, AssetError>;
}

/** Owner contribution installed into one host decoder map. */
export interface AssetDecoderContribution<P, K extends string = string> {
  readonly kind: AssetKind<P, K>;
  readonly decoder: AssetDecoder<P>;
  readonly consumer: string;
}

/**
 * Erased view used when one realm stores contributions for heterogeneous kinds.
 * The owner-facing contribution remains fully typed; only the assembly list
 * forgets its payload while the registry dispatches by the closed kind string.
 */
export interface AssetDecoderContributionRef {
  readonly kind: { readonly kind: string };
  readonly decoder: AssetDecoder<unknown>;
  readonly consumer: string;
}

export type AssetDecoderResult<P> = Result<P, AssetLoadError>;

/** Releasing a lease is intentionally idempotent and has one public action. */
export interface AssetDecoderLease {
  readonly kind: string;
  dispose(): void;
}

export type AssetRegistryAction = 'load' | 'snapshot' | 'subscribe' | 'installDecoder' | 'dispose';

/** Machine-readable grouping used by the root API manifest and static gates. */
export interface AssetRuntimeApiGroups {
  readonly registry: 'AssetRegistry';
  readonly catalog: 'CatalogSource';
  readonly decoder: 'AssetDecoder';
  readonly failure: 'AssetLoadError';
  readonly observation: 'AssetSnapshot';
}
