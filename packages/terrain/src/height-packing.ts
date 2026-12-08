import { createTerrainGrids, interleavedMesh, prepareMeshData } from '@forgeax/engine-geometry';
import type {
  Asset,
  MeshAsset,
  TerrainAsset,
  TerrainSource,
  TextureAsset,
} from '@forgeax/engine-types';
import { numMipLevels, resolveMaterialAsset } from '@forgeax/engine-types';
import { encodeTerrainHeight, terrainHeightAtlas, terrainHeightMipOffset } from './height-atlas.js';
import { terrainSourceHeightRange } from './height-bounds.js';
import { cookTerrainIds } from './material-id.js';
import { terrainSampleHeight } from './query.js';
import { terrainTextureGuid } from './texture-binding.js';
import { terrainDerivedLayoutValid } from './validation.js';

/** Shared producer/acceptance encoding retains the sampled f32 exactly. */
export function terrainHeightTexel(
  source: TerrainSource,
  fx: number,
  fz: number,
): readonly number[] {
  const height = terrainSampleHeight(source, fx, fz);
  if (height === undefined) throw new RangeError('terrain cook sample escaped the author grid');
  return encodeTerrainHeight(height);
}

export function terrainWeightTexel(
  source: TerrainSource,
  activeLayers: readonly number[],
  fx: number,
  fz: number,
): readonly number[] {
  const u = fx,
    v = fz;
  const ix = Math.min(Math.floor(u), source.columns - 2),
    iz = Math.min(Math.floor(v), source.rows - 2);
  const a = u - ix,
    b = v - iz;
  let largest = -1;
  let largestValue = -Infinity;
  let sum = 0;
  const values = activeLayers.map((l, i) => {
    const at = (x: number, z: number) =>
      source.weights[((iz + z) * source.columns + ix + x) * source.layers.length + l] ?? 0;
    const value = Math.round(
      ((at(0, 0) * (1 - a) + at(1, 0) * a) * (1 - b) + (at(0, 1) * (1 - a) + at(1, 1) * a) * b) *
        255,
    );
    if (source.layers[l]?.blend !== 'alpha') {
      sum += value;
      if (value > largestValue) {
        largestValue = value;
        largest = i;
      }
    }
    return value;
  });
  if (sum > 0) values[largest] = largestValue + 255 - sum;
  return values;
}

type TerrainHeightAtlas = ReturnType<typeof terrainHeightAtlas>;

function closureAsset(closure: ReadonlyMap<string, Asset>, guid: unknown): Asset | undefined {
  return closure.get(String(guid).toLowerCase());
}

