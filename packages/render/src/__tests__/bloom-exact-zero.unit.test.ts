import { readFileSync } from 'node:fs';
import { mat4, vec3 } from '@forgeax/engine-math';
import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { RhiDevice } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { ok } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import { standardBloomAdmitted } from '../bloom-admission';
import { prepareStandardLighting } from '../pipeline/standard-lighting/prepare';
import { deriveStandardTopologyInput } from '../pipeline/standard-lighting/topology';
import { standardPipeline } from '../pipeline/standard-pipeline';
import { inspectStandardBloomGraph } from '../pipeline/standard-post';
import { DEFAULT_STANDARD_PROFILE, STANDARD_PIPELINE_ID } from '../pipeline/standard-profile';
import type { RenderPipelineFrame, RenderPipelineTopology } from '../render-pipeline';
import { selectTestStandardClusterTransport as selectStandardClusterTransport } from './cluster-test-abi';

let device: RhiDevice;

beforeAll(async () => {
  const adapter = await rhi.requestAdapter();
  if (!adapter.ok) throw adapter.error;
  const result = await adapter.value.requestDevice();
  if (!result.ok) throw result.error;
  device = result.value;
});

function topology(
  bloom: 'off' | 'on',
  bloomIntensity = 1,
  postProcessing = true,
): RenderPipelineTopology {
  return {
    pipelineId: STANDARD_PIPELINE_ID,
    standardProfile: DEFAULT_STANDARD_PROFILE,
    config: { ambientOcclusion: { enabled: false } },
    surface: {
      width: 640,
      height: 360,
      storageFormat: 'bgra8unorm',
      viewFormat: 'bgra8unorm-srgb',
    },
    camera: {
      tonemap: 'aces-filmic',
      antialias: 'fxaa',
      bloom,
      bloomIntensity,
      postProcessing,
    },
    shadow: {
      directional: { mapSize: 64, cascadeCount: 1 },
      spotMapSize: 64,
      pointCount: 0,
      pointFaceSize: 64,
      spotCount: 0,
    },
    lane: {
      compute: true,
      storageBuffer: true,
      multisample: false,
      maxColorAttachments: 8,
    },
    featureTopologySignature: 'none',
    gpuDrivenTopologySignature: '',
    opaque: { lane: 'forward', lateOcclusion: true },
  };
}

function clusteredStandardLighting() {
  const prepared = prepareStandardLighting({
    directional: undefined,
    local: [{ kind: 'point' as const, shadowed: false, position: vec3.create(0, 0, -4), range: 2 }],
    view: mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]),
    projection: mat4.perspective(mat4.create(), Math.PI / 3, 1, 0.1, 100),
    near: 0.1,
    far: 100,
    grid: { x: 4, y: 3, z: 4 },
    lightCount: DEFAULT_STANDARD_PROFILE.lightCount,
    renderPath: 'forward',
  });
  if (!prepared.ok) throw prepared.error;
  const transport = selectStandardClusterTransport(
    { compute: true, storageBuffer: true, membershipPipelineReady: true },
    prepared.value,
  );
  if (!transport.ok) throw transport.error;
  const lighting = deriveStandardTopologyInput({
    kind: 'clustered',
    prepared: prepared.value,
    transport: transport.value,
  });
  if (!lighting.ok) throw lighting.error;
  return lighting.value;
}

function inspect(bloom: 'off' | 'on', bloomIntensity = 1, postProcessing = true) {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const built = standardPipeline.build(
    {
      graph,
      standardLighting: clusteredStandardLighting(),
      projectGpuDriven: () => ok(undefined),
      contributeFeatures: () => ok(undefined),
    },
    topology(bloom, bloomIntensity, postProcessing),
  );
  if (!built.ok) throw built.error;
  const compiled = graph.compile({ device, surfaceSize: { width: 640, height: 360 } });
  if (!compiled.ok) throw compiled.error;
  return compiled.value.inspect();
}

