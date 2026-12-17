import { mipDimension } from '@forgeax/engine-types';
import type { FrameModel, FramePass, JsonValue, ResourceEntry, WorkEntry } from './frame-model';
import { projectTextureExtent } from './texel-layout';

/** A color or depth attachment resolved through its view to the texture it renders into. */
export interface PassTargetSummary {
  readonly viewId: string;
  readonly textureId: string | null;
  /** Texture `desc.label`; the tape records no label for swapchain-backed textures. */
  readonly label: string | null;
  /** Rendered extent at the attachment view's base mip, not the backing texture's extent. */
  readonly width: number | null;
  readonly height: number | null;
  readonly format: string | null;
}

export interface PassPipelineCount {
  readonly label: string;
  readonly count: number;
}

/** One render or compute pass: what it draws or dispatches, and into which targets. */
export interface PassSummary {
  readonly passIndex: number;
  readonly kind: FramePass['kind'];
  /** The pass `desc.label` the producer gave `beginRenderPass`/`beginComputePass`. */
  readonly label: string | null;
  readonly colorTargets: readonly PassTargetSummary[];
  readonly depthTarget: PassTargetSummary | null;
  /** Work count per recorded kind (`drawIndexed`, `drawIndirect`, `dispatchWorkgroups`, ...). */
  readonly workCounts: Readonly<Record<string, number>>;
  /** First and last `workIndex`, or null for a pass with no work. */
  readonly workRange: readonly [number, number] | null;
  /** Pipeline `desc.label` histogram, most used first. */
  readonly pipelines: readonly PassPipelineCount[];
}

/** A labelled resource row for `--label` lookups. */
export interface ResourceSummary {
  readonly resourceId: string;
  readonly kind: string;
  readonly label: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly format: string | null;
}

type JsonRecord = { readonly [key: string]: JsonValue };

const isRecord = (value: JsonValue | undefined | null): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Descriptor `desc` payload of a create event, when it has one. */
function descOf(descriptor: JsonValue | undefined): JsonRecord | undefined {
  const desc = isRecord(descriptor) ? descriptor.desc : undefined;
  return isRecord(desc) ? desc : undefined;
}

function labelOf(desc: JsonRecord | undefined): string | null {
  const label = desc?.label;
  return typeof label === 'string' && label.length > 0 ? label : null;
}

function extentOf(
  desc: JsonRecord | undefined,
  mip: JsonValue = 0,
): {
  readonly width: number | null;
  readonly height: number | null;
} {
  const size = projectTextureExtent(desc?.size);
  if (size === undefined || typeof mip !== 'number' || !Number.isInteger(mip) || mip < 0)
    return { width: null, height: null };
  return {
    width: mipDimension(size.width, mip),
    height: mipDimension(size.height, mip),
  };
}

function targetOf(
  resources: ReadonlyMap<string, ResourceEntry>,
  viewId: string,
): PassTargetSummary {
  const view = resources.get(viewId);
  const viewDescriptor = view?.descriptor;
  const source = isRecord(viewDescriptor) ? viewDescriptor.sourceHandleId : undefined;
  const textureId = typeof source === 'string' ? source : null;
  const texture = textureId === null ? undefined : resources.get(textureId);
  const desc = descOf(texture?.descriptor);
  const viewDesc = descOf(viewDescriptor);
  return {
    viewId,
    textureId,
    label: labelOf(desc) ?? labelOf(viewDesc),
    ...extentOf(desc, viewDesc?.baseMipLevel ?? 0),
    format:
      typeof viewDesc?.format === 'string'
        ? viewDesc.format
        : typeof desc?.format === 'string'
          ? desc.format
          : null,
  };
}

/** Per-work pipeline label for `summary.works[]` and pass counts. */
export function workPipelineLabel(work: WorkEntry): string {
  const { pipeline } = work;
  return pipeline.status === 'available'
    ? (labelOf(descOf(pipeline.descriptor)) ?? pipeline.pipelineHandleId ?? '?')
    : `<${pipeline.reason}>`;
}

function passWorkCounts(works: readonly WorkEntry[]) {
  const workCounts: Record<string, number> = {};
  const countsByPipeline = new Map<string, number>();
  for (const work of works) {
    workCounts[work.kind] = (workCounts[work.kind] ?? 0) + 1;
    const label = workPipelineLabel(work);
    countsByPipeline.set(label, (countsByPipeline.get(label) ?? 0) + 1);
  }
  const pipelines = [...countsByPipeline]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return { workCounts, pipelines };
}

