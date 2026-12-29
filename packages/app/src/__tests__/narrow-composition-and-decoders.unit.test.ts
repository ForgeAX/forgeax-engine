import {
  AssetRegistry,
  createCatalogSource,
  defineAssetKind,
} from '@forgeax/engine-assets-runtime';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createAssetRuntimeAssembly } from '../asset-runtime-catalog';
import { assembleAssetRuntime } from '../asset-runtime-core';
import { coreEngineProfile } from '../internal/engine-core-profile';
import { engineProfile } from '../internal/engine-profile';

describe('explicit narrow composition and asset decoder assembly', () => {
  it('installs only explicit decoders in explicit mode without silently reinstalling defaults', () => {
    const registry = new AssetRegistry({ shaderRegistry: {} as never });
    const customKind = defineAssetKind<{ kind: 'custom-narrow' }>('custom-narrow');
    const customDecoder = {
      kind: customKind,
      consumer: 'test',
      decoder: { decode: async () => ok({ kind: 'custom-narrow' as const }) },
    };

    const assembly = createAssetRuntimeAssembly(registry, {
      catalogSource: createCatalogSource({ entries: [] }),
      decoderMode: 'explicit',
      decoderContributions: [customDecoder],
    }).unwrap();

    try {
      expect(assembly.decoderContributions).toHaveLength(1);
      expect(assembly.decoderContributions[0]?.kind.kind).toBe('custom-narrow');
      // Optional default decoders (e.g. audio) were NOT installed silently.
      const audioKind = defineAssetKind<{ kind: 'audio' }>('audio');
      const audioLease = registry.installDecoder(audioKind, {
        decode: async () => ok({ kind: 'audio' as const }),
      });
      audioLease.dispose();
    } finally {
      assembly.dispose();
    }
  });

  it('preserves full default decoders for empty extension list in default extend mode', () => {
    const registry = new AssetRegistry({ shaderRegistry: {} as never });
    const assembly = createAssetRuntimeAssembly(registry, {
      catalogSource: createCatalogSource({ entries: [] }),
      decoderContributions: [],
    }).unwrap();

    try {
      const kinds = new Set(assembly.decoderContributions.map((entry) => entry.kind.kind));
      expect(kinds.has('mesh')).toBe(true);
      expect(kinds.has('material')).toBe(true);
      expect(kinds.has('texture')).toBe(true);
      expect(kinds.has('audio')).toBe(false);
      expect(kinds.has('navigation-mesh')).toBe(true);
      // Retired kinds must not be registered.
      expect(kinds.has('tileset')).toBe(false);
      expect(kinds.has('animation-graph')).toBe(false);
    } finally {
      assembly.dispose();
    }
  });

  it('rejects missing required decoders explicitly before replacing a live catalog publication', () => {
    const registry = new AssetRegistry({ shaderRegistry: {} as never });
    const liveCatalog = createCatalogSource({ url: 'https://live.invalid/pack-index.json' });
    registry.setCatalogSource(liveCatalog);

    const meshKind = defineAssetKind<{ kind: 'mesh' }>('mesh');
    const replacementCatalog = createCatalogSource({ url: 'https://next.invalid/pack-index.json' });
    const failed = assembleAssetRuntime(
      registry,
      [
        {
          kind: meshKind,
          consumer: 'test',
          decoder: { decode: async () => ok({ kind: 'mesh' as const }) },
        },
      ],
      {
        catalogSource: replacementCatalog,
        requiredDecoderKinds: ['mesh', 'audio'],
      },
    );

    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('asset-assembly-failed');
      expect(failed.error.detail.kind).toBe('audio');
    }
    // The live catalog publication remained untouched.
    expect(registry.catalogSource).toBe(liveCatalog);
    // And no partial decoder lease was leaked on the registry.
    const probeMeshLease = registry.installDecoder(meshKind, {
      decode: async () => ok({ kind: 'mesh' as const }),
    });
    probeMeshLease.dispose();
  });

  it('separates narrow coreEngineProfile from the full 3D engineProfile preset', () => {
    const coreNames = coreEngineProfile({}).map((plugin) => (plugin as { name?: string }).name);
    const fullNames = engineProfile({}).map((plugin) => (plugin as { name?: string }).name);

    expect(coreNames).toContain('scene');
    expect(coreNames).toContain('render-components');
    expect(coreNames).not.toContain('animation');
    expect(coreNames).not.toContain('animation-visibility');
    expect(coreNames).not.toContain('audio');

    expect(fullNames).toContain('scene');
    expect(fullNames).not.toContain('animation');
    expect(fullNames).not.toContain('animation-visibility');
  });
});