describe('Standard Bloom exact-zero topology', () => {
  it.each([
    ['off', 'aces-filmic', 1, false],
    ['on', 'aces-filmic', 0, false],
    ['on', 'none', 1, true],
    ['on', 'aces-filmic', 1, true],
  ] as const)('uses one effective admission for %s/%s/%s', (bloom, tonemap, intensity, expected) => {
    const camera = { bloom, tonemap, bloomIntensity: intensity };
    expect(standardBloomAdmitted(camera)).toBe(expected);
  });

  it('Bloom off declares no Bloom targets or passes', () => {
    const info = inspect('off');
    const bloomPasses = info.passes.filter((pass) => pass.name.startsWith('bloom-'));
    const bloomResources = info.resources.filter((resource) => resource.label.startsWith('bloom-'));
    expect(bloomPasses).toHaveLength(0);
    expect(bloomResources).toHaveLength(0);
    expect(inspectStandardBloomGraph(info)).toEqual({
      status: 'empty',
      targetCount: 0,
      targetBytes: 0,
      passCount: 0,
      levelCount: 0,
      levelDimensions: [],
      horizontalPassCount: 0,
      verticalPassCount: 0,
    });
    expect({
      targetCount: bloomResources.length,
      passCount: bloomPasses.length,
      encodeCount: bloomPasses.length,
      bindGroupCount: bloomPasses.length,
      uploadCount: bloomPasses.length,
      residentBytes: bloomResources.length,
    }).toEqual({
      targetCount: 0,
      passCount: 0,
      encodeCount: 0,
      bindGroupCount: 0,
      uploadCount: 0,
      residentBytes: 0,
    });
  });

  it('treats intensity=0 as exact-zero even when the Camera enum is on', () => {
    const info = inspect('on', 0);
    expect(info.passes.filter((pass) => pass.name.startsWith('bloom-'))).toHaveLength(0);
    expect(info.resources.filter((resource) => resource.label.startsWith('bloom-'))).toHaveLength(
      0,
    );
    expect(inspectStandardBloomGraph(info).status).toBe('empty');
  });

  it('keeps Bloom declaration behind the camera gate in both lane owners', () => {
    const forwardSource = readFileSync(
      new URL('../pipeline/standard-forward-lane.ts', import.meta.url),
      'utf8',
    );
    const clusteredSource = readFileSync(
      new URL('../pipeline/standard-deferred-lane.ts', import.meta.url),
      'utf8',
    );
    const postSource = readFileSync(
      new URL('../pipeline/standard-post.ts', import.meta.url),
      'utf8',
    );
    expect(forwardSource).toContain('addStandardPost');
    expect(clusteredSource).toContain('addStandardPost');
    const stagesSource = readFileSync(
      new URL('../pipeline/standard-output/layout.ts', import.meta.url),
      'utf8',
    );
    expect(stagesSource).toContain('standardBloomAdmitted(camera) ? stage.bloom : 0');
    expect(stagesSource).toContain(
      'if (topology.clearOnly || topology.camera.postProcessing === false) return 0;',
    );
    const gate = postSource.indexOf('bloom: (stages & stage.bloom) !== 0');
    const declaration = postSource.indexOf('const levels = deriveStandardBloomLevels(', gate);
    expect(postSource).toContain(
      'const stages = context.outputStages ?? standardOutputStages(topology)',
    );
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(declaration).toBeGreaterThan(gate);
  });

  it('declares no Bloom work when camera post-processing is disabled', () => {
    const info = inspect('on', 1, false);
    expect(info.passes.filter((pass) => pass.name.startsWith('bloom-'))).toHaveLength(0);
    expect(info.resources.filter((resource) => resource.label.startsWith('bloom-'))).toHaveLength(
      0,
    );
    expect(inspectStandardBloomGraph(info).status).toBe('empty');
  });

  it('keeps one shared Bloom chain when enabled', () => {
    {
      const info = inspect('on');
      expect(inspectStandardBloomGraph(info)).toEqual({
        status: 'valid',
        targetCount: 15,
        targetBytes: 3_224_640,
        passCount: 15,
        levelCount: 5,
        levelDimensions: [
          { width: 320, height: 180 },
          { width: 160, height: 90 },
          { width: 80, height: 45 },
          { width: 40, height: 23 },
          { width: 20, height: 12 },
        ],
        horizontalPassCount: 5,
        verticalPassCount: 5,
      });
      expect(
        info.resources.find((resource) => resource.label === 'bloom-horizontal-0'),
      ).toMatchObject({
        descriptor: {
          kind: 'texture',
          format: 'rgba16float',
          size: { width: 320, height: 180 },
          width: 320,
          height: 180,
          depthOrArrayLayers: 1,
          mipLevelCount: 1,
          sampleCount: 1,
        },
      });
      expect(
        info.passes.map((pass) => pass.name).filter((name) => name.startsWith('bloom-')),
      ).toEqual([
        'bloom-downsample-1',
        'bloom-downsample-2',
        'bloom-downsample-3',
        'bloom-downsample-4',
        'bloom-horizontal-4',
        'bloom-vertical-4',
        'bloom-horizontal-3',
        'bloom-vertical-3',
        'bloom-horizontal-2',
        'bloom-vertical-2',
        'bloom-horizontal-1',
        'bloom-vertical-1',
        'bloom-horizontal-0',
        'bloom-vertical-0',
        'bloom-composite',
      ]);
    }
  });

  it('bounds unrelated resource visits while checking all five Bloom levels', () => {
    const info = inspect('on');
    const template = info.resources[0];
    if (template === undefined) throw new Error('compiled graph has no resources');
    let visits = 0;
    const unrelated = Array.from({ length: 128 }, (_, index) => ({
      ...template,
      get label() {
        visits++;
        return `unrelated-${index}`;
      },
    }));
    const inspection = inspectStandardBloomGraph({
      ...info,
      resources: [...unrelated, ...info.resources],
    });
    expect(inspection).toMatchObject({ status: 'valid', targetBytes: 3_224_640, levelCount: 5 });
    expect(visits).toBeLessThanOrEqual(3 * unrelated.length);
  });

  it('fails closed when a canonical Bloom descriptor drifts', () => {
    const info = inspect('on');
    const drifted = {
      ...info,
      resources: info.resources.map((resource) =>
        resource.label === 'bloom-horizontal-0'
          ? {
              ...resource,
              descriptor:
                resource.descriptor.kind === 'texture'
                  ? { ...resource.descriptor, format: 'rgba8unorm' as const }
                  : resource.descriptor,
            }
          : resource,
      ),
    };
    expect(inspectStandardBloomGraph(drifted)).toEqual({
      status: 'invalid',
      targetCount: 0,
      targetBytes: 0,
      passCount: 0,
      levelCount: 0,
      levelDimensions: [],
      horizontalPassCount: 0,
      verticalPassCount: 0,
    });
  });

  it('rejects a graph with a missing canonical Bloom target', () => {
    const info = inspect('on');
    const drifted = {
      ...info,
      resources: info.resources.filter((resource) => resource.label !== 'bloom-horizontal-0'),
    };
    expect(inspectStandardBloomGraph(drifted)).toEqual({
      status: 'invalid',
      targetCount: 0,
      targetBytes: 0,
      passCount: 0,
      levelCount: 0,
      levelDimensions: [],
      horizontalPassCount: 0,
      verticalPassCount: 0,
    });
  });

  it('rejects a graph with a missing canonical Bloom pass', () => {
    const info = inspect('on');
    const drifted = {
      ...info,
      passes: info.passes.filter((pass) => pass.name !== 'bloom-horizontal-1'),
    };
    expect(inspectStandardBloomGraph(drifted)).toEqual({
      status: 'invalid',
      targetCount: 0,
      targetBytes: 0,
      passCount: 0,
      levelCount: 0,
      levelDimensions: [],
      horizontalPassCount: 0,
      verticalPassCount: 0,
    });
  });

  it('rejects forged odd-scale extents instead of reporting inferred sizes or cost', () => {
    const info = inspect('on');
    const forgedLabels = new Set(['bloom-horizontal-0', 'bloom-horizontal-1', 'bloom-vertical-0']);
    const forged = {
      ...info,
      resources: info.resources.map((resource) =>
        forgedLabels.has(resource.label) && resource.descriptor.kind === 'texture'
          ? {
              ...resource,
              descriptor: {
                ...resource.descriptor,
                size: { width: 4, height: 4 },
                width: 4,
                height: 4,
              },
              extent: { width: 4, height: 4, depthOrArrayLayers: 1 },
              byteSize: 128,
            }
          : resource,
      ),
    };
    expect(inspectStandardBloomGraph(forged)).toEqual({
      status: 'invalid',
      targetCount: 0,
      targetBytes: 0,
      passCount: 0,
      levelCount: 0,
      levelDimensions: [],
      horizontalPassCount: 0,
      verticalPassCount: 0,
    });
  });
});
