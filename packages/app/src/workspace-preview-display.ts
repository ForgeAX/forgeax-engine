import type { EntityHandle } from '@forgeax/engine-ecs';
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
type Options = { readonly mesh: MeshAsset; readonly entity: EntityHandle };
const MAX_UV_RESPONSE_BYTES = 8 * 1024 * 1024;
declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspacePreviewDisplay?: Display;
  }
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
        vertexCount: (mesh.attributes.position?.byteLength ?? 0) / 12,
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
    apply(ctx, { mesh, entity }) {
      const world = ctx.world;
      const assets = ctx.assets;
      if (!assets) throw new TypeError('Preview display requires the runtime asset owner');
      const originalFilter = { ...world.get(entity, MeshFilter).unwrap() };
      const assetBinding = captureEngineWorkspaceAssetBinding(assets, originalFilter.assetHandle);
      const uvChannels = UV_ATTRIBUTE_KEYS.flatMap((key, channel) =>
        mesh.attributes[key] === undefined ? [] : [channel],
      );
      const originalRenderer = {
        ...world.get(entity, MeshRenderer).unwrap(),
        materials: Array.from(world.get(entity, MeshRenderer).unwrap().materials),
      };
      const transform = world.get(entity, Transform).unwrap();
      const placement = {
        pos: Array.from(transform.pos),
        quat: Array.from(transform.quat),
        scale: Array.from(transform.scale),
      };
      const handles: number[] = [];
      const overlays = new Map<string, EditorAssistancePrimitive>();
      const assistanceOwner = {};
      const assistance = editorAssistance(world);
      const overlayTransform = Array.from(
        mat4.compose(mat4.create(), placement.pos, placement.quat, placement.scale),
      );
      const carriers = new Map<
        string,
        { mesh: AssetHandle<'mesh'>; material: AssetHandle<'material'> }
      >();
      let available = true;
      let state: EngineWorkspacePreviewDisplay = {
        mode: 'material',
        collision: false,
        bounds: false,
        overlays: [],
        uv: { channels: uvChannels },
        capabilities: {
          wireframe:
            (mesh.attributes.position instanceof Float32Array ||
              mesh.attributes.position instanceof ArrayBuffer) &&
            mesh.submeshes.every(
              (section) =>
                section.topology === 'triangle-list' || section.topology === 'triangle-strip',
            ),
          collision: mesh.collision !== undefined,
          bounds: mesh.aabb !== undefined && Array.from(mesh.aabb).every(Number.isFinite),
        },
      };
      const assertAvailable = () => {
        requireWorkspaceCapability(available, 'A live preview display plugin');
      };
      ctx.effect(() => () => {
        available = false;
        if (world.get(entity, MeshFilter).ok) {
          world.set(entity, MeshFilter, originalFilter).unwrap();
          world.set(entity, MeshRenderer, originalRenderer).unwrap();
        }
        assistance.release(assistanceOwner);
        for (const handle of handles.reverse()) assets.release(handle).unwrap();
      });
      assets.retain(originalFilter.assetHandle, 'mesh').unwrap();
      handles.push(originalFilter.assetHandle);
      for (const handle of originalRenderer.materials)
        if (handle) {
          assets.retain(handle, 'material').unwrap();
          handles.push(handle);
        }
      const carrier = (
        key: string,
        build: () => MeshAsset,
        color: [number, number, number, number],
      ) => {
        const existing = carriers.get(key);
        if (existing) return existing;
        const geometry = build();
        const geometryRef = assets.create(geometry).unwrap();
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
      ctx.provide('engineWorkspacePreviewDisplay', {
        get(options) {
          options?.signal?.throwIfAborted();
          assertAvailable();
          const channel = options?.uvChannel;
          if (channel === undefined) return structuredClone(state);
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
            options?.signal?.throwIfAborted();
            if (
              ![a, b, c].every(
                (index) => Number.isInteger(index) && index >= 0 && index < vertexCount,
              )
            )
              throw new TypeError('UV inspection requires valid triangle indices');
            if ((coordinates.length + triangleIndices.length + 3) * 2 > MAX_UV_RESPONSE_BYTES)
              overBudget();
            triangleIndices.push(a, b, c);
          });
          const result: EngineWorkspacePreviewDisplay = {
            ...state,
            uv: {
              channels: uvChannels,
              layout: { channel, lod: 0, coordinates, triangleIndices, assetBinding },
            },
          };
          if (new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_UV_RESPONSE_BYTES)
            overBudget();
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
          const prepareUserOverlays = () => {
            const requested = Object.entries(input.overlays ?? {});
            for (const [key] of requested)
              if (!OVERLAY_KEY.test(key))
                throw new TypeError(`Overlay key ${key} must match ${OVERLAY_KEY}`);
            const shown = new Set(state.overlays);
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
          };
          const { prepared, shown } = prepareUserOverlays();
          for (const key of ['wireframe', 'collision', 'bounds'] as const)
            if (
              (key === 'wireframe' ? next.mode === 'wireframe' : next[key]) &&
              !state.capabilities[key]
            )
              throw new EngineWorkspaceError(
                'engine-workspace-capability-unavailable',
                `Preview ${key} data`,
              );
          // Prepare resources before changing the visible subject or overlay state.
          const lines =
            next.mode === 'wireframe'
              ? carrier('wireframe', () => wireframe(mesh), [0.85, 0.9, 1, 1])
              : undefined;
          const collision = next.collision
            ? carrier('collision', () => {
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
              }, [0.1, 1, 0.35, 1])
            : undefined;
          const bounds = next.bounds
            ? carrier('bounds', () => {
                requireWorkspaceCapability(mesh.aabb, 'An existing mesh AABB');
                return boundsMesh(Array.from(mesh.aabb));
              }, [1, 0.65, 0.05, 1])
            : undefined;
          world
            .set(entity, MeshFilter, lines ? { assetHandle: lines.mesh } : originalFilter)
            .unwrap();
          world
            .set(
              entity,
              MeshRenderer,
              lines ? { ...originalRenderer, materials: [lines.material] } : originalRenderer,
            )
            .unwrap();
          overlay('collision', next.collision, collision, [0.1, 1, 0.35, 1]);
          overlay('bounds', next.bounds, bounds, [1, 0.65, 0.05, 1]);
          for (const [key, geometry] of prepared) {
            overlay(`user:${key}`, false);
            releaseCarrier(`user:${key}`);
            if (geometry !== null)
              overlay(
                `user:${key}`,
                true,
                carrier(`user:${key}`, () => geometry, [1, 1, 1, 1]),
              );
          }
          if (overlays.size > 0) {
            assistance.configure({ enabled: true }).unwrap();
            assistance.contribute(assistanceOwner, [...overlays.values()]).unwrap();
          } else assistance.release(assistanceOwner);
          state = {
            ...next,
            overlays: [...shown].sort(),
            capabilities: state.capabilities,
            uv: { channels: uvChannels },
          };
          return structuredClone(state);
        },
      });
    },
  },
);

export async function createWorkspaceMeshDisplay(app: App, mesh: MeshAsset, entity: EntityHandle) {
  const scope = app.pluginContext.isolate('engineWorkspacePreviewDisplay');
  const fiber = scope.plugin(workspaceMeshDisplayPlugin, { mesh, entity });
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
