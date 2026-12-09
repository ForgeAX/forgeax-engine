import { halfFloat } from '@forgeax/engine-math';
import {
  type BindingSetId,
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
} from '@forgeax/engine-render-kernel';
import { type WaterVisualContact, waterAdvancedOutputNames } from '@forgeax/engine-water';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../kernel/__tests__/owned-kernel.fixture';
import { prepareWaterFluidFoamFrame, type WaterFluidFoamFrame } from '../fluid-foam';
import { createWaterFluidKernelFeature } from '../fluid-graph';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;

it('retains contact pixels through 60 completed graph generations and unrelated root changes', async () => {
  const errors: string[] = [];
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    validation: true,
    deviceCreated(device) {
      device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    },
  });
  const fluidFeature = createWaterFluidKernelFeature(kernel.assets);
  const options = { resolution: 16, decayPerSecond: 0.6, strengthPerMps: 0.5 };
  const material = {
    worldIdentity: 'ocean-world',
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    materialHandle: 1,
    mapping: { kind: 'mapped' as const, centerXZ: [0, 0] as const, extentM: 16 },
  };
  const root = {
    worldIdentity: 'ocean-world',
    rootEntity: 1,
    rootGeneration: 1,
    sourceIdentity: 'hull',
  };
  const probe = (frame: number, index = 0): WaterVisualContact => ({
    kind: 'visual-probe',
    sourceIdentity: 'hull',
    sourcePhysicsStep: frame + 1,
    queryTimeSeconds: frame / 60,
    rootEntity: 1,
    rootGeneration: 1,
    probeId: `probe-${index}`,
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    phase: 'contact',
    coverage: 0.8,
    contact: {
      kind: 'water-plane-intersection',
      positionM: frame === 0 ? [0, 0, 0] : [-6, 0, -6],
      radiusM: frame === 0 ? 3 : 0.5,
      relativeVelocityMps: [0, 0, 0],
    },
  });
  let submitted: WaterFluidFoamFrame | undefined;
  let firstPixel = 0;
  let allocations: number[] = [];
  try {
    for (let frame = 0; frame < 60; frame++) {
      const extraRoot =
        frame >= 10 && frame < 30
          ? [{ ...root, rootEntity: 9, rootGeneration: frame < 20 ? 1 : 2 }]
          : [];
      const roots = frame < 40 ? [root, ...extraRoot] : [];
      const count = frame === 0 ? 1 : frame < 40 ? frame % 6 : 0;
      const foam = prepareWaterFluidFoamFrame(
        {
          timeSeconds: frame / 60,
          materials: [material],
          roots,
          events: Array.from({ length: count }, (_, index) => ({
            worldIdentity: root.worldIdentity,
            event: probe(frame, index),
          })),
        },
        options,
        0,
        frame + 1,
        submitted,
      ).unwrap();
      if (foam === undefined) throw new Error('Missing contact-foam fixture frame');
      const render = {
        token: `frame-${frame}`,
        frameNumber: frame + 1,
        deviceGeneration: 0,
        simulations: [],
        waterInfoViewIdentity: undefined,
        contactFoam: foam,
        required: new Set<string>(),
        encoded: new Set<string>(),
      };
      const builder = new KernelRenderGraphBuilder<{ readonly ticket: number }>();
      const installed = fluidFeature
        .installIntoGraph(builder, {
          waterFluid: render,
          waterInfoPublication: undefined,
        })
        .unwrap();
      const contactFoam = installed.contactFoam;
      if (contactFoam === undefined) throw new Error('Missing submitted contact-foam output');
      const ticketId = 1000 + frame;
      builder
        .addReadbackPass('contact-foam-readback', {
          source: contactFoam,
          ticketId: (f) => f.ticket,
        })
        .unwrap();
      const graph = builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();

      const snap = fluidFeature.inspectResources();
      const currentAllocations = [...snap.persistentTextures.entries()]
        .filter(([key]) => /-history[01]$/.test(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, id]) => Number(id));
      expect(currentAllocations).toHaveLength(2);
      for (const id of currentAllocations) expect(id).toBeGreaterThan(0);
      expect(currentAllocations[0]).not.toBe(currentAllocations[1]);
      if (frame === 0) allocations = currentAllocations;
      else expect(currentAllocations).toEqual(allocations);
      expect(snap.buffers.get('water-fluid-contact-events')?.byteSize).toBe(4096 * 32);

      graph.execute(kernel, { ticket: ticketId }).unwrap();
      const img = (await kernel.readbackTicket(ticketId)).unwrap();
      expect([...render.required].every((pass) => render.encoded.has(pass))).toBe(true);
      const pixel = halfFloat.f16ToF32(
        new DataView(img.pixels.buffer, img.pixels.byteOffset, img.pixels.byteLength).getUint16(
          (8 * 16 + 8) * 8,
          true,
        ),
      );
      if (frame === 0) {
        firstPixel = pixel;
        expect(pixel).toBeGreaterThan(0.79);
      }
      expect(pixel).toBeGreaterThan(
        firstPixel * Math.exp((-options.decayPerSecond * frame) / 60) * 0.97,
      );
      expect(pixel).toBeLessThanOrEqual(
        firstPixel * Math.exp((-options.decayPerSecond * frame) / 60) + 0.001,
      );
      submitted = foam;
    }
    fluidFeature.trimRetired();
    kernel.trimPoolTextures?.();
    expect(errors).toEqual([]);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluidFeature.dispose();
    kernel.dispose();
    native.destroy();
  }
});

