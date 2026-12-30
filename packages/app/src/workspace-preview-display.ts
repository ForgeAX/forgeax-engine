import { Disabled, type EntityHandle } from '@forgeax/engine-ecs';
import {
  createMeshBuilder,
  createWireframeGeometry,
  deriveVertexCount,
  deriveVertexLayoutProjection,
  packInterleavedVertexAttributes,
  unpackInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import { disposePluginFiber, type Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  type EditorAssistancePrimitive,
  editorAssistance,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { type AssetHandle, type MeshAsset, UV_ATTRIBUTE_KEYS } from '@forgeax/engine-types';
import type { App } from './types';
import {
  captureEngineWorkspaceAssetBinding,
  EngineWorkspaceError,
  type EngineWorkspacePreview,
  type EngineWorkspacePreviewDisplay,
  type EngineWorkspacePreviewOverlay,
  requireWorkspaceCapability,
} from './workspace';
import { workspaceMeshTriangles } from './workspace-asset-facts';

type Display = NonNullable<EngineWorkspacePreview['display']>;
type Options = {
  readonly mesh: MeshAsset;
  readonly entity: EntityHandle;
  readonly getViewportOutputMode?: () => string;
};
type DisplayController = {
  readonly syncOutputMode: (mode: string) => void;
  readonly refresh: () => ReturnType<typeof captureEngineWorkspaceAssetBinding> | undefined;
  readonly syncBaseMaterials: () => void;
};
const displayControllers = new WeakMap<Display, DisplayController>();
const MAX_UV_RESPONSE_BYTES = 8 * 1024 * 1024;
declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspacePreviewDisplay?: Display;
  }
}

/** Notify an active preview display plugin synchronously when viewport output mode changes. */
export function notifyWorkspacePreviewViewportOutput(
  display: Display | undefined,
  mode: string,
): void {
  if (display !== undefined) displayControllers.get(display)?.syncOutputMode(mode);
}

/** Rebuild cached wireframe/bounds/collision carriers and facts after in-place mesh replacement. */
export function refreshWorkspacePreviewDisplay(
  display: Display | undefined,
): ReturnType<typeof captureEngineWorkspaceAssetBinding> | undefined {
  return display !== undefined ? displayControllers.get(display)?.refresh() : undefined;
}

/** Retain fallback/upgraded MeshRenderer materials applied after display plugin creation. */
export function syncWorkspacePreviewBaseMaterials(display: Display | undefined): void {
  if (display !== undefined) displayControllers.get(display)?.syncBaseMaterials();
}

function isOverviewOutputMode(mode: string): boolean {
  return (
    mode === 'overview' ||
    mode === 'visibility-overview' ||
    mode === 'cluster-lod-overview' ||
    mode === 'dynamic-gi-overview'
  );
}

function meshVertexCount(mesh: MeshAsset): number {
  const projection = deriveVertexLayoutProjection(mesh.attributes);
  const derived = deriveVertexCount(mesh.vertices, projection);
  return derived !== undefined ? derived : (mesh.attributes.position?.byteLength ?? 0) / 12;
}

function canBuildWireframe(mesh: MeshAsset): boolean {
  const hasPosition =
    mesh.attributes.position instanceof Float32Array ||
    mesh.attributes.position instanceof ArrayBuffer ||
    (mesh.attributeStorage === 'interleaved' && mesh.attributes.position !== undefined);
  return (
    hasPosition &&
    mesh.submeshes.every(
      (section) => section.topology === 'triangle-list' || section.topology === 'triangle-strip',
    )
  );
}

function computeDisplayCapabilities(
  mesh: MeshAsset,
): EngineWorkspacePreviewDisplay['capabilities'] {
  return {
    wireframe: canBuildWireframe(mesh),
    collision: mesh.collision !== undefined,
    bounds: mesh.aabb !== undefined && Array.from(mesh.aabb).every(Number.isFinite),
  };
}

function computeUvChannels(mesh: MeshAsset): number[] {
  return UV_ATTRIBUTE_KEYS.flatMap((key, channel) =>
    mesh.attributes[key] === undefined ? [] : [channel],
  );
}

