import { isValidAssetGuidString } from '@forgeax/engine-types';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { uuidv7obj } from 'uuidv7';
import { PackError } from './errors.js';

/** Asset byte identity is declared by the realm-neutral Types contract. */
export type AssetGuid = import('@forgeax/engine-types').AssetGuid;

/** Pack-level identity. It is intentionally not assignable to AssetGuid. */
export type PackageId = Uint8Array & { readonly __packageIdBrand: 'PackageId' };

/** Minimal Result alias for this module (structurally compatible with ScanResult). */
export type GuidResult<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

function brand(bytes: Uint8Array): AssetGuid {
  return bytes as AssetGuid;
}

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToDashForm(bytes: Uint8Array): string {
  const h = HEX_BYTE;
  // biome-ignore lint/style/noNonNullAssertion: length guaranteed 16
  return `${h[bytes[0]!]}${h[bytes[1]!]}${h[bytes[2]!]}${h[bytes[3]!]}-${h[bytes[4]!]}${h[bytes[5]!]}-${h[bytes[6]!]}${h[bytes[7]!]}-${h[bytes[8]!]}${h[bytes[9]!]}-${h[bytes[10]!]}${h[bytes[11]!]}${h[bytes[12]!]}${h[bytes[13]!]}${h[bytes[14]!]}${h[bytes[15]!]}`;
}

/** Stable author-owned output identity. Paths and payloads are not identity inputs. */
export const PACK_SOURCE_KEY_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

export function isValidPackSourceKey(value: unknown): value is string {
  return typeof value === 'string' && PACK_SOURCE_KEY_RE.test(value);
}

/** Nearest valid key for a rejected one: camelCase and spaces become kebab-case. */
export function suggestPackSourceKey(value: string): string | undefined {
  const suggestion = value
    .split('/')
    .map((segment) =>
      segment
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, ''),
    )
    .filter((segment) => segment.length > 0)
    .join('/');
  return isValidPackSourceKey(suggestion) ? suggestion : undefined;
}

/** The one `pack-source-key-invalid` report; callers add where the key came from. */
export function packSourceKeyFailure(
  sourceKey: unknown,
  where: Readonly<Record<string, unknown>> = {},
): {
  readonly code: 'pack-source-key-invalid';
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>>;
} {
  const suggestedSourceKey =
    typeof sourceKey === 'string' ? suggestPackSourceKey(sourceKey) : undefined;
  return {
    code: 'pack-source-key-invalid',
    expected: `a sourceKey of "/"-separated lower-case segments, each starting with a-z or 0-9 and containing only a-z, 0-9, ".", "_" or "-" (${PACK_SOURCE_KEY_RE.source.replaceAll('\\/', '/')})`,
    hint: `${
      suggestedSourceKey === undefined
        ? 'use a lower-case kebab-case key such as "material/rock-light"'
        : `use kebab-case: ${JSON.stringify(suggestedSourceKey)}`
    }; keys built from camelCase names need the same conversion wherever the output is produced and derived`,
    detail: {
      ...where,
      sourceKey,
      ...(suggestedSourceKey === undefined ? {} : { suggestedSourceKey }),
    },
  };
}

