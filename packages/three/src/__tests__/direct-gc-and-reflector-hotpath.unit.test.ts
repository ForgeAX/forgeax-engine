import {
  INSTANCES_FLAG_HAS_COLORS,
  INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
  type KernelBackendKind,
  type KernelError,
  type KernelSceneSource,
  type KernelStandardSceneRenderer,
  type MaterialId,
  type MeshId,
  OP_SET_INSTANCES,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  SCENE_DELTA_HEADER_BYTES,
  SceneDeltaWriter,
  type SceneInstancedBatchInput,
  type SceneInstanceParams,
  type TextureId,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  MeshBasicNodeMaterial,
  MeshLambertNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  Color,
  DataTexture,
  DoubleSide,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  Vector3,
} from 'three/src/Three.Core.js';
import {
  attribute,
  dot,
  float,
  max,
  mx_noise_float,
  normalGeometry,
  normalView,
  normalWorldGeometry,
  oneMinus,
  positionGeometry,
  positionViewDirection,
  positionWorld,
  pow,
  sin,
  smoothstep,
  texture,
  uniform,
  uv,
  varying,
  vec3,
  vertexColor,
} from 'three/src/Three.TSL.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { applyMorphTargetsToStaging } from '../direct/direct-geometry-packing';
import {
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
} from '../direct/direct-node-surface';
import { resolveDirectPassContext } from '../direct/direct-pass-context';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

interface RecordedCommit {
  upserts: UpsertObjectInput[];
  removed: RenderObjectId[];
  transformIds: number[];
  params: SceneInstanceParams[];
  instances: SceneInstancedBatchInput[];
}

function createHarness(supportsScene4Bgl = true, backendKind: KernelBackendKind = 'rust-wasm-rhi') {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjectId = 1;
  let sceneRevision = 0;
  const commits: RecordedCommit[] = [];
  const meshRecords = new Map<
    string,
    {
      meshId: MeshId;
      vertexCount: number;
      indexCount: number;
      isUint32Index: boolean;
      skinned: boolean;
      boundsMin: readonly [number, number, number];
      boundsMax: readonly [number, number, number];
      submeshes: {
        firstIndex: number;
        indexCount: number;
        baseVertex: number;
        firstVertex: number;
        vertexCount: number;
      }[];
    }
  >();
  const removedMeshes: string[] = [];
  const removedTextures: string[] = [];
  const removedMaterials: string[] = [];
  let ensureMaterialCalls = 0;
  const updateVertexCalls: { key: string; invalidateShadow: boolean }[] = [];

  const sceneSource = {
    get sceneRevision() {
      return sceneRevision;
    },
    allocateObjectId(): RenderObjectId {
      return nextObjectId++ as RenderObjectId;
    },
    releaseObjectId(): void {},
    updateSyncMeta(): void {},
    commitSceneDelta(cb: (writer: SceneDeltaWriter) => void): Result<void, KernelError> {
      sceneRevision += 1;
      const rec: RecordedCommit = {
        upserts: [],
        removed: [],
        transformIds: [],
        params: [],
        instances: [],
      };
      const writer = {
        upsertObjects(items: readonly UpsertObjectInput[]) {
          for (const it of items) rec.upserts.push({ ...it });
        },
        removeObjects(ids: readonly RenderObjectId[]) {
          rec.removed.push(...ids);
        },
        setTransforms(ids: Uint32Array, _matrices: Float32Array, count?: number) {
          const n = count ?? ids.length;
          for (let i = 0; i < n; i++) rec.transformIds.push(ids[i] as number);
        },
        setInstanceParams(items: readonly SceneInstanceParams[]) {
          rec.params.push(...items);
        },
        setInstances(input: SceneInstancedBatchInput) {
          rec.instances.push({ ...input });
        },
        setSkinJoints(): void {},
      } as unknown as SceneDeltaWriter;
      cb(writer);
      commits.push(rec);
      return ok(undefined);
    },
    dispose(): void {},
  } as unknown as KernelSceneSource;

  const renderer = {
    supportsScene4Bgl,
    retainsForRecovery: false,
    ensureMesh(input: {
      key: string;
      vertices: Float32Array;
      indices?: Uint16Array | Uint32Array;
      skinned?: boolean;
      boundsMin?: readonly [number, number, number];
      boundsMax?: readonly [number, number, number];
      submeshes?: readonly {
        firstIndex?: number;
        indexCount?: number;
        baseVertex?: number;
        firstVertex?: number;
        vertexCount?: number;
      }[];
    }) {
      const id = nextMeshId++ as MeshId;
      const stride = input.skinned ? 20 : 12;
      const vertexCount = Math.floor(input.vertices.length / stride);
      const indexCount = input.indices?.length ?? 0;
      const submeshes = (input.submeshes ?? [{ firstIndex: 0, indexCount, vertexCount }]).map(
        (s) => ({
          firstIndex: s.firstIndex ?? 0,
          indexCount: s.indexCount ?? indexCount,
          baseVertex: s.baseVertex ?? 0,
          firstVertex: s.firstVertex ?? 0,
          vertexCount: s.vertexCount ?? vertexCount,
        }),
      );
      meshRecords.set(input.key, {
        meshId: id,
        vertexCount,
        indexCount,
        isUint32Index: input.indices instanceof Uint32Array,
        skinned: input.skinned === true,
        boundsMin: input.boundsMin ?? [-1, -1, -1],
        boundsMax: input.boundsMax ?? [1, 1, 1],
        submeshes,
      });
      return ok(id);
    },
    getMeshRecord(key: string) {
      return meshRecords.get(key);
    },
    updateMeshVertices(
      key: string,
      _vertices: Float32Array,
      _bounds?: unknown,
      invalidateShadow = true,
    ) {
      updateVertexCalls.push({ key, invalidateShadow });
      return ok(true);
    },
    removeMesh(key: string) {
      removedMeshes.push(key);
      meshRecords.delete(key);
    },
    ensureTexture() {
      return ok(nextTexId++ as TextureId);
    },
    removeTexture(key: string) {
      removedTextures.push(key);
    },
    ensureSampler() {
      return ok(1);
    },
    registerCustomShader() {
      return ok(undefined);
    },
    ensureMaterial() {
      ensureMaterialCalls += 1;
      return ok(nextMatId++ as MaterialId);
    },
    getMaterialRecord() {
      return undefined;
    },
    removeMaterial(key: string) {
      removedMaterials.push(key);
    },
    setSkinJoints(): void {},
  } as unknown as KernelStandardSceneRenderer;

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(
    { backendKind } as RenderKernelExecutionTarget,
    renderer,
    assets,
    undefined,
    sceneSource,
  );
  return {
    assets,
    sink,
    commits,
    removedMeshes,
    removedTextures,
    removedMaterials,
    updateVertexCalls,
    getEnsureMaterialCalls: () => ensureMaterialCalls,
  };
}

