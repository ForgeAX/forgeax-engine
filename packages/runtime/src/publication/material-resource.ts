import { runtimeMaterialShaderId } from '@forgeax/engine-assets-runtime';
import {
  materialAlphaMask,
  type StandardSceneDataContributorProgramFact,
} from '@forgeax/engine-render/internal';
import { freezeJson, type MaterialPass } from '@forgeax/engine-types';
import type { DispatchEntry, MaterialSnapshot } from './render-scene-types';

const standardTransmissionValue = (m: {
  readonly paramSnapshot?: Readonly<Record<string, unknown>> | undefined;
}): number | undefined =>
  typeof m.paramSnapshot?.transmission === 'number' && m.paramSnapshot.transmission > 0
    ? m.paramSnapshot.transmission
    : undefined;
type MaterialProgramObservation = Readonly<Record<'publication' | 'selectedProgram', string>> & {
  readonly fact: StandardSceneDataContributorProgramFact;
  readonly candidates: readonly StandardSceneDataContributorProgramFact[];
  readonly identity: object | undefined;
};
type ProgramObservations = Map<MaterialPass, MaterialProgramObservation>;
export type MaterialDispatchPass = Omit<
  DispatchEntry,
  'entityIndex' | 'renderableIndex' | 'layer' | 'materialShaderId'
> & { readonly materialShaderId: string };
interface MaterialPassDeclaration {
  prepared?: readonly MaterialDispatchPass[];
}
type SnapshotEntry =
  | MaterialResource
  | {
      resource: MaterialResource | undefined;
      readonly valuesOwned: boolean;
      temporalDisplacement?: boolean;
      displacementRadius?: number;
      readonly programDataCaptured?: true;
      readonly rasterFlags?: number;
      programs?: ProgramObservations;
      dispatch?: MaterialPassDeclaration;
    };
