import type { SnapshotRef, ToolContribution, ToolSubjectRef } from '@forgeax/engine-tool-runtime';
import { executeMaterialPreview } from './domains/material.js';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import {
  createPreviewContribution,
  enginePreviewDescriptor,
  isNonemptyString,
  isStringArray,
  type PreviewDomainRunner,
  previewArgsSchema,
} from './host.js';

export interface MaterialBinding {
  readonly guid: string;
  readonly programDigest: string;
  readonly bindings: readonly string[];
}

export interface MaterialPreviewRequest {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly binding: MaterialBinding;
}

export interface MaterialPreviewReport {
  readonly kind: 'material';
  readonly bindingGuid: string;
  readonly programDigest: string;
  readonly backgroundNonBlackPixels: number;
  readonly subjectNonBlackPixels: number;
  readonly presentation: 'sphere-studio';
}

const materialPreviewArgsSchema = previewArgsSchema<MaterialPreviewRequest>(
  'MaterialAsset',
  ['guid', 'programDigest', 'bindings'],
  (request) => {
    const { programDigest, bindings } = request.binding;
    if (!isNonemptyString(programDigest) || !isStringArray(bindings) || bindings.length === 0)
      return { ok: false, error: 'expected a bound MaterialAsset program and bindings' };
    return {
      ok: true,
      value: { ...request, binding: { guid: request.subject.guid, programDigest, bindings } },
    };
  },
);

export const materialPreviewDescriptor = enginePreviewDescriptor(
  'material',
  'Preview material asset',
  'MaterialAsset',
  'Renders one bound MaterialAsset on the fixed studio sphere presentation.',
  materialPreviewArgsSchema,
);

export function createMaterialPreviewContribution(
  runner?: PreviewDomainRunner<MaterialPreviewRequest, MaterialPreviewReport>,
): ToolContribution<MaterialPreviewRequest, unknown> {
  return createPreviewContribution('material', materialPreviewDescriptor, runner, (req, report) =>
    report.bindingGuid !== req.subject.guid ||
    report.subjectNonBlackPixels <= 0 ||
    report.backgroundNonBlackPixels <= 0 ||
    report.presentation !== 'sphere-studio'
      ? {
          expected:
            'the requested material subject to render with a non-background studio presentation',
          hint: 'Reject fallback geometry, disconnected bindings, and background-only captures.',
          detail: {
            requestGuid: req.subject.guid,
            reportBindingGuid: report.bindingGuid,
            subjectNonBlackPixels: report.subjectNonBlackPixels,
            backgroundNonBlackPixels: report.backgroundNonBlackPixels,
          },
        }
      : undefined,
  );
}

export const materialPreview = nativePreviewTool('material', executeMaterialPreview);
export const materialPreviewPlugin = nativePreviewPlugin('material', materialPreview);
export default materialPreviewPlugin;
