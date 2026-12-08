import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mat4, vec3 } from '@forgeax/engine-math';
import type { BindGroupDescriptor } from '@forgeax/engine-rhi';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { resolveMaterialShaderVariantSet } from '../assembly/material-shader-policy';
import { MaterialResource } from '../material-resource';
import {
  createPbrSkinMeshBindGroupEntries,
  pbrSkinMeshDynamicOffsets,
  SHADOW_CASTER_SHADER_ID,
  shadowCasterVariantSet,
} from '../pbr-pipeline.js';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { ensureTypedShadowViewBg, prepareShadowMaterialPipelines } from '../record/shadow-pass.js';
import type { MaterialSnapshot } from '../render-system-extract';
import { MaterialDispatch } from '../scene/material-dispatch';

describe('skinned shadow caster', () => {
  it('preserves distinct canonical define text for all 32 capability selections', () => {
    const identities = new Set<string>();
    for (let mask = 0; mask < 32; mask++) {
      const storage = (mask & 1) !== 0;
      const skin = (mask & 2) !== 0;
      const sceneIndex = (mask & 4) !== 0;
      const alpha = (mask & 8) !== 0;
      const color = (mask & 16) !== 0;
      const defines: Record<string, boolean> = {
        ALPHA_MASK: alpha,
        GPU_DRIVEN_SCENE_INDEX_AVAILABLE: sceneIndex,
        GPU_DRIVEN_SCENE_INDEX_EXPLICIT: false,
        SKINNING_DISABLED: !skin,
        STORAGE_BUFFER_AVAILABLE: storage,
      };
      if (color) defines.VERTEX_COLOR_AVAILABLE = true;
      const expected = Object.entries(defines)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, value]) => `${name}=${String(value)}`)
        .join('+');
      const identity = shadowCasterVariantSet(storage, skin, sceneIndex, alpha, color);
      expect(identity).toBe(expected);
      identities.add(identity);
    }
    expect(identities.size).toBe(32);
  });

  it('derives closed capability variants without changing the shader identity', () => {
    expect(shadowCasterVariantSet(true, false)).toBe(
      'ALPHA_MASK=false+GPU_DRIVEN_SCENE_INDEX_AVAILABLE=false+GPU_DRIVEN_SCENE_INDEX_EXPLICIT=false+SKINNING_DISABLED=true+STORAGE_BUFFER_AVAILABLE=true',
    );
    expect(shadowCasterVariantSet(false, true)).toBe(
      'ALPHA_MASK=false+GPU_DRIVEN_SCENE_INDEX_AVAILABLE=false+GPU_DRIVEN_SCENE_INDEX_EXPLICIT=false+SKINNING_DISABLED=false+STORAGE_BUFFER_AVAILABLE=false',
    );
    expect(shadowCasterVariantSet(true, true)).toBe(
      'ALPHA_MASK=false+GPU_DRIVEN_SCENE_INDEX_AVAILABLE=false+GPU_DRIVEN_SCENE_INDEX_EXPLICIT=false+SKINNING_DISABLED=false+STORAGE_BUFFER_AVAILABLE=true',
    );
  });

  it('uses the animated palette in WGSL and binds the same slice in the shadow pass', () => {
    const shader = readFileSync(
      fileURLToPath(new URL('../../../shader/src/shadow_caster.wgsl', import.meta.url)),
      'utf8',
    );
    const record = readFileSync(
      fileURLToPath(new URL('../record/shadow-pass.ts', import.meta.url)),
      'utf8',
    );
    const builder = readFileSync(
      fileURLToPath(new URL('../pipeline-builder.ts', import.meta.url)),
      'utf8',
    );
    expect(shader).toContain('#pragma variant_axis SKINNING_DISABLED');
    expect(shader).toContain('#pragma variant_axis ALPHA_MASK');
    expect(shader).toContain('#pragma variant_axis VERTEX_COLOR_AVAILABLE');
    expect(shader).toContain('#pragma material_slot surface');
    expect(shader).toContain('#import forgeax_material::parameters::{material}');
    expect(shader).toContain('@group(1) @binding(46)');
    expect(shader).toContain('evaluate_standard_surface(input, material)');
    expect(shader).toContain('discard;');
    expect(shader).toContain('#import forgeax_skin::task::');
    expect(shader).toContain('skinTaskBlend(');
    expect(shader).toContain('let materialIndex = visible.y;');
    expect(shader).toContain('skinTaskDescriptor(paletteBase)');
    expect(shader).not.toContain('meshes[meshIndex]');
    expect(shader).toContain('@location(13) color : vec4<f32>');
    expect(shader).toContain('out.color = in.color;');
    expect(record).toContain("runtime.skinTask?.(entry.source, 'shadow')");
    expect(record).toContain('geometrySkinBindGroup(');
    expect(builder).toContain('vertexBuffers: ctx.vertexBuffers');
    expect(builder).toContain('buffers: vertexBuffers');
  });

  it('keeps the optional scene-material binding out of the WebGL2 shadow singleton', () => {
    const record = readFileSync(
      fileURLToPath(new URL('../record/shadow-pass.ts', import.meta.url)),
      'utf8',
    );
    const singleton = record.slice(
      record.indexOf('const ensureSpotShadowMaterialBg ='),
      record.indexOf('function ensureGpuDrivenShadowMaterialBg'),
    );
    expect(singleton).toContain('if (runtime.device.caps.storageBuffer)');
    expect(singleton).toContain('bgBuf(46, sceneMaterialBuffer)');
    const sceneMaterialEntry = singleton.slice(
      singleton.lastIndexOf('bgBuf(46, sceneMaterialBuffer)'),
    );
    expect(singleton).toContain('c.gpuDrivenStandardPbrFrameResources?.sceneMaterialBuffer');
    expect(singleton).toContain('meshSsboBuffer(c.pipelineState.meshStorageBuffer, 0)');
    expect(singleton).not.toContain('pipelineState.meshStorageBuffer.buffer');
    expect(sceneMaterialEntry).not.toContain('pipelineState.materialUniformBuffer.buffer');
    expect(singleton.indexOf('if (runtime.device.caps.storageBuffer)')).toBeLessThan(
      singleton.indexOf('bgBuf(46, sceneMaterialBuffer)'),
    );
  });

  it('keeps mixed static and skinned shadow draws on matching variants and bindings', () => {
    const recordSource = readFileSync(
      fileURLToPath(new URL('../record/shadow-pass.ts', import.meta.url)),
      'utf8',
    );
    const variants = [
      {
        defines: {
          SKINNING_DISABLED: true,
          STORAGE_BUFFER_AVAILABLE: false,
        },
      },
      {
        defines: {
          SKINNING_DISABLED: false,
          STORAGE_BUFFER_AVAILABLE: false,
        },
      },
    ];
    const staticVariant = resolveMaterialShaderVariantSet(
      shadowCasterVariantSet(false, false),
      variants,
      'wgpu-webgl2',
      false,
    );
    const skinnedVariant = resolveMaterialShaderVariantSet(
      shadowCasterVariantSet(false, true),
      variants,
      'wgpu-webgl2',
      false,
    );

    expect(staticVariant).toBe('SKINNING_DISABLED=true+STORAGE_BUFFER_AVAILABLE=false');
    expect(skinnedVariant).toBe('SKINNING_DISABLED=false+STORAGE_BUFFER_AVAILABLE=false');
    expect(recordSource).toContain('entry.mesh.layoutProjection');
    expect(recordSource).toContain("skinned ? 'pbr-skin' : 'pbr'");
    expect(recordSource).toContain('geometrySkinBindGroup(');
    expect(recordSource).toContain('pbrSkinMeshDynamicOffsets(');

    const meshBuffer = {} as never;
    const paletteBuffer = {} as never;
    const task = {
      data: paletteBuffer,
      auxiliary: {} as never,
      dataOffset: 512,
      auxiliaryOffset: 768,
      dataSize: 128,
      auxiliarySize: 16,
      jointCount: 1,
      flags: 1,
    };
    const entries = createPbrSkinMeshBindGroupEntries(meshBuffer, 64, task);
    expect(entries.map((entry) => entry.binding)).toEqual([0, 1, 2]);
    expect(entries[1]?.resource).not.toEqual(entries[2]?.resource);
    expect(pbrSkinMeshDynamicOffsets(256, task, true)).toEqual([256, 768]);
    expect(pbrSkinMeshDynamicOffsets(256, task, false)).toEqual([256, 512, 768]);
  });

  it.each([
    false,
    true,
  ])('binds the actual projector and cloud slots on the shadow view (projector=%s)', (projectorAvailable) => {
    const state = {
      viewBindGroupLayout: {},
      viewUniformBuffer: {},
      defaultSampler: {},
      defaultWhiteTextureView: {},
      shadowArrayFallbackTextureView: {},
      shadowAtlasFallbackTextureView: {},
      shadowParamsBuffer: {},
      shadowCasterCascadeBuffer: {},
      perPassResources: { shadowSampler: {} },
      projectorAvailable,
      extendedLightingAvailable: false,
    };
    const descriptors: BindGroupDescriptor[] = [];
    const context = {
      pipelineState: state,
      frameState: { viewBindGroupCache: new WeakMap() },
      bindGroupCounts: { createBindGroup: 0, keys: [] },
      runtime: {
        device: {
          caps: { storageBuffer: false },
          createBindGroup: (desc: BindGroupDescriptor) => {
            descriptors.push(desc);
            return ok({});
          },
        },
      },
    } as unknown as _InternalRenderPipelineContext;
    const first = ensureTypedShadowViewBg(context, 0, 256, 'test-shadow');
    expect(first).not.toBeNull();
    const bindings = new Map(
      descriptors[0]?.entries.map((entry) => [entry.binding, entry.resource]),
    );
    expect(bindings.has(11)).toBe(projectorAvailable);
    expect(bindings.has(12)).toBe(projectorAvailable);
    expect(bindings.has(16)).toBe(projectorAvailable);
    if (projectorAvailable) {
      expect(bindings.get(11)?.value).toBe(state.defaultWhiteTextureView);
      expect(bindings.get(12)?.value).toBe(state.defaultSampler);
      expect(bindings.get(16)?.value).toBe(state.defaultWhiteTextureView);
    }
    expect(bindings.get(17)?.value).toBe(state.defaultSampler);
    expect(ensureTypedShadowViewBg(context, 0, 256, 'test-shadow')).toBe(first);
    // Slot 17 remains present on the minimum profile, even when projector and cloud are absent.
    state.defaultSampler = {};
    expect(ensureTypedShadowViewBg(context, 0, 256, 'test-shadow')).not.toBe(first);
    expect(descriptors[1]?.entries.find((entry) => entry.binding === 17)?.resource.value).toBe(
      state.defaultSampler,
    );
  });

  it('uses the visible scene index for multi-batch capable shadows', () => {
    const shader = readFileSync(
      fileURLToPath(new URL('../../../shader/src/shadow_caster.wgsl', import.meta.url)),
      'utf8',
    );
    const recordSource = readFileSync(
      fileURLToPath(new URL('../record/shadow-pass.ts', import.meta.url)),
      'utf8',
    );
    expect(shadowCasterVariantSet(true, false, true)).toBe(
      'ALPHA_MASK=false+GPU_DRIVEN_SCENE_INDEX_AVAILABLE=true+GPU_DRIVEN_SCENE_INDEX_EXPLICIT=false+SKINNING_DISABLED=true+STORAGE_BUFFER_AVAILABLE=true',
    );
    expect(shadowCasterVariantSet(true, false, true, false, true)).toContain(
      'VERTEX_COLOR_AVAILABLE=true',
    );
    expect(shader).toContain('@group(3) @binding(2) var<storage, read> visibleItems');
    expect(shader).toContain('#pragma variant_axis GPU_DRIVEN_SCENE_INDEX_EXPLICIT');
    expect(shader).toContain('let sceneDraw = sceneIndexDraw(visible.x);');
    expect(shader).not.toContain('meshes[meshIndex]');
    expect(recordSource).toContain('gpuDrivenShadowBatchProjections?.get');
    expect(recordSource).toContain('for (const batch of viewSubmission.plan.batches)');
    const capableRecord = recordSource.slice(
      recordSource.indexOf('function recordGpuDrivenShadowIfPublished'),
      recordSource.indexOf('export function encodeShadowPass'),
    );
    expect(capableRecord).not.toContain('validatedOrdered');
    expect(recordSource).toContain(
      'const offset = raster.indirectOffset + level * GPU_DRIVEN_INDIRECT_COMMAND_BYTES;',
    );
    expect(recordSource).toContain('pass.drawIndexedIndirect(indirect, offset)');
    expect(recordSource).toContain("batch.key.admission === 'alpha-mask'");
    expect(recordSource).toContain('ensureGpuDrivenShadowMaterialBg');
    const shadowBootVariants = [
      {
        defines: {
          ALPHA_MASK: false,
          GPU_DRIVEN_SCENE_INDEX_AVAILABLE: false,
          GPU_DRIVEN_SCENE_INDEX_EXPLICIT: false,
          SKINNING_DISABLED: true,
          STORAGE_BUFFER_AVAILABLE: false,
        },
      },
      {
        defines: {
          ALPHA_MASK: true,
          GPU_DRIVEN_SCENE_INDEX_AVAILABLE: false,
          GPU_DRIVEN_SCENE_INDEX_EXPLICIT: false,
          SKINNING_DISABLED: true,
          STORAGE_BUFFER_AVAILABLE: false,
        },
      },
    ];
    expect(
      resolveMaterialShaderVariantSet(undefined, shadowBootVariants, 'wgpu-webgl2', false, 0),
    ).toBe(
      'ALPHA_MASK=false+GPU_DRIVEN_SCENE_INDEX_AVAILABLE=false+GPU_DRIVEN_SCENE_INDEX_EXPLICIT=false+SKINNING_DISABLED=true+STORAGE_BUFFER_AVAILABLE=false',
    );
  });

  const shadowMaterial = (
    materialHandle: number,
    module = 'forgeax::default-standard-pbr',
    entries: { vertexEntry?: string; fragmentEntry?: string } = {},
  ): MaterialSnapshot => ({
    materialHandle,
    baseColor: vec3.create(1, 1, 1),
    metallic: 0,
    roughness: 1,
    paramSnapshot: { alphaCutoff: 0.4 },
    passes: [
      {
        name: 'shadow',
        program: { module, ...entries },
        renderState: { tags: { LightMode: 'ShadowCaster' } },
      },
    ],
  });

  function preparation(resources: MaterialResource[]) {
    let frame = new MaterialDispatch().materials();
    for (const resource of resources) frame = frame.with(resource);
    const request = vi.fn(() => ({ pipeline: {}, group2Contract: 'mesh' }));
    const context = {
      materialFrame: frame,
      pipelinePreparationEntries: [
        {
          renderableIndex: 4,
          source: {
            transform: { world: mat4.identity(mat4.create()) },
            material: resources[0],
            materials: resources,
          },
          mesh: {
            layoutProjection: { attributes: [] },
            submeshes: resources.map((_resource, materialSlot) => ({
              materialSlot,
              topology: 'triangle-list',
            })),
          },
        },
      ],
      runtime: {
        device: { caps: { storageBuffer: false } },
        prepareMaterialShaderPipelineEntry: request,
      },
      frameState: {},
    } as unknown as _InternalRenderPipelineContext;
    return { frame, request, prepare: () => prepareShadowMaterialPipelines(context) };
  }

  it('keeps the accepted material and alpha-mask snapshot fixed through later adoption', () => {
    const original = shadowMaterial(42);
    const resource = new MaterialResource(original);
    const fixture = preparation([resource]);
    resource.adopt({ ...original, paramSnapshot: { alphaCutoff: 0 } });
    fixture.prepare();
    expect(fixture.frame.get(resource)?.snapshot).toBe(original);
    expect(fixture.frame.get(resource)?.snapshot.materialHandle).toBe(42);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    const call = fixture.request.mock.calls[0] as unknown[] | undefined;
    expect(call?.[0]).toBe(SHADOW_CASTER_SHADER_ID);
    expect(call?.[5]).toContain('ALPHA_MASK=true');
  });

  it('keeps each submesh material associated with its selected shadow program and entries', () => {
    const builtin = new MaterialResource(shadowMaterial(42));
    const custom = new MaterialResource(
      shadowMaterial(43, 'custom::cutout', {
        vertexEntry: 'vs_displaced',
        fragmentEntry: 'fs_cutout',
      }),
    );
    const fixture = preparation([builtin, custom]);
    fixture.prepare();
    const calls = fixture.request.mock.calls as unknown as unknown[][];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toBe(SHADOW_CASTER_SHADER_ID);
    expect(calls[1]?.[0]).toBe('custom::cutout');
    expect(calls[1]?.[18]).toBe('vs_displaced');
    expect(calls[1]?.[19]).toBe('fs_cutout');
  });
});
