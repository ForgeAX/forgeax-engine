// Private pure helpers for `KernelRenderHost`: frustum light culling, capability flag resolution,
// and pre-opaque HDRP Ambient Occlusion option routing.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type {
  KernelStandardLightInput,
  RenderKernelExecutionTarget,
} from '@forgeax/engine-render-kernel';
import { Camera } from '../components/camera';
import { Outline, type OutlineSnapshot, resolveOutline } from '../components/outline';
import type { EcsAmbientOcclusionInput } from './ecs-autowire-sync';
import type { KernelCapabilities } from './kernel-render-capabilities';
import type { KernelRenderWorldOptions } from './kernel-render-host';

const FRUSTUM_PLANE_SIGNS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [2, 1],
  [2, -1],
];

function extractNormalizedFrustumPlanes(
  vp: ArrayLike<number> | undefined,
  out: Float64Array,
): boolean {
  if (vp === undefined || vp.length < 16) return false;
  for (let p = 0; p < 6; p++) {
    const [row, sign] = FRUSTUM_PLANE_SIGNS[p] as readonly [number, number];
    const a = (vp[3] as number) + sign * (vp[row] as number);
    const b = (vp[7] as number) + sign * (vp[4 + row] as number);
    const c = (vp[11] as number) + sign * (vp[8 + row] as number);
    const d = (vp[15] as number) + sign * (vp[12 + row] as number);
    const len = Math.hypot(a, b, c);
    if (!Number.isFinite(len) || len < 1e-8) return false;
    const inv = 1 / len;
    const base = p * 4;
    out[base] = a * inv;
    out[base + 1] = b * inv;
    out[base + 2] = c * inv;
    out[base + 3] = d * inv;
  }
  return true;
}

function sphereIntersectsPlanes(
  planes: Float64Array,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): boolean {
  for (let p = 0; p < 24; p += 4) {
    const dist =
      (planes[p] as number) * cx +
      (planes[p + 1] as number) * cy +
      (planes[p + 2] as number) * cz +
      (planes[p + 3] as number);
    if (dist < -radius) return false;
  }
  return true;
}

function punctualLightIntersectsFrustum(
  l: KernelStandardLightInput,
  planes: Float64Array,
): boolean {
  if (l.castShadow === true || (l.kind !== 'point' && l.kind !== 'spot')) return true;
  const pos = l.position;
  const range = l.range;
  if (pos === undefined || range === undefined || !(range > 0 && range < 1e7)) return true;
  let cx = pos[0];
  let cy = pos[1];
  let cz = pos[2];
  const ha = l.sourceHalfAxis;
  const ext = (l.sourceRadius ?? 0) + (ha === undefined ? 0 : Math.hypot(ha[0], ha[1], ha[2]));
  let radius = range + ext;
  if (l.kind === 'spot' && ext === 0 && l.direction !== undefined && (l.outerConeCos ?? 0) > 0.71) {
    const [dx, dy, dz] = l.direction;
    const dLen = Math.hypot(dx, dy, dz);
    if (dLen > 1e-6) {
      const s = range / (2 * Math.min(1, l.outerConeCos as number));
      cx += (dx / dLen) * s;
      cy += (dy / dLen) * s;
      cz += (dz / dLen) * s;
      radius = s;
    }
  }
  return sphereIntersectsPlanes(planes, cx, cy, cz, radius);
}

export function cullFinitePunctualLightsByFrustum(
  lights: readonly KernelStandardLightInput[],
  viewProj: ArrayLike<number> | undefined,
  planesScratch: Float64Array,
  indexedLights?: ReadonlySet<number>,
): readonly KernelStandardLightInput[] {
  if (lights.length <= 8 || !extractNormalizedFrustumPlanes(viewProj, planesScratch)) {
    return lights;
  }
  // The shader indexes the shared LF and modifier buffers by light row + 1.
  // Compacting *any* earlier row moves a projector onto a different record.
  // Keep that prefix stable for every pass sharing the buffers. Ordinary
  // frames and unbound trailing lights retain the regular frustum cull.
  let firstCullable = 0;
  if (indexedLights?.size) {
    for (let i = lights.length - 1; i >= 0; i--) {
      if (indexedLights.has((lights[i] as KernelStandardLightInput).id)) {
        firstCullable = i + 1;
        break;
      }
    }
  }
  let culled: KernelStandardLightInput[] | undefined;
  for (let i = firstCullable; i < lights.length; i++) {
    const l = lights[i] as KernelStandardLightInput;
    const keep = punctualLightIntersectsFrustum(l, planesScratch);
    if (!keep && culled === undefined) {
      culled = lights.slice(0, i);
    } else if (keep && culled !== undefined) {
      culled.push(l);
    }
  }
  return culled ?? lights;
}

