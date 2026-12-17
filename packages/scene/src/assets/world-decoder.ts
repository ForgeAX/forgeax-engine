import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  err,
  ok,
  type Result,
  type WorldAsset,
} from '@forgeax/engine-types';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorldAssetInvalid {
  readonly expected: string;
  readonly hint: string;
  /** JSON path of the first member that broke the contract. */
  readonly path: string;
}

function invalid(path: string, expected: string): Result<never, WorldAssetInvalid> {
  return err({ path, expected, hint: 'cook the world again with cookWorld; do not edit it' });
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const index = (value: unknown, length: number): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) < length;
const guid = (value: unknown): value is string => typeof value === 'string' && GUID.test(value);

function validateLayers(world: WorldAsset): Result<void, WorldAssetInvalid> {
  if (!Array.isArray(world.layers) || world.layers.length === 0)
    return invalid('$.layers', 'at least one layer');
  const names = new Set<string>();
  for (const [i, layer] of world.layers.entries()) {
    const at = `$.layers[${i}]`;
    if (typeof layer?.name !== 'string' || layer.name === '' || names.has(layer.name))
      return invalid(`${at}.name`, 'a non-empty name no other layer uses');
    names.add(layer.name);
    if (!finite(layer.activeRadius) || layer.activeRadius < 0)
      return invalid(`${at}.activeRadius`, 'a finite distance of at least 0');
    if (!finite(layer.preparedRadius) || layer.preparedRadius < layer.activeRadius)
      return invalid(`${at}.preparedRadius`, 'a finite distance of at least activeRadius');
    if (!finite(layer.hysteresis) || layer.hysteresis < 0)
      return invalid(`${at}.hysteresis`, 'a finite distance of at least 0');
  }
  return ok(undefined);
}

function validateReplacement(
  world: WorldAsset,
  i: number,
  at: string,
): Result<void, WorldAssetInvalid> {
  const { replaces } = world.cells[i] as WorldAsset['cells'][number];
  if (replaces === undefined) return ok(undefined);
  if (!index(replaces, world.cells.length) || replaces === i)
    return invalid(`${at}.replaces`, 'the index of another cell');
  // One level of replacement: the cell a cell replaces replaces nothing itself.
  if (world.cells[replaces]?.replaces !== undefined)
    return invalid(`${at}.replaces`, 'a cell that replaces no other cell');
  return ok(undefined);
}

function validateCells(world: WorldAsset): Result<void, WorldAssetInvalid> {
  if (!Array.isArray(world.cells)) return invalid('$.cells', 'an array of cells');
  const ids = new Set<string>();
  for (const [i, cell] of world.cells.entries()) {
    const at = `$.cells[${i}]`;
    if (typeof cell?.id !== 'string' || cell.id === '' || ids.has(cell.id))
      return invalid(`${at}.id`, 'a non-empty id no other cell uses');
    ids.add(cell.id);
    const valid = validateCell(world, i, at);
    if (!valid.ok) return valid;
  }
  return ok(undefined);
}

function validateCell(world: WorldAsset, i: number, at: string): Result<void, WorldAssetInvalid> {
  const cell = world.cells[i] as WorldAsset['cells'][number];
  if (!guid(cell.scene)) return invalid(`${at}.scene`, 'a Scene GUID');
  if (cell.objects !== undefined && !guid(cell.objects))
    return invalid(`${at}.objects`, 'a Scene GUID or no member');
  const bounds = cell.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 6 || !bounds.every(finite))
    return invalid(`${at}.bounds`, 'six finite numbers');
  for (let axis = 0; axis < 3; axis++)
    if ((bounds[axis] as number) > (bounds[axis + 3] as number))
      return invalid(`${at}.bounds`, 'a minimum at or below the maximum on every axis');
  if (!index(cell.layer, world.layers.length))
    return invalid(`${at}.layer`, 'an index into layers');
  if (!Array.isArray(cell.assets)) return invalid(`${at}.assets`, 'indices into assets');
  for (const [n, asset] of cell.assets.entries())
    if (!index(asset, world.assets.length))
      return invalid(`${at}.assets[${n}]`, 'an index into assets');
  if (!Number.isInteger(cell.entities) || cell.entities < 0)
    return invalid(`${at}.entities`, 'a count of at least 0');
  return validateReplacement(world, i, at);
}

/** Checks a decoded value against the cooked-world contract; streaming trusts the result. */
export function validateWorldAsset(input: unknown): Result<WorldAsset, WorldAssetInvalid> {
  const world = input as WorldAsset;
  if (typeof world !== 'object' || world === null || world.kind !== 'world')
    return invalid('$.kind', "the kind 'world'");
  if (world.version !== 1) return invalid('$.version', 'version 1');
  if (!finite(world.cellSize) || world.cellSize <= 0)
    return invalid('$.cellSize', 'a finite size above 0');
  if (!Array.isArray(world.assets)) return invalid('$.assets', 'an array of asset weights');
  for (const [i, asset] of world.assets.entries()) {
    if (!guid(asset?.guid)) return invalid(`$.assets[${i}].guid`, 'an asset GUID');
    if (!finite(asset.bytes) || asset.bytes < 0)
      return invalid(`$.assets[${i}].bytes`, 'a finite size of at least 0');
  }
  if (world.persistent !== undefined && !guid(world.persistent))
    return invalid('$.persistent', 'a Scene GUID or no member');
  if (world.navigation !== undefined && !guid(world.navigation))
    return invalid('$.navigation', 'a navigation mesh GUID or no member');
  const layers = validateLayers(world);
  if (!layers.ok) return layers;
  const cells = validateCells(world);
  if (!cells.ok) return cells;
  return ok(world);
}

export const worldAssetContribution: AssetDecoderContribution<WorldAsset, 'world'> = {
  kind: { kind: 'world' } as AssetKind<WorldAsset, 'world'>,
  consumer: 'World streaming',
  decoder: {
    prepare(input) {
      const valid = validateWorldAsset(input);
      return valid.ok
        ? ok(valid.value)
        : err(
            new AssetError({
              code: 'asset-invalid-value',
              expected: `${valid.error.path}: ${valid.error.expected}`,
              hint: valid.error.hint,
            }),
          );
    },
    async decode({ envelope }) {
      const valid = validateWorldAsset(envelope.payload);
      return valid.ok
        ? ok(valid.value)
        : err({
            code: 'asset-package-invalid',
            expected: `${valid.error.path}: ${valid.error.expected}`,
            hint: valid.error.hint,
            detail: { guid: envelope.guid, reason: 'invalid cooked world' },
          });
    },
  },
};
