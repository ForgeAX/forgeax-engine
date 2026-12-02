import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  DataUtils,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  WebGLCoordinateSystem,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { extractDirectCameraInput } from '../direct/direct-camera-env';
import { blurCubemapBaseHalfFaces } from '../direct/direct-cube-capture';
import {
  hasCustomVertexAttributes,
  inspectGeometryAttributeLayout,
} from '../direct/direct-points-sprite';
import { hasCompileHook, hasDirectCompileHook, stockDefines } from '../glsl-stock';
import { PMREMGenerator, ShaderChunk, ShaderLib, WebGLRenderer } from '../index';

describe('direct-kernel Three.js compatibility regressions', () => {
  it('exports ShaderChunk and ShaderLib from @forgeax/engine-three', () => {
    expect(typeof ShaderChunk.lights_pars_begin).toBe('string');
    expect(typeof ShaderChunk.shadowmap_pars_fragment).toBe('string');
    expect(typeof ShaderLib.physical.fragmentShader).toBe('string');
    expect(typeof ShaderLib.standard.vertexShader).toBe('string');
  });

  it('exposes WebGLRenderer.extensions and compile / compileAsync', async () => {
    const renderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    try {
      expect(renderer.extensions.has('EXT_color_buffer_float')).toBe(true);
      expect(renderer.extensions.has('EXT_color_buffer_half_float')).toBe(true);
      expect(renderer.extensions.has('WEBGL_depth_texture')).toBe(true);
      expect(renderer.extensions.has('NON_EXISTENT_EXTENSION')).toBe(false);
      expect(renderer.extensions.get('EXT_color_buffer_float')).toEqual({});
      expect(renderer.extensions.get('NON_EXISTENT_EXTENSION')).toBeNull();
      const scene = new Scene();
      const camera = new PerspectiveCamera(60, 1, 0.1, 100);
      expect(renderer.compile(scene, camera)).toBeInstanceOf(Set);
      await expect(renderer.compileAsync(scene, camera)).resolves.toBeUndefined();
    } finally {
      await renderer.dispose();
    }
  });

  it('admits MeshPhysicalMaterial hooks and envMap in direct-kernel while preserving legacy hasCompileHook', () => {
    const envTex = new DataTexture(new Uint8Array(4), 1, 1);
    const phys = new MeshPhysicalMaterial({
      color: 0xa60205,
      clearcoat: 1,
      clearcoatRoughness: 0.012,
      envMap: envTex,
    });
    phys.onBeforeCompile = () => {};

    expect(hasCompileHook(phys)).toBe(false);
    expect(hasDirectCompileHook(phys)).toBe(true);

    const defs = stockDefines(phys, { allowVertexColors: true, allowEnvMap: true });
    expect(defs.STANDARD).toBe('');
    expect(defs.PHYSICAL).toBe('');
    expect(defs.USE_CLEARCOAT).toBe('');

    const std = new MeshStandardMaterial({ envMap: envTex });
    std.onBeforeCompile = () => {};
    expect(() => stockDefines(std)).toThrow(/envMap/);
    expect(stockDefines(std, { allowEnvMap: true }).STANDARD).toBe('');
  });

  it('extractDirectCameraInput remaps WebGL Z without mutating caller camera coordinateSystem or projectionMatrix', () => {
    const cam = new OrthographicCamera(-3, 3, 3, -3, 0, 16);
    expect(cam.coordinateSystem).toBe(WebGLCoordinateSystem);
    const originalProj = [...cam.projectionMatrix.elements];

    const viewProjOut = new Float32Array(16);
    const input = extractDirectCameraInput(cam, new Scene(), viewProjOut, {
      clearColor: new Color(0, 0, 0),
      clearAlpha: 1,
      toneMapping: 0,
      toneMappingExposure: 1,
      isRenderTarget: true,
    });

    // Caller's camera must remain untouched.
    expect(cam.coordinateSystem).toBe(WebGLCoordinateSystem);
    expect(Array.from(cam.projectionMatrix.elements)).toEqual(Array.from(originalProj));
    // Extracted projection must remap WebGL [-1, 1] Z to WebGPU [0, 1] Z.
    expect(input.proj?.[10]).toBeCloseTo(
      0.5 * (originalProj[10] ?? 0) + 0.5 * (originalProj[11] ?? 0),
      6,
    );
    expect(input.proj?.[14]).toBeCloseTo(
      0.5 * (originalProj[14] ?? 0) + 0.5 * (originalProj[15] ?? 0),
      6,
    );
  });

  it('emits fallback vertex attributes for custom GLSL Mesh layouts with custom attributes', () => {
    const geo = new BufferGeometry();
    geo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    geo.setAttribute('aW', new BufferAttribute(new Float32Array([1, 2, 3]), 1));
    expect(hasCustomVertexAttributes(geo)).toBe(true);

    const inspected = inspectGeometryAttributeLayout(geo, 'vertex');
    expect(inspected).toBeDefined();
    const layout = inspected?.layout;
    expect(layout?.inputLocations.aW).toBeGreaterThanOrEqual(0);
    // Every declared inputLocation must have a corresponding VertexState attribute slot.
    const slots = new Set(
      Array.from(layout?.vertexBufferLayout.attributes ?? [], (a) => a.shaderLocation),
    );
    for (const loc of Object.values(layout?.inputLocations ?? {})) {
      expect(slots.has(loc)).toBe(true);
    }
  });

  it('validates PMREMGenerator.fromScene sigma and blurs HDR cubemap faces when sigma > 0', async () => {
    const renderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    try {
      const pmrem = new PMREMGenerator(renderer);
      const envScene = new Scene();
      expect(() => pmrem.fromScene(envScene, -0.01)).toThrow(/sigma/);
      expect(() => pmrem.fromScene(envScene, Number.NaN)).toThrow(/sigma/);
      pmrem.dispose();
    } finally {
      await renderer.dispose();
    }

    // Verify separable Gaussian blur softens a sharp step edge on fp16 cubemap faces.
    const size = 8;
    const faceStride = size * size * 4;
    const cubeU16 = new Uint16Array(faceStride * 6);
    const oneHalf = DataUtils.toHalfFloat(1.0);
    for (let f = 0; f < 6; f++) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const idx = f * faceStride + (y * size + x) * 4;
          const v = x < size / 2 ? oneHalf : 0;
          cubeU16[idx] = v;
          cubeU16[idx + 1] = v;
          cubeU16[idx + 2] = v;
          cubeU16[idx + 3] = oneHalf;
        }
      }
    }
    blurCubemapBaseHalfFaces(cubeU16, size, 0.25);
    const leftEdge = DataUtils.fromHalfFloat(cubeU16[(0 * size + 3) * 4] ?? 0);
    const rightEdge = DataUtils.fromHalfFloat(cubeU16[(0 * size + 4) * 4] ?? 0);
    expect(leftEdge).toBeLessThan(0.95);
    expect(leftEdge).toBeGreaterThan(0.45);
    expect(rightEdge).toBeGreaterThan(0.05);
    expect(rightEdge).toBeLessThan(0.55);
  });
});
