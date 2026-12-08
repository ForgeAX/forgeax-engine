import {
  type AssetDecoderContribution,
  type AssetKind,
  err,
  ok,
  type TilesetAsset,
} from '@forgeax/engine-types';

const TILE_ID_MAX = 0x0fffffff;
const FLIP_H_BIT = 1 << 31;
const FLIP_V_BIT = 1 << 30;
const FLIP_D_BIT = 1 << 29;
const FLIP_HEX120_BIT = 1 << 28;

export function encodeTileBits(
  tileId: number,
  flipH: boolean,
  flipV: boolean,
  flipDiagonal: boolean,
  flipHex120: boolean,
): number {
  if (!Number.isInteger(tileId) || tileId < 0 || tileId > TILE_ID_MAX)
    throw new RangeError(
      `encodeTileBits: tileId must be an integer in [0, ${TILE_ID_MAX}]; got ${tileId}`,
    );
  return (
    ((tileId >>> 0) |
      (flipH ? FLIP_H_BIT : 0) |
      (flipV ? FLIP_V_BIT : 0) |
      (flipDiagonal ? FLIP_D_BIT : 0) |
      (flipHex120 ? FLIP_HEX120_BIT : 0)) >>>
    0
  );
}

export function decodeTileBits(packed: number): {
  readonly tileId: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly flipDiagonal: boolean;
  readonly flipHex120: boolean;
} {
  const u = packed >>> 0;
  return {
    tileId: u & TILE_ID_MAX,
    flipH: (u & FLIP_H_BIT) !== 0,
    flipV: (u & FLIP_V_BIT) !== 0,
    flipDiagonal: (u & FLIP_D_BIT) !== 0,
    flipHex120: (u & FLIP_HEX120_BIT) !== 0,
  };
}

/** Decode source atlas edges; AssetsRuntime owns complete admission validation. */
export const tilesetContribution: AssetDecoderContribution<TilesetAsset, 'tileset'> = {
  kind: { kind: 'tileset' } as AssetKind<TilesetAsset, 'tileset'>,
  consumer: 'Renderer native Tilemap source',
  decoder: {
    async decode({ envelope, artifacts }) {
      const invalid = () =>
        err({
          code: 'asset-package-invalid' as const,
          expected: 'a tileset descriptor whose atlas GUIDs exactly match envelope refs',
          hint: 'recook the Tileset descriptor and its declared atlas closure',
          detail: { guid: envelope.guid, reason: 'tileset owner validation failed' },
        });
      const descriptor = envelope.artifacts.body ?? Object.values(envelope.artifacts)[0];
      let payload: unknown = envelope.payload;
      if (descriptor !== undefined) {
        const bytes = await artifacts.read(descriptor);
        if (!bytes.ok) return bytes;
        try {
          payload = JSON.parse(new TextDecoder().decode(bytes.value));
        } catch {
          return invalid();
        }
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload))
        return invalid();
      const source = payload as Record<string, unknown>;
      const atlases = Array.isArray(source.atlases)
        ? source.atlases.map((value) =>
            typeof value === 'number' && Number.isSafeInteger(value) ? envelope.refs[value] : value,
          )
        : undefined;
      if (
        (source.kind !== 'tileset' && (descriptor !== undefined || source.kind !== undefined)) ||
        atlases === undefined ||
        atlases.length === 0 ||
        atlases.length !== envelope.refs.length ||
        atlases.some((atlas, index) => typeof atlas !== 'string' || atlas !== envelope.refs[index])
      )
        return invalid();
      // Grid, regions, pivots and collision metadata share the runtime create/edit gate.
      return ok({ ...source, kind: 'tileset', atlases } as unknown as TilesetAsset);
    },
  },
};
