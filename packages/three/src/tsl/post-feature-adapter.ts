/** PostFeatureAdapter — Adapts Three.js r187 `PostProcessing` / `RenderPipeline` graphs into Kernel & RenderPath post features. */
import * as RK from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import StackNode from 'three/src/nodes/core/StackNode.js';
import { getCurrentStack, setCurrentStack } from 'three/src/nodes/tsl/TSLCore.js';
import QuadMesh from 'three/src/renderers/common/QuadMesh.js';
import * as THREE from 'three/src/Three.Core.js';
import * as TSL from 'three/src/Three.TSL.js';
import * as Builder from './forgeax-wgsl-node-builder.js';

export {
  type CompiledPostBloomConfig as TslPostBloomConfig,
  type CompiledPostTextureSource,
  type KernelPostFeatureOptions,
  TSL_POST_FEATURE_NAME,
} from '@forgeax/engine-render-kernel';

export type TslPostTextureSource = RK.CompiledPostTextureSource<THREE.Texture>;
export type PostFeatureAdapterOptions = RK.KernelPostFeatureOptions<THREE.Texture>;

interface PostGraphCompileOptions {
  readonly outputColorTransform?: boolean;
  readonly toneMapping?: THREE.ToneMapping;
  readonly msaaDepth?: boolean;
}

interface PostStageFrameHost {
  readonly frame: NodeFrame;
  readonly updateNodes: readonly Builder.AnyRec[];
  readonly updateBeforeNodes: readonly Builder.AnyRec[];
}

const nodeTypeName = (node: Builder.AnyRec): string =>
  (node.constructor as { type?: string; name?: string } | undefined)?.type ??
  (node.constructor as { name?: string } | undefined)?.name ??
  String(node.type ?? '');

const isSafeFrameUpdateNode = (node: Builder.AnyRec): boolean =>
  !node.isPassNode && !node.isRTTNode && !/^(?:GTAO|Bloom|Pass|RTT)Node$/.test(nodeTypeName(node));

export function updateWgslFrame(
  stage: PostStageFrameHost,
  camera?: THREE.Camera,
  passWidth?: number,
  passHeight?: number,
): void {
  if (camera !== undefined) stage.frame.camera = camera as never;
  stage.frame.frameId += 1;
  stage.frame.renderId += 1;
  for (const node of stage.updateBeforeNodes) {
    const texNode = node.textureNode as
      | (Builder.AnyRec & { setSize?(width: number, height: number): void })
      | undefined;
    if (passWidth && passHeight && texNode?.isRTTNode === true) {
      texNode.setSize?.(passWidth, passHeight);
    } else if (
      passWidth &&
      passHeight &&
      (texNode?.isPassTextureNode || texNode?.isPassMultipleTextureNode)
    ) {
      const image = { width: passWidth, height: passHeight };
      if (texNode.value && typeof texNode.value === 'object') {
        (texNode.value as Builder.AnyRec).image = image;
      } else if (!texNode.isPassMultipleTextureNode) {
        texNode.value = { image };
      }
    }
    stage.frame.updateBeforeNode(node as never);
  }
  for (const node of stage.updateNodes) {
    stage.frame.updateNode(node as never);
  }
}

const readFiniteNumber = (value: unknown, fallback: number): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const inner =
    typeof value === 'object' && value !== null ? (value as { value?: unknown }).value : undefined;
  return typeof inner === 'number' && Number.isFinite(inner) ? inner : fallback;
};

const readResolutionScale = (node: Builder.AnyRec): number =>
  readFiniteNumber(
    typeof node.getResolutionScale === 'function'
      ? (node.getResolutionScale as () => number)()
      : node.resolutionScale,
    1,
  );

