import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { TEMPORAL_UPSCALER_WGSL_ASSETS } from '../wgsl-slices/temporal-upscaler.js';

const WGSL_TEMPORAL_UPSCALER_TRANSLUCENT_RESPONSE_COMMON =
  TEMPORAL_UPSCALER_WGSL_ASSETS['post/temporal-upscaler/translucent-response-common'];
export const WGSL_TEMPORAL_UPSCALER_TRANSLUCENT_RESPONSE_COMPUTE = composeWgslModules([
  WGSL_TEMPORAL_UPSCALER_TRANSLUCENT_RESPONSE_COMMON,
  TEMPORAL_UPSCALER_WGSL_ASSETS['post/temporal-upscaler/translucent-response-compute'],
]);
export const WGSL_TEMPORAL_UPSCALER_TRANSLUCENT_RESPONSE_FRAGMENT = composeWgslModules([
  WGSL_TEMPORAL_UPSCALER_TRANSLUCENT_RESPONSE_COMMON,
  TEMPORAL_UPSCALER_WGSL_ASSETS['post/temporal-upscaler/translucent-response-fragment'],
]);

export interface ReflectedGroup0BindingEntry {
  readonly binding: number;
  readonly buffer?: { readonly type: 'uniform' | 'storage' | 'read-only-storage' };
  readonly sampler?: { readonly type: 'filtering' | 'comparison' };
  readonly storageTexture?: {
    readonly access: 'write-only';
    readonly format: GPUTextureFormat;
    readonly viewDimension: '2d';
  };
  readonly texture?: {
    readonly sampleType: 'depth' | 'uint' | 'float';
    readonly viewDimension: '2d';
    readonly multisampled?: boolean;
  };
}

export function deriveGroup0LayoutFromWgsl(code: string): ReflectedGroup0BindingEntry[] {
  const entries: ReflectedGroup0BindingEntry[] = [];
  const re = /@group\(0\)\s*@binding\((\d+)\)\s*var(?:<([^>]+)>)?\s+\w+\s*:\s*([^;]+);/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    const binding = Number(m[1]);
    const addr = (m[2] ?? '').trim();
    const ty = (m[3] ?? '').trim();
    if (addr.startsWith('uniform')) {
      entries.push({ binding, buffer: { type: 'uniform' } });
    } else if (addr.startsWith('storage')) {
      entries.push({
        binding,
        buffer: { type: addr.includes('read_write') ? 'storage' : 'read-only-storage' },
      });
    } else if (ty === 'sampler') {
      entries.push({ binding, sampler: { type: 'filtering' } });
    } else if (ty === 'sampler_comparison') {
      entries.push({ binding, sampler: { type: 'comparison' } });
    } else if (ty.startsWith('texture_storage_2d<')) {
      const inner = ty.slice('texture_storage_2d<'.length, ty.indexOf('>'));
      const format = inner.split(',')[0]?.trim() as GPUTextureFormat;
      entries.push({
        binding,
        storageTexture: { access: 'write-only', format, viewDimension: '2d' },
      });
    } else if (ty.startsWith('texture_depth_multisampled_2d')) {
      entries.push({
        binding,
        texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
      });
    } else if (ty.startsWith('texture_depth_2d')) {
      entries.push({ binding, texture: { sampleType: 'depth', viewDimension: '2d' } });
    } else if (ty.startsWith('texture_2d<u32>')) {
      entries.push({ binding, texture: { sampleType: 'uint', viewDimension: '2d' } });
    } else {
      entries.push({ binding, texture: { sampleType: 'float', viewDimension: '2d' } });
    }
  }
  entries.sort((a, b) => a.binding - b.binding);
  return entries;
}
