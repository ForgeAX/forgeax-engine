import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { packMeshBin } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  type AssetError,
  type ImportContext,
  ImportError,
  type ImportedAsset,
  type ImportResult,
  type ImportSubAsset,
  type MaterialTextureValue,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { formatFailure, type ImportedMesh } from './geometry.js';
import { type MeshSourcePackage, materialSourceKey, parseObjPackage } from './obj-package';
import { parseStl, parseSvg } from './svg.js';

export type MeshSourceFormat = 'obj' | 'stl' | 'svg';

/** Parse one complete source closure for sidecar admission and import. */
export async function parseMeshSource(
  format: MeshSourceFormat,
  bytes: Uint8Array,
  read: (path: string) => Promise<Uint8Array>,
  curveSegments = 24,
): Promise<Result<MeshSourcePackage, AssetError>> {
  if (format === 'obj') return parseObjPackage(new TextDecoder().decode(bytes), read);
  const parsed =
    format === 'stl'
      ? parseStl(bytes)
      : await parseSvg(new TextDecoder().decode(bytes), curveSegments);
  return parsed.ok
    ? ok({ meshes: parsed.value, materials: [], textures: [], dependencies: [] })
    : parsed;
}

export function meshSourceKey(mesh: ImportedMesh): string {
  return `mesh:${encodeURIComponent(mesh.name)}`;
}

function importFail(expected: string, reason: string, hint: string): ImportResult {
  return { ok: false, error: ImportError.internal(expected, { reason }, hint) };
}

function createMeshImporter(format: MeshSourceFormat) {
  return {
    key: format,
    async import(ctx: ImportContext): Promise<ImportResult> {
      const source = await ctx.readSource();
      if (!source.ok)
        return {
          ok: false,
          error: ImportError.readFailed('readable mesh source', ctx.source, String(source.error)),
        };
      const parsed = await parseMeshSource(
        format,
        source.value,
        async (path) => {
          const result = await ctx.readSibling(path);
          if (!result.ok) throw result.error;
          return result.value;
        },
        typeof ctx.importSettings.curveSegments === 'number'
          ? ctx.importSettings.curveSegments
          : 24,
      );
      if (!parsed.ok)
        return importFail(
          parsed.error.expected,
          JSON.stringify(parsed.error.detail),
          parsed.error.hint,
        );
      const { meshes, materials, textures, dependencies } = parsed.value;
      try {
        const assets: ImportedAsset[] = [];
        const declarations = new Map(ctx.subAssets.map((row) => [row.sourceKey, row]));
        if (declarations.size !== ctx.subAssets.length)
          return importFail('unique sourceKeys', 'duplicate sourceKeys', 'Reimport source sidecar');
        for (const texture of textures) {
          const declaration = declarations.get(texture.sourceKey);
          if (declaration?.kind !== 'texture')
            throw new Error(`missing texture declaration ${texture.sourceKey}`);
          const decoded = await ctx.decodeImage(texture.bytes, texture.mimeType, {
            ...ctx.importSettings,
            colorSpace: texture.colorSpace,
          });
          if (!decoded.ok) throw decoded.error;
          assets.push({
            guid: declaration.guid,
            kind: 'texture',
            name: texture.path,
            payload: decoded.value.texture,
            refs: [],
            artifacts: {
              body: {
                bytes: decoded.value.bytes,
                mediaType: decoded.value.mediaType ?? texture.mimeType,
                ...(decoded.value.assetCodec === undefined
                  ? {}
                  : { assetCodec: decoded.value.assetCodec }),
              },
            },
          });
        }
        for (const material of materials) {
          const declaration = declarations.get(material.sourceKey);
          if (declaration?.kind !== 'material')
            throw new Error(`missing material declaration ${material.sourceKey}`);
          const values = { ...material.material.values },
            refs = [];
          for (const texture of material.textures) {
            const declaration = declarations.get(texture.sourceKey);
            if (declaration?.kind !== 'texture') throw new Error('missing texture GUID');
            values[texture.slot] = {
              texture: refs.length as unknown as NonNullable<MaterialTextureValue['texture']>,
              coordinates: {
                set: 0,
                transform: {
                  scale: [texture.scale[0], -texture.scale[1]],
                  offset: [texture.offset[0], 1 - texture.offset[1]],
                },
              },
            };
            refs.push({ guid: declaration.guid, sourceField: { fieldName: texture.slot } });
          }
          assets.push({
            guid: declaration.guid,
            kind: 'material',
            name: material.name,
            payload: { ...material.material, values },
            refs,
            artifacts: {},
          });
        }
        const meshesByKey = new Map(meshes.map((mesh) => [meshSourceKey(mesh), mesh]));
        for (const declaration of ctx.subAssets.filter((row) => row.kind === 'mesh')) {
          const sourceKey = declaration.sourceKey;
          const sourceMesh = sourceKey === undefined ? undefined : meshesByKey.get(sourceKey);
          if (
            sourceKey === undefined ||
            declaration.kind !== 'mesh' ||
            sourceMesh === undefined ||
            meshesByKey.size !== meshes.length
          )
            return importFail(
              'one named mesh for every declared sourceKey',
              `unresolved or ambiguous ${declaration.sourceKey}`,
              'Repair object names and reimport the source sidecar.',
            );
          const refs: { guid: string; sourceField: { fieldName: string; arrayIndex: number } }[] =
            [];
          const mesh = {
            ...sourceMesh.mesh,
            materialSlots: sourceMesh.mesh.materialSlots.map((slot, index) => {
              const material = declarations.get(materialSourceKey(slot.slotName));
              if (material === undefined) return slot;
              const parsedGuid = AssetGuid.parse(material.guid);
              if (!parsedGuid.ok) throw new Error('invalid material GUID');
              const guid = parsedGuid.value;
              refs.push({
                guid: material.guid,
                sourceField: { fieldName: 'materialSlots', arrayIndex: index },
              });
              return { ...slot, defaultMaterial: guid };
            }),
          };
          const packed = packMeshBin(
            mesh,
            sourceKey,
            refs.map((ref) => ref.guid),
          );
          if (!packed.ok)
            return importFail(
              'canonical mesh-bin output',
              String(packed.error.actual),
              'Repair mesh source and reimport.',
            );
          assets.push({
            guid: declaration.guid,
            kind: 'mesh',
            name: sourceMesh.name,
            payload: mesh,
            refs,
            artifacts: {
              body: {
                bytes: packed.value,
                mediaType: 'application/x-forgeax-mesh',
                assetCodec: { name: 'mesh-binary', version: '5' },
              },
            },
          });
        }
        if (assets.length !== ctx.subAssets.length)
          throw new Error('source closure differs from sidecar; reimport');
        const byGuid = new Map(assets.map((asset) => [asset.guid, asset]));
        return {
          ok: true,
          value: {
            assets: ctx.subAssets.map((row) => {
              const asset = byGuid.get(row.guid);
              if (asset === undefined) throw new Error(`missing declared GUID ${row.guid}`);
              return asset;
            }),
            sourceDependencies: dependencies,
          },
        };
      } catch (cause) {
        return importFail(
          'complete valid OBJ material and image closure',
          cause instanceof Error ? cause.message : String(cause),
          'Reimport source sidecar and repair missing dependencies.',
        );
      }
    },
  };
}