function expandShaderCallNode(node: Builder.AnyRec): unknown[] {
  const jsFunc = (node.shaderNode as { jsFunc?: (...args: unknown[]) => unknown } | undefined)
    ?.jsFunc;
  if (typeof jsFunc !== 'function') return [];
  const previousStack = getCurrentStack();
  setCurrentStack(new StackNode());
  try {
    const rawInputs = node.rawInputs;
    const output = jsFunc(
      ...(Array.isArray(rawInputs) ? rawInputs : rawInputs != null ? [rawInputs] : []),
    );
    return output != null ? [output] : [];
  } catch {
    return [];
  } finally {
    setCurrentStack(previousStack);
  }
}

interface PostGraphWalkState {
  hasRenderOutput: boolean;
  fxaa: boolean;
  passes: Builder.AnyRec[];
  effects: Builder.AnyRec[];
  passTextures: Set<Builder.AnyRec>;
  visited: Set<object>;
}

const pushUnique = (items: Builder.AnyRec[], candidate: Builder.AnyRec): void => {
  if (!items.includes(candidate)) items.push(candidate);
};

const classifyEffectNode = (obj: Builder.AnyRec): 'gtao' | 'bloom' | 'rtt' | 'aa' | '' => {
  const typeName = nodeTypeName(obj);
  if (obj.isGTAONode === true || typeName === 'GTAONode') return 'gtao';
  if (obj.isBloomNode === true || typeName === 'BloomNode') return 'bloom';
  if (obj.isRTTNode === true || typeName === 'RTTNode') return 'rtt';
  if (obj.isFXAANode || obj.isSMAANode || typeName === 'FXAANode' || typeName === 'SMAANode')
    return 'aa';
  return '';
};

const EFFECT_CHILD_KEYS: Readonly<Record<string, readonly string[]>> = {
  gtao: ['depthNode', 'normalNode'],
  bloom: ['inputNode'],
  aa: ['textureNode', 'node'],
  rtt: ['node'],
};

function visitEffectNode(obj: Builder.AnyRec, state: PostGraphWalkState): boolean {
  const kind = classifyEffectNode(obj);
  const childKeys = EFFECT_CHILD_KEYS[kind];
  if (!childKeys) return false;
  if (kind === 'aa') state.fxaa = true;
  for (const key of childKeys) visitPostGraphNode(obj[key], state);
  pushUnique(state.effects, obj);
  return true;
}

function visitObjectChildren(obj: Builder.AnyRec, state: PostGraphWalkState): void {
  for (const key of Object.keys(obj)) {
    if (key === 'parents' || key === 'stackTrace' || key[0] === '_') continue;
    const child = obj[key];
    if (Array.isArray(child)) {
      for (const entry of child) visitPostGraphNode(entry, state);
    } else {
      visitPostGraphNode(child, state);
    }
  }
}

function visitPostGraphNode(candidate: unknown, state: PostGraphWalkState): void {
  if (typeof candidate !== 'object' || candidate === null || state.visited.has(candidate)) return;
  const obj = candidate as Builder.AnyRec;
  if (obj.isScene || obj.isCamera || obj.isTexture) return;
  state.visited.add(obj);
  if (obj.isPassNode === true && obj.scene && obj.camera) {
    pushUnique(state.passes, obj);
    return;
  }
  if (visitEffectNode(obj, state)) return;
  if (obj.isShaderCallNodeInternal === true) {
    for (const expanded of expandShaderCallNode(obj)) visitPostGraphNode(expanded, state);
  }
  visitObjectChildren(obj, state);
  if (nodeTypeName(obj) === 'RenderOutputNode') state.hasRenderOutput = true;
  if (
    obj.passNode &&
    (obj.isPassTextureNode || obj.isPassMultipleTextureNode || nodeTypeName(obj).startsWith('Pass'))
  ) {
    state.passTextures.add(obj);
  }
}

