import { deriveVertexLayoutProjection } from '@forgeax/engine-geometry';
import { err, ok, type RenderPipeline, RhiError } from '@forgeax/engine-rhi';
import { createMaterialShaderProgram, type MaterialShaderArtifact } from '@forgeax/engine-shader';
import { expect, it, vi } from 'vitest';
import type { MaterialShaderPipelineEntry } from '../../record/render-context';
import { gpuLanePreparesAsynchronously } from '../batch-execution';
import { createRasterPipelines, type RasterPipelineShape } from '../production-raster-classes';
import type { MaterialAbiRasterAdapter } from '../production-raster-material';

function fixture() {
  const ready = { pipeline: {} as RenderPipeline } as MaterialShaderPipelineEntry;
  const get = vi.fn(() => ready);
  const prepare = vi.fn(() => null);
  const artifacts: MaterialShaderArtifact[] = [];
  const pipeline: MaterialAbiRasterAdapter['pipeline'] = (...args) => {
    artifacts.push(args[7]);
    const factory = args[11] ?? get;
    const entry = factory('test::raster', false);
    return entry === null
      ? err(
          new RhiError({
            code: 'rhi-not-available',
            expected: 'pipeline preparation completes',
            hint: 'retry the scene snapshot',
          }),
        )
      : ok(entry.pipeline);
  };
  const layoutProjection = deriveVertexLayoutProjection({ position: new Float32Array(9) });
  const shape = {
    raster: { pipeline },
    artifact: { material: 'test::raster', program: createMaterialShaderProgram('synthetic') },
    prepared: { mesh: { layoutProjection }, batch: { key: { topology: 'triangle-list' } } },
    deformation: 'rigid',
    format: 'rgba16float',
    sampleCount: 1,
    rendererRecording: true,
    shaderUvSetCount: 0,
    layoutProjection,
    topology: 'triangle-list',
    preparationFactory: prepare,
  } as unknown as RasterPipelineShape;
  return { pipelines: createRasterPipelines(shape), get, prepare, artifacts };
}

it.each([
  { entry: undefined, coverage: false },
  { entry: 'fs_opaque', coverage: false },
  { entry: 'fs_gbuffer', coverage: false },
  { entry: 'fs_scene_velocity', coverage: false },
  { entry: 'fs_temporal', coverage: false },
  { entry: 'fs_temporal', coverage: true },
])('keeps $entry (coverage $coverage) synchronous until explicit preparation', ({
  entry,
  coverage,
}) => {
  const f = fixture();
  expect(f.pipelines(entry, coverage)(['rgba16float']).ok).toBe(true);
  expect(f.artifacts[0]?.fragmentEntry).toBe(entry);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.get).toHaveBeenCalledTimes(1);
  const pending = fixture();
  expect(pending.pipelines(entry, coverage)(['rgba16float'], undefined, true).ok).toBe(false);
  expect(pending.artifacts[0]?.fragmentEntry).toBe(entry);
  expect(pending.prepare).toHaveBeenCalledTimes(1);
  expect(pending.get).not.toHaveBeenCalled();
});

it('prepares builtin Unlit before encoding instead of starting asynchronous work in capture', () => {
  expect(
    gpuLanePreparesAsynchronously({ material: 'forgeax::default-unlit' } as MaterialShaderArtifact),
  ).toBe(true);
  expect(
    gpuLanePreparesAsynchronously({ material: 'test::custom' } as MaterialShaderArtifact),
  ).toBe(false);
});
