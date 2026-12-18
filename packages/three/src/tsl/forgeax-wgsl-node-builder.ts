/** ForgeaxWGSLNodeBuilder — Three.js r187 `WGSLNodeBuilder` adapter delegating WGSL 4-BGL lowering to `@forgeax/engine-render-kernel`. */
import * as RK from '@forgeax/engine-render-kernel';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import { screenDPR, screenSize, viewport } from 'three/src/nodes/display/ScreenNode.js';
import StandardNodeLibrary from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import * as THREE from 'three/src/Three.Core.js';
import * as TSL from 'three/src/Three.TSL.js';

export {
  hashWgslContentKey,
  resolveFlattenedDepthVarNames,
  restoreStandardZInWgsl,
  TSL_TEMPLATE_DISK_CACHE_VERSION,
  type WgslBindingLike as ThreeBindingLike,
  type WgslRecord as AnyRec,
  type WgslTemplateStore as TslTemplateStore,
} from '@forgeax/engine-render-kernel';

export type ThreeMaterialCompileResult = RK.CompiledWgslSurfaceResult<THREE.Texture>;
export type CompiledKernelSurfacePlan = RK.CompiledKernelSurfacePlan<THREE.Texture>;

type AnyRec = RK.WgslRecord;
type BuilderInst = AnyRec & {
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly updateNodes: readonly AnyRec[];
  readonly updateBeforeNodes: readonly AnyRec[];
  build(): void;
  getBindings(): readonly { name?: string; bindings: readonly RK.WgslBindingLike[] }[];
  getNodeProperties(node: unknown): { outputNode?: unknown } | undefined;
};

export type ThreeWgslHost = AnyRec & {
  vp: [number, number];
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
};

const NODE_LIBRARY = new StandardNodeLibrary();
const DEFAULT_CONTEXT = TSL.context(null);
const WHITE_1X1 = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
const FLOAT_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const AUTHORED_NODE_ROOTS = [
  'colorNode',
  'opacityNode',
  'maskNode',
  'alphaTestNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'aoNode',
  'emissiveNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'clearcoatNormalNode',
  'receivedShadowNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'outputNode',
] as const;

const BRIDGE_TEXTURE_KEYS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'alphaMap',
  'bumpMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'clearcoatNormalMap',
] as const;

const SKIP_BRIDGE_COPY = new Set(['id', 'uuid', 'type', 'isMaterial', 'isNodeMaterial']);

const PROBE_GEOMETRY_ATTRS: readonly (readonly [string, number])[] = [
  ['position', 3],
  ['normal', 3],
  ['tangent', 4],
  ['uv', 2],
  ['uv1', 2],
  ['color', 4],
];

const STANDARD_WGSL_VERTEX_ATTRS = new Set([
  'position',
  'normal',
  'tangent',
  'uv',
  'uv1',
  'uv2',
  'uv3',
  'color',
  'skinIndex',
  'skinWeight',
  'instanceColor',
  'instanceColorNode',
]);

function isInstancedAttr(attr: unknown): boolean {
  return Boolean(
    attr &&
      typeof attr === 'object' &&
      (attr as { isInstancedBufferAttribute?: boolean }).isInstancedBufferAttribute === true,
  );
}

const BUILTIN_SETUP_POSITION_FNS = new Set<unknown>([
  (NodeMaterial.prototype as unknown as AnyRec).setupPosition,
  (MeshBasicNodeMaterial.prototype as unknown as AnyRec).setupPosition,
  (MeshStandardNodeMaterial.prototype as unknown as AnyRec).setupPosition,
  (MeshPhysicalNodeMaterial.prototype as unknown as AnyRec).setupPosition,
]);

function hasCustomSetupPosition(material: AnyRec): boolean {
  return (
    typeof material.setupPosition === 'function' &&
    !BUILTIN_SETUP_POSITION_FNS.has(material.setupPosition)
  );
}

const geometryAttrSigCache = new WeakMap<object, { count: number; sig: string }>();

function computeGeometryAttrSignature(geometry?: AnyRec): string {
  const attrs = geometry?.attributes as Record<string, AnyRec | undefined> | undefined;
  if (!attrs || !geometry) return '';
  let count = 0;
  let anyCustom = false;
  for (const name in attrs) {
    count += 1;
    if (!STANDARD_WGSL_VERTEX_ATTRS.has(name)) anyCustom = true;
  }
  const cached = geometryAttrSigCache.get(geometry);
  if (cached && cached.count === count) return cached.sig;
  if (!anyCustom) {
    geometryAttrSigCache.set(geometry, { count, sig: '' });
    return '';
  }
  const parts: string[] = [];
  for (const name of Object.keys(attrs).sort()) {
    if (STANDARD_WGSL_VERTEX_ATTRS.has(name)) continue;
    const attr = attrs[name];
    if (!attr || typeof attr !== 'object') continue;
    const itemSize = Math.max(1, Math.min(4, Number(attr.itemSize ?? 1) | 0));
    parts.push(`${name}:${itemSize}:${isInstancedAttr(attr) ? 'i' : 'v'}`);
  }
  const sig = parts.join(',');
  geometryAttrSigCache.set(geometry, { count, sig });
  return sig;
}

function createStandardProbeGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  const scratch = new Float32Array(12).fill(0.5);
  for (const [attrName, itemSize] of PROBE_GEOMETRY_ATTRS) {
    geometry.setAttribute(attrName, new THREE.Float32BufferAttribute(scratch, itemSize));
  }
  return geometry;
}

