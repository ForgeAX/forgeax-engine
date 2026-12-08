import {
  initBasisTranscoder,
  ktx2Bc5SourceMismatch,
  ktx2ColorSpace,
  ktx2IsNative,
  parseKtx2,
} from '@forgeax/engine-codec';
import { packMeshBin } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { NativeCookDraft } from '@forgeax/engine-pack/native-cooker';
import {
  ANIMATION_CLIP_SAMPLES_ARTIFACT,
  encodeAnimationClipSamples,
} from '@forgeax/engine-pack/runtime';
import {
  lowerPluginConfig,
  type PluginModuleReference,
  type ScriptablePackSceneComponent,
  validatePluginAssetSource,
} from '@forgeax/engine-pack/source';
import { externalizeSceneAsset } from '@forgeax/engine-scene';
import type {
  AnimationClip,
  AnimationGraph,
  AssetGuid as AssetGuidType,
  AssetHandle,
  AssetRef,
  AudioClipAsset,
  FontAsset,
  ImportedArtifactBody,
  MaterialAsset,
  MaterialTextureReference,
  MaterialTextureValue,
  MeshAsset,
  NavigationMeshAsset,
  ParticleEffectAsset,
  RenderPipelineAsset,
  Result,
  SamplerAsset,
  SceneAsset,
  SkeletonAsset,
  SubsurfaceProfileAsset,
  TerrainAsset,
  TextureAsset,
  TilesetAsset,
  VideoAsset,
} from '@forgeax/engine-types';
import {
  builtinAssetKinds,
  canonicalJson,
  deriveTextureLayout,
  err,
  ImportError,
  isMaterialTextureParameterType,
  MATERIAL_TEXTURE_SLOTS,
  ok,
  sha256,
  validateTextureGenerator,
  waterBodyReferenceLayout,
} from '@forgeax/engine-types';
import { encodeMeshDistanceFieldProduct } from './distance-field-cooker.js';
import { defined, errorMessage, isRecord, mergeUniqueRefs, parseAssetGuid } from './pack-value.js';
import {
  type AssetOutputInput,
  type AssetOutputProducer,
  AssetOutputProducerRegistry,
  type AssetOutputProduct,
} from './scriptable-pack.js';

/** Shared source/config lowering; the host alone resolves program locations. */
export function producePluginAsset(
  input: AssetOutputInput,
  resolveProgram: (module: PluginModuleReference) => {
    readonly program: string;
  } & Pick<AssetOutputProduct, 'sourceDependencies'>,
) {
  const source = validatePluginAssetSource(input.asset);
  if (!source.ok)
    return err(
      ImportError.internal(
        source.error.expected,
        {
          reason: `${input.sourceKey}: ${source.error.detail.path}: ${source.error.detail.reason}`,
        },
        source.error.hint,
      ),
    );
  const { program, sourceDependencies } = resolveProgram(source.value.module);
  const config =
    source.value.config === undefined ? undefined : lowerPluginConfig(source.value.config).unwrap();
  return ok({
    payload: { kind: 'plugin', program, ...defined({ config: config?.config }) },
    refs: (config?.refs ?? []).map((guid) => ({ guid, sourceField: { fieldName: 'config' } })),
    artifacts: {},
    ...defined({ sourceDependencies }),
  } satisfies AssetOutputProduct);
}

function producerError(input: AssetOutputInput, reason: unknown) {
  return err<ImportError>(
    ImportError.internal(
      `ScriptablePack ${input.asset.kind} output ${input.sourceKey} to satisfy its domain producer contract`,
      { reason: describeProducerFailure(reason) },
      'fix the generated Asset payload and rebuild the ScriptablePack',
    ),
  );
}

const MESH_BIN_FIX_HINT =
  'MeshAsset.vertices must match MeshAsset.attributes; after changing attributes (for example colour) rebuild vertices with withVertexColors(mesh, colors) or packInterleavedVertexAttributes';

/** Structured producer errors are plain objects: never let them print as [object Object]. */
function describeProducerFailure(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (reason !== null && typeof reason === 'object' && 'code' in reason) {
    const fields = reason as Record<string, unknown>;
    const parts = ['sourceKey', 'expected', 'actual', 'recovery'].flatMap((key) =>
      typeof fields[key] === 'string' ? [`${key}: ${fields[key]}`] : [],
    );
    const hint = typeof fields.hint === 'string' ? `; hint: ${fields.hint}` : '';
    const detail = fields.detail === undefined ? '' : `; detail: ${JSON.stringify(fields.detail)}`;
    const meshHint = fields.code === 'mesh-bin-payload-invalid' ? `; ${MESH_BIN_FIX_HINT}` : '';
    return `${String(fields.code)} (${parts.join('; ')}${hint}${meshHint}${detail})`;
  }
  return String(reason);
}

