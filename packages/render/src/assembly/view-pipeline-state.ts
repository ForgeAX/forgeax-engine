import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import type { DeviceScope } from '../lifecycle';
import { COOKIE_MATRIX_BYTES } from '../prepare/extended-lighting/resources';
import { MESH_PER_ENTITY_STRIDE, MESH_UBO_FULL_ARRAY_BYTES } from '../record/mesh-ssbo';
import { createPointsLinesViewBuffer } from '../record/points-lines-view-buffer';
import {
  INITIAL_VIEW_PASS_RESOURCES,
  MATERIAL_PER_ENTITY_STRIDE,
  MATERIAL_UNIFORM_BYTES,
  type PipelineState,
  type RenderSystemInternals,
} from '../record/render-context';
import {
  initializeShadowCasterUniforms,
  SHADOW_CASTER_BUFFER_SIZE,
} from '../record/shadow-caster-uniforms';
import { ShadowViewResources } from '../record/shadow-view-resources';
import { SHADOW_PARAMS_BYTES, VIEW_UNIFORM_BUFFER_SIZE } from '../record/view-ubo';
import { createMeshSsboGrowController, INITIAL_MESH_SSBO_SLOT_COUNT } from './mesh-ssbo-grow';
import { ownBloomGenerations } from './webgpu-ready-bloom';
import {
  BLOOM_COMPOSITE_PARAMS_BYTES,
  BLOOM_HORIZONTAL_PARAMS_BYTES,
  BLOOM_VERTICAL_PARAMS_BYTES,
} from './webgpu-ready-contract';

/** The view shares immutable skybox resources and writes its own rotation UBO. */
function viewSkyboxResources(
  getShared: PipelineState['perPassResources']['getSkyboxResources'],
  allocate: (label: string, size: number) => Buffer,
): PipelineState['perPassResources']['getSkyboxResources'] {
  if (getShared === undefined) return undefined;
  let owned: ReturnType<typeof getShared>;
  return () => {
    if (owned !== undefined) return owned;
    const shared = getShared();
    if (shared === undefined) return undefined;
    owned = { ...shared, skyboxRotationBuffer: allocate('skybox-rotation', 16) };
    return owned;
  };
}

/** Static programs and asset residency are shared; every writable view binding is private. */
export function createViewPipelineState(
  base: PipelineState,
  internals: RenderSystemInternals,
  scope: DeviceScope,
) {
  const device: RhiDevice = internals.device;
  const releaseBuffer = (buffer: Buffer) => {
    device.destroyBuffer(buffer);
  };
  const ownedBuffer = (
    owner: DeviceScope,
    label: string,
    size: number,
    usage = 0x40 | 0x08,
  ): Buffer => {
    const result = device.createBuffer({ label, size, usage });
    if (!result.ok) throw result.error;
    owner._adopt('buffer', result.value, releaseBuffer);
    return result.value;
  };
  const allocate = (label: string, size: number, usage?: number) =>
    ownedBuffer(scope, `view:${scope.owner}:${label}`, size, usage);
  const mesh = createMeshSsboGrowController({
    device: {
      limits: device.limits,
      createBuffer: (d) => {
        const result = device.createBuffer(d);
        if (!result.ok) throw result.error;
        return result.value;
      },
      destroyBuffer: releaseBuffer,
    },
    scope,
    meshStride: MESH_PER_ENTITY_STRIDE,
    meshBindingSize: device.caps.storageBuffer ? MESH_PER_ENTITY_STRIDE : MESH_UBO_FULL_ARRAY_BYTES,
    materialBindingSize: MATERIAL_UNIFORM_BYTES,
    uniformPages: !device.caps.storageBuffer,
    errorRegistry: internals.errorRegistry,
    initialSlotCount: INITIAL_MESH_SSBO_SLOT_COUNT,
    materialStride: MATERIAL_PER_ENTITY_STRIDE,
    meshUsage: (device.caps.storageBuffer ? 0x80 : 0x40) | 0x08,
    materialUsage: 0x40 | 0x08,
  });
  mesh.initialBuild();
  const bloom = ownBloomGenerations(
    scope,
    'bloom',
    internals.errorRegistry,
    () => {
      base.perPassResources.ensureBloomResources?.();
      const shared = base.perPassResources.getBloomResources?.();
      if (shared == null) return undefined;
      base.perPassResources.commitBloomResources?.();
      return shared;
    },
    (child, generation, shared) => {
      return {
        ...shared,
        scope: child,
        generation,
        bloomHorizontalParamsBuffer: ownedBuffer(
          child,
          'bloom-horizontal',
          BLOOM_HORIZONTAL_PARAMS_BYTES,
        ),
        bloomVerticalParamsBuffer: ownedBuffer(
          child,
          'bloom-vertical',
          BLOOM_VERTICAL_PARAMS_BYTES,
        ),
        bloomCompositeParamsBuffer: ownedBuffer(
          child,
          'bloom-composite',
          BLOOM_COMPOSITE_PARAMS_BYTES,
        ),
      };
    },
  );
  const perPassResources = {
    ...base.perPassResources,
    getSkyboxResources: viewSkyboxResources(base.perPassResources.getSkyboxResources, allocate),
    ...bloom,
    ...INITIAL_VIEW_PASS_RESOURCES,
  };
  const pointsLinesView = createPointsLinesViewBuffer(device, scope);
  const state: PipelineState = {
    ...base,
    perPassResources,
    viewUniformBuffer: allocate('camera', VIEW_UNIFORM_BUFFER_SIZE),
    get pointsLinesViewBuffer() {
      return pointsLinesView.buffer;
    },
    ensurePointsLinesViewCapacity: pointsLinesView.ensureCapacity,
    shadowCasterCascadeBuffer: initializeShadowCasterUniforms(
      device.queue,
      allocate('shadow-casters', SHADOW_CASTER_BUFFER_SIZE),
    ),
    shadowParamsBuffer: allocate('shadow-params', SHADOW_PARAMS_BYTES),
    meshStorageBuffer: mesh.state.mesh as PipelineState['meshStorageBuffer'],
    materialUniformBuffer: mesh.state.material as PipelineState['materialUniformBuffer'],
    ...(base.cookieMatrixBuffer === undefined
      ? {}
      : {
          cookieMatrixBuffer: allocate('cookie-matrices', COOKIE_MATRIX_BYTES),
          spotModifierUploadState: { ies: new Map(), cookie: new Map(), cookieMatrix: new Map() },
        }),
  };
  Object.assign(state, { shadowViewResources: new ShadowViewResources(state) });
  return { state, mesh };
}
