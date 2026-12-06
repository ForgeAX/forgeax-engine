// Runtime flat-uniform packing and live texture reading for compiled `DirectNodeSurfacePlan`s.

import type { Camera, Material, Texture } from 'three/src/Three.Core.js';
import { time as tslTimeNode } from 'three/src/Three.TSL.js';
import type {
  DirectNodeSurfacePlan,
  DirectNodeSurfaceTextureBinding,
  FlatCameraMatrixProp,
  FlatUniformPlan,
  FlatUniformReader,
  FlatUniformSource,
  FlatUniformValueKind,
  MaterialUniformSource,
  ThreeUniformItemLike,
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
  refSources: Map<object, FlatUniformSource>,
): boolean {
  if (r.count != null || typeof r.property !== 'string') return false;
  const props =
    Array.isArray(r.properties) && r.properties.length > 0 ? r.properties : [r.property];
  const prop0 = props[0] as string;
  if (r.isMaterialReferenceNode === true) {
    if (r.node != null && typeof r.node === 'object') {
      const explicit = r.material != null && r.material !== bridgeMat ? r.material : undefined;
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
  if (Object.hasOwn(n, 'update')) return false;
  const proto = Object.getPrototypeOf(n) as { constructor?: { readonly type?: string } } | null;
  const ctorType = proto?.constructor?.type;
  if (isNoOpFlatUpdateNode(n, ctorType, extraUsedNodes)) return true;
  return bindFlatReferenceNode(n as FlatReferenceNodeLike, ctorType, bridgeMat, refSources);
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

export function compileFlatUniformPlan(
  updateNodes: readonly unknown[],
  uniformSources: readonly MaterialUniformSource[],
  extraUsedNodes: ReadonlySet<object>,
  textureUniformSources: ReadonlyMap<object, FlatUniformSource>,
  bridgeMat: Material,
  extraVec4Count: number,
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
  return { updateNodes: remainingUpdateNodes, readers };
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

function readFlatSourceValue(
  material: Material,
  source: FlatUniformSource,
  frameTimeSeconds: number,
  camera: Camera | undefined,
): unknown {
  if (source.kind === 'uniform-node') return source.node.value;
  if (source.kind === 'frame-time') return frameTimeSeconds;
  if (source.kind === 'camera-matrix') {
    return camera !== undefined ? camera[source.prop] : undefined;
  }
  if (source.kind === 'texture-matrix') {
    const tex = resolveDirectNodeSurfaceBindingTexture(source.binding, material);
    if (tex === undefined) return undefined;
    if (tex.matrixAutoUpdate === true) tex.updateMatrix();
    return tex.matrix;
  }
  if (source.kind === 'texture-flipy') {
    return readTextureFlipY(resolveDirectNodeSurfaceBindingTexture(source.binding, material));
  }
  const root =
    source.kind === 'material-ref' ? (source.explicitMaterial ?? material) : source.target;
  if (source.properties.length === 1) {
    return (root as unknown as Record<string, unknown>)[source.prop0];
  }
  return readMaterialRefValue(root as Material, source.properties);
}

function writeF32Slot(out: Float32Array, idx: number, value: number): boolean {
  const f = Math.fround(value);
  if (out[idx] === f) return false;
  out[idx] = f;
  return true;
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
  kind: 'vec2' | 'ivec2' | 'uvec2',
  v: { readonly x: number; readonly y: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'vec2' ? writeF32Slot : kind === 'ivec2' ? writeI32Slot : writeU32Slot;
  const c0 = writer(out, dst, v.x);
  const c1 = writer(out, dst + 1, v.y);
  return c0 || c1;
}

function writeFlatVec3(
  kind: 'vec3' | 'ivec3' | 'uvec3',
  v: { readonly x: number; readonly y: number; readonly z: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'vec3' ? writeF32Slot : kind === 'ivec3' ? writeI32Slot : writeU32Slot;
  const c0 = writer(out, dst, v.x);
  const c1 = writer(out, dst + 1, v.y);
  const c2 = writer(out, dst + 2, v.z);
  return c0 || c1 || c2;
}

function writeFlatVec4(
  kind: 'vec4' | 'ivec4' | 'uvec4',
  v: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
  out: Float32Array,
  dst: number,
): boolean {
  const writer = kind === 'vec4' ? writeF32Slot : kind === 'ivec4' ? writeI32Slot : writeU32Slot;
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
  if (kind === 'mat3') {
    let changed = false;
    if (writeF32Slot(out, dst, e[0] as number)) changed = true;
    if (writeF32Slot(out, dst + 1, e[1] as number)) changed = true;
    if (writeF32Slot(out, dst + 2, e[2] as number)) changed = true;
    if (writeF32Slot(out, dst + 4, e[3] as number)) changed = true;
    if (writeF32Slot(out, dst + 5, e[4] as number)) changed = true;
    if (writeF32Slot(out, dst + 6, e[5] as number)) changed = true;
    if (writeF32Slot(out, dst + 8, e[6] as number)) changed = true;
    if (writeF32Slot(out, dst + 9, e[7] as number)) changed = true;
    if (writeF32Slot(out, dst + 10, e[8] as number)) changed = true;
    return changed;
  }
  let changed = false;
  for (let k = 0; k < 16; k++) {
    if (writeF32Slot(out, dst + k, e[k] as number)) changed = true;
  }
  return changed;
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
    const c = val as { readonly r: number; readonly g: number; readonly b: number };
    const c0 = writeF32Slot(out, dst, c.r);
    const c1 = writeF32Slot(out, dst + 1, c.g);
    const c2 = writeF32Slot(out, dst + 2, c.b);
    return c0 || c1 || c2;
  }
  if (kind === 'vec2' || kind === 'ivec2' || kind === 'uvec2') {
    return writeFlatVec2(kind, val as { readonly x: number; readonly y: number }, out, dst);
  }
  if (kind === 'vec3' || kind === 'ivec3' || kind === 'uvec3') {
    return writeFlatVec3(
      kind,
      val as { readonly x: number; readonly y: number; readonly z: number },
      out,
      dst,
    );
  }
  if (kind === 'vec4' || kind === 'ivec4' || kind === 'uvec4') {
    return writeFlatVec4(
      kind,
      val as { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
      out,
      dst,
    );
  }
  return writeFlatMatrix(kind, val as { readonly elements?: ArrayLike<number> }, out, dst);
}

function packFlatUniformReaders(
  material: Material,
  readers: readonly FlatUniformReader[],
  frameTimeSeconds: number,
  camera: Camera | undefined,
  out: Float32Array,
): boolean {
  let changed = false;
  const outLen = out.length;
  for (let i = 0; i < readers.length; i++) {
    const r = readers[i] as FlatUniformReader;
    if (r.endOffset > outLen) continue;
    const val = readFlatSourceValue(material, r.source, frameTimeSeconds, camera);
    if (writeFlatReaderValue(r.valueKind, val, out, r.dstOffset)) {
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
    return packFlatUniformReaders(
      material,
      flatPlan.readers,
      frameTimeSeconds,
      camera ?? (plan.frame.camera as unknown as Camera | undefined),
      out,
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
 * Zero-allocation inline check comparing live TSL texture bindings against a cached
 * `DirectMaterialEntry`'s bound refs, versions, and optional external texture IDs.
 */
export function directNodeSurfaceTexturesMatchInline(
  plan: DirectNodeSurfacePlan,
  material: Material,
  refs: readonly (Texture | undefined)[],
  vers: readonly number[],
  externalBindingsChanged: boolean,
  extIds: readonly (number | undefined)[] | undefined,
  getCachedTexId: (t: Texture | undefined) => number | undefined,
): boolean {
  const bindings = plan.textureBindings;
  if (bindings.length === 0) return true;
  const slotCount = Math.max(5, plan.maxTextureSlot + 1);
  if (refs.length !== slotCount) return false;
  let nonNullLive = 0;
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i] as DirectNodeSurfaceTextureBinding;
    const live = resolveDirectNodeSurfaceBindingTexture(b, material);
    const slot = b.slot;
    if (live !== refs[slot]) return false;
    if ((live !== undefined ? live.version : -1) !== vers[slot]) return false;
    if (externalBindingsChanged && getCachedTexId(live) !== extIds?.[slot]) return false;
    if (live !== undefined) nonNullLive += 1;
  }
  let nonNullRefs = 0;
  for (let i = 0; i < slotCount; i++) {
    if (refs[i] !== undefined) nonNullRefs += 1;
  }
  return nonNullLive === nonNullRefs;
}
