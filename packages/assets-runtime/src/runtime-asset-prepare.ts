import { interleavedMesh, prepareMeshData } from '@forgeax/engine-geometry';
import { prepareRuntimeTexture } from '@forgeax/engine-image';
import {
  type AnimationGraph,
  type Asset,
  AssetError,
  type AssetErrorCode,
  type AssetHandle,
  type AssetReferenceOwner,
  err,
  type FontAsset,
  type GlyphMetric,
  isMaterialTextureParameterType,
  type MaterialAsset,
  type MaterialError,
  type MaterialValue,
  materialGuidText,
  ok,
  type RenderTextureSourceToken,
  type Result,
  resolveMaterialAsset,
  selectMaterialStaticContract,
  type TilesetAsset,
  validateTextureGenerator,
} from '@forgeax/engine-types';
import { copyAssetData } from './internal/asset-data';
import { prepareGpuTextureAsset } from './loaders/contributions.js';
import { prepareAssetPayload } from './prepare-payload';

const fail = (code: AssetErrorCode, expected: string, hint: string): Result<never, AssetError> =>
  err(new AssetError({ code, expected, hint }));

/** Source inheritance is resolved once, before content enters the runtime owner. */
const RUNTIME_PHYSICAL_SWITCH_GROUPS: readonly (readonly [
  'clearcoat' | 'anisotropy' | 'sheen' | 'diffuseTransmission' | 'iridescence',
  readonly string[],
])[] = [
  [
    'clearcoat',
    [
      'clearcoat',
      'clearcoatRoughness',
      'clearcoatNormalScale',
      'clearcoatTexture',
      'clearcoatRoughnessTexture',
      'clearcoatNormalTexture',
    ],
  ],
  ['anisotropy', ['anisotropyStrength', 'anisotropyRotation', 'anisotropyTexture']],
  ['sheen', ['sheenColor', 'sheenRoughness', 'sheenColorTexture', 'sheenRoughnessTexture']],
  [
    'diffuseTransmission',
    [
      'diffuseTransmission',
      'diffuseTransmissionColor',
      'diffuseTransmissionTexture',
      'diffuseTransmissionColorTexture',
    ],
  ],
  [
    'iridescence',
    [
      'iridescence',
      'iridescenceIor',
      'iridescenceThicknessMinimum',
      'iridescenceThicknessMaximum',
      'iridescenceTexture',
      'iridescenceThicknessTexture',
    ],
  ],
];

function withRuntimeAuthoredPhysicalSwitches(
  resolved: MaterialAsset,
  rawInput: MaterialAsset,
): MaterialAsset {
  if (
    rawInput.parent !== undefined ||
    resolved.domain !== 'surface' ||
    resolved.parameters === undefined
  ) {
    return resolved;
  }
  const declared = new Set(resolved.parameters.map((p) => p.name));
  const sw = resolved.staticSwitches ?? {};
  let added = false;
  const nextSw: Record<string, boolean> = { ...(sw as Record<string, boolean>) };
  for (const [switchName, paramNames] of RUNTIME_PHYSICAL_SWITCH_GROUPS) {
    if (sw[switchName] === undefined && paramNames.some((n) => declared.has(n))) {
      nextSw[switchName] = true;
      added = true;
    }
  }
  return added ? { ...resolved, staticSwitches: nextSw } : resolved;
}

export function prepareRuntimeAsset(
  input: Asset,
  source: (guid: string) => Asset | undefined,
): Result<Asset, AssetError | MaterialError> {
  const prepared = prepareAssetPayload(input);
  if (!prepared.ok) return prepared;
  const value = prepared.value;
  if (value.kind === 'mesh') {
    const canonical = prepareMeshData(value, '<runtime-mesh>');
    if (!canonical.ok)
      return fail(
        'asset-invalid-value',
        canonical.error.expected,
        'supply complete finite mesh channels and matching interleaved vertices',
      );
    return ok(value.attributeStorage === 'static-streams' ? value : interleavedMesh(value));
  }
  if (value.kind === 'texture-generator') return validateTextureGenerator(value);
  if (value.kind === 'gpu-texture') return prepareGpuTextureAsset(value, source);
  if (value.kind === 'texture') return prepareRuntimeTexture(value);
  if (value.kind !== 'material') return prepared;
  const resolved = resolveMaterialAsset('root', (id) =>
    id === 'root' ? value : source(id.toLowerCase()),
  );
  if (!resolved.ok) return resolved;
  const {
    parent: _parent,
    staticSwitches: _selectedDefaults,
    cooked: _publication,
    ...selectedContent
  } = selectMaterialStaticContract(
    withRuntimeAuthoredPhysicalSwitches(resolved.value.asset, value),
  ) as MaterialAsset & {
    readonly cooked?: unknown;
  };
  const asset = {
    ...selectedContent,
    ...(resolved.value.asset.staticSwitches === undefined
      ? {}
      : { staticSwitches: resolved.value.asset.staticSwitches }),
  };
  return ok(
    copyAssetData({
      ...asset,
      values: {
        ...Object.fromEntries(
          (asset.parameters ?? []).flatMap((p) =>
            p.default === undefined ? [] : [[p.name, p.default]],
          ),
        ),
        ...asset.values,
      },
    }),
  );
}

