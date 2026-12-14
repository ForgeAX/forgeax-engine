import type { PlayerAudioEvent, PlayerAudioEventKind } from '../contracts/combat-contract.ts';
import { mulberry32, type Vec3 } from '../contracts/package-guids.ts';

/** Default fixed capacity of `BoundedAudioEventQueue`. */
export const AUDIO_QUEUE_DEFAULT_CAPACITY = 64;

interface MutableAudioSlot {
  kind: PlayerAudioEventKind;
  readonly worldPos: [number, number, number];
  intensity: number;
  timeSec: number;
}

/**
 * Fixed-capacity zero-allocation FIFO queue for `PlayerAudioEvent`.
 *
 * Preallocates all slot records up front so combat simulation and frame loops
 * enqueue and drain audio events with zero per-frame heap allocations.
 */
export class BoundedAudioEventQueue {
  readonly capacity: number;
  private readonly slots: readonly MutableAudioSlot[];
  private head = 0;
  private count = 0;
  private dropped = 0;

  constructor(capacity = AUDIO_QUEUE_DEFAULT_CAPACITY) {
    this.capacity = Math.max(4, Math.min(512, Math.floor(capacity)));
    const arr: MutableAudioSlot[] = new Array(this.capacity);
    for (let i = 0; i < this.capacity; i += 1) {
      arr[i] = {
        kind: 'footstep_walk',
        worldPos: [0, 0, 0],
        intensity: 1,
        timeSec: 0,
      };
    }
    this.slots = arr;
  }

  /** Enqueues a `PlayerAudioEvent`. Returns `false` if full (oldest slot dropped). */
  enqueue(event: PlayerAudioEvent): boolean {
    return this.enqueueParts(
      event.kind,
      event.worldPos[0],
      event.worldPos[1],
      event.worldPos[2],
      event.intensity,
      event.timeSec,
    );
  }

  /** Allocation-free numeric overload for enqueueing an audio event. */
  enqueueParts(
    kind: PlayerAudioEventKind,
    x: number,
    y: number,
    z: number,
    intensity: number,
    timeSec: number,
  ): boolean {
    let overflowed = false;
    let writeIdx: number;
    if (this.count < this.capacity) {
      writeIdx = (this.head + this.count) % this.capacity;
      this.count += 1;
    } else {
      // Drop oldest entry to keep newest combat cues responsive.
      writeIdx = this.head;
      this.head = (this.head + 1) % this.capacity;
      this.dropped += 1;
      overflowed = true;
    }

    const slot = this.slots[writeIdx]!;
    slot.kind = kind;
    slot.worldPos[0] = Number.isFinite(x) ? x : 0;
    slot.worldPos[1] = Number.isFinite(y) ? y : 0;
    slot.worldPos[2] = Number.isFinite(z) ? z : 0;
    slot.intensity = Number.isFinite(intensity) ? Math.max(0, Math.min(2, intensity)) : 1;
    slot.timeSec = Number.isFinite(timeSec) ? timeSec : 0;
    return !overflowed;
  }

  /**
   * Drains all queued events in FIFO order into `consumer` with zero allocations.
   * Note: passed event references are owned by the ring buffer; copy if storing asynchronously.
   */
  drain(consumer: (event: PlayerAudioEvent) => void): number {
    const drained = this.count;
    for (let i = 0; i < drained; i += 1) {
      const idx = (this.head + i) % this.capacity;
      consumer(this.slots[idx]!);
    }
    this.head = 0;
    this.count = 0;
    return drained;
  }

  /** Reads the i-th queued event without removing it (`0 <= index < size()`). */
  peek(index: number): PlayerAudioEvent | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.slots[(this.head + index) % this.capacity];
  }

  /** Number of currently queued events. */
  size(): number {
    return this.count;
  }

  /** Total events evicted due to ring-buffer overflow since creation or last reset. */
  getDroppedCount(): number {
    return this.dropped;
  }

  /** Empties the queue without reallocating. */
  clear(): void {
    this.head = 0;
    this.count = 0;
  }
}

// ---------------------------------------------------------------------------
// Minimal Structural WebAudio Interfaces (100% Node/Headless/Worker Safe)
// ---------------------------------------------------------------------------

interface MinimalAudioParam {
  value: number;
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
  exponentialRampToValueAtTime(value: number, endTime: number): void;
}

interface MinimalAudioNode {
  connect(destination: MinimalAudioNode | MinimalAudioParam): void;
  disconnect?(): void;
}

interface MinimalGainNode extends MinimalAudioNode {
  readonly gain: MinimalAudioParam;
}

interface MinimalBiquadFilterNode extends MinimalAudioNode {
  type: 'lowpass' | 'highpass' | 'bandpass' | 'peaking' | 'notch';
  readonly frequency: MinimalAudioParam;
  readonly Q: MinimalAudioParam;
}

