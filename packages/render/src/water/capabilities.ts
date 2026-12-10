import type { RenderInspection } from '../render-contract.js';
import type {
  WaterInfoDescriptorRow,
  WaterInfoSourceAvailability,
} from './water-info-publication-work';

export interface WaterInfoPublicationInspection {
  readonly viewIdentity: string;
  readonly frameGeneration: number;
  readonly deviceGeneration: number;
  readonly graphResourceVersion: string;
  readonly targets: readonly Readonly<{
    targetName: string;
    targetFormat: 'rgba16float' | 'rgba32float';
    bank: 0 | 1;
    epoch: number;
    write: boolean;
    sourceDigest: string;
    contentFrameGeneration: number;
    width: number;
    height: number;
    layers: number;
    graphResourceVersion: string;
  }>[];
  readonly rows: readonly Omit<WaterInfoDescriptorRow, 'descriptor' | 'context'>[];
  readonly unavailable: readonly WaterInfoSourceAvailability[];
}

export interface WaterGraphResourceDescriptor {
  readonly kind: string;
  readonly format?: string;
  readonly usage?: number;
  readonly size?: unknown;
  readonly [key: string]: unknown;
}

export interface WaterGraphResourceInspection {
  readonly label: string;
  readonly origin?: string;
  readonly physicalAllocationKey?: string;
  readonly descriptor: WaterGraphResourceDescriptor;
}

export interface WaterGraphPassAccess {
  readonly resource: string;
  readonly usage: string;
}

export interface WaterGraphPassInspection {
  readonly name: string;
  readonly kind: string;
  readonly executionIndex: number;
  readonly dependencies?: readonly string[];
  readonly accesses: readonly WaterGraphPassAccess[];
}

export interface WaterFluidDescriptorInspection {
  readonly [key: string]: unknown;
}

export interface WaterRenderGraphInspection {
  readonly generation: number;
  readonly passes: readonly WaterGraphPassInspection[];
  readonly resources: readonly WaterGraphResourceInspection[];
  readonly shared?: Readonly<{
    frameId: number;
    deviceGeneration: number;
    graph: WaterRenderGraphInspection;
  }>;
  readonly waterInfo?: readonly WaterInfoPublicationInspection[];
  readonly fluidDescriptors?: readonly WaterFluidDescriptorInspection[];
}