function buildCollisionWireframe(mesh: MeshAsset): MeshAsset {
  const data = mesh.collision;
  requireWorkspaceCapability(data, 'An existing collision attachment');
  return wireframe({
    kind: 'mesh',
    vertices: data.positions,
    attributes: { position: data.positions },
    indices: data.indices,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: data.indices.length,
        vertexCount: data.positions.length / 3,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Collision' }],
  });
}

function readUvLayout(
  mesh: MeshAsset,
  uvChannels: readonly number[],
  channel: number,
  assetBinding: ReturnType<typeof captureEngineWorkspaceAssetBinding>,
  signal: AbortSignal | undefined,
) {
  if (!Number.isInteger(channel) || !uvChannels.includes(channel))
    throw new EngineWorkspaceError(
      'engine-workspace-capability-unavailable',
      'An existing UV channel on this preview',
    );
  const key = UV_ATTRIBUTE_KEYS[channel];
  const projection = deriveVertexLayoutProjection(mesh.attributes);
  const vertexCount = deriveVertexCount(mesh.vertices, projection);
  if (vertexCount === undefined || key === undefined)
    throw new TypeError('UV inspection requires a valid mesh vertex layout');
  const overBudget = () => {
    throw new EngineWorkspaceError(
      'engine-workspace-capability-unavailable',
      'A UV response within the 8 MiB JSON limit',
    );
  };
  // Even single-digit numbers need two JSON bytes per array element.
  if (vertexCount * 4 > MAX_UV_RESPONSE_BYTES) overBudget();
  // Preserve Geometry's stride/offsets while decoding only the requested column.
  const attribute = unpackInterleavedVertexAttributes(mesh.vertices, {
    ...projection,
    attributes: projection.attributes.filter((entry) => entry.key === key),
  })?.[key];
  if (
    !(attribute instanceof Float32Array) ||
    attribute.length !== vertexCount * 2 ||
    !attribute.every(Number.isFinite)
  )
    throw new TypeError('UV inspection requires finite float32x2 coordinates');
  const coordinates = Array.from(attribute);
  const triangleIndices: number[] = [];
  workspaceMeshTriangles(mesh, (a, b, c) => {
    signal?.throwIfAborted();
    if (![a, b, c].every((index) => Number.isInteger(index) && index >= 0 && index < vertexCount))
      throw new TypeError('UV inspection requires valid triangle indices');
    if ((coordinates.length + triangleIndices.length + 3) * 2 > MAX_UV_RESPONSE_BYTES) overBudget();
    triangleIndices.push(a, b, c);
  });
  return { channel, lod: 0 as const, coordinates, triangleIndices, assetBinding };
}

function prepareUserOverlays(
  currentOverlays: readonly string[],
  requestedOverlays: Readonly<Record<string, EngineWorkspacePreviewOverlay | null>> | undefined,
) {
  const requested = Object.entries(requestedOverlays ?? {});
  for (const [key] of requested)
    if (!OVERLAY_KEY.test(key)) throw new TypeError(`Overlay key ${key} must match ${OVERLAY_KEY}`);
  const shown = new Set(currentOverlays);
  for (const [key, value] of requested) {
    if (value === null) shown.delete(key);
    else shown.add(key);
  }
  if (shown.size > PREVIEW_OVERLAY_LIMITS.keys)
    throw new TypeError(`At most ${PREVIEW_OVERLAY_LIMITS.keys} overlays may be shown`);
  // Build every replacement before changing any visible state.
  const prepared = requested.map(
    ([key, value]) => [key, value === null ? null : overlayMesh(key, value)] as const,
  );
  return { prepared, shown };
}

