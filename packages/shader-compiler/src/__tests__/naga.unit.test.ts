// Consolidated by feat-20260609-test-pool-startup-reduction-merge-tiny-test-files
// biome-ignore-all lint/complexity/noUselessLoneBlockStatements: scope isolation between merged source files
//
// Source files (N=5):
//   - packages/naga/src/__tests__/compose.test.ts
//   - packages/naga/src/__tests__/emit_reflection.test.ts
//   - packages/naga/src/__tests__/errors.test.ts
//   - packages/naga/src/__tests__/parse.test.ts
//   - packages/naga/src/__tests__/validate.test.ts
//
// Paradigm: each block-scoped describe('<source-filename>.test.ts', ...) preserves
// source as ancestorTitles[0]. Top-level imports merged + deduped.
//
// Naga packages share a common vi.mock('@forgeax/engine-render-wasm/composer') pattern.
// Merged into one unified mock that provides all needed functions.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFailed } from '../naga/errors.js';

const _parse = vi.fn();
const _validate = vi.fn();
const _emit_reflection = vi.fn();
const _compose = vi.fn();

vi.mock('@forgeax/engine-render-wasm/composer', () => ({
  ensureReady: vi.fn(async () => ({
    parse: _parse,
    validate: _validate,
    emit_reflection: _emit_reflection,
    compose_shader: _compose,
  })),
}));

{
  // ─── from compose.test.ts ───

  describe('compose.test.ts', () => {
    describe('@forgeax/engine-shader-compiler/naga composeShader wrapper', () => {
      beforeEach(() => {
        _compose.mockReset();
        _parse.mockReset();
        _validate.mockReset();
        _emit_reflection.mockReset();
        vi.resetModules();
      });

      afterEach(() => {
        vi.clearAllMocks();
      });

      it('forwards entry + JSON-stringified imports + defines to wasm compose_shader and returns the composed WGSL string (basic #import happy path)', async () => {
        const entry = [
          '#import forgeax_pbr::brdf',
          '@vertex fn vs() -> @builtin(position) vec4<f32> { return brdf::sample(); }',
        ].join('\n');
        const imports = {
          'forgeax_pbr::brdf': [
            '#define_import_path forgeax_pbr::brdf',
            'fn sample() -> vec4<f32> { return vec4<f32>(0.0); }',
          ].join('\n'),
        };
        const defines = { FOO: true };
        const composed = '// composed wgsl\nfn sample() -> vec4<f32> { return vec4<f32>(0.0); }';
        _compose.mockReturnValueOnce(composed);

        const { composeShader } = await import('../naga/index.js');
        const out = await composeShader(entry, imports, defines);

        expect(out).toBe(composed);
        expect(_compose).toHaveBeenCalledTimes(1);
        const call = _compose.mock.calls[0];
        if (!call) throw new Error('compose_shader mock was not called');
        const [forwardedEntry, forwardedImportsJson, forwardedDefinesJson] = call;
        expect(forwardedEntry).toBe(entry);
        expect(JSON.parse(forwardedImportsJson)).toEqual(imports);
        expect(JSON.parse(forwardedDefinesJson)).toEqual(defines);
      });

      it('propagates shader-import-not-found: prefix error from wasm compose_shader JsError', async () => {
        const entry =
          '#import forgeax_missing::mod\n@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }';
        _compose.mockImplementationOnce(() => {
          throw new Error('shader-import-not-found: module forgeax_missing::mod not registered');
        });

        const { composeShader } = await import('../naga/index.js');
        await expect(composeShader(entry, {}, {})).rejects.toThrow(/shader-import-not-found:/);
      });

      it('passes #ifdef defines through to wasm so the upstream composer can eliminate branches (define=true branch retained; define=false branch dropped)', async () => {
        const entry = [
          '#ifdef WANT_FOO',
          'fn foo() -> f32 { return 1.0; }',
          '#endif',
          '#ifdef WANT_BAR',
          'fn bar() -> f32 { return 2.0; }',
          '#endif',
        ].join('\n');

        const composed = 'fn foo() -> f32 { return 1.0; }';
        _compose.mockReturnValueOnce(composed);

        const { composeShader } = await import('../naga/index.js');
        const out = await composeShader(entry, {}, { WANT_FOO: true, WANT_BAR: false });

        expect(out).toBe(composed);
        const call = _compose.mock.calls[0];
        if (!call) throw new Error('compose_shader mock was not called');
        const [, , forwardedDefinesJson] = call;
        expect(JSON.parse(forwardedDefinesJson)).toEqual({ WANT_FOO: true, WANT_BAR: false });
      });
    });
  });
}