function buildCompileProxyGeometry(sourceGeometry: AnyRec): THREE.BufferGeometry {
  const proxy = createStandardProbeGeometry();
  const attrs = sourceGeometry.attributes as Record<string, AnyRec | undefined> | undefined;
  if (!attrs) return proxy;
  for (const [name, attr] of Object.entries(attrs)) {
    if (STANDARD_WGSL_VERTEX_ATTRS.has(name) || !attr || typeof attr !== 'object') continue;
    const itemSize = Math.max(1, Math.min(4, Number(attr.itemSize ?? 1) | 0));
    const buf = new Float32Array(itemSize);
    proxy.setAttribute(
      name,
      isInstancedAttr(attr)
        ? new THREE.InstancedBufferAttribute(buf, itemSize)
        : new THREE.Float32BufferAttribute(buf, itemSize),
    );
  }
  return proxy;
}

function resolveInlineBuilderAttribute(
  name: string,
  builder: BuilderInst,
): { readonly attr: object; readonly instanced: boolean } | undefined {
  const lists = [
    (builder as { bufferAttributes?: readonly AnyRec[] }).bufferAttributes,
    (builder as { attributes?: readonly AnyRec[] }).attributes,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item?.name !== name) continue;
      const node = item.node as
        | { attribute?: unknown; value?: unknown; instanced?: boolean }
        | undefined;
      const attr = node?.attribute ?? node?.value;
      if (attr && typeof attr === 'object') {
        return { attr, instanced: node?.instanced === true || isInstancedAttr(attr) };
      }
    }
  }
  return undefined;
}

function collectCustomVertexAttributes(
  vertexShader: string,
  geometry: AnyRec | undefined,
  builder: BuilderInst,
): {
  readonly customInstAttrs: readonly RK.WgslCustomAttrSlot[];
  readonly customVertAttrs: readonly RK.WgslCustomAttrSlot[];
} {
  const customInstAttrs: RK.WgslCustomAttrSlot[] = [];
  const customVertAttrs: RK.WgslCustomAttrSlot[] = [];
  const params = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->/.exec(vertexShader)?.[1] ?? '';
  if (!params) return { customInstAttrs, customVertAttrs };
  const geoAttrs = geometry?.attributes as Record<string, AnyRec | undefined> | undefined;
  for (const match of params.matchAll(/@location\(\s*\d+\s*\)\s+(\w+)\s*:\s*([\w<>]+)/g)) {
    const name = match[1] ?? '';
    const wgslType = match[2] ?? 'vec4<f32>';
    if (!name || STANDARD_WGSL_VERTEX_ATTRS.has(name)) continue;
    const geoAttr = geoAttrs?.[name];
    if (geoAttr !== undefined) {
      (isInstancedAttr(geoAttr) ? customInstAttrs : customVertAttrs).push({ name, wgslType });
      continue;
    }
    const inline = resolveInlineBuilderAttribute(name, builder);
    if (inline) {
      (inline.instanced ? customInstAttrs : customVertAttrs).push({
        name,
        wgslType,
        inlineAttribute: inline.attr,
      });
    }
  }
  return { customInstAttrs, customVertAttrs };
}

export function createThreeWgslBuilderHost(
  msaa = false,
  toneMapping?: THREE.ToneMapping,
  colorSpace?: string,
): ThreeWgslHost {
  const vp: [number, number] = [1280, 720];
  const sampleCount = msaa ? 4 : 1;
  const getTextureSampleData = (tex?: { isDepthTexture?: boolean } | null) => ({
    primarySamples: tex?.isDepthTexture ? sampleCount : 1,
    samples: tex?.isDepthTexture ? sampleCount : 1,
  });
  const host: ThreeWgslHost = {
    vp,
    toneMapping: toneMapping ?? THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.0,
    isRenderer: true,
    reversedDepthBuffer: false,
    coordinateSystem: THREE.WebGPUCoordinateSystem,
    outputColorSpace: colorSpace ?? THREE.SRGBColorSpace,
    contextNode: DEFAULT_CONTEXT,
    library: NODE_LIBRARY,
    nodes: { library: NODE_LIBRARY },
    shadowMap: { enabled: false, type: 1 },
    lighting: { enabled: false },
    debug: { diagnostics: { keywords: false } },
    backend: {
      isWebGPUBackend: true,
      compatibilityMode: false,
      device: null,
      utils: { getTextureSampleData },
      capabilities: { getUniformBufferLimit: () => 65536 },
      getMaxAnisotropy: () => 16,
    },
    getPixelRatio: () => 1,
    getOutputBufferType: () => THREE.HalfFloatType,
    hasFeature: () => false,
    hasCompatibility: () => true,
    getContext: () => ({}),
    getDrawingBufferSize: (target: { set(x: number, y: number): unknown }) =>
      target.set(vp[0], vp[1]),
    getViewport: (target: { set(x: number, y: number, w: number, h: number): unknown }) =>
      target.set(0, 0, vp[0], vp[1]),
    getRenderTarget: () => null,
    getCanvasTarget: () => null,
    getMRT: () => null,
    copyFramebufferToTexture: () => null,
  };
  return host;
}

export function createConcreteWgslNodeBuilder(
  object: unknown,
  renderer: unknown,
  scene?: unknown,
): BuilderInst {
  const builder = new WGSLNodeBuilder(
    object as never,
    renderer as never,
  ) as unknown as BuilderInst & {
    generateConst(type: string, value?: unknown): string;
  };
  if (scene !== undefined) builder.scene = scene;
  const baseGenerateConst = builder.generateConst.bind(builder);
  builder.generateConst = (type: string, value?: unknown) => {
    const raw = baseGenerateConst(type, value);
    return type === 'float' && typeof raw === 'string' && FLOAT_LITERAL_RE.test(raw.trim())
      ? `${raw.trim()}f`
      : raw;
  };
  return builder;
}

