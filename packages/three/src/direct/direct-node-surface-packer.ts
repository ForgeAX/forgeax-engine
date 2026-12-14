// Runtime flat-uniform packing and live texture reading for compiled `DirectNodeSurfacePlan`s.

import type { Camera, Material, Texture } from 'three/src/Three.Core.js';
import { time as tslTimeNode } from 'three/src/Three.TSL.js';
import {
  type DirectNodeSurfacePlan,
  type DirectNodeSurfaceTextureBinding,
  FLAT_DYN_AUX_READERS,
  FLAT_DYN_AUX_TEX_ONLY,
  FLAT_DYN_CAMERA_MATRIX,
  FLAT_DYN_FRAME_TIME,
  FLAT_DYN_OBJECT_REF,
  FLAT_DYN_UNIFORM_NODE,
  FLAT_DYN_UPDATE_NODES,
  type FlatCameraMatrixProp,
  type FlatUniformPlan,
  type FlatUniformReader,
  type FlatUniformSource,
  type FlatUniformValueKind,
  type MaterialUniformSource,
  type ThreeUniformItemLike,
  type TrackedUniformNode,
  type UniqueFlatUniformNode,
} from './direct-node-surface';

let cachedI32Out: Float32Array | undefined;
let cachedI32View: Int32Array | undefined;
let cachedU32Out: Float32Array | undefined;
let cachedU32View: Uint32Array | undefined;

function getOutI32(out: Float32Array): Int32Array {
  if (cachedI32Out !== out || cachedI32View === undefined) {
    cachedI32Out = out;
    cachedI32View = new Int32Array(out.buffer, out.byteOffset, out.length);
  }
  return cachedI32View;
}

function getOutU32(out: Float32Array): Uint32Array {
  if (cachedU32Out !== out || cachedU32View === undefined) {
    cachedU32Out = out;
    cachedU32View = new Uint32Array(out.buffer, out.byteOffset, out.length);
  }
  return cachedU32View;
}

interface FlatUniformItemLike extends ThreeUniformItemLike {
  readonly isNumberUniform?: boolean;
  readonly isVector2Uniform?: boolean;
  readonly isVector3Uniform?: boolean;
  readonly isVector4Uniform?: boolean;
  readonly isColorUniform?: boolean;
  readonly isMatrix3Uniform?: boolean;
  readonly isMatrix4Uniform?: boolean;
}

function classifyFlatScalarOrVecKind(
  item: FlatUniformItemLike,
  t: string,
): FlatUniformValueKind | undefined {
  if (item.isNumberUniform === true) {
    if (t === 'int') return 'int';
    if (t === 'uint') return 'uint';
    if (t === 'float' || t === 'bool') return 'float';
    return undefined;
  }
  if (item.isVector2Uniform === true) {
    if (t === 'ivec2') return 'ivec2';
    if (t === 'uvec2') return 'uvec2';
    if (t === 'vec2') return 'vec2';
    return undefined;
  }
  if (item.isVector3Uniform === true) {
    if (t === 'ivec3') return 'ivec3';
    if (t === 'uvec3') return 'uvec3';
    if (t === 'vec3') return 'vec3';
    return undefined;
  }
  if (item.isVector4Uniform === true) {
    if (t === 'ivec4') return 'ivec4';
    if (t === 'uvec4') return 'uvec4';
    if (t === 'vec4') return 'vec4';
    return undefined;
  }
  return undefined;
}

function classifyFlatUniformValueKind(
  item: ThreeUniformItemLike,
): FlatUniformValueKind | undefined {
  const u = item as FlatUniformItemLike;
  const t = item.getType();
  const scalarOrVec = classifyFlatScalarOrVecKind(u, t);
  if (scalarOrVec !== undefined) return scalarOrVec;
  if (u.isColorUniform === true && (t === 'color' || t === 'vec3')) return 'color';
  if (u.isMatrix3Uniform === true && t === 'mat3') return 'mat3';
  if (u.isMatrix4Uniform === true && t === 'mat4') return 'mat4';
  return undefined;
}

function flatUniformKindFloatCount(kind: FlatUniformValueKind): number {
  if (kind === 'float' || kind === 'int' || kind === 'uint') return 1;
  if (kind === 'vec2' || kind === 'ivec2' || kind === 'uvec2') return 2;
  if (kind === 'vec3' || kind === 'ivec3' || kind === 'uvec3' || kind === 'color') return 3;
  if (kind === 'vec4' || kind === 'ivec4' || kind === 'uvec4') return 4;
  return kind === 'mat3' ? 12 : 16;
}

interface FlatReferenceNodeLike {
  readonly isMaterialReferenceNode?: boolean;
  readonly property?: string;
  readonly properties?: readonly string[];
  readonly material?: Material | null;
  readonly object?: object | null;
  readonly count?: number | null;
  readonly node?: unknown;
}

function isNoOpFlatUpdateNode(
  n: object,
  ctorType: string | undefined,
  extraUsedNodes: ReadonlySet<object>,
): boolean {
  if (
    ctorType === 'UniformGroupNode' &&
    (n as { readonly isUniformGroup?: boolean }).isUniformGroup === true
  ) {
    return true;
  }
  return ctorType === 'ModelNode' && !extraUsedNodes.has(n);
}

function bindFlatReferenceNode(
  r: FlatReferenceNodeLike,
  ctorType: string | undefined,
  bridgeMat: Material,
  sourceMaterial: Material | undefined,
  refSources: Map<object, FlatUniformSource>,
): boolean {
  if (r.count != null || typeof r.property !== 'string') return false;
  const props =
    Array.isArray(r.properties) && r.properties.length > 0 ? r.properties : [r.property];
  const prop0 = props[0] as string;
  if (r.isMaterialReferenceNode === true) {
    if (r.node != null && typeof r.node === 'object') {
      const explicit =
        r.material != null && r.material !== bridgeMat && r.material !== sourceMaterial
          ? r.material
          : undefined;
      refSources.set(r.node, {
        kind: 'material-ref',
        prop0,
        properties: props,
        ...(explicit === undefined ? {} : { explicitMaterial: explicit }),
      });
    }
    return true;
  }
  if (
    (ctorType === 'ReferenceNode' || ctorType === 'ReferenceBaseNode') &&
    r.object != null &&
    typeof r.object === 'object'
  ) {
    if (r.node != null && typeof r.node === 'object') {
      refSources.set(r.node, { kind: 'object-ref', target: r.object, prop0, properties: props });
    }
    return true;
  }
  return false;
}

