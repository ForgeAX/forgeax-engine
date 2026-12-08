// Compiles Three.js r187 secondary PassNode scenes (e.g. half-res additive volumetric light cones
// and halos sampling primary scene depth) into single-module @group(0) WGSL draws via Three.js's
// official WGSLNodeBuilder, packing InstancedMesh instanceMatrix and custom InstancedBufferAttributes
// into one read-only storage buffer indexed by @builtin(instance_index).

import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import {
  AdditiveBlending,
  BackSide,
  type BufferAttribute,
  type BufferGeometry,
  type Camera,
  DoubleSide,
  type InstancedMesh,
  type InterleavedBufferAttribute,
  type Material,
  type Mesh,
  NoBlending,
  NoToneMapping,
  type Object3D,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import {
  createThreeWgslBuilderHost,
  type DirectWgslNodeBuilderLike,
  flattenWgslStageBindings,
  isRenderPassTriggerNode,
  mergeVertexAndFragmentWgsl,
  type ThreeBindGroupLike,
  type ThreeWgslBuilderHost,
  type WgslFlatBinding,
} from './direct-tsl-wgsl-host';

export type ScenePassAttrLike = (BufferAttribute | InterleavedBufferAttribute) & {
  readonly isInstancedBufferAttribute?: boolean;
  readonly isInterleavedBufferAttribute?: boolean;
  readonly version?: number;
  readonly offset?: number;
  readonly data?: {
    readonly version?: number;
    readonly stride?: number;
    readonly itemSize?: number;
    readonly array?: ArrayLike<number>;
  };
};

export interface CompiledScenePassInstancedSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly attr: ScenePassAttrLike;
}

export interface CompiledWgslSceneDraw {
  readonly mesh: Mesh;
  readonly geometry: BufferGeometry;
  readonly material: Material;
  readonly isInstanced: boolean;
  readonly wgsl: string;
  readonly renderStateBits: number;
  readonly bindings: readonly WgslFlatBinding[];
  readonly instancedSlots: readonly CompiledScenePassInstancedSlot[];
  readonly instancedStorageBinding: number;
  readonly updateNodes: readonly unknown[];
  readonly updateBeforeNodes: readonly unknown[];
  readonly frame: NodeFrame;
  readonly host: ThreeWgslBuilderHost;
}

const STANDARD_VERTEX_LOCATIONS: Readonly<Record<string, number>> = {
  position: 0,
  normal: 1,
  uv: 2,
  tangent: 3,
};

function computeMaterialRenderStateBits(material: Material): number {
  const m = material as Material & {
    readonly side?: number;
    readonly transparent?: boolean;
    readonly blending?: number;
    readonly depthWrite?: boolean;
    readonly depthTest?: boolean;
  };
  let bits = 0;
  if (m.depthWrite === true) bits |= 1;
  if (m.depthTest === false) bits |= 3 << 1;
  if (m.side === BackSide) {
    bits |= 2 << 3;
  } else if (m.side !== DoubleSide) {
    bits |= 1 << 3;
  }
  if (m.blending === AdditiveBlending) {
    bits |= 1 << 6;
  } else if (m.transparent === true && m.blending !== NoBlending) {
    bits |= 1 << 5;
  }
  return bits;
}

interface BuilderAttrEntry {
  readonly name: string;
  readonly node?: {
    readonly instanced?: boolean;
    readonly attribute?: ScenePassAttrLike;
  };
}

function resolveInstancedAttr(
  ident: string,
  mesh: Mesh,
  builderAttrs: readonly BuilderAttrEntry[],
): ScenePassAttrLike | undefined {
  for (let i = 0; i < builderAttrs.length; i++) {
    const a = builderAttrs[i];
    if (a?.name === ident && a.node?.attribute !== undefined) {
      return a.node.attribute;
    }
  }
  const geoAttr = mesh.geometry.getAttribute(ident) as ScenePassAttrLike | undefined;
  if (geoAttr !== undefined && geoAttr.isInstancedBufferAttribute === true) {
    return geoAttr;
  }
  return undefined;
}

function wgslExtractFromVec4(expr: string, wgslType: string): string {
  const t = wgslType.replace(/\s+/g, '');
  if (t === 'f32') return `${expr}.x`;
  if (t === 'vec2<f32>' || t === 'vec2f') return `${expr}.xy`;
  if (t === 'vec3<f32>' || t === 'vec3f') return `${expr}.xyz`;
  if (t === 'i32') return `i32(${expr}.x)`;
  if (t === 'u32') return `u32(${expr}.x)`;
  return expr;
}

