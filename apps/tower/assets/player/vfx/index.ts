export {
  GreatswordRibbonTrail,
  RIBBON_CHARGED_EDGE_LINEAR,
  RIBBON_DEFAULT_CAPACITY,
  RIBBON_SILVER_CORE_LINEAR,
  RIBBON_SILVER_EDGE_LINEAR,
  RIBBON_VERTEX_STRIDE_FLOATS,
  type RibbonMeshSnapshot,
  type RibbonTrailOptions,
} from './ribbon-trail.ts';

export {
  CombatSparkPool,
  PARTICLE_SHAPE,
  SPARK_POOL_DEFAULT_MAX_PARTICLES,
  SPARK_VERTEX_STRIDE_FLOATS,
  type ParticleShapeId,
  type SparkMeshSnapshot,
  type SparkPoolOptions,
} from './spark-pool.ts';

export {
  AUDIO_QUEUE_DEFAULT_CAPACITY,
  BoundedAudioEventQueue,
  createPlayerAudioEvent,
  createWebAudioSoulsSynth,
  type WebAudioSoulsSynth,
  type WebAudioSoulsSynthOptions,
} from './audio-hooks.ts';

export {
  buildSlashRibbonMaterial,
  buildSparkParticleMaterial,
  getActiveSoulsPlayerVfxService,
  playerVfxPlugin,
  SOULS_PLAYER_VFX_GLOBAL_SYMBOL,
  SOULS_PLAYER_VFX_SERVICE_KEY,
  SoulsPlayerVfxServiceResource,
  type SoulsPlayerVfxPluginConfig,
  type SoulsPlayerVfxService,
  type SoulsPlayerVfxState,
} from './player-vfx-plugin.ts';
