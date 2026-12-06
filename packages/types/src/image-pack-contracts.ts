// Image and Pack error contracts plus AssetGuid identity.

import { DomainError } from './domain-error.js';

/** Closed code union, derived from the detail map below. */
interface ImageErrorDetailByCode {
  'image-decode-failed': {
    readonly reason: string;
    readonly path?: string;
  };
  'image-format-unsupported': {
    readonly actualMime: string;
    readonly path?: string;
    readonly formatColorSpaceConflict?: {
      readonly format: string;
      readonly colorSpace: 'srgb' | 'linear';
      readonly expected: 'srgb' | 'linear';
    };
  };
  'image-dimension-out-of-bounds': {
    readonly requested: { readonly width: number; readonly height: number };
    readonly limit: number;
  };
  'image-meta-missing': {
    readonly sourcePath: string;
    readonly expectedSidecarPath: string;
  };
  'image-hdr-decode-failed': {
    readonly reason: string;
    readonly path?: string;
  };
  'atlas-empty-input': {
    readonly receivedCount: number;
  };
  'atlas-size-exceeded': {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly maxAtlasSize: number;
  };
  'atlas-region-mismatch': {
    readonly name: string;
    readonly regionsTotalPixels: number;
    readonly atlasPixels: number;
  };
  /** Programmatic RGBA8 authoring failure projected through ImageError. */
  'image-surface-invalid': {
    readonly operation:
      | 'create'
      | 'set-pixel'
      | 'fill-rect'
      | 'fill-circle'
      | 'blit'
      | 'noise'
      | 'to-asset';
    readonly field: string;
    readonly value: string | number;
    readonly expected: string;
  };
}

export type ImageErrorCode = keyof ImageErrorDetailByCode;

/** Detail union projected from one code-to-payload map. */
export type ImageErrorDetailFor<C extends ImageErrorCode> = Readonly<{ code: C }> &
  ImageErrorDetailByCode[C];

export type ImageErrorDetail = {
  [C in ImageErrorCode]: ImageErrorDetailFor<C>;
}[ImageErrorCode];

/** Correlated error envelope. */
export type ImageErrorFor<C extends ImageErrorCode> = Error & {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: ImageErrorDetailFor<C>;
};

export type ImageError = {
  [C in ImageErrorCode]: ImageErrorFor<C>;
}[ImageErrorCode];

export const IMAGE_ERROR_HINTS: Readonly<Record<ImageErrorCode, string>> = {
  'image-decode-failed':
    'check file integrity; re-export from DCC tool (Photoshop / GIMP / Aseprite); dimensions > 0 + valid PNG / JPG header bytes',
  'image-format-unsupported':
    'supports PNG / JPG / TGA true-color sources; convert unsupported formats with: magick convert <input> <output>.png; check importSettings.colorSpace consistency with format family if formatColorSpaceConflict present',
  'image-dimension-out-of-bounds':
    'downscale source under device caps (typical maxTextureDimension2D = 8192 / 16384); use mipmap chain instead of larger source if lod is the goal',
  'image-meta-missing': 'run: forgeax asset import <path> --root <project> --json',
  'image-hdr-decode-failed':
    'check .hdr file integrity; verify Radiance RGBE header magic (#?RADIANCE) and FORMAT=32-bit_rle_rgbe header field; ensure file was not truncated',
  'atlas-empty-input':
    'verify forgeax asset atlas --input <glob> --name <prefix> --output <dir> --root <project> matches at least 1 PNG on disk; run `ls <glob>` to inspect the resolved file set; add the missing sprite source or fix the glob pattern',
  'atlas-size-exceeded':
    'downscale the source PNG so width * height <= maxAtlasSize^2 (default 4096); or split sprites across multiple atlas runs (forgeax asset atlas --input <subset-glob> --name <other-prefix> --output <dir> --root <project>); or raise the cap via --max-atlas-size 8192 if device caps allow it',
  'atlas-region-mismatch':
    'shelfPack returned regions exceeding atlas footprint — packer safety net; file a forgeax-engine bug; rerun forgeax asset atlas with a smaller input set or lower --max-atlas-size as temporary recovery',
  'image-surface-invalid':
    'repair the PixelSurface authoring input named in err.detail; use positive integer dimensions, finite RGBA8 values, and a finite noise seed, then rerun the image producer',
};

