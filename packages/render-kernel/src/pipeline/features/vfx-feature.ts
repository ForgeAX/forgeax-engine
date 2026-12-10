// GPU-Driven / CPU-Fallback Particle VFX KernelRenderFeature on KernelRenderGraph:
//   - Compute path (`supportsCompute: true`):
//       Pass 1 (Compute): Simulates particle velocity, gravity, drag, and age in a storage buffer
//       Pass 2 (Raster):  Renders instanced camera-facing billboard quads depth-tested against
//                         active scene depth (matched `depthFormat` and `sampleCount`).
//   - WebGL2 / non-compute fallback (`supportsCompute: false`):
//       Zero `cs_main` shader compilation and zero `GPU_BUF_STORAGE` buffer allocation.
//       Either steps particles on CPU into a dynamic `GPU_BUF_VERTEX` instanced buffer
//       (`cpuFallback: true`, default) or degrades cleanly with a structured diagnostic
//       (`cpuFallback: false`).

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_COPY_DST = 0x08;
const PARTICLE_FLOATS = 16; // 64 bytes per particle: pos_age, vel_life, color, size_flags
const PARTICLE_BYTES = PARTICLE_FLOATS * 4;

const VFX_SIMULATE_WGSL = /* wgsl */ `
struct GpuParticle {
  pos_age: vec4<f32>,
  vel_life: vec4<f32>,
  color: vec4<f32>,
  size_flags: vec4<f32>,
};

struct VfxSimUniforms {
  // x: dt, y: drag, z: maxParticles, w: 0
  sim: vec4<f32>,
  // xyz: gravity, w: 0
  gravity: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_sim: VfxSimUniforms;
@group(0) @binding(1) var<storage, read_write> particles: array<GpuParticle>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let max_count = u32(u_sim.sim.z + 0.5);
  if (idx >= max_count) {
    return;
  }
  var p = particles[idx];
  let life = p.vel_life.w;
  if (life <= 0.0) {
    return;
  }
  let dt = max(u_sim.sim.x, 0.0);
  let age = p.pos_age.w + dt;
  if (age >= life) {
    p.pos_age.w = life;
    p.vel_life.w = 0.0;
    p.size_flags.x = 0.0;
    particles[idx] = p;
    return;
  }
  let drag_factor = exp(-max(u_sim.sim.y, 0.0) * dt);
  let next_vel = (p.vel_life.xyz + u_sim.gravity.xyz * dt) * drag_factor;
  let next_pos = p.pos_age.xyz + next_vel * dt;
  p.pos_age = vec4<f32>(next_pos, age);
  p.vel_life = vec4<f32>(next_vel, life);
  particles[idx] = p;
}
`;

const VFX_BILLBOARD_FRAGMENT_WGSL = /* wgsl */ `
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let d = length(in.uv * 2.0 - vec2<f32>(1.0));
  if (d > 1.0) {
    discard;
  }
  let soft = 1.0 - smoothstep(0.6, 1.0, d);
  let alpha = clamp(in.color.a * soft, 0.0, 1.0);
  if (alpha < 0.004) {
    discard;
  }
  return vec4<f32>(in.color.rgb * alpha, alpha);
}
`;

const VFX_BILLBOARD_WGSL = /* wgsl */ `
struct GpuParticle {
  pos_age: vec4<f32>,
  vel_life: vec4<f32>,
  color: vec4<f32>,
  size_flags: vec4<f32>,
};

struct VfxRenderUniforms {
  view_proj: mat4x4<f32>,
  cam_right: vec4<f32>,
  cam_up: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vfx: VfxRenderUniforms;
@group(0) @binding(1) var<storage, read> particles: array<GpuParticle>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  let p = particles[iid];
  var out: VsOut;
  if (p.vel_life.w <= 0.0 || p.size_flags.x <= 0.0) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.uv = vec2<f32>(0.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  let c = corners[vid % 6u];
  let life_t = clamp(p.pos_age.w / max(p.vel_life.w, 1e-4), 0.0, 1.0);
  let size = p.size_flags.x * mix(1.0, max(p.size_flags.y, 0.0), life_t);
  let world_pos =
    p.pos_age.xyz +
    u_vfx.cam_right.xyz * (c.x * size) +
    u_vfx.cam_up.xyz * (c.y * size);
  out.pos = u_vfx.view_proj * vec4<f32>(world_pos, 1.0);
  out.uv = c * 0.5 + 0.5;
  let alpha_fade = select(1.0, 1.0 - life_t, p.size_flags.z > 0.5);
  out.color = vec4<f32>(p.color.rgb, p.color.a * alpha_fade);
  return out;
}
${VFX_BILLBOARD_FRAGMENT_WGSL}
`;

