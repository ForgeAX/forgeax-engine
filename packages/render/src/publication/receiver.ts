import { type Asset, err, ok, type Result } from '@forgeax/engine-types';
import { LIGHTING_CHANNELS_DEFAULT, validateChannelMask } from '../components/lighting-channels';
import { isRenderFeatureTextureSource } from '../features/feature-texture-source';
import { MaterialResource } from '../material-resource';
import { isMaterialSourceSnapshot } from '../material-source';
import type { RenderableSnapshot } from '../render-system-extract';
import { ScenePoseWriter } from '../scene/captured-transform';
import { captureMaterialOverrides } from '../scene/mesh-materials';
import {
  type PublishedAssetVersion,
  type RenderPublication,
  RenderPublicationError,
  type RenderPublicationRows,
  type RenderPublicationTemplate,
} from './contract';
import { adoptWorkerMaterialSnapshot } from './received-materials';

function finiteFloats(values: Float32Array): boolean {
  for (let index = 0; index < values.length; index++) {
    if (!Number.isFinite(values[index])) return false;
  }
  return true;
}

export type ClosedLevelAssetPayload = PublishedAssetVersion & { readonly guid?: string };

export type ClosedLevelAssetPublication =
  | ClosedLevelAssetPayload
  | Pick<PublishedAssetVersion, 'handle' | 'revision'>;

export interface ClosedLevelAssetHold {
  readonly value: Asset;
  isCurrent(): boolean;
  release(): void;
}
type TemplateSnapshot = RenderPublicationTemplate['snapshot'];
const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isPosU32 = (value: unknown): value is number => isIntIn(value, 1, 0xffffffff);
const isU32 = (value: unknown): value is number => isIntIn(value, 0, 0xffffffff);
const isObj = (value: unknown): boolean => value !== null && typeof value === 'object';

function shapeError(subject: string): RenderPublicationError {
  return new RenderPublicationError({ reason: 'shape', subject });
}

function rejectPublication(
  reason: RenderPublicationError['detail']['reason'],
  subject: string,
): Result<never, RenderPublicationError> {
  return err(new RenderPublicationError({ reason, subject }));
}

const rejectShape = (subject: string) => rejectPublication('shape', subject);

const orDef = <T>(v: T | undefined, fallback: T): T => (v === undefined ? fallback : v);

function validMaterialContext(
  context: RenderPublication['materials'][number]['value']['materialContext'],
): boolean {
  return (
    context === undefined ||
    (isObj(context) &&
      ['mesh', 'skinned', 'sprite', 'sprite-instances', 'terrain'].includes(context.geometry) &&
      typeof context.vertexColor === 'boolean')
  );
}

function validSharedMaterialRow(row: RenderPublication['materials'][number]): boolean {
  return (
    isObj(row) &&
    isPosU32(row.id) &&
    isObj(row.value) &&
    Array.isArray(row.value.passes) &&
    ArrayBuffer.isView(row.value.baseColor) &&
    Number.isFinite(row.value.roughness) &&
    Number.isFinite(row.value.metallic) &&
    validMaterialContext(row.value.materialContext) &&
    (row.value.sourceAssets === undefined || isMaterialSourceSnapshot(row.value.sourceAssets))
  );
}

function stageSharedMaterials(
  materials: RenderPublication['materials'],
): Result<Map<number, MaterialResource>, RenderPublicationError> {
  const stagedMaterials = new Map<number, MaterialResource>();
  for (const row of materials) {
    if (!validSharedMaterialRow(row) || stagedMaterials.has(row.id))
      return rejectShape('shared material');
    stagedMaterials.set(row.id, new MaterialResource(adoptWorkerMaterialSnapshot(row.value)));
  }
  return ok(stagedMaterials);
}

/** Layer, preparation and channel facts a template binds to its materials. */
function templateBindingError(snapshot: TemplateSnapshot): RenderPublicationError | undefined {
  if (
    (snapshot.layer !== undefined && !isIntIn(snapshot.layer, -0x80000000, 0x7fffffff)) ||
    (snapshot.shadowCaster !== undefined && snapshot.shadowCaster !== false)
  )
    return shapeError('material binding');
  if (snapshot.pipelinePreparation !== undefined && !Array.isArray(snapshot.pipelinePreparation))
    return shapeError('pipeline preparation passes');
  if (snapshot.frustumCulled !== undefined && snapshot.frustumCulled !== false)
    return shapeError('receiver frustumCulled');
  if (snapshot.renderLayers !== undefined && !isU32(snapshot.renderLayers))
    return shapeError('receiver renderLayers');
  if (validateChannelMask(orDef(snapshot.lightingChannels, LIGHTING_CHANNELS_DEFAULT)) !== null)
    return shapeError('receiver lightingChannels');
  if (validateChannelMask(orDef(snapshot.shadowChannels, 0xffffffff), 'shadowChannels') !== null)
    return shapeError('receiver shadowChannels');
  return undefined;
}

function everyMaterialResolved(
  resources: (MaterialResource | undefined)[],
): resources is MaterialResource[] {
  return resources.every((resource) => resource !== undefined);
}

/** Resolve template material ids in publication order; staging order is material update order. */
function resolveTemplateMaterials(
  snapshot: TemplateSnapshot,
  material: (id: number) => MaterialResource | undefined,
): Result<
  {
    readonly first: MaterialResource;
    readonly resources: MaterialResource[];
    readonly overrides: readonly (MaterialResource | undefined)[] | undefined;
  },
  RenderPublicationError
