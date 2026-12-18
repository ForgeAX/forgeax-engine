export type GeometrySourceIdentity = Readonly<
  Record<'entityKey' | 'primitiveSlot' | 'slotGeneration', number>
> &
  Readonly<Record<'meshHandle' | 'sourceRevision' | 'drawItemIndex', number>> &
  Readonly<Record<'materialSlot' | 'instanceOrdinal', number>> &
  ({ readonly [K in 'materialHandle' | 'materialPublicationId']?: number } & {
    readonly [K in 'meshGuid' | 'sourceKey']?: string;
  } & {
    readonly materialPublication?: {
      readonly source: string;
      readonly epoch: number;
      readonly revision: number;
      readonly sourceKey?: string;
    };
    readonly worldIdentity: string;
  });
export type GeometryGBufferProgram = Readonly<
  Record<'material' | 'pass' | 'programIdentity', string>
> &
  Readonly<Record<'artifactSourceSha256' | 'layoutIdentity' | 'fragmentEntry', string>> &
  Readonly<Record<'specializationKey' | 'receiptIdentity' | 'vertexEntry', string | null>> & {
    readonly scope: 'selected-gpu-driven-gbuffer-artifact';
    readonly receiptGeneration: number | null;
    readonly pipelineIdentity: number;
    readonly nativeShader: 'unobserved';
  };
export type GeometryCommandObservation = Readonly<
  Record<'level' | 'batchId' | 'indirectOffset' | 'count', number>
> &
  Readonly<Record<'instanceCount' | 'first' | 'baseVertex' | 'firstInstance', number>> &
  (Readonly<Record<'pass' | 'topology', string>> & {
    readonly phase: 'all' | 'early' | 'late';
    readonly indexOrVertexWork: number;
    readonly kind: 'indexed' | 'non-indexed';
    readonly gbufferProgram?: GeometryGBufferProgram;
    readonly gbufferProgramId?: number;
    readonly members: readonly GeometrySourceIdentity[];
  });
export type GeometryViewObservation = Readonly<
  Record<'occlusionEnabled' | 'occlusionHistoryValid', boolean>
> & {
  readonly occlusionCamera?: Readonly<Record<'near' | 'far' | 'footprintScale', number>> & {
    readonly viewProjection: readonly number[];
    readonly orthographic: boolean;
  };
  readonly scope: 'submitted-gpu-cull-view-constants';
  readonly depthPyramid: 'unobserved';
  readonly frustumPlanes: readonly number[];
};
export type GeometryObservation = Readonly<
  Record<'otherViews' | 'shadows' | 'cpuDraws' | 'featureDraws', 'unobserved'>
> &
  Readonly<Record<'frameId' | 'deviceGeneration' | 'commandCount', number>> & {
    readonly scope: 'primary-display-view-gpu-commands';
    readonly identityTables?: {
      readonly version: 1;
      readonly gbufferPrograms: readonly GeometryGBufferProgram[];
      readonly materialPublications: readonly NonNullable<
        GeometrySourceIdentity['materialPublication']
      >[];
    };
    readonly metadataEncoding?: Readonly<
      Record<'inlineBytes' | 'tableBytes' | 'limitBytes', number>
    > &
      Readonly<Record<'attemptedCommandCount' | 'attemptedMemberCount', number>> &
      Readonly<Record<'programIdentityCount', number>> & {
        readonly format: 'identity-tables-v1';
        readonly materialPublicationIdentityCount: number;
      };
    readonly commands: readonly GeometryCommandObservation[];
    readonly status: 'complete' | 'unavailable';
    readonly reason?: string;
    readonly viewKey?: string;
    readonly indexOrVertexWork: number;
    readonly graphGeneration?: number;
    readonly viewConstants?: GeometryViewObservation;
  };