function discoverPostGraphNodes(outputNode: unknown) {
  const state: PostGraphWalkState = {
    hasRenderOutput: false,
    fxaa: false,
    passes: [],
    effects: [],
    passTextures: new Set(),
    visited: new Set(),
  };
  visitPostGraphNode(outputNode, state);
  const primaryPass =
    state.passes.find((pass) => readResolutionScale(pass) >= 1) ?? state.passes[0];
  const isolatedRaw = state.passes.filter((pass) => pass !== primaryPass);
  const isolatedScenePasses = isolatedRaw.map((pass, index) => ({
    index,
    scene: pass.scene as THREE.Object3D,
    camera: pass.camera as THREE.Camera,
    scale: readResolutionScale(pass),
  }));
  return { ...state, primaryPass, isolatedRaw, isolatedScenePasses };
}

function buildBuiltinEffectFn(
  tex: THREE.Texture,
  mode: 'ao' | 'bloom' | 'aa',
  strength = 1,
  radius = 0.5,
  threshold = 0,
): unknown {
  const step = Math.max(0.0015, radius * 0.008);
  if (mode === 'aa') {
    return TSL.Fn(() => {
      const sampleAt = (dx: number, dy: number) =>
        TSL.texture(tex, TSL.screenUV.add(TSL.vec2(dx, dy)));
      const center = sampleAt(0, 0);
      const neighbors = sampleAt(0, -step)
        .rgb.add(sampleAt(0, step).rgb)
        .add(sampleAt(-step, 0).rgb)
        .add(sampleAt(step, 0).rgb);
      return TSL.vec4(center.rgb.mul(0.5).add(neighbors.mul(0.125)), center.a);
    })();
  }
  if (mode === 'ao') {
    return TSL.Fn(() => {
      const depthAt = (dx: number, dy: number) =>
        TSL.float(TSL.texture(tex, TSL.screenUV.add(TSL.vec2(dx, dy))).r);
      const d0 = depthAt(0, 0);
      const r1 = Math.max(0.03, radius * 0.05);
      const r2 = r1 * 2;
      const invDepth = TSL.float(1.0).sub(d0).max(1e-4);
      const lap1 = d0
        .sub(depthAt(-r1, 0).add(depthAt(r1, 0)).add(depthAt(0, -r1)).add(depthAt(0, r1)).mul(0.25))
        .max(0.0);
      const lap2 = d0
        .sub(depthAt(-r2, 0).add(depthAt(r2, 0)).add(depthAt(0, -r2)).add(depthAt(0, r2)).mul(0.25))
        .max(0.0);
      const occ = lap1
        .add(lap2.mul(0.7))
        .div(invDepth)
        .mul(strength * 14.0)
        .oneMinus()
        .clamp();
      return TSL.vec4(occ, occ, occ, 1.0);
    })();
  }
  return TSL.Fn(() => {
    const center = TSL.texture(tex, TSL.screenUV);
    const neighbors = TSL.texture(tex, TSL.screenUV.add(TSL.vec2(0, -step)))
      .rgb.add(TSL.texture(tex, TSL.screenUV.add(TSL.vec2(0, step))).rgb)
      .add(TSL.texture(tex, TSL.screenUV.add(TSL.vec2(-step, 0))).rgb)
      .add(TSL.texture(tex, TSL.screenUV.add(TSL.vec2(step, 0))).rgb);
    const blurred = center.rgb.mul(0.4).add(neighbors.mul(0.15));
    const luma = blurred.dot(TSL.vec3(0.2126, 0.7152, 0.0722));
    const weight = luma.sub(threshold).max(0.0).div(luma.max(1e-4));
    return TSL.vec4(blurred.mul(weight).mul(strength), 1.0);
  })();
}

