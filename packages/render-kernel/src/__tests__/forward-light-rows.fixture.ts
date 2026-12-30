import type { KernelStandardAtmosphereAerialInput } from '@forgeax/engine-shader/kernel-frame';
import { expect } from 'vitest';
import {
  type KernelStandardLightInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import type { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

/** Each light owns one color channel. This catches missing, stale and duplicate contributions. */
export async function verifyForwardLightRows(kernel: WasmWgpuRenderKernel): Promise<void> {
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  try {
    const size = 48;
    const camPos: [number, number, number] = [0, 0, 2.4];
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const vp = new Float32Array(16);
    kernelMat4LookAt(view, camPos, [0, 0, 0], [0, 1, 0]);
    kernelMat4Perspective(proj, Math.PI / 3, 1, 0.1, 30);
    kernelMat4Multiply(vp, proj, view);
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    renderer
      .ensureMesh({
        key: 'quad',
        vertices: packKernelMeshVertices(
          [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
          [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
          [0, 0, 1, 0, 1, 1, 0, 1],
        ),
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      })
      .unwrap();
    renderer
      .ensureMaterial({ key: 'lit', baseColor: [0.25, 0.25, 0.25, 1], roughness: 0.9, metallic: 0 })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'glass',
        transparent: true,
        baseColor: [0.25, 0.25, 0.25, 0.7],
        roughness: 0.9,
        metallic: 0,
      })
      .unwrap();
    const red = {
      id: 1,
      kind: 'directional',
      intensity: 2,
      direction: [0, 0, -1],
      color: [1, 0, 0],
    } as const;
    const green = { ...red, id: 2, color: [0, 1, 0] } as const;
    const blue = {
      id: 3,
      kind: 'point',
      intensity: 2,
      position: [0, 0, 1],
      range: 5,
      color: [0, 0, 1],
    } as const;
    let ticket = 9810;
    const sample = async (
      lights: readonly KernelStandardLightInput[],
      grid = true,
      maxLocalLights?: number,
      materialKey = 'lit',
      atmosphereAerial?: KernelStandardAtmosphereAerialInput,
    ) => {
      ticket++;
      renderer
        .renderFrame({
          width: size,
          height: size,
          // A filmic tone curve mixes RGB and would invalidate the one-channel reference.
          camera: {
            viewProj: vp,
            position: camPos,
            near: 0.1,
            far: 30,
            tonemap: 'none',
            exposure: 1,
            ...(grid ? { view, proj } : {}),
          },
          lights,
          atmosphereAerial,
          maxLocalLights,
          objects: [{ entityId: 1, meshKey: 'quad', materialKey, worldMatrix: identity }],
          readbackTicketId: ticket,
        })
        .unwrap();
      const { pixels } = (await kernel.readbackTicket(ticket)).unwrap();
      const i = 4 * (size + 1) * (size / 2);
      return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0] as const;
    };
    // With zero extinction and no aerial perspective only the supplied ground RGB
    // can attenuate the surface. Zero red is a valid value, not an absent sun.
    const aerial: KernelStandardAtmosphereAerialInput = {
      sunDirection: [0, 0, 1],
      sunColor: [1, 1, 1],
      sunIntensity: 2,
      planetRadius: 6360000,
      atmosphereHeight: 60000,
      rayleighScattering: [0, 0, 0],
      rayleighScaleHeight: 8000,
      mieScattering: 0,
      mieAbsorption: 0,
      mieAnisotropy: 0,
      mieScaleHeight: 1200,
      absorption: [0, 0, 0],
      absorptionPeakHeight: 25000,
      absorptionHalfWidth: 15000,
      multipleScattering: 0,
      exposureScale: 1,
      aerialPerspectiveDistanceScale: 0,
      groundSolarTransmittance: [0, 0.5, 1],
      sunLightIndex: 2,
    };
    const white = { ...green, color: [1, 1, 1] as const };
    const filtered = { ...green, color: [0, 0.5, 1] as const };
    for (const material of ['lit', 'glass']) {
      const expectedGround = await sample([blue, red, filtered], false, undefined, material);
      const expectedSpace = await sample([blue, red, white], false, undefined, material);
      expect(expectedSpace[0]).toBeGreaterThan(expectedGround[0]);
      for (const grid of [false, true]) {
        const draw = (sun: KernelStandardLightInput) =>
          sample([blue, red, sun], grid, undefined, material, aerial);
        expect(await draw(white)).toEqual(expectedGround);
        const pixel = { ...white, perPixelAtmosphereTransmittance: true };
        expect(await draw(pixel)).toEqual(expectedSpace);
        // Grazing sunlight crosses enough air to extinguish only the red channel.
        const absorbed = await sample([blue, red, pixel], grid, undefined, material, {
          ...aerial,
          rayleighScattering: [0.0005, 0, 0],
        });
        expect(absorbed).toEqual([expectedGround[0], expectedSpace[1], expectedSpace[2]]);
        expect(await draw(white)).toEqual(expectedGround);
      }
      // A dropped local row makes the uploaded texture index differ from the scene index.
      const overflow = [blue, { ...blue, id: 4 }, red, white];
      expect(await sample(overflow, true, 1, material, { ...aerial, sunLightIndex: 3 })).toEqual(
        expectedGround,
      );
      expect(await sample([blue, red, white], true, undefined, material)).toEqual(expectedSpace);
    }
    const unlit = await sample([]);
    const r = await sample([red]);
    const g = await sample([green]);
    const b = await sample([blue]);
    const expected = [r[0], g[1], b[2]];
    for (const [i, value] of expected.entries())
      expect(value).toBeGreaterThan((unlit[i] ?? 0) + 16);
    const mixed = await sample([blue, red, green]);
    expect(mixed).toEqual(expected);
    expect(await sample([green, blue, red])).toEqual(mixed);
    expect(await sample([blue, red, green], false)).toEqual(mixed);
    const directions = [r[0], g[1], unlit[2]];
    expect(await sample([green, red])).toEqual(directions);
    expect(await sample([blue, red, green], true, 0)).toEqual(directions);
    expect(await sample([blue, { ...blue, id: 4 }, red, green], true, 1)).toEqual(mixed);
    expect(await sample([red])).toEqual(r);
    expect(await sample([])).toEqual(unlit);
    const transparent = (lights: readonly KernelStandardLightInput[], grid = true) =>
      sample(lights, grid, undefined, 'glass');
    const through = await transparent([red, green, blue]);
    expect(through[2]).toBeGreaterThan((await transparent([red, green]))[2] + 8);
    expect(await transparent([blue, green, red], false)).toEqual(through);
  } finally {
    renderer.dispose();
  }
}