export const hasAuthoredTslNodes = (material: AnyRec): boolean =>
  AUTHORED_NODE_ROOTS.some((key) => material[key] != null) || hasCustomSetupPosition(material);

const numberOrFallback = (value: unknown, fallback: number): number =>
  typeof value === 'number' ? value : fallback;

const floatNodeSlot = (material: AnyRec, nodeKey: string, propKey: string, fallback: number) =>
  TSL.float(
    (material[nodeKey] ??
      (propKey ? numberOrFallback(material[propKey], fallback) : fallback)) as never,
  );

const colorVec3Node = (value: unknown, fallback: number) =>
  typeof value === 'object' && value !== null && 'r' in value
    ? TSL.vec3((value as THREE.Color).r, (value as THREE.Color).g, (value as THREE.Color).b)
    : TSL.vec3(fallback, fallback, fallback);

function buildOutputStructNode(material: AnyRec, standalone: boolean): unknown {
  const slot = (nodeKey: string, propKey: string, fallback: number) =>
    floatNodeSlot(material, nodeKey, propKey, fallback);
  const opacitySlot = slot('opacityNode', 'opacity', 1);
  const baseRgba =
    material.colorNode != null
      ? TSL.Fn(() => {
          const col4 = TSL.vec4(material.colorNode as never).toVar();
          return TSL.vec4(col4.xyz, col4.w.mul(opacitySlot));
        })()
      : TSL.vec4(colorVec3Node(material.color, 1), opacitySlot);
  const outNode = material.fragmentNode ?? material.outputNode;
  const vertexRgba = material.vertexColors === true ? baseRgba.mul(TSL.vertexColor()) : baseRgba;
  const m1 = outNode != null ? TSL.vec4(outNode as never) : vertexRgba;
  const m0 =
    !standalone && material.normalNode != null
      ? TSL.Fn(() => {
          const normalView = TSL.vec3(material.normalNode as never)
            .normalize()
            .toVar();
          TSL.normalView.assign(normalView);
          return TSL.vec4(TSL.vec4(normalView, 0).mul(TSL.cameraViewMatrix).xyz.normalize(), 0);
        })()
      : TSL.vec4(0, 0, 1, 0);
  const m2 = TSL.vec4(
    slot('roughnessNode', 'roughness', 0.5),
    slot('metalnessNode', 'metalness', 0),
    slot('aoNode', '', 1),
    slot('alphaTestNode', 'alphaTest', 0),
  );
  const emissive =
    !standalone && material.emissiveNode != null
      ? TSL.vec3(material.emissiveNode as never)
      : colorVec3Node(material.emissive, 0);
  const m3 = TSL.vec4(emissive, 1);
  const m4 = TSL.vec4(
    slot('clearcoatNode', 'clearcoat', 0),
    slot('clearcoatRoughnessNode', 'clearcoatRoughness', 0),
    slot('maskNode', '', 1),
    0,
  );
  if (!standalone && material.receivedShadowNode != null) {
    const rs = material.receivedShadowNode;
    const n0 =
      typeof rs === 'function'
        ? TSL.vec3((rs as (v: unknown) => unknown)(TSL.float(0)) as never)
        : TSL.vec3(rs as never);
    const n1 =
      typeof rs === 'function'
        ? TSL.vec3((rs as (v: unknown) => unknown)(TSL.float(1)) as never)
        : n0;
    return TSL.outputStruct(m0, m1, m2, m3, m4, TSL.vec4(n0, 0), TSL.vec4(n1, 0));
  }
  return TSL.outputStruct(m0, m1, m2, m3, m4);
}

function prepareBridgeMaterial(material: AnyRec): {
  readonly standalone: boolean;
  readonly bridge: MeshBasicNodeMaterial;
  readonly hasCustomPosition: boolean;
} {
  const matType = typeof material.type === 'string' ? material.type : 'Material';
  const standalone =
    material.fragmentNode != null ||
    material.outputNode != null ||
    matType === 'NodeMaterial' ||
    matType.includes('Basic');
  const bridge = new MeshBasicNodeMaterial();
  const bridgeRec = bridge as unknown as AnyRec;
  for (const [key, value] of Object.entries(material)) {
    if (
      !key.endsWith('Node') &&
      !SKIP_BRIDGE_COPY.has(key) &&
      value !== undefined &&
      typeof value !== 'function'
    ) {
      bridgeRec[key] = value;
    }
  }
  for (const texKey of BRIDGE_TEXTURE_KEYS) {
    if (bridgeRec[texKey] == null) bridgeRec[texKey] = WHITE_1X1;
  }
  bridgeRec.normalMapType ??= 0;
  if (material.positionNode != null) bridgeRec.positionNode = material.positionNode;
  const hasCustomPosition = hasCustomSetupPosition(material);
  if (hasCustomPosition) {
    const customSetupPos = material.setupPosition as (builder: unknown) => unknown;
    bridgeRec.setupPosition = (builder: unknown) => customSetupPos.call(material, builder);
  }
  bridgeRec.fragmentNode = buildOutputStructNode(material, standalone);
  return { standalone, bridge, hasCustomPosition };
}