function createStageCompileEnv(
  scene: THREE.Object3D,
  camera: THREE.Camera,
  opts?: PostGraphCompileOptions,
) {
  const sentinelMap = new Map<THREE.Texture, TslPostTextureSource>();
  const aaOutputs = new Map<Builder.AnyRec, Builder.AnyRec>();
  const restores: { target: Builder.AnyRec; key: string; prev: unknown }[] = [];
  const msaaDepth = opts?.msaaDepth === true;
  const colorTransform = opts?.outputColorTransform ?? true;
  const toneMapping = opts?.toneMapping ?? THREE.ACESFilmicToneMapping;
  const makeSentinel = (source: TslPostTextureSource, isDepth = false): THREE.Texture => {
    const tex = isDepth
      ? new THREE.DepthTexture(4, 4)
      : new THREE.DataTexture(new Uint8Array(64), 4, 4);
    tex.needsUpdate = true;
    sentinelMap.set(tex, source);
    return tex;
  };
  const patchField = (target: Builder.AnyRec, key: string, value: unknown): void => {
    restores.push({ target, key, prev: Reflect.get(target, key) });
    Reflect.set(target, key, value);
  };
  const bindSentinel = (
    target: Builder.AnyRec | undefined,
    source: TslPostTextureSource,
    isDepth = false,
  ): void => {
    if (!target) return;
    if (
      (target.isRTTNode ||
        target.isPassMultipleTextureNode ||
        nodeTypeName(target) === 'PassMultipleTextureNode') &&
      target.value
    ) {
      sentinelMap.set(target.value as THREE.Texture, source);
    } else {
      patchField(target, 'value', makeSentinel(source, isDepth));
    }
  };
  return {
    scene,
    camera,
    msaaDepth,
    colorTransform,
    toneMapping,
    sentinelMap,
    aaOutputs,
    restores,
    makeSentinel,
    patchField,
    bindSentinel,
  };
}

type StageCompileEnv = ReturnType<typeof createStageCompileEnv>;

function compileFullscreenQuadWgsl(
  node: unknown,
  env: StageCompileEnv,
  msaa: boolean,
  isOutputPass: boolean,
) {
  const tm = isOutputPass && env.colorTransform ? env.toneMapping : THREE.NoToneMapping;
  const cs = isOutputPass && env.colorTransform ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  const host = Builder.createThreeWgslBuilderHost(msaa, tm, cs);
  const contextNode = TSL.context({ toneMapping: tm, outputColorSpace: cs });
  const material = Object.assign(new MeshBasicNodeMaterial(), { contextNode, fragmentNode: node });
  const quad = new QuadMesh(material);
  const builder = Builder.createConcreteWgslNodeBuilder(quad, host, env.scene);
  builder.camera = env.camera;
  builder.build();
  const flattened = RK.flattenFullscreenFragmentWgsl(
    builder.fragmentShader,
    builder.getBindings(),
    env.sentinelMap,
  );
  const frame = Object.assign(new NodeFrame(), {
    renderer: host,
    scene: env.scene,
    camera: env.camera,
    object: quad,
    material,
  }) as NodeFrame;
  return {
    wgsl: flattened.wgsl,
    bindings: flattened.bindings,
    reverseZBindings: flattened.reverseZBindings,
    host,
    frame,
    updateNodes: builder.updateNodes.filter(isSafeFrameUpdateNode),
    updateBeforeNodes: builder.updateBeforeNodes.filter(isSafeFrameUpdateNode),
  };
}

function buildPostStagePlan(
  env: StageCompileEnv,
  node: unknown,
  name: string,
  scale: number,
  isOutputPass = false,
) {
  const { reverseZBindings, ...compiled } = compileFullscreenQuadWgsl(
    node,
    env,
    env.msaaDepth,
    isOutputPass,
  );
  const usesDepth = reverseZBindings.size > 0;
  const wgslMsaa =
    usesDepth && !env.msaaDepth
      ? compileFullscreenQuadWgsl(node, env, true, isOutputPass).wgsl
      : undefined;
  const format: 'hdr' | 'output' = isOutputPass ? 'output' : 'hdr';
  const sources = compiled.bindings.flatMap((bind) => (bind.source ? [bind.source] : []));
  return {
    kind: 'wgsl-builder' as const,
    name,
    scale,
    format,
    ...compiled,
    wgslMsaa,
    sources,
    usesDepth,
  };
}

