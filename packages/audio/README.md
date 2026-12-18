# @forgeax/engine-audio

## Host observation across realms

An intent backend reports `contextState: 'unavailable'` and `activeSourceCount: null` until Host feedback arrives. These values mean no observation, not suspended playback or zero voices. App sends one serialized Host snapshot on each admitted Worker frame, including preparation, cache, streaming and error facts. Worker queries observe that snapshot; it can lag native playback by a frame. Transport failures remain local errors. Use the Host execution report for the current playback owner.

> **Realm-neutral declarative audio subsystem.** Owns `AudioSource`, `AudioListener`, the ECS tick/plugin, the `AudioBackend` protocol, POD clip publications, and the closed intent vocabulary. Browser playback lives in `@forgeax/engine-audio/webaudio` and always remains Host-owned.

## Core surface

```ts
import { AudioSource, AudioListener, audioPlugin, type AudioClipAsset } from '@forgeax/engine-audio';
```

Layer 1 (play now): spawn `AudioSource` with `playing: true`. Layer 2 (mix): bus volume/mute via `AudioEngine` Resource. Layer 3 (3D): `spatialBlend: 1` + `AudioListener`.

## Minimal BGM playback

```ts
import { AudioSource, AudioListener, audioPlugin, type AudioClipAsset, type AudioBackend } from '@forgeax/engine-audio';
const created = await createApp(canvas, { plugins: [webAudioPlugin(), audioPlugin()] });
if (!created.ok) throw created.error;
const app = created.value;

// Load clip via asset system
const loaded = await app.renderer.assets.load(bgmGuid, 'audio');
if (!loaded.ok) throw loaded.error;
const clip = loaded.value;

// Spawn BGM source
app.world.spawn({
  component: AudioSource,
  data: { clip, playing: true, loop: true, volume: 0.8, spatialBlend: 0, bus: 'music' },
}).unwrap();

// Spawn listener on camera entity
app.world.spawn(
  { component: Transform, data: {} },
  { component: Camera, data: {} },
  { component: AudioListener, data: {} },
).unwrap();
```

## Realm boundary

| Tier | Engine-side backend | Host-side owner |
|:--|:--|:--|
| `main-serial` | Direct intent adapter | `WebAudioEngine` in the Host realm |
| `engine-worker` | `createAudioIntentBackend` batches POD intents with frame completion | `createHostAudioConsumer` owns decode, cache, nodes, and `AudioContext` |
| `shared` | Same Engine Worker intent path | Same Host consumer; Kernel Workers never receive audio state |

`AudioClipAsset` carries encoded `bytes` or a validated PCM16 `stream` manifest. The asset owner supplies identity and revision automatically. `AudioBackend.play(entity, assets, clipHandle, options)` and `prepareClips(requestId, assets, handles)` use the same managed content as ECS sources. A new publication copies its bytes or bounded stream index once; repeated plays reuse that version without comparing bytes. `sourceKey` describes provenance and never merges independently edited assets.

Each play fixes the content it starts with. Later asset edits affect later plays; they do not cancel existing voices or pending decoding. Stop, entity replacement and Host disposal fence late completion. A rejected Host publication is returned to the producer: local adapters return it from `emit`, while App transports sparse rejections back to the Engine Worker. Custom transports deliver them to `backend.rejectPublication`; explicit replay then sends the required bytes again. No consumer fanout is required. ECS source control consumes the World mutation projection and retains only accepted playing controls plus failed source indices for retry; unchanged or idle clip consumers are never scanned, and no second clip catalogue is kept.

Publication metadata is bounded by `maxPublishedSources` and `maxPublishedBytes` (the latest per-asset publication sizes). The App Engine Worker separately bounds its actual outgoing frame queue to 4096 commands / 64 MiB, including every retained fixed version and serialized metadata. Host accounting includes encoded data and outstanding native decode jobs. These budgets exclude native decoder working memory and live platform node memory.

Transport admission failures throw `AudioError` and remain observable in backend state. ECS records each control only after successful delivery to its transport; rejected play, stop, seek and control edges retry on later audio ticks, including stops for removed entities. Direct backend callers handle the failure before retrying. Preparations expose rejection through their receipt. Destruction replaces queued work with the destroy command so exhausted frame capacity cannot prevent Host cleanup.

## ECS component schema

### AudioSource

| Field | Type | Default | Description |
|:--|:--|:--|:--|
| `clip` | `AssetHandle<'audio'>` | required | Asset-owner handle for the loaded clip |
| `playing` | `boolean` | `false` | Edge-detected: false->true starts playback, true->false stops |
| `paused` | `boolean` | `false` | Pauses an admitted source while `playing` remains true; false resumes its retained clip position |
| `playbackRate` | `number` | `1` | Positive sample advance multiplier; speed and pitch change together |
| `fromPosition` | `number` | `0` | Initial decoded clip seconds; edits while `playing` seek once, including while paused; this is a request, not live playback progress |
| `loop` | `boolean` | `false` | When true, AudioBufferSourceNode.loop is set; one-shot otherwise |
| `volume` | `number` | `1.0` | Per-source GainNode gain.value; range 0..+Inf (amplification allowed) |
| `spatialBlend` | `number` | `0` | 0 = 2D (direct to bus), 1 = 3D (PannerNode with equalpower model) |
| `coneInnerAngle` / `coneOuterAngle` | `number` | `360` | Full cone angles in degrees; omnidirectional by default |
| `coneOuterGain` | `number` | `0` | Gain outside the outer cone, in 0..1 |
| `bus` | `string` | `'sfx'` | Accepted bus ID; edits reroute an admitted or pending source |

