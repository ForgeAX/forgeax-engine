import {
  defineTool,
  type SnapshotRef,
  type ToolContribution,
  type ToolSchema,
  type ToolSubjectRef,
} from '@forgeax/engine-tool-runtime';
import { executeMeshPreview } from './domains/mesh.js';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import {
  domainFailure,
  enginePreviewDescriptor,
  type PreviewDomainRunner,
  previewRuntimeUnavailable,
  validateDomainValue,
} from './host.js';
import { isNonemptyString, isRecord, parsePreviewRequest } from './request-schema.js';

export interface MeshSubmeshBinding {
  readonly id: string;
  readonly vertexCount: number;
  readonly indexCount: number;
}

export interface MeshAabb {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface MeshBinding {
  readonly guid: string;
  readonly vertexDigest: string;
  readonly indexDigest: string;
  readonly submeshes: readonly MeshSubmeshBinding[];
  readonly aabb: MeshAabb;
}

export interface MeshPreviewRequest {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly binding: MeshBinding;
}

export interface MeshPreviewReport {
  readonly kind: 'mesh';
  readonly bindingGuid: string;
  readonly submeshCount: number;
  readonly expectedSubmeshCount: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly framing: 'aabb' | 'inverted-aabb';
}

function isSubmeshBinding(value: unknown): value is MeshSubmeshBinding {
  return (
    isRecord(value) &&
    isNonemptyString(value.id) &&
    typeof value.vertexCount === 'number' &&
    Number.isFinite(value.vertexCount) &&
    value.vertexCount > 0 &&
    typeof value.indexCount === 'number' &&
    Number.isFinite(value.indexCount) &&
    value.indexCount > 0
  );
}

function isSubmeshBindings(value: unknown): value is MeshSubmeshBinding[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const entry of value) if (!isSubmeshBinding(entry)) return false;
  return true;
}

function isBoundsVector(value: unknown): value is readonly [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

const meshPreviewArgsSchema: ToolSchema<MeshPreviewRequest> = {
  parse(value) {
    const envelope = parsePreviewRequest(value, 'MeshAsset');
    if (!envelope.ok) return envelope;
    const request = envelope.value;
    const binding = request.binding;
    if (
      !isNonemptyString(binding.vertexDigest) ||
      !isNonemptyString(binding.indexDigest) ||
      !isSubmeshBindings(binding.submeshes) ||
      !isRecord(binding.aabb) ||
      !isBoundsVector(binding.aabb.min) ||
      !isBoundsVector(binding.aabb.max)
    )
      return { ok: false, error: 'expected complete mesh buffers and a valid AABB' };
    const { min, max } = binding.aabb;
    // Zero-thickness bounds (planes, decals, flat panels) are valid subjects;
    // framing clamps their radius. Only inverted or non-finite bounds fail.
    if (min.some((component, index) => !(component <= (max[index] ?? Number.NaN))))
      return { ok: false, error: 'expected complete mesh buffers and a valid AABB' };
    return {
      ok: true,
      value: {
        ...request,
        binding: {
          guid: request.subject.guid,
          vertexDigest: binding.vertexDigest,
          indexDigest: binding.indexDigest,
          submeshes: binding.submeshes,
          aabb: { min: binding.aabb.min, max: binding.aabb.max },
        },
      },
    };
  },
  describe:
    '{"type":"object","required":["subject","snapshot","binding"],"properties":{"subject":{"type":"object","required":["kind","guid"],"properties":{"kind":{"const":"MeshAsset"},"guid":{"type":"string"}}},"snapshot":{"type":"object","required":["revision","digest"]},"binding":{"type":"object","required":["guid","vertexDigest","indexDigest","submeshes","aabb"]}}}',
};

export const meshPreviewDescriptor = enginePreviewDescriptor(
  'mesh',
  'Preview mesh asset',
  'MeshAsset',
  'Draws every bound mesh submesh with neutral material and AABB framing.',
  meshPreviewArgsSchema,
);

export function createMeshPreviewContribution(
  runner: PreviewDomainRunner<MeshPreviewRequest, MeshPreviewReport> = async (request) =>
    previewRuntimeUnavailable(request.subject, request.snapshot, 'mesh'),
): ToolContribution<MeshPreviewRequest, unknown> {
  return defineTool(meshPreviewDescriptor, async (request, context) => {
    const result = await runner(request, context);
    if (!result.ok) return result;
    const report = result.value.report;
    if (
      report.bindingGuid !== request.subject.guid ||
      report.submeshCount !== report.expectedSubmeshCount ||
      report.submeshCount !== request.binding.submeshes.length ||
      report.vertexCount !==
        request.binding.submeshes.reduce((sum, submesh) => sum + submesh.vertexCount, 0) ||
      report.indexCount !==
        request.binding.submeshes.reduce((sum, submesh) => sum + submesh.indexCount, 0) ||
      report.framing !== 'aabb'
    ) {
      return domainFailure(
        'preview-subject-falsified',
        'all requested submeshes and the source AABB to drive the presentation',
        'Reject partial geometry, fallback meshes, and inverted framing before publishing evidence.',
        {
          requestGuid: request.subject.guid,
          reportBindingGuid: report.bindingGuid,
          expectedSubmeshCount: request.binding.submeshes.length,
          actualSubmeshCount: report.submeshCount,
          framing: report.framing,
        },
      );
    }
    return validateDomainValue(result.value, request);
  });
}

export const meshPreview = nativePreviewTool('mesh', executeMeshPreview);
export const meshPreviewPlugin = nativePreviewPlugin('mesh', meshPreview);
export default meshPreviewPlugin;
