import {
  EDITOR_ASSISTANCE_COPY_WGSL,
  EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL,
  EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL,
  EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL,
} from '@forgeax/engine-shader';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import type { MeshAsset } from '@forgeax/engine-types';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../handles.js';
import type {
  CapturedEditorAssistancePrimitive,
  EditorAssistanceAction,
  EditorAssistanceColor,
  EditorAssistanceDepth,
  EditorAssistanceHit,
  EditorAssistanceMeshVersion,
  EditorAssistanceVector,
} from './contracts/editor-assistance-state.js';
import type { KernelMeshAttributeWindowLike } from './vertex-streams.js';

const EA_VERTEX_FLOATS = 8;
const EA_VERTEX_STRIDE = EA_VERTEX_FLOATS * 4;
const GPU_BUF_USAGE_VERTEX_COPY_DST = 0x20 | 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export interface EditorAssistanceOverlayFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly maxVertices?: number | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface EditorAssistanceOverlayFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setGeometry(occluded: Float32Array, always: Float32Array): void;
  clear(): void;
  dispose(): void;
}

const ALPHA_BLEND_STATE = {
  color: {
    srcFactor: 'src-alpha' as const,
    dstFactor: 'one-minus-src-alpha' as const,
    operation: 'add' as const,
  },
  alpha: {
    srcFactor: 'one' as const,
    dstFactor: 'one-minus-src-alpha' as const,
    operation: 'add' as const,
  },
};

const EA_VERTEX_LAYOUT = [
  {
    arrayStride: EA_VERTEX_STRIDE,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' as const },
      { shaderLocation: 1, offset: 16, format: 'float32x4' as const },
    ],
  },
];

