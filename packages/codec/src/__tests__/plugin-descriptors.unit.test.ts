import { describe, expect, it } from 'vitest';
import { ktx2BasisDecoderPlugin } from '../basis-transcoder.js';
import { ktx2ContainerPlugin } from '../ktx2.js';
import { zstdDecoderPlugin } from '../zstd.js';
import { zstdWasmDecoderPlugin } from '../zstd-wasm.js';

const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

function descriptorOf(plugin: object) {
  return (plugin as Record<symbol, Record<string, unknown>>)[PLUGIN_DESCRIPTOR];
}

describe('codec plugin descriptors', () => {
  it('attaches frozen PluginDescriptor metadata matching @forgeax/engine-plugin/core', () => {
    const ktx2 = ktx2ContainerPlugin();
    const basis = ktx2BasisDecoderPlugin();
    const zstd = zstdDecoderPlugin();
    const zstdWasm = zstdWasmDecoderPlugin();

    expect(descriptorOf(ktx2)).toMatchObject({
      id: 'forgeax.codec.ktx2-container',
      realm: 'shared',
      origin: 'engine',
    });
    expect(descriptorOf(basis)).toMatchObject({
      id: 'forgeax.codec.ktx2-basis',
      realm: 'shared',
      dependsOn: ['forgeax.codec.ktx2-container'],
      origin: 'engine',
    });
    expect(descriptorOf(zstd)).toMatchObject({
      id: 'forgeax.codec.zstd',
      realm: 'shared',
      fallbackGroup: 'forgeax.codec.zstd',
      priority: 1,
      origin: 'engine',
    });
    expect(descriptorOf(zstdWasm)).toMatchObject({
      id: 'forgeax.codec.zstd-wasm',
      realm: 'shared',
      fallbackGroup: 'forgeax.codec.zstd',
      priority: 10,
      origin: 'engine',
    });

    for (const plugin of [ktx2, basis, zstd, zstdWasm]) {
      expect(Object.isFrozen(descriptorOf(plugin))).toBe(true);
      expect(Object.keys(plugin)).not.toContain(String(PLUGIN_DESCRIPTOR));
    }
  });
});