export function mergeExcludedEntities(
  a: ReadonlySet<EntityHandle> | undefined,
  b: ReadonlySet<EntityHandle> | undefined,
): ReadonlySet<EntityHandle> | undefined {
  if (b === undefined || b.size === 0) return a;
  if (a === undefined || a.size === 0) return b;
  const combined = new Set(a);
  for (const e of b) combined.add(e);
  return combined;
}

function readCapFlag(
  owner: RenderKernelExecutionTarget,
  v: boolean | (() => boolean) | undefined,
  fallback: boolean,
): boolean {
  if (typeof v === 'function') return v.call(owner) === true;
  return typeof v === 'boolean' ? v : fallback;
}

function readCapNumber(
  owner: RenderKernelExecutionTarget,
  v: number | (() => number) | undefined,
  fallback: number,
): number {
  const n = typeof v === 'function' ? v.call(owner) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

export interface HostFeatureCapabilityFlags {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture: boolean;
  readonly supportsMsaaDepth: boolean;
  readonly storageBuffersPerShaderStage: number;
  readonly r16floatRenderable: boolean;
  readonly rg16floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
  readonly rgba32floatRenderable: boolean;
  readonly maxColorAttachments: number;
  readonly maxColorAttachmentBytesPerSample: number;
}

export function resolveHostFeatureCapabilities(
  kernel: RenderKernelExecutionTarget,
  caps: KernelCapabilities,
): HostFeatureCapabilityFlags {
  return {
    supportsCompute: caps.supportsCompute,
    supportsStorageTexture: caps.rhiCaps.storageTexture,
    supportsMsaaDepth: caps.rhiCaps.depthTextureLoad,
    storageBuffersPerShaderStage:
      caps.deviceLimits?.maxStorageBuffersPerShaderStage ?? (caps.supportsStorageBuffer ? 8 : 0),
    r16floatRenderable: readCapFlag(
      kernel,
      kernel.r16floatRenderable,
      caps.rhiCaps.rg16floatRenderable === true,
    ),
    rg16floatRenderable: readCapFlag(
      kernel,
      kernel.rg16floatRenderable,
      caps.rhiCaps.rg16floatRenderable === true,
    ),
    rgba16floatRenderable: readCapFlag(
      kernel,
      kernel.rgba16floatRenderable,
      caps.rhiCaps.rgba16floatRenderable === true,
    ),
    rgba32floatRenderable: readCapFlag(
      kernel,
      kernel.rgba32floatRenderable,
      caps.rhiCaps.rgba32floatRenderable === true,
    ),
    maxColorAttachments: readCapNumber(
      kernel,
      kernel.maxColorAttachments,
      caps.deviceLimits?.maxColorAttachments ?? caps.rhiCaps.maxColorAttachments,
    ),
    maxColorAttachmentBytesPerSample: readCapNumber(
      kernel,
      kernel.maxColorAttachmentBytesPerSample,
      caps.deviceLimits?.maxColorAttachmentBytesPerSample ?? 32,
    ),
  };
}

export function hasActiveDistanceOutline(
  world: World,
  cameraEntity: EntityHandle | undefined,
  suppress: boolean,
): boolean {
  if (suppress) return false;
  const q = world.query({ read: [Camera, Outline] });
  if (!q.ok) return false;
  let found: OutlineSnapshot | undefined;
  let fallback: OutlineSnapshot | undefined;
  q.value.forEach((row) => {
    if (found !== undefined) return;
    const resolved = resolveOutline(row.get(Outline));
    if (!resolved.ok || resolved.value === undefined) return;
    if (cameraEntity !== undefined && row.entity === cameraEntity) {
      found = resolved.value;
    } else if (fallback === undefined) {
      fallback = resolved.value;
    }
  });
  const snap = found ?? fallback;
  return (
    snap !== undefined &&
    snap.distanceField === true &&
    snap.distanceStyle !== undefined &&
    snap.entities.length > 0
  );
}

export function resolveHostPreOpaqueAoOptions(
  preAo: EcsAmbientOcclusionInput | undefined,
  options: KernelRenderWorldOptions,
  forwardPrepassDisabled: boolean,
  supportsForwardExtras: boolean,
): {
  readonly forwardFullDepthSsao: KernelRenderWorldOptions['forwardFullDepthSsao'];
  readonly deferredAo: KernelRenderWorldOptions['deferredAo'];
} {
  if (preAo?.enabled !== true) {
    return { forwardFullDepthSsao: options.forwardFullDepthSsao, deferredAo: options.deferredAo };
  }
  const forwardFullDepthSsao =
    options.forwardFullDepthSsao ??
    (options.renderPath !== 'deferred' && !forwardPrepassDisabled && supportsForwardExtras
      ? {
          enabled: true,
          radius: preAo.radius,
          bias: preAo.bias ?? 0.025,
          intensity: preAo.intensity,
        }
      : undefined);
  const deferredAo =
    options.deferredAo ??
    (options.renderPath === 'deferred'
      ? {
          enabled: true,
          method: 'gtao' as const,
          radius: preAo.radius,
          intensity: preAo.intensity,
          ...(preAo.bias === undefined ? {} : { bias: preAo.bias }),
          ...(preAo.power === undefined ? {} : { power: preAo.power }),
          ...(preAo.fadeDistance === undefined ? {} : { fadeDistance: preAo.fadeDistance }),
          ...(preAo.fadeRadius === undefined ? {} : { fadeRadius: preAo.fadeRadius }),
        }
      : undefined);
  return { forwardFullDepthSsao, deferredAo };
}

export function resolveWorldOutputPolicy(options: KernelRenderWorldOptions) {
  const outputContract =
    options.outputContract ??
    (options.portableOutputContract === true ? ('standard-output-v1' as const) : undefined);
  return {
    ...(outputContract !== undefined ? { outputContract } : {}),
    ...(options.outputDither !== undefined ? { outputDither: options.outputDither } : {}),
    ...(options.premultipliedAlpha !== undefined
      ? { premultipliedAlpha: options.premultipliedAlpha }
      : {}),
  };
}

function isTypedStandardShadowPassName(name: string): boolean {
  return (
    name.startsWith('standard-shadow-csm-') ||
    name.startsWith('standard-shadow-static-csm-') ||
    name.startsWith('standard-shadow-spot-') ||
    name.startsWith('standard-shadow-point-')
  );
}

export function collectHostExecutedPassNames(
  planarCapturedFaces: number,
  passes: readonly string[],
): readonly string[] {
  const hasLegacyAnchor = passes.includes('standard-shadow-depth');
  const hasTypedShadow = !hasLegacyAnchor && passes.some(isTypedStandardShadowPassName);
  if (planarCapturedFaces <= 0 && !hasTypedShadow) return passes;
  const out: string[] = [];
  for (let f = 0; f < planarCapturedFaces; f++) {
    out.push(`planar-reflection-face-${f}`);
  }
  let insertedAnchor = !hasTypedShadow;
  for (let i = 0; i < passes.length; i++) {
    const name = passes[i];
    if (name === undefined) continue;
    if (!insertedAnchor && isTypedStandardShadowPassName(name)) {
      out.push('standard-shadow-depth');
      insertedAnchor = true;
    }
    out.push(name);
  }
  return out;
}

export function appendHostBatchExecutedPassNames(
  batchPasses: string[],
  planarCapturedFaces: number,
  passes: readonly string[],
): void {
  const full = collectHostExecutedPassNames(planarCapturedFaces, passes);
  for (let i = 0; i < full.length; i++) {
    const passName = full[i];
    if (passName !== undefined && !batchPasses.includes(passName)) {
      batchPasses.push(passName);
    }
  }
}

export function beginRendererObserverFrame(renderer: { beginObserverFrame?(): void }): void {
  renderer.beginObserverFrame?.();
}

export function endRendererObserverFrame(renderer: { endObserverFrame?(): void }): void {
  renderer.endObserverFrame?.();
}