/** WebGL2 / non-compute billboard shader reading CPU-stepped instanced vertex buffer (zero storage). */
const VFX_BILLBOARD_VB_WGSL = /* wgsl */ `
struct VfxRenderUniforms {
  view_proj: mat4x4<f32>,
  cam_right: vec4<f32>,
  cam_up: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vfx: VfxRenderUniforms;

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) pos_age: vec4<f32>,
  @location(1) vel_life: vec4<f32>,
  @location(2) color: vec4<f32>,
  @location(3) size_flags: vec4<f32>,
) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  var out: VsOut;
  if (vel_life.w <= 0.0 || size_flags.x <= 0.0) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.uv = vec2<f32>(0.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  let c = corners[vid % 6u];
  let life_t = clamp(pos_age.w / max(vel_life.w, 1e-4), 0.0, 1.0);
  let size = size_flags.x * mix(1.0, max(size_flags.y, 0.0), life_t);
  let world_pos =
    pos_age.xyz +
    u_vfx.cam_right.xyz * (c.x * size) +
    u_vfx.cam_up.xyz * (c.y * size);
  out.pos = u_vfx.view_proj * vec4<f32>(world_pos, 1.0);
  out.uv = c * 0.5 + 0.5;
  let alpha_fade = select(1.0, 1.0 - life_t, size_flags.z > 0.5);
  out.color = vec4<f32>(color.rgb, color.a * alpha_fade);
  return out;
}
${VFX_BILLBOARD_FRAGMENT_WGSL}
`;

const VFX_INSTANCE_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: PARTICLE_BYTES,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' },
      { shaderLocation: 1, offset: 16, format: 'float32x4' },
      { shaderLocation: 2, offset: 32, format: 'float32x4' },
      { shaderLocation: 3, offset: 48, format: 'float32x4' },
    ],
  },
];

export type VfxSimulationMode = 'gpu-compute' | 'cpu-vertex' | 'unsupported';

export interface VfxUnsupportedDiagnostic {
  readonly code: 'kernel-capability-unsupported';
  readonly capability: 'compute';
  readonly feature: string;
  readonly reason: string;
}

export interface VfxParticleSpawnDesc {
  readonly position: readonly [number, number, number];
  readonly velocity?: readonly [number, number, number] | undefined;
  readonly color?: readonly [number, number, number, number] | undefined;
  readonly size?: number | undefined;
  readonly endSizeScale?: number | undefined;
  readonly lifetime?: number | undefined;
  readonly fadeAlpha?: boolean | undefined;
}

export interface VfxEmitterDesc {
  readonly position: readonly [number, number, number];
  readonly velocity?: readonly [number, number, number] | undefined;
  readonly velocitySpread?: readonly [number, number, number] | undefined;
  readonly positionSpread?: readonly [number, number, number] | undefined;
  readonly color?: readonly [number, number, number, number] | undefined;
  readonly size?: number | undefined;
  readonly endSizeScale?: number | undefined;
  readonly lifetime?: number | undefined;
  readonly ratePerSecond?: number | undefined;
  readonly fadeAlpha?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface VfxKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxParticles?: number | undefined;
  readonly gravity?: readonly [number, number, number] | undefined;
  readonly drag?: number | undefined;
  readonly blendMode?: 'alpha' | 'additive' | undefined;
  /** Whether backend supports GPU compute shaders and storage buffers (default `true`; false on WebGL2). */
  readonly supportsCompute?: boolean | undefined;
  /**
   * When `!supportsCompute`, enables CPU-stepped dynamic vertex-buffer billboard fallback
   * (default `true`). When `false`, exposes `unsupportedDiagnostic` and emits zero passes.
   */
  readonly cpuFallback?: boolean | undefined;
  /** Optional explicit depth format override (otherwise inferred from `targets.sceneDepth.format`). */
  readonly depthFormat?: GPUTextureFormat | undefined;
  /** Optional explicit MSAA sample count override (otherwise inferred from pass attachments). */
  readonly sampleCount?: 1 | 4 | undefined;
  readonly enabled?: boolean | undefined;
}

