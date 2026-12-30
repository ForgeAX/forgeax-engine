// Browser-safe auto-initializer and pure URL-free solid ABI surface:
// Node resolves './wasm/auto' to './wasm-node.mjs', while browser bundles
// stay free of static `new URL('./modeling_kernel.wasm', import.meta.url)`
// so pure foliage imports (e.g. createRibbonGeometry) emit 0 B modeling WASM.
export type {
  ModelingKernelPolyWasmExports,
  ModelingKernelWasmExports,
  ModelingKernelWasmTier,
} from './generated/modeling-kernel-abi';
export {
  type KernelErrorCode,
  readSolidKernelError,
  readSolidOpDiagnostics,
  SOLID_DIR,
  SOLID_EXPORT_FLAG_HAS_BEVEL_BORROW,
  SOLID_EXPORT_FLAG_HAS_SHARP_ANGLE,
  SOLID_EXPORT_FLAG_SPLIT_SEAMS,
  SOLID_FLAG_CONSUME,
  SOLID_FLAG_TRS_PIVOT,
  type SolidKernelDiagnostic,
} from './solid-abi';
export { ensureModelingKernelWasm } from './wasm-state';

export function enableModelingKernelAutoInit(): void {}