export function createEditorAssistanceOverlayFeature(
  assets: KernelAssetApi & KernelOwnedAssetApi,
  options: EditorAssistanceOverlayFeatureOptions = {},
): Result<EditorAssistanceOverlayFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const featureName = options.name ?? 'kernel.editor-assistance';
  const maxVertices = Math.max(256, options.maxVertices ?? 65536);
  const allowMsaaDepth = options.supportsMsaaDepth !== false;

  const copyRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_COPY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.copy`,
  });
  if (!copyRes.ok) return copyRes;

  const occRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: EA_VERTEX_LAYOUT,
    colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.occluded`,
  });
  if (!occRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    return occRes;
  }

  let occMsaaShader: ShaderProgramId | undefined;
  let occMsaaAttempted = false;
  const resolveOccMsaaShader = (frame: KernelStandardPipelineFrame): ShaderProgramId => {
    if (!allowMsaaDepth || !frame.supportsScene4Bgl) return occShader;
    if (!occMsaaAttempted) {
      occMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: EA_VERTEX_LAYOUT,
        colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
        cullMode: 'none',
        primitiveTopology: 'triangle-list',
        label: `${featureName}.occluded.msaa`,
      });
      if (res.ok) occMsaaShader = res.value;
    }
    return occMsaaShader ?? occShader;
  };

  const alwaysRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: EA_VERTEX_LAYOUT,
    colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.always`,
  });
  if (!alwaysRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    assets.destroyShaderProgram(occRes.value);
    return alwaysRes;
  }

  const vbRes = assets.createBuffer({
    size: maxVertices * EA_VERTEX_STRIDE,
    usage: GPU_BUF_USAGE_VERTEX_COPY_DST,
    label: `${featureName}.vb`,
  });
  if (!vbRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    assets.destroyShaderProgram(occRes.value);
    assets.destroyShaderProgram(alwaysRes.value);
    return vbRes;
  }

  const copyShader: ShaderProgramId = copyRes.value;
  const occShader: ShaderProgramId = occRes.value;
  const alwaysShader: ShaderProgramId = alwaysRes.value;
  const vbId: BufferId = vbRes.value;

  let occludedVertexCount = 0;
  let alwaysVertexCount = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-tonemap',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = resolved1x ?? targets.sceneDepth;
      const depthView =
        sourceDepth !== undefined ? builder.view(sourceDepth, { aspect: 'depth-only' }) : undefined;
      const outRes = builder.createTexture(`${featureName}.output`, { format: outputFormat });
      if (!outRes.ok) return outRes;

      let copyBg = 0;
      let depthBg = 0;
      const passRes = builder.addRasterPass(featureName, {
        reads: depthView !== undefined ? [srcColor, depthView] : [srcColor],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const cb = res.beginBindingSet();
          res.bindTexture(cb, 0, srcColor);
          copyBg = cb.finish();
          if (depthView !== undefined) {
            const db = res.beginBindingSet();
            res.bindTexture(db, 0, depthView);
            depthBg = db.finish();
          } else {
            depthBg = 0;
          }
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(copyShader, copyBg as BindingSetId);
          if (occludedVertexCount > 0 && depthBg !== 0) {
            pass.setShaderPipeline(
              resolved1x === undefined && frame.sampleCount === 4
                ? resolveOccMsaaShader(frame)
                : occShader,
            );
            pass.setBindGroup(0, depthBg as BindingSetId);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
            pass.draw(occludedVertexCount, 1, 0, 0);
          }
          if (alwaysVertexCount > 0) {
            pass.setShaderPipeline(alwaysShader);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
            pass.draw(alwaysVertexCount, 1, occludedVertexCount, 0);
          }
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setGeometry(occluded, always) {
      const occCount = Math.min(Math.floor(occluded.length / EA_VERTEX_FLOATS), maxVertices);
      const rem = Math.max(0, maxVertices - occCount);
      const alwCount = Math.min(Math.floor(always.length / EA_VERTEX_FLOATS), rem);
      occludedVertexCount = occCount;
      alwaysVertexCount = alwCount;
      const totalFloats = (occCount + alwCount) * EA_VERTEX_FLOATS;
      if (totalFloats <= 0) return;
      const packed = new Float32Array(totalFloats);
      if (occCount > 0) packed.set(occluded.subarray(0, occCount * EA_VERTEX_FLOATS), 0);
      if (alwCount > 0) {
        packed.set(always.subarray(0, alwCount * EA_VERTEX_FLOATS), occCount * EA_VERTEX_FLOATS);
      }
      assets.writeBuffer(
        vbId,
        0,
        new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength),
      );
    },
    clear() {
      occludedVertexCount = 0;
      alwaysVertexCount = 0;
    },
    dispose() {
      assets.destroyBuffer(vbId);
      assets.destroyShaderProgram(copyShader);
      assets.destroyShaderProgram(occShader);
      if (occMsaaShader !== undefined) assets.destroyShaderProgram(occMsaaShader);
      assets.destroyShaderProgram(alwaysShader);
    },
  });
}

export const HELPER_BOX_EDGES = Object.freeze([
  [0, 1],
  [1, 3],
  [3, 2],
  [2, 0],
  [4, 5],
  [5, 7],
  [7, 6],
  [6, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
] as const);

export function transformHelperPoint(
  matrix: ArrayLike<number>,
  point: EditorAssistanceVector,
): EditorAssistanceVector {
  const [x, y, z] = point;
  return [
    (matrix[0] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[8] ?? 0) * z + (matrix[12] ?? 0),
    (matrix[1] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[9] ?? 0) * z + (matrix[13] ?? 0),
    (matrix[2] ?? 0) * x + (matrix[6] ?? 0) * y + (matrix[10] ?? 0) * z + (matrix[14] ?? 0),
  ];
}

export function helperBoxCorners(
  bounds: ArrayLike<number>,
  transform?: ArrayLike<number>,
): readonly EditorAssistanceVector[] {
  return Array.from({ length: 8 }, (_, index): EditorAssistanceVector => {
    const point: EditorAssistanceVector = [
      bounds[index & 1 ? 3 : 0] ?? 0,
      bounds[index & 2 ? 4 : 1] ?? 0,
      bounds[index & 4 ? 5 : 2] ?? 0,
    ];
    return transform === undefined ? point : transformHelperPoint(transform, point);
  });
}

export function helperBoxLines<TEntity = number>(
  corners: readonly EditorAssistanceVector[],
  color: EditorAssistanceColor,
  depth: EditorAssistanceDepth,
): CapturedEditorAssistancePrimitive<TEntity>[] {
  return HELPER_BOX_EDGES.map(([a, b]) => ({
    kind: 'line',
    start: corners[a] as EditorAssistanceVector,
    end: corners[b] as EditorAssistanceVector,
    color,
    depth,
  }));
}

export function helperSphereLines<TEntity = number>(
  center: EditorAssistanceVector,
  radius: number,
  color: EditorAssistanceColor,
  depth: EditorAssistanceDepth,
  segments = 24,
): CapturedEditorAssistancePrimitive<TEntity>[] {
  if (!Number.isFinite(radius) || radius <= 0) return [];
  const rows: CapturedEditorAssistancePrimitive<TEntity>[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const point = (angle: number): EditorAssistanceVector => {
      const p = [...center];
      p[(axis + 1) % 3] = (p[(axis + 1) % 3] ?? 0) + Math.cos(angle) * radius;
      p[(axis + 2) % 3] = (p[(axis + 2) % 3] ?? 0) + Math.sin(angle) * radius;
      return p as unknown as EditorAssistanceVector;
    };
    for (let segment = 0; segment < segments; segment++) {
      rows.push({
        kind: 'line',
        start: point((segment * 2 * Math.PI) / segments),
        end: point(((segment + 1) * 2 * Math.PI) / segments),
        color,
        depth,
      });
    }
  }
  return rows;
}

export function helperDirectionLines<TEntity = number>(
  origin: EditorAssistanceVector,
  direction: ArrayLike<number>,
  length: number,
  angle: number | undefined,
  color: EditorAssistanceColor,
  depth: EditorAssistanceDepth,
): CapturedEditorAssistancePrimitive<TEntity>[] {
  const magnitude = Math.hypot(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
  if (!(magnitude > 0) || !Number.isFinite(magnitude) || !Number.isFinite(length) || length <= 0)
    return [];
  const n = [0, 1, 2].map((i) => (direction[i] ?? 0) / magnitude);
  const seed = Math.abs(n[1] ?? 0) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const cross = (a: readonly number[], b: readonly number[]) => [
    (a[1] ?? 0) * (b[2] ?? 0) - (a[2] ?? 0) * (b[1] ?? 0),
    (a[2] ?? 0) * (b[0] ?? 0) - (a[0] ?? 0) * (b[2] ?? 0),
    (a[0] ?? 0) * (b[1] ?? 0) - (a[1] ?? 0) * (b[0] ?? 0),
  ];
  const u = cross(n, seed);
  const norm = Math.hypot(...u);
  for (let i = 0; i < 3; i++) u[i] = (u[i] ?? 0) / norm;
  const v = cross(n, u);
  const at = (distance: number, radius: number, theta: number) =>
    [0, 1, 2].map(
      (i) =>
        (origin[i] ?? 0) +
        (n[i] ?? 0) * distance +
        radius * ((u[i] ?? 0) * Math.cos(theta) + (v[i] ?? 0) * Math.sin(theta)),
    ) as unknown as EditorAssistanceVector;
  const rows: CapturedEditorAssistancePrimitive<TEntity>[] = [];
  const line = (start: EditorAssistanceVector, end: EditorAssistanceVector) =>
    rows.push({ kind: 'line', start, end, color, depth });
  const tip = at(length, 0, 0);
  line(origin, tip);
  if (angle === undefined) {
    for (let i = 0; i < 4; i++) line(tip, at(length * 0.75, length * 0.12, (i * Math.PI) / 2));
  } else if (Number.isFinite(angle) && angle > 0 && angle < Math.PI / 2) {
    const radius = Math.tan(angle) * length;
    for (let i = 0; i < 24; i++)
      line(at(length, radius, (i * Math.PI) / 12), at(length, radius, ((i + 1) * Math.PI) / 12));
    for (let i = 0; i < 4; i++) line(origin, at(length, radius, (i * Math.PI) / 2));
  }
  return rows;
}

export interface EditorAssistanceSourceFrame<TEntity = number> {
  readonly sourceIdentity: string;
  readonly sourceMutationEpoch: number;
  readonly revision: number;
  readonly camera: TEntity | undefined;
  readonly selected: readonly TEntity[];
  readonly primitives: readonly CapturedEditorAssistancePrimitive<TEntity>[];
  readonly meshes: readonly EditorAssistanceMeshVersion[];
  readonly truncated: boolean;
}

export interface EditorAssistanceViewGeometry<TEntity = number> {
  readonly identity: string;
  readonly width: number;
  readonly height: number;
  readonly always: Float32Array;
  readonly occluded: Float32Array;
  readonly hits: readonly EditorAssistanceHit<TEntity>[];
  readonly truncated: boolean;
}

type Clip = readonly [number, number, number, number, ...number[]];
const MAX_EA_VERTICES = 196608;
const CLIP_PLANES = [
  (p: Clip) => p[3] + p[0],
  (p: Clip) => p[3] - p[0],
  (p: Clip) => p[3] + p[1],
  (p: Clip) => p[3] - p[1],
  (p: Clip) => p[2],
  (p: Clip) => p[3] - p[2],
] as const;

function clipPoint(matrix: ArrayLike<number>, p: EditorAssistanceVector): Clip {
  return [0, 1, 2, 3].map(
    (row) =>
      (matrix[row] ?? 0) * p[0] +
      (matrix[4 + row] ?? 0) * p[1] +
      (matrix[8 + row] ?? 0) * p[2] +
      (matrix[12 + row] ?? 0),
  ) as unknown as Clip;
}
function interpolateClip(a: Clip, b: Clip, t: number): Clip {
  return a.map((value, i) => value + ((b[i] ?? 0) - value) * t) as unknown as Clip;
}
function clipPolygon(input: readonly Clip[]): readonly Clip[] {
  let polygon = input;
  for (const plane of CLIP_PLANES) {
    if (polygon.length === 0) return polygon;
    const next: Clip[] = [];
    let a = polygon[polygon.length - 1] as Clip;
    let da = plane(a);
    for (const b of polygon) {
      const db = plane(b);
      if (da < 0 !== db < 0) next.push(interpolateClip(a, b, da / (da - db)));
      if (db >= 0) next.push(b);
      a = b;
      da = db;
    }
    polygon = next;
  }
  return polygon;
}
function clipLine(a: Clip, b: Clip): readonly [Clip, Clip] | undefined {
  for (const plane of CLIP_PLANES) {
    const da = plane(a);
    const db = plane(b);
    if (da < 0 && db < 0) return undefined;
    if (da < 0) a = interpolateClip(a, b, da / (da - db));
    else if (db < 0) b = interpolateClip(a, b, da / (da - db));
  }
  return a[3] > 0 && b[3] > 0 ? [a, b] : undefined;
}

export function projectKernelEditorAssistance<TEntity = number>(
  frame: EditorAssistanceSourceFrame<TEntity>,
  view: {
    readonly identity: string;
    readonly render: boolean;
    readonly width: number;
    readonly height: number;
    readonly viewProjection: ArrayLike<number> | undefined;
  },
  resolveMesh: (handle: number, revision?: number, inline?: MeshAsset) => MeshAsset | undefined,
  getAttrWin: (
    mesh: MeshAsset,
    key: 'position' | 'color',
  ) => KernelMeshAttributeWindowLike | undefined,
): EditorAssistanceViewGeometry<TEntity> | undefined {
  const { width, height, viewProjection: matrix } = view;
  if (!view.render || !matrix || width <= 0 || height <= 0) return undefined;
  const always: number[] = [];
  const occluded: number[] = [];
  const gizmoAlways: number[] = [];
  const gizmoOccluded: number[] = [];
  const hits: EditorAssistanceHit<TEntity>[] = [];
  let vertices = 0;
  let truncated = false;
  const screen = (p: Clip) =>
    [((p[0] / p[3] + 1) * width) / 2, ((1 - p[1] / p[3]) * height) / 2] as const;
  const triangle = (
    a: Clip,
    b: Clip,
    c: Clip,
    color: EditorAssistanceColor,
    depth: EditorAssistanceDepth,
    action?: EditorAssistanceAction<TEntity>,
    colors?: readonly EditorAssistanceColor[],
  ) => {
    if (vertices + 3 > MAX_EA_VERTICES) {
      truncated = true;
      return;
    }
    const polygon = clipPolygon(
      [a, b, c].map(
        (point, index) => [...point.slice(0, 4), ...(colors?.[index] ?? color)] as unknown as Clip,
      ),
    );
    for (let i = 1; i + 1 < polygon.length; i++) {
      if (vertices + 3 > MAX_EA_VERTICES) {
        truncated = true;
        break;
      }
      const points = [polygon[0], polygon[i], polygon[i + 1]] as readonly Clip[];
      if (points.some((point) => point[3] <= 0 || !point.every(Number.isFinite))) continue;
      const data =
        action?.kind === 'gizmo'
          ? depth === 'always'
            ? gizmoAlways
            : gizmoOccluded
          : depth === 'always'
            ? always
            : occluded;
      for (const point of points) data.push(...point);
      vertices += 3;
      if (action !== undefined) {
        const [p, q, r] = points.map(screen) as readonly (readonly [number, number])[];
        if (p !== undefined && q !== undefined && r !== undefined) {
          hits.push(
            Object.freeze({
              action,
              depth,
              triangle: Object.freeze([
                ...p,
                ...q,
                ...r,
              ]) as EditorAssistanceHit<TEntity>['triangle'],
            }),
          );
        }
      }
    }
  };
  const line = (
    start: Clip,
    end: Clip,
    color: EditorAssistanceColor,
    depth: EditorAssistanceDepth,
    action?: EditorAssistanceAction<TEntity>,
  ) => {
    const clipped = clipLine(start, end);
    if (clipped === undefined) return;
    const [a, b] = clipped;
    const [ax, ay] = screen(a);
    const [bx, by] = screen(b);
    const length = Math.hypot(bx - ax, by - ay);
    if (length < 1e-5) return;
    const dx = ((-(by - ay) / length) * 1.5) / width;
    const dy = ((-(bx - ax) / length) * 1.5) / height;
    const offset = (p: Clip, sign: number): Clip => [
      p[0] + sign * dx * p[3],
      p[1] + sign * dy * p[3],
      p[2],
      p[3],
    ];
    triangle(offset(a, -1), offset(a, 1), offset(b, 1), color, depth, action);
    triangle(offset(a, -1), offset(b, 1), offset(b, -1), color, depth, action);
  };
  const appendIcon = (
    primitive: Extract<CapturedEditorAssistancePrimitive<TEntity>, { kind: 'icon' }>,
  ) => {
    const center = clipPoint(matrix, primitive.position);
    if (center[3] <= 0 || center[2] < 0 || center[2] > center[3]) return;
    const pixel = (x: number, y: number): Clip => [
      center[0] + ((x * primitive.pixels) / width) * center[3],
      center[1] + ((y * primitive.pixels) / height) * center[3],
      center[2],
      center[3],
    ];
    const points =
      primitive.icon === 'camera'
        ? [
            [-0.65, -0.45],
            [0.2, -0.45],
            [0.2, 0.45],
            [-0.65, 0.45],
            [-0.65, -0.45],
            [0.2, -0.45],
            [0.75, -0.7],
            [0.75, 0.7],
            [0.2, 0.45],
          ]
        : Array.from({ length: 13 }, (_, index) => [
            Math.cos((index * Math.PI) / 6) * 0.55,
            Math.sin((index * Math.PI) / 6) * 0.55,
          ]);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1] as number[];
      const b = points[i] as number[];
      line(
        pixel(a[0] ?? 0, a[1] ?? 0),
        pixel(b[0] ?? 0, b[1] ?? 0),
        primitive.color,
        primitive.depth,
        primitive.action,
      );
    }
  };
  const appendMesh = (
    primitive: Extract<CapturedEditorAssistancePrimitive<TEntity>, { kind: 'mesh' }>,
  ) => {
    const reference = frame.meshes.find(
      (m) =>
        m.handle === Number(primitive.mesh) &&
        (primitive.meshRevision === undefined || m.revision === primitive.meshRevision),
    );
    const mesh =
      reference === undefined
        ? undefined
        : resolveMesh(reference.handle, reference.revision, reference.value);
    if (mesh === undefined) return;
    const positions = getAttrWin(mesh, 'position');
    if (positions === undefined || !(positions.data instanceof Float32Array)) return;
    const colors = getAttrWin(mesh, 'color');
    const colorAt = (index: number): EditorAssistanceColor => {
      if (colors === undefined) return primitive.color;
      const base = colors.offset + index * colors.stride;
      return [0, 1, 2, 3].map(
        (ch) => (colors.data[base + ch] ?? 1) * (primitive.color[ch] ?? 1),
      ) as unknown as EditorAssistanceColor;
    };
    const vertex = (index: number): Clip =>
      clipPoint(
        matrix,
        transformHelperPoint(primitive.transform, [
          positions.data[positions.offset + index * positions.stride] ?? 0,
          positions.data[positions.offset + index * positions.stride + 1] ?? 0,
          positions.data[positions.offset + index * positions.stride + 2] ?? 0,
        ]),
      );
    for (const section of mesh.submeshes) {
      if (section.topology !== 'triangle-list' && section.topology !== 'line-list') continue;
      const count = mesh.indices === undefined ? section.vertexCount : section.indexCount;
      const offset = mesh.indices === undefined ? 0 : section.indexOffset;
      const step = section.topology === 'line-list' ? 2 : 3;
      for (let i = 0; i + step - 1 < count; i += step) {
        const index = (n: number) => mesh.indices?.[offset + i + n] ?? offset + i + n;
        const color = colors === undefined ? primitive.color : colorAt(index(0));
        if (step === 2) {
          line(vertex(index(0)), vertex(index(1)), color, primitive.depth, primitive.action);
        } else {
          triangle(
            vertex(index(0)),
            vertex(index(1)),
            vertex(index(2)),
            color,
            primitive.depth,
            primitive.action,
            colors !== undefined ? [0, 1, 2].map((n) => colorAt(index(n))) : undefined,
          );
        }
        if (vertices >= MAX_EA_VERTICES) {
          truncated = true;
          break;
        }
      }
    }
  };
  for (const primitive of frame.primitives) {
    if (vertices >= MAX_EA_VERTICES) {
      truncated = true;
      break;
    }
    if (primitive.kind === 'line') {
      line(
        clipPoint(matrix, primitive.start),
        clipPoint(matrix, primitive.end),
        primitive.color,
        primitive.depth,
        primitive.action,
      );
    } else if (primitive.kind === 'icon') {
      appendIcon(primitive);
    } else {
      appendMesh(primitive);
    }
  }
  return Object.freeze({
    identity: view.identity,
    width,
    height,
    always: Float32Array.from([...always, ...gizmoAlways]),
    occluded: Float32Array.from([...occluded, ...gizmoOccluded]),
    hits: Object.freeze(hits),
    truncated,
  });
}

export class KernelEditorAssistanceController<TEntity = number> {
  private handle: EditorAssistanceOverlayFeatureHandle | undefined;
  private enabled = false;
  private lastSubmitted:
    | import('./contracts/editor-assistance-state.js').SubmittedEditorAssistanceFrame<TEntity>
    | undefined;
  private pubSource: EditorAssistanceSourceFrame<TEntity> | undefined;
  private pubResolve: ((h: number, rev?: number) => MeshAsset | undefined) | undefined;

  setPublishedSource(src: unknown, res?: (h: number, rev?: number) => MeshAsset | undefined): void {
    this.pubSource = src as EditorAssistanceSourceFrame<TEntity> | undefined;
    this.pubResolve = res;
  }

  getLastSubmitted = () => this.lastSubmitted;

  applyFrame(params: {
    readonly localOn: boolean;
    readonly extractLocal: () => EditorAssistanceSourceFrame<TEntity> | undefined;
    readonly resolveLocalMesh: (h: number, rev?: number) => MeshAsset | undefined;
    readonly getAttrWin: (m: MeshAsset, name: string) => KernelMeshAttributeWindowLike | undefined;
    readonly host: {
      enableEditorAssistance: () => Result<EditorAssistanceOverlayFeatureHandle, KernelError>;
      setFeatureEnabled: (n: string, e: boolean) => boolean;
    };
    readonly width: number;
    readonly height: number;
    readonly viewProjection: ArrayLike<number> | undefined;
    readonly frameId: number;
    readonly deviceGeneration?: number | undefined;
    readonly viewIdentity?: string | undefined;
    readonly freezeSubmitted: (
      raw: import('./contracts/editor-assistance-state.js').SubmittedEditorAssistanceFrame<TEntity>,
    ) => import('./contracts/editor-assistance-state.js').SubmittedEditorAssistanceFrame<TEntity>;
  }): void {
    if (!params.localOn && !this.pubSource) {
      this.disable(params.host);
      this.lastSubmitted = undefined;
      return;
    }
    const src = params.localOn ? params.extractLocal() : this.pubSource;
    if (!src) {
      this.disable(params.host);
      this.lastSubmitted = undefined;
      return;
    }
    const geom = projectKernelEditorAssistance<TEntity>(
      src,
      {
        identity: params.viewIdentity ?? 'main',
        render: true,
        width: params.width,
        height: params.height,
        viewProjection: params.viewProjection,
      },
      (h, rev, inline) => {
        if (inline) return inline;
        if (!params.localOn && this.pubResolve) {
          const pm = this.pubResolve(h, rev);
          if (pm) return pm;
        }
        return params.resolveLocalMesh(h, rev);
      },
      params.getAttrWin,
    );
    if (!geom) {
      this.disable(params.host);
      this.lastSubmitted = undefined;
      return;
    }
    const hasGeom = geom.occluded.length > 0 || geom.always.length > 0;
    if (hasGeom && !this.handle) {
      const cr = params.host.enableEditorAssistance();
      if (cr.ok) [this.handle, this.enabled] = [cr.value, true];
    }
    if (this.handle) {
      if (hasGeom) this.handle.setGeometry(geom.occluded, geom.always);
      else this.handle.clear();
      if (this.enabled !== hasGeom) {
        params.host.setFeatureEnabled(this.handle.featureName, hasGeom);
        this.enabled = hasGeom;
      }
    }
    this.lastSubmitted = params.freezeSubmitted({
      frameId: params.frameId,
      deviceGeneration: params.deviceGeneration ?? 1,
      sourceIdentity: src.sourceIdentity,
      sourceMutationEpoch: src.sourceMutationEpoch,
      revision: src.revision,
      views: [{ identity: geom.identity, width: geom.width, height: geom.height, hits: geom.hits }],
    });
  }

  private disable(host: { setFeatureEnabled: (n: string, e: boolean) => boolean }): void {
    if (!this.handle) return;
    this.handle.clear();
    if (this.enabled) {
      host.setFeatureEnabled(this.handle.featureName, false);
      this.enabled = false;
    }
  }

  dispose(): void {
    this.handle?.dispose();
    this.handle = undefined;
    this.enabled = false;
    this.lastSubmitted = undefined;
    this.pubSource = undefined;
    this.pubResolve = undefined;
  }
}

export function buildEditorAssistanceSourceFrame<TEntity>(params: {
  readonly input:
    | import('./contracts/editor-assistance-state.js').EditorAssistanceInput<TEntity>
    | undefined;
  readonly fallbackCam: TEntity | undefined;
  readonly sourceIdentity: string;
  readonly sourceMutationEpoch: number;
  readonly limits: {
    readonly selection: number;
    readonly primitives: number;
    readonly icons: number;
  };
  readonly isAlive: (e: TEntity) => boolean;
  readonly getChildren: (e: TEntity) => readonly TEntity[];
  readonly getEntityAabbAndWorld: (
    e: TEntity,
  ) => { readonly aabb: ArrayLike<number>; readonly world: ArrayLike<number> } | undefined;
}): EditorAssistanceSourceFrame<TEntity> | undefined {
  const { input } = params;
  if (!input) return undefined;
  const camera = input.options.camera ?? params.fallbackCam;
  const selected = new Set<TEntity>();
  const pending = [...input.selected, ...(input.hovered === undefined ? [] : [input.hovered])];
  let truncated = false;
  while (pending.length > 0) {
    const e = pending.pop() as TEntity;
    if (selected.has(e) || !params.isAlive(e)) continue;
    if (selected.size >= params.limits.selection) {
      truncated = true;
      break;
    }
    selected.add(e);
    for (const c of params.getChildren(e)) pending.push(c);
  }
  const primitives: CapturedEditorAssistancePrimitive<TEntity>[] = [];
  let icons = 0;
  const append = (row: CapturedEditorAssistancePrimitive<TEntity>) => {
    if (
      primitives.length >= params.limits.primitives ||
      (row.kind === 'icon' && icons >= params.limits.icons)
    ) {
      truncated = true;
      return;
    }
    if (row.action !== undefined && !params.isAlive(row.action.entity)) return;
    primitives.push(row);
    if (row.kind === 'icon') icons++;
  };
  for (const r of input.primitives) append(r);
  if (input.options.bounds && selected.size > 0) {
    for (const e of selected) {
      const bw = params.getEntityAabbAndWorld(e);
      if (!bw) continue;
      for (const ln of helperBoxLines<TEntity>(
        helperBoxCorners(bw.aabb, bw.world),
        [0.3, 1, 0.45, 1],
        input.options.depth,
      ))
        append(ln);
    }
  }
  if (selected.size === 0 && primitives.length === 0) return undefined;
  return Object.freeze({
    sourceIdentity: params.sourceIdentity,
    sourceMutationEpoch: params.sourceMutationEpoch,
    revision: input.revision,
    camera,
    selected: Object.freeze([...selected]),
    primitives: Object.freeze(primitives),
    meshes: input.meshes,
    truncated,
  });
}