function formatGuid(value: AssetGuidType | string): string {
  return AssetGuid.format(parseAssetGuid(value));
}

function ref(guid: AssetGuidType | string, fieldName: string, arrayIndex?: number): AssetRef {
  return { guid: formatGuid(guid), sourceField: { fieldName, ...defined({ arrayIndex }) } };
}

function sourceRef(
  value: unknown,
  fieldName: string,
  message: string,
  arrayIndex?: number,
): AssetRef {
  if (typeof value === 'number') throw new TypeError(message);
  return ref(value as AssetGuidType | string, fieldName, arrayIndex);
}

const utf8 = (text: string) => new TextEncoder().encode(text);

function binaryBody(
  mediaType: string,
  name: string,
  data: Uint8Array | Uint8ClampedArray,
  version = '1',
): ImportedArtifactBody {
  return { mediaType, assetCodec: { name, version }, bytes: Uint8Array.from(data) };
}

function jsonProduct(
  payload: AssetOutputProduct['payload'],
  refs: AssetRef[] = [],
  source: unknown = payload,
): AssetOutputProduct {
  return {
    payload,
    refs,
    artifacts: {
      body: {
        mediaType: 'application/json',
        assetCodec: { name: 'forgeax-json', version: '1' },
        bytes: utf8(JSON.stringify(source)),
      },
    },
  };
}

function createSafeProducer(
  kind: AssetOutputProducer['kind'],
  version: string,
  product: (input: AssetOutputInput) => AssetOutputProduct | Promise<AssetOutputProduct>,
): AssetOutputProducer {
  return {
    kind,
    version,
    produce(input) {
      try {
        const result = product(input);
        return result instanceof Promise
          ? result.then(ok, (error: unknown) => producerError(input, error))
          : ok(result);
      } catch (error) {
        return producerError(input, error);
      }
    },
  };
}

function createCookedProducer(
  fallback: AssetOutputProducer,
  {
    shouldCook,
    missingCookersMessage,
    guidMismatchMessage,
    buildDraftInput,
    validatePayload,
  }: {
    readonly shouldCook: (input: AssetOutputInput) => boolean;
    readonly missingCookersMessage: string;
    readonly guidMismatchMessage: string;
    readonly buildDraftInput: (input: AssetOutputInput) => Record<string, unknown>;
    readonly validatePayload?: (payload: unknown) => void;
  },
): AssetOutputProducer {
  return {
    ...fallback,
    produce(input) {
      if (!shouldCook(input)) return fallback.produce(input);
      return (async () => {
        try {
          const draftInput = buildDraftInput(input);
          if (input.cookers === undefined) throw new TypeError(missingCookersMessage);
          const cooked = await input.cookers.runDraft(fallback.kind, draftInput);
          if (!cooked.ok) throw cooked.error;
          if (cooked.value.guid.toLowerCase() !== input.guid.toLowerCase())
            throw new TypeError(guidMismatchMessage);
          validatePayload?.(cooked.value.payload);
          const product = await fallback.produce({
            ...input,
            asset: cooked.value.payload as AssetOutputInput['asset'],
          });
          return product.ok
            ? ok({
                ...product.value,
                inputFingerprint: cooked.value.inputFingerprint,
                ...defined({ sourceDependencies: cooked.value.sourceDependencies }),
              })
            : product;
        } catch (error) {
          return producerError(input, error);
        }
      })();
    },
  };
}

function materialProduct(input: AssetOutputInput): AssetOutputProduct {
  if (input.asset.kind !== 'material') throw new TypeError('expected MaterialAsset');
  const material = input.asset as MaterialAsset;
  const requirePersistable = (value: unknown): void => {
    if (isRecord(value) && 'source' in value)
      throw new TypeError(
        'Pack material textures require source GUIDs; runtime render sources cannot be persisted',
      );
  };
  for (const parameter of material.parameters ?? []) requirePersistable(parameter.default);
  const refs: AssetRef[] = [];
  const addRef = (
    guid: AssetGuidType | string,
    sourceField: NonNullable<AssetRef['sourceField']>,
  ) => refs.push({ guid: formatGuid(guid), sourceField }) - 1;
  const addMaterialRef = (
    value: MaterialTextureReference | AssetHandle<'sampler'>,
    fieldName: string,
  ) => {
    if (typeof value === 'number')
      throw new TypeError('material texture references must be GUIDs, not runtime handles');
    return addRef(value, { componentName: '<material>', fieldName });
  };
  const textureFields = new Set<string>(
    material.parameters === undefined
      ? MATERIAL_TEXTURE_SLOTS
      : material.parameters
          .filter((p) => isMaterialTextureParameterType(p.type))
          .map((p) => p.name),
  );
  const parent =
    material.parent === undefined ? undefined : addRef(material.parent, { fieldName: 'parent' });
  const values: Record<string, unknown> = {};
  for (const fieldName of Object.keys(material.values ?? {}).sort()) {
    const value = material.values?.[fieldName];
    requirePersistable(value);
    if (typeof value === 'string' && textureFields.has(fieldName)) {
      values[fieldName] = { texture: addMaterialRef(value, fieldName) };
    } else if (isRecord(value) && 'texture' in value) {
      const texture = value as MaterialTextureValue & { texture: MaterialTextureReference };
      values[fieldName] = {
        ...texture,
        texture: addMaterialRef(texture.texture, fieldName),
        ...defined({
          sampler:
            texture.sampler === undefined
              ? undefined
              : addMaterialRef(texture.sampler, `${fieldName}.sampler`),
        }),
      };
    } else values[fieldName] = value;
  }
  if (material.subsurfaceProfile)
    addRef(material.subsurfaceProfile, { fieldName: 'subsurfaceProfile' });
  const { parent: _parent, values: _values, ...materialShape } = material;
  return {
    payload: {
      ...materialShape,
      ...defined({ parent, values: material.values === undefined ? undefined : values }),
    },
    refs,
    artifacts: {},
  };
}