const resources = new WeakMap<MaterialSnapshot, SnapshotEntry>();
export const MATERIAL_RASTER_ALPHA_MASK = 1;
function rasterFlags(snapshot: MaterialSnapshot): number {
  return (
    (materialAlphaMask(snapshot.paramSnapshot) ? MATERIAL_RASTER_ALPHA_MASK : 0) |
    (snapshot.transparent === true ? 2 : 0) |
    (standardTransmissionValue(snapshot) !== undefined ? 4 : 0)
  );
}
function snapshotMetadata(snapshot: MaterialSnapshot) {
  const entry = resources.get(snapshot);
  return entry === undefined || entry instanceof MaterialResource ? undefined : entry;
}
export function ownDetachedMaterialSnapshot(snapshot: MaterialSnapshot): MaterialSnapshot {
  for (const field of programFields) freezeProgramData(snapshot[field]);
  return recordOwnedMaterialSnapshot(snapshot);
}
function recordOwnedMaterialSnapshot(
  snapshot: MaterialSnapshot,
  programs: ProgramObservations = new Map(),
): MaterialSnapshot {
  const captured = Object.freeze(Object.assign(snapshot, { immutableValues: true as const }));
  resources.set(captured, {
    rasterFlags: rasterFlags(captured),
    resource: undefined,
    valuesOwned: true,
    programDataCaptured: true,
    programs,
  });
  return captured;
}
const programFields = [
  'passes',
  'materialContext',
  'materialProgramKeys',
  'materialProgramInputs',
  'materialPublication',
] as const;
function freezeProgramData(value: unknown): void {
  if (value !== null && typeof value === 'object') freezeJson(value);
}
function sameProgramSource(a: MaterialSnapshot, b: MaterialSnapshot): boolean {
  return (
    a.passes === b.passes &&
    a.materialContext === b.materialContext &&
    a.materialProgramKeys === b.materialProgramKeys &&
    a.materialPublication === b.materialPublication
  );
}
export class MaterialResource {
  #frameAddress?: number;
  static #nextFrameAddress = 1;
  static readonly #wrapperAddresses = new WeakMap<MaterialResource, number>();
  /** @internal Only material identities consume lanes in the Scene material directory. */
  static _frameAddress(resource: MaterialResource): number {
    if (#frameAddress in resource) {
      resource.#frameAddress ??= MaterialResource.#nextFrameAddress++;
      return resource.#frameAddress;
    }
    const wrappers = MaterialResource.#wrapperAddresses;
    let address = wrappers.get(resource);
    if (address === undefined) {
      address = MaterialResource.#nextFrameAddress++;
      wrappers.set(resource, address);
    }
    return address;
  }
  private current: MaterialSnapshot;
  private fixedValues: MaterialSnapshot | undefined;
  private fixedPrograms: ProgramObservations | undefined;
  static from(snapshot: MaterialSnapshot): MaterialResource {
    return materialResource(snapshot) ?? new MaterialResource(snapshot);
  }
  constructor(snapshot: MaterialSnapshot) {
    this.current = snapshot;
    this.fixedValues = this.recordSnapshot(snapshot, false) ? snapshot : undefined;
    this.fixedPrograms = this.programsFor(snapshot);
  }
  get snapshot(): MaterialSnapshot {
    return this.current;
  }
  ownsValues(snapshot: MaterialSnapshot): boolean {
    return this.fixedValues === snapshot;
  }
  withParameters(paramSnapshot: MaterialSnapshot['paramSnapshot']): MaterialResource {
    const { immutableValues: _immutableValues, ...snapshot } = this.current;
    snapshot.paramSnapshot = paramSnapshot;
    if (this.fixedPrograms !== undefined)
      resources.set(snapshot, {
        resource: undefined,
        valuesOwned: false,
        programs: this.fixedPrograms,
      });
    return new MaterialResource(snapshot);
  }
  adopt(snapshot: MaterialSnapshot): void {
    this.replace(snapshot, false);
  }
  adoptProgramSnapshot(snapshot: MaterialSnapshot, fixedProgramInputs = false): void {
    const programsOwned =
      this.fixedPrograms !== undefined &&
      sameProgramSource(this.current, snapshot) &&
      (this.current.materialProgramInputs === snapshot.materialProgramInputs || fixedProgramInputs);
    this.replace(snapshot, this.fixedValues === this.current, programsOwned);
  }
  private replace(snapshot: MaterialSnapshot, valuesOwned: boolean, programsOwned = false): void {
    this.current = snapshot;
    this.fixedValues = this.recordSnapshot(snapshot, valuesOwned) ? snapshot : undefined;
    const entry = resources.get(snapshot);
    if (programsOwned && entry !== undefined) {
      if (entry instanceof MaterialResource)
        resources.set(snapshot, {
          resource: this,
          valuesOwned: this.fixedValues === snapshot,
          programs: new Map(),
        });
      else entry.programs ??= new Map();
    }
    this.fixedPrograms = this.programsFor(snapshot);
  }
  private programsFor(snapshot: MaterialSnapshot): ProgramObservations | undefined {
    const entry = resources.get(snapshot);
    return entry instanceof MaterialResource ? undefined : entry?.programs;
  }
  programObservation(pass: MaterialPass): MaterialProgramObservation {
    const cached = this.fixedPrograms?.get(pass);
    if (cached !== undefined) return cached;
    const snapshot = this.current;
    const owner =
      this.fixedPrograms !== undefined && snapshot.passes.includes(pass)
        ? this.fixedPrograms
        : undefined;
    const fact = buildMaterialProgramFact(snapshot, pass);
    const observation = Object.freeze({
      fact,
      candidates: Object.freeze([fact]),
      publication: JSON.stringify([
        snapshot.materialPublication?.identity ?? null,
        snapshot.materialProgramKeys === undefined
          ? fact.authoredShaderId
          : fact.selectedProgramKey,
      ]),
      selectedProgram: JSON.stringify(fact.program ?? null),
      identity: owner,
    });
    owner?.set(pass, observation);
    return observation;
  }
  private recordSnapshot(snapshot: MaterialSnapshot, valuesOwned: boolean): boolean {
    const entry = snapshotMetadata(snapshot);
    if (entry !== undefined) {
      entry.resource = this;
      return entry.valuesOwned;
    }
    resources.set(snapshot, valuesOwned ? { resource: this, valuesOwned: true } : this);
    return valuesOwned;
  }
}
export function buildMaterialProgramFact(
  snapshot: MaterialSnapshot,
  pass: MaterialPass,
): StandardSceneDataContributorProgramFact {
  const authoredShaderId = runtimeMaterialShaderId(pass.program.module, pass.name);
  const selectedProgramKey = snapshot.materialProgramKeys?.[pass.name];
  const program = snapshot.materialPublication?.programs.find((entry) => entry.pass === pass.name);
  return Object.freeze({
    pass: pass.name,
    authoredModule: pass.program.module,
    authoredShaderId,
    selectedProgramKey,
    registryLookupKey: selectedProgramKey ?? authoredShaderId,
    fragmentEntryPoints: Object.freeze(
      (
        (
          snapshot.materialProgramInputs as
            | Readonly<
                Record<
                  string,
                  {
                    readonly entryPoints?: readonly {
                      readonly stage: string;
                      readonly name: string;
                    }[];
                  }
                >
              >
            | undefined
        )?.[pass.name]?.entryPoints ?? []
      )
        .filter((entry) => entry.stage === 'fragment')
        .map((entry) => entry.name),
    ),
    publicationIdentity: snapshot.materialPublication?.identity,
    program:
      program === undefined
        ? undefined
        : Object.freeze({
            context: program.context,
            address: program.address,
            specializationKey: program.specializationKey,
            artifactHash: program.artifactHash,
          }),
  });
}
export function materialResource(snapshot: MaterialSnapshot): MaterialResource | undefined {
  const entry = resources.get(snapshot);
  return entry instanceof MaterialResource ? entry : entry?.resource;
}
export function runtimeMaterialShaderIdForMaterial(
  passes: readonly MaterialPass[],
  programs: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const pass =
    passes.find(
      (pass) =>
        !/shadow|depth/i.test(
          String(
            (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
          ),
        ),
    ) ?? passes[0];
  if (pass === undefined) return undefined;
  return programs === undefined
    ? runtimeMaterialShaderId(pass.program.module, pass.name)
    : programs[pass.name];
}