function matchCameraMatrixUniformProp(n: object): FlatCameraMatrixProp | undefined {
  const u = n as {
    readonly isUniformNode?: boolean;
    readonly name?: string;
    readonly groupNode?: { readonly name?: string } | null;
  };
  if (u.isUniformNode !== true || u.groupNode?.name !== 'render') return undefined;
  if (u.name === 'cameraViewMatrix') return 'matrixWorldInverse';
  if (u.name === 'cameraProjectionMatrix') return 'projectionMatrix';
  if (u.name === 'cameraWorldMatrix') return 'matrixWorld';
  return undefined;
}

function classifyFlatUpdateNode(
  n: object,
  bridgeMat: Material,
  sourceMaterial: Material | undefined,
  extraUsedNodes: ReadonlySet<object>,
  textureUniformSources: ReadonlyMap<object, FlatUniformSource>,
  frameTimeNodes: Set<object>,
  cameraMatrixNodes: Map<object, FlatCameraMatrixProp>,
  refSources: Map<object, FlatUniformSource>,
): boolean {
  if (n === (tslTimeNode as unknown)) {
    frameTimeNodes.add(n);
    return true;
  }
  if (textureUniformSources.has(n)) return true;
  const camProp = matchCameraMatrixUniformProp(n);
  if (camProp !== undefined) {
    cameraMatrixNodes.set(n, camProp);
    return true;
  }
  if (Object.hasOwn(n, 'update')) {
    const u = n as {
      readonly isUniformNode?: boolean;
      readonly isReferenceNode?: boolean;
      readonly isMaterialReferenceNode?: boolean;
    };
    // Built-in or authored UniformNodes with `onObjectUpdate` (e.g. `modelNormalMatrix`,
    // `modelWorldMatrixInverse`) that were replaced by kernel built-ins are dead in `extraUsedNodes`.
    if (
      u.isUniformNode === true &&
      u.isReferenceNode !== true &&
      u.isMaterialReferenceNode !== true &&
      !extraUsedNodes.has(n)
    ) {
      return true;
    }
    return false;
  }
  const proto = Object.getPrototypeOf(n) as { constructor?: { readonly type?: string } } | null;
  const ctorType = proto?.constructor?.type;
  if (isNoOpFlatUpdateNode(n, ctorType, extraUsedNodes)) return true;
  return bindFlatReferenceNode(
    n as FlatReferenceNodeLike,
    ctorType,
    bridgeMat,
    sourceMaterial,
    refSources,
  );
}

function resolveFlatItemSource(
  node: object,
  frameTimeNodes: ReadonlySet<object>,
  cameraMatrixNodes: ReadonlyMap<object, FlatCameraMatrixProp>,
  textureUniformSources: ReadonlyMap<object, FlatUniformSource>,
  refSources: ReadonlyMap<object, FlatUniformSource>,
): FlatUniformSource | undefined {
  if (frameTimeNodes.has(node)) return { kind: 'frame-time' };
  const camProp = cameraMatrixNodes.get(node);
  if (camProp !== undefined) return { kind: 'camera-matrix', prop: camProp };
  const texSrc = textureUniformSources.get(node);
  if (texSrc !== undefined) return texSrc;
  const refSrc = refSources.get(node);
  if (refSrc !== undefined) return refSrc;
  const u = node as { readonly isUniformNode?: boolean; readonly value?: unknown };
  if (u.isUniformNode === true) {
    return { kind: 'uniform-node', node: u };
  }
  return undefined;
}

const STANDARD_MATERIAL_SCALAR_REF_PROPS = new Set<string>([
  'color',
  'opacity',
  'emissive',
  'emissiveIntensity',
  'roughness',
  'metalness',
  'alphaTest',
  'aoMapIntensity',
  'normalScale',
  'clearcoat',
  'clearcoatRoughness',
  'sheen',
  'sheenColor',
  'sheenRoughness',
  'ior',
  'transmission',
  'anisotropy',
  'anisotropyRotation',
  'specularIntensity',
  'specularColor',
  'envMapIntensity',
]);

function needsAuxMaterialReader(source: FlatUniformSource): boolean {
  return (
    source.kind === 'material-ref' &&
    (source.explicitMaterial !== undefined ||
      source.properties.length > 1 ||
      !STANDARD_MATERIAL_SCALAR_REF_PROPS.has(source.prop0))
  );
}

function buildReaderOpsIfNeeded(readers: readonly FlatUniformReader[]): Uint8Array | undefined {
  return readers.length > 0 ? buildReaderOps(readers) : undefined;
}

