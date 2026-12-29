// A WebGPU twin of a WebGL2 kernel, for frame capture.
//
// RHI Debug records the WebGPU calls an executor makes. An executor on WebGL2 makes none, so a
// second kernel of the same build runs headless on WebGPU and receives every state-changing call
// the first one receives. Both hold the same resources under the same ids and execute the same
// frame words; the recorder attaches to the twin's device. Only the primary presents, answers
// queries and reads back. Where the primary draws to its canvas, the twin draws to a texture of
// the same size and format.

import type { RawWasmWgpuKernel } from './wasm-wgpu-kernel';

/** Calls that change kernel state and take every input as an argument. */
export const MIRRORED_KERNEL_CALLS: ReadonlySet<string> = new Set<string>([
  'abandon_frame',
  'abort_frame_batch',
  'begin_frame_batch',
  'copy_external_image_to_texture',
  'create_buffer',
  'create_dynamic_texture',
  'create_material',
  'create_mesh',
  'create_sampler',
  'create_texture',
  'destroy_buffer',
  'destroy_dynamic_texture',
  'destroy_material',
  'destroy_mesh',
  'destroy_sampler',
  'destroy_shader_program',
  'destroy_texture',
  'end_frame_batch',
  'register_shader_program',
  'reset_visible_surface_hzb',
  'set_capture_resolved',
  'set_forward_screen_skylight',
  'set_mesh_external_vertex_buffer',
  'set_mesh_submeshes',
  'set_mesh_vertex_streams',
  'set_pass_labels',
  'set_reflection_probes',
  'set_scene_bounds_enabled',
  'set_scene_cloud_shadow',
  'set_scene_light_function_atlas',
  'set_scene_light_modifiers',
  'set_scene_ltc_textures',
  'set_scene_occlusion_draws_enabled',
  'set_scene_planar_reflection',
  'set_scene_shadow_arrays',
  'set_scene_shadow_map',
  'set_skin_joints',
  'set_visible_surface_two_phase',
  'trim_pool_textures',
  'update_material_params',
  'update_mesh_indices',
  'update_mesh_vertices',
  'upload_dynamic_texture',
  'upload_occlusion_culling_data',
  'upload_visible_surface_data',
  'write_buffer',
  'write_texture_layer',
  'write_texture_region',
]);
/** Calls that allocate an id; both kernels must hand out the same one. */
const ALLOCATORS = new Set<string>([
  'create_buffer',
  'create_dynamic_texture',
  'create_material',
  'create_mesh',
  'create_sampler',
  'create_texture',
  'register_shader_program',
]);

type Loose = (...args: unknown[]) => unknown;
type Methods = Record<string, Loose | undefined>;

export interface MirroredWasmWgpuKernel {
  /** The kernel to drive: the primary, with its state changes repeated on the twin. */
  readonly raw: RawWasmWgpuKernel;
  /** Why the twin stopped following the primary, or `undefined` while it is exact. */
  diverged(): string | undefined;
  /**
   * Bounds the twin's WebGPU queue to at most one in-flight frame behind the primary. Awaits any
   * previously armed twin fence and arms a fresh fence when new twin work was submitted, letting
   * the primary and twin overlap by one frame without building an unbounded backlog ahead of RHI
   * capture snapshots. Resolves immediately once the twin diverges, is freed, or is released.
   */
  paceSubmittedWork(): Promise<void>;
  /** Releases pending `paceSubmittedWork()` waiters (e.g. when the primary device is lost). */
  releaseWaiters(): void;
}

interface TwinQueuePacer {
  noteSubmitted(): void;
  paceSubmittedWork(): Promise<void>;
  releaseWaiters(): void;
}

function createTwinQueuePacer(twin: RawWasmWgpuKernel, isInactive: () => boolean): TwinQueuePacer {
  let released = false;
  let submittedSerial = 0;
  let fencedSerial = 0;
  let inFlight: Promise<void> | undefined;
  let resolveStopped: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  const releaseWaiters = (): void => {
    released = true;
    inFlight = undefined;
    resolveStopped?.();
    resolveStopped = undefined;
  };

  const armFence = (): void => {
    const device = twin.native_device?.() as GPUDevice | undefined;
    const queue = device?.queue;
    if (queue === undefined || typeof queue.onSubmittedWorkDone !== 'function') {
      inFlight = undefined;
      return;
    }
    const next = Promise.race([
      queue.onSubmittedWorkDone().then(
        () => {},
        () => {},
      ),
      stopped,
    ]);
    inFlight = next;
    void next.then(() => {
      if (inFlight === next) inFlight = undefined;
    });
  };

  return {
    noteSubmitted() {
      submittedSerial += 1;
    },
    paceSubmittedWork() {
      if (released || isInactive()) return Promise.resolve();
      const previous = inFlight;
      if (submittedSerial > fencedSerial) {
        fencedSerial = submittedSerial;
        armFence();
      } else {
        inFlight = undefined;
      }
      return previous ?? Promise.resolve();
    },
    releaseWaiters,
  };
}

/**
 * Repeats `primary`'s state changes on `twin`. `memory` backs `primary`; `twinMemory` backs `twin`
 * (defaults to `memory` when both share one WASM module). A twin call that fails or allocates a
 * different id ends the mirroring: the primary keeps rendering and `diverged()` reports why, so a
 * capture can be refused instead of showing another frame.
 */
