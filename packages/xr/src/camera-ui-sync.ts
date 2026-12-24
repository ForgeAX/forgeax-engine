import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform } from '@forgeax/engine-scene';
import { XrUiPanel } from './components.js';
import type { Fxr1FrameState } from './fxr1.js';

export interface XrEyeCameraOutputMutable {
  readonly worldPos: Float32Array; // [x, y, z]
  readonly worldQuat: Float32Array; // [x, y, z, w]
  tanLeft: number;
  tanRight: number;
  tanUp: number;
  tanDown: number;
}

export interface XrStereoCameraPairMutable {
  readonly left: XrEyeCameraOutputMutable;
  readonly right: XrEyeCameraOutputMutable;
}

export function createXrStereoCameraPair(): XrStereoCameraPairMutable {
  const makeEye = (): XrEyeCameraOutputMutable => ({
    worldPos: new Float32Array(3),
    worldQuat: new Float32Array([0, 0, 0, 1]),
    tanLeft: -0.9,
    tanRight: 0.9,
    tanUp: 0.9,
    tanDown: -0.9,
  });
  return { left: makeEye(), right: makeEye() };
}

function mulQuatInto(
  a: readonly [number, number, number, number],
  b: Float32Array,
  out: Float32Array,
): void {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0] ?? 0;
  const by = b[1] ?? 0;
  const bz = b[2] ?? 0;
  const bw = b[3] ?? 1;
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
}

function quatFromMat4(m: ArrayLike<number>): [number, number, number, number] {
  const m00 = m[0] ?? 1;
  const m01 = m[4] ?? 0;
  const m02 = m[8] ?? 0;
  const m10 = m[1] ?? 0;
  const m11 = m[5] ?? 1;
  const m12 = m[9] ?? 0;
  const m20 = m[2] ?? 0;
  const m21 = m[6] ?? 0;
  const m22 = m[10] ?? 1;
  const trace = m00 + m11 + m22;
  let x = 0;
  let y = 0;
  let z = 0;
  let w = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
}

function isEyeViewValid(view: Fxr1FrameState['views'][0]): boolean {
  if (
    !Number.isFinite(view.tanLeft) ||
    !Number.isFinite(view.tanRight) ||
    !Number.isFinite(view.tanUp) ||
    !Number.isFinite(view.tanDown) ||
    view.tanLeft >= view.tanRight ||
    view.tanDown >= view.tanUp
  ) {
    return false;
  }
  const pos = view.pose.pos;
  const quat = view.pose.quat;
  return (
    Number.isFinite(pos[0]) &&
    Number.isFinite(pos[1]) &&
    Number.isFinite(pos[2]) &&
    Number.isFinite(quat[0]) &&
    Number.isFinite(quat[1]) &&
    Number.isFinite(quat[2]) &&
    Number.isFinite(quat[3])
  );
}

/**
 * Composes `XrOrigin.GlobalTransform.world × FXR1.views[0|1]` into reusable
 * stereo world-space camera descriptors with zero heap allocation per frame.
 * Never substitutes a stale or duplicate eye view when either eye is missing or invalid.
 */
export function syncXrStereoCameras(
  world: World,
  originEntity: EntityHandle,
  frame: Fxr1FrameState,
  out: XrStereoCameraPairMutable,
): boolean {
  if (!frame.viewsValid || frame.viewCount < 2) return false;
  if (!isEyeViewValid(frame.views[0]) || !isEyeViewValid(frame.views[1])) return false;
  const gtr = world.get(originEntity, GlobalTransform);
  if (!gtr.ok) return false;
  const m = gtr.value.world;
  const originQuat = quatFromMat4(m);

  const pairs: readonly [(typeof frame.views)[0], XrEyeCameraOutputMutable][] = [
    [frame.views[0], out.left],
    [frame.views[1], out.right],
  ];
  for (const [view, dst] of pairs) {
    const lx = view.pose.pos[0] ?? 0;
    const ly = view.pose.pos[1] ?? 0;
    const lz = view.pose.pos[2] ?? 0;
    dst.worldPos[0] = (m[0] ?? 1) * lx + (m[4] ?? 0) * ly + (m[8] ?? 0) * lz + (m[12] ?? 0);
    dst.worldPos[1] = (m[1] ?? 0) * lx + (m[5] ?? 1) * ly + (m[9] ?? 0) * lz + (m[13] ?? 0);
    dst.worldPos[2] = (m[2] ?? 0) * lx + (m[6] ?? 0) * ly + (m[10] ?? 1) * lz + (m[14] ?? 0);
    mulQuatInto(originQuat, view.pose.quat, dst.worldQuat);
    dst.tanLeft = view.tanLeft;
    dst.tanRight = view.tanRight;
    dst.tanUp = view.tanUp;
    dst.tanDown = view.tanDown;
  }
  return true;
}

/**
 * Tracks per-panel dirty state so `XrUiPaint` only triggers `vello_gpu` rasterization
 * on dirty frames (`rasterCount` delta == `0` on static HUD frames).
 */
export class XrUiPaintScheduler {
  private readonly dirtySet = new Set<EntityHandle>();
  private readonly rasterCounts = new Map<EntityHandle, number>();

  markDirty(panelEntity: EntityHandle): void {
    this.dirtySet.add(panelEntity);
  }

  getRasterCount(panelEntity: EntityHandle): number {
    return this.rasterCounts.get(panelEntity) ?? 0;
  }

  /**
   * Evaluates all visible `XrUiPanel` entities and invokes `paintPanel` ONLY for
   * dirty or never-painted panels. Returns the number of panels rasterized this frame.
   */
  stepPaint(world: World, paintPanel: (panelEntity: EntityHandle) => void): number {
    const q = world.query({ read: [XrUiPanel] });
    if (!q.ok) return 0;
    const spans = q.value.spans();
    if (!spans.ok) return 0;
    let paintedThisFrame = 0;
    for (const span of spans.value) {
      const visibleCol = span.get(XrUiPanel).visible;
      for (let i = 0; i < span.length; i++) {
        if (!visibleCol[i]) continue;
        const entity = span.entities[i] as EntityHandle;
        const prevCount = this.rasterCounts.get(entity) ?? 0;
        const needsPaint = prevCount === 0 || this.dirtySet.has(entity);
        if (!needsPaint) continue;
        paintPanel(entity);
        this.rasterCounts.set(entity, prevCount + 1);
        this.dirtySet.delete(entity);
        paintedThisFrame += 1;
      }
    }
    return paintedThisFrame;
  }
}