const BUILTIN_AST_NODE_TAGS: ReadonlyMap<object, string> = (() => {
  const map = new Map<object, string>();
  const reg = (candidate: unknown, tag: string) => {
    if (candidate && (typeof candidate === 'object' || typeof candidate === 'function')) {
      map.set(candidate as object, tag);
      const inner = (candidate as { node?: unknown }).node;
      if (inner && typeof inner === 'object') map.set(inner, tag);
    }
  };
  reg(TSL.time, 'global:time');
  reg(TSL.deltaTime, 'global:deltaTime');
  reg(TSL.frameId, 'global:frameId');
  reg(screenDPR, 'global:screenDPR');
  reg(TSL.cameraNear, 'global:cameraNear');
  reg(TSL.cameraFar, 'global:cameraFar');
  reg(TSL.cameraProjectionMatrix, 'global:cameraProjectionMatrix');
  reg(TSL.cameraProjectionMatrixInverse, 'global:cameraProjectionMatrixInverse');
  reg(TSL.cameraViewMatrix, 'global:cameraViewMatrix');
  reg(TSL.cameraWorldMatrix, 'global:cameraWorldMatrix');
  reg(TSL.cameraNormalMatrix, 'global:cameraNormalMatrix');
  reg(TSL.modelNormalMatrix, 'model:normalMatrix');
  reg(TSL.modelWorldMatrixInverse, 'model:worldMatrixInverse');
  return map;
})();

function matchViewportOutputUniform(node: unknown, builder: BuilderInst): string | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (node === builder.getNodeProperties(screenSize)?.outputNode) return 'screenSize';
  if (node === builder.getNodeProperties(viewport)?.outputNode) return 'viewport';
  for (const u of builder.updateNodes ?? []) {
    if (u.isViewportNode === true && builder.getNodeProperties(u)?.outputNode === node) {
      if (u.scope === 'size') return 'screenSize';
      if (u.scope === 'viewport') return 'viewport';
    }
  }
  return undefined;
}

function classifyGlobalUniform(item: AnyRec, builder: BuilderInst): string | undefined {
  const node = (item.node ?? (item.nodeUniform as { node?: unknown } | undefined)?.node) as unknown;
  const tag = node && typeof node === 'object' ? BUILTIN_AST_NODE_TAGS.get(node) : undefined;
  if (tag?.startsWith('global:')) return tag.slice(7);
  if (typeof item.name === 'string' && item.name in RK.WGSL_GLOBAL_VIEW_EXPRS) return item.name;
  return matchViewportOutputUniform(node, builder);
}

function recordMaterialReferenceNode(
  updateNode: AnyRec,
  material: AnyRec,
  bridge: unknown,
  matRefs: Map<object, RK.WgslMaterialRef>,
  salts: string[],
): boolean {
  if (
    typeof updateNode.node !== 'object' ||
    updateNode.node === null ||
    matRefs.has(updateNode.node)
  ) {
    return false;
  }
  const explicitRaw = updateNode.material;
  const explicitMat =
    typeof explicitRaw === 'object' &&
    explicitRaw !== null &&
    explicitRaw !== bridge &&
    explicitRaw !== material
      ? (explicitRaw as AnyRec)
      : undefined;
  const prop = String(updateNode.property ?? '');
  const props =
    Array.isArray(updateNode.properties) && updateNode.properties.length > 1
      ? (updateNode.properties as readonly string[])
      : undefined;
  matRefs.set(updateNode.node, { prop, ...(props ? { props } : {}), explicitMat });
  salts.push(`mr:${prop}:${Boolean(explicitMat)}`);
  return Boolean(explicitMat);
}

function isObjectReferenceUpdateNode(updateNode: AnyRec): boolean {
  if (updateNode.isReferenceNode === true || updateNode.isReferenceBaseNode === true) return true;
  const ctorType = Object.getPrototypeOf(updateNode)?.constructor?.type;
  return ctorType === 'ReferenceNode' || ctorType === 'ReferenceBaseNode';
}

function recordObjectReferenceNode(
  updateNode: AnyRec,
  matRefs: Map<object, RK.WgslMaterialRef>,
  salts: string[],
): void {
  const target = (updateNode.object ?? updateNode.reference) as AnyRec | null | undefined;
  if (
    typeof updateNode.node !== 'object' ||
    updateNode.node === null ||
    matRefs.has(updateNode.node) ||
    !target ||
    typeof target !== 'object' ||
    updateNode.count != null
  ) {
    return;
  }
  const prop = String(updateNode.property ?? '');
  const props =
    Array.isArray(updateNode.properties) && updateNode.properties.length > 1
      ? (updateNode.properties as readonly string[])
      : undefined;
  matRefs.set(updateNode.node, {
    prop,
    ...(props ? { props } : {}),
    explicitMat: target,
  });
  salts.push(`or:${prop}`);
}

function collectBuilderMaterialRefs(builder: BuilderInst, material: AnyRec, bridge: unknown) {
  const matRefs = new Map<object, RK.WgslMaterialRef>();
  const modelScopes = new Map<object, string>();
  const salts: string[] = [];
  let hasExtRef = false;
  for (const list of [builder.updateNodes, builder.updateBeforeNodes]) {
    if (!list) continue;
    for (const updateNode of list) {
      if (updateNode.isMaterialReferenceNode === true) {
        if (recordMaterialReferenceNode(updateNode, material, bridge, matRefs, salts)) {
          hasExtRef = true;
        }
      } else if ((updateNode.node ?? updateNode) === (TSL.modelNormalMatrix as unknown)) {
        modelScopes.set((updateNode.node ?? updateNode) as object, 'normalMatrix');
      } else if ((updateNode.node ?? updateNode) === (TSL.modelWorldMatrixInverse as unknown)) {
        modelScopes.set((updateNode.node ?? updateNode) as object, 'worldMatrixInverse');
      } else if (
        typeof updateNode.scope === 'string' &&
        typeof updateNode.uniformNode === 'object' &&
        updateNode.uniformNode !== null
      ) {
        modelScopes.set(updateNode.uniformNode, updateNode.scope);
      } else if (isObjectReferenceUpdateNode(updateNode)) {
        hasExtRef = true;
        recordObjectReferenceNode(updateNode, matRefs, salts);
      }
    }
  }
  return { matRefs, modelScopes, refSalt: salts.join('|'), hasExtRef };
}