const invalidFont = (expected: string) =>
  fail(
    'asset-invalid-value',
    expected,
    'supply finite Font metrics and loaded atlas/sampler references from this asset owner',
  );

const nonneg = (v: number): boolean => Number.isFinite(v) && v >= 0;

function validMetric(value: GlyphMetric | undefined): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    [value.advance, value.bearingX, value.bearingY].every(Number.isFinite) &&
    value.size !== null &&
    typeof value.size === 'object' &&
    value.region !== null &&
    typeof value.region === 'object' &&
    [
      value.size.w,
      value.size.h,
      value.region.x,
      value.region.y,
      value.region.w,
      value.region.h,
    ].every(nonneg)
  );
}

function validFontGlyphs(glyphs: Readonly<Record<string, GlyphMetric>>): boolean {
  if (glyphs === null || typeof glyphs !== 'object' || Array.isArray(glyphs)) return false;
  for (const codepoint in glyphs)
    if (
      Object.hasOwn(glyphs, codepoint) &&
      (!/^\d+$/.test(codepoint) || Number(codepoint) > 0x10ffff || !validMetric(glyphs[codepoint]))
    )
      return false;
  return true;
}

type AtlasAsset = FontAsset | TilesetAsset;
type SourceHandle = (guid: string) => AssetHandle | undefined;
type AtlasOwner = Pick<AssetReferenceOwner, 'validate'>;

function atlasReference<K extends 'texture' | 'sampler'>(
  input: unknown,
  kind: K,
  assetKind: AtlasAsset['kind'],
  owner: AtlasOwner,
  source: SourceHandle,
): AssetHandle<K> | Result<never, AssetError> {
  let handle: number | undefined;
  if (typeof input === 'number') handle = input;
  else if (input instanceof Uint8Array && input.length === 16)
    handle = source(materialGuidText(input));
  else if (assetKind === 'font') return invalidFont(`a loaded ${kind} reference or source GUID`);
  else if (typeof input === 'string') handle = source(input);
  if (handle === undefined || !Number.isInteger(handle) || handle <= 0 || handle > 0xffff_ffff)
    return assetKind === 'font'
      ? invalidFont(`a nonzero ${kind} reference in this asset owner`)
      : fail(
          'asset-invalid-value',
          'a loaded texture handle or source GUID for every Tileset atlas',
          'load or create the atlas textures in this asset owner before creating the Tileset',
        );
  const valid = owner.validate(handle, kind);
  return valid.ok ? (handle as AssetHandle<K>) : valid;
}

