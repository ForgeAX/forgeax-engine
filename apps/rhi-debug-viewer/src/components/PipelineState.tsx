import { EmptyState } from '@forgeax/view-components';
import { useRef } from 'react';
import { resolveTextureResource } from '../draw-call-resources';
import { type Translate, useViewerTranslation } from '../i18n';
import { useOpenViewerPanel } from '../panel-navigation';
import { useSelection } from '../selection-context';
import {
  pipelineStateAnchor,
  shaderJumpAnchor,
  shaderSourceAnchor,
  tbdrOverlapAnchor,
} from '../selectors';
import type { ShaderPreviewSelection, ShaderPreviewWorkFacts } from '../shader-preview/session';
import { hasTbdrPassOverlap, useViewerContext, useViewModel } from '../viewer-context';
import type { ViewerModel, ViewerWork, WorkPipeline } from '../viewer-model';
import { CodeMirrorShader } from './CodeMirrorShader';

export const ALL_SECTIONS = [
  'inputAssembly',
  'vertexInput',
  'shaders',
  'rasterizer',
  'depthStencil',
  'blend',
  'multisample',
  'resourceBindings',
] as const;

export type SectionId = (typeof ALL_SECTIONS)[number];

export const SECTION_LABELS: Record<SectionId, string> = {
  inputAssembly: 'Input Assembly',
  vertexInput: 'Vertex Input',
  shaders: 'Shaders',
  rasterizer: 'Rasterizer',
  depthStencil: 'Depth-Stencil',
  blend: 'Blend',
  multisample: 'Multisample',
  resourceBindings: 'Resource Bindings',
};

