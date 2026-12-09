import { deriveVertexCount, deriveVertexLayoutProjection } from '@forgeax/engine-geometry';
import { textureViewSource } from '@forgeax/engine-preview';
import {
  type Asset,
  isMaterialTextureParameterType,
  type MaterialDomain,
  type MeshAsset,
} from '@forgeax/engine-types';

const MATERIAL_DOMAINS: ReadonlySet<MaterialDomain> = new Set([
  'surface',
  'decal',
  'light-function',
  'volume',
  'post-process',
]);

function isMaterialDomainValue(value: unknown): value is MaterialDomain {
  return typeof value === 'string' && MATERIAL_DOMAINS.has(value as MaterialDomain);
}

/** Resolve the effective MaterialDomain from a material payload (walking parent chain when readable). */
export function resolveMaterialDomainFromPayload(
  payload: unknown,
  readParent?: (parent: string | number) => unknown,
): MaterialDomain {
  let current = payload;
  for (let depth = 0; depth < 16 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    if (isMaterialDomainValue(record.domain)) return record.domain;
    if (record.lightFunction !== undefined) return 'light-function';
    const cooked = record.cooked as { resolved?: { domain?: unknown } } | undefined;
    if (isMaterialDomainValue(cooked?.resolved?.domain)) return cooked.resolved.domain;
    if (record.parent === undefined) return 'surface';
    if (
      readParent === undefined ||
      (typeof record.parent !== 'number' && typeof record.parent !== 'string')
    )
      return 'surface';
    current = readParent(record.parent);
  }
  return 'surface';
}

export interface WorkspaceMeshFacts extends Readonly<Record<string, unknown>> {
  readonly kind: 'mesh';
  readonly vertexCount: number | null;
  readonly indexCount: number;
  readonly triangleCount: number;
  readonly uvChannelCount: number;
  readonly submeshes: MeshAsset['submeshes'];
  readonly materialSlots: MeshAsset['materialSlots'];
  readonly aabb?: readonly number[];
  readonly indexFormat: 'uint16' | 'uint32' | 'none';
  readonly attributes: readonly string[];
  readonly geometryBytes: number;
  readonly lodCount: number;
  readonly skinned: boolean;
  readonly morphTargetCount: number;
  readonly collision: {
    readonly present: boolean;
    readonly vertexCount: number;
    readonly triangleCount: number;
  };
}

export interface WorkspaceTextureFacts extends Readonly<Record<string, unknown>> {
  readonly kind: 'texture' | 'gpu-texture' | 'equirect';
  readonly shape: Extract<Asset, { kind: 'texture' }>['shape'];
  readonly format: string;
  readonly colorSpace: string;
  readonly mips: Extract<Asset, { kind: 'texture' | 'gpu-texture' }>['mips'];
  readonly dataBytes: number;
  readonly source?: Extract<Asset, { kind: 'gpu-texture' }>['source'];
}

export interface WorkspaceMaterialFacts extends Readonly<Record<string, unknown>> {
  readonly kind: 'material';
  readonly materialDomain: MaterialDomain;
  readonly passCount: number | null;
  readonly parameterCount: number | null;
  readonly textureParameterCount: number | null;
  readonly passes: readonly {
    readonly name: string;
    readonly program: string;
    readonly renderState: Readonly<Record<string, unknown>> | null;
  }[];
}

export type EngineWorkspaceAssetFacts =
  | (Readonly<Record<string, unknown>> & {
      readonly kind: 'texture-generator';
      readonly outputs: Extract<Asset, { kind: 'texture-generator' }>['outputs'];
      readonly values: Extract<Asset, { kind: 'texture-generator' }>['values'];
      readonly passCount: number;
      readonly dataBytes: 0;
    })
  | WorkspaceMeshFacts
  | WorkspaceTextureFacts
  | WorkspaceMaterialFacts;

export function workspaceAssetKind(kind: string): string {
  return kind === 'particle-effect' ? 'vfx' : kind;
}

type TriangleVisitor = (a: number, b: number, c: number) => void;

function workspaceStripTriangles(
  indices: MeshAsset['indices'],
  start: number,
  count: number,
  visit: TriangleVisitor | undefined,
): number {
  if (!indices && !visit) return Math.max(0, count - 2);
  let triangles = 0;
  const restart = indices instanceof Uint16Array ? 0xffff : 0xffffffff;
  let length = 0;
  let a = 0;
  let b = 0;
  for (let i = start; i < start + count; i++) {
    const c = indices?.[i] ?? i;
    if (indices && c === restart) {
      length = 0;
      continue;
    }
    if (length >= 2 && a !== b && b !== c && a !== c) {
      triangles++;
      visit?.(length % 2 ? b : a, length % 2 ? a : b, c);
    }
    a = b;
    b = c;
    length++;
  }
  return triangles;
}