export type TslPostPassPlan = ReturnType<typeof buildPostStagePlan>;
type DiscoveredPostGraph = ReturnType<typeof discoverPostGraphNodes>;

function bindPassTextureSentinels(graph: DiscoveredPostGraph, env: StageCompileEnv) {
  let usesDepth = false;
  let usesGBuffer = false;
  let usesVelocity = false;
  for (const passTexNode of graph.passTextures) {
    const passNode = passTexNode.passNode as Builder.AnyRec | undefined;
    if (passNode && passNode.isPassNode !== true) continue;
    const mapped: RK.PostBaseTextureKind | undefined =
      !passNode || passNode === graph.primaryPass
        ? (RK.PASS_TEXTURE_NAME_TO_KIND[String(passTexNode.textureName ?? 'output')] ??
          'scene-color')
        : undefined;
    if (mapped === 'scene-depth') usesDepth = true;
    else if (mapped?.startsWith('gbuf-')) usesGBuffer = true;
    else if (mapped === 'motion-vectors') usesVelocity = true;
    const source: TslPostTextureSource = mapped
      ? { kind: mapped }
      : {
          kind: 'isolated-scene',
          sceneIndex: Math.max(0, passNode ? graph.isolatedRaw.indexOf(passNode) : 0),
        };
    env.bindSentinel(passTexNode, source, mapped === 'scene-depth');
  }
  return { usesDepth, usesGBuffer, usesVelocity };
}

const getOutputTextureNode = (node: Builder.AnyRec) =>
  typeof node.getTextureNode === 'function'
    ? ((node.getTextureNode as (name?: string) => unknown)('output') as Builder.AnyRec)
    : undefined;

function resolveInputTextureSource(
  inputNode: unknown,
  graph: DiscoveredPostGraph,
  env: StageCompileEnv,
  addHdrPass: (node: unknown, name: string, scale?: number) => TslPostTextureSource,
  stageTag: string,
): TslPostTextureSource {
  if (!inputNode || typeof inputNode !== 'object') return { kind: 'scene-color' };
  const rec = inputNode as Builder.AnyRec;
  const mapped = rec.value ? env.sentinelMap.get(rec.value as THREE.Texture) : undefined;
  if (mapped) return mapped;
  if (rec.isPassNode === true && rec === graph.primaryPass) return { kind: 'scene-color' };
  return addHdrPass(rec, stageTag);
}