export const objImporter = createMeshImporter('obj');
export const stlImporter = createMeshImporter('stl');
export const svgImporter = createMeshImporter('svg');

interface MeshSidecar {
  importer?: string;
  source?: string;
  subAssets?: (ImportSubAsset & { readonly sourceKey: string })[];
  importSettings?: Record<string, unknown>;
}

function validateSidecar(
  existing: MeshSidecar | undefined,
  format: string,
  path: string,
): Result<void, AssetError> {
  if (
    existing !== undefined &&
    (existing.importer !== format ||
      existing.source !== basename(path) ||
      !Array.isArray(existing.subAssets))
  )
    return formatFailure('meta', 'existing sidecar belongs to a different source or importer');
  const declarations = existing?.subAssets ?? [];
  if (
    declarations.some(
      (entry) =>
        !['mesh', 'material', 'texture'].includes(entry.kind) ||
        typeof entry.sourceKey !== 'string' ||
        !AssetGuid.parse(entry.guid).ok,
    ) ||
    new Set(declarations.map((entry) => entry.guid)).size !== declarations.length ||
    new Set(declarations.map((entry) => entry.sourceKey)).size !== declarations.length
  )
    return formatFailure(
      'meta',
      'existing sidecar requires unique valid mesh GUIDs and sourceKeys',
    );
  return ok(undefined);
}

/** Source admission creates/reuses authored identities; the Importer only consumes them. */
export async function importMeshFile(
  path: string,
  dryRun = false,
): Promise<
  Result<
    {
      source: string;
      metaPath: string;
      subAssets: readonly (ImportSubAsset & { readonly sourceKey: string })[];
    },
    AssetError
  >
> {
  const format = extname(path).slice(1).toLowerCase();
  if (format !== 'obj' && format !== 'stl' && format !== 'svg')
    return formatFailure('source', 'expected OBJ, STL or SVG');
  try {
    const metaPath = `${path}.meta.json`;
    let existing: MeshSidecar | undefined;
    try {
      existing = JSON.parse(await readFile(metaPath, 'utf8'));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT')
        return formatFailure('meta', 'existing sidecar is unreadable');
    }
    const sidecarOk = validateSidecar(existing, format, path);
    if (!sidecarOk.ok) return sidecarOk;
    const parsed = await parseMeshSource(
      format,
      await readFile(path),
      async (uri) => readFile(resolve(dirname(path), uri)),
      typeof existing?.importSettings?.curveSegments === 'number'
        ? existing.importSettings.curveSegments
        : 24,
    );
    if (!parsed.ok) return parsed;
    const { meshes, materials, textures } = parsed.value;
    const rows = [
      ...meshes.map((mesh) => ({ sourceKey: meshSourceKey(mesh), kind: 'mesh' })),
      ...materials.map((material) => ({ sourceKey: material.sourceKey, kind: 'material' })),
      ...textures.map((texture) => ({ sourceKey: texture.sourceKey, kind: 'texture' })),
    ];
    if (new Set(rows.map((row) => row.sourceKey)).size !== rows.length)
      return formatFailure('sourceKey', 'duplicate object names; give each object a unique name');
    const previous = new Map(existing?.subAssets?.map((entry) => [entry.sourceKey, entry]));
    const subAssets = rows.map(({ sourceKey, kind }, sourceIndex) => ({
      guid: previous.get(sourceKey)?.guid ?? AssetGuid.format(AssetGuid.random()),
      kind,
      sourceKey,
      sourceIndex,
    }));
    if (!dryRun)
      await writeFile(
        metaPath,
        `${JSON.stringify({ ...existing, schemaVersion: 1, kind: 'external-asset-package', importer: format, source: basename(path), subAssets, importSettings: existing?.importSettings ?? {} }, null, 2)}\n`,
      );
    return ok({ source: path, metaPath, subAssets });
  } catch (cause) {
    return formatFailure('source', cause instanceof Error ? cause.message : String(cause));
  }
}