function modelDigest(model: ViewerModel): string {
  let hash = 2166136261;
  for (const character of JSON.stringify(model)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16)}`;
}

export function selectedShaderPreview(
  model: ViewerModel,
  workIndex: number,
  stage: WorkPipeline['shaders'][number]['stage'],
): ShaderPreviewSelection | null {
  const work = model.works.find((candidate) => candidate.workIndex === workIndex);
  const shader = work?.pipeline.shaders.find((candidate) => candidate.stage === stage);
  if (work === undefined || shader === undefined) return null;
  const stages = Object.fromEntries(
    work.pipeline.shaders
      .filter(
        (candidate) =>
          (candidate.stage === 'vertex' || candidate.stage === 'fragment') &&
          candidate.source !== null,
      )
      .map((candidate) => [
        candidate.stage,
        { source: candidate.source as string, entryPoint: candidate.entryPoint },
      ]),
  ) as NonNullable<ShaderPreviewSelection['stages']>;
  const baseSelection: ShaderPreviewSelection = {
    tapeDigest: modelDigest(model),
    workIndex,
    stage: shader.stage,
    shaderModuleId: shader.moduleHandleId,
    entryPoint: shader.entryPoint,
    source: shader.source ?? '',
    pipelineKind: work.pipeline.kind ?? 'compute',
    work: {
      drawCall: work.drawCall,
      pipeline: work.pipeline,
      bindings: work.bindings,
      vertexBuffers: work.vertexBuffers,
      indexBuffer: work.indexBuffer,
      attachments: work.attachments,
    } satisfies ShaderPreviewWorkFacts,
  };
  return Object.keys(stages).length === 0 ? baseSelection : { ...baseSelection, stages };
}

const SECTION_DISPLAY_ORDER: readonly SectionId[] = [
  'inputAssembly',
  'vertexInput',
  'shaders',
  'rasterizer',
  'depthStencil',
  'blend',
  'multisample',
  'resourceBindings',
];

function isFullWidthSection(section: SectionId): boolean {
  return (
    section === 'inputAssembly' ||
    section === 'vertexInput' ||
    section === 'shaders' ||
    section === 'resourceBindings'
  );
}

function formatGpuNanoseconds(ns: number): string {
  if (ns >= 1_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  if (ns >= 1_000) return `${(ns / 1_000).toFixed(1)} us`;
  return `${Math.round(ns)} ns`;
}

interface KeyValueRow {
  readonly label: string;
  readonly value: string;
}

function extractDescriptorTopology(descriptor: unknown): string | undefined {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return undefined;
  const record = descriptor as Record<string, unknown>;
  if (typeof record.topology === 'string') return record.topology;
  const primitive = record.primitive;
  if (primitive && typeof primitive === 'object') {
    const primTopology = (primitive as Record<string, unknown>).topology;
    if (typeof primTopology === 'string') return primTopology;
  }
  return undefined;
}

const NUMERIC_DRAW_FIELDS = [
  ['vertexCount', 'vertexCount'],
  ['indexCount', 'indexCount'],
  ['instanceCount', 'instanceCount'],
  ['firstVertex', 'firstVertex'],
  ['firstIndex', 'firstIndex'],
  ['baseVertex', 'baseVertex'],
  ['firstInstance', 'firstInstance'],
  ['indirectOffset', 'indirectOffset'],
] as const;

function appendDrawCallRows(rows: KeyValueRow[], draw: Record<string, unknown>, t: Translate) {
  for (const [field, labelKey] of NUMERIC_DRAW_FIELDS) {
    if (typeof draw[field] === 'number')
      rows.push({ label: t(labelKey), value: String(draw[field]) });
  }
  if (typeof draw.indirectBufferHandleId === 'string') {
    rows.push({ label: t('indirectBuffer'), value: draw.indirectBufferHandleId });
  }
  if (typeof draw.workgroupCountX === 'number') {
    const y = typeof draw.workgroupCountY === 'number' ? draw.workgroupCountY : 1;
    const z = typeof draw.workgroupCountZ === 'number' ? draw.workgroupCountZ : 1;
    rows.push({ label: t('workgroups'), value: `${draw.workgroupCountX} × ${y} × ${z}` });
  }
}

function formatInputAssemblyRows(work: ViewerWork, t: Translate): readonly KeyValueRow[] {
  const rows: KeyValueRow[] = [{ label: t('drawKind'), value: work.kind }];
  const topology = extractDescriptorTopology(work.pipeline.descriptor);
  if (topology !== undefined) rows.push({ label: t('topology'), value: topology });
  const draw = work.drawCall as Record<string, unknown> | null;
  if (draw !== null && typeof draw === 'object') appendDrawCallRows(rows, draw, t);
  return rows;
}

function ReadyPipelineTiming({
  gpuTiming,
  passTiming,
  isolatePasses,
  measureGpuTiming,
  t,
}: {
  readonly gpuTiming: NonNullable<NonNullable<ReturnType<typeof useViewerContext>>['gpuTiming']>;
  readonly passTiming: { readonly gpuNanoseconds?: number | null } | undefined;
  readonly isolatePasses: boolean;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly t: Translate;
}) {
  const benchmark = gpuTiming.benchmark ?? null;
  const unionNs = benchmark?.base.frame.union.p50 ?? gpuTiming.timing?.totalGpuNanoseconds ?? null;
  const sumNs = benchmark?.base.frame.sum.p50 ?? null;
  const isIsolated = gpuTiming.isolate === true || benchmark?.isolate === true;
  const overlap =
    !isIsolated && sumNs !== null && unionNs !== null && hasTbdrPassOverlap(sumNs, unionNs);
  return (
    <>
      <span className="whitespace-nowrap">
        {passTiming?.gpuNanoseconds !== null && passTiming?.gpuNanoseconds !== undefined
          ? formatGpuNanoseconds(passTiming.gpuNanoseconds)
          : t('gpuTimingPassUnknown')}
      </span>
      {unionNs !== null && (
        <span className="whitespace-nowrap text-muted-foreground">
          (
          {benchmark !== null
            ? t('gpuTimingFrameUnion', { duration: formatGpuNanoseconds(unionNs) })
            : t('gpuTimingFrameTotal', { duration: formatGpuNanoseconds(unionNs) })}
          )
        </span>
      )}
      {overlap && (
        <span
          className="text-warning"
          title={t('tbdrOverlapWarning')}
          {...{ [tbdrOverlapAnchor()]: 'pipeline' }}
        >
          {t('tbdrOverlapWarning')}
        </span>
      )}
      {measureGpuTiming !== undefined && (
        <button
          type="button"
          className="forgeax-inline-action whitespace-nowrap shrink-0"
          data-forgeax-measure-gpu-timing="true"
          onClick={() => measureGpuTiming({ isolate: isolatePasses })}
        >
          {t('reMeasureGpuTiming')}
        </button>
      )}
    </>
  );
}

function PipelineGpuTimingCell({
  gpuTiming,
  passTiming,
  isolatePasses,
  measureGpuTiming,
  t,
}: {
  readonly gpuTiming: NonNullable<ReturnType<typeof useViewerContext>>['gpuTiming'] | undefined;
  readonly passTiming: { readonly gpuNanoseconds?: number | null } | undefined;
  readonly isolatePasses: boolean;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly t: Translate;
}) {
  if (gpuTiming?.status === 'ready') {
    return (
      <ReadyPipelineTiming
        gpuTiming={gpuTiming}
        passTiming={passTiming}
        isolatePasses={isolatePasses}
        measureGpuTiming={measureGpuTiming}
        t={t}
      />
    );
  }
  if (gpuTiming?.status === 'measuring') return <span>{t('measuringGpuTiming')}</span>;
  if (gpuTiming?.status === 'error') {
    return (
      <span className="text-muted-foreground">
        {t('gpuTimingFailed', { reason: gpuTiming.error ?? t('unavailable') })}
      </span>
    );
  }
  return (
    <>
      <span className="text-muted-foreground">
        {t(gpuTiming?.tapeHasTimestamps ? 'gpuTimingRecordedInTape' : 'gpuTimingNotRecorded')}
      </span>
      {measureGpuTiming !== undefined ? (
        <button
          type="button"
          className="forgeax-inline-action whitespace-nowrap shrink-0"
          data-forgeax-measure-gpu-timing="true"
          onClick={() => measureGpuTiming({ isolate: isolatePasses })}
        >
          {t('measureGpuTiming')}
        </button>
      ) : (
        <span className="text-muted-foreground">· {t('gpuTimingUnavailable')}</span>
      )}
    </>
  );
}

export function PipelineState(_props?: { readonly className?: string }) {
  const t = useViewerTranslation();
  const viewerContext = useViewerContext();
  const model = useViewModel();
  const openPanel = useOpenViewerPanel();
  const { selectedWorkIndex, selectResource } = useSelection();
  const works = model?.works ?? [];
  const work = works.find((candidate) => candidate.workIndex === selectedWorkIndex);
  const selected = work !== undefined;
  const openResource = (resourceId: string) => {
    if (model === null) return;
    const texture = resolveTextureResource(model, resourceId);
    if (texture !== undefined) {
      selectResource(texture.resourceId, undefined, { focus: true });
      openPanel('draw-call-viewer');
      return;
    }
    selectResource(resourceId, undefined, { focus: true });
    openPanel('resource-inspector');
  };
  const openInResourceInspector = (resourceId: string) => {
    if (model === null) return;
    selectResource(resourceId, undefined, { focus: true });
    openPanel('resource-inspector');
  };
  const gpuTiming = viewerContext?.gpuTiming;
  const measureGpuTiming = viewerContext?.measureGpuTiming;
  const isolatePasses = viewerContext?.isolatePasses ?? gpuTiming?.isolate ?? false;
  const shaderSectionRef = useRef<HTMLDivElement>(null);
  const passTiming =
    work === undefined
      ? undefined
      : gpuTiming?.timing?.passes.find((entry) => entry.passIndex === work.passIndex);

  return (
    <section
      className="forgeax-panel flex flex-col overflow-auto min-w-0"
      {...{ [pipelineStateAnchor()]: selected ? 'selected' : 'default' }}
    >
      {!selected || model === null ? (
        <EmptyState title={t('noWork')} description={t('selectPipeline')} />
      ) : (
        <div className="space-y-fx-12 p-fx-12 text-compact min-w-0">
          <div className="text-caption text-muted-foreground">
            {t('work', { index: work.workIndex })}
          </div>
          <div className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-fx-12 gap-y-fx-4 border-b border-border pb-fx-12">
            <span className="min-w-0 truncate text-muted-foreground">workIndex</span>
            <span className="min-w-0 truncate" data-forgeax-work-index={String(work.workIndex)}>
              {work.workIndex}
            </span>
            <span className="min-w-0 truncate text-muted-foreground">eventIndex</span>
            <span className="min-w-0 truncate">{work.eventIndex}</span>
            <span className="min-w-0 truncate text-muted-foreground">passIndex</span>
            <span className="min-w-0 truncate">{work.passIndex}</span>
            <span className="min-w-0 truncate text-muted-foreground">{t('method')}</span>
            <span className="min-w-0 break-words font-mono">{work.kind}</span>
            <span className="min-w-0 truncate text-muted-foreground">{t('gpuTiming')}</span>
            <span
              className="min-w-0 flex flex-wrap items-center gap-fx-6 font-mono text-caption"
              data-forgeax-gpu-timing={gpuTiming?.status ?? 'unavailable'}
            >
              <PipelineGpuTimingCell
                gpuTiming={gpuTiming}
                passTiming={passTiming}
                isolatePasses={isolatePasses}
                measureGpuTiming={measureGpuTiming}
                t={t}
              />
            </span>
          </div>
          <div className="grid grid-cols-2 gap-fx-6 min-w-0">
            {SECTION_DISPLAY_ORDER.map((section) => {
              const fullWidth = isFullWidthSection(section);
              return (
                <div
                  key={section}
                  className={
                    fullWidth
                      ? 'col-span-2 min-w-0 border-b border-border p-fx-8'
                      : 'min-w-0 border-b border-border p-fx-8'
                  }
                >
                  <div className="flex items-center justify-between gap-fx-8 text-caption font-medium text-foreground">
                    <span className="min-w-0 truncate">{t(section)}</span>
                    {section === 'shaders' && work.pipeline.shaders.length > 0 && (
                      <button
                        type="button"
                        className="forgeax-inline-action shrink-0 whitespace-nowrap"
                        onClick={() =>
                          shaderSectionRef.current?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'start',
                          })
                        }
                        {...{ [shaderJumpAnchor()]: '' }}
                      >
                        {t('shaderJump')}
                      </button>
                    )}
                    {section === 'resourceBindings' && work.bindings.length > 0 && (
                      <span className="shrink-0 whitespace-nowrap font-normal text-muted-foreground">
                        {t('bindingCount', { count: work.bindings.length })}
                      </span>
                    )}
                  </div>
                  <div
                    className={
                      section === 'inputAssembly'
                        ? 'mt-fx-4 min-w-0 text-muted-foreground'
                        : 'mt-fx-4 min-w-0 break-words text-muted-foreground'
                    }
                  >
                    {section === 'shaders' ? (
                      work.pipeline.shaders.length === 0 ? (
                        t('none')
                      ) : (
                        <ul className="space-y-fx-2 font-mono text-foreground">
                          {work.pipeline.shaders.map((shader) => {
                            const label = `${shader.stage}:${shader.entryPoint ?? '-'}`;
                            return (
                              <li
                                key={`${shader.stage}:${shader.moduleHandleId}`}
                                className="truncate"
                                title={label}
                              >
                                {label}
                              </li>
                            );
                          })}
                        </ul>
                      )
                    ) : section === 'resourceBindings' ? (
                      work.bindings.length === 0 ? (
                        t('none')
                      ) : (
                        <ul className="forgeax-binding-list" data-forgeax-binding-list="structured">
                          {work.bindings.map((binding) => {
                            const resourceId = binding.resourceId;
                            const texture =
                              resourceId === null
                                ? undefined
                                : resolveTextureResource(model, resourceId);
                            const primaryPanel = t(
                              texture === undefined ? 'resourceInspector' : 'drawCallViewer',
                            );
                            const rangeMeta = [
                              binding.bufferOffset === null
                                ? null
                                : t('bindingOffset', { offset: binding.bufferOffset }),
                              binding.bufferSize === null
                                ? null
                                : t('bindingSize', { size: binding.bufferSize }),
                              binding.dynamicOffset === null
                                ? null
                                : t('bindingDynamicOffset', { offset: binding.dynamicOffset }),
                            ]
                              .filter((item): item is string => item !== null)
                              .join(' · ');
                            return (
                              <li
                                key={`${binding.groupIndex}:${binding.binding}`}
                                className="forgeax-binding-row"
                                data-forgeax-binding={`${binding.groupIndex}:${binding.binding}`}
                              >
                                <button
                                  type="button"
                                  className="forgeax-resource-link forgeax-binding-primary"
                                  aria-label={t('openResource', {
                                    id: resourceId ?? t('unavailableResource'),
                                    panel: primaryPanel,
                                  })}
                                  title={t('openPanel', { panel: primaryPanel })}
                                  disabled={resourceId === null}
                                  onClick={() => {
                                    if (resourceId !== null) openResource(resourceId);
                                  }}
                                >
                                  <span className="forgeax-binding-slot font-mono">
                                    @group({binding.groupIndex}) @binding({binding.binding})
                                  </span>
                                  <span className="forgeax-binding-kind">
                                    {binding.resourceKind ?? t('unknown')}
                                  </span>
                                  <span className="font-mono text-foreground">
                                    {resourceId ?? t('noResource')}
                                  </span>
                                  <span className="font-mono text-caption text-muted-foreground">
                                    {binding.bindGroupId}
                                    {rangeMeta.length > 0 ? ` · ${rangeMeta}` : ''}
                                  </span>
                                </button>
                                {resourceId !== null && (
                                  <button
                                    type="button"
                                    className="forgeax-inline-action shrink-0"
                                    data-forgeax-binding-inspect={resourceId}
                                    aria-label={t('inspectInResourceInspector', {
                                      id: resourceId,
                                    })}
                                    title={t('openPanel', { panel: t('resourceInspector') })}
                                    onClick={() => openInResourceInspector(resourceId)}
                                  >
                                    {t('inspectorShort')}
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )
                    ) : section === 'vertexInput' ? (
                      t('vertexBuffers', {
                        count: work.vertexBuffers.length,
                        index:
                          work.indexBuffer === null
                            ? ''
                            : t('indexFormat', { format: work.indexBuffer.format }),
                      })
                    ) : section === 'inputAssembly' ? (
                      <dl className="forgeax-kv-grid" data-forgeax-input-assembly="structured">
                        {formatInputAssemblyRows(work, t).map((row) => (
                          <div key={row.label} className="forgeax-kv-item">
                            <dt className="text-caption text-muted-foreground">{row.label}</dt>
                            <dd className="font-mono text-foreground">{row.value}</dd>
                          </div>
                        ))}
                      </dl>
                    ) : section === 'rasterizer' ? (
                      (work.pipeline.kind ?? t('unavailable'))
                    ) : section === 'depthStencil' ? (
                      (work.attachments?.depthStencilViewHandleId ?? t('none'))
                    ) : (
                      t('captured')
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-fx-12 gap-y-fx-8 border-t border-border pt-fx-12">
            <span className="min-w-0 truncate text-muted-foreground">{t('pipeline')}</span>
            {work.pipeline.pipelineHandleId === undefined ? (
              <span className="min-w-0 truncate font-mono">{work.pipeline.status}</span>
            ) : (
              <button
                type="button"
                className="forgeax-resource-link min-w-0"
                aria-label={t('openResource', {
                  id: work.pipeline.pipelineHandleId,
                  panel: t('resourceInspector'),
                })}
                title={t('openPanel', { panel: t('resourceInspector') })}
                onClick={() => openResource(work.pipeline.pipelineHandleId as string)}
              >
                {work.pipeline.pipelineHandleId}
              </button>
            )}
            <div
              ref={shaderSectionRef}
              className="col-span-2 space-y-fx-8"
              {...{ [shaderSourceAnchor()]: '' }}
            >
              {work.pipeline.shaders.map((shader) => {
                const selection = selectedShaderPreview(model, work.workIndex, shader.stage);
                return (
                  <div key={shader.stage} className="border-t border-border py-fx-8">
                    <span className="font-mono break-words">
                      {shader.stage} {shader.moduleHandleId} {shader.entryPoint ?? '-'}
                    </span>
                    {selection === null ? (
                      <p className="text-muted-foreground">{t('shaderUnavailable')}</p>
                    ) : (
                      <CodeMirrorShader selection={selection} />
                    )}
                  </div>
                );
              })}
            </div>
            <details className="col-span-2 border-t border-border pt-fx-8">
              <summary className="cursor-pointer text-caption text-muted-foreground">
                {t('pipelineDescriptor')}
              </summary>
              <pre className="forgeax-code-block mt-fx-6 min-w-0" data-forgeax-pipeline-descriptor>
                {work.pipeline.descriptor === undefined
                  ? (work.pipeline.reason ?? t('unavailable'))
                  : JSON.stringify(work.pipeline.descriptor, null, 2)}
              </pre>
            </details>
            {work.vertexBuffers.map((buffer) => (
              <button
                type="button"
                key={buffer.slot}
                className="forgeax-resource-link col-span-2"
                aria-label={t('openResource', {
                  id: buffer.bufferHandleId,
                  panel: t('resourceInspector'),
                })}
                title={t('openPanel', { panel: t('resourceInspector') })}
                onClick={() => openResource(buffer.bufferHandleId)}
              >
                {t('vertexBufferDescription', {
                  slot: buffer.slot,
                  id: buffer.bufferHandleId,
                  offset: buffer.offset,
                  size: buffer.size ?? t('all'),
                })}
              </button>
            ))}
            {work.indexBuffer !== null && (
              <button
                type="button"
                className="forgeax-resource-link col-span-2"
                aria-label={t('openResource', {
                  id: work.indexBuffer.bufferHandleId,
                  panel: t('resourceInspector'),
                })}
                title={t('openPanel', { panel: t('resourceInspector') })}
                onClick={() => openResource(work.indexBuffer?.bufferHandleId as string)}
              >
                {t('indexBufferDescription', {
                  id: work.indexBuffer.bufferHandleId,
                  format: work.indexBuffer.format,
                  offset: work.indexBuffer.offset,
                  size: work.indexBuffer.size ?? t('all'),
                })}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
