import type { SnapshotRef, ToolContribution, ToolSubjectRef } from '@forgeax/engine-tool-runtime';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import { executeTexturePreview } from './domains/texture.js';
import {
  createPreviewContribution,
  enginePreviewDescriptor,
  isNonemptyString,
  isSafeInteger,
  type PreviewDomainRunner,
  previewArgsSchema,
} from './host.js';

export type TextureColorSpace = 'linear' | 'srgb' | 'hdr';

export interface TextureBinding {
  readonly guid: string;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly colorSpace: TextureColorSpace;
  readonly alpha: boolean;
  readonly mipLevels: number;
  readonly channels: number;
}

export interface TexturePreviewRequest {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly binding: TextureBinding;
}

export interface TexturePreviewReport {
  readonly kind: 'texture';
  readonly bindingGuid: string;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly colorSpace: TextureColorSpace;
  readonly alpha: boolean;
  readonly mipLevels: number;
  readonly channels: number;
  readonly aspectRatio: number;
  readonly checkerPixels: number;
  readonly subjectNonBlackPixels: number;
}

const COLOR_SPACES = new Set<string>(['linear', 'srgb', 'hdr']);
const isPosInt = (v: unknown): v is number => isSafeInteger(v) && v >= 1;

const texturePreviewArgsSchema = previewArgsSchema<TexturePreviewRequest>(
  'TextureAsset',
  ['guid', 'width', 'height', 'format', 'colorSpace', 'alpha', 'mipLevels', 'channels'],
  (request) => {
    const { width, height, format, colorSpace, alpha, mipLevels, channels } = request.binding;
    if (
      !isPosInt(width) ||
      !isPosInt(height) ||
      !isNonemptyString(format) ||
      typeof colorSpace !== 'string' ||
      !COLOR_SPACES.has(colorSpace) ||
      typeof alpha !== 'boolean' ||
      !isPosInt(mipLevels) ||
      !isPosInt(channels) ||
      channels > 4
    )
      return {
        ok: false,
        error: 'expected complete texture dimensions, format, and color-space facts',
      };
    return {
      ok: true,
      value: {
        ...request,
        binding: {
          guid: request.subject.guid,
          width,
          height,
          format,
          colorSpace: colorSpace as TextureColorSpace,
          alpha,
          mipLevels,
          channels,
        },
      },
    };
  },
);

export const texturePreviewDescriptor = enginePreviewDescriptor(
  'texture',
  'Preview texture asset',
  'TextureAsset',
  'Presents one texture on an aspect-correct quad with alpha checker evidence.',
  texturePreviewArgsSchema,
);

export function createTexturePreviewContribution(
  runner?: PreviewDomainRunner<TexturePreviewRequest, TexturePreviewReport>,
): ToolContribution<TexturePreviewRequest, unknown> {
  return createPreviewContribution('texture', texturePreviewDescriptor, runner, (req, report) => {
    const b = req.binding;
    return report.bindingGuid !== req.subject.guid ||
      report.width !== b.width ||
      report.height !== b.height ||
      report.format !== b.format ||
      report.colorSpace !== b.colorSpace ||
      report.alpha !== b.alpha ||
      report.mipLevels !== b.mipLevels ||
      report.channels !== b.channels ||
      report.aspectRatio !== b.width / b.height ||
      report.checkerPixels <= 0 ||
      report.subjectNonBlackPixels <= 0
      ? {
          expected: 'the texture binding facts and aspect-correct checker presentation to agree',
          hint: 'Reject texture replacement, color-space drift, and background-only captures.',
          detail: {
            requestGuid: req.subject.guid,
            reportBindingGuid: report.bindingGuid,
            expectedFormat: b.format,
            actualFormat: report.format,
            expectedColorSpace: b.colorSpace,
            actualColorSpace: report.colorSpace,
            expectedAspectRatio: b.width / b.height,
            actualAspectRatio: report.aspectRatio,
          },
        }
      : undefined;
  });
}

export const texturePreview = nativePreviewTool('texture', executeTexturePreview);
export const texturePreviewPlugin = nativePreviewPlugin('texture', texturePreview);
export default texturePreviewPlugin;
