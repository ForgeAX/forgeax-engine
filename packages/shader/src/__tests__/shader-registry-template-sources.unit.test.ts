import type { ShaderCompilerProfile } from '@forgeax/engine-types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import {
  type MaterialShaderTemplate,
  ok,
  SHADER_TEMPLATE_MANIFEST_VERSION,
  type ShaderProgramCompiler,
  ShaderRegistry,
} from '../index.js';

const PROFILE: ShaderCompilerProfile = {
  id: 'forgeax-material-wgsl-v1',
  language: 'wgsl',
  profileVersion: '1.0.0',
  adapterVersion: '1.0.0',
  compilerVersion: '0.23.0',
  nagaVersion: '30.0.1',
};

const digestOf = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

describe('ShaderRegistry.prepareMaterialTemplateFromInitializedCompiler engine source augmentation', () => {
  it('augments missing engine modules from the admitted template library without overwriting template sources', async () => {
    const viewCommon = '#define_import_path forgeax_view::common\nstruct View { t: f32 };';
    const clippingPlanes =
      '#define_import_path forgeax_clipping::planes\nfn applyViewClipping() {}';
    const waterWaves =
      '#define_import_path forgeax_material::water_waves\nfn evalWaves() -> f32 { return 0.0; }';
    const slwLibraryCopy = '#define_import_path forgeax::single-layer-water\n// library copy';
    const rootSource =
      '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }';
    const librarySources: Record<string, string> = {
      [digestOf(rootSource)]: rootSource,
      [digestOf(viewCommon)]: viewCommon,
      [digestOf(clippingPlanes)]: clippingPlanes,
      [digestOf(waterWaves)]: waterWaves,
      [digestOf(slwLibraryCopy)]: slwLibraryCopy,
    };
    const manifestJson = JSON.stringify({
      schemaVersion: SHADER_TEMPLATE_MANIFEST_VERSION,
      library: {
        schemaVersion: 'shader-template-library/1',
        compilerProfile: PROFILE,
        sources: librarySources,
        programs: {
          'forgeax::water-library-anchor': {
            source: digestOf(rootSource),
            imports: {
              'forgeax_view::common': digestOf(viewCommon),
              'forgeax_clipping::planes': digestOf(clippingPlanes),
              'forgeax_material::water_waves': digestOf(waterWaves),
              'forgeax::single-layer-water': digestOf(slwLibraryCopy),
            },
            axes: [],
          },
        },
      },
      entries: [],
      materialShaders: [],
    });

    let capturedTemplate: MaterialShaderTemplate | undefined;
    const compiler: ShaderProgramCompiler = {
      profile: PROFILE,
      compile: () => {
        throw new Error('compile unused in this test');
      },
      prepareMaterial(template) {
        capturedTemplate = template;
        return ok({
          select: () => ok(undefined),
        });
      },
    };

    const registry = new ShaderRegistry({
      manifestUrl: 'memory://water-template-manifest.json',
      readText: async () => manifestJson,
      prepareProgramCompiler: async () => ok(compiler),
    });
    (await registry.loadManifest()).unwrap();

    const inputTemplate: MaterialShaderTemplate = {
      guid: '019fc0e7-1000-7000-8000-000000000005',
      material: {
        passes: [{ name: 'forward', program: { module: 'forgeax::single-layer-water' } }],
        parameters: [],
        values: {},
      } as unknown as MaterialShaderTemplate['material'],
      sources: {
        engine: {
          'forgeax::single-layer-water':
            '#define_import_path forgeax::single-layer-water\n// template copy',
        },
        project: {
          'forgeax_material::water_surface':
            '#define_import_path forgeax_material::water_surface\nfn surface() {}',
        },
      },
    };

    const prepared = await registry.prepareMaterialTemplate(inputTemplate);
    expect(prepared.ok).toBe(true);
    expect(capturedTemplate).toBeDefined();
    expect(capturedTemplate?.sources.engine?.['forgeax_view::common']).toBe(viewCommon);
    expect(capturedTemplate?.sources.engine?.['forgeax_clipping::planes']).toBe(clippingPlanes);
    expect(capturedTemplate?.sources.engine?.['forgeax_material::water_waves']).toBe(waterWaves);
    // Must preserve explicit template overrides without mutating the caller's input object.
    expect(capturedTemplate?.sources.engine?.['forgeax::single-layer-water']).toBe(
      '#define_import_path forgeax::single-layer-water\n// template copy',
    );
    expect(inputTemplate.sources.engine?.['forgeax_view::common']).toBeUndefined();
  });
});
