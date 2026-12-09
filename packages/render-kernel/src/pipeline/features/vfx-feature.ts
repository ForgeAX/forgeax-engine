// GPU-Driven Particle VFX KernelRenderFeature on KernelRenderGraph:
//   Pass 1 (Compute): Simulates particle velocity, gravity, drag, and age in a GPU storage buffer
//   Pass 2 (Raster):  Renders instanced camera-facing billboard quads depth-tested against shared
//                     `targets.sceneDepth` (so GPU particles are accurately occluded by both Native
//                     ECS and Three.js foreground geometry).
// Executes identically across Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_COPY_DST = 0x08;
const PARTICLE_FLOATS = 16; // 64 bytes per particle: pos_age, vel_life, color, size_pad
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
  readonly enabled?: boolean | undefined;
}

export interface VfxKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly maxParticles: number;
  readonly emitterCount: number;
  /** Enqueues a particle spawn into the zero-allocation GPU ring buffer (coalesced upload). */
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
  // Fallback basis when caller did not pass explicit view matrix.
  rightOut[0] = 1;
  rightOut[1] = 0;
  rightOut[2] = 0;
  upOut[0] = 0;
  upOut[1] = 1;
  upOut[2] = 0;
}

/**
 * Creates a GPU-simulated, depth-tested billboard VFX `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createVfxKernelFeature(
  assets: KernelAssetApi,
  options: VfxKernelFeatureOptions = {},
): Result<VfxKernelFeatureHandle, KernelError> {
  const maxParticles = Math.max(1, Math.min(65536, (options.maxParticles ?? 1024) | 0));
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.vfx';
  const blendMode = options.blendMode ?? 'alpha';

  const simRes = assets.registerShaderProgram({
    code: VFX_SIMULATE_WGSL,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${prefix}.simulate`,
  });
  if (!simRes.ok) return simRes;

  const renderRes = assets.registerShaderProgram({
    code: VFX_BILLBOARD_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    blendMode: blendMode === 'additive' ? 'additive' : 'premultiplied',
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    },
    label: `${prefix}.render`,
  });
  if (!renderRes.ok) return renderRes;

  const initZeros = new Uint8Array(maxParticles * PARTICLE_BYTES);
  const bufRes = assets.createBuffer(
    {
      size: initZeros.byteLength,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
      label: `${prefix}.particles`,
    },
    initZeros,
  );
  if (!bufRes.ok) return bufRes;

  const simShader: ShaderProgramId = simRes.value;
  const renderShader: ShaderProgramId = renderRes.value;
  const particleBuffer: BufferId = bufRes.value;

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
      if (targets.sceneDepth === undefined) return ok(undefined);
      const sceneDepth = targets.sceneDepth;
      const colorTarget = targets.currentColor ?? targets.sceneColor;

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
          b.bindBuffer(1, particleBuffer);
          simBg = b.finish();
        },
        encode: (pass) => {
          pass.dispatch(simShader, simBg as BindingSetId, 0, 0, Math.ceil(maxParticles / 64), 1, 1);
        },
      });
      if (!simPass.ok) return simPass;

      let renderBg = 0;
      return builder.addRasterPass(`${prefix}.render-pass`, {
        colorAttachments: [{ target: colorTarget, loadOp: 'load', storeOp: 'store' }],
        depthAttachment: { target: sceneDepth, readOnly: true },
        prepare: (frame, res) => {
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
          b.bindBuffer(1, particleBuffer);
          renderBg = b.finish();
        },
        encode: (pass) => {
          const stateBits = blendMode === 'additive' ? 1 << 6 : 1 << 5;
          pass.setShaderPipeline(renderShader, stateBits, 2, 0);
          pass.setBindGroup(0, renderBg as BindingSetId);
          pass.draw(6, maxParticles, 0, 0);
        },
      });
    },
  };

  let disposed = false;
  return ok({
    feature,
    maxParticles,
    get emitterCount() {
      return emitters.size;
    },
    spawn(desc) {
      if (disposed) return;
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
      assets.destroyBuffer(particleBuffer);
    },
  });
}