function bytesOf(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function equalBytes(
  a: ArrayBuffer | ArrayBufferView | undefined,
  b: ArrayBuffer | ArrayBufferView | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  const left = bytesOf(a),
    right = bytesOf(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

/** Every section material must bind exactly that section's height and control textures. */
function sectionMaterialsBindSectionTextures(
  root: TerrainAsset,
  closure: ReadonlyMap<string, Asset>,
): boolean {
  const assetAt = (id: string) => closure.get(id);
  for (const section of root.sections) {
    const material = resolveMaterialAsset(String(section.material), assetAt);
    if (!material.ok) return false;
    const height = material.value.asset.values?.terrainHeightTexture,
      control = material.value.asset.values?.terrainWeightTexture;
    if (
      terrainTextureGuid(height) !== String(section.heightTexture) ||
      (typeof control === 'object' && control !== null && 'texture' in control
        ? control.texture
        : control) !== section.weightTexture
    )
      return false;
  }
  return true;
}

/** Names the first grid geometry fact that differs from the canonical grid. */
function gridGeometryDifference(delivered: MeshAsset, expected: MeshAsset): string | undefined {
  // Cooked delivery may keep rigid grids as split streams; the canonical grid is defined in row order.
  const actual =
    delivered.attributeStorage === 'static-streams' ? interleavedMesh(delivered) : delivered;
  if (!(actual.indices instanceof Uint16Array || actual.indices instanceof Uint32Array))
    return 'index-storage';
  if (actual.indices.length !== expected.indices?.length) return 'index-count';
  if (actual.indices.some((value, index) => value !== expected.indices?.[index])) return 'indices';
  if (!equalBytes(actual.vertices, expected.vertices))
    return `vertices (${delivered.attributeStorage ?? 'channels'} storage)`;
  if (!equalBytes(actual.aabb, expected.aabb)) return 'aabb';
  if (actual.morphTargets?.length) return 'morph-targets';
  const sameNames =
    Object.keys(actual.attributes).length === Object.keys(expected.attributes).length &&
    Object.keys(expected.attributes).every((key) => Object.hasOwn(actual.attributes, key));
  if (actual.attributeStorage === 'interleaved') {
    // Packed equality above already proves every numeric lane. Validate its
    // declaration instead of expecting a second set of authored channels.
    if (!prepareMeshData(actual, '<terrain-grid>').ok) return 'interleaved-declaration';
    return sameNames ? undefined : 'attribute-names';
  }
  if (!sameNames) return 'attribute-names';
  const attribute = Object.entries(expected.attributes).find(
    ([key, value]) => !equalBytes(actual.attributes[key as keyof MeshAsset['attributes']], value),
  );
  return attribute === undefined ? undefined : `attribute ${attribute[0]}`;
}

function gridSubmeshesMatch(actual: MeshAsset, expected: MeshAsset): boolean {
  if (actual.submeshes.length !== expected.submeshes.length) return false;
  for (const [i, submesh] of expected.submeshes.entries()) {
    const candidate = actual.submeshes[i];
    if (
      candidate === undefined ||
      candidate.indexOffset !== submesh.indexOffset ||
      candidate.indexCount !== submesh.indexCount ||
      candidate.vertexCount !== submesh.vertexCount ||
      candidate.topology !== submesh.topology ||
      candidate.materialSlot !== submesh.materialSlot
    )
      return false;
  }
  return true;
}

/** Shared grid meshes must equal the canonical grids derived from the subsection size. */
function gridsDifference(
  root: TerrainAsset,
  grids: readonly (Asset | undefined)[],
): string | undefined {
  const canonical = createTerrainGrids(root.subsectionVertices);
  if (grids.length !== canonical.length) return 'grid-count';
  for (const [index, expected] of canonical.entries()) {
    const actual = grids[index];
    if (actual?.kind !== 'mesh') return `grid-${index}-missing`;
    const difference =
      gridGeometryDifference(actual, expected) ??
      (gridSubmeshesMatch(actual, expected) ? undefined : 'submeshes');
    if (difference !== undefined) return `grid-${index}-${difference}`;
  }
  return undefined;
}

function terrainTextureShaped(
  tex: TextureAsset,
  width: number,
  height: number,
  mipCount: number | null,
): boolean {
  return (
    tex.format === 'rgba8unorm' &&
    tex.colorSpace === 'linear' &&
    tex.shape.viewDimension === '2d' &&
    tex.shape.extent.width === width &&
    tex.shape.extent.height === height &&
    (mipCount === null
      ? tex.mips.kind === 'none'
      : tex.mips.kind === 'packed' && tex.mips.levelCount === mipCount)
  );
}

/** Author-grid scan of one section: its weighted layers and height bounds. */
function sectionSampleFacts(
  root: TerrainAsset,
  index: number,
  atlas: TerrainHeightAtlas,
):
  | { readonly activeLayers: readonly number[]; readonly min: number; readonly max: number }
  | undefined {
  const n = root.subsectionVertices;
  const active = new Set<number>();
  let min = Infinity,
    max = -Infinity;
  for (let z = 0; z < n; z++)
    for (let x = 0; x < n; x++) {
      const sample =
        (Math.floor(index / atlas.columns) * (n - 1) + z) * root.columns +
        (index % atlas.columns) * (n - 1) +
        x;
      const h = root.heights[sample];
      if (h === undefined) return undefined;
      for (let l = 0; l < root.layers.length; l++)
        if ((root.weights[sample * root.layers.length + l] ?? 0) > 0) active.add(l);
      min = Math.min(min, h);
      max = Math.max(max, h);
    }
  for (let l = 0; l < root.layers.length; l++)
    if (root.layers[l]?.blend === 'height') active.add(l);
  return { activeLayers: [...active].sort((a, b) => a - b), min, max };
}

/** Author-grid coordinate of texel `texel` in a `size`-wide mip of section cell `cell`. */
function sectionMipCoordinate(cell: number, texel: number, size: number, n: number): number {
  return cell * (n - 1) + (size === 1 ? (n - 1) / 2 : (texel * (n - 1)) / (size - 1));
}

/** Every height-atlas mip texel and control texel must re-derive from author samples. */
function sectionTexelsMatch(
  root: TerrainAsset,
  index: number,
  atlas: TerrainHeightAtlas,
  tex: TextureAsset,
  control: TextureAsset,
  activeLayers: readonly number[],
  idTexels: readonly Uint8Array[] | undefined,
): boolean {
  const n = root.subsectionVertices;
  let offset = 0;
  for (let size = n; size >= 1; size /= 2) {
    const mipOffset = terrainHeightMipOffset(atlas.width, atlas.height, Math.log2(n / size));
    for (let z = 0; z < size; z++)
      for (let x = 0; x < size; x++) {
        const fx = sectionMipCoordinate(index % atlas.columns, x, size, n),
          fz = sectionMipCoordinate(Math.floor(index / atlas.columns), z, size, n);
        const expected = terrainHeightTexel(root, fx, fz),
          i = offset + (z * size + x) * 4;
        const pixel =
          mipOffset +
          ((Math.floor(index / atlas.tileColumns) * size + z) * atlas.tileColumns * size +
            (index % atlas.tileColumns) * size +
            x) *
            4;
        if (expected.some((byte, c) => tex.data[pixel + c] !== byte)) return false;
        if (idTexels !== undefined && size !== n) continue;
        const weights =
          idTexels !== undefined
            ? (idTexels[index]?.subarray(i, i + 4) ?? [])
            : terrainWeightTexel(root, activeLayers, fx, fz);
        for (let c = 0; c < 4; c++) if (control.data[i + c] !== (weights[c] ?? 0)) return false;
      }
    offset += size * size * 4;
  }
  return (
    terrainHeightMipOffset(atlas.width, atlas.height, Math.log2(n) + 1) === tex.data.length &&
    (idTexels !== undefined ? n * n * 4 : offset) === control.data.length
  );
}

function sectionTexturesMatchSource(
  root: TerrainAsset,
  index: number,
  atlas: TerrainHeightAtlas,
  tex: TextureAsset,
  control: TextureAsset,
  idTexels: readonly Uint8Array[] | undefined,
): boolean {
  const n = root.subsectionVertices;
  const section = root.sections[index];
  if (section === undefined) return false;
  const mips = numMipLevels({ width: n, height: n });
  if (
    !terrainTextureShaped(control, n, n, idTexels !== undefined ? null : mips) ||
    !terrainTextureShaped(tex, atlas.width, atlas.height, mips)
  )
    return false;
  const facts = sectionSampleFacts(root, index, atlas);
  if (facts === undefined) return false;
  if (
    facts.activeLayers.length !== section.activeLayers.length ||
    facts.activeLayers.some((layer, i) => section.activeLayers[i] !== layer)
  )
    return false;
  if (section.minHeight > facts.min || section.maxHeight < facts.max) return false;
  return sectionTexelsMatch(root, index, atlas, tex, control, facts.activeLayers, idTexels);
}

/** Validate geometry against author samples before admitting a terrain closure. */
/** Names the first geometry admission stage a derived closure fails, or undefined when it is valid. */
export function terrainDerivedGeometryFailure(
  root: TerrainAsset,
  closure: ReadonlyMap<string, Asset>,
): string | undefined {
  if (!terrainDerivedLayoutValid(root)) return 'layout';
  const ids =
    root.materialEncoding.kind === 'ids'
      ? cookTerrainIds(root, root.materialEncoding.maxWeightError)
      : undefined;
  if (ids && !ids.ok) return 'material-ids';
  const idTexels = ids?.ok ? ids.value : undefined;
  const textures = root.sections.map((section) => closureAsset(closure, section.heightTexture));
  const controls = root.sections.map((section) => closureAsset(closure, section.weightTexture));
  const grids = root.grids.map((guid) => closureAsset(closure, guid));
  if (textures.some((asset) => asset?.kind !== 'texture')) return 'height-texture-missing';
  if (textures.some((asset) => asset !== textures[0])) return 'height-texture-not-shared';
  if (controls.some((asset) => asset?.kind !== 'texture')) return 'weight-texture-missing';
  if (grids.some((asset) => asset?.kind !== 'mesh')) return 'grid-mesh-missing';
  if (!sectionMaterialsBindSectionTextures(root, closure))
    return 'section-material-texture-binding';
  const grid = gridsDifference(root, grids);
  if (grid !== undefined) return grid;
  const { min, max } = terrainSourceHeightRange(root.heights);
  if (root.heightRange[0] > min || root.heightRange[1] < max) return 'height-range';
  const atlas = terrainHeightAtlas(root);
  for (let index = 0; index < root.sections.length; index++) {
    const tex = textures[index],
      control = controls[index];
    if (tex?.kind !== 'texture' || control?.kind !== 'texture') return 'section-texture-missing';
    if (!sectionTexturesMatchSource(root, index, atlas, tex, control, idTexels))
      return `section-${index}-texels-differ-from-source`;
  }
  return undefined;
}

export function terrainDerivedGeometryValid(
  root: TerrainAsset,
  closure: ReadonlyMap<string, Asset>,
): boolean {
  return terrainDerivedGeometryFailure(root, closure) === undefined;
}