/** Resolve Font and Tileset atlas ownership at admission, independent of drawn labels and tiles. */
export function linkRuntimeAtlasContent(
  asset: AtlasAsset,
  owner: AtlasOwner,
  source: SourceHandle,
): Result<{ value: AtlasAsset; dependencies: readonly number[] }, AssetError> {
  if (asset.kind === 'tileset') {
    const atlases: AssetHandle<'texture'>[] = [];
    for (const input of asset.atlases) {
      const atlas = atlasReference(input, 'texture', asset.kind, owner, source);
      if (typeof atlas !== 'number') return atlas;
      atlases.push(atlas);
    }
    return ok({ value: { ...asset, atlases }, dependencies: [...new Set(atlases)] });
  }
  const c = asset.common;
  if (
    c === null ||
    typeof c !== 'object' ||
    ![c.lineHeight, c.base, c.distanceRange, c.pxRange, c.atlasWidth, c.atlasHeight].every(
      Number.isFinite,
    ) ||
    c.lineHeight < 0 ||
    c.distanceRange <= 0 ||
    c.pxRange <= 0 ||
    !Number.isInteger(c.atlasWidth) ||
    c.atlasWidth <= 0 ||
    !Number.isInteger(c.atlasHeight) ||
    c.atlasHeight <= 0
  )
    return invalidFont('finite Font common values and positive integer atlas dimensions');
  if (!validFontGlyphs(asset.glyphs) || (asset.notdef !== undefined && !validMetric(asset.notdef)))
    return invalidFont(
      'Unicode codepoint metrics with finite positions and non-negative dimensions',
    );
  const atlas = atlasReference(asset.atlas, 'texture', asset.kind, owner, source);
  if (typeof atlas !== 'number') return atlas;
  const sampler = atlasReference(asset.sampler, 'sampler', asset.kind, owner, source);
  if (typeof sampler !== 'number') return sampler;
  return ok({ value: { ...asset, atlas, sampler }, dependencies: [atlas, sampler] });
}

function validTextureSourceToken(token: RenderTextureSourceToken): boolean {
  return !(
    token === null ||
    typeof token !== 'object' ||
    token.kind !== 'render-texture-source' ||
    typeof token.owner !== 'string' ||
    token.owner.length === 0 ||
    !Number.isSafeInteger(token.id) ||
    token.id <= 0 ||
    !['target', 'canvas', 'external', 'feature'].includes(token.source) ||
    (token.source === 'feature' &&
      token.name !== undefined &&
      (typeof token.name !== 'string' || token.name.length === 0)) ||
    Object.keys(token).some(
      (k) =>
        ![
          'kind',
          'owner',
          'id',
          'source',
          ...(token.source === 'feature' ? ['name'] : []),
        ].includes(k),
    )
  );
}

type MaterialRefKind = 'texture' | 'gpu-texture' | 'video' | 'sampler';
const TEXTURE_KINDS = ['texture', 'gpu-texture', 'video'] as const;

function resolveMaterialRef<K extends MaterialRefKind>(
  input: unknown,
  kinds: readonly K[],
  owner: AtlasOwner,
  source: SourceHandle,
  dependencies: Set<number>,
): Result<AssetHandle<K>, AssetError> {
  const kind = kinds.join(' or ');
  if (
    typeof input !== 'number' &&
    typeof input !== 'string' &&
    !(input instanceof Uint8Array && input.length === 16)
  )
    return fail(
      'asset-reference-invalid',
      `a ${kind} reference or source GUID`,
      'pass a runtime reference returned by this asset owner',
    );
  const handle = typeof input === 'number' ? input : source(materialGuidText(input));
  if (handle === undefined || !Number.isInteger(handle) || handle < 0 || handle > 0xffff_ffff)
    return fail(
      'asset-reference-invalid',
      `a loaded ${kind} in this asset owner`,
      'load the dependency or pass its runtime reference before committing the material',
    );
  const valid = owner.validate(handle, kinds[0]);
  if (!valid.ok && !kinds.slice(1).some((k) => owner.validate(handle, k).ok)) return valid;
  if (handle !== 0) dependencies.add(handle);
  return ok(handle as AssetHandle<K>);
}

function linkMaterialValue(
  name: string,
  value: MaterialValue,
  fields: Set<string>,
  owner: AtlasOwner,
  source: SourceHandle,
  dependencies: Set<number>,
): Result<MaterialValue, AssetError> {
  const isObj = typeof value === 'object' && !Array.isArray(value);
  if (isObj && ('source' in value || 'texture' in value)) {
    fields.add(name);
    const sampler =
      value.sampler === undefined
        ? undefined
        : resolveMaterialRef(value.sampler, ['sampler'], owner, source, dependencies);
    if (sampler !== undefined && !sampler.ok) return sampler;
    const samplerPart = sampler === undefined ? {} : { sampler: sampler.value };
    if ('source' in value) {
      if ('texture' in value || !validTextureSourceToken(value.source))
        return fail(
          'asset-reference-invalid',
          `a native texture source token for material parameter ${name}`,
          'pass { source } using a RenderTarget, CanvasTexture, feature texture or imported texture source',
        );
      return ok({ ...value, source: value.source, ...samplerPart });
    }
    const texture = resolveMaterialRef<'texture' | 'gpu-texture' | 'video'>(
      value.texture,
      TEXTURE_KINDS,
      owner,
      source,
      dependencies,
    );
    return texture.ok ? ok({ ...value, texture: texture.value, ...samplerPart }) : texture;
  }
  if (!fields.has(name) && typeof value !== 'string') return ok(value);
  fields.add(name);
  if (typeof value !== 'number' && typeof value !== 'string')
    return fail(
      'asset-invalid-value',
      `a texture reference for material parameter ${name}`,
      'supply a runtime texture reference or a texture binding descriptor',
    );
  return resolveMaterialRef(value, TEXTURE_KINDS, owner, source, dependencies);
}

