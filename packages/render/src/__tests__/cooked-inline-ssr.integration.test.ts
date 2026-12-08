import { createMaterialProgramArtifactReceipt, ShaderRegistry } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { resolveMaterialShaderArtifact } from '../assembly/material/assembly';
import {
  manifestVariantShaderEntry,
  resolveMaterialPipelineVariantSet,
  resolveMaterialShaderVariantSet,
} from '../assembly/material-shader-policy';
import { selectForwardSsrVariant } from '../record/geometry-pipeline-requests';
import { withInlineSsrVariant } from '../ssr/admission';

it('selects the cooked inline-SSR sibling when a forward colour draw requests it', () => {
  const shaders = new ShaderRegistry({ manifestUrl: undefined });
  const receipt = createMaterialProgramArtifactReceipt({
    schema: [],
    directEntry: 'vs_main',
    vertexInputs: [],
  });
  const input = (reflecting: boolean) => ({
    source: `// ${reflecting ? 'ssr' : 'plain'}\n@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0); } @fragment fn fs_main() -> @location(0) vec4f { return vec4f(${reflecting ? 1 : 0}); }`,
    paramSchema: [],
    receipt,
  });
  // A Standard material cooked in a game Pack: its family is keyed by the cook-context
  // axes, with no engine shader name to recognise.
  shaders.installMaterialArtifact('game::floor', {
    ...input(false),
    variantReferences: [
      { identifier: 'game::floor', defines: { FORWARD_INLINE_SSR: false } },
      { identifier: 'game::floor-ssr', defines: { FORWARD_INLINE_SSR: true } },
    ],
  });
  shaders.installMaterialArtifact('game::floor-ssr', input(true));
  const plain = resolveMaterialShaderArtifact('game::floor', shaders);
  // Unrequested, the family resolves to its plain program.
  expect(plain?.variantSet).toBe('FORWARD_INLINE_SSR=false');
  expect(plain?.program.source).toContain('// plain');
  const manifest = shaders.materialShaderManifestEntry('game::floor');
  if (manifest === undefined) throw Error('Missing cooked family');
  const requested = resolveMaterialShaderVariantSet(
    withInlineSsrVariant(plain?.variantSet),
    manifest,
    'webgpu',
    true,
  );
  const variantSet = resolveMaterialPipelineVariantSet(requested, manifest, 'game::floor', true);
  // A key whose declared axes are all true is published as the empty key.
  expect(variantSet).toBe('');
  if (variantSet === undefined) throw Error('Missing variant key');
  const selected = resolveMaterialShaderArtifact('game::floor', shaders, { variantSet });
  expect(selected?.program).not.toBe(plain?.program);
  expect(selected?.program.source).toContain('// ssr');
  const pipeline = manifestVariantShaderEntry(
    shaders,
    'game::floor',
    variantSet,
    shaders.findMaterialArtifact('game::floor').unwrap(),
  );
  expect(pipeline.program).toBe(selected?.program);
});

