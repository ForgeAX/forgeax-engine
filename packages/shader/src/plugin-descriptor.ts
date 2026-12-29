/**
 * Zero-dependency descriptor helper matching `@forgeax/engine-plugin/core`.
 * `@forgeax/engine-shader` sits below `@forgeax/engine-plugin` in the package DAG,
 * so attaching the shared global symbol keeps `readPluginDescriptor()` uniform
 * without introducing a dependency on `@forgeax/engine-plugin`.
 */
const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

export interface ShaderKernelDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly realm: 'world' | 'render' | 'host' | 'shared';
  readonly tier: 'kernel' | 'domain';
  readonly origin: 'engine' | 'project';
  readonly summary: string;
}

export const SHADER_CORE_KERNEL_PLUGIN_ID = 'forgeax.kernel.shader-core';

const SHADER_CORE_DESCRIPTOR: ShaderKernelDescriptor = Object.freeze({
  id: SHADER_CORE_KERNEL_PLUGIN_ID,
  displayName: 'WGSL Shader Slice Core',
  realm: 'render',
  tier: 'kernel',
  origin: 'engine',
  summary:
    'L0 kernel-level descriptor for the runtime shader registry and core WGSL slice composition surface.',
});

export function attachShaderPluginDescriptor<T extends object>(
  descriptor: ShaderKernelDescriptor,
  target: T,
): T {
  const frozen = Object.freeze({ ...descriptor });
  Object.defineProperty(target, PLUGIN_DESCRIPTOR, {
    value: frozen,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return target;
}

/** Frozen L0 kernel-level descriptor readable via `readPluginDescriptor()`. */
export const shaderCoreKernelDescriptor: ShaderKernelDescriptor = /*#__PURE__*/ Object.freeze(
  attachShaderPluginDescriptor(SHADER_CORE_DESCRIPTOR, {
    ...SHADER_CORE_DESCRIPTOR,
  }),
);
