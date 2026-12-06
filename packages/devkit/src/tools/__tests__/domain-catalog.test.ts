import { describe, expect, it } from 'vitest';
import { createPackAuthoringContributions } from '../pack-contributions.js';
import { nativePreviewTools } from '../preview-catalog.js';
import { createUnifiedCommandContributions } from '../unified-contributions.js';

describe('domain preview catalog', () => {
  it('discovers four explicit domain descriptors and no retired preview.run alias', () => {
    const ids = [
      ...createUnifiedCommandContributions(),
      ...createPackAuthoringContributions(),
      ...nativePreviewTools,
    ].map((contribution) => contribution.descriptor.id);
    for (const id of [
      'project.build',
      'asset.plugin.create',
      'project.root.set',
      'asset.plugin.inspect',
      'asset.list',
      'asset.inspect',
      'asset.resolve',
      'asset.verify',
      'asset.material.preview',
      'asset.mesh.preview',
      'asset.vfx.preview',
      'asset.texture.preview',
    ]) {
      expect(ids).toContain(id);
    }
    expect(ids).not.toContain('preview.run');
  });

  it('keeps domain descriptors bound to one host realm and GUID-only inputs', () => {
    const domains = nativePreviewTools.map(({ descriptor }) => descriptor);
    expect(domains.map((descriptor) => descriptor.id)).toEqual([
      'asset.material.preview',
      'asset.mesh.preview',
      'asset.vfx.preview',
      'asset.texture.preview',
    ]);
    for (const descriptor of domains) {
      expect(descriptor.realm).toBe('host');
      expect(descriptor.evidence).toEqual(
        expect.arrayContaining(['rhi-tape', 'png', 'profile-capture']),
      );
      expect(descriptor.evidence).toHaveLength(3);
      expect(descriptor.argsSchema.describe).toContain('"required":["guid"]');
      expect(descriptor.argsSchema.describe).not.toContain('"binding"');
    }
  });
});