function snapshotWgslBuilder(
  builder: BuilderInst,
  material: AnyRec,
  bridge: unknown,
  hasCustomPosition: boolean,
  geometry?: AnyRec,
): RK.WgslBuilderSnapshot {
  const refs = collectBuilderMaterialRefs(builder, material, bridge);
  const globals: string[] = [];
  const global4BglLoads: string[] = [];
  const objectUniformItems: AnyRec[] = [];
  const seenUniforms = new Set<string>();
  const rawTextures = new Map<string, RK.WgslBindingLike>();
  for (const group of builder.getBindings()) {
    const groupVar = typeof group.name === 'string' && group.name ? group.name : 'object';
    const isGlobalGroup = groupVar === 'render' || groupVar === 'frame';
    for (const binding of group.bindings) {
      if (Array.isArray(binding.uniforms)) {
        for (const uniform of binding.uniforms as AnyRec[]) {
          const name = typeof uniform.name === 'string' ? uniform.name : '';
          const dedupKey = `${groupVar}:${name}`;
          if (!name || seenUniforms.has(dedupKey)) continue;
          seenUniforms.add(dedupKey);
          const globalKind = isGlobalGroup ? classifyGlobalUniform(uniform, builder) : undefined;
          if (globalKind !== undefined) {
            if (!globals.includes(globalKind)) globals.push(globalKind);
            const expr = RK.WGSL_GLOBAL_VIEW_EXPRS[globalKind] ?? RK.WGSL_GLOBAL_VIEW_EXPRS.time;
            global4BglLoads.push(`  ${groupVar}.${name} = ${expr};`);
          } else {
            objectUniformItems.push(
              groupVar === 'object' ? uniform : { ...uniform, structVar: groupVar },
            );
          }
        }
      } else if (binding.name && (binding.isSampledTexture || binding.texture !== undefined)) {
        rawTextures.set(binding.name, binding);
      }
    }
  }
  return {
    vertexShader: builder.vertexShader,
    fragmentShader: builder.fragmentShader,
    globals,
    global4BglLoads,
    rawTextures,
    objectUniformItems,
    hasCustomPosition,
    ...collectCustomVertexAttributes(builder.vertexShader, geometry, builder),
    ...refs,
  };
}

function isStandaloneNodeMaterial(material: AnyRec, matType: string): boolean {
  return (
    material.fragmentNode != null ||
    material.outputNode != null ||
    matType === 'NodeMaterial' ||
    matType.includes('Basic')
  );
}

function resolveDefaultTslTemplateStore(): RK.WgslTemplateStore | undefined {
  const hostStore = (globalThis as { __FORGEAX_TSL_TEMPLATE_STORE__?: RK.WgslTemplateStore })
    .__FORGEAX_TSL_TEMPLATE_STORE__;
  if (hostStore && typeof hostStore.load === 'function' && typeof hostStore.save === 'function') {
    return hostStore;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return undefined;
  }
  try {
    const storage = (globalThis as { localStorage?: Storage | null }).localStorage;
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      const storageKey = `__forgeax_tsl_templates_v${RK.TSL_TEMPLATE_DISK_CACHE_VERSION}__`;
      storage.getItem(storageKey);
      return {
        load: () => {
          try {
            return storage.getItem(storageKey);
          } catch {
            return null;
          }
        },
        save: (payload: string) => {
          try {
            storage.setItem(storageKey, payload);
          } catch {}
        },
      };
    }
  } catch {}
  return undefined;
}

function resolvePersistedBundleShaderKey(
  key: string,
  bundle: RK.PersistedWgslSurfaceBundle,
): string | undefined {
  return bundle.shaderKey ?? (key.startsWith('tsl-ast-') ? undefined : key);
}

function hasPersistedAstTemplate(bundle: RK.PersistedWgslSurfaceBundle): boolean {
  return Boolean(
    bundle.shaderKey && Array.isArray(bundle.textureSpecs) && Array.isArray(bundle.readerSpecs),
  );
}

function hydratePersistedBundlePayload(
  raw: string | null | undefined,
  target: Map<string, RK.PersistedWgslSurfaceBundle>,
  maxEntries: number,
): number {
  if (!raw) return 0;
  let added = 0;
  try {
    const parsed = JSON.parse(raw) as {
      v?: number;
      kernelShaderHash?: string;
      entries?: Record<string, RK.PersistedWgslSurfaceBundle>;
    };
    const validHash =
      !parsed.kernelShaderHash || parsed.kernelShaderHash === RK.TSL_TEMPLATE_CACHE_HASH;
    if (parsed?.v === RK.TSL_TEMPLATE_DISK_CACHE_VERSION && validHash && parsed.entries) {
      for (const [key, bundle] of Object.entries(parsed.entries)) {
        if (target.size >= maxEntries && !target.has(key)) break;
        if (bundle.fnVerifiedPure === true && Array.isArray(bundle.fnHashes)) {
          RK.markVerifiedPureWgslTemplateFnHashes(bundle.fnHashes);
        }
        const shaderKey = resolvePersistedBundleShaderKey(key, bundle);
        const normalized = shaderKey && !bundle.shaderKey ? { ...bundle, shaderKey } : bundle;
        target.set(key, RK.compactPersistedWgslBundle(normalized));
        added += 1;
      }
    }
  } catch {}
  return added;
}