export interface VfxKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly maxParticles: number;
  readonly emitterCount: number;
  readonly simulationMode: VfxSimulationMode;
  readonly unsupportedDiagnostic: VfxUnsupportedDiagnostic | undefined;
  /** Enqueues a particle spawn into the zero-allocation particle ring buffer (coalesced upload). */
  spawn(desc: VfxParticleSpawnDesc): void;
  /** Registers a persistent multi-emitter ticked deterministically each frame. */
  addEmitter(desc: VfxEmitterDesc): number;
  /** Updates a registered emitter in place. */
  updateEmitter(id: number, patch: Partial<VfxEmitterDesc>): boolean;
  /** Removes a registered emitter by id. */
  removeEmitter(id: number): boolean;
  /** Advances the next frame's simulation delta-time (seconds). */
  setDeltaTime(dtSeconds: number): void;
  /** Clears all live particles. */
  clear(): void;
  dispose(): void;
}

/**
 * Infinite-Reverse-Z-safe linear depth helper for soft-particle evaluation.
 * Raw Reverse-Z `<= 0` represents empty sky (returns `Infinity`); infinite `far` (or `far <= near`)
 * evaluates `near / max(rawDepth, 1e-7)` without NaN or division by zero.
 */
export function linearizeVfxReverseZDepth(rawDepth: number, near: number, far?: number): number {
  if (!Number.isFinite(rawDepth) || rawDepth <= 0) return Number.POSITIVE_INFINITY;
  const clamped = Math.min(1, rawDepth);
  const safeNear = Number.isFinite(near) && near > 0 ? near : 0.1;
  if (far === undefined || !Number.isFinite(far) || far <= safeNear) {
    return safeNear / Math.max(clamped, 1e-7);
  }
  const ratio = safeNear / far;
  return safeNear / Math.max(clamped + (1 - clamped) * ratio, 1e-7);
}

/**
 * Reverse-Z soft-particle fade factor matching `packages/vfx-render/src/shaders/billboard.wgsl`.
 * Empty scene depth (`<= 0`) returns `1`; occluded particles (`particleNdcZ < sceneNdcZ`) return `0`.
 */
export function computeSoftParticleFadeReverseZ(
  particleNdcZ: number,
  sceneNdcZ: number,
  fadeDistance: number,
): number {
  if (!Number.isFinite(sceneNdcZ) || sceneNdcZ <= 0) return 1;
  if (fadeDistance <= 0) {
    return particleNdcZ < sceneNdcZ ? 0 : 1;
  }
  return Math.min(1, Math.max(0, (particleNdcZ - sceneNdcZ) / fadeDistance));
}

interface LiveEmitter {
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  svx: number;
  svy: number;
  svz: number;
  spx: number;
  spy: number;
  spz: number;
  r: number;
  g: number;
  b: number;
  a: number;
  size: number;
  endSizeScale: number;
  lifetime: number;
  rate: number;
  fadeAlpha: number;
  enabled: boolean;
  carry: number;
}

function makeLiveEmitter(desc: VfxEmitterDesc): LiveEmitter {
  const v = desc.velocity ?? [0, 1, 0];
  const sv = desc.velocitySpread ?? [0.5, 0.5, 0.5];
  const sp = desc.positionSpread ?? [0, 0, 0];
  const col = desc.color ?? [1, 1, 1, 1];
  return {
    px: desc.position[0],
    py: desc.position[1],
    pz: desc.position[2],
    vx: v[0],
    vy: v[1],
    vz: v[2],
    svx: sv[0],
    svy: sv[1],
    svz: sv[2],
    spx: sp[0],
    spy: sp[1],
    spz: sp[2],
    r: col[0],
    g: col[1],
    b: col[2],
    a: col[3],
    size: Math.max(0.001, desc.size ?? 0.25),
    endSizeScale: desc.endSizeScale ?? 1.0,
    lifetime: Math.max(0.01, desc.lifetime ?? 1.0),
    rate: Math.max(0, desc.ratePerSecond ?? 30),
    fadeAlpha: desc.fadeAlpha === false ? 0 : 1,
    enabled: desc.enabled !== false,
    carry: 0,
  };
}

