import {
  buildKernelUniformCustomSurfaceWgsl,
  type KernelSceneSource,
  type KernelUniformFallbackSurfaceSpec,
} from '@forgeax/engine-shader/kernel-frame';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { KernelCustomSurfaceSync } from '../custom-surface-sync.js';
import {
  buildTrackedMeshSignature,
  classifyMeshDelta,
  type MeshRangeLayoutHooks,
  patchTrackedMeshVertexRanges,
} from '../mesh-ranges.js';
import { buildAssetBridgeMeshInput } from '../scene-helpers.js';
import { meshStreamUvMask, packKernelMeshFromAttributeWindows } from '../vertex-streams.js';

it('specializes the same Surface for missing, sparse and combined mesh UVs without a vertex hook', () => {
  const sync = new KernelCustomSurfaceSync();
  const programs = new Map<string, string>();
  const uniforms = new Map<string, KernelUniformFallbackSurfaceSpec>();
  const source = {
    registerCustomShader(
      k: string,
      p: string | { forwardBody: string },
      opts?: {
        uniformFallbackSurface?: KernelUniformFallbackSurfaceSpec;
        temporalVariant?: { build: () => { code: string } };
      },
    ) {
      if (opts?.uniformFallbackSurface) uniforms.set(k, opts.uniformFallbackSurface);
      programs.set(k, typeof p === 'string' ? p : p.forwardBody);
      if (opts?.temporalVariant) programs.set(`${k}:temporal`, opts.temporalVariant.build().code);
      return { ok: true };
    },
  } as unknown as KernelSceneSource;
  const asset = { surface: { module: 'sample::palette' } } as unknown as MaterialAsset;
  const project = {
    'sample::palette': `#define_import_path sample::palette
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  // input.uv4 is not a live read.
  s.baseColor = vec3<f32>(input.uv1, input.uv3.y);
  return s;
}`,
  };
  const base = sync.resolvePass(source, asset, 0, undefined, undefined, undefined, 0, {
    engine: {},
    project,
  })?.customShaderKey;
  if (base === undefined) throw Error('Missing base Surface');
  expect(sync.meshUvMask(base)).toBe(10);
  expect(sync.resolveMeshUvs(source, base, 4)).toBeUndefined();
  expect(programs.get(String(base))).not.toContain('_fx_mesh_uv');
  const single = sync.resolveMeshUvs(source, base, 6);
  const combined = sync.resolveMeshUvs(source, base, 10);
  if (!single || !combined) throw Error('Missing mesh variant');
  expect(combined.customShaderKey).not.toEqual(single.customShaderKey);
  for (const key of [
    single.customShaderKey,
    single.customGBufferShaderKey,
    single.customDeferredGbufferShaderKey,
    single.customDeferredGbufferCompactShaderKey,
    `${single.customDeferredGbufferShaderKey}:temporal`,
    single.customCardCaptureShaderKey,
  ]) {
    const code = programs.get(String(key));
    expect(code).toContain('@location(6) _fx_mesh_uv1: vec2<f32>');
    expect(code).toContain('out._fx_uv1 = _fx_mesh_uv1;');
    expect(code).toContain('in._fx_uv1,');
    expect(code).not.toContain('_fx_mesh_uv3');
  }
  expect(programs.get(String(combined.customShaderKey))).toContain('@location(8) _fx_mesh_uv3');
  for (const [key, channels] of [
    [base, []],
    [single.customShaderKey, [1]],
    [combined.customShaderKey, [1, 3]],
  ] as const) {
    const spec = uniforms.get(String(key));
    if (!spec) throw Error('Missing uniform variant');
    expect(spec.meshUvChannels ?? []).toEqual(channels);
    for (const skinned of [false, true]) {
      const code = buildKernelUniformCustomSurfaceWgsl({
        spec,
        skinned,
        ltcManualBilinear: false,
        featureFlags: 0,
      });
      for (const k of [1, 2, 3]) {
        const active = channels.some((c) => c === k);
        expect(code.includes(`@location(${k + 5}) _fx_mesh_uv${k}: vec2<f32>`)).toBe(active);
        expect(code.includes(`o._fx_uv${k} = _fx_mesh_uv${k};`)).toBe(active);
        expect(code.includes(`in._fx_uv${k},`)).toBe(active);
      }
    }
  }
  const count = programs.size;
  expect(sync.resolveMeshUvs(source, base, 14)?.customShaderKey).toEqual(combined.customShaderKey);
  expect(programs.size).toBe(count);
  sync.clear();
  expect(sync.meshUvMask(base)).toBe(0);
});