function emitPostEffectStages(
  graph: DiscoveredPostGraph,
  env: StageCompileEnv,
  passes: TslPostPassPlan[],
) {
  let ao: RK.CompiledPostAoConfig | undefined;
  let bloom: RK.CompiledPostBloomConfig | undefined;
  const addHdrPass = (node: unknown, name: string, scale = 1): TslPostTextureSource => ({
    kind: 'pass-output',
    passIndex: passes.push(buildPostStagePlan(env, node, name, scale)) - 1,
  });
  const bindEffectOutput = (effectNode: Builder.AnyRec, outSrc: TslPostTextureSource): void => {
    const sentinel = env.makeSentinel(outSrc);
    const replacement = TSL.texture(sentinel, TSL.screenUV) as unknown as Builder.AnyRec & {
      build(builder: unknown): unknown;
    };
    const outTex = getOutputTextureNode(effectNode);
    if (outTex) {
      env.patchField(outTex, 'value', sentinel);
      env.patchField(outTex, 'build', (builder: unknown) => replacement.build(builder));
    }
    env.aaOutputs.set(effectNode, replacement);
    env.patchField(effectNode, 'build', (builder: unknown) => replacement.build(builder));
  };
  for (const node of graph.effects) {
    const kind = classifyEffectNode(node);
    if (kind === 'gtao') {
      const scale = readResolutionScale(node);
      const cfg: RK.CompiledPostAoConfig = {
        radius: readFiniteNumber(node.radius, 0.5),
        thickness: readFiniteNumber(node.thickness, 1.0),
        intensity: readFiniteNumber(node.scale, 1.0),
        samples: Math.max(1, Math.round(readFiniteNumber(node.samples, 16))),
        downsample: scale < 1,
      };
      ao ??= cfg;
      const fn = buildBuiltinEffectFn(
        env.makeSentinel({ kind: 'scene-depth' }, true),
        'ao',
        cfg.intensity,
        cfg.radius,
      );
      bindEffectOutput(node, addHdrPass(fn, `tsl-post-gtao-${passes.length}`, scale));
    } else if (kind === 'rtt' && node.node) {
      env.bindSentinel(
        node,
        addHdrPass(node.node, `tsl-post-rtt-${passes.length}`, readResolutionScale(node)),
      );
    } else if (kind === 'bloom') {
      const inSrc = resolveInputTextureSource(
        node.inputNode,
        graph,
        env,
        addHdrPass,
        `tsl-post-bloom-src-${passes.length}`,
      );
      const cfg: RK.CompiledPostBloomConfig = {
        intensity: readFiniteNumber(node.strength, 1),
        radius: readFiniteNumber(node.radius, 0.5),
        threshold: readFiniteNumber(node.threshold, 1),
      };
      bloom ??= cfg;
      const fn = buildBuiltinEffectFn(
        env.makeSentinel(inSrc),
        'bloom',
        cfg.intensity,
        cfg.radius,
        cfg.threshold,
      );
      bindEffectOutput(node, addHdrPass(fn, `tsl-post-bloom-${passes.length}`, 0.5));
    } else if (kind === 'aa') {
      const inSrc = resolveInputTextureSource(
        node.textureNode ?? node.node,
        graph,
        env,
        addHdrPass,
        `tsl-post-aa-src-${passes.length}`,
      );
      const outSrc = addHdrPass(
        buildBuiltinEffectFn(env.makeSentinel(inSrc), 'aa', 1, 0.25),
        `tsl-post-fxaa-${passes.length}`,
      );
      bindEffectOutput(node, outSrc);
    }
  }
  return { ao, bloom };
}

function emitCompositePostStage(
  root: Builder.AnyRec,
  hasRenderOutput: boolean,
  env: StageCompileEnv,
  passes: TslPostPassPlan[],
): void {
  const effectiveRoot = env.aaOutputs.get(root) ?? root;
  if (effectiveRoot.isNode !== true && effectiveRoot.isPassNode !== true) return;
  const texNode = (
    effectiveRoot.isPassNode === true
      ? getOutputTextureNode(effectiveRoot)
      : effectiveRoot.isPassTextureNode === true
        ? effectiveRoot
        : undefined
  ) as { sample?: (uv: unknown) => unknown } | undefined;
  const sampleFn = texNode?.sample;
  const wrapped =
    texNode && typeof sampleFn === 'function'
      ? TSL.Fn(() => TSL.vec4(sampleFn.call(texNode, TSL.screenUV) as never))()
      : effectiveRoot;
  const expr =
    env.colorTransform && !hasRenderOutput
      ? TSL.renderOutput(wrapped as never, env.toneMapping, THREE.SRGBColorSpace)
      : wrapped;
  passes.push(buildPostStagePlan(env, expr, `tsl-post-composite-${passes.length}`, 1, true));
}