function applyEmitterPatch(em: LiveEmitter, patch: Partial<VfxEmitterDesc>): void {
  if (patch.position !== undefined) {
    em.px = patch.position[0];
    em.py = patch.position[1];
    em.pz = patch.position[2];
  }
  if (patch.velocity !== undefined) {
    em.vx = patch.velocity[0];
    em.vy = patch.velocity[1];
    em.vz = patch.velocity[2];
  }
  if (patch.velocitySpread !== undefined) {
    em.svx = patch.velocitySpread[0];
    em.svy = patch.velocitySpread[1];
    em.svz = patch.velocitySpread[2];
  }
  if (patch.positionSpread !== undefined) {
    em.spx = patch.positionSpread[0];
    em.spy = patch.positionSpread[1];
    em.spz = patch.positionSpread[2];
  }
  if (patch.color !== undefined) {
    em.r = patch.color[0];
    em.g = patch.color[1];
    em.b = patch.color[2];
    em.a = patch.color[3];
  }
  if (patch.size !== undefined) em.size = Math.max(0.001, patch.size);
  if (patch.endSizeScale !== undefined) em.endSizeScale = patch.endSizeScale;
  if (patch.lifetime !== undefined) em.lifetime = Math.max(0.01, patch.lifetime);
  if (patch.ratePerSecond !== undefined) em.rate = Math.max(0, patch.ratePerSecond);
  if (patch.fadeAlpha !== undefined) em.fadeAlpha = patch.fadeAlpha ? 1 : 0;
  if (patch.enabled !== undefined) em.enabled = patch.enabled;
}

function extractCameraBasis(
  frame: KernelStandardPipelineFrame,
  rightOut: [number, number, number],
  upOut: [number, number, number],
): void {
  const view = frame.camera.view;
  if (view !== undefined && view.length >= 16) {
    rightOut[0] = view[0] ?? 1;
    rightOut[1] = view[4] ?? 0;
    rightOut[2] = view[8] ?? 0;
    upOut[0] = view[1] ?? 0;
    upOut[1] = view[5] ?? 1;
    upOut[2] = view[9] ?? 0;
    return;
  }
  rightOut[0] = 1;
  rightOut[1] = 0;
  rightOut[2] = 0;
  upOut[0] = 0;
  upOut[1] = 1;
  upOut[2] = 0;
}

function depthFormatHasStencil(format: GPUTextureFormat): boolean {
  return format === 'depth32float-stencil8' || format === 'depth24plus-stencil8';
}

function stepParticlesOnCpu(
  ringF32: Float32Array,
  maxParticles: number,
  dt: number,
  drag: number,
  gravity: readonly [number, number, number],
): void {
  const safeDt = Math.max(dt, 0);
  const dragFactor = Math.exp(-Math.max(drag, 0) * safeDt);
  const gx = gravity[0] * safeDt;
  const gy = gravity[1] * safeDt;
  const gz = gravity[2] * safeDt;
  for (let i = 0; i < maxParticles; i += 1) {
    const base = i * PARTICLE_FLOATS;
    const life = ringF32[base + 7] ?? 0;
    if (life <= 0) continue;
    const age = (ringF32[base + 3] ?? 0) + safeDt;
    if (age >= life) {
      ringF32[base + 3] = life;
      ringF32[base + 7] = 0;
      ringF32[base + 12] = 0;
      continue;
    }
    const nvx = ((ringF32[base + 4] ?? 0) + gx) * dragFactor;
    const nvy = ((ringF32[base + 5] ?? 0) + gy) * dragFactor;
    const nvz = ((ringF32[base + 6] ?? 0) + gz) * dragFactor;
    ringF32[base] = (ringF32[base] ?? 0) + nvx * safeDt;
    ringF32[base + 1] = (ringF32[base + 1] ?? 0) + nvy * safeDt;
    ringF32[base + 2] = (ringF32[base + 2] ?? 0) + nvz * safeDt;
    ringF32[base + 3] = age;
    ringF32[base + 4] = nvx;
    ringF32[base + 5] = nvy;
    ringF32[base + 6] = nvz;
  }
}

