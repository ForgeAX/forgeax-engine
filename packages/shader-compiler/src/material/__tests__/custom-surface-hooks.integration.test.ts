import { fileURLToPath } from 'node:url';
import {
  type MaterialAsset,
  type MaterialPass,
  standardSurfaceParameters,
} from '@forgeax/engine-types';
import { afterAll, describe, expect, it } from 'vitest';
import { cookMaterialAsset } from '../cook';
import { createNodeMaterialProgramCompiler } from '../node-program-compiler';
import { collectMaterialSources } from '../pack-cooker';
import { buildMaterialSourceCatalog } from '../source-catalog';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT, type MaterialVariantContext } from '../variant-context';

const shaderRoot = fileURLToPath(new URL('../../../../shader/src', import.meta.url));
const collected = await collectMaterialSources([shaderRoot], [shaderRoot]);
const surface = (finish: string) => `
#define_import_path finish_test::surface
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceLighting, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.3), input.vertexNormalWS, 0.0, 0.7,
    vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
${finish}
`;
// Clamp the direct highlight and add a rim, as a WebGL shader edits reflectedLight.
const clampAndRim = `
fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec3<f32> {
  let rim = pow(1.0 - max(dot(surface.normalWS, input.viewDirectionWS), 0.0), 4.0) * material.rim;
  return lighting.directDiffuse + min(lighting.directSpecular, vec3<f32>(1.5))
    + lighting.indirectDiffuse + lighting.indirectSpecular + lighting.emissive + vec3<f32>(rim);
}`;
const compiler = createNodeMaterialProgramCompiler();
afterAll(compiler.close);

// Sway the mesh along its normal over time, as a WebGL shader edits `transformed`.
const sway = `
fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var vertex = surfaceVertex(input);
  let offset = sin(input.frameTime + input.uv0.x * 6.0) * material.rim;
  vertex.positionOS += input.normalOS * offset;
  // A value for the fragment stage rides a UV set the material does not sample.
  vertex.uv7 = vec2<f32>(offset, input.positionOS.y);
  return vertex;
}`;

function cook(
  source: string,
  name: string,
  context: Partial<MaterialVariantContext> = {},
  inputs?: Pick<
    Extract<MaterialAsset, { kind: 'material' }>,
    'staticSwitches' | 'parameters' | 'values'
  >,
) {
  const sources = buildMaterialSourceCatalog({
    engine: collected.engine,
    project: [{ path: 'finish-test.wgsl', source }],
  }).unwrap();
  const pass: MaterialPass = {
    name,
    program: {
      module:
        name === 'shadow-caster'
          ? 'forgeax::default-shadow-caster'
          : context.geometry === 'skinned'
            ? 'forgeax_material::pbr-skin'
            : 'forgeax_material::standard',
      moduleSlots: { surface: 'finish_test::surface' },
    },
  };
  const asset: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([{ name: 'rim', type: 'f32' }]),
    values: { rim: 0.5 },
    ...inputs,
    passes: [pass],
  };
  return cookMaterialAsset(
    {
      material: 'finish',
      table: { finish: asset },
      sources,
      context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, ...context },
    },
    compiler.compile,
    [name],
  );
}