export function mirrorWasmWgpuKernel(
  primary: RawWasmWgpuKernel,
  twin: RawWasmWgpuKernel,
  memory: () => ArrayBuffer,
  surface: { readonly width: number; readonly height: number },
  onDiverged?: (reason: string) => void,
  twinMemory: () => ArrayBuffer = memory,
): MirroredWasmWgpuKernel {
  const first = primary as unknown as Methods;
  const second = twin as unknown as Methods;
  let divergence: string | undefined;
  let freed = false;
  const pacer = createTwinQueuePacer(twin, () => divergence !== undefined || freed);
  const diverge = (reason: string): void => {
    divergence = reason;
    pacer.releaseWaiters();
    onDiverged?.(reason);
  };
  const onTwin = (name: string, run: () => unknown): unknown => {
    if (divergence !== undefined || freed) return undefined;
    try {
      return run();
    } catch (cause) {
      diverge(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return undefined;
    }
  };
  /** Copies bytes one kernel staged in linear memory to the other's staging buffer. */
  const copyStaged = (from: number, to: number, byteLength: number): void => {
    const src = memory();
    const dst = twinMemory();
    if (src === dst) {
      new Uint8Array(src).copyWithin(to, from, from + byteLength);
    } else {
      new Uint8Array(dst).set(new Uint8Array(src, from, byteLength), to);
    }
  };
  // The twin's stand-in for the primary's canvas, replaced when the surface size changes.
  let target: GPUTexture | undefined;
  const bindTarget = (width: number, height: number): void => {
    if (target !== undefined && target.width === width && target.height === height) return;
    onTwin('surface', () => {
      const device = twin.native_device?.() as GPUDevice | undefined;
      if (device === undefined || twin.set_host_surface_texture === undefined)
        throw new Error('the twin has no WebGPU device');
      const next = createSurfaceStandIn(
        device,
        primary.surface_format?.() ?? 'rgba8unorm',
        width,
        height,
      );
      twin.set_host_surface_texture(next);
      target?.destroy();
      target = next;
    });
  };
  // Bound before the first pipeline so both kernels compile for the same surface format.
  bindTarget(surface.width, surface.height);
  const special: Methods = {
    begin_frame(...args) {
      (first.begin_frame as Loose).apply(primary, args);
      bindTarget(args[1] as number, args[2] as number);
      onTwin('begin_frame', () => (second.begin_frame as Loose).apply(twin, args));
    },
    resize_surface(width, height) {
      primary.resize_surface?.(width as number, height as number);
      bindTarget(width as number, height as number);
    },
    commit_scene_delta_len(byteLength) {
      const length = byteLength as number;
      // Read the staged delta before the primary consumes it.
      onTwin('commit_scene_delta_len', () => {
        const from = primary.ensure_delta_buffer(length);
        const to = twin.ensure_delta_buffer(length);
        copyStaged(from, to, length);
      });
      const revision = primary.commit_scene_delta_len(length);
      onTwin('commit_scene_delta_len', () => twin.commit_scene_delta_len(length));
      return revision;
    },
    cull(...args) {
      onTwin('cull', () => copyStaged(primary.cull_vp_ptr(), twin.cull_vp_ptr(), 64));
      const visible = (first.cull as Loose).apply(primary, args);
      onTwin('cull', () => (second.cull as Loose).apply(twin, args));
      return visible;
    },
    submit_frame_words(wordLength, uniformData) {
      const words = wordLength as number;
      const uniforms = detached(uniformData, memory());
      onTwin('submit_frame_words', () => {
        const from = primary.ensure_cmd_buffer(words);
        const to = twin.ensure_cmd_buffer(words);
        copyStaged(from, to, words * 4);
      });
      const status = primary.submit_frame_words(words, uniforms as Uint8Array);
      // The twin draws into its own headless target.
      onTwin('submit_frame_words', () => {
        twin.submit_frame_words(words, uniforms as Uint8Array);
        pacer.noteSubmitted();
      });
      return status;
    },
    free() {
      pacer.releaseWaiters();
      try {
        primary.free();
      } finally {
        onTwin('free', () => twin.free());
        target?.destroy();
        freed = true;
      }
    },
  };
  const raw = new Proxy(primary, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof key !== 'string' || typeof value !== 'function') return value;
      const own = special[key];
      if (own !== undefined) return own;
      if (!MIRRORED_KERNEL_CALLS.has(key)) return (value as Loose).bind(target);
      return (...args: unknown[]): unknown => {
        // An argument that views linear memory is detached if the first call grows it.
        const stable = args.map((arg) => detached(arg, memory()));
        const result = (value as Loose).apply(target, stable);
        const repeated = onTwin(key, () => (second[key] as Loose).apply(twin, stable));
        if (ALLOCATORS.has(key) && divergence === undefined && repeated !== result)
          diverge(`${key}: the twin allocated id ${String(repeated)}, not ${String(result)}`);
        return result;
      };
    },
  });
  return {
    raw,
    diverged: () => divergence,
    paceSubmittedWork: () => pacer.paceSubmittedWork(),
    releaseWaiters: () => pacer.releaseWaiters(),
  };
}

/** A texture a WebGPU kernel draws to where the kernel it follows draws to its canvas. */
export function createSurfaceStandIn(
  device: GPUDevice,
  format: string,
  width: number,
  height: number,
): GPUTexture {
  return device.createTexture({
    label: 'capture-surface-stand-in',
    size: [Math.max(1, width), Math.max(1, height)],
    format: format as GPUTextureFormat,
    // RENDER_ATTACHMENT | COPY_SRC | TEXTURE_BINDING
    usage: 0x10 | 0x01 | 0x04,
    viewFormats:
      format === 'rgba8unorm'
        ? ['rgba8unorm-srgb']
        : format === 'bgra8unorm'
          ? ['bgra8unorm-srgb']
          : [],
  });
}

function detached(value: unknown, memory: ArrayBuffer): unknown {
  if (!ArrayBuffer.isView(value) || value.buffer !== memory) return value;
  const typed = value as ArrayBufferView & { slice?: () => ArrayBufferView };
  return typed.slice?.() ?? value;
}