function resourceIndex(model: FrameModel): ReadonlyMap<string, ResourceEntry> {
  return new Map(model.resources.map((entry) => [entry.resourceId, entry]));
}

/** One row per render/compute pass, in submission order. Pure model projection; no GPU. */
export function summarizePasses(model: FrameModel): readonly PassSummary[] {
  const resources = resourceIndex(model);
  const worksByPass = new Map<number, WorkEntry[]>();
  for (const work of model.works) {
    const list = worksByPass.get(work.passIndex);
    if (list === undefined) worksByPass.set(work.passIndex, [work]);
    else list.push(work);
  }
  return model.passes.map((pass) => {
    const works = worksByPass.get(pass.passIndex) ?? [];
    const first = works[0];
    const last = works[works.length - 1];
    return {
      passIndex: pass.passIndex,
      kind: pass.kind,
      label: labelOf(descOf(model.commands[pass.commandIndices[0] ?? -1]?.params)),
      colorTargets: pass.colorAttachmentViewHandleIds.map((id) => targetOf(resources, id)),
      depthTarget:
        pass.depthStencilViewHandleId === null
          ? null
          : targetOf(resources, pass.depthStencilViewHandleId),
      workRange:
        first === undefined || last === undefined ? null : [first.workIndex, last.workIndex],
      ...passWorkCounts(works),
    };
  });
}

function targetText(target: PassTargetSummary): string {
  const size = target.width === null ? '' : ` ${target.width}x${target.height}`;
  return `${target.label ?? target.viewId}${size}${target.format === null ? '' : ` ${target.format}`}`;
}

/** One scannable line per pass; the same facts as `PassSummary`, for terminals and agents. */
export function passLine(pass: PassSummary): string {
  const counts = Object.entries(pass.workCounts)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(', ');
  const targets = [
    ...pass.colorTargets.map(targetText),
    ...(pass.depthTarget === null ? [] : [`depth ${targetText(pass.depthTarget)}`]),
  ].join(' + ');
  const pipelines = pass.pipelines
    .map(({ label, count }) => (count > 1 ? `${label} x${count}` : label))
    .join(', ');
  return [
    `#${pass.passIndex} ${pass.kind} ${pass.label === null ? '-' : JSON.stringify(pass.label)}`,
    targets === '' ? undefined : `-> ${targets}`,
    counts === '' ? 'no work' : counts,
    pipelines === '' ? undefined : `[${pipelines}]`,
  ]
    .filter((part) => part !== undefined)
    .join(' | ');
}

/**
 * Textures, buffers and views whose own or source label matches `pattern`.
 * Views report the label of the texture they view.
 */
export function summarizeResources(model: FrameModel, pattern: RegExp): readonly ResourceSummary[] {
  const resources = resourceIndex(model);
  const rows: ResourceSummary[] = [];
  for (const entry of model.resources) {
    if (entry.kind !== 'texture' && entry.kind !== 'buffer' && entry.kind !== 'texture-view')
      continue;
    const view = entry.kind === 'texture-view' ? targetOf(resources, entry.resourceId) : undefined;
    const desc = descOf(entry.descriptor);
    const label = view?.label ?? labelOf(desc);
    if (label === null || !pattern.test(label)) continue;
    rows.push({
      resourceId: entry.resourceId,
      kind: entry.kind,
      label,
      ...(view === undefined ? extentOf(desc) : { width: view.width, height: view.height }),
      format:
        view === undefined ? (typeof desc?.format === 'string' ? desc.format : null) : view.format,
    });
  }
  return rows;
}

/**
 * A bounded per-pass and per-work inventory with pipeline and target labels.
 * Shader source and descriptors stay in inspect.
 */
export function summarizeFrame(model: FrameModel) {
  return {
    commandCount: model.commands.length,
    passCount: model.passes.length,
    resourceCount: model.resources.length,
    passes: summarizePasses(model),
    unseededResources: model.unseededResources,
    works: model.works.map((work) => {
      const command = model.commands[work.commandIndex];
      return {
        workIndex: work.workIndex,
        eventIndex: work.eventIndex,
        passIndex: work.passIndex,
        kind: work.kind,
        group: command?.group ?? [],
        pipelineId: work.pipeline.pipelineHandleId ?? null,
        pipelineLabel: workPipelineLabel(work),
        entryPoints: work.pipeline.shaders.map(({ stage, entryPoint }) => ({ stage, entryPoint })),
        attachments: work.attachments,
      };
    }),
  };
}

export type FrameSummary = ReturnType<typeof summarizeFrame>;
