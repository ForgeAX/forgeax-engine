import { describe, expect, it } from 'vitest';
import {
  WGSL_LUMEN_SHORT_RANGE_AO,
  WGSL_LUMEN_SHORT_RANGE_AO_HWRT,
} from '../../../kernel/lumen-wgsl.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
  KernelShaderProgramDesc,
} from '../../kernel-interfaces.js';
import { type BindingSetId, ok, type ShaderProgramId } from '../../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import {
  addLumenShortRangeAoHwrtPass,
  computeLumenShortRangeAoGroups,
  destroyLumenShortRangeAoHwrtShader,
  LUMEN_SHORT_RANGE_AO_HWRT_BINDINGS,
  LUMEN_SHORT_RANGE_AO_HWRT_DEFAULT_ENABLED,
  type LumenShortRangeAoDownsampleFactor,
  registerLumenShortRangeAoHwrtShader,
  shouldRunHwrtShortRangeAo,
  shouldRunScreenSpaceShortRangeAo,
} from '../lumen-short-range-ao-hwrt.js';

function collectDeclaredWgslBindings(wgsl: string): number[] {
  const slots = new Set<number>();
  for (const match of wgsl.matchAll(/@group\(0\)\s*@binding\((\d+)\)/g)) {
    slots.add(Number(match[1]));
  }
  return [...slots].sort((a, b) => a - b);
}

function makeFrame(width: number, height: number, renderScale = 1): KernelStandardPipelineFrame {
  return {
    width,
    height,
    renderScale,
  } as unknown as KernelStandardPipelineFrame;
}

function makeGraphHandles() {
  const mkTex = (id: number, name: string, format: GPUTextureFormat) =>
    ({
      kind: 'graph-texture',
      id,
      name,
      origin: 'transient',
      format,
    }) as KernelGraphTextureHandle;
  const depthTex = mkTex(1, 'sceneDepth', 'depth32float');
  const depthView = {
    kind: 'graph-texture-view',
    texture: depthTex,
    baseMipLevel: 0,
    baseArrayLayer: 0,
    aspect: 'depth-only',
  } as KernelGraphTextureViewHandle;
  const gbufNormal = mkTex(2, 'gbufNormal', 'rgba16float');
  const shortAoRaw = mkTex(3, 'shortAoRaw', 'rgba16float');
  return { depthView, gbufNormal, shortAoRaw };
}

interface RecordedComputePass {
  readonly name: string;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly textureReads?: readonly unknown[] | undefined;
  readonly textureWrites?: readonly unknown[] | undefined;
  readonly prepare: (frame: KernelStandardPipelineFrame, res: unknown) => void;
  readonly encode: (pass: unknown, frame: KernelStandardPipelineFrame) => void;
}