export function finalizeFlatUniformPlan(
  updateNodes: readonly unknown[],
  readers: readonly FlatUniformReader[],
): FlatUniformPlan {
  const dynamicReaders: FlatUniformReader[] = [];
  const auxReaders: FlatUniformReader[] = [];
  const uniqueUniformNodes: UniqueFlatUniformNode[] = [];
  const seenUniformNodes = new Set<object>();
  let dynamicKindMask = updateNodes.length > 0 ? FLAT_DYN_UPDATE_NODES : 0;
  let hasNonTexAux = false;

  for (let i = 0; i < readers.length; i++) {
    const reader = readers[i] as FlatUniformReader;
    const source = reader.source;
    if (source.kind === 'uniform-node') {
      dynamicReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_UNIFORM_NODE;
      if (!seenUniformNodes.has(source.node)) {
        seenUniformNodes.add(source.node);
        uniqueUniformNodes.push({ node: source.node, valueKind: reader.valueKind });
      }
    } else if (source.kind === 'frame-time') {
      dynamicReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_FRAME_TIME;
    } else if (source.kind === 'camera-matrix') {
      dynamicReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_CAMERA_MATRIX;
    } else if (source.kind === 'object-ref') {
      dynamicReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_OBJECT_REF;
    } else if (source.kind === 'texture-matrix' || source.kind === 'texture-flipy') {
      auxReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_AUX_READERS;
    } else if (needsAuxMaterialReader(source)) {
      auxReaders.push(reader);
      dynamicKindMask |= FLAT_DYN_AUX_READERS;
      hasNonTexAux = true;
    }
  }
  if (auxReaders.length > 0 && !hasNonTexAux) {
    dynamicKindMask |= FLAT_DYN_AUX_TEX_ONLY;
  }

  const readerOps = buildReaderOpsIfNeeded(readers);
  const finalDynamicReaders = dynamicReaders.length === readers.length ? readers : dynamicReaders;
  const dynamicReaderOps =
    finalDynamicReaders === readers ? readerOps : buildReaderOpsIfNeeded(finalDynamicReaders);
  const auxReaderOps = buildReaderOpsIfNeeded(auxReaders);
  return {
    updateNodes,
    readers,
    readerOps,
    dynamicReaders: finalDynamicReaders,
    dynamicReaderOps,
    ...(auxReaders.length > 0 ? { auxReaders, auxReaderOps } : {}),
    ...(uniqueUniformNodes.length > 0 ? { uniqueUniformNodes } : {}),
    dynamicKindMask,
  };
}

export function createTrackedUniformNode(
  node: { readonly value?: unknown },
  valueKind: FlatUniformValueKind,
): TrackedUniformNode {
  const snapshot = new Float32Array(flatUniformKindFloatCount(valueKind));
  writeFlatReaderValue(valueKind, node.value, snapshot, 0);
  return {
    node,
    valueKind,
    snapshot,
    lastPolledEpoch: -1,
    lastChangedEpoch: -1,
  };
}

export function pollTrackedUniformNode(tracked: TrackedUniformNode, frameEpoch: number): boolean {
  if (tracked.lastPolledEpoch === frameEpoch) {
    return tracked.lastChangedEpoch === frameEpoch;
  }
  tracked.lastPolledEpoch = frameEpoch;
  if (writeFlatReaderValue(tracked.valueKind, tracked.node.value, tracked.snapshot, 0)) {
    tracked.lastChangedEpoch = frameEpoch;
    return true;
  }
  return false;
}

export function compileFlatUniformPlan(
  updateNodes: readonly unknown[],
  uniformSources: readonly MaterialUniformSource[],
  extraUsedNodes: ReadonlySet<object>,
  textureUniformSources: ReadonlyMap<object, FlatUniformSource>,
  bridgeMat: Material,
  extraVec4Count: number,
  sourceMaterial?: Material,
): FlatUniformPlan | undefined {
  const frameTimeNodes = new Set<object>();
  const cameraMatrixNodes = new Map<object, FlatCameraMatrixProp>();
  const refSources = new Map<object, FlatUniformSource>();
  const remainingUpdateNodes: unknown[] = [];
  for (let i = 0; i < updateNodes.length; i++) {
    const n = updateNodes[i];
    if (n === null || typeof n !== 'object') continue;
    if (
      !classifyFlatUpdateNode(
        n,
        bridgeMat,
        sourceMaterial,
        extraUsedNodes,
        textureUniformSources,
        frameTimeNodes,
        cameraMatrixNodes,
        refSources,
      )
    ) {
      remainingUpdateNodes.push(n);
    }
  }
  const maxFloats = extraVec4Count * 4;
  const readers: FlatUniformReader[] = [];
  for (let s = 0; s < uniformSources.length; s++) {
    const src = uniformSources[s] as MaterialUniformSource;
    if (src.kind !== 'uniforms-group' || src.liveExtraItems === undefined) return undefined;
    const items = src.liveExtraItems;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as ThreeUniformItemLike;
      const valueKind = classifyFlatUniformValueKind(item);
      if (valueKind === undefined) return undefined;
      const node = item.node ?? item.nodeUniform?.node;
      if (node === undefined || node === null || typeof node !== 'object') return undefined;
      const source = resolveFlatItemSource(
        node as unknown as object,
        frameTimeNodes,
        cameraMatrixNodes,
        textureUniformSources,
        refSources,
      );
      if (source === undefined) return undefined;
      const dstOffset = src.baseFloatOffset + item.offset;
      const endOffset = dstOffset + flatUniformKindFloatCount(valueKind);
      if (dstOffset < 0 || endOffset > maxFloats) {
        return undefined;
      }
      readers.push({ dstOffset, endOffset, valueKind, source });
    }
  }
  return finalizeFlatUniformPlan(remainingUpdateNodes, readers);
}

function readTextureFlipY(tex: Texture | undefined): number {
  if (tex === undefined) return 0;
  const t = tex as Texture & {
    readonly isRenderTargetTexture?: boolean;
    readonly isFramebufferTexture?: boolean;
    readonly isDepthTexture?: boolean;
  };
  if (
    t.isRenderTargetTexture === true ||
    t.isFramebufferTexture === true ||
    t.isDepthTexture === true
  ) {
    return 1;
  }
  if (typeof ImageBitmap !== 'undefined' && t.image instanceof ImageBitmap && t.flipY === true) {
    return 1;
  }
  return 0;
}

function isNonIdentityMat3Elements(e: ArrayLike<number>): boolean {
  return (
    e[0] !== 1 ||
    e[4] !== 1 ||
    e[8] !== 1 ||
    e[1] !== 0 ||
    e[2] !== 0 ||
    e[3] !== 0 ||
    e[5] !== 0 ||
    e[6] !== 0 ||
    e[7] !== 0
  );
}

function writeI32Slot(out: Float32Array, idx: number, value: number): boolean {
  const view = getOutI32(out);
  const v = value | 0;
  if (view[idx] === v) return false;
  view[idx] = v;
  return true;
}