export const IMAGE_ERROR_EXPECTED: Readonly<Record<ImageErrorCode, string>> = {
  'image-decode-failed': 'PNG / JPG byte stream decodes successfully',
  'image-format-unsupported':
    "mime is one of ['image/png', 'image/jpeg']; uploadTexture format <-> colorSpace family agrees",
  'image-dimension-out-of-bounds':
    'width and height fall under device caps maxTextureDimension2D (or 16384 hard cap)',
  'image-meta-missing':
    "<source>.meta.json sidecar (importer: 'image') exists in the same directory",
  'image-hdr-decode-failed': 'Radiance RGBE header is valid and pixel data decodes successfully',
  'atlas-empty-input': 'images.length >= 1',
  'atlas-size-exceeded':
    'image width x height <= maxAtlasSize^2 and each image fits in the atlas footprint',
  'atlas-region-mismatch': 'sum(regions[i].w x regions[i].h) <= atlasWidth x atlasHeight',
  'image-surface-invalid':
    'PixelSurface dimensions and authoring inputs satisfy the RGBA8 contract',
};

/** Runtime implementation of the correlated `ImageErrorFor<C>` envelope. */
export class ImageErrorImpl<C extends ImageErrorCode = ImageErrorCode>
  extends DomainError<C, ImageErrorDetailFor<C>>
  implements ImageErrorFor<C>
{
  declare readonly detail: ImageErrorDetailFor<C>;

  constructor(detail: ImageErrorDetailFor<C>, expected = IMAGE_ERROR_EXPECTED[detail.code]) {
    const code = detail.code;
    const hint = IMAGE_ERROR_HINTS[code];
    super('ImageError', code, expected, hint, detail);
  }
}

/** Construct a structured image error while preserving its code/detail pair. */
export function imageError<C extends ImageErrorCode>(
  detail: ImageErrorDetailFor<C>,
  expected?: string,
): ImageErrorFor<C> {
  return new ImageErrorImpl<C>(detail, expected);
}

/** Image color-space discriminator). */
export type ImageColorSpace = 'srgb' | 'linear';

/** Image importer settings POD. */
export interface ImageMeta {
  readonly guid: string;
  readonly colorSpace: ImageColorSpace;
  readonly mipmap: 'auto' | 'none';
  readonly addressMode: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly filterMode: 'nearest' | 'linear';
  /** Optional asset-owned cooked-payload target dimension. */
  readonly downscaleMaxDimension?: number;
}

/** Decoded image POD. */
export interface DecodedImage {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly mime: 'image/jpeg' | 'image/png' | 'image/x-tga';
  readonly colorSpace: ImageColorSpace;
  readonly mipmap: boolean;
}

/** 16-byte UUID brand for disk-layer asset identification. RFC 4122 UUIDv7 wire form. */
export type AssetGuid = Uint8Array & { readonly __guidBrand: 'AssetGuid' };

/** UUID dash-form spelling shared by authoring and runtime admission; case and version are unrestricted. */
export function isValidAssetGuidString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

/** Closed PackErrorCode union — 14 members. */
export type PackErrorCode = keyof typeof PACK_ERROR_HINTS;

