/** Detached, bounded LOD/occlusion facts for renderer inspection consumers. */

export const LOD_OCCLUSION_INSPECTION_SCHEMA = 'forgeax::lod-occlusion-inspection::v4' as const;
export const LOD_OCCLUSION_INSPECTION_MAX_BYTES = 16 * 1024;
const MAX_INSPECTION_SAMPLES = 64;

export interface LodOcclusionInspectionSample {
  readonly primitiveSlot: number;
  readonly level: number;
  readonly visible: boolean;
}

export interface LodOcclusionInspectionRow {
  readonly root: { readonly guid: string; readonly sourceKey: string };
  readonly view: {
    readonly attachmentId: string;
    readonly cameraEntity: number;
    readonly viewRole: 'main' | 'shadow' | 'reflection' | 'probe';
    readonly viewGeneration: number;
  };
  readonly slot: { readonly primitiveSlot: number; readonly slotGeneration: number };
  readonly generation: number;
  readonly count: {
    readonly candidates: number;
    readonly visible: number;
    readonly occluded: number;
  };
  readonly lodHistogram: readonly { readonly level: number; readonly count: number }[];
  readonly samples: readonly LodOcclusionInspectionSample[];
}

export interface LodOcclusionInspectionSubmit {
  readonly frameId: number;
  readonly build: string;
  readonly deviceGeneration: number;
}

/** GPU counters are authoritative only for the same submit as this inspection. */
export type LodOcclusionAttribution =
  | { readonly status: 'unavailable'; readonly reason: 'projection-only' }
  | { readonly status: 'same-submit'; readonly submit: LodOcclusionInspectionSubmit };

/** Whole GPU selector, independent of the inspection's optional LOD subset. */
export interface LodOcclusionGpuSelection {
  readonly candidateCount: number;
  /** Submitted instances; a LOD crossfade may submit a candidate twice. */
  readonly visible: number;
  readonly frustumCulled: number;
  readonly texelCulled: number;
  readonly cameraCulled: number;
  readonly overflow: boolean;
  readonly geometryWork: number;
  readonly rootGeometryWork: number;
  /** Late pyramid tests, including early draws; not an exclusive partition. */
  readonly occlusion?: { readonly culled: number; readonly late: number };
}

export interface LodOcclusionInspection extends LodOcclusionInspectionRow {
  readonly schema: typeof LOD_OCCLUSION_INSPECTION_SCHEMA;
  /** Atomic identity for the submit that produced every row below. */
  readonly submit: LodOcclusionInspectionSubmit;
  readonly attribution: LodOcclusionAttribution;
  /** Absent for CPU projections and producers without same-submit GPU facts. */
  readonly gpu?: LodOcclusionGpuSelection;
}

export type LodOcclusionInspectionInput = Omit<
  LodOcclusionInspection,
  'schema' | 'submit' | 'attribution'
> & {
  readonly submit?: LodOcclusionInspectionSubmit;
  readonly attribution?: LodOcclusionAttribution;
};

function nonNegativeInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function validateSubmit(
  prefix: string,
  submit: LodOcclusionInspectionSubmit,
): LodOcclusionInspectionSubmit {
  if (typeof submit.build !== 'string' || submit.build.length === 0)
    throw new Error(`${prefix}.build must be a non-empty string`);
  nonNegativeInteger(`${prefix}.frameId`, submit.frameId);
  nonNegativeInteger(`${prefix}.deviceGeneration`, submit.deviceGeneration);
  return Object.freeze({ ...submit });
}