function createRecordingPassBuilder() {
  const passes: RecordedComputePass[] = [];
  const builder = {
    addComputePass(name: string, desc: Omit<RecordedComputePass, 'name'>) {
      passes.push({ name, ...desc });
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  return { builder, passes };
}

describe('R5-P0-05: HWRT Short-Range AO (`LumenShortRangeAOHardwareRayTracing`)', () => {
  it('defaults disabled to match UE 5.9.0 r.Lumen.ScreenProbeGather.ShortRangeAO.HardwareRayTracing = 0', () => {
    expect(LUMEN_SHORT_RANGE_AO_HWRT_DEFAULT_ENABLED).toBe(false);
  });

  it('registers and destroys the compute shader with expected label and entrypoint', () => {
    const registered: KernelShaderProgramDesc[] = [];
    const destroyed: ShaderProgramId[] = [];
    const assets = {
      registerShaderProgram: (desc: KernelShaderProgramDesc) => {
        registered.push(desc);
        return ok(42 as ShaderProgramId);
      },
      destroyShaderProgram: (id: ShaderProgramId) => {
        destroyed.push(id);
        return ok(undefined);
      },
    } as unknown as KernelAssetApi;

    const res = registerLumenShortRangeAoHwrtShader(assets, 'lumen-hwrt');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toBe(42);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toEqual({
      code: WGSL_LUMEN_SHORT_RANGE_AO_HWRT,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: 'lumen-hwrt.short-ao-hwrt',
    });

    destroyLumenShortRangeAoHwrtShader(assets, res.value);
    expect(destroyed).toEqual([42]);
  });

  it('preserves WGSL contract & output encoding parity with screen-space short-range-ao', () => {
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('enable wgpu_ray_query;');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).not.toContain('__FX_TPL_0__');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('HWRT_AO_RAY_FLAG_TERMINATE_ON_FIRST_HIT');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('RT_MASK_OPAQUE_GI');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('rayQueryInitialize(');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('rayQueryProceed(&rq);');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('hwrt_ao_cosine_sample_hemisphere');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain('lumen_upsample_blue_noise');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_HWRT).toContain(
      'textureStore(out_short_ao, px, vec4<f32>(oct_encode(bent_n), final_ao, cam_dist));',
    );
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain(
      'textureStore(out_short_ao_raw, px, vec4<f32>(oct_encode(bent_n), final_ao, cam_dist));',
    );
  });

  it('compiles cleanly via Naga (parse + validate + emit_reflection) with exact static binding parity', async () => {
    const { emit_reflection, parse, parseReflectionWire, validate } = await import(
      '../../../../../shader-compiler/src/naga/index'
    );

    const parsed = await parse(WGSL_LUMEN_SHORT_RANGE_AO_HWRT);
    expect(parsed.ok, parsed.ok ? '' : parsed.error.message).toBe(true);
    if (!parsed.ok) return;

    const validated = await validate(parsed.value);
    expect(validated.ok, validated.ok ? '' : validated.error.message).toBe(true);
    if (!validated.ok) return;

    try {
      const reflRes = await emit_reflection(validated.value, '{}');
      expect(reflRes.ok, reflRes.ok ? '' : reflRes.error.message).toBe(true);
      if (!reflRes.ok) return;

      const reflection = parseReflectionWire(reflRes.value);
      const declaredSlots = collectDeclaredWgslBindings(WGSL_LUMEN_SHORT_RANGE_AO_HWRT);
      const boundGlobalSlots = reflection.boundGlobals
        .map((g) => {
          expect(g.group).toBe(0);
          return g.binding;
        })
        .sort((a, b) => a - b);

      const csMain = reflection.entryPoints?.find((e) => e.name === 'cs_main');
      expect(csMain).toBeDefined();
      const reflectedSlots = (csMain?.bindings ?? [])
        .map((b) => {
          expect(b.group).toBe(0);
          return b.binding;
        })
        .sort((a, b) => a - b);
      const contractSlots = Object.values(LUMEN_SHORT_RANGE_AO_HWRT_BINDINGS).sort((a, b) => a - b);

      expect(declaredSlots).toEqual([0, 1, 2, 3, 4]);
      expect(boundGlobalSlots).toEqual(declaredSlots);
      expect(reflectedSlots).toEqual(declaredSlots);
      expect(reflectedSlots).toEqual(contractSlots);
    } finally {
      validated.value.free();
    }
  }, 30_000);

  it('binds exact 1-to-1 resources in addLumenShortRangeAoHwrtPass matching Naga reflection', () => {
    const { builder, passes } = createRecordingPassBuilder();
    const handles = makeGraphHandles();
    let hwrtEnabled = true;
    let downsampleFactor: LumenShortRangeAoDownsampleFactor = 2;

    const addRes = addLumenShortRangeAoHwrtPass(builder, {
      name: 'lumen-hwrt',
      shader: 77 as ShaderProgramId,
      isViewActive: () => true,
      isHwrtShortAoEnabled: () => hwrtEnabled,
      getDownsampleFactor: () => downsampleFactor,
      getUbo: () => ({ offset: 512, length: 944 }),
      handles,
    });
    expect(addRes.ok).toBe(true);
    expect(passes).toHaveLength(1);

    const pass = passes[0];
    expect(pass).toBeDefined();
    if (pass === undefined) return;

    expect(pass.name).toBe('lumen-hwrt.short-ao-hwrt');
    expect(pass.textureReads).toEqual([handles.depthView, handles.gbufNormal]);
    expect(pass.textureWrites).toEqual([handles.shortAoRaw]);

    const boundCalls: { readonly kind: string; readonly slot: number; readonly target: unknown }[] =
      [];
    const fakeBuilder = {
      bindUniformSlice(slot: number, offset: number, length: number) {
        boundCalls.push({ kind: 'uniform', slot, target: { offset, length } });
      },
      finish() {
        return 99 as BindingSetId;
      },
    } as unknown as BindingSetBuilder;
    const fakeRes = {
      beginBindingSet: () => fakeBuilder,
      bindTexture(_b: BindingSetBuilder, slot: number, handle: unknown) {
        boundCalls.push({ kind: 'texture', slot, target: handle });
      },
      bindSceneTlas(_b: BindingSetBuilder, slot: number) {
        boundCalls.push({ kind: 'tlas', slot, target: 'scene-tlas' });
      },
    };

    const frame = makeFrame(1920, 1080);
    pass.prepare(frame, fakeRes);

    expect(boundCalls).toEqual([
      { kind: 'uniform', slot: 0, target: { offset: 512, length: 944 } },
      { kind: 'texture', slot: 1, target: handles.depthView },
      { kind: 'texture', slot: 2, target: handles.gbufNormal },
      { kind: 'tlas', slot: 3, target: 'scene-tlas' },
      { kind: 'texture', slot: 4, target: handles.shortAoRaw },
    ]);
    expect(boundCalls.map((c) => c.slot)).toEqual(
      collectDeclaredWgslBindings(WGSL_LUMEN_SHORT_RANGE_AO_HWRT),
    );

    const dispatches: readonly unknown[][] = [];
    const fakeEncoder = {
      dispatch(...args: unknown[]) {
        (dispatches as unknown[][]).push(args);
      },
    };

    // 2x2 half-res dispatch: ceil(((1920 + 1) >>> 1) / 8) = 120, ceil(((1080 + 1) >>> 1) / 8) = 68
    pass.encode(fakeEncoder, frame);
    // 1x1 full-res dispatch: ceil(1920 / 8) = 240, ceil(1080 / 8) = 135
    downsampleFactor = 1;
    pass.encode(fakeEncoder, frame);

    expect(dispatches).toEqual([
      [77, 99, 0, 0, 120, 68, 1],
      [77, 99, 0, 0, 240, 135, 1],
    ]);

    hwrtEnabled = false;
    expect(pass.when?.(frame)).toBe(false);
  });

  it('enforces strict mutual exclusion between screen-space and HWRT short-range AO passes', () => {
    const frame = makeFrame(1280, 720);
    const cases: readonly (readonly [boolean, boolean, boolean, boolean])[] = [
      // [viewActive, hwrtEnabled, expectedScreenSpace, expectedHwrt]
      [false, false, false, false],
      [false, true, false, false],
      [true, false, true, false],
      [true, true, false, true],
    ];

    for (const [viewActive, hwrtEnabled, expectSs, expectHwrt] of cases) {
      const isViewActive = () => viewActive;
      const isHwrtEnabled = () => hwrtEnabled;
      const runSs = shouldRunScreenSpaceShortRangeAo(isViewActive, isHwrtEnabled, frame);
      const runHwrt = shouldRunHwrtShortRangeAo(isViewActive, isHwrtEnabled, frame);

      expect(runSs).toBe(expectSs);
      expect(runHwrt).toBe(expectHwrt);
      expect(runSs && runHwrt).toBe(false);

      const { builder, passes } = createRecordingPassBuilder();
      const res = addLumenShortRangeAoHwrtPass(builder, {
        name: 'lumen-hwrt',
        shader: 1 as ShaderProgramId,
        isViewActive,
        isHwrtShortAoEnabled: isHwrtEnabled,
        getDownsampleFactor: () => 2,
        getUbo: () => ({ offset: 0, length: 944 }),
        handles: makeGraphHandles(),
      });
      expect(res.ok).toBe(true);
      expect(passes[0]?.when?.(frame)).toBe(expectHwrt);
    }
  });

  it('computes exact dispatch group counts for 1x1 and 2x2 downsample factors including odd and scaled resolutions', () => {
    expect(computeLumenShortRangeAoGroups(makeFrame(1920, 1080), 1)).toEqual([240, 135]);
    expect(computeLumenShortRangeAoGroups(makeFrame(1920, 1080), 2)).toEqual([120, 68]);

    // Odd dimensions verify ceiling half-res ((w + 1) >>> 1) matches ensureShortAoScratch.
    expect(computeLumenShortRangeAoGroups(makeFrame(1281, 721), 1)).toEqual([161, 91]);
    expect(computeLumenShortRangeAoGroups(makeFrame(1281, 721), 2)).toEqual([81, 46]);

    // Render scale 0.5 aligns render extent to 8px multiples (960x536) before AO downsampling.
    expect(computeLumenShortRangeAoGroups(makeFrame(1920, 1080, 0.5), 1)).toEqual([120, 67]);
    expect(computeLumenShortRangeAoGroups(makeFrame(1920, 1080, 0.5), 2)).toEqual([60, 34]);
  });
});