function isVfxSceneDepthMsaa(
  sceneDepth: KernelGraphTextureHandle,
  targets: KernelPipelineTargets,
  options: VfxKernelFeatureOptions,
): boolean {
  const explicitSamples = (sceneDepth as { readonly sampleCount?: number }).sampleCount;
  if (typeof explicitSamples === 'number') return explicitSamples > 1;
  if (options.sampleCount === 4) return true;
  return (
    targets.extras?.msaaColor !== undefined && targets.extras?.['msaa-center-only'] === undefined
  );
}

function resolveVfxDepthTarget(
  targets: KernelPipelineTargets,
  sceneDepth: KernelGraphTextureHandle,
  colorSampleCount: 1 | 4,
  options: VfxKernelFeatureOptions,
): KernelGraphTextureHandle | undefined {
  if (colorSampleCount === 4) {
    const sceneDepthSamples = (sceneDepth as { readonly sampleCount?: number }).sampleCount;
    return sceneDepthSamples === 1 ? undefined : sceneDepth;
  }
  const resolved1x =
    targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.extras?.['opaque-depth'];
  if (
    resolved1x !== undefined &&
    ((resolved1x as { readonly sampleCount?: number }).sampleCount ?? 1) <= 1
  ) {
    return resolved1x;
  }
  return isVfxSceneDepthMsaa(sceneDepth, targets, options) ? undefined : sceneDepth;
}

function resolveVfxPassTargets(
  targets: KernelPipelineTargets,
  colorTarget: KernelGraphTextureHandle,
  sceneDepth: KernelGraphTextureHandle,
  options: VfxKernelFeatureOptions,
): {
  readonly depthTarget: KernelGraphTextureHandle | undefined;
  readonly depthFormat: GPUTextureFormat | undefined;
  readonly colorFormat: GPUTextureFormat;
  readonly sampleCount: 1 | 4;
} {
  const explicitColorSamples = (colorTarget as { readonly sampleCount?: number }).sampleCount;
  const colorSampleCount: 1 | 4 =
    (typeof explicitColorSamples === 'number' && explicitColorSamples > 1) ||
    (targets.extras?.msaaColor !== undefined && targets.extras.msaaColor.id === colorTarget.id)
      ? 4
      : 1;
  const depthTarget = resolveVfxDepthTarget(targets, sceneDepth, colorSampleCount, options);
  const targetsWithHdr = targets as KernelPipelineTargets & {
    readonly hdrFormat?: GPUTextureFormat | undefined;
  };
  const colorFormat =
    targetsWithHdr.hdrFormat ?? colorTarget.format ?? options.hdrFormat ?? 'rgba16float';
  const depthFormat =
    depthTarget === undefined ? undefined : (options.depthFormat ?? depthTarget.format);
  return { depthTarget, depthFormat, colorFormat, sampleCount: colorSampleCount };
}

/**
 * Creates a depth-tested billboard VFX `KernelRenderFeature` over `KernelRenderGraph`.
 * Uses GPU compute simulation when `supportsCompute !== false`, and automatically degrades
 * cleanly on WebGL2 (`supportsCompute: false`) with zero compute shaders or storage buffers.
 */