it.each([
  true,
  false,
])('appends and patches UVs and positions without corrupting the skin (single weight %s)', (one) => {
  const uv1 = new Float32Array([2, 6, 1, 3]);
  const data: Record<string, Float32Array> = {
    position: new Float32Array([0, 0, 0, 1, 1, 1]),
    normal: new Float32Array([0, 1, 0, 0, 1, 0]),
    uv: new Float32Array([0, 0, 1, 1]),
    uv1,
    skinIndex: new Float32Array([2, 0, 0, 0, 3, 0, 0, 0]),
    skinWeight: new Float32Array([1, 0, 0, 0, one ? 1 : 0.75, one ? 0 : 0.25, 0, 0]),
  };
  const win = (key: string) => {
    const values = data[key];
    return values
      ? {
          data: values,
          offset: 0,
          count: 2,
          stride: values.length / 2,
          components: values.length / 2,
        }
      : undefined;
  };
  const mesh = { attributes: data, vertices: new Float32Array(16) } as unknown as MeshAsset;
  const packed = packKernelMeshFromAttributeWindows(mesh, win, (k) => data[k]);
  expect(packed.vertices).toHaveLength(40);
  const input = buildAssetBridgeMeshInput(1, mesh, packed, false, true).meshInput;
  const tail = input.uniformUvTail;
  if (!tail) throw Error('Missing UV stream');
  const target = tail.data;
  const baseWords = one ? 26 : 40;
  if (one) expect(input.vertices.buffer).toBe(target.buffer);
  else expect(target).toBe(packed.splitVertexData);
  const originalPrefix = input.vertices.slice();
  expect(tail.stream.offset).toBe(baseWords * 4);
  expect(target.slice(0, baseWords)).toEqual(input.vertices);
  expect(target.slice(baseWords)).toEqual(uv1);
  expect(meshStreamUvMask(packed.vertexStreams)).toBe(2);
  expect(packed.vertexStreams?.[1]?.offset).toBe(160);
  const hooks: MeshRangeLayoutHooks = {
    getAttributeWindow: (_, k) => win(k),
    deriveVertexLayout: () => ({
      arrayStride: 52,
      attributes: [
        { key: 'position', offset: 0, byteLength: 12 },
        { key: 'skinIndex', offset: 12, byteLength: 16 },
        { key: 'skinWeight', offset: 28, byteLength: 16 },
        { key: 'uv1', offset: 44, byteLength: 8 },
      ],
    }),
    decodeTangentFrame32() {},
  };
  const signature = buildTrackedMeshSignature(mesh, hooks, {
    vertexStrideFloats: input.vertexStrideFloats,
    skinned: true,
    hasVertexColors: false,
    topology: undefined,
    useSplitStreams: false,
    preferTangentFrame32: false,
    canonicalInterleavedAlias: false,
  });
  if (!signature) throw Error('Missing tracked signature');
  const state = {
    signature,
    uploadVertices: target,
    vertexStreams: [tail.stream],
    localAabb: new Float32Array(6),
  };
  for (const key of ['skinIndex', 'skinWeight']) {
    const decision = classifyMeshDelta(
      mesh,
      {
        handle: 1,
        revision: 2,
        removed: false,
        fields: [],
        ranges: [{ path: ['attributes', key], byteOffset: 0, byteLength: 16 }],
      },
      signature,
      undefined,
      hooks,
    );
    if (one) expect(decision).toEqual({ ok: false, reason: 'topology-or-layout-change' });
    else expect(decision.ok).toBe(true);
  }
  uv1[2] = 7;
  const patch = patchTrackedMeshVertexRanges(
    state,
    mesh,
    new Map([['uv1', [{ first: 1, end: 2 }]]]),
    hooks,
  );
  const start = baseWords * 4 + 8;
  expect(
    patch.dirtyByteRanges.some(
      (r) => r.byteOffset <= start && r.byteOffset + r.byteLength >= start + 8,
    ),
  ).toBe(true);
  expect(target.slice(0, baseWords)).toEqual(originalPrefix);
  expect(target.slice(baseWords)).toEqual(uv1);
  const expected = target.slice();
  expected[baseWords / 2] = 9;
  (data.position as Float32Array)[3] = 9;
  patchTrackedMeshVertexRanges(state, mesh, new Map([['position', [{ first: 1, end: 2 }]]]), hooks);
  expect(new Uint8Array(target.buffer)).toEqual(new Uint8Array(expected.buffer));
});

