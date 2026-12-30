import type { KernelStandardMaterialInput } from '@forgeax/engine-shader/kernel-frame';
import { packMaterialParams } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import type { ShaderProgramId } from '../contract';
import {
  type MaterialPrograms,
  resolveMaterialShaderProgram,
  resolveNewMaterialSetup,
} from '../pipeline/standard-renderer-resources';

function makeFakePrograms(): MaterialPrograms {
  return {
    pbr: 10 as ShaderProgramId,
    pbrOpaque: 11 as ShaderProgramId,
    standardOnlyOpaque: 12 as ShaderProgramId,
    skinnedPbr: 13 as ShaderProgramId,
    skinnedPbrOpaque: 14 as ShaderProgramId,
    lineList: 16 as ShaderProgramId,
    lineStrip: 17 as ShaderProgramId,
    points: 18 as ShaderProgramId,
  } as unknown as MaterialPrograms;
}

describe('Transparent + alphaCutoff > 0 material shader selection & discard flags', () => {
  it('selects discard-capable PBR shader and sets canDiscard=true while keeping transparent queue=3000', () => {
    const shaders = makeFakePrograms();
    const input: KernelStandardMaterialInput = {
      key: 'vitrine-glass',
      baseColor: [1, 0, 0, 0.18],
      transparent: true,
      alphaMode: 'blend',
      alphaCutoff: 0.5,
    };

    const selected = resolveMaterialShaderProgram(input, undefined, shaders, true);
    expect(selected.shaderProgramId).toBe(shaders.pbr);

    const setup = resolveNewMaterialSetup(input, new Map(), new Map(), new Map(), shaders, true);
    expect(setup.transparent).toBe(true);
    expect(setup.masked).toBe(false);
    expect(setup.canDiscard).toBe(true);
    expect(setup.queue).toBe(3000);
    expect(setup.desc.shaderProgramId).toBe(shaders.pbr);

    const params = new Float32Array(36);
    packMaterialParams(input, params);
    const matFlags = Math.round(params[7] ?? 0);
    expect(matFlags & 1).toBe(1); // transparent
    expect(matFlags & 2).toBe(2); // alphaTest discard active
    expect(params[6]).toBe(0.5);
  });

  it('keeps plain glass in the transparent queue without marking it as discard-capable', () => {
    const shaders = makeFakePrograms();
    const input: KernelStandardMaterialInput = {
      key: 'plain-glass',
      baseColor: [1, 0, 0, 0.18],
      transparent: true,
      alphaMode: 'blend',
      alphaCutoff: 0,
    };

    const selected = resolveMaterialShaderProgram(input, undefined, shaders, true);
    expect(selected.shaderProgramId).toBe(shaders.pbr);

    const setup = resolveNewMaterialSetup(input, new Map(), new Map(), new Map(), shaders, true);
    expect(setup.transparent).toBe(true);
    expect(setup.canDiscard).toBe(false);
    expect(setup.queue).toBe(3000);
    expect(
      resolveMaterialShaderProgram(
        { ...input, transparent: false, alphaMode: 'opaque' },
        undefined,
        shaders,
        true,
      ).shaderProgramId,
    ).toBe(shaders.standardOnlyOpaque);
  });
});