/** Actual submitted graph composition, independent of RHI hardware facts. */
export function inspectWaterRenderCapabilities(inspection: RenderInspection) {
  const graph = inspection.waterGraph;
  const passes = graph?.passes.map((pass) => pass.name) ?? [];
  const pass = (name: string, owner = graph) =>
    owner?.passes.find((row) => row.name === name || row.name.endsWith(`/${name}`));
  const texture = (label: string, owner = graph) =>
    owner?.resources.find((row) => row.label === label && row.descriptor.kind === 'texture');
  const access = (name: string, label: string, usage: string, owner = graph) =>
    pass(name, owner)?.accesses.some((row) => row.resource === label && row.usage === usage) ===
    true;
  const edge = (
    producer: string,
    consumer: string,
    label: string,
    write: string,
    owner = graph,
  ) => {
    const from = pass(producer, owner),
      to = pass(consumer, owner);
    if (
      !from ||
      !to ||
      !texture(label, owner) ||
      !access(producer, label, write, owner) ||
      !access(consumer, label, 'sampled-read', owner)
    )
      return false;
    const pending = new Set(to.dependencies);
    for (const name of pending) {
      if (name === from.name) return from.executionIndex < to.executionIndex;
      for (const dependency of owner?.passes.find((row) => row.name === name)?.dependencies ?? [])
        pending.add(dependency);
    }
    return false;
  };
  const inspectWaterSurfaceSsr = (deferredGbuffer: boolean): boolean => {
    const inlineSsr =
      inspection.ssr?.status === 'admitted' &&
      inspection.ssr.lane === 'forward' &&
      ['hzb', 'water-hzb'].some(
        (label) =>
          edge(`${label}-seed`, 'water-slw-inner-color', label, 'storage-write') ||
          edge(`${label}-reduce-chain`, 'water-slw-inner-color', label, 'storage-write'),
      );
    if (inlineSsr) return true;
    const trace = pass('water-ssr-trace');
    const ssrOrigin =
      deferredGbuffer &&
      trace !== undefined &&
      edge('water-tile-classify', 'water-ssr-trace', 'water-tile-list', 'storage-write') &&
      edge('water-slw-inner-color', 'water-ssr-trace', 'hdrp-depth', 'depth-stencil-write');
    const ssrOutput =
      trace?.accesses.some(
        (write) =>
          write.usage === 'storage-write' &&
          edge(trace.name, 'water-reflection-composite', write.resource, write.usage),
      ) === true;
    return ssrOrigin && ssrOutput;
  };
  const inspectSurfacePasses = () => {
    const colorPass = pass('water-slw-inner-color');
    const compositePass = pass('water-reflection-composite');
    const writesDirectColor =
      colorPass?.accesses.some(
        (item) => item.usage === 'color-attachment' && item.resource !== 'water-slw-optics-hdr',
      ) === true;
    const tiledClassification = pass('water-tile-classify') !== undefined;
    const deferredGbuffer = compositePass !== undefined && writesDirectColor;
    const direct = compositePass === undefined && writesDirectColor;
    const singlePassDirect = deferredGbuffer || direct;
    const sceneCopy =
      singlePassDirect &&
      edge(
        'water-no-water-color-copy',
        'water-slw-inner-color',
        'water-no-water-color-hdr',
        'copy-dst',
      );
    const prepass =
      deferredGbuffer &&
      access('water-slw-inner-color', 'standard-scene-temporal', 'color-attachment');
    return {
      sceneCopy,
      optics: singlePassDirect,
      captureSky: singlePassDirect,
      prepass,
      visibility: singlePassDirect,
      tiledClassification,
      waterSurfaceSsr: inspectWaterSurfaceSsr(deferredGbuffer && tiledClassification),
    };
  };
  const {
    sceneCopy,
    optics,
    captureSky,
    prepass,
    visibility,
    tiledClassification,
    waterSurfaceSsr,
  } = inspectSurfacePasses();
  const shared = graph?.shared;
  const currentShared =
    shared?.frameId === inspection.frame.frameId &&
    shared.deviceGeneration === inspection.frame.deviceGeneration
      ? shared.graph
      : undefined;
  const materialConsumer = (row: WaterRenderGraphInspection['passes'][number]) =>
    row.kind === 'raster' && row.name.endsWith('water-slw-inner-color');
  const composedCompute = (needle: string) => {
    for (const owner of [graph, currentShared]) {
      if (owner === undefined) continue;
      const pending = owner.passes.filter(
        (row) => row.kind === 'compute' && row.name.includes(needle),
      );
      const visited = new Set<string>();
      for (const producer of pending) {
        if (visited.has(producer.name)) continue;
        visited.add(producer.name);
        for (const write of producer.accesses) {
          if (write.usage !== 'storage-write' && write.usage !== 'copy-dst') continue;
          const produced = texture(write.resource, owner);
          if (produced === undefined) continue;
          const imported =
            owner === currentShared ? texture(`shared:${write.resource}`) : undefined;
          const reachesImportedMaterial = (): boolean =>
            Boolean(
              imported?.origin === 'imported' &&
                JSON.stringify(produced.descriptor) === JSON.stringify(imported.descriptor) &&
                produced.physicalAllocationKey !== undefined &&
                produced.physicalAllocationKey === imported.physicalAllocationKey &&
                graph?.passes.some(
                  (consumer) =>
                    materialConsumer(consumer) &&
                    consumer.accesses.some(
                      (read) => read.resource === imported.label && read.usage === 'sampled-read',
                    ),
                ),
            );
          if (reachesImportedMaterial()) return true;
          for (const consumer of owner.passes) {
            if (!edge(producer.name, consumer.name, write.resource, write.usage, owner)) continue;
            if (owner === graph && materialConsumer(consumer)) return true;
            if (consumer.kind !== 'raster' && !visited.has(consumer.name)) pending.push(consumer);
          }
        }
      }
    }
    return false;
  };
  const inspectFluidComposition = (inspection: RenderInspection) => {
    const sharedFluid = shared?.graph.resources.find(
      (resource) => resource.label === 'water-fluid-material-fields',
    );
    const importedFluid = texture('shared:water-fluid-material-fields');
    const sharedAtlasFluid =
      shared?.frameId === inspection.frame.frameId &&
      shared.deviceGeneration === inspection.frame.deviceGeneration &&
      sharedFluid?.descriptor.kind === 'texture' &&
      importedFluid?.origin === 'imported' &&
      JSON.stringify(sharedFluid.descriptor) === JSON.stringify(importedFluid.descriptor) &&
      sharedFluid.physicalAllocationKey !== undefined &&
      sharedFluid.physicalAllocationKey === importedFluid.physicalAllocationKey &&
      shared.graph.passes.some(
        (producer) =>
          producer.kind === 'raster' &&
          producer.name.startsWith('water-fluid-atlas') &&
          producer.accesses.some(
            (write) => write.resource === sharedFluid.label && write.usage === 'color-attachment',
          ),
      ) &&
      access('water-slw-inner-color', importedFluid.label, 'sampled-read');
    const kernelFluidRaster =
      graph?.passes.some(
        (row) =>
          row.kind === 'raster' &&
          row.name.startsWith('water-fluid-pack-raster') &&
          row.accesses.some((write) => write.usage === 'color-attachment'),
      ) === true;
    const kernelFluidCompute =
      graph?.passes.some(
        (row) =>
          row.kind === 'compute' &&
          row.name.startsWith('kernel.water-fluid.') &&
          row.name.endsWith('.field') &&
          row.accesses.some((write) => write.usage === 'storage-write'),
      ) === true;
    const fluidSimulation = sharedAtlasFluid || kernelFluidRaster || kernelFluidCompute;
    const fluidExecutionMode = kernelFluidCompute
      ? ('compute' as const)
      : sharedAtlasFluid || kernelFluidRaster
        ? ('raster' as const)
        : ('disabled' as const);

    return { fluidSimulation, fluidExecutionMode };
  };
  const { fluidSimulation, fluidExecutionMode } = inspectFluidComposition(inspection);
  const gbuffer = pass('g-buffer'),
    lighting = pass('lighting');
  const deferred =
    gbuffer !== undefined &&
    lighting !== undefined &&
    gbuffer.accesses.filter(
      (row) => row.usage === 'color-attachment' && row.resource.startsWith('gbuffer-'),
    ).length >= 4 &&
    gbuffer.accesses
      .filter((row) => row.usage === 'color-attachment' && row.resource.startsWith('gbuffer-'))
      .every((row) => edge(gbuffer.name, lighting.name, row.resource, 'color-attachment'));
  const gpuMesh =
    graph?.passes.some((row) =>
      row.accesses.some(
        (read) => read.usage === 'indirect-read' && read.resource.includes('water-gpu-'),
      ),
    ) === true;
  const source = inspection.reflectionProbes.reflectionFallback;
  const inspectWaterInfoComposition = (inspection: RenderInspection) => {
    const infoReads =
      graph?.resources.filter(
        (resource) =>
          resource.origin === 'imported' &&
          resource.label.includes('water-info') &&
          graph.passes.some((row) =>
            row.accesses.some(
              (read) => read.resource === resource.label && read.usage === 'sampled-read',
            ),
          ),
      ) ?? [];
    const infoProducedShared =
      graph?.shared?.deviceGeneration === inspection.frame.deviceGeneration &&
      graph.shared.frameId === inspection.frame.frameId &&
      graph.shared.graph.passes.some(
        (row) =>
          row.kind === 'compute' &&
          row.name.includes('water-info-finalize-') &&
          row.accesses.some(
            (write) =>
              write.usage === 'storage-write' &&
              infoReads.some((resource) => resource.label === `shared:${write.resource}`),
          ),
      ) === true;
    const infoProducedRaster =
      graph?.passes.some(
        (row) =>
          row.kind === 'raster' &&
          row.name.includes('water-info-merge-raster') &&
          row.accesses.some((write) => write.usage === 'color-attachment'),
      ) === true;
    const infoProduced = infoProducedShared || infoProducedRaster;

    return { infoReads, infoProduced, infoProducedRaster };
  };
  const { infoReads, infoProduced, infoProducedRaster } = inspectWaterInfoComposition(inspection);
  const underwaterCopy = pass('underwater-scene-copy');
  const underwaterExecuted =
    underwaterCopy?.accesses.some(
      (write) =>
        write.usage === 'color-attachment' &&
        edge(
          underwaterCopy.name,
          'underwater-cooked-post-process',
          write.resource,
          'color-attachment',
        ),
    ) === true;
  return {
    version: 2 as const,
    deviceGeneration: inspection.frame.deviceGeneration,
    frameId: inspection.frame.frameId,
    ready: inspection.state === 'alive',
    noWaterSceneCopy: sceneCopy,
    singleLayerOptics: optics,
    waterSurfaceVisibility: visibility,
    waterSurfaceDepthNormalVelocity: prepass,
    waterSurfaceTiledClassification: tiledClassification,
    waterSurfaceSsr,
    captureSky,
    captureReflection: captureSky && source.source === 'probe' && source.state === 'active',
    skyReflection: captureSky && source.source === 'skylight' && source.state === 'active',
    underwater: {
      available: inspection.features.includes('water-underwater-post-process'),
      active: underwaterExecuted,
      execution: underwaterExecuted ? ('executed' as const) : ('inactive' as const),
    },
    waterInfo: {
      available: inspection.features.includes('water-info-producer'),
      active: infoReads.length > 0 || infoProducedRaster,
      execution: infoProduced
        ? ('produced' as const)
        : infoReads.length > 0
          ? ('retained' as const)
          : ('inactive' as const),
    },
    gpuMesh,
    // RenderInspection does not carry Runtime's accepted CPU Water mesh publication.
    cpuMesh: 'unavailable' as const,
    deferredLighting: deferred,
    fluidSimulation,
    fluidExecutionMode,
    advancedShallow: composedCompute('update-depth'),
    // Durable query-grid admission belongs to WaterSystem, outside graph inspection.
    riverBake: 'unavailable' as const,
    oceanFft: composedCompute('radix'),
    passes,
    graphAllocation: inspection.renderGraphGenerationAllocation ?? null,
    resourceClosure: inspection.waterGraph ?? null,
  };
}