export function createVfxKernelFeature(
  assets: KernelAssetApi,
  options: VfxKernelFeatureOptions = {},
): Result<VfxKernelFeatureHandle, KernelError> {
  const maxParticles = Math.max(1, Math.min(65536, (options.maxParticles ?? 1024) | 0));
  const prefix = options.name ?? 'kernel.vfx';
  const blendMode = options.blendMode ?? 'alpha';
  const supportsCompute = options.supportsCompute !== false;
  const useCpuVertexFallback = !supportsCompute && options.cpuFallback !== false;
  const simulationMode: VfxSimulationMode = supportsCompute
    ? 'gpu-compute'
    : useCpuVertexFallback
      ? 'cpu-vertex'
      : 'unsupported';
  const unsupportedDiagnostic: VfxUnsupportedDiagnostic | undefined =
    simulationMode === 'unsupported'
      ? Object.freeze({
          code: 'kernel-capability-unsupported',
          capability: 'compute',
          feature: prefix,
          reason: 'GPU particle simulation requires compute shaders and storage buffers',
        })
      : undefined;

  let simShader: ShaderProgramId | 0 = 0;
  let particleBuffer: BufferId | 0 = 0;
  const initZeros = new Uint8Array(maxParticles * PARTICLE_BYTES);

  if (supportsCompute) {
    const simRes = assets.registerShaderProgram({
      code: VFX_SIMULATE_WGSL,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${prefix}.simulate`,
    });
    if (!simRes.ok) return simRes;
    simShader = simRes.value;

    const bufRes = assets.createBuffer(
      {
        size: initZeros.byteLength,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: `${prefix}.particles`,
      },
      initZeros,
    );
    if (!bufRes.ok) {
      assets.destroyShaderProgram(simShader);
      return bufRes;
    }
    particleBuffer = bufRes.value;
  } else if (useCpuVertexFallback) {
    const bufRes = assets.createBuffer(
      {
        size: initZeros.byteLength,
        usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
        label: `${prefix}.particles-vb`,
      },
      initZeros,
    );
    if (!bufRes.ok) return bufRes;
    particleBuffer = bufRes.value;
  }

  const renderShaders = new Map<string, ShaderProgramId>();
  const ensureRenderShader = (
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat | undefined,
    sampleCount: 1 | 4,
  ): Result<ShaderProgramId, KernelError> => {
    const modeTag = supportsCompute ? 'storage' : 'vb';
    const depthTag = depthFormat ?? 'no-depth';
    const key = `${modeTag}|${colorFormat}|${depthTag}|${sampleCount}`;
    const cached = renderShaders.get(key);
    if (cached !== undefined) return ok(cached);
    const res = assets.registerShaderProgram({
      code: supportsCompute ? VFX_BILLBOARD_WGSL : VFX_BILLBOARD_VB_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      ...(supportsCompute ? {} : { vertexBufferLayouts: VFX_INSTANCE_VERTEX_LAYOUTS }),
      colorFormats: [colorFormat],
      blendMode: blendMode === 'additive' ? 'additive' : 'premultiplied',
      ...(depthFormat === undefined
        ? {}
        : {
            depthStencil: {
              format: depthFormat,
              depthWriteEnabled: false,
              depthCompare: 'greater-equal',
            },
          }),
      sampleCount,
      label: `${prefix}.render.${modeTag}.${depthTag}.${sampleCount}x`,
    });
    if (!res.ok) return res;
    renderShaders.set(key, res.value);
    return res;
  };

  const simUboF32 = new Float32Array(8);
  const simUboBytes = new Uint8Array(simUboF32.buffer);
  const renderUboF32 = new Float32Array(24);
  const renderUboBytes = new Uint8Array(renderUboF32.buffer);
  const ringF32 = new Float32Array(maxParticles * PARTICLE_FLOATS);
  const ringBytes = new Uint8Array(ringF32.buffer);
  const rightVec: [number, number, number] = [1, 0, 0];
  const upVec: [number, number, number] = [0, 1, 0];

  const emitters = new Map<number, LiveEmitter>();
  let nextEmitterId = 1;
  let rngState = 0x9e37_79b9;
  let cursor = 0;
  let pendingStartSlot = 0;
  let pendingCount = 0;
  let pendingClear = false;
  let dtSeconds = 1 / 60;
  const gravity = options.gravity ?? [0, -9.81, 0];
  const drag = options.drag ?? 0.0;

  const nextSignedRand = (): number => {
    let x = rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    rngState = x >>> 0;
    return (rngState / 0xffff_ffff) * 2 - 1;
  };

  const enqueueRawParticle = (
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    r: number,
    g: number,
    b: number,
    a: number,
    size: number,
    endSizeScale: number,
    fadeAlpha: number,
  ): void => {
    if (pendingCount === 0) pendingStartSlot = cursor;
    const slot = cursor;
    cursor = (cursor + 1) % maxParticles;
    const base = slot * PARTICLE_FLOATS;
    ringF32[base] = px;
    ringF32[base + 1] = py;
    ringF32[base + 2] = pz;
    ringF32[base + 3] = 0;
    ringF32[base + 4] = vx;
    ringF32[base + 5] = vy;
    ringF32[base + 6] = vz;
    ringF32[base + 7] = life;
    ringF32[base + 8] = r;
    ringF32[base + 9] = g;
    ringF32[base + 10] = b;
    ringF32[base + 11] = a;
    ringF32[base + 12] = size;
    ringF32[base + 13] = endSizeScale;
    ringF32[base + 14] = fadeAlpha;
    ringF32[base + 15] = 0;
    if (pendingCount < maxParticles) pendingCount += 1;
  };

  const tickEmitters = (dt: number): void => {
    if (emitters.size === 0 || dt <= 0) return;
    for (const em of emitters.values()) {
      if (!em.enabled || em.rate <= 0) continue;
      em.carry += em.rate * dt;
      const emitN = Math.min(Math.floor(em.carry), maxParticles);
      if (emitN <= 0) continue;
      em.carry -= emitN;
      for (let i = 0; i < emitN; i++) {
        enqueueRawParticle(
          em.px + nextSignedRand() * em.spx,
          em.py + nextSignedRand() * em.spy,
          em.pz + nextSignedRand() * em.spz,
          em.vx + nextSignedRand() * em.svx,
          em.vy + nextSignedRand() * em.svy,
          em.vz + nextSignedRand() * em.svz,
          em.lifetime,
          em.r,
          em.g,
          em.b,
          em.a,
          em.size,
          em.endSizeScale,
          em.fadeAlpha,
        );
      }
    }
  };

  const flushPendingSpawns = (): void => {
    if (particleBuffer === 0) return;
    if (pendingClear) {
      pendingClear = false;
      assets.writeBuffer(particleBuffer, 0, initZeros);
    }
    if (pendingCount === 0) return;
    const count = pendingCount;
    const start = pendingStartSlot;
    pendingCount = 0;
    if (count >= maxParticles) {
      assets.writeBuffer(particleBuffer, 0, ringBytes);
      return;
    }
    const tailCount = Math.min(count, maxParticles - start);
    assets.writeBuffer(
      particleBuffer,
      start * PARTICLE_BYTES,
      ringBytes.subarray(start * PARTICLE_BYTES, (start + tailCount) * PARTICLE_BYTES),
    );
    const wrapCount = count - tailCount;
    if (wrapCount > 0) {
      assets.writeBuffer(particleBuffer, 0, ringBytes.subarray(0, wrapCount * PARTICLE_BYTES));
    }
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-transparent',
    after: ['kernel.oit'],
    before: [
      'kernel.volumetric-fog',
      'kernel.water-advanced',
      'kernel.depth-of-field',
      'standard-light-shafts',
      'kernel.debug-draw',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (simulationMode === 'unsupported' || targets.sceneDepth === undefined) {
        return ok(undefined);
      }
      const colorTarget = targets.currentColor ?? targets.sceneColor;
      const { depthTarget, depthFormat, colorFormat, sampleCount } = resolveVfxPassTargets(
        targets,
        colorTarget,
        targets.sceneDepth,
        options,
      );
      const renderShaderRes = ensureRenderShader(colorFormat, depthFormat, sampleCount);
      if (!renderShaderRes.ok) return renderShaderRes;
      const renderShader = renderShaderRes.value;

      if (supportsCompute && simShader !== 0 && particleBuffer !== 0) {
        let simBg = 0;
        const simPass = builder.addComputePass(`${prefix}.sim-pass`, {
          prepare: (frame, res) => {
            const dt =
              frame.deltaSeconds !== undefined && frame.deltaSeconds > 0
                ? frame.deltaSeconds
                : dtSeconds;
            tickEmitters(dt);
            flushPendingSpawns();
            simUboF32[0] = dt;
            simUboF32[1] = drag;
            simUboF32[2] = maxParticles;
            simUboF32[3] = 0;
            simUboF32[4] = gravity[0];
            simUboF32[5] = gravity[1];
            simUboF32[6] = gravity[2];
            simUboF32[7] = 0;
            const uboSlice = res.writeUniform(simUboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
            b.bindBuffer(1, particleBuffer as BufferId);
            simBg = b.finish();
          },
          encode: (pass) => {
            pass.dispatch(
              simShader as ShaderProgramId,
              simBg as BindingSetId,
              0,
              0,
              Math.ceil(maxParticles / 64),
              1,
              1,
            );
          },
        });
        if (!simPass.ok) return simPass;
      }

      const hasStencil = depthFormat !== undefined && depthFormatHasStencil(depthFormat);
      let renderBg = 0;
      return builder.addRasterPass(`${prefix}.render-pass`, {
        colorAttachments: [{ target: colorTarget, loadOp: 'load', storeOp: 'store' }],
        ...(depthTarget === undefined
          ? {}
          : {
              depthAttachment: {
                target: depthTarget,
                readOnly: true,
                ...(hasStencil ? { stencilReadOnly: true } : {}),
              },
            }),
        prepare: (frame, res) => {
          if (!supportsCompute && particleBuffer !== 0) {
            const dt =
              frame.deltaSeconds !== undefined && frame.deltaSeconds > 0
                ? frame.deltaSeconds
                : dtSeconds;
            if (pendingClear) {
              pendingClear = false;
              ringF32.fill(0);
              pendingCount = 0;
            }
            stepParticlesOnCpu(ringF32, maxParticles, dt, drag, gravity);
            tickEmitters(dt);
            pendingCount = 0;
            assets.writeBuffer(particleBuffer, 0, ringBytes);
          }
          renderUboF32.set(frame.camera.viewProj, 0);
          extractCameraBasis(frame, rightVec, upVec);
          renderUboF32[16] = rightVec[0];
          renderUboF32[17] = rightVec[1];
          renderUboF32[18] = rightVec[2];
          renderUboF32[19] = 0;
          renderUboF32[20] = upVec[0];
          renderUboF32[21] = upVec[1];
          renderUboF32[22] = upVec[2];
          renderUboF32[23] = 0;
          const uboSlice = res.writeUniform(renderUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
          if (supportsCompute && particleBuffer !== 0) {
            b.bindBuffer(1, particleBuffer);
          }
          renderBg = b.finish();
        },
        encode: (pass) => {
          const stateBits = blendMode === 'additive' ? 1 << 6 : 1 << 5;
          pass.setShaderPipeline(renderShader, stateBits, 2, 0);
          pass.setBindGroup(0, renderBg as BindingSetId);
          if (!supportsCompute && particleBuffer !== 0) {
            pass.setVertexBuffer(0 | 0x8000_0000, particleBuffer, 0);
          }
          pass.draw(6, maxParticles, 0, 0);
        },
      });
    },
  };

  let disposed = false;
  return ok({
    feature,
    maxParticles,
    simulationMode,
    unsupportedDiagnostic,
    get emitterCount() {
      return emitters.size;
    },
    spawn(desc) {
      if (disposed || simulationMode === 'unsupported') return;
      const vel = desc.velocity ?? [0, 0, 0];
      const col = desc.color ?? [1, 1, 1, 1];
      enqueueRawParticle(
        desc.position[0],
        desc.position[1],
        desc.position[2],
        vel[0],
        vel[1],
        vel[2],
        Math.max(0.01, desc.lifetime ?? 1.0),
        col[0],
        col[1],
        col[2],
        col[3],
        Math.max(0.001, desc.size ?? 0.25),
        desc.endSizeScale ?? 1.0,
        desc.fadeAlpha === false ? 0 : 1,
      );
    },
    addEmitter(desc) {
      const id = nextEmitterId++;
      if (!disposed) emitters.set(id, makeLiveEmitter(desc));
      return id;
    },
    updateEmitter(id, patch) {
      const em = emitters.get(id);
      if (em === undefined) return false;
      applyEmitterPatch(em, patch);
      return true;
    },
    removeEmitter(id) {
      return emitters.delete(id);
    },
    setDeltaTime(dt) {
      dtSeconds = Math.max(0, dt);
    },
    clear() {
      pendingCount = 0;
      pendingClear = true;
      cursor = 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      emitters.clear();
      if (simShader !== 0) {
        assets.destroyShaderProgram(simShader);
        simShader = 0;
      }
      for (const sid of renderShaders.values()) {
        assets.destroyShaderProgram(sid);
      }
      renderShaders.clear();
      if (particleBuffer !== 0) {
        assets.destroyBuffer(particleBuffer);
        particleBuffer = 0;
      }
    },
  });
}
