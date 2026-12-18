import { definePack } from '@forgeax/engine-pack/source';
import { ok } from '@forgeax/engine-types';
import {
  CONTENT_PACKAGE_IDS,
  CONTENT_SOUND_NAMES,
  CONTENT_SOURCE_KEYS,
  type ContentSoundName,
} from '../../src/content/ids.ts';

/** Mono 16-bit PCM; enough for short interface and movement sounds. */
export const SOUND_SAMPLE_RATE = 22050;

/** Amplitude in [-1, 1] at `time` seconds; `noise()` is a seeded white-noise sample. */
type Voice = (time: number, noise: () => number) => number;

interface Recipe {
  readonly seconds: number;
  /** Seconds to fade out at the end; the fade-in is fixed and short. */
  readonly release: number;
  readonly voice: Voice;
}

const TAU = Math.PI * 2;
/** Sine whose frequency glides from `from` to `to` Hz over `seconds`; phase is integrated. */
const glide = (from: number, to: number, seconds: number) => (time: number) =>
  Math.sin(TAU * (from * time + ((to - from) * time * time) / (2 * seconds)));
/** Notes of equal length played one after another. */
const notes =
  (frequencies: readonly number[], noteSeconds: number): Voice =>
  (time) => {
    const index = Math.min(frequencies.length - 1, Math.floor(time / noteSeconds));
    const local = time - index * noteSeconds;
    const edge = Math.min(1, local / 0.008, (noteSeconds - local) / 0.03);
    return Math.sin(TAU * (frequencies[index] ?? 0) * local) * Math.max(0, edge);
  };
/** A soft tap: decaying noise over a short low tone. */
const tap =
  (hz: number, decay: number): Voice =>
  (time, noise) =>
    (noise() * 0.6 + Math.sin(TAU * hz * time) * 0.5) * Math.exp(-time * decay);

/** The starter set. Every sound starts and ends at zero, so cues can overlap without clicks. */
const RECIPES: Readonly<Record<ContentSoundName, Recipe>> = {
  jump: { seconds: 0.16, release: 0.06, voice: glide(300, 640, 0.16) },
  land: {
    seconds: 0.14,
    release: 0.08,
    voice: (time, noise) =>
      (glide(150, 55, 0.14)(time) * 0.8 + noise() * 0.35) * Math.exp(-time * 22),
  },
  'step-1': { seconds: 0.07, release: 0.03, voice: tap(170, 55) },
  'step-2': { seconds: 0.07, release: 0.03, voice: tap(200, 60) },
  'step-3': { seconds: 0.07, release: 0.03, voice: tap(150, 50) },
  pickup: { seconds: 0.16, release: 0.05, voice: notes([880, 1318.5], 0.08) },
  confirm: { seconds: 0.42, release: 0.08, voice: notes([392, 523.25, 659.25], 0.14) },
  cancel: { seconds: 0.24, release: 0.06, voice: notes([440, 329.63], 0.12) },
  hit: {
    seconds: 0.12,
    release: 0.05,
    voice: (time, noise) =>
      (noise() * 0.7 + Math.sin(TAU * 180 * time) * 0.6) * Math.exp(-time * 30),
  },
  error: {
    seconds: 0.2,
    release: 0.05,
    voice: (time) => Math.sign(Math.sin(TAU * 110 * time)) * 0.45 + Math.sin(TAU * 116 * time) * 0.3,
  },
};

/** Render one starter sound to a WAV file. Deterministic: the same name gives the same bytes. */
export function soundWav(name: ContentSoundName): Uint8Array {
  const { seconds, release, voice } = RECIPES[name];
  const frames = Math.round(SOUND_SAMPLE_RATE * seconds);
  const wav = new Uint8Array(44 + frames * 2);
  const view = new DataView(wav.buffer);
  const tag = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) wav[offset + index] = text.charCodeAt(index);
  };
  tag(0, 'RIFF');
  view.setUint32(4, wav.length - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SOUND_SAMPLE_RATE, true);
  view.setUint32(28, SOUND_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, frames * 2, true);
  let seed = 0x9e3779b9 ^ (CONTENT_SOUND_NAMES.indexOf(name) + 1);
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x8000_0000 - 1;
  };
  for (let frame = 0; frame < frames; frame++) {
    const time = frame / SOUND_SAMPLE_RATE;
    const envelope = Math.max(0, Math.min(1, time / 0.004, (seconds - time) / release));
    const sample = Math.max(-1, Math.min(1, voice(time, noise))) * envelope;
    view.setInt16(44 + frame * 2, Math.round(sample * 0.5 * 32767), true);
  }
  return wav;
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: CONTENT_PACKAGE_IDS.sounds,
  name: 'Engine Content / Sounds',
  build: () =>
    ok(
      Object.fromEntries(
        CONTENT_SOUND_NAMES.map((name) => [
          CONTENT_SOURCE_KEYS.sound(name),
          {
            kind: 'audio',
            sourceKey: `engine-content/${name}`,
            mediaType: 'audio/wav',
            bytes: soundWav(name),
          },
        ]),
      ),
    ),
});