export type WaterRenderCapabilities = ReturnType<typeof inspectWaterRenderCapabilities>;

interface KernelGraphInfoInput {
  readonly generation?: number;
  readonly passes: readonly Readonly<{
    readonly name: string;
    readonly kind: string;
    readonly index: number;
    readonly reads?: readonly string[];
    readonly writes?: readonly string[];
    readonly copyDestination?: string | undefined;
    readonly colorAttachments?: readonly Readonly<{ readonly target: string }>[];
    readonly depthAttachment?: Readonly<{ readonly target: string; readonly readOnly: boolean }>;
  }>[];
  readonly resources: readonly Readonly<{
    readonly name: string;
    readonly origin: string;
    readonly format: string;
    readonly width: number;
    readonly height: number;
    readonly derivedUsage: number;
    readonly firstPass?: number;
    readonly lastPass?: number;
  }>[];
  readonly dependencies?: readonly Readonly<{
    readonly kind?: string;
    readonly resource?: string;
    readonly fromPass: string;
    readonly toPass: string;
  }>[];
}

function pushUniqueAccess(accesses: WaterGraphPassAccess[], resource: string, usage: string): void {
  if (!accesses.some((entry) => entry.resource === resource && entry.usage === usage)) {
    accesses.push({ resource, usage });
  }
}

