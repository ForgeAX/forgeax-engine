import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebAudioEngine } from '../web-audio-engine.js';

function makeParam(initial = 1) {
  let value = initial;
  return {
    get value() {
      return value;
    },
    set value(next: number) {
      value = next;
    },
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn((next: number) => {
      value = next;
    }),
    linearRampToValueAtTime: vi.fn((next: number) => {
      value = next;
    }),
    setTargetAtTime: vi.fn((next: number) => {
      value = next;
    }),
  };
}

function makeGain(initial = 1) {
  return {
    gain: makeParam(initial),
    numberOfInputs: 1,
    numberOfOutputs: 1,
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as GainNode;
}

function makeBiquad() {
  return {
    type: 'lowpass',
    frequency: makeParam(20000),
    Q: makeParam(Math.SQRT1_2),
    numberOfInputs: 1,
    numberOfOutputs: 1,
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as BiquadFilterNode;
}

function makeBuffer(duration = 2): AudioBuffer {
  return {
    sampleRate: 48000,
    length: Math.round(duration * 48000),
    duration,
    numberOfChannels: 1,
    getChannelData: vi.fn(() => new Float32Array(Math.round(duration * 48000))),
    copyFromChannel: vi.fn(),
    copyToChannel: vi.fn(),
  } as unknown as AudioBuffer;
}

function installFakeContext() {
  const sources: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    loop: boolean;
    buffer: AudioBuffer | null;
    playbackRate: ReturnType<typeof makeParam>;
    onended: (() => void) | null;
  }> = [];
  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 10,
    destination: { connect: vi.fn(), disconnect: vi.fn() },
    listener: {},
    createGain: vi.fn(() => {
      const node = makeGain(1);
      (node as unknown as { context: unknown }).context = ctx;
      return node;
    }),
    createBiquadFilter: vi.fn(() => {
      const node = makeBiquad();
      (node as unknown as { context: unknown }).context = ctx;
      return node;
    }),
    createBufferSource: vi.fn(() => {
      const node = {
        buffer: null as AudioBuffer | null,
        playbackRate: makeParam(1),
        loop: false,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      sources.push(node);
      return node as unknown as AudioBufferSourceNode;
    }),
    createPanner: vi.fn(() => ({
      panningModel: 'equalpower',
      positionX: makeParam(0),
      positionY: makeParam(0),
      positionZ: makeParam(0),
      orientationX: makeParam(0),
      orientationY: makeParam(0),
      orientationZ: makeParam(-1),
      coneInnerAngle: 360,
      coneOuterAngle: 360,
      coneOuterGain: 0,
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    decodeAudioData: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
  } as unknown as AudioContext & { currentTime: number };
  return { ctx, sources };
}

describe('Direct bus control and audio-clock scheduling (D25/D26 primitives)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('schedules voices at AudioContext time, cancels pre-start voices, and updates volume/bus without restarting', () => {
    const { ctx, sources } = installFakeContext();
    const engine = new WebAudioEngine({ context: ctx });
    try {
      expect(engine.currentTime).toBe(10);
      const buf = makeBuffer(4);
      engine.play(1, buf, {
        loop: true,
        volume: 0.6,
        spatialBlend: 0,
        bus: 'music',
        startAt: 10.5,
      });
      expect(sources).toHaveLength(1);
      expect(sources[0]?.start).toHaveBeenCalledWith(10.5, 0);
      expect(engine.getActiveSourceCount()).toBe(1);
      // Before startAt arrives, playback position remains at offset 0.
      expect(engine.getPlaybackPosition(1)).toBe(0);

      // Live volume and bus changes must not restart the playing/scheduled voice.
      engine.setVolume(1, 0.25);
      engine.setBusVolume('music', 0.5);
      engine.setBusMute('music', true);
      engine.setBusMute('music', false);
      expect(sources).toHaveLength(1);
      expect(sources[0]?.start).toHaveBeenCalledTimes(1);

      // Advance past startAt, then pause and resume without duplicating voices.
      ctx.currentTime = 11.0;
      expect(engine.getPlaybackPosition(1)).toBeCloseTo(0.5, 6);
      engine.setPaused(1, true);
      expect(engine.getActiveSourceCount()).toBe(0);
      ctx.currentTime = 12.0;
      expect(engine.getPlaybackPosition(1)).toBeCloseTo(0.5, 6);
      engine.setPaused(1, false);
      expect(sources).toHaveLength(2);
      expect(sources[1]?.start).toHaveBeenCalledWith(0, 0.5);
      expect(engine.getActiveSourceCount()).toBe(1);

      // Schedule a second voice in the future and cancel it before onset.
      engine.play(2, buf, {
        loop: false,
        volume: 1,
        spatialBlend: 0,
        bus: 'sfx',
        startAt: 15.0,
      });
      expect(sources).toHaveLength(3);
      expect(sources[2]?.start).toHaveBeenCalledWith(15.0, 0);
      engine.stop(2);
      expect(sources[2]?.stop).toHaveBeenCalledTimes(1);
      expect(engine.getActiveSourceCount()).toBe(1);
      expect(engine.getPlaybackPosition(2)).toBeUndefined();
    } finally {
      engine.destroy();
    }
    expect(engine.currentTime).toBeNull();
  });

  it('handles overlapping region bus/parameter transitions, restoration, and entity removal cleanly via direct bus APIs', () => {
    const { ctx, sources } = installFakeContext();
    const engine = new WebAudioEngine({ context: ctx });
    try {
      expect(
        engine.configureBuses([
          { id: 'master', parent: null },
          {
            id: 'sfx',
            parent: 'master',
            sends: [{ bus: 'reverb', gain: 0, tap: 'post-fader' }],
          },
          { id: 'cave', parent: 'master', volume: 0.7 },
          { id: 'reverb', parent: 'master', volume: 0.8 },
          { id: 'music', parent: 'master', volume: 1 },
        ]).ok,
      ).toBe(true);
      expect(
        engine.setBusEffects(
          'reverb',
          (audioCtx) => {
            const g = audioCtx.createGain();
            g.gain.value = 0.5;
            return [g];
          },
          0.2,
        ).ok,
      ).toBe(true);

      const buf = makeBuffer(2);
      engine.play(10, buf, { loop: true, volume: 1, spatialBlend: 1, bus: 'sfx' });
      engine.play(20, buf, { loop: true, volume: 1, spatialBlend: 1, bus: 'sfx' });

      // Enter region A (cave low-pass + reverb send + route entity 10 to cave bus)
      engine.setBus(10, 'cave');
      engine.setBusSendGain('sfx', 'reverb', 0.6);
      engine.setBusWet('reverb', 0.9);
      engine.setBusLowPass('sfx', 'region-a', { cutoffHz: 900, q: 1.0 });

      // Overlap with region B (adds independent owned low-pass on the same bus)
      engine.setBusLowPass('sfx', 'region-b', { cutoffHz: 1800, q: 0.7 });

      // Leave region A while still in region B; only region-a filter is removed.
      engine.setBusLowPass('sfx', 'region-a', null);
      engine.setBusSendGain('sfx', 'reverb', 0.3);
      engine.setBusWet('reverb', 0.5);
      engine.setBus(10, 'sfx');

      // Despawn entity 10 while entity 20 keeps playing cleanly with no crosstalk.
      engine.stop(10);
      expect(engine.getActiveSourceCount()).toBe(1);
      expect(engine.getPlaybackPosition(10)).toBeUndefined();
      expect(engine.getPlaybackPosition(20)).toBeDefined();

      // Leave region B and restore baseline parameters.
      engine.setBusLowPass('sfx', 'region-b', null);
      engine.setBusSendGain('sfx', 'reverb', 0);
      engine.setBusWet('reverb', 0.2);

      // Voices were never restarted across bus/send/wet/filter changes.
      expect(sources).toHaveLength(2);
      expect(engine.getState().lastError).toBeNull();
    } finally {
      engine.destroy();
    }
  });

  it('reports zero active voices (0) once connected and rejects invalid startAt times', () => {
    const { ctx, sources } = installFakeContext();
    const engine = new WebAudioEngine({ context: ctx });
    try {
      expect(engine.getState().contextState).toBe('running');
      expect(engine.getState().activeSourceCount).toBe(0);
      expect(engine.getActiveSourceCount()).toBe(0);

      // Invalid startAt values are ignored without starting a voice.
      const buf = makeBuffer(1);
      engine.play(99, buf, { loop: false, volume: 1, spatialBlend: 0, bus: 'sfx', startAt: -1 });
      engine.play(99, buf, {
        loop: false,
        volume: 1,
        spatialBlend: 0,
        bus: 'sfx',
        startAt: Number.NaN,
      });
      expect(sources).toHaveLength(0);
      expect(engine.getActiveSourceCount()).toBe(0);
    } finally {
      engine.destroy();
    }
  });
});
