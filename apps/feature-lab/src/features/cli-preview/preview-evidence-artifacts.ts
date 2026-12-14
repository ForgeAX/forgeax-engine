import {
  createPreviewArtifactManifest,
  createResourcePreviewReport,
  type PreviewArtifactManifest,
  validatePreviewArtifactManifest,
} from '@forgeax/engine/devkit/preview';
import { defineFeature } from '../../lab/feature';

type Entry = PreviewArtifactManifest['artifacts'][number];

function entry(
  role: Entry['role'],
  kind: Entry['kind'],
  derivedFrom: readonly string[] = [],
): Entry {
  return {
    owner: 'lab',
    kind,
    role,
    uri: `${role}.bin`,
    digest: `sha256:${role}`,
    byteLength: 16,
    mediaType: 'application/octet-stream',
    derivedFrom,
  };
}

const manifest: PreviewArtifactManifest = {
  schemaVersion: '2.0.0',
  identity: {
    runId: 'lab-run',
    snapshotDigest: 'sha256:snapshot',
    subjectDigest: 'sha256:subject',
    presentationDigest: 'sha256:presentation',
    captureId: 'capture-0001',
    frameId: 3,
  },
  artifacts: [
    entry('rhi-tape', 'rhi-tape'),
    entry('capture', 'png', ['sha256:rhi-tape']),
    entry('profile-capture', 'profile-capture'),
    entry('report', 'report', ['sha256:rhi-tape', 'sha256:capture', 'sha256:profile-capture']),
  ],
};

const REQUIRED = ['report', 'rhi-tape', 'capture', 'profile-capture'] as const;

function reason(result: ReturnType<typeof validatePreviewArtifactManifest>): string {
  if (result.ok) return 'ok';
  const detail = result.error.detail as { reason?: string };
  return `${result.error.code}: ${detail.reason ?? ''}`;
}

export default defineFeature({
  title: 'Preview evidence artifacts',
  catalog: 'Preview evidence artifacts',
  kind: 'headless',
  summary:
    'A manifest-v2 preview report binds RHI tape, PNG capture and profile-capture entries to one run/snapshot/subject/frame identity and validates every role, kind, and lineage edge.',
  expect:
    'a complete manifest validates and constructs cleanly; a missing role, a role/kind mismatch, a dangling derivedFrom and a v1 schema are tool-artifact-manifest-invalid; createResourcePreviewReport stamps schemaVersion 1.0.0 and copies artifacts.',
  async run(checks) {
    checks.equal(
      'complete manifest',
      reason(validatePreviewArtifactManifest(manifest, REQUIRED)),
      'ok',
    );
    checks.equal(
      'created manifest version',
      createPreviewArtifactManifest(manifest).schemaVersion,
      '2.0.0',
    );
    const broken: [string, PreviewArtifactManifest, string][] = [
      [
        'missing required role',
        {
          ...manifest,
          artifacts: manifest.artifacts.filter(
            (a) => a.role !== 'profile-capture' && a.role !== 'report',
          ),
        },
        "missing required role 'report'",
      ],
      [
        'role/kind mismatch',
        { ...manifest, artifacts: [entry('capture', 'rhi-tape')] },
        "role 'capture' does not match kind 'rhi-tape'",
      ],
      [
        'dangling derivedFrom',
        { ...manifest, artifacts: [entry('report', 'report', ['sha256:gone'])] },
        "'report' derivedFrom references an unpublished artifact",
      ],
      [
        'v1 schema',
        { ...manifest, schemaVersion: '1.0.0' as never },
        'v1 manifest or unsupported schemaVersion',
      ],
    ];
    for (const [name, value, why] of broken) {
      checks.equal(
        name,
        reason(
          validatePreviewArtifactManifest(value, name === 'missing required role' ? REQUIRED : []),
        ),
        `tool-artifact-manifest-invalid: ${why}`,
      );
    }

    const report = createResourcePreviewReport({
      runId: 'lab-run',
      snapshot: { revision: 1, digest: 'sha256:snapshot' },
      subject: { kind: 'material', guid: 'mat-001', digest: 'sha256:subject' },
      presentation: {
        kind: 'lit-asset',
        geometry: 'handle-sphere',
        skylight: 'engine-canonical',
        directionalLight: 'engine-canonical',
        skybox: 'engine-canonical',
      },
      oracle: {
        status: 'passed',
        subjectBound: true,
        drawCalls: 1,
        dispatches: 0,
        rendererHealthy: true,
        detail: { kind: 'material', rendererHealthy: true },
      },
      artifacts: manifest.artifacts,
    });
    checks.equal(
      'report mediaType',
      report.mediaType,
      'application/vnd.forgeax.resource-preview+json',
    );
    checks.equal('report artifacts copied', report.artifacts.length, manifest.artifacts.length);
  },
});