function writeUsageForPassKind(kind: string): string {
  if (kind === 'compute') return 'storage-write';
  if (kind === 'copy-texture') return 'copy-dst';
  return 'color-attachment';
}

function recordCompiledDependencyAccesses(
  graphInfo: KernelGraphInfoInput,
  accessByPass: Map<string, WaterGraphPassAccess[]>,
  passKindByName: Map<string, string>,
  depsByPass: Map<string, string[]>,
): void {
  for (const dep of graphInfo.dependencies ?? []) {
    const list = depsByPass.get(dep.toPass);
    if (list !== undefined) list.push(dep.fromPass);
    else depsByPass.set(dep.toPass, [dep.fromPass]);
    if (dep.kind !== 'RAW' || dep.resource === undefined) continue;
    const fromAccess = accessByPass.get(dep.fromPass);
    const toAccess = accessByPass.get(dep.toPass);
    const fromKind = passKindByName.get(dep.fromPass) ?? 'raster';
    if (fromAccess !== undefined) {
      const hasWrite = fromAccess.some(
        (entry) =>
          entry.resource === dep.resource &&
          (entry.usage === 'color-attachment' ||
            entry.usage === 'depth-stencil-write' ||
            entry.usage === 'storage-write' ||
            entry.usage === 'copy-dst'),
      );
      if (!hasWrite) {
        pushUniqueAccess(fromAccess, dep.resource, writeUsageForPassKind(fromKind));
      }
    }
    if (toAccess !== undefined) {
      pushUniqueAccess(toAccess, dep.resource, 'sampled-read');
    }
  }
}

