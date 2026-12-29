import { describe, expect, it } from 'vitest';
import { SHADER_CORE_KERNEL_PLUGIN_ID, shaderCoreKernelDescriptor } from '../plugin-descriptor';

const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

describe('shader core kernel descriptor', () => {
  it('exposes a frozen L0 kernel descriptor under the shared plugin descriptor symbol', () => {
    const attached = (shaderCoreKernelDescriptor as unknown as Record<symbol, unknown>)[
      PLUGIN_DESCRIPTOR
    ];
    expect(attached).toMatchObject({
      id: SHADER_CORE_KERNEL_PLUGIN_ID,
      displayName: 'WGSL Shader Slice Core',
      realm: 'render',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(Object.isFrozen(shaderCoreKernelDescriptor)).toBe(true);
    expect(Object.isFrozen(attached)).toBe(true);
  });
});
