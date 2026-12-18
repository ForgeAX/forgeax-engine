import { expect, it } from 'vitest';
import { WebAudioEngine } from '../web-audio-engine';

it('renders audio-clock scheduled starts, cancels pre-start voices, and preserves live bus updates', async () => {
  const context = new OfflineAudioContext(1, 48000, 48000);
  const engine = new WebAudioEngine({ context });
  const toneA = context.createBuffer(1, 48000, 48000);
  toneA.getChannelData(0).fill(0.2);
  const toneB = context.createBuffer(1, 48000, 48000);
  toneB.getChannelData(0).fill(0.4);
  try {
    // Schedule entity 1 at t = 0.25s and entity 2 at t = 0.5s.
    engine.play(1, toneA, {
      loop: true,
      volume: 1,
      spatialBlend: 0,
      bus: 'music',
      startAt: 0.25,
    });
    engine.play(2, toneB, {
      loop: false,
      volume: 1,
      spatialBlend: 0,
      bus: 'sfx',
      startAt: 0.5,
    });

    const cancelAt = context.suspend(0.15);
    const duckAt = context.suspend(0.6);
    const rendering = context.startRendering();

    // Cancel entity 2 before its scheduled startAt time.
    await cancelAt;
    engine.stop(2);
    await context.resume();

    // Change music bus volume live without restarting entity 1.
    await duckAt;
    engine.setBusVolume('music', 0.5);
    await context.resume();

    const samples = (await rendering).getChannelData(0);
    // Silent before entity 1's scheduled startAt (0.25s = sample 12000).
    expect(samples[6000]).toBeCloseTo(0, 5);
    // Entity 1 playing at full gain after 0.25s.
    expect(samples[18000]).toBeCloseTo(0.2, 5);
    // Entity 2 was cancelled before 0.5s, so output stays at entity 1 only.
    expect(samples[26000]).toBeCloseTo(0.2, 5);
    // After live bus ducking at 0.6s (+10ms ramp), entity 1 is at half volume.
    expect(samples[36000]).toBeCloseTo(0.1, 5);
  } finally {
    engine.destroy();
  }
});

it('handles overlapping direct bus/send/wet transitions, parameter restoration, and entity removal without crosstalk', async () => {
  const context = new OfflineAudioContext(1, 48000, 48000);
  const engine = new WebAudioEngine({ context });
  try {
    expect(
      engine.configureBuses([
        { id: 'master', parent: null },
        {
          id: 'sfx',
          parent: 'master',
          volume: 1,
          sends: [{ bus: 'wet-room', gain: 0, tap: 'post-fader' }],
        },
        { id: 'wet-room', parent: 'master', volume: 1 },
      ]).ok,
    ).toBe(true);
    expect(
      engine.setBusEffects(
        'wet-room',
        (ctx) => {
          const half = ctx.createGain();
          half.gain.value = 0.5;
          return [half];
        },
        1,
      ).ok,
    ).toBe(true);

    const buf = context.createBuffer(1, 48000, 48000);
    buf.getChannelData(0).fill(0.2);
    engine.play(1, buf, { loop: true, volume: 1, spatialBlend: 0, bus: 'sfx' });
    engine.play(2, buf, { loop: true, volume: 1, spatialBlend: 0, bus: 'sfx' });

    const enterRegion = context.suspend(0.2);
    const removeOne = context.suspend(0.5);
    const restoreRegion = context.suspend(0.75);
    const rendering = context.startRendering();

    await enterRegion;
    engine.setBusSendGain('sfx', 'wet-room', 1);
    await context.resume();

    await removeOne;
    engine.stop(2);
    await context.resume();

    await restoreRegion;
    engine.setBusSendGain('sfx', 'wet-room', 0);
    await context.resume();

    const samples = (await rendering).getChannelData(0);
    // Before region: two voices * 0.2 = 0.4, send gain 0.
    expect(samples[4800]).toBeCloseTo(0.4, 4);
    // In region: dry 0.4 + wet-room (0.4 * 1.0 * 0.5) = 0.6.
    expect(samples[16800]).toBeCloseTo(0.6, 4);
    // After stopping entity 2: dry 0.2 + wet-room (0.2 * 0.5) = 0.3.
    expect(samples[30000]).toBeCloseTo(0.3, 4);
    // After leaving region (send gain restored to 0): dry 0.2 only.
    expect(samples[43200]).toBeCloseTo(0.2, 4);
  } finally {
    engine.destroy();
  }
});
