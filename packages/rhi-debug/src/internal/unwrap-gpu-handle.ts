/// <reference types="@webgpu/types" />

export function unwrapGpuDevice<T extends GPUDevice>(device: T): T {
  if (typeof device === 'object' && device !== null && '_nativeGpuDevice' in device) {
    return (device as unknown as { readonly _nativeGpuDevice: T })._nativeGpuDevice;
  }
  return device;
}

export function unwrapGpuBuffer(buffer: GPUBuffer): GPUBuffer {
  if (typeof buffer === 'object' && buffer !== null && '_rawGpuBuffer' in buffer) {
    return (buffer as unknown as { readonly _rawGpuBuffer: GPUBuffer })._rawGpuBuffer;
  }
  return buffer;
}