function rewriteVertexEntry(
  vsWgsl: string,
  mesh: Mesh,
  builderAttrs: readonly BuilderAttrEntry[],
  instStorageBinding: number,
): {
  readonly wgsl: string;
  readonly instancedSlots: readonly CompiledScenePassInstancedSlot[];
} {
  const fnRe = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->\s*([\w<>]+)\s*\{/;
  const match = fnRe.exec(vsWgsl);
  if (match === null) {
    throw new Error('WGSLNodeBuilder vertexShader missing @vertex fn main(...)');
  }
  const paramsRaw = (match[1] ?? '').trim();
  const retType = match[2] ?? 'VaryingsStruct';
  const keptParams: string[] = [];
  const instancedSlots: CompiledScenePassInstancedSlot[] = [];
  let hasInstanceIndex = false;
  let instIdxIdent = 'forgeax_inst_idx';

  if (paramsRaw.length > 0) {
    const parts = paramsRaw.split(',');
    for (let i = 0; i < parts.length; i++) {
      const p = (parts[i] ?? '').trim();
      if (p.length === 0) continue;
      if (p.includes('@builtin(instance_index)')) {
        hasInstanceIndex = true;
        const idxMatch = /@builtin\(\s*instance_index\s*\)\s+(\w+)/.exec(p);
        if (idxMatch?.[1]) instIdxIdent = idxMatch[1];
        keptParams.push(p);
        continue;
      }
      const locMatch = /@location\(\s*\d+\s*\)\s+(\w+)\s*:\s*([\w<>]+)/.exec(p);
      if (locMatch === null) {
        keptParams.push(p);
        continue;
      }
      const ident = locMatch[1] as string;
      const wgslType = locMatch[2] as string;
      const stdLoc = STANDARD_VERTEX_LOCATIONS[ident];
      if (stdLoc !== undefined) {
        keptParams.push(`@location(${stdLoc}) ${ident} : ${wgslType}`);
        continue;
      }
      const instAttr = resolveInstancedAttr(ident, mesh, builderAttrs);
      if (instAttr === undefined) {
        throw new Error(`Unsupported scene-pass vertex attribute "${ident}"`);
      }
      instancedSlots.push({ name: ident, wgslType, attr: instAttr });
    }
  }

  let prologue = '';
  let storageDecl = '';
  if (instancedSlots.length > 0) {
    if (!hasInstanceIndex) {
      keptParams.push('@builtin(instance_index) forgeax_inst_idx : u32');
    }
    const stride = instancedSlots.length;
    storageDecl = `@binding(${instStorageBinding}) @group(0) var<storage, read> forgeax_inst_data : array<vec4<f32>>;\n`;
    const lines = [`  let forgeax_inst_base : u32 = ${instIdxIdent} * ${stride}u;`];
    for (let s = 0; s < instancedSlots.length; s++) {
      const slot = instancedSlots[s] as CompiledScenePassInstancedSlot;
      const readExpr = `forgeax_inst_data[forgeax_inst_base + ${s}u]`;
      lines.push(
        `  let ${slot.name} : ${slot.wgslType} = ${wgslExtractFromVec4(readExpr, slot.wgslType)};`,
      );
    }
    prologue = `\n${lines.join('\n')}\n`;
  }

  const replacement = `${storageDecl}@vertex\nfn vs_main(\n  ${keptParams.join(',\n  ')}\n) -> ${retType} {${prologue}`;
  const rewritten =
    vsWgsl.slice(0, match.index) + replacement + vsWgsl.slice(match.index + match[0].length);
  return { wgsl: rewritten, instancedSlots };
}

/**
 * Compiles one `Mesh` or `InstancedMesh` inside a secondary `PassNode` scene into a self-contained
 * `@group(0)` WGSL shader module (`vs_main` + `fs_main`) executable inside RenderKernel's RenderGraph.
 */
export function compileSceneMeshWithWgslBuilder(
  mesh: Mesh,
  options: {
    readonly scene: Object3D;
    readonly camera: Camera;
    readonly msaaDepth?: boolean;
    readonly toneMapping?: ToneMapping;
  },
): CompiledWgslSceneDraw {
  const host = createThreeWgslBuilderHost({
    lightingEnabled: false,
    msaaDepth: options.msaaDepth ?? false,
    toneMapping: options.toneMapping ?? NoToneMapping,
    toneMappingExposure: 1.0,
  });
  const builder = new WGSLNodeBuilder(
    mesh as never,
    host.renderer as never,
  ) as unknown as DirectWgslNodeBuilderLike;
  builder.scene = options.scene as never;
  builder.camera = options.camera as never;
  builder.build();

  const vsRaw = builder.vertexShader;
  const fsRaw = builder.fragmentShader;
  if (
    typeof vsRaw !== 'string' ||
    vsRaw.length === 0 ||
    typeof fsRaw !== 'string' ||
    fsRaw.length === 0
  ) {
    throw new Error('WGSLNodeBuilder produced empty scene-pass vertex/fragment shader');
  }

  const bindGroups = builder.getBindings() as unknown as readonly ThreeBindGroupLike[];
  const assigned = new Map<string, number>();
  const bindings: WgslFlatBinding[] = [];
  const vsFlat = flattenWgslStageBindings(vsRaw, bindGroups, assigned, bindings);
  const fsFlat = flattenWgslStageBindings(fsRaw, bindGroups, assigned, bindings);

  const builderAttrs = ((
    builder as unknown as { readonly bufferAttributes?: readonly BuilderAttrEntry[] }
  ).bufferAttributes ?? []) as readonly BuilderAttrEntry[];
  const instStorageBinding = bindings.length;
  const vsEntry = rewriteVertexEntry(vsFlat, mesh, builderAttrs, instStorageBinding);
  const fsRenamed = fsFlat.replace(/@fragment\s+fn\s+main\s*\(/, '@fragment\nfn fs_main(');
  const wgsl = mergeVertexAndFragmentWgsl(vsEntry.wgsl, fsRenamed);

  const updateNodes: unknown[] = [];
  for (let i = 0; i < builder.updateNodes.length; i++) {
    const n = builder.updateNodes[i];
    if (!isRenderPassTriggerNode(n)) updateNodes.push(n);
  }
  const updateBeforeNodes: unknown[] = [];
  for (let i = 0; i < builder.updateBeforeNodes.length; i++) {
    const n = builder.updateBeforeNodes[i];
    if (!isRenderPassTriggerNode(n)) updateBeforeNodes.push(n);
  }

  const frame = new NodeFrame();
  frame.renderer = host.renderer as never;
  frame.scene = options.scene as never;
  frame.camera = options.camera as never;
  frame.object = mesh as never;
  frame.material = mesh.material as never;

  const isInstanced =
    (mesh as unknown as { readonly isInstancedMesh?: boolean }).isInstancedMesh === true;
  return {
    mesh,
    geometry: mesh.geometry,
    material: mesh.material as Material,
    isInstanced,
    wgsl,
    renderStateBits: computeMaterialRenderStateBits(mesh.material as Material),
    bindings,
    instancedSlots: vsEntry.instancedSlots,
    instancedStorageBinding: vsEntry.instancedSlots.length > 0 ? instStorageBinding : -1,
    updateNodes,
    updateBeforeNodes,
    frame,
    host,
  };
}

function packInterleavedAttrSlot(
  attr: ScenePassAttrLike,
  arr: ArrayLike<number>,
  instanceCount: number,
  stride: number,
  slotIndex: number,
  out: Float32Array,
): void {
  const itemSize = attr.itemSize;
  const elemStride =
    typeof attr.data?.stride === 'number' ? attr.data.stride : (attr.data?.itemSize ?? itemSize);
  const elemOffset = attr.offset ?? 0;
  for (let i = 0; i < instanceCount; i++) {
    const srcBase = i * elemStride + elemOffset;
    const off = (i * stride + slotIndex) * 4;
    out[off] = itemSize >= 1 ? (arr[srcBase] ?? 0) : 0;
    out[off + 1] = itemSize >= 2 ? (arr[srcBase + 1] ?? 0) : 0;
    out[off + 2] = itemSize >= 3 ? (arr[srcBase + 2] ?? 0) : 0;
    out[off + 3] = itemSize >= 4 ? (arr[srcBase + 3] ?? 0) : 0;
  }
}

function packStandardAttrSlot(
  attr: ScenePassAttrLike,
  instanceCount: number,
  stride: number,
  slotIndex: number,
  out: Float32Array,
): void {
  const itemSize = attr.itemSize;
  for (let i = 0; i < instanceCount; i++) {
    const off = (i * stride + slotIndex) * 4;
    out[off] = itemSize >= 1 ? attr.getX(i) : 0;
    out[off + 1] = itemSize >= 2 ? attr.getY(i) : 0;
    out[off + 2] = itemSize >= 3 ? attr.getZ(i) : 0;
    out[off + 3] = itemSize >= 4 ? attr.getW(i) : 0;
  }
}

/** Packs all instanced attribute slots of one `InstancedMesh` draw into a contiguous vec4 float array. */
export function packSceneDrawInstancedData(
  draw: CompiledWgslSceneDraw,
  instanceCount: number,
  target?: Float32Array,
): Float32Array {
  const stride = draw.instancedSlots.length;
  const needed = Math.max(1, instanceCount) * Math.max(1, stride) * 4;
  const out = target !== undefined && target.length >= needed ? target : new Float32Array(needed);
  for (let s = 0; s < stride; s++) {
    const attr = (draw.instancedSlots[s] as CompiledScenePassInstancedSlot).attr;
    if (attr.isInterleavedBufferAttribute === true && attr.data?.array !== undefined) {
      packInterleavedAttrSlot(attr, attr.data.array, instanceCount, stride, s, out);
    } else {
      packStandardAttrSlot(attr, instanceCount, stride, s, out);
    }
  }
  return out;
}

export function getInstancedMeshCount(mesh: Mesh, isInstanced: boolean): number {
  if (!isInstanced) return 1;
  const count = (mesh as unknown as InstancedMesh).count;
  return typeof count === 'number' && count > 0 ? Math.floor(count) : 0;
}
