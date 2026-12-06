import type { WaterBakedQueryLineage, WaterFoamMaterialInput } from '@forgeax/engine-water';

export interface WaterFoamDrawInspection {
  readonly inputs: WaterFoamMaterialInput;
  /** Actual reflected consumer; author switch presence alone is not draw proof. */
  readonly foamRtConsumer: boolean;
  readonly bakedSource:
    | Readonly<{ status: 'disabled' }>
    | Readonly<{
        status: 'provenance-unavailable';
        reason:
          | 'submission-not-accepted'
          | 'view-identity-missing'
          | 'view-mismatch'
          | 'frame-mismatch'
          | 'device-generation-mismatch'
          | 'graph-generation-mismatch'
          | 'draw-identity-missing'
          | 'material-identity-missing'
          | 'draw-receipt-missing'
          | 'ambiguous-draw-match'
          | 'snapshot-too-large'
          | 'world-identity-mismatch'
          | 'source-identity-incomplete'
          | 'source-lineage-unavailable';
      }>
    | Readonly<{
        status: 'provenance-available';
        drawKey: string;
        materialIdentity: Readonly<{
          materialGuid: string;
          publicationGeneration: number;
          specializationKey: string;
          artifactHash: string;
          programKey: string;
        }>;
        sourceBodyIndices: readonly number[];
        programIdentity: Readonly<{
          pass: string;
          context: import('@forgeax/engine-pack').MaterialCookProgramContext;
          address: 'direct';
          specializationKey: string;
          artifactHash: string;
        }>;
        sources: readonly Readonly<{
          bodyIndex: number;
          bodyGuid: string;
          worldIdentity: string;
          bodyGeneration: number;
          zoneGeneration: number;
          descriptorRange: readonly [number, number];
          sampleRange: readonly [number, number];
          binding: unknown;
          lineage: WaterBakedQueryLineage;
        }>[];
      }>;
  readonly foamRt: Readonly<{
    mode: 'no-simulation' | 'produced' | 'unavailable';
    target: 'water-foam-simulation' | 'water-fluid-foam-final';
    graphGeneration: number;
    initialized: boolean;
    clear: readonly [0, 0, 0, 1];
  }>;
}