interface MinimalOscillatorNode extends MinimalAudioNode {
  type: 'sine' | 'square' | 'sawtooth' | 'triangle';
  readonly frequency: MinimalAudioParam;
  start(when?: number): void;
  stop(when?: number): void;
}

interface MinimalAudioBuffer {
  getChannelData(channel: number): Float32Array;
}

interface MinimalBufferSourceNode extends MinimalAudioNode {
  buffer: MinimalAudioBuffer | null;
  readonly playbackRate: MinimalAudioParam;
  start(when?: number): void;
  stop(when?: number): void;
}

interface MinimalAudioContext {
  readonly state: 'suspended' | 'running' | 'closed' | string;
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: MinimalAudioNode;
  createGain(): MinimalGainNode;
  createOscillator(): MinimalOscillatorNode;
  createBiquadFilter(): MinimalBiquadFilterNode;
  createBuffer(channels: number, length: number, sampleRate: number): MinimalAudioBuffer;
  createBufferSource(): MinimalBufferSourceNode;
  resume?: () => Promise<void>;
  close?: () => Promise<void>;
}

type AudioContextCtor = new () => MinimalAudioContext;

export interface WebAudioSoulsSynthOptions {
  /** Initial master output gain in `[0, 1]`. Default: `0.38`. */
  readonly masterVolume?: number;
  /** Deterministic PRNG seed for procedural white-noise buffer generation. Default: `0x41554449`. */
  readonly noiseSeed?: number;
  /** Optional externally owned AudioContext (auto-discovers global `AudioContext` when omitted). */
  readonly audioContext?: MinimalAudioContext | null;
}

export interface WebAudioSoulsSynth {
  /** Returns true if a live `AudioContext` is constructed and currently `'running'`. */
  isAvailable(): boolean;
  /** Attempts to construct or resume the underlying `AudioContext` (call on user gesture). */
  unlock(): boolean;
  /** Plays a procedural sound for `event`. Gracefully returns `false` when unavailable/suspended/muted. */
  play(event: PlayerAudioEvent): boolean;
  /** Sets master volume in `[0, 1]`. */
  setMasterVolume(volume: number): void;
  /** Toggles mute state. */
  setMuted(muted: boolean): void;
  /** Returns current mute flag. */
  isMuted(): boolean;
  /** Releases owned AudioContext resources if created internally. */
  dispose(): void;
}