/** Bounds for caller overlays; the transport is JSON, so keep each request small. */
export const PREVIEW_OVERLAY_LIMITS = { keys: 16, vertices: 200_000 } as const;
const OVERLAY_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function overlayMesh(key: string, value: EngineWorkspacePreviewOverlay): MeshAsset {
  const perPrimitive =
    value.topology === 'line-list' ? 2 : value.topology === 'triangle-list' ? 3 : 0;
  if (perPrimitive === 0)
    throw new TypeError(`Overlay ${key} topology must be triangle-list or line-list`);
  const positions = value.positions;
  if (
    !Array.isArray(positions) ||
    positions.length === 0 ||
    positions.length % (3 * perPrimitive) !== 0
  )
    throw new TypeError(`Overlay ${key} positions must hold whole ${value.topology} primitives`);
  const count = positions.length / 3;
  if (count > PREVIEW_OVERLAY_LIMITS.vertices)
    throw new TypeError(`Overlay ${key} exceeds ${PREVIEW_OVERLAY_LIMITS.vertices} vertices`);
  const colors = value.colors;
  if (colors != null && (!Array.isArray(colors) || colors.length !== count * 4))
    throw new TypeError(`Overlay ${key} colors must hold one RGBA per vertex`);
  for (const values of [positions, colors ?? []])
    for (const value of values)
      if (!Number.isFinite(value))
        throw new TypeError(`Overlay ${key} values must be finite numbers`);
  return createMeshBuilder({
    attributes: {
      position: new Float32Array(positions),
      normal: new Float32Array(count * 3),
      uv: new Float32Array(count * 2),
      tangent: new Float32Array(count * 4),
      color: colors == null ? new Float32Array(count * 4).fill(1) : new Float32Array(colors),
    },
    submeshes: [{ topology: value.topology, materialSlot: 0 }],
    materialSlots: [{ slotName: 'Overlay' }],
  })
    .build()
    .unwrap();
}

function wireframeIndices(mesh: MeshAsset): Uint16Array | Uint32Array {
  const section = mesh.submeshes.length === 1 ? mesh.submeshes[0] : undefined;
  if (
    mesh.indices &&
    section?.topology === 'triangle-list' &&
    section.indexOffset === 0 &&
    section.indexCount === mesh.indices.length &&
    section.indexCount % 3 === 0
  )
    return mesh.indices;
  const triangles = new Uint32Array(workspaceMeshTriangles(mesh) * 3);
  let offset = 0;
  workspaceMeshTriangles(mesh, (a, b, c) => {
    triangles[offset++] = a;
    triangles[offset++] = b;
    triangles[offset++] = c;
  });
  return triangles;
}

function wireframe(mesh: MeshAsset): MeshAsset {
  const triangles = wireframeIndices(mesh);
  return createWireframeGeometry({
    ...mesh,
    indices: triangles,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: triangles.length,
        vertexCount: meshVertexCount(mesh),
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
  }).unwrap();
}

function boundsMesh(aabb: readonly number[]): MeshAsset {
  const positions = new Float32Array(24);
  for (let i = 0; i < 8; i++)
    for (let axis = 0; axis < 3; axis++)
      positions[i * 3 + axis] = Number(aabb[axis + ((i >> axis) & 1) * 3]);
  const edges: number[] = [];
  for (let i = 0; i < 8; i++)
    for (let axis = 0; axis < 3; axis++) if (!(i & (1 << axis))) edges.push(i, i | (1 << axis));
  // Match Geometry's wireframe carrier layout for the shared unlit preview material.
  const attributes = {
    position: positions,
    normal: new Float32Array(24),
    uv: new Float32Array(16),
    tangent: new Float32Array(32),
  };
  const packed = packInterleavedVertexAttributes(attributes, 8).unwrap();
  return {
    kind: 'mesh',
    vertices: packed.vertices,
    attributes,
    indices: new Uint32Array(edges),
    aabb: new Float32Array(aabb),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: edges.length,
        vertexCount: 8,
        topology: 'line-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Bounds' }],
  };
}