describe('ThreeDirectAssetCache FinalizationRegistry and reflector/morph hotpaths', () => {
  const realFinalizationRegistry = globalThis.FinalizationRegistry;

  afterEach(() => {
    globalThis.FinalizationRegistry = realFinalizationRegistry;
  });

  it('releases un-disposed GPU textures, meshes, and materials on GC without double-freeing disposed ones', () => {
    interface Entry {
      readonly held: unknown;
      readonly token: object | undefined;
    }
    let callback: ((held: unknown) => void) | undefined;
    const entries: Entry[] = [];
    class FakeFinalizationRegistry<T> {
      constructor(cb: (held: T) => void) {
        callback = cb as (held: unknown) => void;
      }
      register(_target: object, held: T, token?: object): void {
        entries.push({ held, token });
      }
      unregister(token: object): boolean {
        const idx = entries.findIndex((e) => e.token === token);
        if (idx >= 0) {
          entries.splice(idx, 1);
          return true;
        }
        return false;
      }
    }
    globalThis.FinalizationRegistry =
      FakeFinalizationRegistry as unknown as typeof FinalizationRegistry;

    const h = createHarness();
    const leakedTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    const disposedTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    const leakedGeo = new BoxGeometry(1, 1, 1);
    const disposedGeo = new BoxGeometry(2, 2, 2);
    const leakedMat = new MeshStandardMaterial({ color: 0xff0000 });
    const disposedMat = new MeshStandardMaterial({ color: 0x00ff00 });

    const leakedTexEntry = h.assets.ensureTexture(leakedTex);
    const disposedTexEntry = h.assets.ensureTexture(disposedTex);
    const leakedGeoEntry = h.assets.ensureMesh(leakedGeo, false, false);
    const disposedGeoEntry = h.assets.ensureMesh(disposedGeo, false, false);
    const leakedMatEntry = h.assets.ensureMaterial(leakedMat, false);
    const disposedMatEntry = h.assets.ensureMaterial(disposedMat, false);

    // Explicit dispose unregisters GC tokens and frees immediately once.
    disposedTex.dispose();
    disposedGeo.dispose();
    disposedMat.dispose();
    expect(h.removedTextures).toEqual([disposedTexEntry?.key]);
    expect(h.removedMeshes).toEqual([disposedGeoEntry?.key]);
    expect(h.removedMaterials).toEqual([disposedMatEntry?.key]);

    // Simulate V8 GC sweeping all remaining registered resources.
    const remaining = entries.splice(0, entries.length);
    for (const e of remaining) callback?.(e.held);

    expect(h.removedTextures).toEqual([disposedTexEntry?.key, leakedTexEntry?.key]);
    expect(h.removedMeshes).toEqual([disposedGeoEntry?.key, leakedGeoEntry?.key]);
    expect(h.removedMaterials).toEqual([disposedMatEntry?.key, leakedMatEntry?.key]);

    // After cache dispose, stale callbacks are no-ops.
    h.assets.dispose();
    const beforeTexCount = h.removedTextures.length;
    callback?.({ kind: 'texture', key: 'stale-tex' });
    expect(h.removedTextures.length).toBe(beforeTexCount);
  });

  it('skips non-reflector layers and preserves transparent sort queues across reflector passes', () => {
    const passCtx = resolveDirectPassContext(
      {
        width: 512,
        height: 512,
        clearColor: new Color(0),
        clearAlpha: 1,
        clearColorOp: 'clear',
        clearDepthOp: 'clear',
        toneMapping: 0,
        toneMappingExposure: 1,
        shadowMapEnabled: true,
        shadowMapAutoUpdate: true,
        updateMatrices: true,
        renderTarget: null,
        isReflectorPass: true,
      },
      undefined,
      undefined,
      true,
      'bgra8unorm',
      'rgba16float',
    );
    expect(passCtx.kind).toBe('reflector');
    expect(passCtx.shadowAutoUpdate).toBe(false);

    const h = createHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const shoreMesh = new Mesh(geo, new MeshStandardMaterial({ color: 0x336699 }));
    shoreMesh.layers.enable(27);
    const transMatA = new MeshBasicMaterial({ color: 0x00ff88, transparent: true, opacity: 0.5 });
    const transMatB = new MeshBasicMaterial({ color: 0x88ff00, transparent: true, opacity: 0.5 });
    const transA = new Mesh(geo, transMatA);
    transA.position.set(0, 0, -2);
    const transB = new Mesh(geo, transMatB);
    transB.position.set(0, 0, -6);
    const transInst = new InstancedMesh(geo, transMatA, 4);
    const m4 = new Matrix4();
    for (let i = 0; i < 4; i++) {
      m4.makeTranslation(i, 0, -4 - i);
      transInst.setMatrixAt(i, m4);
    }
    transInst.instanceMatrix.needsUpdate = true;
    scene.add(shoreMesh, transA, transB, transInst);

    const mainVp = new Float32Array(new Matrix4().elements);
    const reflVp = new Float32Array(new Matrix4().makeScale(1, -1, -1).elements);

    // Frame 1: main pass populates scene and assigns transparent sort buckets.
    h.sink
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: true,
        updateMatrices: true,
        cameraLayerMask: 1,
        cameraViewProj: mainVp,
      })
      .unwrap();

    // Frame 2a: reflector pass (layer 27 only, shadowAutoUpdate=false, preserveReflectors=true).
    h.sink
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: passCtx.shadowAutoUpdate,
        updateMatrices: true,
        preserveReflectors: true,
        cameraLayerMask: 1 << 27,
        cameraViewProj: reflVp,
      })
      .unwrap();
    const reflCommit = h.commits.at(-1);
    expect(reflCommit?.upserts).toHaveLength(0);
    expect(reflCommit?.removed).toHaveLength(0);

    // Frame 2b: main pass steady-state should produce zero upserts, zero removals, zero params.
    h.sink
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: true,
        updateMatrices: true,
        cameraLayerMask: 1,
        cameraViewProj: mainVp,
      })
      .unwrap();
    const mainCommit = h.commits.at(-1);
    expect(mainCommit?.upserts).toHaveLength(0);
    expect(mainCommit?.removed).toHaveLength(0);
    expect(mainCommit?.params).toHaveLength(0);
  });

  it('blends dense Float32 morph targets accurately and avoids invalidating shadows for non-shadow-casting instanced morphs', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const pos = geo.getAttribute('position');
    const norm = geo.getAttribute('normal');
    const deltaPos = new Float32Array(pos.count * 3);
    const deltaNorm = new Float32Array(norm.count * 3);
    for (let i = 0; i < pos.count; i++) {
      deltaPos[i * 3] = 2.0;
      deltaPos[i * 3 + 1] = -1.0;
      deltaPos[i * 3 + 2] = 0.5;
      deltaNorm[i * 3 + 1] = 0.25;
    }
    geo.morphTargetsRelative = true;
    geo.morphAttributes.position = [new Float32BufferAttribute(deltaPos, 3)];
    geo.morphAttributes.normal = [new Float32BufferAttribute(deltaNorm, 3)];

    const base = new Float32Array(pos.count * 9);
    const staging = new Float32Array(pos.count * 12);
    for (let i = 0; i < pos.count; i++) {
      base[i * 9] = pos.getX(i);
      base[i * 9 + 1] = pos.getY(i);
      base[i * 9 + 2] = pos.getZ(i);
      base[i * 9 + 3] = norm.getX(i);
      base[i * 9 + 4] = norm.getY(i);
      base[i * 9 + 5] = norm.getZ(i);
    }
    applyMorphTargetsToStaging(geo, [0.5], base, staging, 12, pos.count);
    expect(staging[0]).toBeCloseTo(pos.getX(0) + 1.0, 5);
    expect(staging[1]).toBeCloseTo(pos.getY(0) - 0.5, 5);
    expect(staging[2]).toBeCloseTo(pos.getZ(0) + 0.25, 5);
    expect(staging[4]).toBeCloseTo(norm.getY(0) + 0.125, 5);

    const h = createHarness();
    const scene = new Scene();
    const inst = new InstancedMesh(geo, new MeshStandardMaterial({ color: 0xffffff }), 2);
    inst.castShadow = false;
    const pose = new Mesh(geo);
    pose.morphTargetInfluences = [0.25];
    inst.setMorphAt(0, pose);
    pose.morphTargetInfluences = [0.75];
    inst.setMorphAt(1, pose);
    inst.setColorAt(0, new Color(0.5, 0.5, 0.5));
    inst.setColorAt(1, new Color(0.6, 0.6, 0.6));
    scene.add(inst);

    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    // Update morph weights without changing colors
    pose.morphTargetInfluences = [0.6];
    inst.setMorphAt(0, pose);
    pose.morphTargetInfluences = [0.1];
    inst.setMorphAt(1, pose);
    if (inst.morphTexture) inst.morphTexture.needsUpdate = true;

    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.updateVertexCalls.length).toBe(2);
    expect(h.updateVertexCalls.every((c) => c.invalidateShadow === false)).toBe(true);
    expect(h.commits.at(-1)?.params).toHaveLength(0);
  });

  it('reuses pooled Float32Array matrices in fallback draw path across frames', () => {
    const h = createHarness(false);
    const scene = new Scene();
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: 0x112233 }));
    scene.add(mesh);

    const first = h.sink
      .syncScene(scene, { shadowMapEnabled: false, updateMatrices: true })
      .unwrap();
    const matRef1 = first.fallbackDraws[0]?.worldMatrix;
    const second = h.sink
      .syncScene(scene, { shadowMapEnabled: false, updateMatrices: true })
      .unwrap();
    const matRef2 = second.fallbackDraws[0]?.worldMatrix;
    expect(matRef1).toBeDefined();
    expect(matRef2).toBe(matRef1);
    void vi;
  });

  it('produces zero steady-state material re-uploads for Lambert and transmissive materials', () => {
    const h = createHarness();
    const lambert = new MeshLambertMaterial({ color: 0x44aa55 });
    const lambertNode = new MeshLambertNodeMaterial({ color: 0x55bb66 });
    const glass = new MeshPhysicalMaterial({
      color: 0xffffff,
      transmission: 0.85,
      transparent: false,
      roughness: 0.1,
    });

    h.assets.beginFrameEpoch();
    h.assets.ensureMaterial(lambert, false);
    h.assets.ensureMaterial(lambertNode, false);
    h.assets.ensureMaterial(glass, false);
    const uploadsAfterInit = h.getEnsureMaterialCalls();
    expect(uploadsAfterInit).toBe(3);

    // Subsequent quiet frames must hit existingMaterialScalarsMatch cleanly with 0 re-uploads.
    for (let f = 0; f < 5; f++) {
      h.assets.beginFrameEpoch();
      h.assets.ensureMaterial(lambert, false);
      h.assets.ensureMaterial(lambertNode, false);
      h.assets.ensureMaterial(glass, false);
    }
    expect(h.getEnsureMaterialCalls()).toBe(uploadsAfterInit);
  });

  it('strips dead clip-space and vertexColor varying boilerplate so static TSL and DoubleSide meshes avoid spurious camera uploads', () => {
    const tex1 = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    const tex2 = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    const matTime = uniform(1.0);
    const matWet = uniform(0.0);
    const origin = uniform(new Vector3(10, 0, 20));
    const camMain = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    camMain.position.set(1, 2, 3);
    camMain.updateMatrixWorld();
    const camRefl = new PerspectiveCamera(60, 1, 0.1, 1000);
    camRefl.position.set(1, -2, 3);
    camRefl.updateMatrixWorld();

    // 1. Custom-varying TSL material (container-style): must not pull cameraProjectionMatrix or modelWorldMatrix.
    const contGeo = new BoxGeometry(1, 1, 1);
    contGeo.setAttribute(
      'aStyle',
      new InstancedBufferAttribute(new Float32Array([1, 0.2, 0.1, 0.3]), 4),
    );
    contGeo.setAttribute(
      'aDecal',
      new InstancedBufferAttribute(new Float32Array([0, 0, 3, 0.5]), 4),
    );
    const contMat = new MeshStandardNodeMaterial({ roughness: 1, metalness: 1 });
    contMat.normalMap = tex2;
    contMat.normalScale.set(1.08, 1.08);
    const style = varying(attribute('aStyle', 'vec4'), 'vContStyle');
    const decalMeta = varying(attribute('aDecal', 'vec4'), 'vContDecal');
    const geoPos = varying(positionGeometry, 'vContGeoPos');
    const geoNor = varying(normalGeometry, 'vContGeoNor');
    const pw = positionWorld.sub(origin);
    contMat.colorNode = texture(tex1, uv())
      .rgb.mul(style.rgb)
      .mul(mx_noise_float(pw.mul(0.16).add(vec3(decalMeta.w, geoPos.y, geoNor.x))))
      .mul(oneMinus(matWet.mul(smoothstep(0.65, 0.92, normalWorldGeometry.y))));

    const contPlan = prepareDirectNodeSurface(contMat, false, undefined, contGeo);
    if (contPlan === undefined) throw new Error('expected contPlan');
    expect(contPlan.usesCamera).toBe(false);
    expect(contPlan.wgsl).not.toContain('render.cameraProjectionMatrix');
    const contExtra = new Float32Array(contPlan.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(contMat, contPlan, 1.0, contExtra, camMain, 1280, 720);
    expect(
      packDirectNodeSurfaceExtraParams(contMat, contPlan, 1.016, contExtra, camRefl, 512, 512),
    ).toBe(false);
    expect(
      packDirectNodeSurfaceExtraParams(contMat, contPlan, 1.032, contExtra, camMain, 1280, 720),
    ).toBe(false);

    // 2. vertexColor() TSL material (screen-style): must map vec4<f32>( color, 1.0f ) directly without forgeax_tsl_varyings.
    const screenGeo = new BoxGeometry(1, 1, 1);
    screenGeo.setAttribute(
      'color',
      new Float32BufferAttribute(new Float32Array(24 * 3).fill(1), 3),
    );
    const screenMat = new MeshStandardNodeMaterial();
    const ndv = max(dot(normalView, positionViewDirection), float(0.001));
    screenMat.colorNode = texture(tex1, uv())
      .rgb.mul(vertexColor().rgb)
      .add(vec3(0.04, 0.07, 0.09).mul(pow(oneMinus(ndv), float(3.2)).mul(0.16)));
    screenMat.emissiveNode = texture(tex2, uv())
      .rgb.mul(vertexColor().rgb)
      .mul(sin(matTime.mul(1.8)).mul(0.04).add(1.0));

    const screenPlan = prepareDirectNodeSurface(screenMat, false, undefined, screenGeo);
    if (screenPlan === undefined) throw new Error('expected screenPlan');
    expect(screenPlan.usesCamera).toBe(false);
    expect(screenPlan.wgsl).not.toContain('fn forgeax_tsl_varyings');
    const screenExtra = new Float32Array(screenPlan.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(screenMat, screenPlan, 1.0, screenExtra, camMain, 1280, 720);
    expect(
      packDirectNodeSurfaceExtraParams(
        screenMat,
        screenPlan,
        1.016,
        screenExtra,
        camRefl,
        512,
        512,
      ),
    ).toBe(false);

    // 3. DoubleSide transparent mesh must only register 2 material variants (front + back), never a 3rd unused undefined variant.
    const h = createHarness();
    const scene = new Scene();
    const dsMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
    });
    dsMat.colorNode = vec3(0.8, 0.8, 0.8);
    scene.add(new Mesh(new BoxGeometry(1, 1, 1), dsMat));
    h.sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).unwrap();
    expect(h.getEnsureMaterialCalls()).toBe(2);
  });

  it('encodes OP_SET_INSTANCES (0x0A) wire contract and batches opaque InstancedMesh on native 4BGL', () => {
    // 1. Verify exact binary wire format of SceneDeltaWriter.setInstances
    const writer = new SceneDeltaWriter(1024);
    writer.reset(1, 1, 0, 0, 0, 1 / 60);
    const mats = new Float32Array(32);
    mats[0] = mats[5] = mats[10] = mats[15] = 1;
    mats[16] = mats[21] = mats[26] = mats[31] = 1;
    mats[28] = 7.5;
    const cols = new Float32Array([1, 0.5, 0.25, 0.2, 0.4, 0.8]);
    writer.setInstances({
      objectId: 42 as RenderObjectId,
      instanceCount: 2,
      paramY: 3.25,
      paramZ: -1,
      flags: INSTANCES_FLAG_HAS_COLORS | INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
      matrices: mats,
      colors: cols,
    });
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const p = SCENE_DELTA_HEADER_BYTES;
    const expectedFlags = INSTANCES_FLAG_HAS_COLORS | INSTANCES_FLAG_WRITE_INSTANCE_INDEX;
    expect(dv.getUint32(p, true)).toBe((OP_SET_INSTANCES | (expectedFlags << 16)) >>> 0);
    expect(dv.getUint32(p + 4, true)).toBe(16 + 2 * 76);
    expect(dv.getUint32(p + 8, true)).toBe(42);
    expect(dv.getUint32(p + 12, true)).toBe(2);
    expect(dv.getFloat32(p + 16, true)).toBeCloseTo(3.25);
    expect(dv.getFloat32(p + 20, true)).toBeCloseTo(-1);
    expect(dv.getFloat32(p + 24 + 28 * 4, true)).toBeCloseTo(7.5);
    expect(dv.getFloat32(p + 24 + 32 * 4 + 5 * 4, true)).toBeCloseTo(0.8);

    // 2. Verify ThreeDirectSceneSink batches opaque InstancedMesh into 1 objectId on rust-wgpu-native
    const h = createHarness(true, 'rust-wgpu-native');
    const scene = new Scene();
    const geo = new BoxGeometry(2, 2, 2);
    const mat = new MeshStandardMaterial({ color: 0x33aa55 });
    const inst = new InstancedMesh(geo, mat, 50);
    const m4 = new Matrix4();
    for (let i = 0; i < 50; i++) {
      m4.makeTranslation(i * 2, 0, 0);
      inst.setMatrixAt(i, m4);
      inst.setColorAt(i, new Color(0.5, 0.7, 0.9));
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    scene.add(inst);

    const out1 = h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(out1.stats.objectCount).toBe(1);
    expect(h.commits[0]?.upserts).toHaveLength(1);
    expect(h.commits[0]?.upserts[0]?.localBoundsMin[0]).toBeCloseTo(-1);
    expect(h.commits[0]?.upserts[0]?.localBoundsMax[0]).toBeCloseTo(99);
    expect(h.commits[0]?.instances).toHaveLength(1);
    expect(h.commits[0]?.instances[0]?.instanceCount).toBe(50);
    expect(h.commits[0]?.instances[0]?.flags).toBe(INSTANCES_FLAG_HAS_COLORS);

    // Quiet second frame emits 0 upserts, 0 transforms, 0 setInstances
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits[1]?.upserts).toHaveLength(0);
    expect(h.commits[1]?.transformIds).toHaveLength(0);
    expect(h.commits[1]?.instances).toHaveLength(0);

    // Shrinking to count=1 emits instanceCount=0 to clear the batch back to single instance
    inst.count = 1;
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits[2]?.instances).toHaveLength(1);
    expect(h.commits[2]?.instances[0]?.instanceCount).toBe(0);
  });

  it('tracks hasUploadedGeometry across CPU vertex release and custom TSL attributes without retaining per-geometry staging buffers', () => {
    const h = createHarness(true, 'rust-wgpu-native');
    let nextBufId = 1;
    const assetsStub = {
      createBuffer: () => ok(nextBufId++),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
    };
    const cache = new ThreeDirectAssetCache(
      (h.assets as unknown as { renderer: KernelStandardSceneRenderer }).renderer,
      undefined,
      assetsStub as unknown as ConstructorParameters<typeof ThreeDirectAssetCache>[2],
    );

    const geo = new BoxGeometry(1, 1, 1);
    expect(cache.hasUploadedGeometry(geo)).toBe(false);

    const entry = cache.ensureMesh(geo, false);
    expect(entry).toBeDefined();
    expect(cache.hasUploadedGeometry(geo)).toBe(true);

    // Simulating static CPU vertex array release (version unchanged, index retained)
    const posAttr = geo.getAttribute('position') as Float32BufferAttribute;
    posAttr.array = new Float32Array(0);
    expect(cache.hasUploadedGeometry(geo)).toBe(true);
    expect(cache.ensureMesh(geo, false)).toBe(entry);

    // Version bump invalidates upload freshness until re-uploaded on next frame
    posAttr.array = new Float32Array(posAttr.count * 3);
    posAttr.needsUpdate = true;
    expect(cache.hasUploadedGeometry(geo)).toBe(false);
    cache.beginFrameEpoch();
    cache.ensureMesh(geo, false);
    expect(cache.hasUploadedGeometry(geo)).toBe(true);

    // Custom vertex attribute (e.g. rnPbr) must be uploaded before hasUploadedGeometry returns true
    const customGeo = new BoxGeometry(1, 1, 1);
    const vCount = customGeo.getAttribute('position').count;
    customGeo.setAttribute('rnPbr', new Float32BufferAttribute(new Float32Array(vCount * 4), 4));
    cache.ensureMesh(customGeo, false);
    expect(cache.hasUploadedGeometry(customGeo)).toBe(false);

    const tslMat = new MeshStandardNodeMaterial();
    tslMat.roughnessNode = attribute('rnPbr', 'vec4').x;
    cache.ensureMaterial(tslMat, false, 'triangle-list', customGeo);
    expect(cache.hasUploadedGeometry(customGeo)).toBe(true);

    // Verify customAttrBuffers entry retains no per-geometry staging Float32Array
    const customMap = Reflect.get(cache, 'customAttrBuffers') as WeakMap<
      object,
      Map<string, Record<string, unknown>>
    >;
    const byKey = customMap.get(customGeo);
    expect(byKey?.size).toBe(1);
    for (const rec of byKey?.values() ?? []) {
      expect('staging' in rec).toBe(false);
    }

    cache.dispose();
    expect(cache.hasUploadedGeometry(customGeo)).toBe(false);
  });

  it('invokes standard Three.js BufferAttribute.onUpload callbacks only after each attribute uploads to GPU', () => {
    const h = createHarness(true);
    let nextBufferId = 1;
    const assetsStub = {
      createBuffer: () => ok(nextBufferId++),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
    };
    const cache = new ThreeDirectAssetCache(
      (h.assets as unknown as { renderer: KernelStandardSceneRenderer }).renderer,
      undefined,
      assetsStub as unknown as ConstructorParameters<typeof ThreeDirectAssetCache>[2],
    );

    const geo = new BoxGeometry(1, 1, 1);
    const vCount = geo.getAttribute('position').count;
    const customAttr = new Float32BufferAttribute(new Float32Array(vCount * 4), 4);
    geo.setAttribute('rnPbr', customAttr);

    const uploaded: string[] = [];
    const posAttr = geo.getAttribute('position') as Float32BufferAttribute;
    const idxAttr = geo.getIndex();
    expect(idxAttr).not.toBeNull();

    posAttr.onUpload(function (this: Float32BufferAttribute) {
      uploaded.push('position');
      this.array = new Float32Array(0);
    });
    idxAttr?.onUpload(() => {
      uploaded.push('index');
    });
    customAttr.onUpload(function (this: Float32BufferAttribute) {
      uploaded.push('rnPbr');
      this.array = new Float32Array(0);
    });

    // Standard mesh upload invokes position/index callbacks immediately, NOT yet custom TSL attrs.
    const entry = cache.ensureMesh(geo, false);
    expect(entry).toBeDefined();
    expect(uploaded).toEqual(['position', 'index']);
    expect(posAttr.array.length).toBe(0);
    expect(customAttr.array.length).toBe(vCount * 4);

    // Next frame reuses uploaded GPU mesh cleanly even though position.array was cleared inside onUpload.
    cache.beginFrameEpoch();
    expect(cache.ensureMesh(geo, false)).toBe(entry);
    expect(uploaded).toEqual(['position', 'index']);

    // Custom TSL attribute callback fires once its storage buffer actually uploads.
    const tslMat = new MeshStandardNodeMaterial();
    tslMat.roughnessNode = attribute('rnPbr', 'vec4').x;
    cache.ensureMaterial(tslMat, false, 'triangle-list', geo);
    expect(uploaded).toEqual(['position', 'index', 'rnPbr']);
    expect(customAttr.array.length).toBe(0);

    cache.dispose();
  });

  it('hibernates bulk OP_SET_INSTANCES InstancedMesh without removing or re-uploading matrices on visibility toggle', () => {
    const h = createHarness(true, 'rust-wgpu-native');
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial({ color: 0x33aa55 });
    const inst = new InstancedMesh(geo, mat, 12);
    const m = new Matrix4();
    for (let i = 0; i < 12; i++) {
      m.makeTranslation(i * 2, 0, 0);
      inst.setMatrixAt(i, m);
    }
    inst.instanceMatrix.needsUpdate = true;
    scene.add(inst);

    // Frame 1: initial upload emits 1 parent upsert + 1 OP_SET_INSTANCES batch.
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits.length).toBe(1);
    expect(h.commits[0]?.instances.length).toBe(1);
    expect(h.commits[0]?.instances[0]?.instanceCount).toBe(12);
    const objectId = h.commits[0]?.instances[0]?.objectId;

    // Frame 2: hide InstancedMesh — must hibernate via layerMask/flags=0 upsert with
    // zero removeObjects, zero transform dirtying, and zero OP_SET_INSTANCES churn.
    inst.visible = false;
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits.length).toBe(2);
    expect(h.commits[1]?.removed).toEqual([]);
    expect(h.commits[1]?.instances).toEqual([]);
    expect(h.commits[1]?.transformIds).toEqual([]);
    expect(h.commits[1]?.upserts.length).toBe(1);
    expect(h.commits[1]?.upserts[0]?.objectId).toBe(objectId);
    expect(h.commits[1]?.upserts[0]?.layerMask).toBe(0);
    expect(h.commits[1]?.upserts[0]?.objFlags).toBe(0);

    // Frame 3: still hidden — no-op delta (zero upserts/removes/instances).
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits.length).toBe(3);
    expect(h.commits[2]?.removed).toEqual([]);
    expect(h.commits[2]?.instances).toEqual([]);
    expect(h.commits[2]?.transformIds).toEqual([]);
    expect(h.commits[2]?.upserts).toEqual([]);

    // Frame 4: show InstancedMesh again — restores layerMask/flags via 1 upsert while keeping
    // the resident Rust InstanceBatch untouched (0 OP_SET_INSTANCES re-upload, 0 removes).
    inst.visible = true;
    h.sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(h.commits.length).toBe(4);
    expect(h.commits[3]?.removed).toEqual([]);
    expect(h.commits[3]?.instances).toEqual([]);
    expect(h.commits[3]?.transformIds).toEqual([]);
    expect(h.commits[3]?.upserts.length).toBe(1);
    expect(h.commits[3]?.upserts[0]?.objectId).toBe(objectId);
    expect(h.commits[3]?.upserts[0]?.layerMask).toBe(1);
    expect(h.commits[3]?.upserts[0]?.objFlags).not.toBe(0);
    // Preserves instanced union bounds across hibernation instead of reverting to single-mesh AABB.
    expect(h.commits[3]?.upserts[0]?.localBoundsMax[0]).toBeCloseTo(22.5);
  });
});
