// The water part of `RenderInspection`: the submitted graph and the WaterInfo publication
// of a frame, as plain rows. `inspectWaterRenderCapabilities` of the water package reads them.

/** One WaterInfo descriptor a frame published for a body. */
export interface WaterInfoDescriptorInspection {
  readonly ownerKey: string;
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly outputGeneration: number;
  readonly zoneGuid: string;
  readonly zoneGeneration: number;
  readonly deviceGeneration: number;
  readonly frameGeneration: number;
  readonly targetName: string;
  readonly targetFormat: 'rgba16float' | 'rgba32float';
  readonly slice: number;
}

/** A source a body names that its WaterInfo row could not use this frame. */
export type WaterInfoSourceAvailability = Readonly<{
  bodyGuid: string;
  bodyGeneration: number;
  field: string;
  guid?: string;
}> &
  (
    | Readonly<{ kind: 'pending'; guid: string }>
    | Readonly<{
        kind: 'failed';
        failure: Readonly<{ code: string; expected: string; hint: string; detail?: unknown }>;
      }>
    | Readonly<{ kind: 'missing' }>
    | Readonly<{ kind: 'incompatible'; actualKind?: string }>
  );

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
  readonly rows: readonly WaterInfoDescriptorInspection[];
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
