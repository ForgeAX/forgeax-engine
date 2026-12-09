import { World } from '@forgeax/engine-ecs';
import { mat4 } from '@forgeax/engine-math';
import {
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  createLightShaftsKernelFeature,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  ok,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera } from '../components';
import { LIGHT_SHAFTS_BOUNDS, LightShafts, resolveLightShafts } from '../components/light-shafts';
import {
  LIGHT_SHAFTS_BLUR_WGSL,
  LIGHT_SHAFTS_COMPOSITE_WGSL,
  LIGHT_SHAFTS_MASK_MSAA_WGSL,
  LIGHT_SHAFTS_MASK_WGSL,
  LIGHT_SHAFTS_PARAMS_BYTES,
  LIGHT_SHAFTS_PASS_NAMES,
  type LightShaftsFrameInput,
  lightShaftsMaskSize,
  packLightShaftsParams,
  projectLightShaftSun,
} from '../features/light-shafts';
import { extractCameraSnapshots } from '../render-system-extract';
import { setActiveCamera } from '../systems/active-camera';

function fixture() {
  const world = new World();
  const camera = world
    .spawn(
      { component: Transform, data: {} },
      { component: Camera, data: {} },
      { component: LightShafts, data: {} },
    )
    .unwrap();
  return { world, camera, data: () => world.get(camera, LightShafts).unwrap() };
}

const IDENTITY = mat4.identity(mat4.create());
const FOV_Y = Math.PI / 3;

function perspective(): Float32Array {
  return mat4.perspective(mat4.create(), FOV_Y, 16 / 9, 0.1, 1000) as Float32Array;
}

/** Outgoing light direction whose sun sits `elevation` radians above -Z. */
function sunAbove(elevation: number): [number, number, number] {
  return [0, -Math.sin(elevation), Math.cos(elevation)];
}

function project(
  viewProjection: ArrayLike<number>,
  world: ArrayLike<number>,
  direction: ArrayLike<number>,
) {
  const out = [Number.NaN, Number.NaN, Number.NaN];
  projectLightShaftSun(viewProjection, world, direction, out);
  return { u: out[0] ?? Number.NaN, v: out[1] ?? Number.NaN, fade: out[2] ?? Number.NaN };
}

function makeMockKernelAssets(): KernelAssetApi & KernelOwnedAssetApi {
  let nextId = 1;
  return {
    registerShaderProgram: () => ok(nextId++ as never),
    destroyShaderProgram: () => {},
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => {},
    createTexture: () => ok(nextId++ as never),
    writeTexture: () => ok(undefined),
    destroyTexture: () => {},
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => {},
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
}

describe('camera LightShafts', () => {
  it('extracts detached defaults for the active camera only', () => {
    const { world, camera } = fixture();
    const other = world
      .spawn({ component: Transform, data: {} }, { component: Camera, data: {} })
      .unwrap();
    setActiveCamera(world, camera);
    const snapshot = extractCameraSnapshots(world)[0]?.lightShafts;
    expect(snapshot).toEqual({
      intensity: 2,
      threshold: Math.fround(0.1),
      maxBrightness: 1,
      falloffRadius: Math.fround(0.6),
      occlusionDepthRange: 1000,
      samples: 16,
      tint: [1, 1, 1],
    });
    world.set(camera, LightShafts, { tint: [0, 1, 0] }).unwrap();
    expect(snapshot?.tint).toEqual([1, 1, 1]);
    expect(structuredClone(snapshot)).toEqual(snapshot);
    setActiveCamera(world, other);
    expect(extractCameraSnapshots(world)[0]?.lightShafts).toBeUndefined();
    world.removeComponent(camera, LightShafts).unwrap();
    setActiveCamera(world, camera);
    expect(extractCameraSnapshots(world)[0]?.lightShafts).toBeUndefined();
  });

  it('drops the snapshot when post-processing is off', () => {
    const { world, camera } = fixture();
    world.set(camera, Camera, { postProcessing: false }).unwrap();
    setActiveCamera(world, camera);
    expect(extractCameraSnapshots(world)[0]?.lightShafts).toBeUndefined();
  });

  it('admits no work at zero intensity, zero brightness or a black tint', () => {
    const { data } = fixture();
    for (const input of [
      { ...data(), intensity: 0 },
      { ...data(), maxBrightness: 0 },
      { ...data(), tint: new Float32Array(3) },
    ])
      expect(resolveLightShafts(input)).toEqual({ ok: true, value: undefined });
    expect(resolveLightShafts(undefined)).toEqual({ ok: true, value: undefined });
  });

  it.each([
    ['intensity', 65],
    ['threshold', -1],
    ['maxBrightness', 70000],
    ['falloffRadius', 0],
    ['falloffRadius', 5],
    ['occlusionDepthRange', 0.5],
    ['samples', 3],
    ['samples', 65],
  ] as const)('rejects %s=%s with structured bounds before graph admission', (field, value) => {
    const { data } = fixture();
    for (const invalid of [value, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = resolveLightShafts({ ...data(), [field]: invalid });
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).toMatchObject({
          code: 'light-shafts-invalid-parameter',
          detail: {
            field,
            value: invalid,
            minimum: LIGHT_SHAFTS_BOUNDS[field][0],
            maximum: LIGHT_SHAFTS_BOUNDS[field][1],
          },
        });
    }
  });

  it('rejects fractional sample counts and invalid tint channels', () => {
    const { data } = fixture();
    const fractional = resolveLightShafts({ ...data(), samples: 12.5 });
    expect(fractional.ok).toBe(false);
    if (!fractional.ok) expect(fractional.error.expected).toContain('integer');
    for (const invalid of [65, -1, Number.NaN]) {
      const result = resolveLightShafts({ ...data(), tint: new Float32Array([1, 1, invalid]) });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.detail).toMatchObject({ field: 'tint' });
    }
  });

  it('surfaces invalid parameters as the structured error during extraction', () => {
    const { world, camera } = fixture();
    world.set(camera, LightShafts, { threshold: -4 }).unwrap();
    setActiveCamera(world, camera);
    expect(() => extractCameraSnapshots(world)).toThrow(
      expect.objectContaining({ code: 'light-shafts-invalid-parameter' }),
    );
  });
});