/**
 * Derives a real `WaterRenderGraphInspection` directly from a compiled `KernelRenderGraph`
 * and optional `WaterInfoPublicationInspection` entries (never synthesized or mocked).
 */
export function inspectWaterGraphFromKernel(
  graphInfo: KernelGraphInfoInput,
  waterInfo: readonly WaterInfoPublicationInspection[] = [],
  fluidDescriptors?: readonly WaterFluidDescriptorInspection[],
): WaterRenderGraphInspection {
  const depsByPass = new Map<string, string[]>();
  const accessByPass = new Map<string, WaterGraphPassAccess[]>();
  const passKindByName = new Map<string, string>();
  const passByIndex = new Map<number, { name: string; kind: string }>();

  for (const pass of graphInfo.passes) {
    const accesses: WaterGraphPassAccess[] = [];
    for (const r of pass.reads ?? []) pushUniqueAccess(accesses, r, 'sampled-read');
    for (const w of pass.writes ?? []) {
      pushUniqueAccess(accesses, w, writeUsageForPassKind(pass.kind));
    }
    if (pass.copyDestination !== undefined) {
      pushUniqueAccess(accesses, pass.copyDestination, 'copy-dst');
    }
    for (const att of pass.colorAttachments ?? []) {
      pushUniqueAccess(accesses, att.target, 'color-attachment');
    }
    if (pass.depthAttachment !== undefined) {
      pushUniqueAccess(
        accesses,
        pass.depthAttachment.target,
        pass.depthAttachment.readOnly ? 'depth-stencil-read' : 'depth-stencil-write',
      );
    }
    accessByPass.set(pass.name, accesses);
    passKindByName.set(pass.name, pass.kind);
    passByIndex.set(pass.index, { name: pass.name, kind: pass.kind });
  }

  recordCompiledDependencyAccesses(graphInfo, accessByPass, passKindByName, depsByPass);

  for (const res of graphInfo.resources) {
    if ((res.derivedUsage & 0x08) === 0 || res.lastPass === undefined) continue;
    const owner = passByIndex.get(res.lastPass);
    if (owner?.kind !== 'compute') continue;
    const accesses = accessByPass.get(owner.name);
    if (accesses !== undefined && !accesses.some((entry) => entry.resource === res.name)) {
      pushUniqueAccess(accesses, res.name, 'storage-write');
    }
  }

  const passes: WaterGraphPassInspection[] = graphInfo.passes.map((pass) => {
    const deps = depsByPass.get(pass.name);
    return {
      name: pass.name,
      kind: pass.kind,
      executionIndex: pass.index,
      ...(deps === undefined ? {} : { dependencies: deps }),
      accesses: accessByPass.get(pass.name) ?? [],
    };
  });
  const resources: WaterGraphResourceInspection[] = graphInfo.resources.map((res) => ({
    label: res.name,
    origin: res.origin,
    descriptor: {
      kind: 'texture',
      format: res.format,
      usage: res.derivedUsage,
      size: { width: res.width, height: res.height },
    },
  }));
  return {
    generation: graphInfo.generation ?? 0,
    passes,
    resources,
    waterInfo,
    ...(fluidDescriptors === undefined ? {} : { fluidDescriptors }),
  };
}
