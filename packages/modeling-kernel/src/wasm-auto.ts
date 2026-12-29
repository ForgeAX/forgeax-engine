// Browser-safe no-op auto-initializer: Node resolves './wasm/auto' to './wasm-node.mjs',
// while browser bundles initialize explicitly via loadModelingKernel() or loadModelingKernelPoly().
export function enableModelingKernelAutoInit(): void {}
