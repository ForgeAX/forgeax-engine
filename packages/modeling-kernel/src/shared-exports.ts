export * from './analysis';
export * from './boolean-full-ops';
export * from './compute-jobs';
export * from './drawing-bvh-ops';
export * from './edit-mesh';
export * from './freeform-blend';
export * from './freeform-eval';
export * from './freeform-tess';
export * from './interference-motion-ops';
export * from './layout';
export * from './mesh-builder';
export * from './mesh-intersect';
export * from './mesh-ops';
export * from './native-host';
export * from './nurbs';
export * from './ops-ext';
export * from './ops-ext-jobs';
export * from './protocol';
export * from './query-export';
export {
  err,
  errorCodeFromId,
  KERNEL_ERROR_CODES,
  KernelError,
  type KernelErrorCode,
  type KernelResult,
  ok,
} from './result';
export {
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
export {
  type BakedMeshMapSet,
  type BakeMeshMapsOptions,
  bakeMeshMaps,
  createRustImageBuffer,
  createRustImageBufferFromFloat32,
  createRustPbrSurface,
  generateBrick,
  generateBrushed,
  generatePerlinFbm,
  generateWood,
  generateWorley,
  liveRustImageCount,
  liveRustSurfaceCount,
  type PbrLayerOptions,
  RustImageBuffer,
  RustPbrSurface,
  type StandardPbrTextureSet,
  type SurfaceBlendModeName,
  type WebGpuDeviceLike,
  type WebGpuMipChainOptions,
  type WebGpuMipChainResult,
  WebGpuSurfaceAccelerator,
  type WorleyModeName,
} from './surface';
export * from './sweep-drawing-ops';
export * from './texture-ops';
export * from './triangle-frames';
export * from './uv-jobs';
export * from './uv-trim-ops';
export {
  ensureModelingKernelWasm,
  getLoadedModelingKernelTier,
  getModelingKernelWasm,
  isModelingKernelExplicitlyInitialized,
  type ModelingKernelPolyWasmExports,
  type ModelingKernelWasmExports,
  type ModelingKernelWasmTier,
  requireFullBakeWasm,
  unloadModelingKernelWasm,
} from './wasm-state';