export interface PackSchemaDiagnostic {
  readonly instancePath: string;
  readonly message: string;
  readonly keyword?: string;
  readonly schemaPath?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type PackErrorDetail =
  | {
      readonly code: 'pack-module-not-found';
      readonly sourcePath: string;
      readonly specifier: string;
    }
  | {
      /** Absolute or relative path to the malformed .meta.json file. */
      readonly path: string;
      /** ajv validation errors produced by validateMeta(). */
      readonly ajvErrors: readonly PackSchemaDiagnostic[];
    }
  | {
      /** Absolute or relative path to the malformed .pack.json file. */
      readonly path: string;
      /** Validation errors for the source document. */
      readonly ajvErrors: readonly PackSchemaDiagnostic[];
      /** Optional human-readable reason category. */
      readonly reason?: string;
    }
  | {
      /** The raw string value that failed UUID validation. */
      readonly raw: string;
      /** Human-readable reason (e.g. 'expected 36-char RFC 4122 dash-form UUID'). */
      readonly reason: string;
    }
  | {
      /** Path of the .meta.json that has no corresponding source file. */
      readonly metaPath: string;
      /** Path that was expected to exist as a source file. */
      readonly expectedFile: string;
    }
  | {
      /** Path of the source file that has no accompanying .meta.json. */
      readonly filePath: string;
    }
  | {
      /** The two .pack.json paths that both declare the same GUID (tuple, always length 2). */
      readonly paths: readonly [string, string];
      /** The colliding GUID dash-form string. */
      readonly guid: string;
    }
  | {
      readonly code: 'pack-cyclic-reference';
      readonly kind: 'childof' | 'mount-asset';
      /** Cycle path as ordered identifier strings; first === last. */
      readonly cycle: readonly string[];
    }
  | {
      /** Path of the .meta.json declaring the out-of-range sourceIndex. */
      readonly metaPath: string;
      /** The declared sourceIndex value. */
      readonly sourceIndex: number;
      /** The maximum valid sourceIndex (exclusive upper bound = source count). */
      readonly max: number;
    }
  | {
      /** Discriminated code for material payload schema mismatch. */
      readonly code: 'payload-schema-mismatch';
      /** GUID of the offending material asset. */
      readonly guid: string;
      /** ajv validation errors for the material payload. */
      readonly errors: readonly PackSchemaDiagnostic[];
    }
  | {
      readonly code: 'pack-mount-localid-overlap';
      /** Overlapping LocalEntityId values (sorted ascending). */
      readonly overlapping: readonly number[];
      /** Source labels for the conflicting windows. */
      readonly sources: readonly string[];
    }
  | {
      readonly code: 'pack-mount-count-mismatch';
      /** localId of the offending mount within its parent SceneAsset. */
      readonly mountLocalId: number;
      /** memberCount declared on the mount. */
      readonly declared: number;
      /** Actual entities[].length resolved from the referenced child SceneAsset. */
      readonly actual: number;
    }
  | {
      readonly code: 'pack-mount-override-localid-out-of-range';
      /** override.localId that fell outside the mount's member window. */
      readonly overrideLocalId: number;
      /** localId of the parent mount. */
      readonly mountLocalId: number;
      /** memberCount of the parent mount (window upper bound, exclusive). */
      readonly memberCount: number;
    }
  | {
      readonly code: 'pack-mount-override-unknown-field';
      /** Component name on which the override was authored. */
      readonly comp: string;
      /** Unknown field name. */
      readonly field: string;
      /** localId of the parent mount carrying the override. */
      readonly mountLocalId: number;
    };

/** Per-code .hint string literals SSOT. PackErrorCode derives from these keys, so every admitted code has a hint. */
export const PACK_ERROR_HINTS = {
  'pack-module-not-found':
    'correct the import relative to detail.sourcePath, or install the named package in the project, then rebuild',
  'pack-malformed-meta':
    'repair detail.path using detail.ajvErrors (instancePath, keyword and params); validate the complete sidecar against meta.schema.json',
  'pack-malformed-pack':
    'check all asset guid and refs[] fields are 36-char dash-form UUIDs; validate with pack.schema.json',
  'pack-guid-malformed':
    'use AssetGuid.random() or a UUIDv7 generator; all GUID fields must be 36-char RFC 4122 dash-form',
  'pack-orphan-meta': 'remove the orphan .meta.json or add the missing source file next to it',
  'pack-meta-missing':
    'run forgeax asset list --root <project> --json to list source files without .meta.json',
  'pack-guid-collision':
    'run forgeax asset verify --root <project> --json to list all GUID collisions; each GUID must be globally unique',
  'pack-cyclic-reference':
    'run forgeax asset verify --root <project> --json to print the cycle path; break the cycle by removing a refs[] entry',
  'pack-subasset-index-out-of-range':
    'check subAssets[].sourceIndex does not exceed the actual sub-image count in the source file',
  'payload-schema-mismatch':
    'material asset payload failed schema validation; check paramSchema entries all use valid types from MATERIAL_PARAM_TYPES and materialShader is a non-empty string',
  'pack-mount-localid-overlap':
    'check parent SceneAsset.mounts[].memberFirst windows do not overlap with each other or with entities[].localId; rebuild mount sidecar after the child SceneAsset reimport',
  'pack-mount-count-mismatch':
    'mount.memberCount must equal the referenced child SceneAsset totalSlots (entities.length + sum(mounts[].memberCount) + mounts.length); rebuild mount sidecar via forgeax asset verify --root <project> --json after the child SceneAsset reimport',
  'pack-mount-override-localid-out-of-range':
    'override.localId must be in [0, mount.memberCount); shrink the override or extend memberCount to match the child SceneAsset',
  'pack-mount-override-unknown-field':
    'override.comp / override.field must match a defined component schema; check defineComponent registry or rebuild mount sidecar after the child SceneAsset reimport',
} as const;