/** Count drawable triangles and optionally visit their indices, preserving strip winding and restart. */
export function workspaceMeshTriangles(mesh: MeshAsset, visit?: TriangleVisitor): number {
  let vertexOffset = 0;
  let triangles = 0;
  const indices = mesh.indices;
  for (const section of mesh.submeshes) {
    const start = indices ? section.indexOffset : vertexOffset;
    const count = indices ? section.indexCount : section.vertexCount;
    vertexOffset += section.vertexCount;
    if (section.topology === 'triangle-list') {
      triangles += Math.max(0, Math.floor(count / 3));
      if (visit)
        for (let i = start; i + 2 < start + count; i += 3)
          visit(indices?.[i] ?? i, indices?.[i + 1] ?? i + 1, indices?.[i + 2] ?? i + 2);
    } else if (section.topology === 'triangle-strip')
      triangles += workspaceStripTriangles(indices, start, count, visit);
  }
  return triangles;
}

/** Detached, bounded facts from the payload retained by the preview owner. */
export function workspaceAssetFacts(
  payload: Asset,
  options?: { readonly materialDomain?: MaterialDomain },
): EngineWorkspaceAssetFacts | undefined {
  if (payload.kind === 'mesh') return workspaceMeshFacts(payload);
  if (payload.kind === 'texture-generator')
    return {
      kind: payload.kind,
      outputs: structuredClone(payload.outputs),
      values: structuredClone(payload.values),
      passCount: payload.passes.length,
      dataBytes: 0,
    };
  if (payload.kind === 'texture' || payload.kind === 'gpu-texture' || payload.kind === 'equirect') {
    const source = textureViewSource(payload);
    return {
      kind: payload.kind,
      shape: structuredClone(source.shape),
      format: source.format,
      colorSpace: source.colorSpace,
      mips: structuredClone(source.mips),
      dataBytes: source.kind === 'texture' ? source.data.byteLength : 0,
      ...(source.kind === 'texture' ? {} : { source: structuredClone(source.source) }),
    };
  }
  if (payload.kind === 'material')
    return {
      kind: 'material',
      materialDomain: options?.materialDomain ?? resolveMaterialDomainFromPayload(payload),
      passCount: payload.passes?.length ?? null,
      parameterCount: payload.parameters?.length ?? null,
      textureParameterCount:
        payload.parameters?.filter((parameter) => isMaterialTextureParameterType(parameter.type))
          .length ?? null,
      passes: (payload.passes ?? []).map((pass) => ({
        name: pass.name,
        program: pass.program.module,
        renderState: pass.renderState ? structuredClone(pass.renderState) : null,
      })),
    };
  return undefined;
}

function workspaceMeshFacts(payload: MeshAsset): WorkspaceMeshFacts {
  const attributes = Object.keys(payload.attributes);
  return {
    kind: 'mesh',
    vertexCount:
      deriveVertexCount(payload.vertices, deriveVertexLayoutProjection(payload.attributes)) ?? null,
    indexCount: payload.indices?.length ?? 0,
    triangleCount: workspaceMeshTriangles(payload),
    uvChannelCount: attributes.filter((key) => /^uv[1-7]?$/.test(key)).length,
    submeshes: structuredClone(payload.submeshes),
    materialSlots: structuredClone(payload.materialSlots),
    ...(payload.aabb ? { aabb: Array.from(payload.aabb) } : {}),
    indexFormat:
      payload.indices === undefined
        ? 'none'
        : payload.indices instanceof Uint16Array
          ? 'uint16'
          : 'uint32',
    attributes,
    geometryBytes: payload.vertices.byteLength + (payload.indices?.byteLength ?? 0),
    lodCount: 1 + (payload.lods?.length ?? 0),
    skinned:
      payload.attributes.skinIndex !== undefined || payload.attributes.skinWeight !== undefined,
    morphTargetCount: payload.morphTargets?.length ?? 0,
    collision: {
      present: payload.collision !== undefined,
      vertexCount: (payload.collision?.positions.length ?? 0) / 3,
      triangleCount: (payload.collision?.indices.length ?? 0) / 3,
    },
  };
}
