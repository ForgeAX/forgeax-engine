import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type {
  ArtifactDescriptor,
  AssetHandle,
  AssetReferenceOwner,
  AudioStreamManifest,
} from '@forgeax/engine-types';
import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  type AudioClipAsset,
  AudioError,
  err,
  ok,
  type Result,
} from '@forgeax/engine-types';

/** Wire identity comes only from the asset owner; sourceKey remains provenance. */
export interface AudioClipIdentity {
  readonly owner: string;
  readonly handle: number;
  readonly revision: number;
}

export const audioClipKey = (clip: AudioClipIdentity): string => `${clip.owner}:${clip.handle}`;

/** Synchronous borrow: consumers copy newly published bytes before returning. */
export function borrowAudioClip(
  assets: AssetReferenceOwner,
  handle: AssetHandle<'audio'>,
): { readonly identity: AudioClipIdentity; readonly clip: AudioClipAsset } {
  if (!assets.validate(handle, 'audio').ok)
    throw AudioError.fromDetail(
      'a live audio handle in the supplied asset owner',
      { code: 'invalid-clip-handle', clipHandleId: Number(handle) },
      'load or create an audio asset before playback',
    );
  const records = runtimeAssets(assets);
  return {
    identity: { owner: assets.identity, handle, revision: records.version(handle).unwrap() },
    clip: records.borrow<AudioClipAsset>(handle).unwrap(),
  };
}

const STREAM_KEYS = new Set([
  'format',
  'sampleRate',
  'channels',
  'frames',
  'dataOffset',
  'chunkFrames',
  'hashes',
  'url',
]);

const validHttpUrl = (url: unknown): boolean =>
  typeof url === 'string' && url.length <= 8192 && /^https?:\/\//.test(url);

const inIntRange = (v: unknown, min: number, max: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;

export function validAudioStream(value: unknown): value is AudioStreamManifest {
  if (!value || typeof value !== 'object') return false;
  const m = value as AudioStreamManifest;
  return (
    Object.keys(value).every((key) => STREAM_KEYS.has(key)) &&
    (!('url' in value) || validHttpUrl(value.url)) &&
    m.format === 'wav-pcm16/1' &&
    inIntRange(m.sampleRate, 8000, 96000) &&
    (m.channels === 1 || m.channels === 2) &&
    inIntRange(m.frames, 1, Number.MAX_SAFE_INTEGER) &&
    inIntRange(m.dataOffset, 44, 1048576) &&
    m.chunkFrames === m.sampleRate &&
    Array.isArray(m.hashes) &&
    m.hashes.length === Math.ceil(m.frames / m.chunkFrames) &&
    m.hashes.length <= 16384 &&
    m.hashes.every((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
  );
}

export function admitAudioStream(
  manifest: unknown,
  descriptor: ArtifactDescriptor,
  url: string,
): (AudioStreamManifest & { readonly url: string }) | undefined {
  if (
    !validAudioStream(manifest) ||
    descriptor.delivery !== 'stream' ||
    descriptor.mediaType !== 'audio/wav' ||
    descriptor.contentEncoding !== 'identity' ||
    descriptor.assetCodec?.name !== 'forgeax-pcm16-stream' ||
    descriptor.assetCodec.version !== '1' ||
    descriptor.byteLength === undefined ||
    !descriptor.integrity ||
    descriptor.byteLength < manifest.dataOffset + manifest.frames * manifest.channels * 2 ||
    !url ||
    !/^https?:\/\//.test(url)
  )
    return undefined;
  return { ...manifest, hashes: [...manifest.hashes], url };
}

/** Shared admission for loaded and code-created content; the host owns native decoding. */
function prepareRuntimeAudioClip(value: AudioClipAsset): Result<AudioClipAsset, AssetError> {
  const valid =
    value.kind === 'audio' &&
    typeof value.sourceKey === 'string' &&
    value.sourceKey.length > 0 &&
    typeof value.mediaType === 'string' &&
    /^audio\/[a-zA-Z0-9.+-]+$/.test(value.mediaType) &&
    (value.stream === undefined
      ? value.bytes instanceof Uint8Array && value.bytes.byteLength > 0
      : value.bytes === undefined &&
        value.mediaType === 'audio/wav' &&
        validAudioStream(value.stream) &&
        typeof value.stream.url === 'string');
  return valid
    ? ok(value)
    : err(
        new AssetError({
          code: 'asset-invalid-value',
          expected:
            'audio identity, media type and either non-empty bytes or a complete HTTP PCM stream',
          hint: 'supply complete audio content through its runtime owner',
        }),
      );
}

export const audioContribution: AssetDecoderContribution<AudioClipAsset, 'audio'> = {
  kind: { kind: 'audio' } as AssetKind<AudioClipAsset, 'audio'>,
  consumer: 'AudioBackend',
  decoder: {
    prepare: prepareRuntimeAudioClip,
    async decode({ envelope, artifacts }) {
      const invalid = () =>
        err({
          code: 'asset-package-invalid' as const,
          expected: 'complete audio source bytes or a verified PCM16 HTTP stream',
          hint: 'recook the audio source with its media type and delivery descriptor',
          detail: { guid: envelope.guid, reason: 'audio owner validation failed' },
        });
      const payload: unknown = envelope.payload;
      if (payload === null || typeof payload !== 'object') return invalid();
      const source = payload as Record<string, unknown>;
      if (source.kind !== 'audio' || typeof source.mediaType !== 'string') return invalid();
      const body = envelope.artifacts.body ?? envelope.artifacts.source;
      if (
        body !== undefined &&
        (!body.mediaType.startsWith('audio/') || source.mediaType !== body.mediaType)
      )
        return err({
          code: 'asset-decode-failed',
          expected: 'payload.mediaType matching the audio/* source artifact',
          hint: 'recook the audio source with its correct media type',
          detail: {
            guid: envelope.guid,
            kind: 'audio',
            cause: {
              code: 'asset-artifact-media-unsupported',
              expected: body.mediaType,
              hint: 'match payload.mediaType to the verified artifact media type',
              detail: {
                artifactKey: envelope.artifacts.body ? 'body' : 'source',
                observed: String(source.mediaType),
              },
            },
          },
        });
      const sourceKey =
        typeof source.sourceKey === 'string' && source.sourceKey.length > 0
          ? source.sourceKey
          : envelope.guid;
      let candidate: AudioClipAsset;
      if (body?.delivery === 'stream') {
        const stream = admitAudioStream(source.stream, body, artifacts.locate?.(body) ?? '');
        if (stream === undefined) return invalid();
        candidate = { kind: 'audio', sourceKey, mediaType: 'audio/wav', stream };
      } else {
        let bytes =
          source.bytes instanceof Uint8Array
            ? source.bytes
            : Array.isArray(source.bytes) &&
                source.bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
              ? Uint8Array.from(source.bytes as number[])
              : undefined;
        if (body !== undefined) {
          const read = await artifacts.read(body);
          if (!read.ok) return read;
          bytes = read.value;
        }
        if (bytes === undefined) return invalid();
        candidate = {
          kind: 'audio',
          sourceKey,
          mediaType: source.mediaType as `audio/${string}`,
          bytes,
        };
      }
      const prepared = prepareRuntimeAudioClip(candidate);
      return prepared.ok ? prepared : invalid();
    },
  },
};