function meshDataProduct(input: AssetOutputInput): AssetOutputProduct {
  if (input.asset.kind !== 'mesh') throw new TypeError('expected MeshAsset');
  const mesh = input.asset as MeshAsset;
  const materialRefs = mesh.materialSlots.flatMap((slot, i) =>
    slot?.defaultMaterial === undefined
      ? []
      : [
          sourceRef(
            slot.defaultMaterial,
            'materialSlots',
            'Pack Mesh material references require source GUIDs',
            i,
          ),
        ],
  );
  const lodRefs = (mesh.lods ?? []).map((lod, i) =>
    sourceRef(lod.mesh, 'lods', 'Pack Mesh LOD references require source GUIDs', i),
  );
  return { payload: mesh, refs: mergeUniqueRefs(materialRefs, lodRefs), artifacts: {} };
}

function meshProduct(input: AssetOutputInput): AssetOutputProduct {
  const prepared = meshDataProduct(input);
  const packed = packMeshBin(
    prepared.payload as MeshAsset,
    input.sourceKey,
    prepared.refs.map((reference) => reference.guid),
    'static-streams',
  );
  if (!packed.ok) throw packed.error;
  const data = packed.value;
  const version = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
  return {
    ...prepared,
    // One binary body owns geometry for both raster and CPU readers.
    payload: { kind: 'mesh' },
    artifacts: {
      body: {
        mediaType: 'application/x-forgeax-mesh',
        assetCodec: { name: 'mesh-binary', version: String(version) },
        bytes: data,
      },
    },
  };
}

function sceneProduct(
  input: AssetOutputInput,
  components: ReadonlyMap<string, Readonly<Record<string, string>>>,
): AssetOutputProduct {
  if (input.asset.kind !== 'scene') throw new TypeError('expected SceneAsset');
  const externalized = externalizeSceneAsset(input.asset as SceneAsset, (componentName) => {
    const schema = components.get(componentName);
    if (schema === undefined) {
      throw new TypeError(
        `ScriptablePack scene component ${componentName} is missing from sceneComponents`,
      );
    }
    return schema;
  });
  if (!externalized.ok) throw new TypeError(`scene field ${externalized.error.field} is invalid`);
  return {
    payload: { kind: 'scene', ...externalized.value.payload },
    refs: externalized.value.refs,
    artifacts: {},
  };
}

function containsAssetGuid(value: unknown): boolean {
  if (typeof value === 'string') return AssetGuid.parse(value).ok;
  if (Array.isArray(value)) return value.some(containsAssetGuid);
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value as Record<string, unknown>).some(containsAssetGuid)
  );
}

/**
 * Direct v3 scenes migrated from Pack v2 already carry runtime ref indices in
 * their component payload. There is no component-schema authority in a JSON
 * direct entry, so preserve that transport shape and let the entry's explicit
 * refs provide the closure. A GUID-bearing scene is still sent through the
 * schema-backed producer and therefore fails closed when no schema is present.
 */
function preExternalizedSceneProduct(input: AssetOutputInput): AssetOutputProduct {
  if (input.asset.kind !== 'scene') throw new TypeError('expected SceneAsset');
  if (containsAssetGuid(input.asset))
    throw new TypeError('direct scene payload must use explicit refs with runtime indices');
  return { payload: { ...(input.asset as SceneAsset), kind: 'scene' }, refs: [], artifacts: {} };
}

