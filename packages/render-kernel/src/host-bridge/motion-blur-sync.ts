import type {
  KernelStandardCameraInput,
  KernelStandardMotionBlurObjectVelocity,
} from '@forgeax/engine-shader/kernel-frame';
import { kernelMat4Multiply } from '../core-index.js';
import { writeKernelPoseMatrixAt } from './scene-helpers.js';

const DEFAULT_AABB = new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
const MAX_MOVING = 32;

export interface MotionBlurSceneHooks {
  readonly MeshFilter: unknown;
  readonly MeshRenderer: unknown;
  readonly Transform: unknown;
  readonly GlobalTransform: unknown;
  readonly createIsHidden: (world: unknown) => (entity: unknown) => boolean;
}

type WorldLike = {
  query(spec: { readonly read: readonly unknown[]; readonly optional?: readonly unknown[] }): {
    readonly ok: boolean;
    readonly value?: {
      forEach(fn: (row: { readonly entity: unknown; get(c: unknown): unknown }) => void): void;
    };
  };
};

type Vec3 = [number, number, number];
const c01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function proj(m: Float32Array, x: number, y: number, z: number, o: Vec3): boolean {
  const cw = (m[3] ?? 0) * x + (m[7] ?? 0) * y + (m[11] ?? 0) * z + (m[15] ?? 0);
  if (!Number.isFinite(cw) || cw <= 1e-4) return false;
  const inv = 1 / cw;
  o[0] = ((m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0)) * inv * 0.5 + 0.5;
  o[1] = 0.5 - ((m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[9] ?? 0) * z + (m[13] ?? 0)) * inv * 0.5;
  o[2] = c01(((m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0)) * inv);
  return true;
}

function moved(c: Float32Array, p: Float32Array): boolean {
  const dx = (c[12] ?? 0) - (p[12] ?? 0);
  const dy = (c[13] ?? 0) - (p[13] ?? 0);
  const dz = (c[14] ?? 0) - (p[14] ?? 0);
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 >= 25) return false;
  if (d2 > 1e-10) return true;
  for (let i = 0; i < 12; i++) if (Math.abs((c[i] ?? 0) - (p[i] ?? 0)) > 1e-5) return true;
  return false;
}

function projBox(m: Float32Array, a: Float32Array, z: boolean, b: Float64Array, pt: Vec3): boolean {
  let ok = false;
  for (let c = 0; c < 8; c++) {
    const px = c & 1 ? (a[3] ?? 0.5) : (a[0] ?? -0.5);
    const py = c & 2 ? (a[4] ?? 0.5) : (a[1] ?? -0.5);
    const pz = c & 4 ? (a[5] ?? 0.5) : (a[2] ?? -0.5);
    if (!proj(m, px, py, pz, pt)) continue;
    ok = true;
    b[0] = Math.min(b[0] ?? Infinity, pt[0]);
    b[1] = Math.min(b[1] ?? Infinity, pt[1]);
    b[2] = Math.max(b[2] ?? -Infinity, pt[0]);
    b[3] = Math.max(b[3] ?? -Infinity, pt[1]);
    if (z) {
      b[4] = Math.min(b[4] ?? Infinity, pt[2]);
      b[5] = Math.max(b[5] ?? -Infinity, pt[2]);
    }
  }
  return ok;
}

export class KernelMotionBlurSync {
  private readonly prevVp = new Float32Array(16);
  private readonly outPrevVp = new Float32Array(16);
  private readonly prevMats = new Map<number, Float32Array>();
  private readonly seen = new Set<number>();
  private readonly w = new Float32Array(16);
  private readonly currMvp = new Float32Array(16);
  private readonly prevMvp = new Float32Array(16);
  private readonly b = new Float64Array(6);
  private readonly pt: Vec3 = [0, 0, 0];
  private readonly cp: Vec3 = [0, 0, 0];
  private readonly pp: Vec3 = [0, 0, 0];
  private hasPrev = false;
  private active = false;

  isActive(): boolean {
    return this.active;
  }
  reset(): void {
    this.hasPrev = false;
    this.active = false;
    this.prevMats.clear();
    this.seen.clear();
  }