/** Native child of the exact preview App; all generated geometry stays in this realm. */
export const workspaceMeshDisplayPlugin: Plugin.Object<Options> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.app.workspace.mesh-display',
    displayName: 'Workspace Mesh Display',
    realm: 'host',
    tier: 'domain',
    origin: 'engine',
    summary: 'Host workspace mesh wireframe, bounds, and overlay display plugin.',
  },
  {
    name: 'forgeax:workspace-mesh-display',
    inject: ['world', 'assets'],
    provide: ['engineWorkspacePreviewDisplay'],
    apply(ctx, { mesh, entity, getViewportOutputMode }) {
      const world = ctx.world;
      const assets = ctx.assets;
      if (!assets) throw new TypeError('Preview display requires the runtime asset owner');
      const originalFilter = { ...world.get(entity, MeshFilter).unwrap() };
      let originalRenderer = {
        ...world.get(entity, MeshRenderer).unwrap(),
        materials: Array.from(world.get(entity, MeshRenderer).unwrap().materials),
      };
      const originalMaterialHandles: number[] = [];
      const originallyDisabled = world.hasComponent(entity, Disabled);
      const transform = world.get(entity, Transform).unwrap();
      const overlayTransform = Array.from(
        mat4.compose(
          mat4.create(),
          Array.from(transform.pos),
          Array.from(transform.quat),
          Array.from(transform.scale),
        ),
      );
      const handles: number[] = [];
      const overlays = new Map<string, EditorAssistancePrimitive>();
      const assistanceOwner = {};
      const assistance = editorAssistance(world);
      const carriers = new Map<
        string,
        { mesh: AssetHandle<'mesh'>; material: AssetHandle<'material'> }
      >();
      let currentMesh = mesh;
      let assetBinding = captureEngineWorkspaceAssetBinding(assets, originalFilter.assetHandle);
      let lastAssetRevision = assets.revision?.(originalFilter.assetHandle);
      let uvChannels = computeUvChannels(currentMesh);
      let addedDisabled = false;
      let currentOutputMode = getViewportOutputMode?.() ?? 'lit';
      let lastWireframeColorMode: 'lit' | 'overlay' | undefined;
      let available = true;
      let state: EngineWorkspacePreviewDisplay = {
        mode: 'material',
        collision: false,
        bounds: false,
        overlays: [],
        uv: { channels: uvChannels },
        capabilities: computeDisplayCapabilities(currentMesh),
      };
      let displayService: Display | undefined;
      const assertAvailable = () => {
        requireWorkspaceCapability(available, 'A live preview display plugin');
      };
      const setEntityHidden = (hidden: boolean) => {
        if (originallyDisabled || !world.get(entity, MeshFilter).ok) return;
        if (hidden && !addedDisabled) {
          if (!world.hasComponent(entity, Disabled))
            world.addComponent(entity, { component: Disabled, data: {} }).unwrap();
          addedDisabled = true;
        } else if (!hidden && addedDisabled) {
          if (world.hasComponent(entity, Disabled))
            world.removeComponent(entity, Disabled).unwrap();
          addedDisabled = false;
        }
      };
      const readOutputMode = () => getViewportOutputMode?.() ?? currentOutputMode;
      ctx.effect(() => () => {
        available = false;
        if (displayService !== undefined) displayControllers.delete(displayService);
        setEntityHidden(false);
        if (world.get(entity, MeshFilter).ok) {
          world.set(entity, MeshFilter, originalFilter).unwrap();
          world.set(entity, MeshRenderer, originalRenderer).unwrap();
        }
        assistance.release(assistanceOwner);
        for (const handle of originalMaterialHandles.reverse()) assets.release(handle).unwrap();
        for (const handle of handles.reverse()) assets.release(handle).unwrap();
      });
      assets.retain(originalFilter.assetHandle, 'mesh').unwrap();
      handles.push(originalFilter.assetHandle);
      for (const handle of originalRenderer.materials)
        if (handle) {
          assets.retain(handle, 'material').unwrap();
          originalMaterialHandles.push(handle);
        }
      const carrier = (
        key: string,
        build: () => MeshAsset,
        color: [number, number, number, number],
      ) => {
        const existing = carriers.get(key);
        if (existing) return existing;
        const geometryRef = assets.create(build()).unwrap();
        handles.push(geometryRef);
        const material = assets.create(Materials.unlit(color)).unwrap();
        handles.push(material);
        const value = { mesh: geometryRef, material };
        carriers.set(key, value);
        return value;
      };
      const releaseCarrier = (key: string) => {
        const existing = carriers.get(key);
        if (!existing) return;
        carriers.delete(key);
        for (const handle of [existing.mesh, existing.material]) {
          const index = handles.lastIndexOf(handle);
          if (index >= 0) handles.splice(index, 1);
          assets.release(handle).unwrap();
        }
      };
      const overlay = (
        key: string,
        show: boolean,
        value?: ReturnType<typeof carrier>,
        color: readonly [number, number, number, number] = [1, 1, 1, 1],
      ) => {
        if (!show) overlays.delete(key);
        else if (value)
          overlays.set(key, {
            kind: 'mesh',
            mesh: value.mesh,
            transform: overlayTransform,
            color,
            depth: 'always',
          });
      };
      const commitOverlays = () => {
        if (overlays.size > 0) {
          assistance.configure({ enabled: true }).unwrap();
          assistance.contribute(assistanceOwner, [...overlays.values()]).unwrap();
        } else assistance.release(assistanceOwner);
      };
      const wireframeCarrier = (useHardwareWireframe: boolean, useOverlayWireframe: boolean) => {
        if (!useHardwareWireframe && !useOverlayWireframe) return undefined;
        const wireColorMode = useHardwareWireframe ? 'lit' : 'overlay';
        const wireColor: [number, number, number, number] = useHardwareWireframe
          ? [0.08, 0.1, 0.14, 1]
          : [0.85, 0.9, 1, 1];
        const lines = carrier('wireframe', () => wireframe(currentMesh), wireColor);
        if (lastWireframeColorMode !== wireColorMode) {
          assets.replace(lines.material, Materials.unlit(wireColor)).unwrap();
          lastWireframeColorMode = wireColorMode;
        }
        return lines;
      };
      const applyPresentation = (
        next: Pick<EngineWorkspacePreviewDisplay, 'mode' | 'collision' | 'bounds'>,
        shownOverlays: readonly string[],
        outputMode: string,
      ) => {
        const overview = isOverviewOutputMode(outputMode);
        const useHardwareWireframe = next.mode === 'wireframe' && outputMode === 'lit';
        const useOverlayWireframe = next.mode === 'wireframe' && outputMode !== 'lit' && !overview;
        const lines = wireframeCarrier(useHardwareWireframe, useOverlayWireframe);
        const collision =
          next.collision && !overview
            ? carrier('collision', () => buildCollisionWireframe(currentMesh), [0.1, 1, 0.35, 1])
            : undefined;
        const bounds =
          next.bounds && !overview
            ? carrier('bounds', () => {
                requireWorkspaceCapability(currentMesh.aabb, 'An existing mesh AABB');
                return boundsMesh(Array.from(currentMesh.aabb));
              }, [1, 0.65, 0.05, 1])
            : undefined;
        world
          .set(
            entity,
            MeshFilter,
            useHardwareWireframe && lines ? { assetHandle: lines.mesh } : originalFilter,
          )
          .unwrap();
        world
          .set(
            entity,
            MeshRenderer,
            useHardwareWireframe && lines
              ? { ...originalRenderer, materials: [lines.material] }
              : originalRenderer,
          )
          .unwrap();
        setEntityHidden(useOverlayWireframe);
        overlay('wireframe', useOverlayWireframe, lines, [0.85, 0.9, 1, 1]);
        overlay('collision', next.collision && !overview, collision, [0.1, 1, 0.35, 1]);
        overlay('bounds', next.bounds && !overview, bounds, [1, 0.65, 0.05, 1]);
        for (const key of shownOverlays)
          overlay(`user:${key}`, !overview, carriers.get(`user:${key}`), [1, 1, 1, 1]);
        commitOverlays();
      };
      const rebuildFromAsset = ():
        | ReturnType<typeof captureEngineWorkspaceAssetBinding>
        | undefined => {
        if (!available) return undefined;
        const nextMesh = assets.read(originalFilter.assetHandle);
        if (!nextMesh.ok || nextMesh.value.kind !== 'mesh') return undefined;
        lastAssetRevision = assets.revision?.(originalFilter.assetHandle);
        currentMesh = nextMesh.value;
        assetBinding = captureEngineWorkspaceAssetBinding(assets, originalFilter.assetHandle);
        uvChannels = computeUvChannels(currentMesh);
        const capabilities = computeDisplayCapabilities(currentMesh);
        releaseCarrier('wireframe');
        lastWireframeColorMode = undefined;
        releaseCarrier('collision');
        releaseCarrier('bounds');
        state = {
          mode: state.mode === 'wireframe' && !capabilities.wireframe ? 'material' : state.mode,
          collision: state.collision && capabilities.collision,
          bounds: state.bounds && capabilities.bounds,
          overlays: state.overlays,
          capabilities,
          uv: { channels: uvChannels },
        };
        currentOutputMode = readOutputMode();
        applyPresentation(state, state.overlays, currentOutputMode);
        return assetBinding;
      };
      const refreshIfStale = () => {
        const rev = assets.revision?.(originalFilter.assetHandle);
        if (rev?.ok && lastAssetRevision?.ok && rev.value === lastAssetRevision.value) return;
        rebuildFromAsset();
      };
      const service: Display = {
        get(options) {
          options?.signal?.throwIfAborted();
          assertAvailable();
          refreshIfStale();
          const channel = options?.uvChannel;
          if (channel === undefined) return structuredClone(state);
          const layout = readUvLayout(
            currentMesh,
            uvChannels,
            channel,
            assetBinding,
            options?.signal,
          );
          const result: EngineWorkspacePreviewDisplay = {
            ...state,
            uv: { channels: uvChannels, layout },
          };
          if (new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_UV_RESPONSE_BYTES)
            throw new EngineWorkspaceError(
              'engine-workspace-capability-unavailable',
              'A UV response within the 8 MiB JSON limit',
            );
          return structuredClone(result);
        },
        set(input, options) {
          options?.signal?.throwIfAborted();
          assertAvailable();
          const next = {
            mode: input.mode === undefined ? state.mode : input.mode,
            collision: input.collision === undefined ? state.collision : input.collision,
            bounds: input.bounds === undefined ? state.bounds : input.bounds,
          };
          if (next.mode !== 'material' && next.mode !== 'wireframe')
            throw new TypeError('Display mode must be material or wireframe');
          if (typeof next.collision !== 'boolean' || typeof next.bounds !== 'boolean')
            throw new TypeError('Display overlays require booleans');
          const { prepared, shown } = prepareUserOverlays(state.overlays, input.overlays);
          for (const key of ['wireframe', 'collision', 'bounds'] as const)
            if (
              (key === 'wireframe' ? next.mode === 'wireframe' : next[key]) &&
              !state.capabilities[key]
            )
              throw new EngineWorkspaceError(
                'engine-workspace-capability-unavailable',
                `Preview ${key} data`,
              );
          for (const [key, geometry] of prepared) {
            overlay(`user:${key}`, false);
            releaseCarrier(`user:${key}`);
            if (geometry !== null) carrier(`user:${key}`, () => geometry, [1, 1, 1, 1]);
          }
          const shownOverlays = [...shown].sort();
          currentOutputMode = readOutputMode();
          applyPresentation(next, shownOverlays, currentOutputMode);
          state = {
            ...next,
            overlays: shownOverlays,
            capabilities: state.capabilities,
            uv: { channels: uvChannels },
          };
          return structuredClone(state);
        },
      };
      displayService = service;
      displayControllers.set(service, {
        syncOutputMode(mode) {
          if (!available) return;
          currentOutputMode = mode;
          applyPresentation(state, state.overlays, mode);
        },
        refresh() {
          return rebuildFromAsset();
        },
        syncBaseMaterials() {
          if (!available || !world.get(entity, MeshRenderer).ok) return;
          const live = world.get(entity, MeshRenderer).unwrap();
          const nextMaterials = Array.from(live.materials);
          const nextRetained: number[] = [];
          for (const handle of nextMaterials)
            if (handle) {
              assets.retain(handle, 'material').unwrap();
              nextRetained.push(handle);
            }
          for (const handle of originalMaterialHandles.reverse()) assets.release(handle).unwrap();
          originalMaterialHandles.length = 0;
          originalMaterialHandles.push(...nextRetained);
          originalRenderer = { ...live, materials: nextMaterials };
        },
      });
      ctx.provide('engineWorkspacePreviewDisplay', service);
    },
  },
);

export async function createWorkspaceMeshDisplay(app: App, mesh: MeshAsset, entity: EntityHandle) {
  const scope = app.pluginContext.isolate('engineWorkspacePreviewDisplay');
  const fiber = scope.plugin(workspaceMeshDisplayPlugin, {
    mesh,
    entity,
    getViewportOutputMode: () => app.renderer?.getViewportOutput?.()?.effectiveMode ?? 'lit',
  });
  await fiber.await();
  const display = fiber.ctx.get('engineWorkspacePreviewDisplay');
  requireWorkspaceCapability(display, 'The preview display service');
  return {
    display,
    async close() {
      const result = await disposePluginFiber(fiber);
      if (result.cleanup !== 'completed')
        throw new EngineWorkspaceError(
          'engine-workspace-plugin-cleanup-failed',
          'Preview display cleanup to finish',
        );
    },
  };
}