function resolveAudioContextCtor(): AudioContextCtor | undefined {
  const g = globalThis as Record<string, unknown>;
  const ctor = g.AudioContext ?? g.webkitAudioContext;
  return typeof ctor === 'function' ? (ctor as AudioContextCtor) : undefined;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Optional procedural WebAudio synthesizer adapter for Dark Souls III-style combat cues:
 * - Filtered noise whoosh for sword swings, rolls, and water/stone footsteps
 * - Inharmonic FM metallic clang for `guard_clang`
 * - Low resonant sub-boom + metallic shatter for `guard_break`
 * - Soft harmonic chime for `estus_drink`
 * - Heavy low-pass impact thud for `sword_hit_flesh`, `player_hurt`, `player_death`
 *
 * Strictly headless/Node/Worker safe: gracefully no-ops whenever `AudioContext` is absent,
 * closed, or suspended.
 */
export function createWebAudioSoulsSynth(
  options: WebAudioSoulsSynthOptions = {},
): WebAudioSoulsSynth {
  const noiseSeed = options.noiseSeed ?? 0x41554449;
  const externalContext = options.audioContext;
  let ownedContext = false;
  let ctx: MinimalAudioContext | null = externalContext ?? null;
  let masterGain: MinimalGainNode | null = null;
  let noiseBuffer: MinimalAudioBuffer | null = null;
  let masterVolume = clamp01(options.masterVolume ?? 0.38);
  let muted = false;
  let disposed = false;

  const ensureGraph = (): MinimalAudioContext | null => {
    if (disposed) return null;
    if (ctx === null && externalContext === undefined) {
      const Ctor = resolveAudioContextCtor();
      if (!Ctor) return null;
      try {
        ctx = new Ctor();
        ownedContext = true;
      } catch {
        return null;
      }
    }
    if (ctx === null || ctx.state === 'closed') return null;

    if (masterGain === null) {
      try {
        masterGain = ctx.createGain();
        masterGain.gain.value = muted ? 0 : masterVolume;
        masterGain.connect(ctx.destination);
      } catch {
        return null;
      }
    }

    if (noiseBuffer === null) {
      try {
        const sampleRate = Math.max(8000, Math.floor(ctx.sampleRate || 44100));
        const length = sampleRate; // 1.0 second deterministic white noise table
        const buf = ctx.createBuffer(1, length, sampleRate);
        const channel = buf.getChannelData(0);
        const rand = mulberry32(noiseSeed);
        for (let i = 0; i < length; i += 1) {
          channel[i] = rand() * 2 - 1;
        }
        noiseBuffer = buf;
      } catch {
        return null;
      }
    }

    return ctx;
  };

  const playNoiseSweep = (
    ac: MinimalAudioContext,
    out: MinimalGainNode,
    t0: number,
    duration: number,
    filterType: 'bandpass' | 'lowpass' | 'highpass',
    freqStart: number,
    freqEnd: number,
    q: number,
    peakGain: number,
    attackSec = 0.015,
  ): void => {
    if (noiseBuffer === null) return;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer;

    const filter = ac.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(30, freqStart), t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), t0 + duration);

    const env = ac.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(Math.max(0.001, peakGain), t0 + Math.min(attackSec, duration * 0.4));
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

    src.connect(filter);
    filter.connect(env);
    env.connect(out);
    src.start(t0);
    src.stop(t0 + duration + 0.02);
  };

  const playTone = (
    ac: MinimalAudioContext,
    out: MinimalGainNode,
    t0: number,
    duration: number,
    type: 'sine' | 'triangle' | 'sawtooth' | 'square',
    freqStart: number,
    freqEnd: number,
    peakGain: number,
    attackSec = 0.006,
  ): void => {
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(25, freqStart), t0);
    if (Math.abs(freqEnd - freqStart) > 0.5) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(25, freqEnd), t0 + duration);
    }

    const env = ac.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(Math.max(0.001, peakGain), t0 + Math.min(attackSec, duration * 0.4));
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

    osc.connect(env);
    env.connect(out);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  };

  const playFmMetallicClang = (
    ac: MinimalAudioContext,
    out: MinimalGainNode,
    t0: number,
    gainScale: number,
  ): void => {
    // Classic FM steel clang: carrier modulated by inharmonic ratio 2.76 + high metallic overtone.
    const carrier = ac.createOscillator();
    const mod = ac.createOscillator();
    const modGain = ac.createGain();
    const env = ac.createGain();

    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(640, t0);
    carrier.frequency.exponentialRampToValueAtTime(520, t0 + 0.34);

    mod.type = 'sine';
    mod.frequency.setValueAtTime(1766, t0); // ~2.76x inharmonic ratio
    modGain.gain.setValueAtTime(1250 * gainScale, t0);
    modGain.gain.exponentialRampToValueAtTime(45, t0 + 0.24);

    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(0.42 * gainScale, t0 + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.36);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(env);
    env.connect(out);

    mod.start(t0);
    carrier.start(t0);
    mod.stop(t0 + 0.38);
    carrier.stop(t0 + 0.38);

    // Bright steel ring overtone + crisp impact click.
    playTone(ac, out, t0, 0.26, 'triangle', 2280, 1940, 0.16 * gainScale, 0.003);
    playNoiseSweep(ac, out, t0, 0.075, 'highpass', 3200, 1400, 1.4, 0.28 * gainScale, 0.002);
  };

  const playCue = (
    kind: PlayerAudioEvent['kind'],
    ac: MinimalAudioContext,
    out: MinimalGainNode,
    t0: number,
    g: number,
  ): void => {
    switch (kind) {
      case 'footstep_walk':
        playNoiseSweep(ac, out, t0, 0.09, 'bandpass', 620, 290, 1.6, 0.14 * g, 0.01);
        break;
      case 'footstep_jog':
        playNoiseSweep(ac, out, t0, 0.11, 'bandpass', 920, 360, 1.4, 0.22 * g, 0.008);
        break;
      case 'footstep_sprint':
        playNoiseSweep(ac, out, t0, 0.13, 'bandpass', 1280, 420, 1.2, 0.28 * g, 0.006);
        playTone(ac, out, t0, 0.07, 'sine', 120, 58, 0.12 * g, 0.004);
        break;
      case 'roll_whoosh':
        playNoiseSweep(ac, out, t0, 0.24, 'bandpass', 520, 190, 1.1, 0.26 * g, 0.03);
        break;
      case 'roll_land':
        playNoiseSweep(ac, out, t0, 0.15, 'lowpass', 780, 180, 0.9, 0.28 * g, 0.008);
        playTone(ac, out, t0, 0.12, 'sine', 110, 44, 0.2 * g, 0.005);
        break;
      case 'sword_swing_light':
        playNoiseSweep(ac, out, t0, 0.22, 'bandpass', 420, 1180, 1.8, 0.34 * g, 0.035);
        playNoiseSweep(ac, out, t0 + 0.04, 0.18, 'lowpass', 760, 220, 0.9, 0.22 * g, 0.02);
        break;
      case 'sword_swing_heavy':
        playNoiseSweep(ac, out, t0, 0.34, 'bandpass', 260, 940, 1.6, 0.44 * g, 0.05);
        playNoiseSweep(ac, out, t0 + 0.05, 0.28, 'lowpass', 540, 140, 1.0, 0.32 * g, 0.03);
        playTone(ac, out, t0, 0.2, 'triangle', 145, 68, 0.14 * g, 0.02);
        break;
      case 'sword_hit_flesh':
        playTone(ac, out, t0, 0.15, 'sine', 155, 42, 0.42 * g, 0.004);
        playNoiseSweep(ac, out, t0, 0.14, 'lowpass', 1450, 260, 1.2, 0.34 * g, 0.005);
        break;
      case 'guard_clang':
        playFmMetallicClang(ac, out, t0, g);
        break;
      case 'guard_break':
        // Low resonant boom + dissonant steel ring shatter.
        playTone(ac, out, t0, 0.52, 'sine', 115, 34, 0.56 * g, 0.008);
        playTone(ac, out, t0, 0.42, 'triangle', 196, 78, 0.24 * g, 0.006);
        playFmMetallicClang(ac, out, t0, 0.72 * g);
        playNoiseSweep(ac, out, t0, 0.38, 'bandpass', 920, 160, 0.9, 0.32 * g, 0.01);
        break;
      case 'estus_drink':
        // Soft warm shimmering chime triad.
        playTone(ac, out, t0, 0.48, 'sine', 587.33, 587.33, 0.16 * g, 0.035);
        playTone(ac, out, t0 + 0.06, 0.52, 'sine', 880.0, 880.0, 0.13 * g, 0.04);
        playTone(ac, out, t0 + 0.12, 0.56, 'sine', 1174.66, 1174.66, 0.1 * g, 0.045);
        break;
      case 'player_hurt':
        playTone(ac, out, t0, 0.18, 'sawtooth', 140, 52, 0.28 * g, 0.005);
        playNoiseSweep(ac, out, t0, 0.16, 'lowpass', 960, 210, 1.1, 0.3 * g, 0.006);
        break;
      case 'player_death':
        playTone(ac, out, t0, 0.95, 'sine', 98, 36, 0.48 * g, 0.03);
        playTone(ac, out, t0 + 0.05, 0.85, 'triangle', 146.83, 65.4, 0.2 * g, 0.05);
        playNoiseSweep(ac, out, t0, 0.65, 'lowpass', 420, 90, 0.8, 0.24 * g, 0.04);
        break;
    }
  };

  const synth: WebAudioSoulsSynth = {
    isAvailable(): boolean {
      if (disposed || ctx === null) return false;
      return ctx.state === 'running';
    },

    unlock(): boolean {
      const ac = ensureGraph();
      if (ac === null) return false;
      if (ac.state === 'running') return true;
      if (ac.state === 'suspended' && typeof ac.resume === 'function') {
        try {
          void ac.resume().catch(() => undefined);
        } catch {
          return false;
        }
      }
      return ac.state === 'running';
    },

    play(event: PlayerAudioEvent): boolean {
      if (disposed || muted) return false;
      const ac = ensureGraph();
      if (ac === null || masterGain === null) return false;
      // Headless / un-unlocked browser policy: gracefully no-op while suspended.
      if (ac.state !== 'running') return false;

      const t0 = ac.currentTime;
      const g = Math.max(0.15, Math.min(1.6, Number.isFinite(event.intensity) ? event.intensity : 1));

      try {
        playCue(event.kind, ac, masterGain, t0, g);
        return true;
      } catch {
        return false;
      }
    },

    setMasterVolume(volume: number): void {
      masterVolume = clamp01(Number.isFinite(volume) ? volume : masterVolume);
      if (masterGain !== null) {
        masterGain.gain.value = muted ? 0 : masterVolume;
      }
    },

    setMuted(nextMuted: boolean): void {
      muted = Boolean(nextMuted);
      if (masterGain !== null) {
        masterGain.gain.value = muted ? 0 : masterVolume;
      }
    },

    isMuted(): boolean {
      return muted;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (masterGain !== null) {
        try {
          masterGain.disconnect?.();
        } catch {
          // Ignore disconnect errors on shutdown.
        }
        masterGain = null;
      }
      noiseBuffer = null;
      if (ownedContext && ctx !== null && typeof ctx.close === 'function') {
        try {
          void ctx.close().catch(() => undefined);
        } catch {
          // Ignore close errors on shutdown.
        }
      }
      ctx = null;
    },
  };

  return synth;
}

/** Utility helper to build a `PlayerAudioEvent` record outside hot loops. */
export function createPlayerAudioEvent(
  kind: PlayerAudioEventKind,
  worldPos: Vec3,
  intensity = 1,
  timeSec = 0,
): PlayerAudioEvent {
  return { kind, worldPos, intensity, timeSec };
}
