import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import type { BackendModuleLoaders, Physics3DSession } from '../backend/backend-adapter.ts';
import type { CaseCameraPose, CaseCheck, CaseResult, VerificationCaseId } from '../types.ts';

export interface ActiveVerificationCase {
  readonly id: VerificationCaseId;
  readonly title: string;
  readonly totalFrames: number;
  readonly keyframeTick: number;
  readonly camera: CaseCameraPose;
  readonly world: World;
  stepFrame(tickIndex: number): void;
  finish(durationMs: number): Promise<CaseResult>;
  dispose(): void;
}

export interface VerificationCaseDefinition {
  readonly id: VerificationCaseId;
  readonly title: string;
  readonly camera: CaseCameraPose;
  create(
    session: Physics3DSession,
    sharedAssets?: AssetRegistry,
    loaders?: BackendModuleLoaders,
  ): Promise<ActiveVerificationCase>;
}

export function check(
  name: string,
  passed: boolean,
  observed: string,
  expected: string,
): CaseCheck {
  return { name, passed, observed, expected };
}
