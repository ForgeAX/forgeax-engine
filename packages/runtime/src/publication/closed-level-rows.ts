import { materialSourceReferences, sameValue } from '@forgeax/engine-render/internal';
import type { MaterialResource } from './material-resource';
import type { PreparedMeshSource } from './prepared-mesh-source';
import { CapturedSceneTransform } from './prepared-mesh-source';
import type { RenderPublicationRows, RenderPublicationTemplate } from './record';
import type { RenderableSnapshot } from './render-scene-types';
export function renderableTemplateSnapshot(
  row: RenderableSnapshot,
  references: {
    readonly material: number;
    readonly materials: readonly number[];
    readonly overrides: readonly number[] | undefined;
  },
): RenderPublicationTemplate['snapshot'] {
  const {
    entityKey: _entity,
    transform: _transform,
    material: _material,
    materials: _materials,
    materialOverrides: _overrides,
    ...content
  } = row;
  return {
    ...content,
    material: references.material,
    materials: references.materials,
    ...(references.overrides === undefined ? {} : { materialOverrides: references.overrides }),
  };
}
export function* encodeClosedLevelRows(
  input: Pick<PreparedMeshSource, 'renderables' | 'dispatch' | 'isCurrent'>,
  rowsPerChunk: number,
) {
  if (!Number.isSafeInteger(rowsPerChunk) || rowsPerChunk < 1)
    throw new RangeError('Closed Level chunk requires a positive row capacity');
  let dispatchCursor = 0;
  for (let offset = 0; offset < input.renderables.length; offset += rowsPerChunk) {
    if (!input.isCurrent()) throw new Error('Closed Level source changed during publication');
    const count = Math.min(rowsPerChunk, input.renderables.length - offset);
    const transformEntities = new Uint32Array(count),
      transforms = new Float32Array(count * 16);
    const upserts = new Uint32Array(count * 2),
      templates: RenderPublicationTemplate[] = [];
    const materials: RenderPublicationRows['materials'][number][] = [];
    const ids = new Map<MaterialResource, number>();
    const materialId = (resource: MaterialResource): number => {
      const known = ids.get(resource);
      if (known !== undefined) return known;
      const id = materials.length + 1,
        value = resource.snapshot;
      materials.push({
        id,
        value:
          value.sourceAssets === undefined
            ? value
            : { ...value, sourceAssets: materialSourceReferences(value.sourceAssets) },
      });
      ids.set(resource, id);
      return id;
    };
    for (let index = 0; index < count; index++) {
      const sourceIndex = offset + index,
        row = input.renderables[sourceIndex];
      if (row === undefined) throw new Error('Missing closed Level row');
      const dispatch: RenderPublicationTemplate['dispatch'][number][] = [];
      let next = input.dispatch[dispatchCursor];
      while (next?.renderableIndex === sourceIndex) {
        const { entityIndex: _entity, renderableIndex: _renderable, ...entry } = next;
        dispatch.push(entry);
        dispatchCursor++;
        next = input.dispatch[dispatchCursor];
      }
      upserts[index * 2] = row.entityKey;
      upserts[index * 2 + 1] = index;
      transformEntities[index] = row.entityKey;
      CapturedSceneTransform.write(transforms, index * 16, row.transform);
      templates.push({
        snapshot: renderableTemplateSnapshot(row, {
          material: materialId(row.material),
          materials: row.materials.map(materialId),
          overrides: row.materialOverrides?.map((resource) =>
            resource === undefined ? 0 : materialId(resource),
          ),
        }),
        dispatch,
      });
    }
    if (!input.isCurrent()) throw new Error('Closed Level source changed during publication');
    yield { upserts, transformEntities, transforms, templates, materials };
  }
  if (!input.isCurrent()) throw new Error('Closed Level source changed during publication');
  if (dispatchCursor !== input.dispatch.length)
    throw new Error('Closed Level dispatch is outside the prepared row order');
}
export function sameClosedLevelRows(
  left: RenderPublicationRows,
  right: RenderPublicationRows,
): boolean {
  return sameValue(left, right);
}
