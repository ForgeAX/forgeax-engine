import { vec3 } from '@forgeax/engine-math';
import {
  createMaterialShaderProgram,
  createStandardPbrArtifactReceipt,
} from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { type PrepareGpuDrivenDrawInput, prepareGpuDrivenDraw } from '../gpu-driven/prepared-draw';
import { gpuTemporalEligible } from '../gpu-driven/raster-selection';

function input(skinned = false): PrepareGpuDrivenDrawInput {
  const receipt = createStandardPbrArtifactReceipt(skinned);
  return {
    material: { baseColor: vec3.create(1, 1, 1), metallic: 0, roughness: 0.5, passes: [] },
    deformation: skinned ? 'skin' : 'rigid',
    artifact: {
      material: 'forgeax::default-standard-pbr',
      pass: 'forward',
      program: createMaterialShaderProgram('fixture'),
      layoutIdentity: receipt.reflection.layoutIdentity,
      bindings: [],
      deps: [],
      vertexInputs: receipt.vertexInputs.map((input) => ({ ...input })),
      receipt,
    },
    geometry: {
      identity: 'box',
      vertexInputs: receipt.vertexInputs.map((input) => ({ ...input })),
      topology: 'triangle-list',
      indexed: true,
    },
    generation: receipt.generation,
    draw: { kind: 'indexed', first: 0, count: 36, baseVertex: 0, topology: 'triangle-list' },
  };
}

it('carries both addressing entries and the producer material ABI into preparation', () => {
  const value = input(),
    result = prepareGpuDrivenDraw(value);
  expect(result.ok).toBe(true);
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    directEntry: value.artifact.receipt?.directEntry,
    sceneIndexEntry: value.artifact.receipt?.sceneIndexEntry,
    materialRow: value.artifact.receipt?.materialRow,
    resourceSlots: value.artifact.receipt?.resourceSlots,
  });
});

it('carries the stock temporal raster proof for a content-addressed program', () => {
  const value = input();
  const receipt = value.artifact.receipt;
  if (receipt === undefined) throw new Error('fixture receipt missing');
  const entry = (stage: 'vertex' | 'fragment', name: string) => ({ stage, name, bindings: [] });
  const prepare = (extra: object) =>
    prepareGpuDrivenDraw({
      ...value,
      artifact: {
        ...value.artifact,
        // A Standard material cooked in a game Pack has no recognisable name.
        material: 'sha256:96f5db0c2b5d9f6388758ca138fed3223c724f64ffc960e55a9e5470782e7706',
        receipt: { ...receipt, ...extra },
      },
    });
  const certified = prepare({
    positionBounds: 'standard-input',
    entryPoints: [entry('vertex', 'vs_temporal'), entry('fragment', 'fs_scene_velocity')],
  });
  if (!certified.ok) throw certified.error;
  expect(certified.value.stockTemporal).toEqual({ depthVelocity: true, sceneData: false });
  expect(
    gpuTemporalEligible(
      certified.value.identity.material,
      certified.value.identity.deformation,
      3,
      'opaque-depth-velocity',
      certified.value.stockTemporal,
    ),
  ).toBe(true);
  // Entries without the certified template position are not proof.
  const unbounded = prepare({
    positionBounds: undefined,
    entryPoints: [entry('vertex', 'vs_temporal'), entry('fragment', 'fs_scene_velocity')],
  });
  if (!unbounded.ok) throw unbounded.error;
  expect(unbounded.value.stockTemporal).toEqual({ depthVelocity: false, sceneData: false });
});

it('uses the published receipt independently of the logical shader name', () => {
  const value = input();
  const result = prepareGpuDrivenDraw({
    ...value,
    artifact: { ...value.artifact, material: 'game::custom' },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw result.error;
  expect(result.value.identity.material).toBe('game::custom');
  expect(result.value.vertexInputs).toBe(value.artifact.receipt?.vertexInputs);
  expect(result.value.receiptGeneration).toBe(value.generation);
});

it.each([
  'missing-uv',
  'reflection-mismatch',
  'vertex-input-mismatch',
  'alpha-mask-mismatch',
  'stale-generation',
] as const)('rejects %s before a draw can be recorded', (code) => {
  let value = input();
  const receipt = value.artifact.receipt;
  if (receipt === undefined) throw new Error('Missing fixture receipt');
  switch (code) {
    case 'missing-uv':
      value = {
        ...value,
        geometry: { ...value.geometry, vertexInputs: [] },
        artifact: {
          ...value.artifact,
          receipt: { ...receipt, uvSets: receipt.uvSets.map((uv) => ({ ...uv, set: 1 })) },
        },
      };
      break;
    case 'reflection-mismatch':
      value = { ...value, artifact: { ...value.artifact, layoutIdentity: 'wrong-layout' } };
      break;
    case 'vertex-input-mismatch':
      value = {
        ...value,
        geometry: {
          ...value.geometry,
          vertexInputs: value.geometry.vertexInputs.filter(
            (vertex) => vertex.semantic !== 'normal',
          ),
        },
      };
      break;
    case 'alpha-mask-mismatch':
      value = {
        ...value,
        artifact: {
          ...value.artifact,
          receipt: {
            ...receipt,
            alphaMask: { ...receipt.alphaMask, cutoff: 'alphaCutoff', source: '' },
          },
        },
      };
      break;
    case 'stale-generation':
      value = { ...value, generation: value.generation + 1 };
      break;
  }
  expect(prepareGpuDrivenDraw(value)).toMatchObject({ ok: false, error: { code } });
});

it('derives Skin admission from the actual paired vertex contract', () => {
  const valid = prepareGpuDrivenDraw(input(true));
  expect(valid.ok).toBe(true);
  if (!valid.ok) throw valid.error;
  expect(valid.value.identity.deformation).toBe('skin');
  expect(valid.value.vertexInputs.some((input) => input.semantic === 'skinIndex')).toBe(true);
  expect(valid.value.vertexInputs.some((input) => input.semantic === 'skinWeight')).toBe(true);
  expect(prepareGpuDrivenDraw({ ...input(), deformation: 'skin' })).toMatchObject({
    ok: false,
    error: { code: 'skin-receipt-mismatch' },
  });
});
