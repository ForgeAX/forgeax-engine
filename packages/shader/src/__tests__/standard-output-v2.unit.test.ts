import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { compileShader } from '../../../shader-compiler/src/compile';
import { createFilmicLut, FILMIC_LUT_SIZE } from '../kernel-frame/filmic-lut';
import { kernelErr, ok, type TextureId } from '../kernel-frame/kernel-primitives';
import {
  isBoundedFilmic,
  isPlainSpatialFinish,
  selectSrgbGrade,
} from '../kernel-frame/standard-output-v2-passes';
import { STANDARD_OUTPUT_V2_PARAMS_LAYOUT } from '../standard-output';
import {
  buildStandardOutputKernelWgsl,
  buildStandardOutputV2KernelWgsl,
  createNeutralStandardOutputCandidateBytes,
  packStandardOutputCandidate,
  STANDARD_OUTPUT_CANDIDATE_BYTE_SIZE,
  STANDARD_OUTPUT_NEUTRAL_CANDIDATE,
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_GAMUT,
  STANDARD_OUTPUT_V2_PARAMS_FLOATS,
  STANDARD_OUTPUT_V2_WGSL,
  selectStandardOutputV2EntryPoint,
} from '../standard-output-source';
import { TONEMAP_PARAMS_LAYOUT, TONEMAP_SHADER_MODE } from '../tonemap';

const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const imports = {
  'forgeax_view::common': source('common.wgsl'),
  'forgeax_view::output_encoding': source('output-encoding.wgsl'),
  'forgeax_view::tone_mapping': source('tone-mapping.wgsl'),
  'forgeax_view::smaa_blend': source('smaa-blend.wgsl'),
};

it('publishes finite native Grade/Final entries with only their selected resource reads', async () => {
  const result = await compileShader(source('standard-output-v2.wgsl'), { imports });
  if (!result.ok) throw result.error;
  const entries = result.value.reflection.entryPoints;
  if (entries === undefined) throw Error('Native output compilation omitted selected entry reads');
  for (const name of [
    'fs_grade',
    'fs_grade_srgb',
    'fs_grade_filmic_lut',
    'fs_grade_filmic_lut_gamma',
    'fs_grade_filmic_lut_bloom',
    'fs_grade_srgb_filmic',
    'fs_grade_lut',
    'fs_grade_bloom',
    'fs_grade_lut_bloom',
    'fs_encode',
    'fs_smaa_encode',
    'fs_final',
    'fs_final_fxaa',
    'fs_scene_fxaa',
    'fs_spatial_finish',
  ]) {
    const entry = entries.find((entry) => entry.name === name && entry.stage === 'fragment');
    expect(entry, name).toBeDefined();
    const reads = entry?.bindings.map((read) => `${read.group}:${read.binding}`).sort();
    expect(reads).toContain('0:0');
    expect(reads?.includes('0:1')).toBe(name !== 'fs_smaa_encode');
    expect(reads).toContain('0:2');
    expect(reads?.includes('0:3')).toBe(name.startsWith('fs_grade'));
    expect(reads?.includes('1:0')).toBe(name.includes('lut'));
    expect(reads?.includes('1:1')).toBe(name.includes('lut'));
    expect(reads?.includes('0:4')).toBe(name.includes('bloom') || name === 'fs_smaa_encode');
    for (const binding of [5, 6, 7, 8]) expect(reads).not.toContain(`0:${binding}`);
    expect(entry?.effects).toEqual({
      mayDiscard: false,
      writesDepth: false,
      writesSampleMask: false,
      writesStorage: false,
    });
  }
  expect(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize).toBe(160);
  expect(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.policyOffset + 16).toBe(
    STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize,
  );
  const uniform = result.value.reflection.boundGlobals.find(
    (global) => global.group === 0 && global.binding === 2,
  );
  expect(uniform?.span).toBe(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize);
  expect(uniform?.members?.map((member) => [member.name, member.offset])).toEqual([
    ['exposureTone', 0],
    ['whiteBalanceR', 16],
    ['whiteBalanceG', 32],
    ['whiteBalanceB', 48],
    ['fringeLut', 64],
    ['bloom', 80],
    ['vignette', 96],
    ['vignetteColor', 112],
    ['finish', 128],
    ['policy', 144],
  ]);
  expect(TONEMAP_PARAMS_LAYOUT.byteSize).toBe(32);
});