function encodedBc5Product(texture: TextureAsset): AssetOutputProduct {
  const { shape, mips } = texture;
  const mismatch =
    texture.format !== 'bc5-rg-unorm' ||
    texture.colorSpace !== 'linear' ||
    shape.viewDimension !== '2d' ||
    mips.kind === 'generate'
      ? 'a linear 2D bc5-rg-unorm texture with an authored mip chain'
      : ktx2Bc5SourceMismatch(texture.data, {
          width: shape.extent.width,
          height: shape.extent.height,
          levelCount: mips.kind === 'packed' ? mips.levelCount : 1,
        });
  if (mismatch !== undefined)
    throw new TypeError(`KTX2 texture output is not admitted: ${mismatch}`);
  return {
    payload: texture,
    refs: [],
    artifacts: { body: { mediaType: 'image/ktx2', bytes: Uint8Array.from(texture.data) } },
  };
}

const BASIS_COLOR_MODELS = { etc1s: 163, 'uastc-ldr': 166, 'uastc-hdr': 167 } as const;

function portableKtx2Metadata(texture: TextureAsset) {
  if (texture.shape.viewDimension !== '2d' || texture.mips.kind === 'generate')
    throw new TypeError('Basis KTX2 requires a 2D source with an authored mip chain');
  const parsed = parseKtx2(texture.data);
  if (!parsed.ok) throw new TypeError(`Invalid Basis KTX2 container: ${parsed.error.code}`);
  const { header, dfd } = parsed.value;
  const levels = texture.mips.kind === 'packed' ? texture.mips.levelCount : 1;
  const { width, height } = texture.shape.extent;
  if (
    ktx2IsNative(parsed.value) ||
    header.pixelDepth !== 0 ||
    header.layerCount > 1 ||
    header.faceCount !== 1 ||
    header.pixelWidth !== width ||
    header.pixelHeight !== height ||
    Math.max(1, header.levelCount) !== levels ||
    ktx2ColorSpace(parsed.value) !== texture.colorSpace
  )
    throw new TypeError(
      'Basis KTX2 shape, mip count and transfer function must match source metadata',
    );
  return { width, height, levels, colorModel: dfd?.colorModel };
}

/** Preserve portable source bytes; inspect the container without transcoding or encoding. */
async function portableKtx2Product(texture: TextureAsset): Promise<AssetOutputProduct> {
  const { width, height, levels, colorModel } = portableKtx2Metadata(texture);
  const module = await initBasisTranscoder();
  const file = new module.KTX2File(texture.data);
  try {
    if (
      !file.isValid() ||
      file.getWidth() !== width ||
      file.getHeight() !== height ||
      file.getLevels() !== levels
    )
      throw new TypeError('Basis KTX2 source failed transcoder inspection');
    const profile = file.isETC1S()
      ? 'etc1s'
      : file.isHDR() || file.isHDR4x4()
        ? 'uastc-hdr'
        : file.isUASTC_LDR_4x4()
          ? 'uastc-ldr'
          : undefined;
    if (profile === undefined || colorModel !== BASIS_COLOR_MODELS[profile])
      throw new TypeError('Basis KTX2 profile must match its DFD color model');
    const format =
      profile === 'uastc-hdr'
        ? 'rgba16float'
        : texture.colorSpace === 'srgb'
          ? 'rgba8unorm-srgb'
          : 'rgba8unorm';
    if (texture.format !== format || (profile === 'uastc-hdr' && texture.colorSpace !== 'linear'))
      throw new TypeError(
        'Basis KTX2 profile and color space must match the declared source format',
      );
    return {
      payload: texture,
      refs: [],
      artifacts: {
        body: {
          mediaType: 'image/ktx2',
          assetCodec: { name: 'basis', container: 'ktx2', profile, version: '1' },
          bytes: Uint8Array.from(texture.data),
        },
      },
    };
  } finally {
    file.close();
    file.delete();
  }
}

function textureProduct(input: AssetOutputInput): AssetOutputProduct | Promise<AssetOutputProduct> {
  if (input.asset.kind !== 'texture') throw new TypeError('expected TextureAsset');
  const texture = input.asset as TextureAsset;
  if (texture.encoding === 'ktx2') {
    return texture.format === 'bc5-rg-unorm'
      ? encodedBc5Product(texture)
      : portableKtx2Product(texture);
  }
  const layout = deriveTextureLayout({
    shape: texture.shape,
    format: texture.format,
    mips: texture.mips,
    actualByteLength: texture.data.byteLength,
    order: 'mip-major,image-major,row-major',
  });
  if (!layout.ok) {
    const { expectedBytes = texture.data.byteLength, actualBytes = texture.data.byteLength } =
      layout.error.code === 'texture-packing-invalid' ? layout.error.detail : {};
    throw new TypeError(
      `texture data is not canonical: expected ${expectedBytes} bytes, got ${actualBytes}`,
    );
  }
  return {
    payload: texture,
    refs: [],
    artifacts: {
      body: binaryBody(
        texture.format === 'r8unorm'
          ? 'application/x-forgeax-r8'
          : `application/x-forgeax-${texture.format}`,
        texture.format,
        texture.data,
      ),
    },
  };
}

