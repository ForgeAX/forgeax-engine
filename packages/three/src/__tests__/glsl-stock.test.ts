import {
  Color,
  DataTexture,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThreeCompatibilityError } from '../compatibility-error';
import {
  compileHookedShader,
  hasCompileHook,
  hookedProgramKey,
  hookedShader,
  stockSamplers,
  translateHookedStandard,
} from '../glsl-stock';

const translate = async (material: MeshStandardMaterial) => {
  const { shader } = await compileHookedShader(material);
  return translateHookedStandard(material, shader, hookedProgramKey(material, shader));
};

describe('hooked standard material programs', () => {
  it('admits a Standard, Lambert or Basic material whose hook was replaced', () => {
    const plain = new MeshStandardMaterial();
    const hooked = new MeshStandardMaterial();
    hooked.onBeforeCompile = () => {};
    const basic = new MeshBasicMaterial();
    basic.onBeforeCompile = () => {};
    const physical = new MeshPhysicalMaterial();
    physical.onBeforeCompile = () => {};
    expect(hasCompileHook(plain)).toBe(false);
    expect(hasCompileHook(hooked)).toBe(true);
    expect(hasCompileHook(basic)).toBe(true);
    expect(hasCompileHook(physical)).toBe(false);
  });

  it("hands the hook r187's standard program and keeps the uniforms it adds live", async () => {
    const wet = { value: 0.25 };
    const map = new DataTexture(new Uint8Array(4), 1, 1);
    const material = new MeshStandardMaterial({ color: new Color(1, 0.5, 0.25), roughness: 0.4 });
    let seen = '';
    material.onBeforeCompile = (shader) => {
      seen = shader.fragmentShader;
      shader.uniforms.uWet = wet;
      shader.uniforms.uMask = { value: map };
    };
    expect(hookedShader(material)).toBeUndefined();
    const { shader, refresh } = await compileHookedShader(material);
    expect(seen).toContain('#include <lights_fragment_end>');
    expect(hookedShader(material)).toBe(shader);
    expect(shader.uniforms.uWet).toBe(wet);
    expect(shader.uniforms.roughness?.value).toBe(0.4);
    expect((shader.uniforms.diffuse?.value as Color).getHex()).toBe(material.color.getHex());
    // The hook's texture and the placeholder for r187's unused lookup table.
    expect(stockSamplers(shader).map(([name]) => name)).toEqual(['dfgLUT', 'uMask']);
    material.roughness = 0.9;
    refresh();
    expect(shader.uniforms.roughness?.value).toBe(0.9);
  });

  it('keys a program by its edited source, its material defines and its samplers', async () => {
    const make = (edit: string, flat = false) => {
      const material = new MeshStandardMaterial({ flatShading: flat });
      material.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>\n${edit}`,
        );
      };
      return material;
    };
    const key = async (material: MeshStandardMaterial) =>
      hookedProgramKey(material, (await compileHookedShader(material)).shader);
    const first = await key(make('roughnessFactor = 0.1;'));
    expect(await key(make('roughnessFactor = 0.1;'))).toBe(first);
    expect(await key(make('roughnessFactor = 0.2;'))).not.toBe(first);
    expect(await key(make('roughnessFactor = 0.1;', true))).not.toBe(first);
  });

  it('translates a fragment edit into a Surface with a finish and no vertex hook', async () => {
    const material = new MeshStandardMaterial();
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uWet = { value: 0.5 };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uWet;')
        .replace(
          '#include <roughnessmap_fragment>',
          '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.05, uWet);',
        );
    };
    const program = await translate(material);
    expect(program.surface).toBe(true);
    expect(program.deforms).toBe(false);
    expect(program.source).toContain('fn evaluate_surface(input : SurfaceInput) -> SurfaceData');
    expect(program.source).toContain('fn finish_surface(');
    expect(program.source).not.toContain('fn deform_vertex(');
    // The Surface owns no binding: the engine declares the block and the textures.
    expect(program.source).not.toMatch(/@group\(\d+\)/);
    expect(program.members.map((member) => member.name)).toContain('uWet');
    expect(program.parameters.at(-1)).toEqual({ name: 'dfgLUT', type: 'texture' });
  });

  it('translates a vertex edit into deform_vertex with its own varying', async () => {
    const material = new MeshStandardMaterial();
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying float vBand;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\ntransformed.y += 0.25;\nvBand = position.x;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vBand;')
        .replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(vBand);',
        );
    };
    const program = await translate(material);
    expect(program.deforms).toBe(true);
    expect(program.source).toContain(
      'fn deform_vertex(input : SurfaceVertexInput) -> SurfaceVertex',
    );
    expect(program.source).toContain('varyings.vBand');
  });

  it('rejects material state the hooked program cannot be given', async () => {
    const material = new MeshStandardMaterial({ vertexColors: true });
    material.onBeforeCompile = () => {};
    const { shader } = await compileHookedShader(material);
    expect(() => hookedProgramKey(material, shader)).toThrow(ThreeCompatibilityError);
  });

  it('reports a GLSL error in the hook as an invalid program', async () => {
    const material = new MeshStandardMaterial();
    material.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nroughnessFactor = missing;',
      );
    };
    await expect(translate(material)).rejects.toThrow(/onBeforeCompile/);
  });
});