function copyGpuSelection(gpu: LodOcclusionGpuSelection): LodOcclusionGpuSelection {
  for (const name of [
    'candidateCount',
    'visible',
    'frustumCulled',
    'texelCulled',
    'cameraCulled',
    'geometryWork',
    'rootGeometryWork',
  ] as const)
    nonNegativeInteger(`inspection.gpu.${name}`, gpu[name]);
  if (typeof gpu.overflow !== 'boolean') throw new Error('inspection.gpu.overflow must be boolean');
  const occlusion = gpu.occlusion;
  if (occlusion !== undefined) {
    nonNegativeInteger('inspection.gpu.occlusion.culled', occlusion.culled);
    nonNegativeInteger('inspection.gpu.occlusion.late', occlusion.late);
  }
  return Object.freeze({
    ...gpu,
    ...(occlusion === undefined ? {} : { occlusion: Object.freeze({ ...occlusion }) }),
  });
}

export function inspectLodOcclusion(input: LodOcclusionInspectionInput): LodOcclusionInspection {
  for (const [name, value] of Object.entries({
    generation: input.generation,
    candidates: input.count.candidates,
    visible: input.count.visible,
    occluded: input.count.occluded,
  }))
    nonNegativeInteger(`inspection.${name}`, value);
  if (
    input.view.cameraEntity < 0 ||
    input.view.viewGeneration < 0 ||
    input.slot.primitiveSlot < 0 ||
    input.slot.slotGeneration < 0
  )
    throw new Error('inspection identity values must be non-negative');
  const submit = validateSubmit(
    'inspection.submit',
    input.submit ?? { frameId: input.generation, build: 'unknown', deviceGeneration: 0 },
  );
  let attribution: LodOcclusionAttribution;
  if (input.attribution?.status === 'same-submit') {
    attribution = Object.freeze({
      status: 'same-submit',
      submit: validateSubmit('attribution.submit', input.attribution.submit),
    });
  } else {
    if (
      input.attribution !== undefined &&
      (input.attribution.status !== 'unavailable' || input.attribution.reason !== 'projection-only')
    )
      throw new Error('attribution must declare same-submit or projection-only');
    attribution = Object.freeze({ status: 'unavailable', reason: 'projection-only' });
  }
  if (input.gpu !== undefined && attribution.status !== 'same-submit')
    throw new Error('GPU selection requires same-submit attribution');
  if (
    attribution.status === 'same-submit' &&
    (attribution.submit.frameId !== submit.frameId ||
      attribution.submit.build !== submit.build ||
      attribution.submit.deviceGeneration !== submit.deviceGeneration)
  )
    throw new Error('attribution must reference the parent inspection submit');
  const gpu = input.gpu === undefined ? undefined : copyGpuSelection(input.gpu);
  const inspection: LodOcclusionInspection = Object.freeze({
    schema: LOD_OCCLUSION_INSPECTION_SCHEMA,
    root: Object.freeze({ ...input.root }),
    view: Object.freeze({ ...input.view }),
    slot: Object.freeze({ ...input.slot }),
    generation: input.generation,
    count: Object.freeze({ ...input.count }),
    lodHistogram: Object.freeze(
      input.lodHistogram.map((h) =>
        Object.freeze({
          level: nonNegativeInteger('histogram.level', h.level),
          count: nonNegativeInteger('histogram.count', h.count),
        }),
      ),
    ),
    samples: Object.freeze(
      [...input.samples]
        .sort((left, right) => left.primitiveSlot - right.primitiveSlot)
        .slice(0, MAX_INSPECTION_SAMPLES)
        .map((s) =>
          Object.freeze({
            primitiveSlot: nonNegativeInteger('sample.primitiveSlot', s.primitiveSlot),
            level: nonNegativeInteger('sample.level', s.level),
            visible: s.visible,
          }),
        ),
    ),
    submit,
    attribution,
    ...(gpu === undefined ? {} : { gpu }),
  });
  serializeLodOcclusionInspection(inspection);
  return inspection;
}

export function serializeLodOcclusionInspection(inspection: LodOcclusionInspection): string {
  const serialized = JSON.stringify(inspection);
  if (serialized.length > LOD_OCCLUSION_INSPECTION_MAX_BYTES) {
    throw new Error(`LOD occlusion inspection exceeds ${LOD_OCCLUSION_INSPECTION_MAX_BYTES} bytes`);
  }
  return serialized;
}