function tryCompileNonTslMaterial(
  material: AnyRec,
  matType: string,
): ThreeMaterialCompileResult | undefined {
  if (RK.isWgslShaderMaterialRecord(material)) {
    return RK.compileWgslShaderMaterialSurface<THREE.Texture>(material);
  }
  if (!hasAuthoredTslNodes(material)) {
    return {
      mode: 'builtin-standard',
      cacheKey: `builtin:${matType}`,
      ...RK.EMPTY_COMPILED_WGSL_SURFACE_RESULT,
    };
  }
  return undefined;
}

export class ForgeaxWGSLNodeBuilder {
  private readonly host = createThreeWgslBuilderHost();
  private readonly memoryCache = new Map<
    string,
    { readonly result: ThreeMaterialCompileResult; readonly roots: readonly unknown[] | undefined }
  >();
  private readonly bundleCache = new Map<string, RK.PersistedWgslSurfaceBundle>();
  private readonly seedCache = new Map<string, RK.PersistedWgslSurfaceBundle>();
  private readonly diskCache = new Map<string, RK.PersistedWgslSurfaceBundle>();
  private hydratedBundlesMemo: readonly RK.PersistedWgslSurfaceBundle[] | undefined;
  private readonly hydrationListeners = new Set<() => void>();
  private store: RK.WgslTemplateStore | undefined;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private nodeBuilderBuilds = 0;
  private readonly proxyGeometryCache = new Map<string, THREE.BufferGeometry>();
  private readonly defaultProbeGeometry = createStandardProbeGeometry();
  private readonly probeScene = new THREE.Scene();
  private readonly probeCamera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  private readonly probeMesh: THREE.Mesh;

  constructor(
    store?: RK.WgslTemplateStore,
    private readonly maxCacheEntries = 4096,
  ) {
    const initialStore = store ?? resolveDefaultTslTemplateStore();
    if (initialStore) this.setCacheStore(initialStore);
    this.probeMesh = new THREE.Mesh(this.defaultProbeGeometry, new MeshBasicNodeMaterial());
    this.probeScene.add(this.probeMesh);
  }