function gpuTextureProduct(input: AssetOutputInput): AssetOutputProduct {
  if (input.asset.kind !== 'gpu-texture') throw new TypeError('expected GpuTextureAsset');
  const { source } = input.asset;
  if ('data' in input.asset || 'encoding' in input.asset)
    throw new TypeError('GPU texture assets cannot contain CPU pixels');
  if (source.kind !== 'generated' || typeof source.output !== 'string')
    throw new TypeError('expected a named generator output');
  parseAssetGuid(source.generator);
  return {
    payload: { kind: 'gpu-texture', source },
    refs: [{ guid: source.generator }],
    artifacts: {},
  };
}

function audioProduct(audio: AudioClipAsset): AssetOutputProduct {
  if (audio.stream)
    throw new Error(
      'stream audio is source/Meta-owned; runtime locators cannot be serialized as authored Pack bytes',
    );
  return {
    payload: { kind: audio.kind, sourceKey: audio.sourceKey, mediaType: audio.mediaType },
    refs: [],
    artifacts: {
      source: {
        mediaType: audio.mediaType,
        assetCodec: { name: 'browser-audio', version: '1' },
        bytes: audio.bytes.slice(),
      },
    },
  };
}

function fontProduct(font: FontAsset): AssetOutputProduct {
  const msg = 'Font Pack output requires source GUIDs, not runtime asset handles';
  const atlas = sourceRef(font.atlas, 'atlas', msg);
  const sampler = sourceRef(font.sampler, 'sampler', msg);
  return jsonProduct(
    {
      kind: font.kind,
      glyphs: font.glyphs,
      common: font.common,
      atlasGuid: atlas.guid,
      samplerGuid: sampler.guid,
    },
    [atlas, sampler],
    font,
  );
}

function terrainProduct(terrain: TerrainAsset): AssetOutputProduct {
  const dependencies = new Set<string | AssetHandle>([
    ...terrain.grids,
    ...(terrain.weightDetail === undefined ? [] : [terrain.weightDetail.texture]),
    ...terrain.layers.flatMap((l) =>
      l.blend === 'height' ? [l.material, l.height] : [l.material],
    ),
    ...terrain.sections.flatMap((s) => [s.heightTexture, s.weightTexture, s.material]),
  ]);
  const refs = [...dependencies].map((guid) => {
    if (typeof guid !== 'string')
      throw new TypeError('Pack terrain outputs require source GUIDs, not runtime handles');
    return ref(guid, 'terrain');
  });
  return jsonProduct(terrain, refs, {
    ...terrain,
    heights: Array.from(terrain.heights),
    weights: Array.from(terrain.weights),
  });
}

function tilesetProduct(tileset: TilesetAsset): AssetOutputProduct {
  const refs = tileset.atlases.map((atlas, i) =>
    sourceRef(
      atlas,
      'atlases',
      'Pack Tileset atlases require source GUIDs; runtime handles cannot be persisted',
      i,
    ),
  );
  return jsonProduct({ ...tileset, atlases: refs.map((_, i) => i) }, refs, tileset);
}

