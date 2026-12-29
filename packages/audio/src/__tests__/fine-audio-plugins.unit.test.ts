import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { World } from '@forgeax/engine-ecs';
import { Context, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_ENGINE_RESOURCE_KEY,
  type AudioBackend,
  AudioListener,
  AudioSource,
} from '../audio-backend.js';
import { audioCorePlugin } from '../core.js';
import { soundCuePlugin } from '../sound-cue-plugin.js';
import { spatialAudioPlugin } from '../spatial.js';
import { webaudioBackendPlugin } from '../webaudio/index.js';

const DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist');

function collectLocalClosure(entryFile: string): string {
  const seen = new Set<string>();
  const queue = [resolve(DIST_DIR, entryFile)];
  let combined = '';
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    combined += `\n${source}`;
    for (const match of source.matchAll(/from\s+["'](\.[^"']+\.mjs)["']/g)) {
      if (match[1]) queue.push(resolve(dirname(file), match[1]));
    }
  }
  return combined;
}

function makeMockAudioBackend(): AudioBackend {
  return {
    reportError: vi.fn(),
    play: vi.fn(),
    stop: vi.fn(),
    setVolume: vi.fn(),
    setGlobalPlaybackRate: vi.fn(),
    setPlaybackRate: vi.fn(),
    setPaused: vi.fn(),
    seek: vi.fn(),
    configureBuses: vi.fn(),
    setBus: vi.fn(),
    setBusWet: vi.fn(),
    setBusLowPass: vi.fn(),
    setBusSendGain: vi.fn(),
    setBusVolume: vi.fn(),
    setBusMute: vi.fn(),
    setSourcePose: vi.fn(),
    setListenerPose: vi.fn(),
    getState: () => ({ contextState: 'running', activeSourceCount: 0, lastError: null }),
    getActiveSourceCount: () => 0,
    destroy: vi.fn(),
  };
}

describe('fine-grained audio sub-plugins', () => {
  it('exposes valid PluginDescriptor metadata, dependencies, and capabilities', () => {
    expect(readPluginDescriptor(audioCorePlugin)).toMatchObject({
      id: 'forgeax.audio.core',
      realm: 'world',
      origin: 'engine',
    });
    expect(readPluginDescriptor(spatialAudioPlugin)).toMatchObject({
      id: 'forgeax.audio.spatial',
      realm: 'world',
      dependsOn: ['forgeax.audio.core'],
      origin: 'engine',
    });
    expect(readPluginDescriptor(soundCuePlugin)).toMatchObject({
      id: 'forgeax.audio.sound-cue',
      realm: 'world',
      dependsOn: ['forgeax.audio.core'],
      origin: 'engine',
    });
    expect(readPluginDescriptor(webaudioBackendPlugin)).toMatchObject({
      id: 'forgeax.audio.webaudio',
      realm: 'host',
      capabilities: ['webaudio'],
      fallbackGroup: 'audio-backend',
      priority: 100,
      origin: 'engine',
    });
  });

  it('activates and disposes core, spatial, and sound-cue plugins independently', async () => {
    const world = new World();
    const ctx = new Context();
    ctx.provide('world', world);
    ctx.provide('audio', makeMockAudioBackend());

    const coreFiber = await ctx.plugin(audioCorePlugin);
    expect(world.components.resolve(AudioSource.name)).toBe(AudioSource);
    expect(world.components.resolve(AudioListener.name)).toBeUndefined();
    expect(world.hasResource(AUDIO_ENGINE_RESOURCE_KEY)).toBe(true);

    const spatialFiber = await ctx.plugin(spatialAudioPlugin);
    expect(world.components.resolve(AudioListener.name)).toBe(AudioListener);

    const cueFiber = await ctx.plugin(soundCuePlugin);
    expect(typeof ctx.get('soundCue')?.createPlayer).toBe('function');

    await cueFiber.dispose();
    await spatialFiber.dispose();
    expect(world.components.resolve(AudioListener.name)).toBeUndefined();
    await coreFiber.dispose();
    expect(world.components.resolve(AudioSource.name)).toBeUndefined();
    expect(world.hasResource(AUDIO_ENGINE_RESOURCE_KEY)).toBe(false);
  });

  it('isolates dist/core.mjs from sibling audio sub-plugins', () => {
    const closure = collectLocalClosure('core.mjs');
    for (const forbidden of [
      'forgeax.audio.spatial',
      'forgeax.audio.sound-cue',
      'forgeax.audio.webaudio',
      'spatialAudioPlugin',
      'soundCuePlugin',
      'webaudioBackendPlugin',
      'createSoundCuePlayer',
      'WebAudioEngine',
    ]) {
      expect(closure).not.toContain(forbidden);
    }
  });
});