{
  // M3 characterization: the raw Naga reader must consume only the generic
  // shader-reflection/3 wire. Material meaning is selected by shader-compiler.
  describe('shader-reflection/3 generic bound-global wire', () => {
    const valueDescriptor = {
      kind: 'scalar',
      scalarKind: 'float',
      width: 4,
      byteSize: 4,
      alignment: 4,
    } as const;
    const valueMember = {
      name: 'roughness',
      type: 'f32',
      offset: 0,
      size: 4,
      alignment: 4,
      typeDescriptor: valueDescriptor,
    } as const;
    const uniformDescriptor = {
      kind: 'struct',
      name: 'SurfaceParameters',
      span: 16,
      byteSize: 16,
      alignment: 4,
      members: [valueMember],
    } as const;
    const uniform = {
      group: 1,
      binding: 0,
      addressSpace: 'uniform',
      resourceKind: 'buffer',
      visibility: 3,
      name: 'surfaceParameters',
      members: [valueMember],
      span: 16,
      elementType: 'struct',
      typeDescriptor: uniformDescriptor,
    };
    const texture = {
      group: 1,
      binding: 3,
      addressSpace: 'handle',
      resourceKind: 'texture',
      visibility: 2,
      name: 'albedoTexture',
    };
    const generic = {
      schemaVersion: 'shader-reflection/3',
      boundGlobals: [uniform, texture],
      uvSetCount: 0,
    };
    const resourceFacts = {
      ...generic,
      boundGlobals: [
        { ...uniform, resourceAccess: 'read-only' },
        {
          ...texture,
          resourceAccess: 'read-only',
          textureClass: 'sampled',
          sampleType: 'unfilterable-float',
          viewDimension: '2d',
          multisampled: false,
        },
      ],
    };

    it('rejects malformed native binding projections at the reflection boundary', async () => {
      const { parseReflectionWithBindings } = await import('../naga/index.js');
      for (const bindings of [[null], [{}], [{ entries: [null] }], [{ entries: [{}] }]]) {
        expect(() =>
          parseReflectionWithBindings(JSON.stringify({ ...generic, bindings })),
        ).toThrow();
      }
    });

    it('keeps complete coordinates, member span, visibility, kind, and diagnostic name', async () => {
      const { parseReflectionWire } = await import('../naga/index.js');
      expect(parseReflectionWire(JSON.stringify(generic))).toEqual(generic);
    });

    it('does not use the global name as identity when a shader renames it', async () => {
      const { parseReflectionWire } = await import('../naga/index.js');
      const renamed = {
        ...generic,
        boundGlobals: [{ ...uniform, name: 'renamedSurfaceBlock' }, texture],
      };
      expect(parseReflectionWire(JSON.stringify(renamed)).boundGlobals[0]).toMatchObject({
        group: 1,
        binding: 0,
        addressSpace: 'uniform',
        resourceKind: 'buffer',
      });
    });

    it('retains unrelated groups, collisions, and binding gaps as raw facts', async () => {
      const { parseReflectionWire } = await import('../naga/index.js');
      const withFacts = {
        ...generic,
        boundGlobals: [
          { ...uniform, group: 0, binding: 0, name: 'engineView' },
          { ...uniform, group: 1, binding: 0, name: 'collision' },
          { ...texture, binding: 7 },
        ],
      };
      expect(parseReflectionWire(JSON.stringify(withFacts)).boundGlobals).toHaveLength(3);
      expect(parseReflectionWire(JSON.stringify(withFacts)).boundGlobals[2]).toMatchObject({
        group: 1,
        binding: 7,
      });
    });

    it('preserves complete Naga-derived resource access and texture class facts', async () => {
      const { parseReflectionWire } = await import('../naga/index.js');
      expect(parseReflectionWire(JSON.stringify(resourceFacts))).toEqual(resourceFacts);
    });

    it('accepts explicit empty and static-only reflection without a material fallback', async () => {
      const { parseReflectionWire } = await import('../naga/index.js');
      expect(
        parseReflectionWire(
          JSON.stringify({ schemaVersion: 'shader-reflection/3', boundGlobals: [], uvSetCount: 0 }),
        ),
      ).toMatchObject({ boundGlobals: [] });
      expect(
        parseReflectionWire(
          JSON.stringify({
            schemaVersion: 'shader-reflection/3',
            boundGlobals: [texture],
            uvSetCount: 0,
          }),
        ).boundGlobals,
      ).toHaveLength(1);
    });

    it.each([
      ['old array wire', []],
      ['stale reflection schema', { ...generic, schemaVersion: 'shader-reflection/2' }],
      ['missing schema version', { boundGlobals: [uniform], uvSetCount: 0 }],
      ['missing group', { ...generic, boundGlobals: [{ ...uniform, group: undefined }] }],
      ['missing binding', { ...generic, boundGlobals: [{ ...uniform, binding: undefined }] }],
      [
        'missing address space',
        { ...generic, boundGlobals: [{ ...uniform, addressSpace: undefined }] },
      ],
      [
        'missing resource kind',
        { ...generic, boundGlobals: [{ ...uniform, resourceKind: undefined }] },
      ],
      [
        'missing uniform members',
        { ...generic, boundGlobals: [{ ...uniform, members: undefined }] },
      ],
      ['missing uniform span', { ...generic, boundGlobals: [{ ...uniform, span: undefined }] }],
      [
        'missing recursive buffer descriptor',
        { ...generic, boundGlobals: [{ ...uniform, typeDescriptor: undefined }] },
      ],
      [
        'missing recursive member descriptor',
        {
          ...generic,
          boundGlobals: [
            {
              ...uniform,
              members: [{ ...valueMember, typeDescriptor: undefined }],
              typeDescriptor: {
                ...uniformDescriptor,
                members: [{ ...valueMember, typeDescriptor: undefined }],
              },
            },
          ],
        },
      ],
      [
        'member list contradicts recursive descriptor',
        { ...generic, boundGlobals: [{ ...uniform, members: [] }] },
      ],
      [
        'mat3x3 layout reports a forbidden 12-byte alignment',
        {
          ...generic,
          boundGlobals: [
            {
              ...uniform,
              span: 48,
              members: [
                {
                  name: 'roughness',
                  type: 'mat3x3<f32>',
                  offset: 0,
                  size: 48,
                  alignment: 12,
                  typeDescriptor: {
                    kind: 'matrix',
                    scalarKind: 'float',
                    width: 4,
                    columns: 3,
                    rows: 3,
                    columnStride: 16,
                    byteSize: 48,
                    alignment: 12,
                  },
                },
              ],
              typeDescriptor: {
                kind: 'struct',
                name: 'SurfaceParameters',
                span: 48,
                byteSize: 48,
                alignment: 12,
                members: [
                  {
                    name: 'roughness',
                    type: 'mat3x3<f32>',
                    offset: 0,
                    size: 48,
                    alignment: 12,
                    typeDescriptor: {
                      kind: 'matrix',
                      scalarKind: 'float',
                      width: 4,
                      columns: 3,
                      rows: 3,
                      columnStride: 16,
                      byteSize: 48,
                      alignment: 12,
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
      [
        'array descriptor omits its element type',
        {
          ...generic,
          boundGlobals: [
            {
              group: 0,
              binding: 4,
              addressSpace: 'storage',
              resourceKind: 'storage-buffer',
              resourceAccess: 'read-only',
              visibility: 4,
              members: [],
              span: 0,
              elementStride: 16,
              typeDescriptor: {
                kind: 'array',
                size: { kind: 'dynamic' },
                stride: 16,
                byteSize: 16,
                alignment: 16,
              },
            },
          ],
        },
      ],
      [
        'uniform access contradicts Naga resource kind',
        { ...generic, boundGlobals: [{ ...uniform, resourceAccess: 'write-only' }, texture] },
      ],
      [
        'sampled texture facts are incomplete',
        {
          ...generic,
          boundGlobals: [
            uniform,
            { ...texture, resourceAccess: 'read-only', textureClass: 'sampled' },
          ],
        },
      ],
      [
        'invalid fixed array length',
        {
          ...generic,
          boundGlobals: [{ ...uniform, arrayLength: 0, elementStride: 16 }],
        },
      ],
      [
        'duplicate group and binding',
        { ...generic, boundGlobals: [uniform, { ...uniform, name: 'duplicate' }] },
      ],
      [
        'legacy material fallback',
        {
          schemaVersion: 'shader-reflection/3',
          boundGlobals: [],
          uvSetCount: 0,
          material: { members: [] },
        },
      ],
    ])('%s fails closed', async (_label, value) => {
      const { parseReflectionWire } = await import('../naga/index.js');
      expect(() => parseReflectionWire(JSON.stringify(value))).toThrow();
    });
  });
}

{
  // ─── from emit_reflection.test.ts ───

  describe('emit_reflection.test.ts', () => {
    describe('@forgeax/engine-shader-compiler/naga emit_reflection wrapper', () => {
      beforeEach(() => {
        _parse.mockReset();
        _validate.mockReset();
        _emit_reflection.mockReset();
        vi.resetModules();
      });

      afterEach(() => {
        vi.clearAllMocks();
      });

      it('returns Result.ok(reflectionJson) and forwards (validated, options_json) verbatim', async () => {
        const validatedHandle = { free: vi.fn() };
        const expectedJson = '[{"label":"@group(0)","entries":[]}]';
        _emit_reflection.mockReturnValueOnce(expectedJson);
        const optionsJson = JSON.stringify({ dynamicOffsets: [{ group: 0, binding: 0 }] });
        const { emit_reflection } = await import('../naga/index.js');
        const r = await emit_reflection(validatedHandle, optionsJson);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(r.value).toBe(expectedJson);
        }
        expect(_emit_reflection).toHaveBeenCalledWith(validatedHandle, optionsJson);
      });

      it('returns Result.err(ShaderError) with non-empty hint when raw emit_reflection throws', async () => {
        _emit_reflection.mockImplementationOnce(() => {
          throw new Error('reflection serialize failed: cyclic type graph');
        });
        const { emit_reflection } = await import('../naga/index.js');
        const r = await emit_reflection({ free: vi.fn() }, '{}');
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.code).toBe('shader-compile-failed');
          expect(r.error.message).toContain('cyclic type graph');
          expect(r.error.hint).toBeTruthy();
          expect(r.error.hint.length).toBeGreaterThan(0);
        }
      });
    });
  });
}

{
  // ─── from errors.test.ts ───

  describe('errors.test.ts', () => {
    describe('compileFailed factory — D-PS-3 path (b) contract', () => {
      it('compileFailed without compilerMessages keeps detail undefined', () => {
        const err = compileFailed({
          message: 'WGSL parse failed at line 3, column 5',
          hint: 'fix the WGSL source at the indicated line/column',
        });
        expect(err.code).toBe('shader-compile-failed');
        expect(err.detail).toBeUndefined();
      });

      it('compileFailed with compilerMessages constructs typed detail (regression smoke)', () => {
        const err = compileFailed({
          message: 'WGSL parse failed',
          hint: 'see ShaderError.detail.compilerMessages',
          compilerMessages: [],
        });
        expect(err.code).toBe('shader-compile-failed');
        expect(err.detail).toBeDefined();
      });
    });
  });
}

{
  // ─── from parse.test.ts ───

  describe('parse.test.ts', () => {
    describe('@forgeax/engine-shader-compiler/naga parse wrapper', () => {
      beforeEach(() => {
        _parse.mockReset();
        _validate.mockReset();
        _emit_reflection.mockReset();
        vi.resetModules();
      });

      afterEach(() => {
        vi.clearAllMocks();
      });

      it('returns Result.ok(opaque handle) when raw wasm parse succeeds', async () => {
        const opaqueHandle = { free: vi.fn() };
        _parse.mockReturnValueOnce(opaqueHandle);
        const { parse } = await import('../naga/index.js');
        const r = await parse(
          '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
        );
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(r.value).toBe(opaqueHandle);
        }
        expect(_parse).toHaveBeenCalledTimes(1);
      });

      it('returns Result.err(ShaderError code=shader-compile-failed) with lineNum/linePos when raw parse throws JsError with ParseErrorPayload', async () => {
        const payload = {
          message: "expected ';', found '@'",
          summary: "expected ';', found '@' at line 3 col 12",
          line_num: 3,
          line_pos: 12,
        };
        _parse.mockImplementationOnce(() => {
          throw new Error(JSON.stringify(payload));
        });
        const { parse } = await import('../naga/index.js');
        const r = await parse('invalid wgsl');
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.code).toBe('shader-compile-failed');
          expect(r.error.lineNum).toBe(3);
          expect(r.error.linePos).toBe(12);
          expect(r.error.message).toContain('line 3');
        }
      });

      it('hint is non-empty for every error path (charter proposition 3)', async () => {
        const payload = { message: 'parse failed', line_num: 1, line_pos: 1 };
        _parse.mockImplementationOnce(() => {
          throw new Error(JSON.stringify(payload));
        });
        const { parse } = await import('../naga/index.js');
        const r = await parse('invalid');
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.hint).toBeTruthy();
          expect(r.error.hint.length).toBeGreaterThan(0);
        }
      });
    });
  });
}

