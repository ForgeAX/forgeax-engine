// The far range of shot 1 as a cooked job: the eroded field (range-field.ts) takes about a
// minute, far past the Pack budget, so the cook host runs it once per change of the field's
// sources and the Pack (range.pack.ts) only names it. The build plugin registers the job
// (player/modeling-build.pack.ts).
import { createMeshBuilder } from '@forgeax/engine/geometry';
import type { AssetsJob } from '@forgeax/engine/modeling';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset } from '@forgeax/engine/types';
import { err, ok } from '@forgeax/engine/types';
import { type RangeView, rangeField, rangeMesh } from './range-field.ts';

export const RANGE_OUTPUT_KEYS: readonly string[] = ['material/range', 'mesh/range'];

/** Job parameters: the shot the range is composed for (eye and view heading). */
export interface RangeParams {
  readonly eyeX: number;
  readonly eyeY: number;
  readonly eyeZ: number;
  readonly axis: number;
}

export const RANGE_JOB: AssetsJob<RangeParams> = {
  kind: 'assets',
  name: 'highlands-range',
  // The cache key follows range-field.ts and noise.ts, not only the text of `build`.
  fingerprint: moduleDigest(import.meta.url),
  build: (params, { packageId }) => {
    const view: RangeView = { eye: [params.eyeX, params.eyeY, params.eyeZ], axis: params.axis };
    const field = rangeField(view);
    const grid = rangeMesh(field);
    const mesh = createMeshBuilder({
      materialSlots: [{ slotName: 'range' }],
      sections: [{ materialSlot: 0, attributes: { position: grid.position, normal: grid.normal, uv: grid.uv, color: grid.color }, indices: Array.from(grid.indices) }],
    }).build();
    if (!mesh.ok) return err({ code: 'range-mesh-invalid', expected: JSON.stringify(mesh.error).slice(0, 400) });
    const out: Record<string, Asset> = {
      'mesh/range': {
        ...mesh.value,
        materialSlots: [{ slotName: 'range', sourceKey: 'highlands:range', defaultMaterial: AssetGuid.derive(packageId, 'material/range') }],
      },
      // Round 37: no specular. With the hills now in view, their crests facing the low sun
      // (backlit, grazing) sparkled as dotted lines along every ridge at specular 0.3.
      'material/range': Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 1, specular: 0 }),
    };
    console.log(`[range] field ${field.na}x${field.nr} cells ${field.cell} m, droplets ${field.stats.droplets}, uplift ${Math.round(field.stats.upliftMs)} ms, hydraulic ${Math.round(field.stats.hydraulicMs)} ms, thermal ${Math.round(field.stats.thermalMs)} ms; mesh ${grid.columns}x${grid.rows}, ${grid.quads * 2} triangles (${grid.culled * 2} hidden from the shot dropped)`);
    return ok(out);
  },
};
