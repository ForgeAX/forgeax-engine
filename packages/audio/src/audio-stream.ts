import type { AudioStreamManifest } from '@forgeax/engine-types';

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
