/** One explicitly requested primary-view GPU command observation, never FPS or pixels. */
export interface GeometrySourceIdentity {
  readonly worldIdentity: string;
  readonly entityKey: number;
  readonly primitiveSlot: number;
  readonly slotGeneration: number;
  readonly meshHandle: number;
  /** Selected submesh snapshot, not a later registry/GUID lookup. Missing is unknown. */
  readonly materialHandle?: number;
  readonly materialPublication?: import('./render-contract').MaterialDrawObservation['publication'];
  /** Exact observation-local table entry when repeated metadata exceeds the inline budget. */
  readonly materialPublicationId?: number;
  readonly meshGuid?: string;
  readonly sourceKey?: string;
  /** Accepted publication revision, or local RenderScene slot generation; not a content hash. */
  readonly sourceRevision: number;
  /** Producer-owned source submesh identity, never a compact-array position. */
  readonly drawItemIndex: number;
  readonly materialSlot: number;
  readonly instanceOrdinal: number;
}
/** Selected GBuffer artifact and pipeline; not a native shader-module capture or per-draw GPU cost. */
export interface GeometryGBufferProgram {
  readonly scope: 'selected-gpu-driven-gbuffer-artifact';
  readonly material: string;
  readonly pass: string;
  /** Existing composer identity, not a cryptographic byte witness. */
  readonly programIdentity: string;
  /** SHA-256 of the selected artifact source, before backend transforms/constants. */
  readonly artifactSourceSha256: string;
  readonly specializationKey: string | null;
  readonly layoutIdentity: string;
  readonly receiptIdentity: string | null;
  readonly receiptGeneration: number | null;
  readonly vertexEntry: string | null;
  readonly fragmentEntry: string;
  /** Opaque RHI resource identity, scoped by the enclosing Renderer device generation. */
  readonly pipelineIdentity: number;
  readonly nativeShader: 'unobserved';
}
export interface GeometryCommandObservation {
  readonly pass: string;
  readonly phase: 'all' | 'early' | 'late';
  readonly level: number;
  readonly batchId: number;
  readonly indirectOffset: number;
  readonly kind: 'indexed' | 'non-indexed';
  readonly topology: string;
  /** Absent outside the explicitly captured GBuffer encode; never inferred from the label. */
  readonly gbufferProgram?: GeometryGBufferProgram;
  /** Exact observation-local table entry; mutually exclusive with the inline field. */
  readonly gbufferProgramId?: number;
  readonly count: number;
  readonly instanceCount: number;
  readonly first: number;
  readonly baseVertex: number;
  readonly firstInstance: number;
  readonly indexOrVertexWork: number;
  readonly members: readonly GeometrySourceIdentity[];
}
/** Copied from the submitted GPU cull uniform, rather than a later camera read. */
export interface GeometryViewObservation {
  readonly scope: 'submitted-gpu-cull-view-constants';
  readonly depthPyramid: 'unobserved';
  readonly frustumPlanes: readonly number[];
  readonly occlusionEnabled: boolean;
  readonly occlusionHistoryValid: boolean;
  readonly occlusionCamera?: {
    readonly viewProjection: readonly number[];
    readonly near: number;
    readonly far: number;
    readonly orthographic: boolean;
    readonly footprintScale: number;
  };
}
export type GeometryObservation = {
  readonly scope: 'primary-display-view-gpu-commands';
  readonly otherViews: 'unobserved';
  readonly shadows: 'unobserved';
  readonly cpuDraws: 'unobserved';
  readonly featureDraws: 'unobserved';
  readonly status: 'complete' | 'unavailable';
  readonly reason?: string;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration?: number;
  readonly viewKey?: string;
  readonly viewConstants?: GeometryViewObservation;
  /** Lossless optional encoding. Legacy small observations retain their inline fields. */
  readonly identityTables?: {
    readonly version: 1;
    readonly gbufferPrograms: readonly GeometryGBufferProgram[];
    readonly materialPublications: readonly NonNullable<
      GeometrySourceIdentity['materialPublication']
    >[];
  };
  /** Requested decode facts even on budget failure; unavailable command fields are not zero work. */
  readonly metadataEncoding?: {
    readonly format: 'identity-tables-v1';
    /** Serialized payload sizes exclude this small summary field. */
    readonly inlineBytes: number;
    readonly tableBytes: number;
    readonly limitBytes: number;
    readonly attemptedCommandCount: number;
    readonly attemptedMemberCount: number;
    readonly programIdentityCount: number;
    readonly materialPublicationIdentityCount: number;
  };
  readonly commands: readonly GeometryCommandObservation[];
  readonly commandCount: number;
  readonly indexOrVertexWork: number;
};
export const GEOMETRY_OBSERVATION_MAX_BYTES = 1024 * 1024;
