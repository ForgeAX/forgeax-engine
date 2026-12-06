import { describe, expect, it } from 'vitest';
import { inspectTextureSubject } from '../domains/texture.js';

describe('texture.preview canonical contract', () => {
  it('derives dimensions from the current TextureAsset shape schema', () => {
    const bindingFacts = {
      guid: 'texture-001',
      width: 4,
      height: 2,
      format: 'rgba8unorm',
      colorSpace: 'srgb' as const,
      alpha: true,
      mipLevels: 1,
      channels: 4,
    };
    expect(
      inspectTextureSubject({
        guid: bindingFacts.guid,
        asset: {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 4, height: 2 } },
          format: bindingFacts.format,
          data: new Uint8Array(4 * 2 * 4).fill(255),
          colorSpace: bindingFacts.colorSpace,
          mips: { kind: 'none' },
        },
        ownerFacts: {
          subjectDigest: 'sha256:subject',
          boundDigest: 'sha256:bound',
          uvDigest: 'sha256:uv',
          bindingDigest: 'sha256:binding',
          format: bindingFacts.format,
          colorSpace: bindingFacts.colorSpace,
          filter: 'linear',
          mipCount: 1,
          payloadClass: 'color',
        },
      }),
    ).toMatchObject({ ok: true, value: { dimensions: [4, 2], mipCount: 1 } });
  });

  it('derives packed mip count from the TextureAsset payload', () => {
    expect(
      inspectTextureSubject({
        guid: 'texture-001',
        asset: {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
          format: 'rgba8unorm',
          data: new Uint8Array((16 + 4 + 1) * 4).fill(255),
          colorSpace: 'srgb',
          mips: { kind: 'packed', levelCount: 3 },
        },
        ownerFacts: {
          subjectDigest: 'sha256:subject',
          boundDigest: 'sha256:bound',
          uvDigest: 'sha256:uv',
          bindingDigest: 'sha256:binding',
          format: 'rgba8unorm',
          colorSpace: 'srgb',
          filter: 'linear',
          payloadClass: 'color',
        },
      }),
    ).toMatchObject({ ok: true, value: { dimensions: [4, 4], mipCount: 3 } });
  });

  it('rejects invalid packed mip metadata instead of silently using one level', () => {
    expect(
      inspectTextureSubject({
        guid: 'texture-001',
        asset: {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          data: new Uint8Array([255, 255, 255, 255]),
          colorSpace: 'srgb',
          mips: { kind: 'packed', levelCount: 0 },
        },
        ownerFacts: {
          subjectDigest: 'sha256:subject',
          boundDigest: 'sha256:bound',
          uvDigest: 'sha256:uv',
          bindingDigest: 'sha256:binding',
          format: 'rgba8unorm',
          colorSpace: 'srgb',
          filter: 'linear',
          payloadClass: 'color',
        },
      }),
    ).toMatchObject({ ok: false, error: { code: 'resource-preview-subject-invalid' } });
  });

  it('does not treat the second channel of rg8 as alpha', () => {
    expect(
      inspectTextureSubject({
        guid: 'texture-001',
        asset: {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
          format: 'rg8unorm',
          data: new Uint8Array([255, 0, 255, 0]),
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
        ownerFacts: {
          subjectDigest: 'sha256:subject',
          boundDigest: 'sha256:bound',
          uvDigest: 'sha256:uv',
          bindingDigest: 'sha256:binding',
          format: 'rg8unorm',
          colorSpace: 'linear',
          filter: 'linear',
          mipCount: 1,
        },
      }),
    ).toMatchObject({ ok: true, value: { payloadClass: 'color' } });
  });
});