  private cancelScheduledFlush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private scheduleFlush(): void {
    if (!this.store || this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushCache();
    }, 1500);
    (this.flushTimer as { unref?: () => void })?.unref?.();
  }

  private resolveProxyGeometry(attrSig: string, geometry?: AnyRec): THREE.BufferGeometry {
    if (!attrSig || !geometry) return this.defaultProbeGeometry;
    const cached = this.proxyGeometryCache.get(attrSig);
    if (cached) return cached;
    if (this.proxyGeometryCache.size >= 64) {
      const oldest = this.proxyGeometryCache.keys().next().value;
      if (oldest !== undefined) {
        this.proxyGeometryCache.get(oldest)?.dispose();
        this.proxyGeometryCache.delete(oldest);
      }
    }
    const created = buildCompileProxyGeometry(geometry);
    this.proxyGeometryCache.set(attrSig, created);
    return created;
  }

  private cacheMemoryResult(
    cacheSlot: string,
    material: AnyRec,
    captureRoots: boolean,
    result: ThreeMaterialCompileResult,
  ): void {
    if (this.memoryCache.has(cacheSlot)) {
      this.memoryCache.delete(cacheSlot);
    } else if (this.memoryCache.size >= this.maxCacheEntries) {
      this.memoryCache.delete(this.memoryCache.keys().next().value ?? '');
    }
    this.memoryCache.set(cacheSlot, {
      result,
      roots: captureRoots ? RK.captureMaterialTslRootSnapshot(material) : undefined,
    });
  }

  private storeBundleInMemory(key: string, bundle: RK.PersistedWgslSurfaceBundle): void {
    if (!this.bundleCache.has(key) && this.bundleCache.size >= this.maxCacheEntries) {
      this.bundleCache.delete(this.bundleCache.keys().next().value ?? '');
    }
    this.bundleCache.set(key, bundle);
  }

  get cacheSize(): number {
    return this.memoryCache.size;
  }

  get wgslBuildCount(): number {
    return this.nodeBuilderBuilds;
  }

  onTemplatesHydrated(listener: () => void): () => void {
    this.hydrationListeners.add(listener);
    return () => {
      this.hydrationListeners.delete(listener);
    };
  }

  private collectHydratedMapEntries(
    source: ReadonlyMap<string, RK.PersistedWgslSurfaceBundle>,
    byShaderKey: Map<string, RK.PersistedWgslSurfaceBundle>,
  ): void {
    for (const [key, bundle] of source) {
      const shaderKey = resolvePersistedBundleShaderKey(key, bundle);
      if (shaderKey) {
        byShaderKey.set(shaderKey, bundle.shaderKey ? bundle : { ...bundle, shaderKey });
      }
    }
  }

  getHydratedPersistedBundles(): readonly RK.PersistedWgslSurfaceBundle[] {
    if (this.hydratedBundlesMemo) return this.hydratedBundlesMemo;
    if (this.seedCache.size === 0 && this.diskCache.size === 0) return [];
    const byShaderKey = new Map<string, RK.PersistedWgslSurfaceBundle>();
    this.collectHydratedMapEntries(this.seedCache, byShaderKey);
    this.collectHydratedMapEntries(this.diskCache, byShaderKey);
    const resolved = Array.from(byShaderKey.values());
    this.hydratedBundlesMemo = resolved;
    return resolved;
  }

  hydratePersistedTemplates(raw: string | null | undefined, readOnlySeed = false): number {
    const added = hydratePersistedBundlePayload(
      raw,
      readOnlySeed ? this.seedCache : this.diskCache,
      this.maxCacheEntries,
    );
    if (added > 0) {
      this.hydratedBundlesMemo = undefined;
      for (const listener of this.hydrationListeners) listener();
    }
    return added;
  }

  setCacheStore(store?: RK.WgslTemplateStore): void {
    this.cancelScheduledFlush();
    this.store = store;
    this.seedCache.clear();
    this.diskCache.clear();
    this.hydratedBundlesMemo = undefined;
    this.dirty = false;
    if (!store) return;
    let added = 0;
    if (typeof store.loadReadOnlySeed === 'function') {
      try {
        added += hydratePersistedBundlePayload(
          store.loadReadOnlySeed(),
          this.seedCache,
          this.maxCacheEntries,
        );
      } catch {}
    }
    try {
      added += hydratePersistedBundlePayload(store.load(), this.diskCache, this.maxCacheEntries);
    } catch {}
    if (added > 0) {
      this.hydratedBundlesMemo = undefined;
      for (const listener of this.hydrationListeners) listener();
    }
  }

  flushCache(): boolean {
    this.cancelScheduledFlush();
    if (!this.dirty || !this.store) return false;
    try {
      this.store.save(
        JSON.stringify({
          v: RK.TSL_TEMPLATE_DISK_CACHE_VERSION,
          kernelShaderHash: RK.TSL_TEMPLATE_CACHE_HASH,
          entries: Object.fromEntries(this.diskCache),
        }),
      );
    } catch {
      return false;
    }
    this.dirty = false;
    return true;
  }

  clearCache(): void {
    this.cancelScheduledFlush();
    this.memoryCache.clear();
    this.bundleCache.clear();
    this.seedCache.clear();
    this.diskCache.clear();
    this.hydratedBundlesMemo = undefined;
    for (const geo of this.proxyGeometryCache.values()) geo.dispose();
    this.proxyGeometryCache.clear();
    this.dirty = false;
  }

  private tryCompileFromPersistedTemplate(
    material: AnyRec,
    astWalk: RK.WgslAstTemplateWalk,
    uuidKey: string,
    hostWgsl: string,
  ): ThreeMaterialCompileResult | undefined {
    const memBundle = this.bundleCache.get(astWalk.memoryKey);
    if (!memBundle && astWalk.hasUnverifiedDuplicateFn) return undefined;
    const rawBundle =
      memBundle ??
      (astWalk.diskKey
        ? (this.diskCache.get(astWalk.diskKey) ?? this.seedCache.get(astWalk.diskKey))
        : undefined);
    if (!rawBundle) return undefined;
    const expanded = RK.expandPersistedWgslBundle(rawBundle);
    const result = RK.instantiateCompiledWgslFromTemplate<THREE.Texture>(
      expanded,
      material,
      astWalk,
      hostWgsl,
    );
    if (!result) return undefined;
    this.storeBundleInMemory(astWalk.memoryKey, expanded);
    this.cacheMemoryResult(uuidKey || astWalk.memoryKey, material, Boolean(uuidKey), result);
    return result;
  }

  compileMaterial(
    material: AnyRec,
    geometryOrHostWgsl?: AnyRec | string,
    maybeHostWgsl?: string,
  ): ThreeMaterialCompileResult {
    const geometry = typeof geometryOrHostWgsl === 'object' ? geometryOrHostWgsl : undefined;
    const hostWgsl =
      typeof geometryOrHostWgsl === 'string'
        ? geometryOrHostWgsl
        : (maybeHostWgsl ?? RK.SURFACE_HOST_WGSL);
    const matType = typeof material.type === 'string' ? material.type : 'Material';
    const nonTsl = tryCompileNonTslMaterial(material, matType);
    if (nonTsl) return nonTsl;
    const version = numberOrFallback(material.version, 0);
    const attrSig = computeGeometryAttrSignature(geometry);
    const surfBits =
      (material.transparent === true ? 1 : 0) |
      (numberOrFallback(material.alphaTest, 0) > 0 ? 2 : 0) |
      (material.alphaHash === true ? 4 : 0) |
      (material.alphaMap != null ? 8 : 0);
    const uuidKey =
      typeof material.uuid === 'string' && material.uuid
        ? `${material.uuid}@v${version}:${surfBits}${attrSig ? `#${attrSig}` : ''}`
        : '';
    if (uuidKey) {
      const hit = this.memoryCache.get(uuidKey);
      if (hit && RK.doesMaterialTslRootSnapshotMatch(material, hit.roots)) {
        return hit.result;
      }
    }
    const astWalk = RK.walkWgslMaterialAstTemplate(
      material,
      attrSig,
      isStandaloneNodeMaterial(material, matType),
      hasCustomSetupPosition(material),
      hostWgsl === RK.SURFACE_HOST_WGSL,
      BUILTIN_AST_NODE_TAGS,
    );
    if (astWalk) {
      const fromTemplate = this.tryCompileFromPersistedTemplate(
        material,
        astWalk,
        uuidKey,
        hostWgsl,
      );
      if (fromTemplate) return fromTemplate;
    }
    const { standalone, bridge, hasCustomPosition } = prepareBridgeMaterial(material);
    this.probeMesh.material = bridge;
    this.probeMesh.geometry = this.resolveProxyGeometry(attrSig, geometry);
    let snapshot: RK.WgslBuilderSnapshot;
    try {
      const builder = createConcreteWgslNodeBuilder(this.probeMesh, this.host, this.probeScene);
      builder.camera = this.probeCamera;
      this.nodeBuilderBuilds += 1;
      builder.build();
      snapshot = snapshotWgslBuilder(builder, material, bridge, hasCustomPosition, geometry);
    } finally {
      this.probeMesh.geometry = this.defaultProbeGeometry;
    }
    const stageState = RK.buildWgslSurfaceStageState<THREE.Texture>(snapshot, material, standalone);
    if (!uuidKey) {
      const hit = this.memoryCache.get(stageState.key);
      if (hit) return hit.result;
    }
    return this.finalizeCompiledMaterial(
      material,
      snapshot,
      stageState,
      uuidKey,
      hostWgsl,
      attrSig,
      astWalk,
    );
  }

  private finalizeCompiledMaterial(
    material: AnyRec,
    snapshot: RK.WgslBuilderSnapshot,
    stageState: RK.WgslSurfaceStageState<THREE.Texture>,
    uuidKey: string,
    hostWgsl: string,
    attrSig: string,
    astWalk?: RK.WgslAstTemplateWalk,
  ): ThreeMaterialCompileResult {
    const hasInlineAttr = Boolean(
      snapshot.customInstAttrs?.some((s) => s.inlineAttribute !== undefined) ||
        snapshot.customVertAttrs?.some((s) => s.inlineAttribute !== undefined),
    );
    const canPersist = !snapshot.hasExtRef && !hasInlineAttr;
    const impureDiskCollision = this.reconcileDiskFnPurity(
      stageState.semanticKey,
      stageState.key,
      astWalk,
    );
    const cachedRaw =
      this.bundleCache.get(stageState.key) ??
      (canPersist
        ? (this.diskCache.get(stageState.key) ?? this.seedCache.get(stageState.key))
        : undefined);
    let bundle = cachedRaw ? RK.expandPersistedWgslBundle(cachedRaw) : undefined;
    if (!bundle) {
      const rawBundle = RK.assembleWgslSurfaceBundle(stageState);
      bundle =
        canPersist && astWalk
          ? (RK.attachPersistedWgslTemplate(rawBundle, stageState, attrSig, astWalk) ?? rawBundle)
          : rawBundle;
      this.storeBundleInMemory(stageState.key, bundle);
    }
    if (hasPersistedAstTemplate(bundle) && astWalk) {
      this.storeBundleInMemory(astWalk.memoryKey, bundle);
    }
    const result = RK.buildCompiledWgslSurfaceResult<THREE.Texture>(stageState, bundle, hostWgsl);
    this.cacheMemoryResult(uuidKey || stageState.key, material, Boolean(uuidKey), result);
    if (canPersist && !impureDiskCollision) {
      this.persistBundleToDiskCache(bundle, stageState.key, astWalk);
    }
    return result;
  }

  private reconcileDiskFnPurity(
    semanticKey: string,
    stageKey: string,
    astWalk?: RK.WgslAstTemplateWalk,
  ): boolean {
    if (!astWalk?.diskKey) return false;
    const existingDisk = this.diskCache.get(astWalk.diskKey) ?? this.seedCache.get(astWalk.diskKey);
    if (!existingDisk?.shaderKey) return false;
    const expectedSemantic = existingDisk.semanticKey ?? existingDisk.shaderKey;
    const actualSemantic = existingDisk.semanticKey ? semanticKey : stageKey;
    if (expectedSemantic !== actualSemantic) {
      RK.taintWgslTemplateFnHashes(astWalk.fnHashes);
      if (this.diskCache.delete(astWalk.diskKey)) {
        this.hydratedBundlesMemo = undefined;
        this.dirty = true;
        this.scheduleFlush();
      }
      return true;
    }
    if (astWalk.fnHashes.length > 0) {
      RK.markVerifiedPureWgslTemplateFnHashes(astWalk.fnHashes);
      if (existingDisk.fnVerifiedPure !== true && this.diskCache.has(astWalk.diskKey)) {
        this.diskCache.set(astWalk.diskKey, { ...existingDisk, fnVerifiedPure: true });
        this.hydratedBundlesMemo = undefined;
        this.dirty = true;
        this.scheduleFlush();
      }
    }
    return false;
  }

  private persistBundleToDiskCache(
    bundle: RK.PersistedWgslSurfaceBundle,
    stageKey: string,
    astWalk?: RK.WgslAstTemplateWalk,
  ): void {
    if (astWalk?.fnHashes.some((h) => RK.isTaintedWgslTemplateFnHash(h))) return;
    const persistKey =
      hasPersistedAstTemplate(bundle) && astWalk?.diskKey ? astWalk.diskKey : stageKey;
    if (this.diskCache.has(persistKey) || this.seedCache.has(persistKey)) return;
    if (this.diskCache.size >= this.maxCacheEntries) {
      this.diskCache.delete(this.diskCache.keys().next().value ?? '');
    }
    this.diskCache.set(persistKey, RK.compactPersistedWgslBundle(bundle));
    this.hydratedBundlesMemo = undefined;
    this.dirty = true;
    this.scheduleFlush();
  }
}