function writeU32Slot(out: Float32Array, idx: number, value: number): boolean {
  const view = getOutU32(out);
  const v = value >>> 0;
  if (view[idx] === v) return false;
  view[idx] = v;
  return true;
}

function writeFlatVec2(
  kind: 'ivec2' | 'uvec2',
  v: { readonly x: number; readonly y: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'ivec2' ? writeI32Slot : writeU32Slot;
  const c0 = writer(out, dst, v.x);
  const c1 = writer(out, dst + 1, v.y);
  return c0 || c1;
}

function writeFlatVec3(
  kind: 'ivec3' | 'uvec3',
  v: { readonly x: number; readonly y: number; readonly z: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'ivec3' ? writeI32Slot : writeU32Slot;
  const c0 = writer(out, dst, v.x);
  const c1 = writer(out, dst + 1, v.y);
  const c2 = writer(out, dst + 2, v.z);
  return c0 || c1 || c2;
}

function writeFlatVec4(
  kind: 'ivec4' | 'uvec4',
  v: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'ivec4' ? writeI32Slot : writeU32Slot;
  const c0 = writer(out, dst, v.x);
  const c1 = writer(out, dst + 1, v.y);
  const c2 = writer(out, dst + 2, v.z);
  const c3 = writer(out, dst + 3, v.w);
  return c0 || c1 || c2 || c3;
}

function writeFlatMatrix(
  kind: 'mat3' | 'mat4',
  v: { readonly elements?: ArrayLike<number> },
  out: Float32Array,
  dst: number,
): boolean {
  const e = v.elements;
  if (e === undefined) return false;
  let changed = false;
  if (kind === 'mat3') {
    let f = Math.fround(e[0] as number);
    if (out[dst] !== f) {
      out[dst] = f;
      changed = true;
    }
    f = Math.fround(e[1] as number);
    if (out[dst + 1] !== f) {
      out[dst + 1] = f;
      changed = true;
    }
    f = Math.fround(e[2] as number);
    if (out[dst + 2] !== f) {
      out[dst + 2] = f;
      changed = true;
    }
    f = Math.fround(e[3] as number);
    if (out[dst + 4] !== f) {
      out[dst + 4] = f;
      changed = true;
    }
    f = Math.fround(e[4] as number);
    if (out[dst + 5] !== f) {
      out[dst + 5] = f;
      changed = true;
    }
    f = Math.fround(e[5] as number);
    if (out[dst + 6] !== f) {
      out[dst + 6] = f;
      changed = true;
    }
    f = Math.fround(e[6] as number);
    if (out[dst + 8] !== f) {
      out[dst + 8] = f;
      changed = true;
    }
    f = Math.fround(e[7] as number);
    if (out[dst + 9] !== f) {
      out[dst + 9] = f;
      changed = true;
    }
    f = Math.fround(e[8] as number);
    if (out[dst + 10] !== f) {
      out[dst + 10] = f;
      changed = true;
    }
    return changed;
  }
  for (let k = 0; k < 16; k++) {
    const f = Math.fround(e[k] as number);
    if (out[dst + k] !== f) {
      out[dst + k] = f;
      changed = true;
    }
  }
  return changed;
}

function writeF32Slot(out: Float32Array, idx: number, value: number): boolean {
  const f = Math.fround(value);
  if (out[idx] === f) return false;
  out[idx] = f;
  return true;
}

function writeFlatF32Color(
  c: { readonly r: number; readonly g: number; readonly b: number },
  out: Float32Array,
  dst: number,
): boolean {
  const c0 = writeF32Slot(out, dst, c.r);
  const c1 = writeF32Slot(out, dst + 1, c.g);
  const c2 = writeF32Slot(out, dst + 2, c.b);
  return c0 || c1 || c2;
}

function writeFlatF32Vec2(
  v: { readonly x: number; readonly y: number },
  out: Float32Array,
  dst: number,
): boolean {
  const c0 = writeF32Slot(out, dst, v.x);
  const c1 = writeF32Slot(out, dst + 1, v.y);
  return c0 || c1;
}

function writeFlatF32Vec3(
  v: { readonly x: number; readonly y: number; readonly z: number },
  out: Float32Array,
  dst: number,
): boolean {
  const c0 = writeF32Slot(out, dst, v.x);
  const c1 = writeF32Slot(out, dst + 1, v.y);
  const c2 = writeF32Slot(out, dst + 2, v.z);
  return c0 || c1 || c2;
}

function writeFlatF32Vec4(
  v: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
  out: Float32Array,
  dst: number,
): boolean {
  const c0 = writeF32Slot(out, dst, v.x);
  const c1 = writeF32Slot(out, dst + 1, v.y);
  const c2 = writeF32Slot(out, dst + 2, v.z);
  const c3 = writeF32Slot(out, dst + 3, v.w);
  return c0 || c1 || c2 || c3;
}

function writeFlatReaderValue(
  kind: FlatUniformValueKind,
  val: unknown,
  out: Float32Array,
  dst: number,
): boolean {
  if (kind === 'float') return writeF32Slot(out, dst, val as number);
  if (kind === 'int') return writeI32Slot(out, dst, val as number);
  if (kind === 'uint') return writeU32Slot(out, dst, val as number);
  if (val === null || val === undefined || typeof val !== 'object') return false;
  if (kind === 'color') {
    return writeFlatF32Color(
      val as { readonly r: number; readonly g: number; readonly b: number },
      out,
      dst,
    );
  }
  if (kind === 'vec2') {
    return writeFlatF32Vec2(val as { readonly x: number; readonly y: number }, out, dst);
  }
  if (kind === 'vec3') {
    return writeFlatF32Vec3(
      val as { readonly x: number; readonly y: number; readonly z: number },
      out,
      dst,
    );
  }
  if (kind === 'vec4') {
    return writeFlatF32Vec4(
      val as { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
      out,
      dst,
    );
  }
  if (kind === 'ivec2' || kind === 'uvec2') {
    return writeFlatVec2(kind, val as { readonly x: number; readonly y: number }, out, dst);
  }
  if (kind === 'ivec3' || kind === 'uvec3') {
    return writeFlatVec3(
      kind,
      val as { readonly x: number; readonly y: number; readonly z: number },
      out,
      dst,
    );
  }
  if (kind === 'ivec4' || kind === 'uvec4') {
    return writeFlatVec4(
      kind,
      val as { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
      out,
      dst,
    );
  }
  return writeFlatMatrix(kind, val as { readonly elements?: ArrayLike<number> }, out, dst);
}

const SRC_OP_UNIFORM = 0;
const SRC_OP_FRAME_TIME = 1;
const SRC_OP_CAMERA_MAT = 2;
const SRC_OP_TEX_MAT = 3;
const SRC_OP_TEX_FLIPY = 4;
const SRC_OP_MAT_REF_1 = 5;
const SRC_OP_MAT_REF_N = 6;
const SRC_OP_OBJ_REF_1 = 7;
const SRC_OP_OBJ_REF_N = 8;

const VAL_OP_FLOAT = 0;
const VAL_OP_INT = 1;
const VAL_OP_UINT = 2;
const VAL_OP_COLOR = 3;
const VAL_OP_VEC2 = 4;
const VAL_OP_VEC3 = 5;
const VAL_OP_VEC4 = 6;
const VAL_OP_MAT3 = 7;
const VAL_OP_MAT4 = 8;
const VAL_OP_OTHER = 9;

const FUSED_UNIFORM_FLOAT = 0;
const FUSED_UNIFORM_VEC2 = 1;
const FUSED_UNIFORM_VEC3 = 2;
const FUSED_UNIFORM_VEC4 = 3;
const FUSED_UNIFORM_COLOR = 4;
const FUSED_FRAME_TIME = 5;
const FUSED_MAT_REF_FLOAT = 6;
const FUSED_MAT_REF_COLOR = 7;
const FUSED_TEX_MAT3 = 8;
const FUSED_TEX_FLIPY = 9;

const readerOpsCache = new WeakMap<readonly FlatUniformReader[], Uint8Array>();

function coldUniformSourceOp(source: FlatUniformSource): number {
  switch (source.kind) {
    case 'uniform-node':
      return SRC_OP_UNIFORM;
    case 'frame-time':
      return SRC_OP_FRAME_TIME;
    case 'camera-matrix':
      return SRC_OP_CAMERA_MAT;
    case 'texture-matrix':
      return SRC_OP_TEX_MAT;
    case 'texture-flipy':
      return SRC_OP_TEX_FLIPY;
    case 'material-ref':
      return source.properties.length === 1 ? SRC_OP_MAT_REF_1 : SRC_OP_MAT_REF_N;
    case 'object-ref':
      return source.properties.length === 1 ? SRC_OP_OBJ_REF_1 : SRC_OP_OBJ_REF_N;
  }
}

function coldUniformValueOp(kind: FlatUniformValueKind): number {
  switch (kind) {
    case 'float':
      return VAL_OP_FLOAT;
    case 'color':
      return VAL_OP_COLOR;
    case 'vec2':
      return VAL_OP_VEC2;
    case 'vec3':
      return VAL_OP_VEC3;
    case 'vec4':
      return VAL_OP_VEC4;
    case 'mat3':
      return VAL_OP_MAT3;
    case 'mat4':
      return VAL_OP_MAT4;
    case 'int':
      return VAL_OP_INT;
    case 'uint':
      return VAL_OP_UINT;
    default:
      return VAL_OP_OTHER;
  }
}

function buildReaderOps(readers: readonly FlatUniformReader[]): Uint8Array {
  const len = readers.length;
  const ops = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const r = readers[i] as FlatUniformReader;
    const s = r.source;
    const k = r.valueKind;
    if (s.kind === 'uniform-node') {
      if (k === 'float') {
        ops[i] = FUSED_UNIFORM_FLOAT;
        continue;
      }
      if (k === 'vec2') {
        ops[i] = FUSED_UNIFORM_VEC2;
        continue;
      }
      if (k === 'vec3') {
        ops[i] = FUSED_UNIFORM_VEC3;
        continue;
      }
      if (k === 'vec4') {
        ops[i] = FUSED_UNIFORM_VEC4;
        continue;
      }
      if (k === 'color') {
        ops[i] = FUSED_UNIFORM_COLOR;
        continue;
      }
    } else if (s.kind === 'frame-time' && k === 'float') {
      ops[i] = FUSED_FRAME_TIME;
      continue;
    } else if (s.kind === 'material-ref' && s.properties.length === 1) {
      if (k === 'float') {
        ops[i] = FUSED_MAT_REF_FLOAT;
        continue;
      }
      if (k === 'color') {
        ops[i] = FUSED_MAT_REF_COLOR;
        continue;
      }
    } else if (s.kind === 'texture-matrix' && k === 'mat3') {
      ops[i] = FUSED_TEX_MAT3;
      continue;
    } else if (s.kind === 'texture-flipy' && k === 'float') {
      ops[i] = FUSED_TEX_FLIPY;
      continue;
    }
    ops[i] = ((coldUniformSourceOp(s) + 1) << 4) | coldUniformValueOp(k);
  }
  readerOpsCache.set(readers, ops);
  return ops;
}

const textureMatrixSnapCache = new WeakMap<Texture, Float64Array>();

function ensureAutoTextureMatrixCurrent(tex: Texture): void {
  const e = tex.matrix.elements;
  const ox = tex.offset.x;
  const oy = tex.offset.y;
  const rx = tex.repeat.x;
  const ry = tex.repeat.y;
  const rot = tex.rotation;
  const cx = tex.center.x;
  const cy = tex.center.y;
  if (hasIdentityTextureInputs(tex) && !isNonIdentityMat3Elements(e)) return;
  let snap = textureMatrixSnapCache.get(tex);
  if (
    snap !== undefined &&
    snap[0] === ox &&
    snap[1] === oy &&
    snap[2] === rx &&
    snap[3] === ry &&
    snap[4] === rot &&
    snap[5] === cx &&
    snap[6] === cy &&
    snap[7] === e[0] &&
    snap[8] === e[1] &&
    snap[9] === e[3] &&
    snap[10] === e[4] &&
    snap[11] === e[6] &&
    snap[12] === e[7]
  ) {
    return;
  }
  tex.updateMatrix();
  if (snap === undefined) {
    snap = new Float64Array(13);
    textureMatrixSnapCache.set(tex, snap);
  }
  snap[0] = ox;
  snap[1] = oy;
  snap[2] = rx;
  snap[3] = ry;
  snap[4] = rot;
  snap[5] = cx;
  snap[6] = cy;
  snap[7] = e[0] as number;
  snap[8] = e[1] as number;
  snap[9] = e[3] as number;
  snap[10] = e[4] as number;
  snap[11] = e[6] as number;
  snap[12] = e[7] as number;
}

function packColdFlatUniformReader(
  op: number,
  r: FlatUniformReader,
  material: Material,
  frameTimeSeconds: number,
  camera: Camera | undefined,
  out: Float32Array,
): boolean {
  const srcOp = (op >> 4) - 1;
  const valOp = op & 0x0f;
  const src = r.source;
  let val: unknown;
  if (srcOp === SRC_OP_UNIFORM) {
    val = (src as { readonly node: { readonly value?: unknown } }).node.value;
  } else if (srcOp === SRC_OP_MAT_REF_1) {
    const ms = src as {
      readonly prop0: string;
      readonly explicitMaterial?: Material | undefined;
    };
    val = ((ms.explicitMaterial ?? material) as unknown as Record<string, unknown>)[ms.prop0];
  } else if (srcOp === SRC_OP_FRAME_TIME) {
    val = frameTimeSeconds;
  } else if (srcOp === SRC_OP_OBJ_REF_1) {
    const os = src as { readonly target: object; readonly prop0: string };
    val = (os.target as Record<string, unknown>)[os.prop0];
  } else if (srcOp === SRC_OP_CAMERA_MAT) {
    const prop = (src as { readonly prop: FlatCameraMatrixProp }).prop;
    val = camera?.[prop];
  } else if (srcOp === SRC_OP_TEX_MAT) {
    const tex = resolveDirectNodeSurfaceBindingTexture(
      (src as { readonly binding: DirectNodeSurfaceTextureBinding }).binding,
      material,
    );
    if (tex === undefined) return false;
    if (tex.matrixAutoUpdate === true) {
      ensureAutoTextureMatrixCurrent(tex);
    }
    val = tex.matrix;
  } else if (srcOp === SRC_OP_TEX_FLIPY) {
    val = readTextureFlipY(
      resolveDirectNodeSurfaceBindingTexture(
        (src as { readonly binding: DirectNodeSurfaceTextureBinding }).binding,
        material,
      ),
    );
  } else if (srcOp === SRC_OP_MAT_REF_N) {
    const ms = src as {
      readonly explicitMaterial?: Material | undefined;
      readonly properties: readonly string[];
    };
    val = readMaterialRefValue(ms.explicitMaterial ?? material, ms.properties);
  } else {
    const os = src as { readonly target: object; readonly properties: readonly string[] };
    val = readMaterialRefValue(os.target as Material, os.properties);
  }

  return writeColdUniformValue(valOp, r, val, out);
}

function writeColdUniformValue(
  operator: number,
  reader: FlatUniformReader,
  value: unknown,
  out: Float32Array,
): boolean {
  const offset = reader.dstOffset;
  if (operator === VAL_OP_FLOAT) return writeF32Slot(out, offset, value as number);
  if (operator === VAL_OP_INT) return writeI32Slot(out, offset, value as number);
  if (operator === VAL_OP_UINT) return writeU32Slot(out, offset, value as number);
  return writeFlatReaderValue(reader.valueKind, value, out, offset);
}

function writeFusedUniformVector(
  op: number,
  value: unknown,
  out: Float32Array,
  dst: number,
): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (op === FUSED_UNIFORM_COLOR || op === FUSED_MAT_REF_COLOR) {
    const c = value as { readonly r: number; readonly g: number; readonly b: number };
    const red = writeF32Slot(out, dst, c.r);
    const green = writeF32Slot(out, dst + 1, c.g);
    const blue = writeF32Slot(out, dst + 2, c.b);
    return red || green || blue;
  }
  const v = value as {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
  const x = writeF32Slot(out, dst, v.x);
  const y = writeF32Slot(out, dst + 1, v.y);
  const z = op !== FUSED_UNIFORM_VEC2 && writeF32Slot(out, dst + 2, v.z);
  const w = op === FUSED_UNIFORM_VEC4 && writeF32Slot(out, dst + 3, v.w);
  return x || y || z || w;
}

function hasIdentityTextureInputs(texture: Texture): boolean {
  return (
    texture.offset.x === 0 &&
    texture.offset.y === 0 &&
    texture.repeat.x === 1 &&
    texture.repeat.y === 1 &&
    texture.rotation === 0 &&
    texture.center.x === 0 &&
    texture.center.y === 0
  );
}

function packedMat3IsIdentity(out: Float32Array, dst: number): boolean {
  return (
    out[dst] === 1 &&
    out[dst + 5] === 1 &&
    out[dst + 10] === 1 &&
    out[dst + 1] === 0 &&
    out[dst + 2] === 0 &&
    out[dst + 4] === 0 &&
    out[dst + 6] === 0 &&
    out[dst + 8] === 0 &&
    out[dst + 9] === 0
  );
}

function packFusedTextureMatrix(
  reader: FlatUniformReader,
  material: Material,
  out: Float32Array,
): boolean {
  const binding = (reader.source as { readonly binding: DirectNodeSurfaceTextureBinding }).binding;
  const tex = resolveDirectNodeSurfaceBindingTexture(binding, material);
  if (tex === undefined) return false;
  const dst = reader.dstOffset;
  if (tex.matrixAutoUpdate === true) {
    if (
      hasIdentityTextureInputs(tex) &&
      !isNonIdentityMat3Elements(tex.matrix.elements) &&
      packedMat3IsIdentity(out, dst)
    ) {
      return false;
    }
    ensureAutoTextureMatrixCurrent(tex);
  }
  return writeFlatMatrix('mat3', tex.matrix, out, dst);
}

function packAuxFlatUniformReader(
  op: number,
  r: FlatUniformReader,
  material: Material,
  frameTimeSeconds: number,
  camera: Camera | undefined,
  out: Float32Array,
): boolean {
  const dst = r.dstOffset;
  if (op === FUSED_MAT_REF_FLOAT) {
    const ms = r.source as {
      readonly prop0: string;
      readonly explicitMaterial?: Material | undefined;
    };
    const raw = ((ms.explicitMaterial ?? material) as unknown as Record<string, number>)[
      ms.prop0
    ] as number;
    return writeF32Slot(out, dst, raw);
  } else if (op === FUSED_MAT_REF_COLOR) {
    const source = r.source as Extract<FlatUniformSource, { readonly kind: 'material-ref' }>;
    const owner = (source.explicitMaterial ?? material) as unknown as Record<string, unknown>;
    return writeFusedUniformVector(op, owner[source.prop0], out, dst);
  } else if (op === FUSED_TEX_MAT3) {
    return packFusedTextureMatrix(r, material, out);
  } else if (op === FUSED_TEX_FLIPY) {
    const tex = resolveDirectNodeSurfaceBindingTexture(
      (r.source as { readonly binding: DirectNodeSurfaceTextureBinding }).binding,
      material,
    );
    return writeF32Slot(out, dst, readTextureFlipY(tex));
  }
  return packColdFlatUniformReader(op, r, material, frameTimeSeconds, camera, out);
}

function packFlatUniformReaders(
  material: Material,
  readers: readonly FlatUniformReader[],
  frameTimeSeconds: number,
  camera: Camera | undefined,
  out: Float32Array,
  precomputedOps?: Uint8Array,
): boolean {
  if (readers.length === 0) return false;
  const ops = precomputedOps ?? readerOpsCache.get(readers) ?? buildReaderOps(readers);
  let changed = false;
  const outLen = out.length;
  for (let i = 0; i < readers.length; i++) {
    const r = readers[i] as FlatUniformReader;
    if (r.endOffset > outLen) continue;
    const op = ops[i] as number;
    const dst = r.dstOffset;
    if (op === FUSED_UNIFORM_FLOAT) {
      const raw = (r.source as { readonly node: { readonly value: number } }).node.value;
      if (writeF32Slot(out, dst, raw)) changed = true;
    } else if (op <= FUSED_UNIFORM_COLOR) {
      const node = (r.source as { readonly node: { readonly value?: unknown } }).node;
      if (writeFusedUniformVector(op, node.value, out, dst)) changed = true;
    } else if (op === FUSED_FRAME_TIME) {
      if (writeF32Slot(out, dst, frameTimeSeconds)) changed = true;
    } else if (packAuxFlatUniformReader(op, r, material, frameTimeSeconds, camera, out)) {
      changed = true;
    }
  }
  return changed;
}

function runSurfaceUpdateNodes(
  material: Material,
  plan: DirectNodeSurfacePlan,
  nodes: readonly unknown[],
  frameTimeSeconds: number,
  camera: Camera | undefined,
  viewportWidth: number,
  viewportHeight: number,
  viewportRect: readonly [number, number, number, number] | undefined,
): void {
  if (viewportRect !== undefined) {
    plan.host.setViewport(
      viewportWidth,
      viewportHeight,
      viewportRect[0],
      viewportRect[1],
      viewportRect[2],
      viewportRect[3],
    );
  } else {
    plan.host.setViewport(viewportWidth, viewportHeight);
  }
  if (camera !== undefined) {
    plan.frame.camera = camera as never;
  }
  plan.frame.material = material as never;
  plan.frame.time = frameTimeSeconds;
  plan.frame.frameId += 1;
  plan.frame.renderId += 1;
  for (let i = 0; i < nodes.length; i++) {
    plan.frame.updateNode(nodes[i] as never);
  }
}

function copyUniformFloatRange(
  f32: Float32Array,
  out: Float32Array,
  base: number,
  start: number,
  end: number,
): boolean {
  let changed = false;
  for (let i = start; i < end; i++) {
    const nextVal = f32[i] as number;
    if (out[base + i] !== nextVal) {
      out[base + i] = nextVal;
      changed = true;
    }
  }
  return changed;
}

export function packDirectNodeSurfaceExtraParams(
  material: Material,
  plan: DirectNodeSurfacePlan,
  frameTimeSeconds: number,
  out: Float32Array,
  camera?: Camera,
  viewportWidth = 1280,
  viewportHeight = 720,
  viewportRect?: readonly [number, number, number, number],
  dynamicOnly = false,
): boolean {
  const flatPlan = plan.flatUniformPlan;
  if (flatPlan !== undefined) {
    if (flatPlan.updateNodes.length > 0) {
      runSurfaceUpdateNodes(
        material,
        plan,
        flatPlan.updateNodes,
        frameTimeSeconds,
        camera,
        viewportWidth,
        viewportHeight,
        viewportRect,
      );
    }
    const useDynamic = dynamicOnly && flatPlan.dynamicReaders !== undefined;
    return packFlatUniformReaders(
      material,
      useDynamic ? flatPlan.dynamicReaders : flatPlan.readers,
      frameTimeSeconds,
      camera ?? (plan.frame.camera as unknown as Camera | undefined),
      out,
      useDynamic ? flatPlan.dynamicReaderOps : flatPlan.readerOps,
    );
  }
  if (plan.updateNodes.length > 0) {
    runSurfaceUpdateNodes(
      material,
      plan,
      plan.updateNodes,
      frameTimeSeconds,
      camera,
      viewportWidth,
      viewportHeight,
      viewportRect,
    );
  }

  let changed = false;
  for (let s = 0; s < plan.uniformSources.length; s++) {
    const src = plan.uniformSources[s] as MaterialUniformSource;
    src.raw.update?.();
    const buf = src.raw.buffer;
    if (buf === undefined) continue;
    let f32: Float32Array;
    if (buf instanceof Float32Array) {
      f32 = buf;
    } else {
      if (src.cachedBuf !== buf || src.cachedF32 === undefined) {
        src.cachedBuf = buf;
        src.cachedF32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2);
      }
      f32 = src.cachedF32;
    }
    const base = src.baseFloatOffset;
    const len = Math.min(src.floatLength, f32.length, out.length - base);
    const ranges = src.activeFloatRanges;
    if (ranges === undefined) {
      if (copyUniformFloatRange(f32, out, base, 0, len)) changed = true;
    } else {
      for (let r = 0; r < ranges.length; r += 2) {
        const start = ranges[r] as number;
        const end = Math.min(ranges[r + 1] as number, len);
        if (start < end && copyUniformFloatRange(f32, out, base, start, end)) changed = true;
      }
    }
  }
  return changed;
}

export function packDirectNodeSurfaceAuxParams(
  material: Material,
  plan: DirectNodeSurfacePlan,
  frameTimeSeconds: number,
  out: Float32Array,
  camera?: Camera,
): boolean {
  const flatPlan = plan.flatUniformPlan;
  if (flatPlan === undefined || flatPlan.auxReaders === undefined) return false;
  return packFlatUniformReaders(
    material,
    flatPlan.auxReaders,
    frameTimeSeconds,
    camera ?? (plan.frame.camera as unknown as Camera | undefined),
    out,
    flatPlan.auxReaderOps,
  );
}

export function extractFallbackNodeColorTexture(material: Material): Texture | undefined {
  const root = (material as unknown as { readonly colorNode?: unknown }).colorNode;
  if (root === null || root === undefined || typeof root !== 'object') return undefined;
  const seen = new Set<object>();
  const queue: unknown[] = [root];
  let steps = 0;
  while (queue.length > 0 && steps < 128) {
    const cur = queue.shift();
    if (cur === null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    steps += 1;
    const r = cur as Record<string, unknown>;
    if (r.isTextureNode === true && r.value !== null && typeof r.value === 'object') {
      const tex = r.value as { readonly isTexture?: boolean };
      if (tex.isTexture === true) return tex as unknown as Texture;
    }
    for (const k of ['node', 'aNode', 'bNode', 'cNode', 'inputNode', 'sourceNode']) {
      if (r[k] !== undefined) queue.push(r[k]);
    }
    if (Array.isArray(r.nodes)) queue.push(...r.nodes);
  }
  return undefined;
}

function readMaterialRefValue(
  material: Material | undefined,
  properties: readonly string[],
): unknown {
  let cur: unknown = material;
  for (let i = 0; i < properties.length; i++) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[properties[i] as string];
  }
  return cur;
}

function resolveDirectNodeSurfaceBindingTexture(
  binding: DirectNodeSurfaceTextureBinding,
  material: Material | undefined,
): Texture | undefined {
  let liveVal: unknown;
  if (binding.reflectorBase !== undefined) {
    liveVal = binding.reflectorBase.textureNode.value;
  } else if (binding.materialRef !== undefined) {
    liveVal =
      readMaterialRefValue(
        binding.materialRef.explicitMaterial ?? material,
        binding.materialRef.properties,
      ) ?? binding.texture;
  } else {
    liveVal = binding.textureNode?.value ?? binding.texture;
  }
  return liveVal !== null && liveVal !== undefined && typeof liveVal === 'object'
    ? (liveVal as Texture)
    : undefined;
}

export function readDirectNodeSurfaceTexturesInto(
  plan: DirectNodeSurfacePlan,
  material: Material | undefined,
  out: (Texture | undefined)[],
): number {
  const slotCount = Math.max(5, plan.maxTextureSlot + 1);
  if (out.length < slotCount) out.length = slotCount;
  for (let i = 0; i < slotCount; i++) out[i] = undefined;
  for (let i = 0; i < plan.textureBindings.length; i++) {
    const binding = plan.textureBindings[i] as DirectNodeSurfaceTextureBinding;
    const liveVal = resolveDirectNodeSurfaceBindingTexture(binding, material);
    if (liveVal !== undefined) out[binding.slot] = liveVal;
  }
  return slotCount;
}

export function readDirectNodeSurfaceTextures(
  plan: DirectNodeSurfacePlan,
  material?: Material,
): readonly (Texture | undefined)[] {
  const slots: (Texture | undefined)[] = [];
  readDirectNodeSurfaceTexturesInto(plan, material, slots);
  return slots;
}

/**
 * Audit-only helper: checks whether any TSL texture slot swapped its bound `Texture` object
 * reference without incrementing `material.version` (`material.needsUpdate = true`).
 */
export function findDirectNodeSurfaceTextureRefMismatch(
  plan: DirectNodeSurfacePlan,
  material: Material,
  refs: readonly (Texture | undefined)[],
): string | undefined {
  const bindings = plan.textureBindings;
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i] as DirectNodeSurfaceTextureBinding;
    // Already-bound non-null swaps (`texA -> texB` / `tex -> null`) on both `TextureNode.value`
    // and `materialRef` are synced in `syncBoundTextures`; strict audit only flags unbound
    // `null -> tex` additions that alter shader structure without `material.needsUpdate = true`.
    if (b.reflectorBase !== undefined || b.materialRef === undefined) continue;
    const prev = refs[b.slot];
    const live = resolveDirectNodeSurfaceBindingTexture(b, material);
    if (prev === undefined && live !== undefined) {
      return `tsl texture slot ${b.slot} added (none -> ${live.name || live.id || 'tex'})`;
    }
  }
  return undefined;
}