function assemblePostGraphPlan(
  graph: DiscoveredPostGraph,
  root: Builder.AnyRec,
  env: StageCompileEnv,
  passes: readonly TslPostPassPlan[],
  flags: ReturnType<typeof bindPassTextureSentinels>,
  effects: ReturnType<typeof emitPostEffectStages>,
) {
  const isPrimarySource = (node: Builder.AnyRec | undefined): boolean =>
    node !== undefined &&
    (node === graph.primaryPass ||
      (node.isPassTextureNode === true &&
        node.passNode === graph.primaryPass &&
        String(node.textureName ?? 'output') === 'output'));
  const isRenderOutOfPrimary =
    root.isRenderOutputNode === true &&
    isPrimarySource((root.colorNode ?? root.inputNode) as Builder.AnyRec | undefined);
  const rawBareTm =
    typeof root.getToneMapping === 'function'
      ? (root.getToneMapping as () => unknown)()
      : root._toneMapping;
  const bareToneMapping = isRenderOutOfPrimary
    ? ((typeof rawBareTm === 'number' ? rawBareTm : env.toneMapping) as THREE.ToneMapping)
    : undefined;
  const isBareScenePass =
    (isPrimarySource(root) || isRenderOutOfPrimary) &&
    graph.effects.length === 0 &&
    graph.isolatedScenePasses.length === 0;
  const primaryPassOptions = graph.primaryPass?.options as { samples?: number } | undefined;
  const rawSamples =
    primaryPassOptions?.samples ??
    (typeof graph.primaryPass?._samples === 'number'
      ? (graph.primaryPass._samples as number)
      : undefined);
  const primarySampleCount: 1 | 4 | undefined =
    rawSamples !== undefined ? (rawSamples > 1 ? 4 : 1) : undefined;
  return {
    key: RK.hashCompiledPostGraphKey(passes, env.colorTransform, env.toneMapping),
    primaryScene: env.scene,
    primaryCamera: env.camera,
    primaryPassOptions,
    primarySampleCount,
    isolatedScenePasses: graph.isolatedScenePasses,
    outputColorTransform: env.colorTransform,
    bareToneMapping,
    isBareScenePass,
    fxaa: graph.fxaa,
    ...effects,
    ...flags,
    usesDepth: flags.usesDepth || Boolean(effects.ao),
    gbufferNormalMode: (flags.usesGBuffer ? 'view-packed' : undefined) as
      | 'view'
      | 'view-packed'
      | 'world'
      | undefined,
    passes,
  };
}

export function compileTslPostGraph(outputNode: unknown, opts?: PostGraphCompileOptions) {
  if (typeof outputNode !== 'object' || outputNode === null) return undefined;
  const graph = discoverPostGraphNodes(outputNode);
  const primaryScene = graph.primaryPass?.scene as THREE.Object3D | undefined;
  const primaryCamera = graph.primaryPass?.camera as THREE.Camera | undefined;
  if (!primaryScene || !primaryCamera) return undefined;
  const rawObj = outputNode as Builder.AnyRec;
  const root = (
    rawObj.isNode || rawObj.isPassNode ? rawObj : (rawObj.node ?? rawObj.outputNode ?? rawObj)
  ) as Builder.AnyRec;
  const env = createStageCompileEnv(primaryScene, primaryCamera, opts);
  const passes: TslPostPassPlan[] = [];
  try {
    const flags = bindPassTextureSentinels(graph, env);
    const effects = emitPostEffectStages(graph, env, passes);
    emitCompositePostStage(root, graph.hasRenderOutput, env, passes);
    return assemblePostGraphPlan(graph, root, env, passes, flags, effects);
  } finally {
    for (const entry of env.restores.reverse()) {
      Reflect.set(entry.target, entry.key, entry.prev);
    }
  }
}

export type TslPostGraphPlan = NonNullable<ReturnType<typeof compileTslPostGraph>>;

export class PostFeatureAdapter extends RK.KernelPostFeatureExecutor<
  THREE.Texture,
  THREE.Camera,
  TslPostPassPlan,
  TslPostGraphPlan
> {
  constructor(opts: PostFeatureAdapterOptions = {}) {
    super(
      opts,
      (pass, camera, passWidth, passHeight) => updateWgslFrame(pass, camera, passWidth, passHeight),
      THREE.ACESFilmicToneMapping,
    );
  }
}