function dashFormToBytes(dashForm: string): Uint8Array {
  const hex = dashForm.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function randomUuidBytes(): Uint8Array {
  const uuid = uuidv7obj();
  const bytes = new Uint8Array(16);
  bytes.set(uuid.bytes);
  return bytes;
}

function packageId(value: Uint8Array): PackageId {
  return value as PackageId;
}

/** Utilities for the pack-level UUID identity. */
export const PackageId = {
  parse(dashForm: string): GuidResult<PackageId, PackError> {
    const parsed = AssetGuid.parse(dashForm);
    return parsed.ok ? { ok: true, value: packageId(parsed.value) } : parsed;
  },
  format(value: PackageId): string {
    return bytesToDashForm(value);
  },
  random(): PackageId {
    return packageId(randomUuidBytes());
  },
} as const;

function derivedGuid(namespace: PackageId, sourceKey: string): AssetGuid {
  if (!(namespace instanceof Uint8Array) || namespace.byteLength !== 16)
    throw new TypeError('AssetGuid.derive requires a 16-byte PackageId');
  if (!isValidPackSourceKey(sourceKey)) {
    // A thrown programmer error still carries the structured fields, so Pack
    // build and CLI boundaries forward it instead of reducing it to a message.
    const failure = packSourceKeyFailure(sourceKey, { operation: 'AssetGuid.derive' });
    throw Object.assign(
      new TypeError(
        `AssetGuid.derive received invalid sourceKey ${JSON.stringify(sourceKey)}; ${failure.hint}`,
      ),
      failure,
    );
  }
  const nameBytes = new TextEncoder().encode(sourceKey);
  const input = new Uint8Array(namespace.byteLength + nameBytes.byteLength);
  input.set(namespace, 0);
  input.set(nameBytes, namespace.byteLength);
  const result = sha1(input).slice(0, 16);
  // RFC 4122: UUID version 5, RFC variant.
  result[6] = ((result[6] ?? 0) & 0x0f) | 0x50;
  result[8] = ((result[8] ?? 0) & 0x3f) | 0x80;
  return brand(result);
}

/**
 * Utilities for the AssetGuid branded 16-byte UUID type.
 * Declare the type via `import type { AssetGuid } from '@forgeax/engine-pack/guid'`
 * or `import type { AssetGuid } from '@forgeax/engine-types'`.
 */
export const AssetGuid = {
  /**
   * Parse a 36-char RFC 4122 dash-form UUID string into an AssetGuid.
   * Returns Ok(AssetGuid) on success or Err(PackError) with code 'pack-guid-malformed' on failure.
   * Never throws for expected failures (requirements §4.2 / §14 / charter proposition 4).
   */
  parse(dashForm: string): GuidResult<AssetGuid, PackError> {
    if (!isValidAssetGuidString(dashForm))
      return {
        ok: false,
        error: new PackError({
          code: 'pack-guid-malformed',
          expected: '36-char RFC 4122 dash-form UUID',
          hint: 'use AssetGuid.random() or a UUIDv7 generator; all GUID fields must be 36-char RFC 4122 dash-form',
          detail: {
            raw: dashForm,
            reason: 'expected 36-char RFC 4122 dash-form UUID',
          },
        }),
      };
    return { ok: true, value: brand(dashFormToBytes(dashForm)) };
  },

  /**
   * Format an AssetGuid as a 36-char RFC 4122 lowercase dash-form string.
   */
  format(guid: AssetGuid): string {
    return bytesToDashForm(guid);
  },

  /**
   * Test byte-by-byte equality between two AssetGuids.
   */
  equals(a: AssetGuid, b: AssetGuid): boolean {
    for (let i = 0; i < 16; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  },

  /**
   * Mint a new time-ordered UUIDv7 as an AssetGuid.
   * Works in both Node.js and browser environments.
   */
  random(): AssetGuid {
    return brand(randomUuidBytes());
  },

  /** Derive the stable UUIDv5 projection for one Pack subject and sourceKey. */
  derive(namespace: PackageId, sourceKey: string): AssetGuid {
    return derivedGuid(namespace, sourceKey);
  },
} as const;

/** Prefix of the sourceKey that names a texture by its content instead of its source. */
export const TEXTURE_CONTENT_SOURCE_KEY_PREFIX = 'texture-content/';

const TEXTURE_CONTENT_NAMESPACE = packageId(
  dashFormToBytes('8d5e2f4a-6b1c-5d3e-9a7f-0c2b4e6d8f1a'),
);

/**
 * Identity of a texture defined only by what the runtime receives: the source
 * bytes and every setting that changes how they decode. Equal inputs yield the
 * same GUID in every producer package, so packages that embed the same image
 * for the same use declare one shared texture; any difference in bytes or
 * settings (an sRGB colour map versus the same bytes read as a linear normal
 * map) yields a different identity. Samplers are separate assets and are not
 * part of it.
 */
export function textureContentIdentity(
  bytes: Uint8Array,
  settings: Readonly<Record<string, string | number | boolean>>,
): { readonly sourceKey: string; readonly guid: string } {
  const header = new TextEncoder().encode(
    `${JSON.stringify(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))}\n`,
  );
  const digest = sha256.create().update(header).update(bytes).digest();
  const sourceKey = `${TEXTURE_CONTENT_SOURCE_KEY_PREFIX}${bytesToHex(digest)}`;
  return {
    sourceKey,
    guid: AssetGuid.format(AssetGuid.derive(TEXTURE_CONTENT_NAMESPACE, sourceKey)),
  };
}

/**
 * True when a declared output is a content-identified texture whose GUID is the
 * one its sourceKey derives. Only such declarations may appear in more than one
 * producer package; they describe the same bytes decoded the same way.
 */
export function isTextureContentDeclaration(output: {
  readonly guid: string;
  readonly kind: string;
  readonly sourceKey?: string | undefined;
}): boolean {
  const key = output.sourceKey;
  if (output.kind !== 'texture' || key === undefined) return false;
  if (!key.startsWith(TEXTURE_CONTENT_SOURCE_KEY_PREFIX) || !isValidPackSourceKey(key))
    return false;
  return (
    AssetGuid.format(AssetGuid.derive(TEXTURE_CONTENT_NAMESPACE, key)) === output.guid.toLowerCase()
  );
}
