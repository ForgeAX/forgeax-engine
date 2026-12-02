import type { SnapshotRef, ToolContribution, ToolSubjectRef } from '@forgeax/engine-tool-runtime';
import { executeMeshPreview } from './domains/mesh.js';
import { finiteVector, nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import {
  createPreviewContribution,
  enginePreviewDescriptor,
  isNonemptyString,
  isRecord,
  type PreviewDomainRunner,
  previewArgsSchema,
} from './host.js';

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

const isPosFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;

function isSubmeshBindings(value: unknown): value is MeshSubmeshBinding[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (e) =>
        isRecord(e) &&
        isNonemptyString(e.id) &&
        isPosFinite(e.vertexCount) &&
        isPosFinite(e.indexCount),
    )
  );
}

const meshPreviewArgsSchema = previewArgsSchema<MeshPreviewRequest>(
  'MeshAsset',
  ['guid', 'vertexDigest', 'indexDigest', 'submeshes', 'aabb'],
  (request) => {
    const { vertexDigest, indexDigest, submeshes, aabb } = request.binding;
    const min = isRecord(aabb) ? finiteVector(aabb.min, 3) : undefined;
    const max = isRecord(aabb) ? finiteVector(aabb.max, 3) : undefined;
    if (
      !isNonemptyString(vertexDigest) ||
      !isNonemptyString(indexDigest) ||
      !isSubmeshBindings(submeshes) ||
      !min ||
      !max ||
      // Zero-thickness bounds (planes, decals, flat panels) are valid subjects;
      // framing clamps their radius. Only inverted or non-finite bounds fail.
      min.some((c, i) => !(c <= (max[i] ?? Number.NaN)))
    )
      return { ok: false, error: 'expected complete mesh buffers and a valid AABB' };
    return {
      ok: true,
      value: {
        ...request,
        binding: {
          guid: request.subject.guid,
          vertexDigest,
          indexDigest,
          submeshes,
          aabb: {
            min: min as unknown as readonly [number, number, number],
            max: max as unknown as readonly [number, number, number],
          },
        },
      },
    };
  },
);

export const meshPreviewDescriptor = enginePreviewDescriptor(
  'mesh',
  'Preview mesh asset',
  'MeshAsset',
  'Draws every bound mesh submesh with neutral material and AABB framing.',
  meshPreviewArgsSchema,
);

export function createMeshPreviewContribution(
  runner?: PreviewDomainRunner<MeshPreviewRequest, MeshPreviewReport>,
): ToolContribution<MeshPreviewRequest, unknown> {
  return createPreviewContribution('mesh', meshPreviewDescriptor, runner, (request, report) =>
    report.bindingGuid !== request.subject.guid ||
    report.submeshCount !== report.expectedSubmeshCount ||
    report.submeshCount !== request.binding.submeshes.length ||
    report.vertexCount !==
      request.binding.submeshes.reduce((sum, submesh) => sum + submesh.vertexCount, 0) ||
    report.indexCount !==
      request.binding.submeshes.reduce((sum, submesh) => sum + submesh.indexCount, 0) ||
    report.framing !== 'aabb'
      ? {
          expected: 'all requested submeshes and the source AABB to drive the presentation',
          hint: 'Reject partial geometry, fallback meshes, and inverted framing before publishing evidence.',
          detail: {
            requestGuid: request.subject.guid,
            reportBindingGuid: report.bindingGuid,
            expectedSubmeshCount: request.binding.submeshes.length,
            actualSubmeshCount: report.submeshCount,
            framing: report.framing,
          },
        }
      : undefined,
  );
}

export const meshPreview = nativePreviewTool('mesh', executeMeshPreview);
export const meshPreviewPlugin = nativePreviewPlugin('mesh', meshPreview);
export default meshPreviewPlugin;