> {
  const resources = snapshot.materials.map(material);
  if (snapshot.materialOverrides !== undefined && !Array.isArray(snapshot.materialOverrides))
    return rejectShape('material overrides');
  const overrides = snapshot.materialOverrides?.map((id: number) =>
    id === 0 ? undefined : material(id),
  );
  if (
    overrides?.some(
      (resource: MaterialResource | undefined, index: number) =>
        resource === undefined && snapshot.materialOverrides?.[index] !== 0,
    )
  )
    return rejectShape('missing material override');
  const first = material(snapshot.material);
  if (
    first === undefined ||
    !snapshot.materials.includes(snapshot.material) ||
    !everyMaterialResolved(resources)
  )
    return rejectShape('missing material reference');
  return ok({ first, resources, overrides });
}

type StagedTemplate = Omit<RenderableSnapshot, 'entityKey' | 'transform'>;

/** Resolve and validate each distinct template once per owned chunk. */
function createTemplateDecoder(material: (id: number) => MaterialResource | undefined) {
  const stagedTemplates = new Map<RenderPublicationTemplate, StagedTemplate>();
  return (template: RenderPublicationTemplate): StagedTemplate | RenderPublicationError => {
    const known = stagedTemplates.get(template);
    if (known !== undefined) return known;
    if (!Array.isArray(template.snapshot?.materials) || !Array.isArray(template.dispatch))
      return shapeError('template');
    if (template.snapshot.generatedMesh !== undefined) return shapeError('GlyphText source');
    if ('skin' in template.snapshot && template.snapshot.skin !== undefined)
      return shapeError('source GPU skin receipt');
    const sourceError = templateBindingError(template.snapshot);
    if (sourceError !== undefined) return sourceError;
    const materials = resolveTemplateMaterials(template.snapshot, material);
    if (!materials.ok) return materials.error;
    const { first, resources, overrides } = materials.value;
    for (const resource of [...resources, ...(overrides ?? [])])
      for (const source of resource?.snapshot.textureSources?.values() ?? [])
        if (!isRenderFeatureTextureSource(source))
          return shapeError('missing material texture source');
    const { materialOverrides: _overrides, ...templateContent } = template.snapshot;
    const staged: StagedTemplate = {
      ...templateContent,
      ...(overrides === undefined
        ? {}
        : { materialOverrides: captureMaterialOverrides(overrides) }),
      material: first,
      materials: Object.freeze(resources),
    };
    stagedTemplates.set(template, staged);
    return staged;
  };
}

/** Decode static rows whose payload ownership moved to this realm.
 * The result has no ordinary scene, revision or material holding side effects.
 * Asset version resolution, native prepare and commit belong to the Level owner. */
export function decodeClosedLevelRows(
  chunk: RenderPublicationRows,
): Result<readonly RenderableSnapshot[], RenderPublicationError> {
  if (
    !(chunk.upserts instanceof Uint32Array) ||
    !(chunk.transformEntities instanceof Uint32Array) ||
    !(chunk.transforms instanceof Float32Array) ||
    chunk.upserts.length !== chunk.transformEntities.length * 2 ||
    chunk.transforms.length !== chunk.transformEntities.length * 16 ||
    !finiteFloats(chunk.transforms) ||
    !Array.isArray(chunk.templates) ||
    !Array.isArray(chunk.materials)
  )
    return rejectPublication('shape', 'closed Level row columns');
  const materials = stageSharedMaterials(chunk.materials);
  if (!materials.ok) return materials;
  const stage = createTemplateDecoder((id) => materials.value.get(id));
  const seen = new Set<number>();
  const rows: RenderableSnapshot[] = [];
  const poses = new ScenePoseWriter(chunk.transformEntities.length);
  for (let index = 0; index < chunk.transformEntities.length; index++) {
    const entityKey = chunk.transformEntities[index] as number;
    const template = chunk.templates[chunk.upserts[2 * index + 1] as number];
    if (
      entityKey === 0 ||
      seen.has(entityKey) ||
      entityKey !== chunk.upserts[2 * index] ||
      template == null
    )
      return rejectPublication('shape', 'closed Level row identity');
    if (template.snapshot == null || !isClosedLevelTemplate(template.snapshot))
      return rejectPublication('unsupported', 'closed Level static mesh source');
    const snapshot = stage(template);
    if (snapshot instanceof RenderPublicationError) return err(snapshot);
    seen.add(entityKey);
    rows.push({
      ...snapshot,
      entityKey,
      transform: poses.capture(chunk.transforms, index * 16),
    });
  }
  return ok(rows);
}

const STATIC_LEVEL_FORBIDDEN_KEYS = [
  'skinBinding',
  'morph',
  'terrain',
  'terrainSection',
  'tilemap',
  'glyph',
  'gpuVertexSource',
  'waterMeshSource',
  'waterGpuMesh',
  'waterMeshTiles',
  'waterOwner',
  'nativeDraw',
  'capsuleShadowRequested',
  'spriteRegion',
  'spriteInstances',
  'pointsLines',
  'residencyGroup',
  'temporal',
  'probeBlendRecord',
] as const;

function isClosedLevelTemplate(snapshot: TemplateSnapshot): boolean {
  return (
    isPosU32(snapshot.assetHandle) &&
    STATIC_LEVEL_FORBIDDEN_KEYS.every(
      (k) => (snapshot as Readonly<Record<string, unknown>>)[k] === undefined,
    ) &&
    validClosedLevelInstances(snapshot.instances)
  );
}

function validClosedLevelInstances(instances: StagedTemplate['instances']): boolean {
  return (
    instances === undefined ||
    (instances !== null &&
      instances.transforms instanceof Float32Array &&
      Number.isInteger(instances.instanceCount) &&
      instances.instanceCount >= 0 &&
      instances.transforms.length === instances.instanceCount * 16 &&
      instances.collectionId === undefined &&
      instances.generations === undefined &&
      finiteFloats(instances.transforms))
  );
}