it('publishes self-contained STANDARD_OUTPUT_V2_WGSL and candidate helpers without custom shims', () => {
  expect(buildStandardOutputV2KernelWgsl()).toBe(STANDARD_OUTPUT_V2_WGSL);
  expect(buildStandardOutputKernelWgsl()).toBe(STANDARD_OUTPUT_V2_WGSL);
  expect(STANDARD_OUTPUT_V2_WGSL).not.toMatch(/^\s*#(?:import|define_import_path)/m);
  expect(STANDARD_OUTPUT_V2_WGSL).not.toContain('struct OutputUniform');
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('struct StandardOutputV2Params');
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('fn ditherUnorm8(');
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('fn toOutputGamut(');
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('fn mapTone(');
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('fn smaaBlend(');
  // WebGL2 / GLSL ES 3.00 portability invariants: no storage buffers or multisampled depth textures.
  expect(STANDARD_OUTPUT_V2_WGSL).not.toContain('var<storage');
  expect(STANDARD_OUTPUT_V2_WGSL).not.toContain('texture_depth_multisampled_2d');

  for (const fragment of Object.values(STANDARD_OUTPUT_V2_ENTRY_POINTS)) {
    expect(STANDARD_OUTPUT_V2_WGSL).toContain(`@fragment fn ${fragment}(`);
  }
  expect(STANDARD_OUTPUT_V2_WGSL).toContain('@vertex fn vs_main(');

  expect(STANDARD_OUTPUT_V2_PARAMS_FLOATS).toBe(40);
  expect(STANDARD_OUTPUT_V2_DITHER_POLICY).toEqual({ off: 0, atFinish: 1, atEncoding: 2 });
  expect(STANDARD_OUTPUT_V2_GAMUT).toEqual({ srgb: 0, displayP3: 1 });
  expect(selectStandardOutputV2EntryPoint({ kind: 'grade' })).toBe('fs_grade');
  expect(selectStandardOutputV2EntryPoint({ kind: 'grade', bloom: true })).toBe('fs_grade_bloom');
  expect(selectStandardOutputV2EntryPoint({ kind: 'grade', lut: true })).toBe('fs_grade_lut');
  expect(selectStandardOutputV2EntryPoint({ kind: 'grade', lut: true, bloom: true })).toBe(
    'fs_grade_lut_bloom',
  );
  expect(selectStandardOutputV2EntryPoint({ kind: 'encode' })).toBe('fs_encode');
  expect(selectStandardOutputV2EntryPoint({ kind: 'encode', smaa: true })).toBe('fs_smaa_encode');
  expect(selectStandardOutputV2EntryPoint({ kind: 'final' })).toBe('fs_final');
  expect(selectStandardOutputV2EntryPoint({ kind: 'final', fxaa: true })).toBe('fs_final_fxaa');

  const neutralBytes = createNeutralStandardOutputCandidateBytes();
  expect(neutralBytes.byteLength).toBe(16);
  const neutralFloats = new Float32Array(neutralBytes.buffer);
  expect(Array.from(neutralFloats)).toEqual([
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[0],
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[1],
    Math.fround(STANDARD_OUTPUT_NEUTRAL_CANDIDATE[2]),
    STANDARD_OUTPUT_NEUTRAL_CANDIDATE[3],
  ]);

  const packed = new Float32Array(4);
  packStandardOutputCandidate(packed, 2.5, 1.25, 0.35, true);
  expect(packed[0]).toBeCloseTo(2.5, 6);
  expect(packed[1]).toBeCloseTo(1.25, 6);
  expect(packed[2]).toBeCloseTo(0.35, 6);
  expect(packed[3]).toBe(1);
});

it('compiles self-contained STANDARD_OUTPUT_V2_WGSL through Naga for all output entry points', async () => {
  const compiled = await compileShader(STANDARD_OUTPUT_V2_WGSL);
  if (!compiled.ok) throw compiled.error;
  const entries = compiled.value.reflection.entryPoints;
  if (entries === undefined) throw Error('Self-contained V2 compilation omitted entryPoints');

  const allFragmentEntries = Object.values(STANDARD_OUTPUT_V2_ENTRY_POINTS);
  expect(allFragmentEntries).toHaveLength(15);
  for (const fragment of allFragmentEntries) {
    const pairResult = await compileShader(STANDARD_OUTPUT_V2_WGSL, {
      renderEntries: { vertex: 'vs_main', fragment, colorFormats: ['rgba8unorm'] },
    });
    expect(pairResult.ok, `renderEntries validation failed for ${fragment}`).toBe(true);

    const entry = entries.find((e) => e.name === fragment && e.stage === 'fragment');
    expect(entry, fragment).toBeDefined();
    const reads = entry?.bindings.map((r) => `${r.group}:${r.binding}`).sort();
    expect(reads).toContain('0:0');
    expect(reads?.includes('0:1')).toBe(fragment !== 'fs_smaa_encode');
    expect(reads).toContain('0:2');
    expect(reads?.includes('0:3')).toBe(fragment.startsWith('fs_grade'));
    expect(reads?.includes('0:4')).toBe(
      fragment.includes('bloom') || fragment === 'fs_smaa_encode',
    );
    expect(reads?.includes('1:0')).toBe(fragment.includes('lut'));
    expect(reads?.includes('1:1')).toBe(fragment.includes('lut'));
  }

  const uniform = compiled.value.reflection.boundGlobals.find(
    (g) => g.group === 0 && g.binding === 2,
  );
  expect(uniform?.span).toBe(160);
  const candidate = compiled.value.reflection.boundGlobals.find(
    (g) => g.group === 0 && g.binding === 3,
  );
  expect(candidate?.addressSpace).toBe('uniform');
  expect(candidate?.resourceKind).toBe('buffer');
  expect(STANDARD_OUTPUT_CANDIDATE_BYTE_SIZE).toBe(16);
});

it('only selects compact sRGB grading for a neutral opaque encoding pass', () => {
  const f = new Float32Array(STANDARD_OUTPUT_V2_PARAMS_FLOATS);
  const u = new Uint32Array(f.buffer);
  f[4] = f[9] = f[14] = 1;
  u[36] = STANDARD_OUTPUT_V2_GAMUT.srgb;
  u[38] = STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding;
  const choose = () => selectSrgbGrade(f, u);
  expect(choose()).toBe(STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeSrgb);
  for (const index of [4, 5, 6, 8, 9, 10, 12, 13, 14, 16, 17, 23, 24, 36, 37]) {
    const previous = u[index] ?? 0;
    f[index] = 0.25;
    expect(choose(), String(index)).toBeUndefined();
    u[index] = previous;
  }
  u[38] = STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish;
  u[39] = 1;
  expect(choose()).toBeUndefined();
  f[22] = 1 / 255;
  expect(choose()).toBe(STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeSrgbFilmic);
  f[32] = 0.1;
  expect(choose()).toBeUndefined();
  f[32] = 0;
  u[38] = STANDARD_OUTPUT_V2_DITHER_POLICY.off;
  expect(choose()).toBeUndefined();
});

it('keeps other curves and unbounded exposure on analytic grading when a view changes', () => {
  const f = new Float32Array(STANDARD_OUTPUT_V2_PARAMS_FLOATS);
  f.set([1, 1, 4, TONEMAP_SHADER_MODE.filmic]);
  expect(isBoundedFilmic(f)).toBe(true);
  f[3] = TONEMAP_SHADER_MODE.acesFilmic;
  expect(isBoundedFilmic(f)).toBe(false);
  f[3] = TONEMAP_SHADER_MODE.filmic;
  for (const scale of [0, -1, 1.0001, Infinity, Number.NaN]) {
    f[0] = scale;
    expect(isBoundedFilmic(f)).toBe(false);
  }
  f[0] = 2;
  f[1] = 0.5;
  expect(isBoundedFilmic(f)).toBe(true);
  f[1] = 0.51;
  expect(isBoundedFilmic(f)).toBe(false);
});

it('uploads the Filmic volume only on demand and retires it once', () => {
  const n = FILMIC_LUT_SIZE;
  const id = 72 as TextureId;
  let uploads = 0;
  const retired: TextureId[] = [];
  const lut = createFilmicLut({
    createTexture(desc, bytes) {
      uploads++;
      expect(desc).toMatchObject({ width: n, height: n, arrayLayerCount: n, dimension: '3d' });
      expect(bytes).toHaveLength(n ** 3 * 4);
      expect(bytes?.slice(0, 4)).toEqual(new Uint8Array([0, 0, 0, 255]));
      expect(bytes?.at(-1)).toBe(255);
      return ok(id);
    },
    destroyTexture(handle) {
      retired.push(handle);
      return ok(undefined);
    },
  });
  expect(uploads).toBe(0);
  expect(lut.get()).toBe(id);
  expect(lut.get()).toBe(id);
  expect(uploads).toBe(1);
  lut.dispose();
  lut.dispose();
  expect(retired).toEqual([id]);
  expect(lut.get()).toBeUndefined();
});

it('keeps the bounded sRGB and full-range 10-bit Filmic volumes distinct and retires each once', () => {
  const uploads: string[] = [];
  const retired: TextureId[] = [];
  const lut = createFilmicLut({
    createTexture(desc, bytes) {
      uploads.push(desc.label ?? '');
      if (desc.label?.includes('gamma22')) {
        expect(bytes).toHaveLength(FILMIC_LUT_SIZE ** 3 * 4);
        const first = bytes && new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
        expect(first).toBe((3 << 30) >>> 0);
      }
      return ok(uploads.length as TextureId);
    },
    destroyTexture(handle) {
      retired.push(handle);
      return ok(undefined);
    },
  });
  expect(lut.get('gamma22')).toBe(1);
  expect(lut.get()).toBe(2);
  expect(lut.get('gamma22')).toBe(1);
  expect(uploads).toEqual(['standard.filmic-gamma22-lut', 'standard.filmic-srgb-lut']);
  lut.dispose();
  expect(retired).toEqual([1, 2]);
});

it('does not retry a rejected Filmic volume on every frame', () => {
  let attempts = 0;
  const lut = createFilmicLut({
    createTexture() {
      attempts++;
      return kernelErr('kernel-budget-exceeded', 'test', '3D texture', 'analytic fallback');
    },
    destroyTexture() {
      throw Error('No texture has been admitted');
    },
  });
  expect(lut.get()).toBeUndefined();
  expect(lut.get()).toBeUndefined();
  lut.dispose();
  expect(attempts).toBe(1);
});

it('rechecks the display operations before reusing the two-binding spatial blit', () => {
  const f = new Float32Array(STANDARD_OUTPUT_V2_PARAMS_FLOATS);
  const u = new Uint32Array(f.buffer);
  for (const policy of [
    STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding,
    STANDARD_OUTPUT_V2_DITHER_POLICY.off,
  ]) {
    u[38] = policy;
    expect(isPlainSpatialFinish(f, u)).toBe(true);
    for (const index of [23, 32, 34]) {
      f[index] = 0.5;
      expect(isPlainSpatialFinish(f, u)).toBe(false);
      f[index] = 0;
      expect(isPlainSpatialFinish(f, u)).toBe(true);
    }
  }
  u[38] = STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish;
  expect(isPlainSpatialFinish(f, u)).toBe(false);
  u[38] = 42;
  expect(isPlainSpatialFinish(f, u)).toBe(false);
});
