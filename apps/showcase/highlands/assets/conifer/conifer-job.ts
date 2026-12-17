// The conifer asset set as one cooked job: the foliage atlas (sprays painted, branch tiles
// and impostor views baked from LOD0), the bark maps, two materials and, per variant, a
// three-level LOD chain plus an opaque shadow stand-in. Cooked off the Pack build's clock
// (conifer.pack.ts publishes `assetsJobSources(CONIFER_JOB, ...)`; the project's build
// plugin registers `createMeshJobCooker([CONIFER_JOB])`).
import { createMeshBuilder } from '@forgeax/engine/geometry';
import { type AssetsJob, packFloat32Texture } from '@forgeax/engine/modeling';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { Asset, AssetGuid as AssetGuidValue, MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { AO_SIZE, ATLAS, AtlasMaps, BRANCH_TILES, branchRect, impostorRect, IMPOSTOR_ROWS, IMPOSTOR_VIEWS, paintBark, paintSprays, rectUv } from './conifer-atlas.ts';
import { bakeView, branchView, impostorMesh, impostorView } from './conifer-impostor.ts';
import { clamp01, mix, type V3 } from './conifer-math.ts';
import { CONIFER_SPECS } from './conifer-species.ts';
import { type Buffers, buffers, buildTree, ConiferModel, referenceBranch, tube, vertexCount } from './conifer-tree.ts';

/** Job parameters: how many variants of `CONIFER_SPECS` to build, and the needle look. */
export interface ConiferJobParams {
  readonly variants: number;
  /** Diffuse transmission factor of the needles (KHR_materials_diffuse_transmission). */
  readonly transmission: number;
  /** Stochastic (alphaHash) coverage instead of a fixed cutoff: TSR resolves it to soft edges. */
  readonly alphaHash: boolean;
}
export const CONIFER_DEFAULTS: ConiferJobParams = { variants: CONIFER_SPECS.length, transmission: 0.15, alphaHash: false };

/**
 * Screen-size thresholds of the chain (engine `MeshAsset.lods[].screenSize`: bounding-sphere
 * diameter over the view height). A 25 m tree (sphere about 28 m across) at a 37 degree field
 * of view switches to LOD1 at about 50 m and to the impostor at about 400 m.
 */
export const CONIFER_LOD_SIZE = [0.83, 0.104] as const;

export const coniferKeys = (variant: number) => ({
  mesh: `mesh/conifer/${variant}`,
  lod1: `mesh/conifer/${variant}/lod1`,
  lod2: `mesh/conifer/${variant}/lod2`,
  shadow: `mesh/conifer/${variant}/shadow`,
});
const TEXTURES = ['crown-ao', 'foliage-albedo', 'foliage-normal', 'foliage-ormt', 'bark-albedo', 'bark-normal', 'bark-orm'] as const;
export function coniferOutputKeys(variants: number): string[] {
  const keys = ['material/conifer/needles', 'material/conifer/bark', ...TEXTURES.map((t) => `texture/conifer/${t}`)];
  for (let v = 0; v < variants; v++) keys.push(...Object.values(coniferKeys(v)));
  return keys;
}

function section(b: Buffers, materialSlot: number) {
  return {
    materialSlot,
    attributes: {
      position: Float32Array.from(b.position),
      normal: Float32Array.from(b.normal),
      tangent: Float32Array.from(b.tangent),
      uv: Float32Array.from(b.uv),
      color: Float32Array.from(b.color),
      uv1: Float32Array.from(b.uv1),
    },
    indices: b.indices,
  };
}

function mesh(bark: Buffers, needles: Buffers, guid: (k: string) => AssetGuidValue): Result<MeshAsset, { code: string; expected: string }> {
  const built = createMeshBuilder({
    materialSlots: [{ slotName: 'bark' }, { slotName: 'needles' }],
    sections: [section(bark, 0), section(needles, 1)],
  }).build();
  if (!built.ok) return built as never;
  return ok({
    ...built.value,
    materialSlots: [
      { slotName: 'bark', sourceKey: 'conifer:bark', defaultMaterial: guid('material/conifer/bark') },
      { slotName: 'needles', sourceKey: 'conifer:needles', defaultMaterial: guid('material/conifer/needles') },
    ],
  });
}

/** LOD levels must share one index format; widen every level when one needs 32 bits. */
function sameIndexFormat(levels: MeshAsset[]): MeshAsset[] {
  if (!levels.some((m) => m.indices instanceof Uint32Array)) return levels;
  return levels.map((m) => (m.indices instanceof Uint32Array || m.indices === undefined ? m : { ...m, indices: Uint32Array.from(m.indices) }));
}

function pack(values: Float32Array, size: number, kind: 'albedo' | 'normal' | 'data', alphaCutoff?: number): TextureAsset {
  if (kind === 'normal') {
    const enc = new Float32Array(values.length);
    for (let i = 0; i < values.length; i += 4) {
      enc[i] = (values[i] as number) * 0.5 + 0.5;
      enc[i + 1] = (values[i + 1] as number) * 0.5 + 0.5;
      enc[i + 2] = (values[i + 2] as number) * 0.5 + 0.5;
      enc[i + 3] = 1;
    }
    return packFloat32Texture(size, values.length / 4 / size, enc, {}, 'normal').unwrap();
  }
  return packFloat32Texture(size, values.length / 4 / size, values, { colorSpace: kind === 'albedo' ? 'srgb' : 'linear', ...(alphaCutoff === undefined ? {} : { alphaCutoff }) }, 'color').unwrap();
}

/** A crown-shaped opaque stand-in for shadow maps: a stepped cone with the crown's outline. */
function shadowProxy(model: ConiferModel): Buffers {
  const b = buffers();
  const pts: V3[] = [];
  const radii: number[] = [];
  const rows = 8;
  for (let i = 0; i <= rows; i++) {
    const y = mix(model.crownBaseY, model.height, i / rows);
    pts.push(model.axis(y));
    radii.push(i === rows ? 0.05 : Math.max(0.1, model.reach(y) * 0.72));
  }
  tube(b, pts, radii, 7, () => [1, 1, 1]);
  const trunk: V3[] = [model.axis(-0.3), model.axis(model.crownBaseY)];
  tube(b, trunk, [model.trunkRadius(0.5), model.trunkRadius(model.crownBaseY)], 5, () => [1, 1, 1]);
  return b;
}

export interface ConiferBuildReport {
  readonly variant: string;
  readonly triangles: readonly [number, number, number];
  readonly vertices: readonly [number, number, number];
}

/** Build every asset of the set; `guid` derives an output's GUID from its key. */
export function buildConiferAssets(params: ConiferJobParams, packageId: PackageId): { assets: Record<string, Asset>; report: ConiferBuildReport[] } {
  const guid = (k: string) => AssetGuid.derive(packageId, k);
  const text = (k: string) => AssetGuid.format(guid(k));
  const variants = Math.max(1, Math.min(IMPOSTOR_ROWS, CONIFER_SPECS.length, Math.round(params.variants)));
  const maps = new AtlasMaps();
  paintSprays(maps);
  const bark = paintBark();
  // LOD1 branch tiles, baked from a reference branch of each species.
  const REF = 3;
  const refSpecs = [CONIFER_SPECS[1], CONIFER_SPECS[4]];
  for (let t = 0; t < BRANCH_TILES; t++) {
    const spec = refSpecs[t];
    if (spec === undefined) continue;
    bakeView(maps, bark, referenceBranch(spec, REF), branchView(REF), branchRect(t), 2);
  }
  const out: Record<string, Asset> = {};
  const report: ConiferBuildReport[] = [];
  for (let v = 0; v < variants; v++) {
    const spec = CONIFER_SPECS[v];
    if (spec === undefined) continue;
    const keys = coniferKeys(v);
    const lod0 = buildTree(spec, 0);
    const lod1 = buildTree(spec, 1);
    const radius = lod0.radius * 1.03;
    const top = lod0.height + 0.25;
    for (let view = 0; view < IMPOSTOR_VIEWS; view++)
      bakeView(maps, bark, lod0, impostorView(view, radius, lod0.base, top), impostorRect(v, view), 2);
    const far = impostorMesh(v, radius, lod0.base, top, (row, view, u, vv) => rectUv(impostorRect(row, view), u, vv));
    const model = new ConiferModel(spec);
    // The far level keeps a three-sided stub of trunk below the crown, for parallax.
    tube(far.bark, [model.axis(-0.3), model.axis(Math.max(1, model.crownBaseY))], [model.trunkRadius(0.4), model.trunkRadius(model.crownBaseY) * 0.8], 3, () => [0.8, 0.8, 0.8]);
    const levels: MeshAsset[] = [];
    for (const [b, n] of [[lod0.bark, lod0.needles], [lod1.bark, lod1.needles], [far.bark, far.needles]] as const) {
      const m = mesh(b, n, guid);
      if (!m.ok) throw new Error(`conifer ${spec.name}: ${m.error.expected}`);
      levels.push(m.value);
    }
    const [m0, m1, m2] = sameIndexFormat(levels) as [MeshAsset, MeshAsset, MeshAsset];
    out[keys.lod1] = m1;
    out[keys.lod2] = m2;
    out[keys.mesh] = {
      ...m0,
      lods: [
        { mesh: guid(keys.lod1), screenSize: CONIFER_LOD_SIZE[0] },
        { mesh: guid(keys.lod2), screenSize: CONIFER_LOD_SIZE[1] },
      ],
      // Hard switches: a dither band holds dense instanced foliage in moving TSR noise (render README).
      lodHysteresis: 0,
    };
    const proxy = shadowProxy(model);
    const built = createMeshBuilder({ materialSlots: [{ slotName: 'bark' }], sections: [section(proxy, 0)] }).build();
    if (!built.ok) throw new Error(`conifer ${spec.name} shadow: ${built.error.message}`);
    out[keys.shadow] = { ...built.value, materialSlots: [{ slotName: 'bark', sourceKey: 'conifer:bark', defaultMaterial: guid('material/conifer/bark') }] };
    const tris = (a: Buffers, b: Buffers) => (a.indices.length + b.indices.length) / 3;
    report.push({
      variant: spec.name,
      triangles: [tris(lod0.bark, lod0.needles), tris(lod1.bark, lod1.needles), tris(far.bark, far.needles)],
      vertices: [vertexCount(lod0.bark) + vertexCount(lod0.needles), vertexCount(lod1.bark) + vertexCount(lod1.needles), vertexCount(far.bark) + vertexCount(far.needles)],
    });
  }
  out['texture/conifer/foliage-albedo'] = pack(maps.albedo, ATLAS, 'albedo', 0.5);
  out['texture/conifer/foliage-normal'] = pack(maps.normal, ATLAS, 'normal');
  out['texture/conifer/foliage-ormt'] = pack(maps.ormt, ATLAS, 'data');
  const ao = new Float32Array(AO_SIZE * AO_SIZE * 4);
  for (let i = 0; i < AO_SIZE * AO_SIZE; i++) ao.set([maps.ao[i] as number, maps.ao[i] as number, maps.ao[i] as number, 1], i * 4);
  out['texture/conifer/crown-ao'] = packFloat32Texture(AO_SIZE, AO_SIZE, ao, { colorSpace: 'linear' }, 'color').unwrap();
  out['texture/conifer/bark-albedo'] = packFloat32Texture(bark.w, bark.h, bark.albedo, { colorSpace: 'srgb' }, 'color').unwrap();
  out['texture/conifer/bark-normal'] = (() => {
    const enc = new Float32Array(bark.normal.length);
    for (let i = 0; i < enc.length; i++) enc[i] = i % 4 === 3 ? 1 : (bark.normal[i] as number) * 0.5 + 0.5;
    return packFloat32Texture(bark.w, bark.h, enc, {}, 'normal').unwrap();
  })();
  out['texture/conifer/bark-orm'] = packFloat32Texture(bark.w, bark.h, bark.orm, { colorSpace: 'linear' }, 'color').unwrap();
  out['material/conifer/needles'] = Materials.standard({
    baseColor: [1, 1, 1, 1],
    baseColorTexture: text('texture/conifer/foliage-albedo'),
    normalTexture: text('texture/conifer/foliage-normal'),
    metallicRoughnessTexture: text('texture/conifer/foliage-ormt'),
    // Crown occlusion on UV set 1 (a ramp for cards, baked views for impostors): it also
    // gates the sky light transmitted through the needles (engine e744e80177), so crowns
    // are dark inside and glow only at the tips and outer shell.
    occlusionTexture: { texture: text('texture/conifer/crown-ao'), coordinates: { set: 1 } },
    metallic: 1,
    roughness: 1,
    // Waxy needles keep a little sheen, but a card seen edge-on toward a low sun must not
    // take the full grazing Fresnel of a flat plate.
    specular: 0.15,
    ...(params.alphaHash ? { alphaHash: true } : { alphaCutoff: 0.5 }),
    alphaMode: 'opaque',
    // Thin needles: a crown between the eye and a low sun glows at its edges. The A channel
    // of the ORMT map weights it (needles 0.85 to 1, twigs and bark 0).
    diffuseTransmission: clamp01(params.transmission),
    diffuseTransmissionColor: [0.55, 0.62, 0.16],
    diffuseTransmissionTexture: text('texture/conifer/foliage-ormt'),
    // Cards carry both windings: each side is a front face with the crown normal.
    renderState: { cullMode: 'back' },
  });
  out['material/conifer/bark'] = Materials.standard({
    baseColor: [1, 1, 1, 1],
    baseColorTexture: text('texture/conifer/bark-albedo'),
    normalTexture: text('texture/conifer/bark-normal'),
    metallicRoughnessTexture: text('texture/conifer/bark-orm'),
    occlusionTexture: text('texture/conifer/bark-orm'),
    metallic: 0,
    roughness: 1,
    specular: 0.3,
  });
  return { assets: out, report };
}

/**
 * The conifer set as a deferred job. Its outputs are `coniferOutputKeys(variants)`; the
 * fingerprint hashes this module and every helper module it imports.
 */
export const CONIFER_JOB: AssetsJob<ConiferJobParams> = {
  kind: 'assets',
  name: 'conifer-set',
  fingerprint: moduleDigest(import.meta.url),
  build: (params, { packageId }) => {
    const { assets, report } = buildConiferAssets({ ...CONIFER_DEFAULTS, ...params }, packageId);
    for (const r of report) console.log(`[conifer] ${r.variant}: triangles ${r.triangles.join(' / ')}, vertices ${r.vertices.join(' / ')}`);
    return ok(assets);
  },
};