{
  // ─── from validate.test.ts ───

  describe('validate.test.ts', () => {
    describe('@forgeax/engine-shader-compiler/naga validate wrapper', () => {
      beforeEach(() => {
        _parse.mockReset();
        _validate.mockReset();
        _emit_reflection.mockReset();
        vi.resetModules();
      });

      afterEach(() => {
        vi.clearAllMocks();
      });

      it('returns Result.ok(opaque handle) when raw wasm validate succeeds', async () => {
        const parsedHandle = { free: vi.fn() };
        const validatedHandle = { free: vi.fn() };
        _validate.mockReturnValueOnce(validatedHandle);
        const { validate } = await import('../naga/index.js');
        const r = await validate(parsedHandle);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(r.value).toBe(validatedHandle);
        }
        expect(_validate).toHaveBeenCalledTimes(1);
        expect(_validate).toHaveBeenCalledWith(parsedHandle);
      });

      it('returns Result.err(ShaderError) with prose fallback when validator throws non-JSON message', async () => {
        _validate.mockImplementationOnce(() => {
          throw new Error('validate failed: type mismatch in @location(0)');
        });
        const { validate } = await import('../naga/index.js');
        const r = await validate({ free: vi.fn() });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.code).toBe('shader-compile-failed');
          expect(r.error.message).toContain('type mismatch');
          expect(r.error.lineNum).toBeUndefined();
          expect(r.error.linePos).toBeUndefined();
          expect(r.error.hint).toBeTruthy();
        }
      });
    });
  });
}
