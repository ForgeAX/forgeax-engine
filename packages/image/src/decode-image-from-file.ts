import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import type { DecodedImage, ImageError, ImageMeta, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { imageError } from './errors.js';
import { decodeHdr } from './hdr-decoder.js';
import { parseImage } from './parse-image.js';
import type { ExternalAssetPackage } from './to-asset-pack.js';

/**
 * Sidecar JSON shape consumed by decodeImageFromFile. The schema is the
 * external-asset-package $defs from `packages/pack/schema/meta.schema.json`
 * (research F-9). Only the fields required by the Node-side decoder are
 * enumerated here; importSettings remains free-form per plan-strategy R5.
 */
interface SidecarMeta extends Omit<ExternalAssetPackage, 'importSettings'> {
  readonly importSettings: Partial<
    Pick<ImageMeta, 'colorSpace' | 'mipmap' | 'addressMode' | 'filterMode'>
  >;
}

/**
 * Result envelope returned by decodeImageFromFile for PNG/JPG/HDR sources.
 * Carries both the raw DecodedImage POD (for direct uploadTexture consumption)
 * and the parsed ImageMeta POD; HDR sources arrive quantized to 8-bit, so
 * float consumers call decodeHdr directly.
 */
export interface DecodedImageWithMeta {
  readonly decoded: DecodedImage;
  readonly meta: ImageMeta;
}

const EXT_TO_MIME: Readonly<Record<string, 'image/png' | 'image/jpeg' | 'image/vnd.radiance'>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.hdr': 'image/vnd.radiance',
};

function deriveSidecarPath(sourcePath: string): string {
  const dir = dirname(sourcePath);
  // sidecar lives next to source as <source-with-ext>.meta.json
  // (feat-20260521 unify-sidecar-meta-dispatch-by-content; the importer field
  //  in the JSON drives importer dispatch instead of filename suffix).
  return join(dir, `${sourcePath.slice(dir.length + 1)}.meta.json`);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Async file-system entry to the image importer (plan-strategy section 3.2
 * sequence A; AC-17 path (a) sidecar three-way fallback).
 */
export async function decodeImageFromFile(
  sourcePath: string,
): Promise<Result<DecodedImageWithMeta, ImageError>> {
  const decodeFail = (reason: string, path = sourcePath) =>
    err(imageError({ code: 'image-decode-failed', reason, path }));
  const formatFail = (actualMime: string) =>
    err(imageError({ code: 'image-format-unsupported', actualMime, path: sourcePath }));

  const ext = extname(sourcePath).toLowerCase();
  const mime = EXT_TO_MIME[ext];
  if (mime === undefined) return formatFail(`extension '${ext || '<none>'}'`);

  const sidecarPath = deriveSidecarPath(sourcePath);

  try {
    await stat(sourcePath);
  } catch (e) {
    return decodeFail(`failed to read source: ${errorMessage(e)}`);
  }

  try {
    await stat(sidecarPath);
  } catch {
    return err(
      imageError({
        code: 'image-meta-missing',
        sourcePath,
        expectedSidecarPath: sidecarPath,
      }),
    );
  }

  let sidecarText: string;
  try {
    sidecarText = (await readFile(sidecarPath)).toString('utf8');
  } catch (e) {
    return decodeFail(`failed to read sidecar: ${errorMessage(e)}`, sidecarPath);
  }

  let sidecar: SidecarMeta;
  try {
    sidecar = JSON.parse(sidecarText) as SidecarMeta;
  } catch (e) {
    return decodeFail(`sidecar JSON parse failed: ${errorMessage(e)}`, sidecarPath);
  }

  const settings = sidecar.importSettings ?? {};
  const meta: ImageMeta = {
    guid: sidecar.subAssets[0]?.guid ?? '',
    colorSpace: settings.colorSpace ?? 'srgb',
    mipmap: settings.mipmap ?? 'auto',
    addressMode: settings.addressMode ?? 'repeat',
    filterMode: settings.filterMode ?? 'linear',
  };

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(sourcePath));
  } catch (e) {
    return decodeFail(`failed to read source: ${errorMessage(e)}`);
  }

  // .hdr path: delegate to HDR decoder, enforce linear color space
  if (mime === 'image/vnd.radiance') {
    if (meta.colorSpace !== 'linear') {
      return formatFail(`colorSpace conflict: HDR requires linear, got ${meta.colorSpace}`);
    }
    const hdrRes = decodeHdr(bytes);
    if (!hdrRes.ok) return err(hdrRes.error);
    const { width, height, data } = hdrRes.value;
    const rgba8 = new Uint8Array(width * height * 4);
    // convert float to quantised 8-bit for the POD shape (lossy; consumers
    // should use decodeHdr directly for float precision)
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      rgba8[i] = Math.round((v !== undefined ? Math.max(0, Math.min(1, v)) : 0) * 255);
    }
    return ok({
      decoded: {
        bytes: rgba8,
        width,
        height,
        mime: 'image/jpeg',
        colorSpace: 'linear',
        mipmap: false,
      },
      meta,
    });
  }

  const r = parseImage(bytes, mime, {
    colorSpace: meta.colorSpace,
    mipmap: meta.mipmap === 'auto',
    path: sourcePath,
  });
  return r.ok ? ok({ decoded: r.value, meta }) : err(r.error);
}