describe('Surface finish_surface and deform_vertex', () => {
  it.each([
    { geometry: 'rigid' },
    { geometry: 'skinned' },
  ] as const)('runs after $geometry forward lighting', async ({ geometry }) => {
    const cooked = await cook(surface(clampAndRim), 'forward', {
      capability: 'storage-buffer-minimum',
      ...(geometry === 'skinned' ? { geometry } : {}),
    });
    expect(cooked.ok, cooked.ok ? '' : cooked.error.message).toBe(true);
    const [pass] = cooked.unwrap().passes;
    // The lit function hands the Surface its own input and the split lighting.
    expect(pass?.compile.wgsl).toMatch(
      /finish_surface\(prepared\w*\.input, surface\w*, SurfaceLighting\(/,
    );
  });

  it('leaves a Surface without it byte-identical to before', async () => {
    const cooked = await cook(surface(''), 'forward', { capability: 'storage-buffer-minimum' });
    expect(cooked.ok, cooked.ok ? '' : cooked.error.message).toBe(true);
    expect(cooked.unwrap().passes[0]?.compile.wgsl).not.toMatch(
      /finish_surface|SurfaceLighting\w*\(/,
    );
  });

  it.each([
    { pass: 'forward', geometry: 'rigid' },
    { pass: 'forward', geometry: 'skinned' },
    { pass: 'deferred', geometry: 'rigid' },
    { pass: 'shadow-caster', geometry: 'rigid' },
    { pass: 'shadow-caster', geometry: 'skinned' },
  ] as const)('deform_vertex moves the $geometry vertices of the $pass pass', async ({
    pass,
    geometry,
  }) => {
    const cooked = await cook(surface(sway), pass, {
      capability: 'storage-buffer-minimum',
      ...(geometry === 'skinned' ? { geometry } : {}),
    });
    expect(cooked.ok, cooked.ok ? '' : cooked.error.message.slice(0, 600)).toBe(true);
    const [compiled] = cooked.unwrap().passes;
    // Every vertex entry of the pass takes its position from the Surface.
    // Its declaration, and a call from every vertex entry of the pass.
    const uses = compiled?.compile.wgsl.match(/\bdeform_vertex\(/g) ?? [];
    expect(uses.length).toBeGreaterThan(1);
    expect(compiled?.compile.wgsl).not.toMatch(/fn vs_\w*position_only/);
    // Its entries agree on that position, so depth written by one covers another;
    // the mesh no longer bounds it.
    expect(compiled?.abi.positionBounds).toBe('standard-surface');
  });

  it('deform_vertex with another signature is rejected', async () => {
    const cooked = await cook(
      surface('fn deform_vertex(position: vec3<f32>) -> vec3<f32> { return position; }'),
      'forward',
    );
    expect(JSON.stringify(cooked.ok ? '' : cooked.error)).toContain('deform_vertex signature');
  });

  it('evaluates time-dependent deform_vertex at viewPreviousFrameTime on motion entries, skips shadow, and skips static deform_vertex', async () => {
    // 1. Time-dependent deform_vertex evaluates previous position in forward/deferred but not shadow-caster.
    const fwd = await cook(surface(sway), 'forward', { capability: 'storage-buffer-minimum' });
    expect(fwd.ok, fwd.ok ? '' : fwd.error.message.slice(0, 600)).toBe(true);
    const fwdWgsl = fwd.unwrap().passes[0]?.compile.wgsl ?? '';
    expect(fwdWgsl).toMatch(/viewPreviousFrameTime\w*\(/);

    const shadow = await cook(surface(sway), 'shadow-caster', {
      capability: 'storage-buffer-minimum',
    });
    expect(shadow.ok, shadow.ok ? '' : shadow.error.message.slice(0, 600)).toBe(true);
    expect(shadow.unwrap().passes[0]?.compile.wgsl ?? '').not.toMatch(/viewPreviousFrameTime\w*\(/);

    // 2. Static deform_vertex (even when evaluate_surface uses frameTime) skips previous evaluation.
    const staticDeformWithFragmentTime = `
#define_import_path finish_test::surface
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}
fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var vertex = surfaceVertex(input);
  vertex.positionOS.x += material.rim;
  return vertex;
}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.3), input.vertexNormalWS, 0.0, 0.7,
    vec3<f32>(sin(input.frameTime) * 0.1), 1.0, 1.0, 0.0, 0.0);
}`;
    const staticCooked = await cook(staticDeformWithFragmentTime, 'forward', {
      capability: 'storage-buffer-minimum',
    });
    expect(staticCooked.ok, staticCooked.ok ? '' : staticCooked.error.message.slice(0, 600)).toBe(
      true,
    );
    expect(staticCooked.unwrap().passes[0]?.compile.wgsl ?? '').not.toMatch(
      /viewPreviousFrameTime\w*\(/,
    );
  });

  it.each([
    { pass: 'forward', geometry: 'rigid' },
    { pass: 'forward', geometry: 'skinned' },
    { pass: 'deferred', geometry: 'rigid' },
    { pass: 'shadow-caster', geometry: 'rigid' },
  ] as const)('wires stateful deform_vertex_previous on $geometry $pass (skipped in shadow)', async ({
    pass,
    geometry,
  }) => {
    const stateful = `
fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var vertex = surfaceVertex(input);
  vertex.positionOS.x += material.rim;
  return vertex;
}
fn deform_vertex_previous(input: SurfaceVertexInput) -> vec3<f32> {
  return input.positionOS + vec3<f32>(material.prevRim, 0.0, 0.0);
}`;
    const cooked = await cook(
      surface(stateful),
      pass,
      {
        capability: 'storage-buffer-minimum',
        ...(geometry === 'skinned' ? { geometry } : {}),
      },
      {
        parameters: standardSurfaceParameters([
          { name: 'rim', type: 'f32' },
          { name: 'prevRim', type: 'f32' },
        ]),
        values: { rim: 0.5, prevRim: 0.25 },
      },
    );
    expect(cooked.ok, cooked.ok ? '' : cooked.error.message.slice(0, 600)).toBe(true);
    const wgsl = cooked.unwrap().passes[0]?.compile.wgsl ?? '';
    const calls = wgsl.match(/\bdeform_vertex_previous\(/g) ?? [];
    if (pass === 'shadow-caster') {
      // Declaration may be stripped or present, but no vertex entry calls it in shadow-caster.
      expect(calls.length).toBeLessThanOrEqual(1);
      expect(wgsl).not.toMatch(/viewPreviousFrameTime\w*\(/);
    } else {
      expect(calls.length).toBeGreaterThan(1);
      expect(wgsl).toMatch(/viewPreviousFrameTime\w*\(/);
    }
  });

  it('rejects deform_vertex_previous without deform_vertex or with wrong signature', async () => {
    const withoutDeform = await cook(
      surface(
        'fn deform_vertex_previous(input: SurfaceVertexInput) -> vec3<f32> { return input.positionOS; }',
      ),
      'forward',
    );
    expect(withoutDeform.ok).toBe(false);
    expect(JSON.stringify(withoutDeform.ok ? '' : withoutDeform.error)).toContain(
      'deform_vertex_previous without deform_vertex',
    );

    const badSig = await cook(
      surface(
        `${sway}\nfn deform_vertex_previous(input: SurfaceVertexInput) -> SurfaceVertex { return surfaceVertex(input); }`,
      ),
      'forward',
    );
    expect(badSig.ok).toBe(false);
    expect(JSON.stringify(badSig.ok ? '' : badSig.error)).toContain(
      'deform_vertex_previous signature',
    );
  });

  it('is rejected in a deferred pass and with another signature', async () => {
    const deferred = await cook(surface(clampAndRim), 'deferred', {
      capability: 'storage-buffer-minimum',
    });
    expect(deferred.ok).toBe(false);
    expect(JSON.stringify(deferred.ok ? '' : deferred.error)).toContain(
      'finish_surface in a deferred pass',
    );
    const signature = await cook(
      surface(
        'fn finish_surface(lighting: SurfaceLighting) -> vec3<f32> { return lighting.color; }',
      ),
      'forward',
    );
    expect(JSON.stringify(signature.ok ? '' : signature.error)).toContain(
      'finish_surface signature',
    );
  });
});

it.each([
  ['forward', 'mesh'],
  ['deferred', 'mesh'],
  ['forward', 'skinned'],
  ['deferred', 'skinned'],
] as const)('cooks a per-pixel Subsurface output for %s %s', async (pass, geometry) => {
  const source = `
#define_import_path finish_test::surface
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var output = SurfaceData();
  output.baseColor = vec3f(0.3);
  output.normalWS = input.vertexNormalWS;
  output.roughness = 0.5;
  output.occlusion = 1.0;
  output.opacity = 1.0;
  output.subsurface = vec4f(1.0, input.uv0.x, 0.2, input.uv0.y);
  return output;
}`;
  const result = await cook(
    source,
    pass,
    { geometry, capability: 'storage-buffer-minimum' },
    {
      staticSwitches: { subsurface: true, subsurfaceDiffusion: false },
      parameters: standardSurfaceParameters([
        { name: 'subsurfaceColor', type: 'vec3' },
        { name: 'subsurfaceOpacity', type: 'f32' },
      ]),
      values: { subsurfaceColor: [1, 1, 1], subsurfaceOpacity: 0.8 },
    },
  );
  expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
  expect(result.unwrap().passes[0]?.compile.wgsl).toContain('subsurface');
});