it('preserves each rigid lane when splitting positions, frames and texture coordinates', () => {
  const data: Record<string, Float32Array> = {
    position: new Float32Array([1, 2, 3, 4, 5, 6]),
    normal: new Float32Array([0, 1, 0, 0, 0, 1]),
    tangent: new Float32Array([0, 0, 1, -1, 1, 0, 0, 1]),
    uv: new Float32Array([-0, 9, 10, 11]),
    uv1: new Float32Array([2179, 0, 816, 1]),
  };
  const win = (key: string) => {
    const values = data[key];
    if (!values) return undefined;
    const components = values.length / 2;
    return { data: values, offset: 0, count: 2, stride: components, components };
  };
  const mesh = { attributes: data, vertices: new Float32Array(0) } as unknown as MeshAsset;
  const packed = packKernelMeshFromAttributeWindows(mesh, win, (k) => data[k]);
  const uniform = buildAssetBridgeMeshInput(1, mesh, packed, false, true).meshInput;
  const tail = uniform.uniformUvTail;
  if (!tail) throw Error('missing UV stream');
  expect(uniform.vertexStreams).toBeUndefined();
  expect(uniform.vertices.length).toBe(24);
  expect(tail.stream).toMatchObject({ offset: 96, arrayStride: 8, size: 16 });
  expect(tail.data.slice(0, 24)).toEqual(packed.vertices);
  expect(tail.data.slice(24)).toEqual(data.uv1);
  expect(buildAssetBridgeMeshInput(1, mesh, packed, true).meshInput.uniformUvTail).toBeUndefined();
  expect(packed.splitVertexData).toEqual(
    new Float32Array([
      1, 2, 3, 4, 5, 6, 0, 1, 0, 0, 0, 1, -1, 0, 0, 1, 1, 0, 0, 1, -0, 9, 10, 11, 2179, 0, 816, 1,
    ]),
  );
  const hooks: MeshRangeLayoutHooks = {
    getAttributeWindow: (_, k) => win(k),
    deriveVertexLayout: () => ({ arrayStride: 32, attributes: [] }),
    decodeTangentFrame32() {},
  };
  const signature = buildTrackedMeshSignature({ ...mesh, vertices: new Float32Array(16) }, hooks, {
    skinned: false,
    hasVertexColors: false,
    topology: 'triangle-list',
    useSplitStreams: false,
    preferTangentFrame32: false,
    canonicalInterleavedAlias: false,
  });
  if (!signature || !data.uv1) throw Error('Missing rigid UV signature');
  data.uv1[3] = 47;
  const patched = patchTrackedMeshVertexRanges(
    {
      signature,
      uploadVertices: tail.data,
      vertexStreams: [tail.stream],
      localAabb: new Float32Array(6),
    },
    mesh,
    new Map([['uv1', [{ first: 1, end: 2 }]]]),
    hooks,
  );
  expect(tail.data.slice(0, 24)).toEqual(packed.vertices);
  expect(tail.data.slice(24)).toEqual(data.uv1);
  expect(
    patched.dirtyByteRanges.some((r) => r.byteOffset <= 104 && r.byteOffset + r.byteLength >= 112),
  ).toBe(true);
});