it('retains rotated producer foam in world history after its local patch exits and resets', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const fluidFeature = createWaterFluidKernelFeature(kernel.assets);
  const options = { resolution: 16, decayPerSecond: 0.6, strengthPerMps: 0.5 };
  const material = {
    worldIdentity: 'ocean-world',
    bodyGuid: 'ocean',
    bodyGeneration: 1,
    materialHandle: 1,
    mapping: { kind: 'mapped' as const, centerXZ: [0, 0] as const, extentM: 16 },
  };
  const source = {
    ...material,
    recipeGuid: 'shallow',
    simulationGeneration: 1,
    viewIdentity: 'main',
  };
  const names = waterAdvancedOutputNames(source.recipeGuid, source.bodyGuid, source.worldIdentity);
  const fieldTex = kernel.assets
    .createTexture({
      width: 16,
      height: 16,
      format: gpuTextureFormatToCode('rgba32float'),
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING,
      label: names.foam,
    })
    .unwrap();
  const mappingTex = kernel.assets
    .createTexture({
      width: 2,
      height: 2,
      format: gpuTextureFormatToCode('rgba32float'),
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING,
      label: names.mapping,
    })
    .unwrap();
  const producerShaderFrame0 = kernel.assets
    .registerShaderProgram({
      code: `
@group(0) @binding(0) var foam: texture_storage_2d<rgba32float,write>;
@group(0) @binding(1) var mapping: texture_storage_2d<rgba32float,write>;
@compute @workgroup_size(16,16) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  textureStore(foam, vec2<i32>(id.xy), vec4<f32>(0.75, 0.0, 0.0, 0.0));
  if (all(id.xy < vec2<u32>(2))) {
    textureStore(mapping, vec2<i32>(id.xy), select(vec4<f32>(-2.0, 1.0, 4.0, 4.0), vec4<f32>(1.57079632679, 1.0, 0.0, 0.0), id.x == 1u));
  }
}`,
      computeEntryPoint: 'main',
      layoutFamilyId: 0,
      label: 'shallow-foam-producer-f0',
    })
    .unwrap();
  const producerShaderRest = kernel.assets
    .registerShaderProgram({
      code: `
@group(0) @binding(0) var foam: texture_storage_2d<rgba32float,write>;
@group(0) @binding(1) var mapping: texture_storage_2d<rgba32float,write>;
@compute @workgroup_size(16,16) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  textureStore(foam, vec2<i32>(id.xy), vec4<f32>(0.0, 0.0, 0.0, 0.0));
  if (all(id.xy < vec2<u32>(2))) {
    textureStore(mapping, vec2<i32>(id.xy), select(vec4<f32>(5.0, 1.0, 4.0, 4.0), vec4<f32>(1.57079632679, 1.0, 0.0, 0.0), id.x == 1u));
  }
}`,
      computeEntryPoint: 'main',
      layoutFamilyId: 0,
      label: 'shallow-foam-producer-rest',
    })
    .unwrap();

  let submitted: WaterFluidFoamFrame | undefined;
  let firstPixel = 0;
  try {
    for (let frame = 0; frame < 60; frame++) {
      const foam = prepareWaterFluidFoamFrame(
        { timeSeconds: frame / 60, materials: [material], roots: [], events: [] },
        options,
        0,
        frame + 1,
        submitted,
      ).unwrap();
      if (foam === undefined) throw new Error('Missing composed-foam fixture frame');
      const builder = new KernelRenderGraphBuilder<{ readonly ticket: number }>();
      const produced = frame < 40;
      if (produced) {
        const fieldHandle = builder
          .importTexture(
            names.foam,
            { format: 'rgba32float', width: 16, height: 16 },
            () => fieldTex,
          )
          .unwrap();
        const mappingHandle = builder
          .importTexture(
            names.mapping,
            { format: 'rgba32float', width: 2, height: 2 },
            () => mappingTex,
          )
          .unwrap();
        let prodBg: BindingSetId = 0 as BindingSetId;
        const shaderId = frame === 0 ? producerShaderFrame0 : producerShaderRest;
        builder
          .addComputePass('shallow-foam-producer', {
            textureWrites: [fieldHandle, mappingHandle],
            prepare: (_f, res) => {
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, fieldHandle);
              res.bindTexture(b, 1, mappingHandle);
              prodBg = b.finish();
            },
            encode: (pass) => {
              pass.dispatch(shaderId, prodBg, 0, 0, 1, 1, 1);
            },
          })
          .unwrap();
      }
      const render = {
        token: `frame-${frame}`,
        frameNumber: frame + 1,
        deviceGeneration: 0,
        simulations: [],
        waterInfoViewIdentity: 'main',
        contactFoam: foam,
        shallowFoamSources: produced
          ? [{ ...source, simulationGeneration: frame < 20 ? 1 : 2 }]
          : [],
        required: new Set<string>(),
        encoded: new Set<string>(),
      };
      const installed = fluidFeature
        .installIntoGraph(builder, {
          waterFluid: render,
          waterInfoPublication: undefined,
          resolveShallowFoamSource: (candidate) =>
            produced && candidate.viewIdentity === 'main'
              ? {
                  foam: { textureId: fieldTex, format: 'rgba32float', width: 16, height: 16 },
                  mapping: { textureId: mappingTex, format: 'rgba32float', width: 2, height: 2 },
                }
              : undefined,
        })
        .unwrap();
      const contactFoam = installed.contactFoam;
      if (contactFoam === undefined) throw new Error('Missing submitted composed foam output');
      const ticketId = 2000 + frame;
      builder
        .addReadbackPass('composed-foam-readback', {
          source: contactFoam,
          ticketId: (f) => f.ticket,
        })
        .unwrap();
      const graph = builder.compile({ surfaceSize: { width: 16, height: 16 } }).unwrap();
      if (produced) {
        const passes = graph.inspect().passes.map((pass) => pass.name);
        expect(passes.indexOf('shallow-foam-producer')).toBeLessThan(
          passes.indexOf('water-fluid-shallow-foam-merge0'),
        );
      }
      graph.execute(kernel, { ticket: ticketId }).unwrap();
      const img = (await kernel.readbackTicket(ticketId)).unwrap();
      expect([...render.required].every((pass) => render.encoded.has(pass))).toBe(true);
      const bytes = new DataView(img.pixels.buffer, img.pixels.byteOffset, img.pixels.byteLength);
      const pixel = halfFloat.f16ToF32(bytes.getUint16((8 * 16 + 5) * 8, true));
      if (frame === 0) {
        expect(halfFloat.f16ToF32(bytes.getUint16((8 * 16 + 4) * 8, true))).toBeCloseTo(0.375, 3);
      }
      if (frame === 0) {
        firstPixel = pixel;
        expect(pixel).toBeCloseTo(0.75, 3);
      }
      const decayed = firstPixel * Math.exp((-options.decayPerSecond * frame) / 60);
      expect(pixel).toBeGreaterThan(decayed * 0.97);
      expect(pixel).toBeLessThanOrEqual(decayed + 0.001);
      submitted = foam;
    }
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    fluidFeature.dispose();
    kernel.assets.destroyTexture(fieldTex);
    kernel.assets.destroyTexture(mappingTex);
    kernel.dispose();
    native.destroy();
  }
});