  augmentCamera(
    world: unknown,
    source: { getMeshLocalAabb(key: number): Float32Array | undefined },
    hooks: MotionBlurSceneHooks,
    camera: KernelStandardCameraInput,
    deltaSeconds: number | undefined,
  ): KernelStandardCameraInput {
    const mb = camera.motionBlur;
    if (!mb || mb.shutterAngle <= 0 || mb.maxRadiusPixels <= 0) {
      this.active = false;
      if (this.hasPrev || this.prevMats.size > 0) this.reset();
      return camera;
    }
    const activeVp = camera.unjitteredViewProj ?? camera.viewProj;
    const prevVp = this.hasPrev ? this.prevVp : activeVp;
    const movingObjects = this.collect(world as WorldLike, source, hooks, activeVp, prevVp);
    this.outPrevVp.set(prevVp);
    this.prevVp.set(activeVp);
    this.hasPrev = true;
    this.active = true;
    const dt =
      deltaSeconds !== undefined && Number.isFinite(deltaSeconds) && deltaSeconds > 0
        ? deltaSeconds
        : mb.deltaSeconds;
    return {
      ...camera,
      motionBlur: { ...mb, deltaSeconds: dt, prevViewProj: this.outPrevVp, movingObjects },
    };
  }

  private buildVel(
    cVp: Float32Array,
    pVp: Float32Array,
    pW: Float32Array,
    rawAabb: Float32Array,
  ): KernelStandardMotionBlurObjectVelocity | undefined {
    const a = rawAabb.length >= 6 ? rawAabb : DEFAULT_AABB;
    kernelMat4Multiply(cVp, this.w, this.currMvp);
    kernelMat4Multiply(pVp, pW, this.prevMvp);
    const cx = ((a[0] as number) + (a[3] as number)) * 0.5;
    const cy = ((a[1] as number) + (a[4] as number)) * 0.5;
    const cz = ((a[2] as number) + (a[5] as number)) * 0.5;
    if (!proj(this.currMvp, cx, cy, cz, this.cp) || !proj(this.prevMvp, cx, cy, cz, this.pp))
      return;
    const [vu, vv] = [this.cp[0] - this.pp[0], this.cp[1] - this.pp[1]];
    if (vu * vu + vv * vv < 1e-8) return;
    const b = this.b;
    b.set([Infinity, Infinity, -Infinity, -Infinity, Infinity, -Infinity]);
    const cOk = projBox(this.currMvp, a, true, b, this.pt);
    const pOk = projBox(this.prevMvp, a, false, b, this.pt);
    const [u0, v0, u1, v1] = [b[0] as number, b[1] as number, b[2] as number, b[3] as number];
    if (!(cOk || pOk) || u1 < 0 || u0 > 1 || v1 < 0 || v0 > 1) return;
    const [pu, pv] = [Math.abs(vu) * 0.75 + 0.004, Math.abs(vv) * 0.75 + 0.004];
    const [z0, z1] = [b[4] as number, b[5] as number];
    return {
      boundsUv: [c01(u0 - pu), c01(v0 - pv), c01(u1 + pu), c01(v1 + pv)],
      velUv: [vu, vv],
      depthRange: [Number.isFinite(z0) ? z0 : 0, Number.isFinite(z1) ? z1 : 1],
    };
  }

  private collect(
    world: WorldLike,
    source: { getMeshLocalAabb(key: number): Float32Array | undefined },
    hooks: MotionBlurSceneHooks,
    currVp: Float32Array,
    prevVp: Float32Array,
  ): readonly KernelStandardMotionBlurObjectVelocity[] {
    const q = world.query({
      read: [hooks.MeshFilter, hooks.MeshRenderer],
      optional: [hooks.Transform, hooks.GlobalTransform],
    });
    if (!q.ok || !q.value) return [];
    const isHidden = hooks.createIsHidden(world);
    const out: KernelStandardMotionBlurObjectVelocity[] = [];
    this.seen.clear();
    q.value.forEach((row) => {
      if (isHidden(row.entity)) return;
      const id = Number(row.entity);
      this.seen.add(id);
      writeKernelPoseMatrixAt(
        row.get(hooks.GlobalTransform) as never,
        row.get(hooks.Transform) as never,
        this.w,
        0,
      );
      let prev = this.prevMats.get(id);
      if (prev && moved(this.w, prev)) {
        const mf = row.get(hooks.MeshFilter) as { readonly assetHandle: unknown };
        const vel = this.buildVel(
          currVp,
          prevVp,
          prev,
          source.getMeshLocalAabb(Number(mf.assetHandle)) ?? DEFAULT_AABB,
        );
        if (vel) out.push(vel);
      }
      if (!prev) {
        prev = new Float32Array(16);
        this.prevMats.set(id, prev);
      }
      prev.set(this.w);
    });
    for (const id of this.prevMats.keys()) if (!this.seen.has(id)) this.prevMats.delete(id);
    if (out.length > MAX_MOVING) {
      out.sort((a, b) => b.velUv[0] ** 2 + b.velUv[1] ** 2 - (a.velUv[0] ** 2 + a.velUv[1] ** 2));
      out.length = MAX_MOVING;
    }
    return out;
  }
}