### AudioListener (marker component)

| Field | Type | Description |
|:--|:--|:--|
| _(none)_ | -- | Marker component. Attach to the entity whose `GlobalTransform.world` (16-float column-major mat4, written by propagateTransforms) drives Web Audio listener position/orientation. Only the first `AudioListener` entity in the World is synced per frame (E-3). |

## Sound cues

A cue is a one-shot game sound: footsteps, a jump, a pickup, a UI click. Game code
calls `play()` wherever the event happens and the cue keeps it well-behaved.

```ts
import { AUDIO_ENGINE_RESOURCE_KEY, createSoundCuePlayer } from '@forgeax/engine/audio';
import { EngineContent } from '@forgeax/engine/content';

const audio = world.getResource(AUDIO_ENGINE_RESOURCE_KEY);
const s = EngineContent.sounds;
const clips = (await host.assets.loadMany([s['step-1'], s['step-2'], s['step-3']], 'audio')).unwrap();
const footstep = createSoundCuePlayer(world, audio, host.assets, clips, {
  volume: 0.6, pitchVariation: 0.08, cooldownSeconds: 0.12, maxVoices: 2,
});
footstep.play();            // flat
footstep.play([x, y, z]);   // 3D at a world position
// cleanup: footstep.dispose(), then release the clips
```

| `SoundCue` field | Default | Meaning |
|:--|:--|:--|
| `volume` | `1` | Linear gain |
| `volumeVariation` | `0` | Each play scales volume by a random factor in `[1 - v, 1]` |
| `pitchVariation` | `0` | Each play uses a playback rate in `[1 - v, 1 + v]` (max `0.5`) |
| `cooldownSeconds` | `0` | A play requested sooner after the last accepted one is dropped; `play()` returns false |
| `maxVoices` | `4` | Sources the cue may have playing at once (1..16) |
| `bus` | `'sfx'` | Target bus |

- With several clips a play never repeats the previous clip.
- The cue owns at most `maxVoices` voice entities and reuses them in turn: when all
  are busy the oldest is restarted. Triggering a cue every frame cannot grow the
  number of sources.
- Cooldown is measured on World time (`Time.elapsed`), so it pauses and scales
  with the game.
- Variation comes from a generator seeded per player (last argument, default `1`),
  so a replayed session sounds the same.
- The same call works on the Host backend and in an Engine Worker.
- Looping ambience and music are not cues: use `AudioSource` or direct `AudioBackend.play` with `startAt` and bus controls.

`@forgeax/engine/content` ships a starter set (`EngineContent.sounds`): `jump`,
`land`, `step-1..3`, `pickup`, `confirm`, `cancel`, `hit`, `error`.

## Bus control via AudioEngine Resource

```ts
import { AUDIO_ENGINE_RESOURCE_KEY } from '@forgeax/engine/audio';

const audio = world.getResource(AUDIO_ENGINE_RESOURCE_KEY);
audio.setBusVolume('music', 0.3);
audio.setBusMute('sfx', true);
audio.setBusMute('sfx', false); // restores previous volume
const { contextState, activeSourceCount } = audio.getState();
```

## Configurable routing

`AudioBackend.configureBuses()` publishes one closed POD graph. IDs are unique strings; exactly one bus has `parent: null`. Parent and send references must exist and the combined graph must be acyclic. Defaults are `sfx/music -> master`.

```ts
audio.configureBuses([
  { id: 'master', parent: null },
  { id: 'voice', parent: 'master', volume: 0.8,
    sends: [{ bus: 'room', gain: 0.2, tap: 'pre-fader' }] },
  { id: 'room', parent: 'master' },
]);
audio.setBus(entityId, 'voice');
```

