import {
  FBX_NEUTRAL_BASE_COLOR,
  FBX_NEUTRAL_METALLIC,
  FBX_NEUTRAL_ROUGHNESS,
  parseMaterial,
} from '@forgeax/engine/fbx';
import { guid } from '../../features/asset-formats/fixtures/memory-pack';
import { defineFeature } from '../../lab/feature';
import { importTriangleFbx } from './fbx-importer';

interface MaterialValues {
  readonly baseColor?: readonly number[];
  readonly metallic?: number;
  readonly roughness?: number;
}

const values = (payload: Record<string, unknown> | undefined): MaterialValues | undefined =>
  payload?.values as MaterialValues | undefined;

export default defineFeature({
  title: 'FBX material facts and explicit replacement',
  catalog: 'FBX material mapping',
  kind: 'headless',
  summary:
    'FBX import preserves truthful source material facts and emits explicit loss diagnostics instead of heuristic Phong/Lambert PBR fitting; callers supply explicit project replacements.',
  expect:
    'Imported Shiny (phong) and Matte (lambert) retain source diffuse colors with explicit unmapped-model diagnostics, StingrayPBS channels pass through, fallback reports neutral placeholders, and explicit replacements override the slot.',
  async run(checks) {
    const imported = await importTriangleFbx();
    checks.ok('FBX import ok', imported.ok, imported.ok ? undefined : imported.code);
    if (imported.ok) {
      const byGuid = new Map(imported.assets.map((asset) => [asset.guid, asset]));
      const shiny = values(byGuid.get(guid(0x302))?.payload);
      const matte = values(byGuid.get(guid(0x303))?.payload);
      checks.equal(
        'Phong diffuse preserved in baseColor',
        shiny?.baseColor?.map((v) => Math.round(v * 100) / 100),
        [0.9, 0.1, 0.1, 1],
      );
      checks.equal(
        'Lambert diffuse preserved in baseColor',
        matte?.baseColor?.map((v) => Math.round(v * 100) / 100),
        [0.1, 0.8, 0.2, 1],
      );
    }

    const phong = parseMaterial({
      kind: 'phong',
      name: 'Shiny',
      diffuse: [1, 0, 0],
      shininess: 25,
    });
    checks.equal('Phong facts preserve shininess', phong.facts.properties.shininess, 25);
    checks.ok(
      'Phong emits unmapped-model diagnostic instead of heuristic fit',
      phong.diagnostics.some((d) => d.code === 'fbx-material-shading-model-unmapped'),
    );
    checks.equal(
      'Phong uses explicit neutral roughness',
      phong.roughnessFactor,
      FBX_NEUTRAL_ROUGHNESS,
    );

    const replaced = parseMaterial(
      { kind: 'phong', name: 'Shiny', diffuse: [1, 0, 0], shininess: 25 },
      {
        materialReplacements: {
          Shiny: {
            baseColorFactor: [0.8, 0.2, 0.1, 1],
            metallicFactor: 0.9,
            roughnessFactor: 0.2,
          },
        },
      },
    );
    checks.ok('Explicit replacement marks facts.replaced', replaced.facts.replaced);
    checks.equal(
      'Explicit replacement overrides PBR factors',
      [replaced.baseColorFactor, replaced.metallicFactor, replaced.roughnessFactor],
      [[0.8, 0.2, 0.1, 1], 0.9, 0.2],
    );

    const stingray = parseMaterial({
      kind: 'stingray-pbs',
      name: 'Metal',
      stingrayProps: { baseColor: [0.2, 0.3, 0.4], metallic: 1, roughness: 0.25 },
    });
    checks.equal(
      'StingrayPBS channels pass through',
      [stingray.baseColorFactor, stingray.metallicFactor, stingray.roughnessFactor],
      [[0.2, 0.3, 0.4, 1], 1, 0.25],
    );

    const fallback = parseMaterial({ kind: 'fallback', name: 'Mystery' });
    checks.equal(
      'Fallback uses explicit neutral placeholders',
      [fallback.baseColorFactor, fallback.metallicFactor, fallback.roughnessFactor],
      [[...FBX_NEUTRAL_BASE_COLOR], FBX_NEUTRAL_METALLIC, FBX_NEUTRAL_ROUGHNESS],
    );
    checks.ok(
      'Fallback emits placeholder diagnostic',
      fallback.diagnostics.some((d) => d.code === 'fbx-material-fallback-placeholder'),
    );
  },
});