/** Resolve authored texture references once; runtime material values contain owner identities. */
export function linkRuntimeMaterial(
  material: MaterialAsset,
  owner: AtlasOwner,
  source: SourceHandle,
  textureFields: ReadonlySet<string>,
): Result<
  { value: MaterialAsset; dependencies: readonly number[]; textures: ReadonlySet<string> },
  AssetError
> {
  const dependencies = new Set<number>();
  const fields = new Set(textureFields);
  for (const p of material.parameters ?? [])
    if (isMaterialTextureParameterType(p.type)) fields.add(p.name);
  const values: Record<string, MaterialValue | null> = { ...material.values };
  for (const [name, value] of Object.entries(values)) {
    if (value === null) continue;
    const linked = linkMaterialValue(name, value, fields, owner, source, dependencies);
    if (!linked.ok) return linked;
    values[name] = linked.value;
  }
  return ok({ value: { ...material, values }, dependencies: [...dependencies], textures: fields });
}

function isAcyclicGraph(edges: readonly (readonly number[])[]): boolean {
  const incoming = new Uint32Array(edges.length);
  for (const children of edges)
    for (const child of children) incoming[child] = (incoming[child] ?? 0) + 1;
  const pending: number[] = [];
  for (let i = 0; i < incoming.length; i++) if (incoming[i] === 0) pending.push(i);
  let visited = 0;
  while (pending.length > 0) {
    const node = pending.pop() as number;
    visited++;
    for (const child of edges[node] ?? []) {
      const next = (incoming[child] ?? 0) - 1;
      incoming[child] = next;
      if (next === 0) pending.push(child);
    }
  }
  return visited === edges.length;
}

/** Admit a complete graph before playback can observe either its topology or its references. */
export function prepareRuntimeAnimationGraph<E>(
  input: AnimationGraph,
  reference: (value: string | number) => Result<number, E>,
): Result<{ value: AnimationGraph; dependencies: readonly number[] }, AssetError | E> {
  const invalid = (expected: string) =>
    fail(
      'asset-invalid-value',
      expected,
      'supply an acyclic animation graph with valid nodes, weights and clip references',
    );
  if (!Array.isArray(input.nodes) || input.nodes.length === 0)
    return invalid('a nonempty animation graph');
  const validIdx = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < input.nodes.length;
  if (!validIdx(input.root)) return invalid('an animation graph root in the node array');
  const nodes = [];
  const dependencies = new Set<number>();
  const edges: (readonly number[])[] = [];
  for (const node of input.nodes) {
    if (node === null || typeof node !== 'object' || !nonneg(node.weight))
      return invalid('finite nonnegative graph node weights');
    if (node.type === 'clip') {
      if (typeof node.clip !== 'string' && typeof node.clip !== 'number')
        return invalid('a clip reference');
      const linked = reference(node.clip);
      if (!linked.ok) return linked;
      if (linked.value === 0) return invalid('a bound animation clip');
      dependencies.add(linked.value);
      nodes.push({ ...node, clip: linked.value as AssetHandle<'animation-clip'> });
      edges.push([]);
    } else {
      const children =
        node.type === 'blend'
          ? node.children
          : node.type === 'add' && Array.isArray(node.additive)
            ? [node.base, ...node.additive]
            : undefined;
      if (!Array.isArray(children) || !children.every(validIdx))
        return invalid('valid graph node edges');
      nodes.push(node);
      edges.push(children);
    }
  }
  if (!isAcyclicGraph(edges)) return invalid('an acyclic animation graph');
  return ok({ value: { ...input, nodes }, dependencies: [...dependencies] });
}