function videoProduct(video: VideoAsset): AssetOutputProduct {
  try {
    const url = new URL(video.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new Error('unsupported URL scheme');
  } catch (error) {
    throw new TypeError(`video URL is invalid: ${errorMessage(error)}`);
  }
  return { payload: video, refs: [], artifacts: {} };
}

function animationClipProduct(clip: AnimationClip): AssetOutputProduct {
  const refs: AssetRef[] = [];
  for (const [index, key] of (clip.events ?? []).entries()) {
    if (key.action.kind === 'method' || key.action.clip === null) continue;
    refs.push(ref(parseAssetGuid(key.action.clip), 'events', index));
  }
  const samples = encodeAnimationClipSamples(clip as unknown as Record<string, unknown>);
  // Pack projection replaces the inline arrays with windows into this artifact.
  return {
    payload: clip,
    refs,
    artifacts:
      samples === undefined
        ? {}
        : {
            [ANIMATION_CLIP_SAMPLES_ARTIFACT]: {
              mediaType: 'application/octet-stream',
              bytes: samples.bytes,
            },
          },
  };
}

function animationGraphProduct(graph: AnimationGraph): AssetOutputProduct {
  const refs: AssetRef[] = [];
  const nodes = graph.nodes.map((node, index) => {
    if (node.type !== 'clip') return node;
    if (typeof node.clip !== 'string')
      throw new TypeError(
        'Pack animation graphs require source GUIDs; resolve runtime clip references before persistence',
      );
    return { ...node, clip: refs.push(ref(parseAssetGuid(node.clip), 'nodes', index)) - 1 };
  });
  return jsonProduct({ kind: graph.kind, root: graph.root, nodes }, refs, graph);
}

function ordinaryPodProduct(input: AssetOutputInput): AssetOutputProduct {
  const asset = input.asset;
  switch (asset.kind) {
    case 'cloth':
    case 'soft-body':
      return {
        payload: asset,
        refs: [ref(parseAssetGuid(asset.meshGuid), 'meshGuid')],
        artifacts: {},
      };
    case 'plugin':
      throw new TypeError('plugin definitions require the plugin output producer');
    case 'texture':
      return textureProduct(input) as AssetOutputProduct;
    case 'equirect':
      return {
        payload: asset,
        refs: [],
        artifacts: { body: binaryBody('image/raw', 'raw-image', asset.data) },
      };
    case 'font':
      return fontProduct(asset);
    case 'terrain':
      return terrainProduct(asset);
    case 'tileset':
      return tilesetProduct(asset);
    case 'video':
      return videoProduct(asset);
    case 'skin':
      return jsonProduct(asset, [ref(parseAssetGuid(asset.skeletonGuid), 'skeletonGuid')]);
    case 'animation-clip':
      return animationClipProduct(asset);
    case 'animation-graph':
      return animationGraphProduct(asset);
    case 'audio':
      return audioProduct(asset);
    case 'particle-effect':
      return particleEffectProduct(input);
    case 'ies-profile':
      return {
        payload: asset,
        refs: [],
        artifacts: {
          body: binaryBody('application/octet-stream', 'forgeax-ies-profile', asset.data),
        },
      };
    case 'water-body':
    case 'water-zone':
    case 'water-wave-set':
    case 'water-brush-recipe':
    case 'water-simulation-recipe':
    case 'gpu-texture':
    case 'texture-generator':
    case 'material':
    case 'mesh':
    case 'scene':
      throw new TypeError(`ordinary producer received already-owned ${asset.kind} asset`);
    default: {
      const pod = asset satisfies
        | SamplerAsset
        | SkeletonAsset
        | RenderPipelineAsset
        | SubsurfaceProfileAsset
        | NavigationMeshAsset;
      return jsonProduct(pod);
    }
  }
}

export type WaterReferenceEntry = readonly [
  guid: string,
  expectedKind: string,
  field: string,
  arrayIndex?: number,
];

function collectSimulationWaterReferences(
  value: Record<string, unknown>,
  add: (guid: unknown, expectedKind: string, field: string, index?: number) => void,
  addArray: (guids: unknown, expectedKind: string, field: string) => void,
  runtimeOnly: boolean,
): void {
  addArray(value.materialGuids, 'material', 'materialGuids');
  addArray(value.textureGuids, 'texture', 'textureGuids');
  if (runtimeOnly && value.system === 'fluid-simulation')
    add(value.impulseNoiseGuid, 'texture', 'impulseNoiseGuid');
  if (runtimeOnly && value.system !== 'water-advanced') return;
  const { shallowStageConfig, riverBakeConfig, oceanPatchConfig } = value;
  if (isRecord(shallowStageConfig))
    addArray(shallowStageConfig.materialGuids, 'material', 'shallowStageConfig.materialGuids');
  if (isRecord(riverBakeConfig))
    add(riverBakeConfig.sourceBodyGuid, 'water-body', 'riverBakeConfig.sourceBodyGuid');
  if (
    isRecord(oceanPatchConfig) &&
    (!runtimeOnly || oceanPatchConfig.algorithm === 'ocean-spectrum-fft/2')
  )
    add(oceanPatchConfig.noiseTextureGuid, 'texture', 'oceanPatchConfig.noiseTextureGuid');
}

/** Shared water asset reference walker used by both reference-kind validation and output production. */
export function collectWaterReferences(
  asset: unknown,
  runtimeOnly = false,
): readonly WaterReferenceEntry[] {
  if (!isRecord(asset)) return [];
  const entries: WaterReferenceEntry[] = [];
  const add = (guid: unknown, kind: string, field: string, index?: number) => {
    if (typeof guid === 'string')
      entries.push(index === undefined ? [guid, kind, field] : [guid, kind, field, index]);
  };
  const addArray = (guids: unknown, kind: string, field: string) => {
    if (Array.isArray(guids))
      for (const [index, guid] of guids.entries()) add(guid, kind, field, index);
  };
  if (asset.kind === 'water-body') {
    for (const [field, kind] of waterBodyReferenceLayout().registry) {
      if (field === 'riverSegmentMeshGuids') addArray(asset[field], kind, field);
      else if (field === 'collision.meshGuid')
        add(isRecord(asset.collision) ? asset.collision.meshGuid : undefined, kind, field);
      else add(asset[field], kind, field);
    }
  } else if (asset.kind === 'water-zone') {
    add(asset.farMaterialGuid, 'material', 'farMaterialGuid');
  } else if (asset.kind === 'water-brush-recipe') {
    add(asset.baseTerrainGuid, 'terrain', 'baseTerrainGuid');
    addArray(asset.sourceBodyGuids, 'water-body', 'sourceBodyGuids');
    addArray(asset.curves, 'texture', 'curves');
    addArray(asset.textures, 'texture', 'textures');
  } else if (asset.kind === 'water-simulation-recipe') {
    collectSimulationWaterReferences(asset, add, addArray, runtimeOnly);
  }
  return entries;
}

async function waterProduct(asset: AssetOutputInput['asset']): Promise<AssetOutputProduct> {
  const { cookWaterAsset, validateWaterRuntimeAsset } = await import('@forgeax/engine-water');
  const runtime = validateWaterRuntimeAsset(asset);
  const valid = runtime.ok ? runtime : cookWaterAsset(asset);
  if (!valid.ok) throw new TypeError(valid.error.expected);
  const admitted = valid.value;
  const refs = collectWaterReferences(admitted, true).map(([guid, , field, index]) =>
    ref(guid, field, index),
  );
  return jsonProduct(admitted, refs);
}

export const materialAssetOutputProducer = createSafeProducer(
  'material',
  'material-pack/2',
  materialProduct,
);

/** Native cookers produce GUIDs; the material output producer owns the persisted references. */
export async function projectNativeMaterial(
  guid: string,
  sourceKey: string,
  draft: NativeCookDraft,
  retainedRefs?: readonly AssetRef[],
): Promise<
  Result<AssetOutputProduct, ImportError | { expected: string; actualGuid?: string; ref?: string }>
> {
  if (draft.guid.toLowerCase() !== guid.toLowerCase())
    return err({ expected: 'the cooker to preserve the material GUID', actualGuid: draft.guid });
  const asset = draft.payload;
  if (!isRecord(asset) || asset.kind !== 'material')
    return err({ expected: 'the cooker to return a material payload' });
  const projected = await materialAssetOutputProducer.produce({
    guid,
    sourceKey,
    asset: asset as unknown as MaterialAsset,
  });
  if (!projected.ok) return projected;
  const extra: AssetRef[] = [];
  for (const entry of [...(retainedRefs ?? []), ...draft.refs.map((id) => ({ guid: id }))]) {
    const parsed = AssetGuid.parse(entry.guid);
    if (!parsed.ok)
      return err({
        expected: 'the cooker refs to contain valid AssetGuid values',
        ref: entry.guid,
      });
    extra.push(retainedRefs === undefined ? { guid: AssetGuid.format(parsed.value) } : entry);
  }
  return ok({ ...projected.value, refs: mergeUniqueRefs(projected.value.refs, extra) });
}

export const meshAssetDataProducer = meshProducer('mesh-data/2', meshDataProduct);
export const meshAssetOutputProducer = meshProducer('mesh-binary/8', meshProduct);
export const textureAssetOutputProducer = createSafeProducer(
  'texture',
  'texture-pack/3',
  textureProduct,
);

export function createSceneAssetOutputProducer(
  sceneComponents: readonly ScriptablePackSceneComponent[] = [],
): AssetOutputProducer {
  const schemas = new Map(
    sceneComponents.map((component) => [component.name, component.fields] as const),
  );
  return createSafeProducer('scene', 'scene-pack/4', (input) => sceneProduct(input, schemas));
}

export function createPreExternalizedSceneAssetOutputProducer(): AssetOutputProducer {
  return createSafeProducer('scene', 'scene-pack/4', preExternalizedSceneProduct);
}

export function createAssetOutputProducerRegistry(
  sceneComponents: readonly ScriptablePackSceneComponent[] = [],
): AssetOutputProducerRegistry {
  const registry = new AssetOutputProducerRegistry();
  for (const producer of [
    materialAssetOutputProducer,
    meshAssetOutputProducer,
    textureAssetOutputProducer,
    createSafeProducer('gpu-texture', 'gpu-texture/1', gpuTextureProduct),
    createSceneAssetOutputProducer(sceneComponents),
    createCookedProducer(
      createSafeProducer('particle-effect', 'particle-effect/4', ordinaryPodProduct),
      {
        shouldCook: (input) => input.asset.kind === 'particle-effect' && 'source' in input.asset,
        missingCookersMessage: 'Particle authoring output requires the native build host',
        guidMismatchMessage: 'Particle Native Cook must preserve the derived AssetGuid',
        buildDraftInput: (input) => {
          if (Object.keys(input.asset).some((key) => key !== 'kind' && key !== 'source'))
            throw new TypeError('Particle authoring output requires only kind and source');
          return { guid: input.guid, source: (input.asset as { source: unknown }).source };
        },
        validatePayload: (payload) => {
          if ((payload as ParticleEffectAsset | undefined)?.kind !== 'particle-effect')
            throw new TypeError('Particle Native Cook must return a particle-effect payload');
        },
      },
    ),
    createCookedProducer(
      createSafeProducer('texture-generator', 'texture-generator/1', textureGeneratorProduct),
      {
        shouldCook: (input) =>
          input.asset.kind === 'texture-generator' && input.asset.programs === undefined,
        missingCookersMessage:
          'GPU generator shader programs require build-time preparation; reuse a prepared generator for runtime changes',
        guidMismatchMessage: 'Generator Cook must preserve its derived GUID',
        buildDraftInput: (input) => ({ guid: input.guid, source: input.asset }),
      },
    ),
  ])
    registry.register(producer);
  for (const kind of builtinAssetKinds()) {
    if (kind === 'plugin' || registry.get(kind)) continue;
    registry.register(
      kind.startsWith('water-')
        ? createSafeProducer(kind, 'water-runtime/2', (input) => waterProduct(input.asset))
        : createSafeProducer(
            kind,
            kind === 'animation-clip' ? 'animation-clip/3' : 'ordinary-pod/1',
            ordinaryPodProduct,
          ),
    );
  }
  return registry;
}

/** The complete Mesh product, unlike the geometry-only binary encoder, carries derived data. */
function meshProducer(
  version: string,
  produceGeometry: (input: AssetOutputInput) => AssetOutputProduct,
): AssetOutputProducer {
  return createSafeProducer('mesh', version, (input) => {
    if (input.asset.kind !== 'mesh' || input.asset.distanceField === undefined)
      return produceGeometry(input);
    const sourceMesh = input.asset;
    return encodeMeshDistanceFieldProduct(sourceMesh).then((attached) => {
      const { distanceField: _, ...mesh } = sourceMesh;
      const product = produceGeometry({ ...input, asset: mesh });
      return {
        ...product,
        payload: {
          ...product.payload,
          ...(attached === undefined ? {} : { distanceField: attached.payload }),
        },
        artifacts: { ...product.artifacts, ...attached?.artifacts },
      };
    });
  });
}

function textureGeneratorProduct(input: AssetOutputInput): AssetOutputProduct {
  const generator = validateTextureGenerator(input.asset, true).unwrap();
  const { programs, ...payload } = generator;
  return {
    payload: payload as typeof generator,
    refs: [...new Set(Object.values(generator.inputs))].map((guid) => ({ guid })),
    artifacts: {
      programs: {
        mediaType: 'application/json',
        assetCodec: { name: 'forgeax-texture-generator-programs', version: '1' },
        bytes: utf8(canonicalJson(programs)),
      },
    },
  };
}

function particleEffectProduct(input: AssetOutputInput): AssetOutputProduct {
  const effect = input.asset as ParticleEffectAsset;
  const programBytes = utf8(
    canonicalJson({ format: effect.program.format, emitters: effect.program.emitters }),
  );
  const fingerprint = `sha256:${sha256(programBytes)}`;
  const program = { ...effect.program, fingerprint };
  const refs = new Set<string>();
  for (const emitter of program.emitters) {
    for (const field of emitter.forceFields ?? []) {
      if (field.kind !== 'vector') continue;
      if (typeof field.texture === 'number')
        throw new TypeError('Pack vector fields require source texture GUIDs');
      refs.add(formatGuid(field.texture));
    }
    for (const renderer of emitter.renderers) {
      if (!('material' in renderer) || typeof renderer.material !== 'string')
        throw new Error(`Particle emitter '${emitter.id}' requires a renderer Material GUID`);
      refs.add(formatGuid(renderer.material));
      if (!('kind' in renderer) || renderer.kind !== 'mesh') continue;
      const mesh = 'mesh' in renderer ? renderer.mesh : undefined;
      if (typeof mesh === 'string') refs.add(formatGuid(mesh));
      else if (!isRecord(mesh) || mesh.source !== 'player' || Object.keys(mesh).length !== 1)
        throw new Error(
          `Particle emitter '${emitter.id}' requires a renderer Mesh GUID or Player source`,
        );
    }
  }
  return {
    payload: { ...effect, programFingerprint: fingerprint, program },
    refs: [...refs].sort().map((guid) => ({ guid })),
    artifacts: {
      'particle-effect/program.json': {
        mediaType: 'application/json',
        assetCodec: { name: 'forgeax-vfx-program', version: effect.program.format },
        bytes: programBytes,
      },
    },
  };
}
