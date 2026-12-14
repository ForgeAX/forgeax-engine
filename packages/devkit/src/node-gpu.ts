import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface NodeGpuUnavailable {
  readonly expected: string;
  readonly hint: string;
  readonly cause: string;
}

// One GPU instance serves every Node render or replay in this process; each user
// owns and destroys only its own device, so a long-lived host accumulates neither.
let instance: GPU | undefined;

const unavailable = (expected: string, hint: string, cause: string) =>
  ({ ok: false, error: { expected, hint, cause } }) as const;

function resolveProjectDawn(projectRoot: string): string | undefined {
  try {
    return createRequire(resolve(projectRoot, 'package.json')).resolve('upstream-webgpu');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    return undefined;
  }
}

/**
 * The Node WebGPU `GPU` for DevKit's offscreen work (RHI replay, `model.render`):
 * Dawn installs its spec globals (`GPUBufferUsage`, ...), which offscreen callers use.
 */
export async function nodeGpu(
  projectRoot = process.cwd(),
): Promise<
  | { readonly ok: true; readonly value: GPU }
  | { readonly ok: false; readonly error: NodeGpuUnavailable }
> {
  if (instance !== undefined) return { ok: true, value: instance };
  try {
    const projectEntry = resolveProjectDawn(projectRoot);
    const dawn: typeof import('upstream-webgpu') =
      projectEntry === undefined
        ? await import('upstream-webgpu')
        : ((await import(pathToFileURL(projectEntry).href)) as typeof import('upstream-webgpu'));
    Object.assign(globalThis, dawn.globals as Record<string, unknown>);
    // Dawn rounds timestamp queries to 2^16 ticks (65.5 us on Metal) by default;
    // replay timing needs the raw ticks.
    instance = (dawn.create as (options: readonly string[]) => GPU)([
      'disable-dawn-features=timestamp_quantization',
    ]);
    return { ok: true, value: instance };
  } catch (cause) {
    return dawnUnavailable(cause instanceof Error ? cause.message : String(cause));
  }
}

export function dawnUnavailable(cause: string) {
  return unavailable(
    'the optional upstream Dawn Node WebGPU provider to load',
    'For Node GPU tools, run `pnpm add -D --save-exact upstream-webgpu@npm:webgpu@0.6.2` in the game before rerunning this command. For structural tape reads, use `forgeax rhi summary` or `rhi inspect` with pipeline and bindings fields.',
    cause,
  );
}

/** Node build tools may opt into a transient, hardware-backed device. */
export async function withBuildGpuDevice<T>(
  use: (device: GPUDevice | undefined) => T | Promise<T>,
): Promise<T> {
  let device: GPUDevice | undefined;
  const gpu = await nodeGpu();
  if (gpu.ok) {
    try {
      const adapter = await gpu.value.requestAdapter();
      if (adapter && !adapter.info.isFallbackAdapter) device = await adapter.requestDevice();
    } catch {
      // The build tool still owns its CPU path if the optional device fails admission.
    }
  }
  try {
    return await use(device);
  } finally {
    device?.destroy();
  }
}

/**
 * Runs `run` with `gpu` as `navigator.gpu`. A kernel that owns its device requests it there,
 * so a Node tool that renders on an explicit `GPU` wraps the renderer's creation in this.
 * `adapterRequested` sees each adapter the kernel is given.
 */
export async function withNavigatorGpu<T>(
  gpu: GPU,
  run: () => Promise<T>,
  adapterRequested?: (adapter: GPUAdapter | null) => void,
): Promise<T> {
  const host = globalThis.navigator as object | undefined;
  if (host === undefined) throw new Error('this Node runtime has no navigator object');
  const observed =
    adapterRequested === undefined
      ? gpu
      : new Proxy(gpu, {
          get(target, key) {
            if (key === 'requestAdapter')
              return async (options?: GPURequestAdapterOptions) => {
                const adapter = await target.requestAdapter(options);
                adapterRequested(adapter);
                return adapter;
              };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
  const previous = Object.getOwnPropertyDescriptor(host, 'gpu');
  Object.defineProperty(host, 'gpu', { configurable: true, value: observed });
  try {
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(host, 'gpu');
    else Object.defineProperty(host, 'gpu', previous);
  }
}
