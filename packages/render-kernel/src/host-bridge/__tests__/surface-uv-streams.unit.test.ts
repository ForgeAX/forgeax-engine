import type { KernelSceneSource } from '@forgeax/engine-shader/kernel-srp';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { KernelCustomSurfaceSync } from '../custom-surface-sync.js';
import {
  buildTrackedMeshSignature,
  type MeshRangeLayoutHooks,
  patchTrackedMeshVertexRanges,
} from '../mesh-ranges.js';
import { meshStreamUvMask, packKernelMeshFromAttributeWindows } from '../vertex-streams.js';

it('specializes the same Surface for missing, sparse and combined mesh UVs without a vertex hook', () => {
  const sync = new KernelCustomSurfaceSync();
  const programs = new Map<string, string>();
  const source = {
    registerCustomShader(
      k: string,
      p: string | { forwardBody: string },
      opts?: { temporalVariant?: { build: () => { code: string } } },
    ) {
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
  const count = programs.size;
  expect(sync.resolveMeshUvs(source, base, 14)?.customShaderKey).toEqual(combined.customShaderKey);
  expect(programs.size).toBe(count);
  sync.clear();
  expect(sync.meshUvMask(base)).toBe(0);
});

it('appends UVs after all skin rows and patches them without corrupting joints or weights', () => {
  const uv1 = new Float32Array([2, 6, 1, 3]);
  const data: Record<string, Float32Array> = {
    position: new Float32Array([0, 0, 0, 1, 1, 1]),
    normal: new Float32Array([0, 1, 0, 0, 1, 0]),
    uv: new Float32Array([0, 0, 1, 1]),
    uv1,
    skinIndex: new Float32Array([2, 0, 0, 0, 3, 0, 0, 0]),
    skinWeight: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]),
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
  const target = packed.splitVertexData;
  if (!target) throw Error('Missing split data');
  expect(target.slice(0, 40)).toEqual(packed.vertices);
  expect(packed.vertexStreams?.[1]?.offset).toBe(160);
  expect(meshStreamUvMask(packed.vertexStreams)).toBe(2);
  expect(target.slice(40)).toEqual(uv1);
  const hooks: MeshRangeLayoutHooks = {
    getAttributeWindow: (_, k) => win(k),
    deriveVertexLayout: () => ({ arrayStride: 32, attributes: [] }),
    decodeTangentFrame32() {},
  };
  const signature = buildTrackedMeshSignature(mesh, hooks, {
    skinned: true,
    hasVertexColors: false,
    topology: 'triangle-list',
    useSplitStreams: false,
    preferTangentFrame32: false,
    canonicalInterleavedAlias: false,
  });
  if (!signature) throw Error('Missing tracked signature');
  uv1[2] = 7;
  const patch = patchTrackedMeshVertexRanges(
    {
      signature,
      uploadVertices: target,
      vertexStreams: packed.vertexStreams,
      localAabb: new Float32Array(6),
    },
    mesh,
    new Map([['uv1', [{ first: 1, end: 2 }]]]),
    hooks,
  );
  expect(
    patch.dirtyByteRanges.some((r) => r.byteOffset <= 168 && r.byteOffset + r.byteLength >= 176),
  ).toBe(true);
  expect(target.slice(0, 40)).toEqual(packed.vertices);
  expect(target.slice(40)).toEqual(uv1);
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
  expect(packed.splitVertexData).toEqual(
    new Float32Array([
      1, 2, 3, 4, 5, 6, 0, 1, 0, 0, 0, 1, -1, 0, 0, 1, 1, 0, 0, 1, -0, 9, 10, 11, 2179, 0, 816, 1,
    ]),
  );
});
