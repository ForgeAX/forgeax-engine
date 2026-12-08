import {
  MaterialArtifactRegistry,
  type PreparedMaterialShaderTemplate,
  ShaderRegistry,
} from '@forgeax/engine-shader';
import { type MaterialCookProgramContext, ok } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import {
  adoptReceivedMaterialTemplatePrograms,
  bindMaterialTemplateProjection,
  findMaterialPassProgram,
  type MaterialRenderProjection,
} from '../material/runtime-shader';

const context = {
  backend: 'webgpu',
  capability: 'storage-buffer-atmosphere',
  pipeline: 'forward',
  geometry: 'mesh',
  pass: 'forward',
  profile: 'forgeax-material-wgsl-v1',
  toolchain: 'naga-oil',
  instrumentation: 'none',
} as MaterialCookProgramContext;

const wgsl = (name: string) =>
  `// ${name}\n@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0); } @fragment fn fs_main() -> @location(0) vec4f { return vec4f(0); }`;

/** One realm: its own registries and its own binding of the shared template. */
function realm() {
  const shaders = new ShaderRegistry({ manifestUrl: undefined });
  const artifacts = new MaterialArtifactRegistry();
  const projection = {
    materialGuid: 'guid',
    publicationGeneration: 1,
    specializationKey: 'template-identity',
    artifactHash: 'sha256:template',
    passes: [{ name: 'forward', module: 'surface', programs: [] }],
    runtimeValues: {},
    staticSelection: [],
    sourceTemplate: { publication: { guid: 'guid', resolved: { parameters: [] } }, sources: {} },
  } as unknown as MaterialRenderProjection;
  const prepared = {
    select: () => {
      throw new Error('address selection only');
    },
    selectAddress: (request: { context: MaterialCookProgramContext }) =>
      ok({
        program: {
          wgsl: wgsl(
            `clip=${request.context.viewClipping === true} ssr=${request.context.inlineReflection === true}`,
          ),
        },
        rasterCoverage: 'clipping' as const,
        inlineReflection: true as const,
      }),
  } as unknown as PreparedMaterialShaderTemplate;
  return { shaders, artifacts, projection, prepared };
}

function receive(from: ReturnType<typeof realm>, to: ReturnType<typeof realm>, key: string): void {
  const artifact = from.artifacts.get(key);
  if (artifact?.digest === undefined) throw new Error('producer artifact missing');
  to.artifacts.register(structuredClone(artifact)).unwrap();
  to.shaders.installMaterialArtifactBytes(key, {
    bytes: artifact.bytes,
    digest: artifact.digest,
    paramSchema: [],
  });
}

const axes = (shaders: ShaderRegistry, key: string) =>
  shaders.materialShaderManifestEntry(key)?.variants.map((variant) => variant.defines);

it('rebuilds the sibling family of a template program received from another realm', () => {
  const producer = realm();
  bindMaterialTemplateProjection(
    producer.projection,
    producer.prepared,
    producer.shaders,
    producer.artifacts,
  );
  const base = findMaterialPassProgram(producer.projection, 'forward', context);
  if (base === undefined) throw new Error('producer selected no program');
  const key = base.specializationKey;
  expect(axes(producer.shaders, key)).toHaveLength(4);

  const receiver = realm();
  bindMaterialTemplateProjection(
    receiver.projection,
    receiver.prepared,
    receiver.shaders,
    receiver.artifacts,
  );
  receive(producer, receiver, key);
  expect(axes(receiver.shaders, key)).toBeUndefined();
  adoptReceivedMaterialTemplatePrograms(receiver.artifacts, [key]);
  expect(axes(receiver.shaders, key)).toEqual(axes(producer.shaders, key));
  // The reflecting sibling compiles in the receiver only when a draw reads it.
  const reflecting = receiver.shaders
    .materialShaderManifestEntry(key)
    ?.variants.find(
      (variant) => variant.defines.FORWARD_INLINE_SSR && !variant.defines.CLIPPING_PLANES,
    );
  expect(reflecting?.composedWgsl).toContain('clip=false ssr=true');
});

it('adopts a program admitted before its template is bound', () => {
  const producer = realm();
  bindMaterialTemplateProjection(
    producer.projection,
    producer.prepared,
    producer.shaders,
    producer.artifacts,
  );
  const key = findMaterialPassProgram(producer.projection, 'forward', context)?.specializationKey;
  if (key === undefined) throw new Error('producer selected no program');

  const receiver = realm();
  receive(producer, receiver, key);
  adoptReceivedMaterialTemplatePrograms(receiver.artifacts, [key]);
  expect(axes(receiver.shaders, key)).toBeUndefined();
  bindMaterialTemplateProjection(
    receiver.projection,
    receiver.prepared,
    receiver.shaders,
    receiver.artifacts,
  );
  expect(axes(receiver.shaders, key)).toHaveLength(4);
});