describe('light shaft sun projection', () => {
  it('centers a sun straight ahead at full strength', () => {
    const sun = project(perspective(), IDENTITY, [0, 0, 1]);
    expect(sun.u).toBeCloseTo(0.5, 6);
    expect(sun.v).toBeCloseTo(0.5, 6);
    expect(sun.fade).toBeCloseTo(1, 6);
  });

  it('places an on-screen sun by its projection, top-left UV origin', () => {
    const sun = project(perspective(), IDENTITY, sunAbove((20 * Math.PI) / 180));
    const ndcY = Math.tan((20 * Math.PI) / 180) / Math.tan(FOV_Y / 2);
    expect(sun.u).toBeCloseTo(0.5, 6);
    expect(sun.v).toBeCloseTo(0.5 - ndcY * 0.5, 5);
    expect(sun.v).toBeLessThan(0.5);
    expect(sun.fade).toBeCloseTo(1, 6);
  });

  it('fades a sun past the screen edge and removes it far off-screen', () => {
    const near = project(perspective(), IDENTITY, sunAbove(Math.PI / 4));
    expect(near.v).toBeLessThan(0);
    expect(near.fade).toBeGreaterThan(0);
    expect(near.fade).toBeLessThan(0.5);
    const far = project(perspective(), IDENTITY, sunAbove((70 * Math.PI) / 180));
    expect(far.fade).toBe(0);
  });

  it('has no shaft for a sun behind the camera or a zero direction', () => {
    for (const direction of [
      [0, 0, -1],
      [0, -1, 0],
      [0, 0, 0],
    ]) {
      const sun = project(perspective(), IDENTITY, direction);
      expect(sun).toEqual({ u: 0.5, v: 0.5, fade: 0 });
    }
  });

  it('has no shaft through an orthographic projection', () => {
    const ortho = mat4.orthographic(mat4.create(), -1, 1, -1, 1, 0.1, 100);
    expect(project(ortho, IDENTITY, [0, 0, 1]).fade).toBe(0);
  });

  it('follows the camera world forward, not world -Z', () => {
    // Camera yawed +90 degrees about Y looks down world -X.
    const world = new Float32Array([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
    const view = mat4.invert(mat4.create(), world);
    const viewProjection = mat4.multiply(mat4.create(), perspective(), view);
    const ahead = project(viewProjection, world, [1, 0, 0]);
    expect(ahead.u).toBeCloseTo(0.5, 5);
    expect(ahead.fade).toBeCloseTo(1, 6);
    expect(project(viewProjection, world, [0, 0, 1]).fade).toBe(0);
  });
});

describe('light shaft parameters and render-kernel 4-pass graph scheduling', () => {
  const frame: LightShaftsFrameInput = {
    viewProjection: perspective(),
    cameraWorld: IDENTITY,
    lightDirection: [0, 0, 1],
    lightIntensity: 3,
    near: 0.1,
    far: 1000,
    width: 1280,
    height: 720,
    temporalFrameIndex: 70,
  };

  it('packs one 64-byte parameter block shared by every shader program', () => {
    const { data } = fixture();
    const snapshot = resolveLightShafts({
      ...data(),
      intensity: 2,
      threshold: 0.5,
      maxBrightness: 8,
      falloffRadius: 0.75,
      samples: 32,
      tint: new Float32Array([1, 0.5, 0.25]),
    });
    if (!snapshot.ok || snapshot.value === undefined) throw new Error('expected a snapshot');
    const out = new Float32Array(LIGHT_SHAFTS_PARAMS_BYTES / 4);
    expect(packLightShaftsParams(snapshot.value, frame, out)).toBe(out);
    expect(Array.from(out.subarray(0, 4))).toEqual([0.5, 0.5, 1, Math.fround(1280 / 720)]);
    expect(Array.from(out.subarray(4, 8))).toEqual([0.5, 8, 32, 6]);
    expect(Array.from(out.subarray(8, 12))).toEqual([2, 1, 0.5, 0.75]);
    expect(Array.from(out.subarray(12, 16))).toEqual([Math.fround(0.1), 1000, 1000, 0]);
    packLightShaftsParams(snapshot.value, { ...frame, lightIntensity: 0 }, out);
    expect(out[2]).toBe(0);
    expect(Array.from(out.subarray(8, 11))).toEqual([0, 0, 0]);
    for (const wgsl of [
      LIGHT_SHAFTS_MASK_WGSL,
      LIGHT_SHAFTS_MASK_MSAA_WGSL,
      LIGHT_SHAFTS_BLUR_WGSL,
      LIGHT_SHAFTS_COMPOSITE_WGSL,
    ]) {
      expect(wgsl).toContain('struct LightShaftsParams');
    }
  });

  it('runs the mask and both radial passes at ceil-half internal resolution', () => {
    expect(lightShaftsMaskSize({ width: 1281, height: 721 })).toEqual({ width: 641, height: 361 });
    expect(lightShaftsMaskSize({ width: 1, height: 1 })).toEqual({ width: 1, height: 1 });
  });

  it('compiles all 4 canonical passes on KernelRenderGraph after DoF and before Bloom/Tonemap', () => {
    const assets = makeMockKernelAssets();
    const shafts = createLightShaftsKernelFeature(assets, { enabled: true }).unwrap();
    const dofStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.depth-of-field',
      stage: 'after-transparent',
      before: ['standard-light-shafts'],
      install(builder, targets) {
        const src = targets.currentColor ?? targets.sceneColor;
        const out = builder.createTexture('dof.out', { format: src.format });
        if (!out.ok) return out;
        const p = builder.addRasterPass('dof-composite', {
          reads: [src],
          colorAttachments: [
            { target: out.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
        if (!p.ok) return p;
        targets.setCurrentColor?.(out.value);
        return ok(undefined);
      },
    };
    try {
      const compiled = compileKernelRenderPipeline(
        createKernelStandardPipeline({
          hdrFormat: 'rgba16float',
          outputFormat: 'rgba8unorm',
          headless: true,
          supportsScene4Bgl: true,
          hasShadowLight: false,
          shadowAtlasDim: 0,
          hasSkybox: false,
          hasTransparent: false,
          bloomEnabled: true,
          fxaaEnabled: false,
          hasDebugLines: false,
          hasUiOverlay: false,
          hasReadback: false,
        }),
        [shafts.feature, dofStub],
        { surfaceSize: { width: 1281, height: 721 } },
      ).unwrap();
      const info = compiled.inspect();
      const passNames = info.passes.map((p) => p.name);
      for (const name of LIGHT_SHAFTS_PASS_NAMES) {
        expect(passNames).toContain(name);
      }
      const idxDof = passNames.indexOf('dof-composite');
      const idxMask = passNames.indexOf('standard-light-shafts-mask');
      const idxFine = passNames.indexOf('standard-light-shafts-fine');
      const idxBlur = passNames.indexOf('standard-light-shafts-blur');
      const idxComp = passNames.indexOf('standard-light-shafts');
      const idxBloom = passNames.findIndex((n) => n.includes('bloom'));
      expect(idxDof).toBeLessThan(idxMask);
      expect(idxMask).toBeLessThan(idxFine);
      expect(idxFine).toBeLessThan(idxBlur);
      expect(idxBlur).toBeLessThan(idxComp);
      expect(idxComp).toBeLessThan(idxBloom);

      for (const texName of [
        'standard-light-shafts-mask.tex',
        'standard-light-shafts-fine.tex',
        'standard-light-shafts-blur.tex',
      ]) {
        const res = info.resources.find((r) => r.name === texName);
        expect(res).toMatchObject({ width: 641, height: 361, format: 'rgba16float' });
      }
    } finally {
      shafts.dispose();
    }
  });
});
