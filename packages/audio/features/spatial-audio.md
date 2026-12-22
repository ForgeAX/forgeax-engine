# Spatial Audio & Bus Mixing

## Overview

`@forgeax/engine/audio` provides realm-neutral ECS audio (`AudioSource`, `AudioListener`, `AcousticRegion`, `createSoundCuePlayer`, quantized layered `MusicScore`) that emits closed audio intents from both single-thread and Engine Worker worlds while `@forgeax/engine/audio/webaudio` owns the Host `AudioContext`, decode cache, buses, filters, and gesture resume.

## Minimal Usage

```ts
import {
  AUDIO_ENGINE_RESOURCE_KEY,
  AudioListener,
  AudioSource,
  audioPlugin,
  createSoundCuePlayer,
} from '@forgeax/engine/audio';

// Wire `plugins: [audioPlugin()]` and Host `createHostAudio` in `createApp`,
// load a clip with `assets.load(clipGuid, 'audio')`, attach `AudioListener`
// to the camera, and spawn `AudioSource` (or use `createSoundCuePlayer`).
void [
  AUDIO_ENGINE_RESOURCE_KEY,
  AudioListener,
  AudioSource,
  audioPlugin,
  createSoundCuePlayer,
];
```

## Parameters & Defaults

| Surface | Semantics & Defaults | Notes |
|:--|:--|:--|
| `AudioSource` | `clip`, `playing` (false->true triggers play), `paused`, `loop`, `volume`, `playbackRate`, `fromPosition`, `bus`, `spatialBlend` (`0` = 2D bus direct, `> 0` = 3D panner) | Attach `Transform` for 3D position and `-Z` forward; configure `coneInnerAngle` / `coneOuterAngle` / `coneOuterGain` (degrees) for directional emitters |
| `AudioListener` | Marker on camera entity | Synchronizes listener position, forward, and up after `propagateTransforms` |
| `createSoundCuePlayer(world, audio, assets, clips, opts)` | One-shot SFX pool (`pitchVariation`, `cooldownSeconds`, `maxVoices`) | Preferred over manually re-arming `AudioSource.playing`; starter cues ship in `EngineContent.sounds` |
| `AudioBackend.configureBuses` & `AcousticRegion` | Acyclic bus parent/send topology + spatial box/sphere wet/send overrides | Configure bus graph and Host `setBusEffects` before routing regions |
| Streaming & quantized music | `.meta.json` `importSettings.playback: 'stream'` (PCM16 WAV); `loadMusicScore` + `consumer.prepareMusic` | Gameplay switches stems on beat/bar boundaries via `AudioBackend.music` |

## Limits & Diagnostics

- Browser autoplay requires a trusted user gesture; Host audio defers `AudioContext` creation until the first gesture. Never diagnose autoplay from an initial `unavailable` Worker observation.
- Inspect decode/resume failures via `backend.getState().lastError` or `app.execution.report().audio.lastError` (switch on `.code`, `.detail`, `.hint`).
- `app.dispose()` stops sources, removes gesture listeners, and closes the context exactly once.
- See `packages/engine/examples/audio-playback.ts`, `packages/audio/README.md`, and `packages/audio/src/webaudio/README.md`.