it('requests the reflecting program for cooked ids and drops it where no sibling exists', () => {
  const cooked = 'sha256:96f5db0c2b5d9f6388758ca138fed3223c724f64ffc960e55a9e5470782e7706';
  // A forward colour draw of a cooked program asks for reflections on an admitted frame.
  expect(selectForwardSsrVariant(undefined, true, false, false, 'forward', 1, false, cooked)).toBe(
    'FORWARD_INLINE_SSR=true',
  );
  // Never without admission, for blended/OIT draws, in other pass kinds, or for coverage/depth-only draws.
  expect(
    selectForwardSsrVariant(undefined, false, false, false, 'forward', 1, false, cooked),
  ).toBeUndefined();
  expect(
    selectForwardSsrVariant(undefined, true, true, false, 'forward', 1, false, cooked),
  ).toBeUndefined();
  expect(
    selectForwardSsrVariant(undefined, true, false, true, 'forward', 1, false, cooked),
  ).toBeUndefined();
  expect(
    selectForwardSsrVariant(undefined, true, false, false, 'deferred', 1, false, cooked),
  ).toBeUndefined();
  expect(
    selectForwardSsrVariant(undefined, true, false, false, 'forward', 0, false, cooked),
  ).toBeUndefined();
  expect(
    selectForwardSsrVariant(undefined, true, false, false, 'forward', 1, true, cooked),
  ).toBeUndefined();
  // Engine programs without the axis keep their key.
  expect(
    selectForwardSsrVariant(
      undefined,
      true,
      false,
      false,
      'forward',
      1,
      false,
      'forgeax::default-unlit',
    ),
  ).toBeUndefined();

  // A cooked family that publishes no reflecting sibling resolves the request away.
  const shaders = new ShaderRegistry({ manifestUrl: undefined });
  const receipt = createMaterialProgramArtifactReceipt({
    schema: [],
    directEntry: 'vs_main',
    vertexInputs: [],
  });
  const source =
    '@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0); } @fragment fn fs_main() -> @location(0) vec4f { return vec4f(0); }';
  shaders.installMaterialArtifact('game::clip-only', {
    source,
    paramSchema: [],
    receipt,
    variantReferences: [
      { identifier: 'game::clip-only', defines: { CLIPPING_PLANES: false } },
      { identifier: 'game::clip-only-clipped', defines: { CLIPPING_PLANES: true } },
    ],
  });
  shaders.installMaterialArtifact('game::clip-only-clipped', {
    source: `// clipped\n${source}`,
    paramSchema: [],
    receipt,
  });
  const manifest = shaders.materialShaderManifestEntry('game::clip-only');
  if (manifest === undefined) throw Error('Missing clipping family');
  const requested = resolveMaterialShaderVariantSet(
    selectForwardSsrVariant(
      'CLIPPING_PLANES=false',
      true,
      false,
      false,
      'forward',
      1,
      false,
      'game::clip-only',
    ),
    manifest,
    'webgpu',
    true,
  );
  expect(resolveMaterialPipelineVariantSet(requested, manifest, 'game::clip-only', true)).toBe(
    'CLIPPING_PLANES=false',
  );
});

it('resolves the reflecting member of a clipping-and-reflection family from a draw request', () => {
  const shaders = new ShaderRegistry({ manifestUrl: undefined });
  const receipt = createMaterialProgramArtifactReceipt({
    schema: [],
    directEntry: 'vs_main',
    vertexInputs: [],
  });
  const source = (name: string) =>
    `// ${name}\n@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0); } @fragment fn fs_main() -> @location(0) vec4f { return vec4f(0); }`;
  const members = [
    ['game::wet', false, false],
    ['game::wet-clipped', true, false],
    ['game::wet-ssr', false, true],
    ['game::wet-clipped-ssr', true, true],
  ] as const;
  shaders.installMaterialArtifact('game::wet', {
    source: source('game::wet'),
    paramSchema: [],
    receipt,
    variantReferences: members.map(([identifier, clipped, reflecting]) => ({
      identifier,
      defines: { CLIPPING_PLANES: clipped, FORWARD_INLINE_SSR: reflecting },
    })),
  });
  for (const [identifier] of members.slice(1))
    shaders.installMaterialArtifact(identifier, {
      source: source(identifier),
      paramSchema: [],
      receipt,
    });
  const manifest = shaders.materialShaderManifestEntry('game::wet');
  if (manifest === undefined) throw Error('Missing family');
  // What the direct path sends for a cooked draw on a frame that admits SSR.
  const request = selectForwardSsrVariant(
    'CLUSTER_FORWARD_AVAILABLE=true+STORAGE_BUFFER_AVAILABLE=true+VERTEX_COLOR_AVAILABLE=false+PROBE_BLEND_AVAILABLE=true',
    true,
    false,
    false,
    'forward',
    1,
    false,
    'game::wet',
  );
  const capability = resolveMaterialShaderVariantSet(request, manifest, 'webgpu', true);
  const variantSet = resolveMaterialPipelineVariantSet(capability, manifest, 'game::wet', true);
  if (variantSet === undefined) throw Error(`Unresolved request ${capability}`);
  const selected = resolveMaterialShaderArtifact('game::wet', shaders, { variantSet });
  expect(selected?.program.source).toContain('// game::wet-ssr\n');
});
