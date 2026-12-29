import type {
  Asset,
  AssetGuid as AssetGuidBrand,
  Result,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { validateTextureGenerator } from '@forgeax/engine-types';
import { AssetGuid, isValidPackSourceKey, type PackageId } from './guid.js';
import { type PackOutput, SCRIPTABLE_PACK_ASSET_KINDS } from './pack-authoring.js';

export * from './asset-extension-registry.js';
/**
 * Build-time Pack vocabulary shared by the source loader and output
 * producers. ScriptablePack and Pack authoring definitions live in the shared
 * Pack authoring implementation; this facade is the browser-safe source entry.
 */
export * from './guid.js';
export * from './pack-authoring.js';
export * from './pack-generation-registry.js';
export * from './pack-parameter-bindings.js';
export * from './plugin-asset.js';

export const SCRIPTABLE_PACK_CAPABILITY_MANIFEST = {
  assetKinds: SCRIPTABLE_PACK_ASSET_KINDS,
  durablePayload: true,
  refs: true,
  artifacts: true,
  hostCapabilities: ['audio-install', 'video-play', 'particle-execute'] as const,
} as const;

export interface ScriptablePackSceneComponentInput {
  readonly name: string;
  readonly fields: Readonly<Record<string, string | { readonly type: string }>>;
}

export interface ScriptablePackSceneComponent {
  readonly name: string;
  readonly fields: Readonly<Record<string, string>>;
}

function sceneComponentFieldType(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const type = (value as { readonly type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

export function projectScriptablePackSceneComponents(
  components: readonly ScriptablePackSceneComponentInput[] | undefined,
): readonly ScriptablePackSceneComponent[] {
  return (components ?? []).map((component) => ({
    name: component.name,
    fields: Object.fromEntries(
      Object.entries(component.fields).map(([fieldName, field]) => [
        fieldName,
        sceneComponentFieldType(field) as string,
      ]),
    ),
  }));
}

/** Source closure evidence used to fence one isolated build generation. */
export interface ScriptablePackSourceClosureEntry {
  readonly path: string;
  readonly digest: string;
}

/** AssetReader is intentionally a small, realm-neutral source boundary. */
export interface AssetReader {
  readByGuid<TAsset extends PackOutput = Asset>(
    guid: AssetGuidBrand,
  ): Promise<Result<TAsset, ScriptablePackReadError>>;
}

export interface ScriptablePackReadError {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: unknown;
}

/** Expand declarations only. Renderer generates all pixels on the consuming device. */
export function gpuTextureOutputs(
  packageId: PackageId,
  name: string,
  recipe: Omit<TextureGeneratorAsset, 'kind'>,
): Readonly<Record<string, Asset>> {
  const key = `generator/${name}`;
  if (!isValidPackSourceKey(key))
    throw new TypeError('GPU texture output name must be a valid Pack source key');
  const generator: TextureGeneratorAsset = { kind: 'texture-generator', ...recipe };
  validateTextureGenerator(generator).unwrap();
  const guid = AssetGuid.format(AssetGuid.derive(packageId, key));
  return Object.fromEntries([
    [key, generator],
    ...Object.entries(recipe.outputs).map(([output, descriptor]) => [
      `gpu-texture/${name}/${output}`,
      {
        kind: 'gpu-texture',
        ...descriptor,
        source: { kind: 'generated', generator: guid, output },
      },
    ]),
  ]) as Readonly<Record<string, Asset>>;
}
export * from './pack-authoring-draft.js';

import { attachPackPluginDescriptor } from './plugin-descriptor.js';

/** Descriptor plugin for authoring-time Scriptable Pack source compilation. */
export function packSourceCompilerPlugin() {
  return attachPackPluginDescriptor(
    {
      id: 'forgeax.pack.source-compiler',
      displayName: 'Pack Source Compiler',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary: 'Authoring-time Scriptable Pack vocabulary and source compilation.',
    },
    {
      name: 'pack-source-compiler',
      apply() {
        // Source-authoring contract only; zero runtime work.
      },
    },
  );
}
