import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import type { AssetGuid as AssetGuidBytes } from '@forgeax/engine-types';
import type { ContentCloudPresetName } from './clouds.js';

function packageId(text: string): PackageId {
  const parsed = PackageId.parse(text);
  if (!parsed.ok) throw new TypeError(`Engine Content package id is invalid: ${text}`);
  return parsed.value;
}

/**
 * Fixed Pack namespaces of the base Engine Content library; GUIDs derive from
 * these and source keys. Water namespaces live in `@forgeax/engine-water/content`.
 */
export const CONTENT_PACKAGE_IDS = Object.freeze({
  meshes: packageId('019fc0e7-1000-7000-8000-000000000001'),
  textures: packageId('019fc0e7-1000-7000-8000-000000000002'),
  materials: packageId('019fc0e7-1000-7000-8000-000000000003'),
  sounds: packageId('019fc0e7-1000-7000-8000-000000000008'),
  clouds: packageId('019fc0e7-1000-7000-8000-000000000009'),
});

/** Unit primitives, each fitting the [-0.5, 0.5] cube unless its name says otherwise. */
export const CONTENT_MESH_NAMES = [
  'cube',
  'sphere',
  'cylinder',
  'cone',
  'torus',
  'capsule',
  'plane',
  'quad',
  'nine-slice-quad',
  'triangle',
] as const;

export type ContentMeshName = (typeof CONTENT_MESH_NAMES)[number];

/** Short synthesized starter sounds; `step-1..3` are variants for one footstep cue. */
export const CONTENT_SOUND_NAMES = [
  'jump',
  'land',
  'step-1',
  'step-2',
  'step-3',
  'pickup',
  'confirm',
  'cancel',
  'hit',
  'error',
] as const;
export type ContentSoundName = (typeof CONTENT_SOUND_NAMES)[number];

export const CONTENT_SOURCE_KEYS = Object.freeze({
  mesh: (name: ContentMeshName) => `mesh/${name}`,
  checkerTexture: 'texture/checker',
  checkerSampler: 'sampler/checker',
  defaultMaterial: 'material/default',
  sound: (name: ContentSoundName) => `sound/${name}`,
  cloudMaterial: 'cloud/simple',
  cloudPreset: (name: ContentCloudPresetName) => `cloud/${name}`,
});

export function contentGuid(packageIdValue: PackageId, sourceKey: string): AssetGuidBytes {
  return AssetGuid.derive(packageIdValue, sourceKey) as AssetGuidBytes;
}
