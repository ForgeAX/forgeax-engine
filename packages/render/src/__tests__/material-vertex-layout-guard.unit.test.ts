// Restored from 9f09ae2490~1 & adapted to @forgeax/engine-geometry + render-kernel vertex layout validation guard
import { createMeshBuilder, deriveVertexBufferLayout } from '@forgeax/engine-geometry';
import { validateKernelVertexInputLayout } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

const tangentReader = `
struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  // @location(9) commented: vec4<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
};
@vertex fn vs_main(in: VertexInput, @builtin(instance_index) instance: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(in.position + in.tangent.xyz * 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }`;

describe('material pipeline vertex-layout guard (Wave E VTX-P0-2 / VTX-P1-3)', () => {
  it('rejects a line-list mesh missing @location(3) tangent before pipeline creation and admits complete layouts', () => {
    const lineMesh = createMeshBuilder({
      attributes: {
        position: new Float32Array([0, 0, 0, 1, 0, 0]),
        normal: new Float32Array([0, 0, 1, 0, 0, 1]),
        uv: new Float32Array([0, 0, 1, 0]),
      },
      indices: [0, 1],
      submeshes: [{ topology: 'line-list' }],
    })
      .build()
      .unwrap();
    const incompleteLayouts = deriveVertexBufferLayout(lineMesh.attributes);
    const missingRes = validateKernelVertexInputLayout(
      tangentReader,
      'vs_main',
      incompleteLayouts as never,
      {
        maxVertexBuffers: 8,
        maxVertexAttributes: 16,
      },
    );
    expect(missingRes.ok).toBe(false);

    const triMesh = createMeshBuilder({
      attributes: {
        position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        uv: new Float32Array([0, 0, 1, 0, 0, 1]),
        tangent: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
      },
      indices: [0, 1, 2],
    })
      .build()
      .unwrap();
    const completeLayouts = deriveVertexBufferLayout(triMesh.attributes);
    const okRes = validateKernelVertexInputLayout(
      tangentReader,
      'vs_main',
      completeLayouts as never,
      {
        maxVertexBuffers: 8,
        maxVertexAttributes: 16,
      },
    );
    expect(okRes.ok).toBe(true);
  });
});