Read [the Host routing and streaming contract](./src/webaudio/README.md#configurable-buses-and-shared-effects) for effect ownership, publication limits and actual playback status. Configuration/control intents express requests; `getState().lastError` reports Host refusal. `prepareAudioBuses()` returns a validated immutable declaration snapshot. Worker publication and the Host graph consume those same named bus/send values, including prototype accessors. Worker publication retention defaults to 64 MiB and 256 source keys; identical content sends no repeat bytes/index, while replacement republishes it.

Levels that need cave, indoor or combat mix changes call `setBus`, `setBusVolume`, `setBusWet`, `setBusSendGain` and `setBusLowPass` directly on the backend. To select only the audio asset decoder without ECS or mixer setup, import `audioContribution` from `@forgeax/engine-audio/decoder`.

## Error model (charter P3 explicit failure)

Immediate audio failures use `Result<T, AudioError>` or the existing audio state. Consume each closed code union with an exhaustive switch; its source owns the member list.

| code | trigger | hint |
|:--|:--|:--|
| `context-creation-failed` | `new AudioContext()` threw or returned null | check browser supports AudioContext; verify no privacy extension blocks audio |
| `decode-failed` | `decodeAudioData(arrayBuffer)` rejected | ensure audio file is a valid wav/mp3/ogg/flac at the GUID path |
| `context-suspended` | play() called while AudioContext is suspended and gesture listener failed | call play after user gesture (click/tap/keydown) to trigger resume() |
| `invalid-clip-handle` | AudioSource.clip handle is dangling | load or create the clip in the World asset owner before spawning |
| `bus-not-found` | AudioSource.bus is outside `'sfx' \| 'music'` | use 'sfx' or 'music' bus literal; custom bus names not supported in v1 |

Each error carries 4-field structured surface: `.code` / `.expected` / `.hint` / `.detail`. `.detail` is narrowed per-code via discriminated union (e.g. `decode-failed` carries `reason: string`).

## Known limitations

- **bounded live gain transitions** -- WebAudioEngine `setVolume`, `setBusVolume`, and `setBusMute` cancel prior automation at `AudioContext.currentTime` and schedule one 10 ms linear transition to each finite, non-negative target. Initial pre-start gain setup remains immediate.
- **Long source formats** -- streaming currently accepts PCM16 RIFF/WAV; compressed sources retain explicit buffered playback.
- Speed changes also change pitch; independent time stretching is outside this contract.
- **No audio-specific Inspector method** -- use `app.execution.report().audio` or the existing Remote execution root.

## Related packages

- [`@forgeax/engine-audio/webaudio`](src/webaudio/README.md) -- Host implementation (`createWebAudioBackend`, `createHostAudioConsumer`)
- [`@forgeax/engine-ecs`](../ecs) -- `defineComponent`, World, Entity, System, Resource
- [`@forgeax/engine-app`](../app) -- `createApp({ plugins: [audioPlugin()] })` injection
- [`@forgeax/engine-types`](../types) -- `AudioErrorCode`, `AudioError`, `AudioClipAsset` type definitions SSOT

## Simulation participant boundary

The realm-neutral audio package may contribute a ready participant whose state
is portable data. ECS remains the single owner of `record`, `restore`, `trace`,
comparison `report`, numeric `tolerance`, and closed `error` values.

Use the minimum path with a source World and a fresh target. Compare semantic
audio intent counts and cleanup invariants; never serialize `AudioContext`,
`AudioBuffer`, source nodes, or a host consumer. The Web Audio package remains
Host-owned and consumes intents after the simulation boundary.

When restore or comparison fails, switch on the returned code and follow its
`expected`, `hint`, and `detail`; do not parse messages or silently drop audio.
This seam is not RHI tape replay and does not define a game replay format.

## Spatial source pose

Attach `Transform` to a spatial `AudioSource`. After Scene propagation, audio
reads the optional `GlobalTransform.world`: translation becomes the emitter
position and normalized local **-Z** becomes its forward direction. Parenting
and scale therefore use the same Scene authority as rendering. A spatial source
without a transform uses the origin and -Z; removing its transform resets to
that pose. No separate audio transform is authored.

The first play carries `sourcePose`; later `set-source-pose` intents carry only
changed poses, including during decode and pause. Stationary and 2D sources emit
no pose updates. The Host owns retained panners and applies the latest pending
pose before starting a decoded source. Stop/despawn/replacement/disposal keep
the existing async fencing and cleanup.

```ts
world.spawn(
  { component: Transform, data: { pos: [4, 0, -2] } },
  { component: AudioSource, data: {
    clip, playing: true, loop: true, spatialBlend: 1,
    coneInnerAngle: 60, coneOuterAngle: 120, coneOuterGain: 0.1,
  } },
).unwrap();
```

`spatialBlend > 0` selects spatial routing; fractional values do not crossfade.
Routing, loop, bus and cone settings are sampled on the playing edge; stop and
restart to change them. Live pose, volume, rate, pause and seek controls remain live.
The native inverse-distance model uses reference distance 1 and rolloff 1.
Directional cones affect gain, not obstruction, diffraction, Doppler or room
acoustics.

## Audio-clock scheduling and bus updates

Pass optional `startAt` (AudioContext seconds) in `AudioPlayOptions` to schedule a voice on the native device clock; call `stop(entityId)` before `startAt` to cancel it. `setVolume`, `setBusVolume`, `setBusMute`, `setBus`, `setBusWet`, `setBusSendGain` and `setBusLowPass` update live voices and buses without restarting playback. `AudioIntent` declares each playback and bus operation once; Host consumers and Worker queues use that same closed union.

## Owned global playback speed

`acquireAudioPlaybackRate(backend, scale)` returns an owned lease with `active`, `scale`, `set(scale)` and idempotent `release()`. Finite positive scales are accepted. The minimum active contribution wins; releasing the last contribution restores 1. This composes independent slowdown owners without overwriting per-source pitch. Use an unscaled game clock for recovery. The realm-neutral intent reaches the Host, which applies the multiplier to active and future buffered/streaming voices. Release leases before destroying the audio backend.
