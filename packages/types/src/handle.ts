import type { Asset } from './index';

/** Phantom-branded Handle: a `number` carrying two type tags. */
export type Handle<T extends string, M extends 'unique' | 'shared'> = number & {
  readonly __handle: { readonly target: T; readonly mode: M };
};

/** Convenience alias - unique-mode handle for asset target `T`. */
export type UniqueHandle<T extends string> = Handle<T, 'unique'>;

/** Convenience alias - shared-mode handle for asset target `T`. */
export type SharedHandle<T extends string> = Handle<T, 'shared'>;

/** Asset.kind tag map - 13-member closed map keying each Asset variant `kind` literal to its TS type name string literal). */
export interface AssetTagMap {
  plugin: 'PluginAsset';
  mesh: 'MeshAsset';
  terrain: 'TerrainAsset';
  'navigation-mesh': 'NavigationMeshAsset';
  world: 'WorldAsset';
  texture: 'TextureAsset';
  equirect: 'EquirectAsset';
  sampler: 'SamplerAsset';
  material: 'MaterialAsset';
  scene: 'SceneAsset';
  audio: 'AudioClipAsset';
  cloth: 'ClothAsset';
  flesh: 'FleshAsset';
  skin: 'SkinAsset';
  skeleton: 'SkeletonAsset';
  'animation-clip': 'AnimationClip';
  'animation-graph': 'AnimationGraph';
  font: 'FontAsset';
  'render-pipeline': 'RenderPipelineAsset';
  tileset: 'TilesetAsset';
  video: 'VideoAsset';
  'particle-effect': 'ParticleEffectAsset';
  'subsurface-profile': 'SubsurfaceProfileAsset';
  'ies-profile': 'IesProfileAsset';
}

/** Distributive conditional - maps an Asset variant TS type to its brand `target` tag string literal). */
export type TagOf<T extends Asset> = T extends { kind: infer K }
  ? K extends keyof AssetTagMap
    ? AssetTagMap[K]
    : never
  : never;

/** Construct a `Handle<T, 'unique'>` from a raw u32. */
export function toUnique<T extends string>(raw: number): Handle<T, 'unique'> {
  return raw as Handle<T, 'unique'>;
}

/** Construct a `Handle<T, 'shared'>` from a raw u32. */
export function toShared<T extends string>(raw: number): Handle<T, 'shared'> {
  return raw as Handle<T, 'shared'>;
}

/** Remove the `Handle<T, M>` brand and recover the raw u32 carried inside. */
export function unwrapHandle<T extends string, M extends 'unique' | 'shared'>(
  h: Handle<T, M>,
): number {
  return h;
}

/** Maximum slot index (2^24 - 1 = 16_777_215). */
export const MAX_SLOT = (1 << 24) - 1;

/** Maximum generation value (2^8 - 1 = 255). */
export const MAX_GEN = 0xff;

/** Pack (slot, gen) into a u32 handle. */
export function pack(slot: number, gen: number): number {
  return (((gen & 0xff) << 24) | (slot & 0xffffff)) >>> 0;
}

/** Extract the low 24 bits (slot) from a packed u32 handle. */
export function unpackSlot(v: number): number {
  return v & 0xffffff;
}

/** Extract the high 8 bits (generation) from a packed u32 handle. */
export function unpackGen(v: number): number {
  return (v >>> 24) & 0xff;
}

export function isRetiredSlot(gen: number): boolean {
  return gen > MAX_GEN;
}

/** Extract the slot (low 24 bits) from a branded Handle. */
export function handleSlot<T extends string, M extends 'unique' | 'shared'>(
  h: Handle<T, M>,
): number {
  return unpackSlot(h as unknown as number);
}

/** Extract the generation (high 8 bits) from a branded Handle. */
export function handleGeneration<T extends string, M extends 'unique' | 'shared'>(
  h: Handle<T, M>,
): number {
  return unpackGen(h as unknown as number);
}
