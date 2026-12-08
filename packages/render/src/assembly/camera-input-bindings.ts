import type { World } from '@forgeax/engine-ecs';
import { err, ok, type Result, RhiError } from '@forgeax/engine-rhi';
import { sameInputViews } from '../gpu-driven/production-raster-inputs.js';
import {
  bindingPublication,
  type GpuViewInputPreparation,
} from '../gpu-driven/view-input-bindings';
import type { GpuScene, GpuSceneTableBindingTarget } from '../gpu-scene';
import type { GpuSceneInputPreparation } from '../gpu-scene-inputs';
import type { MaterialTableBindingPreparation } from '../record/material-bg-assembly-cache';
import { prepareShadowMaterialTableBindings } from '../record/shadow-material-table-bindings';
import type { SceneComposition } from '../scene/scene-composition';
import { renderSubmission } from '../world/render-world';
import type { ViewRecorderState } from '../world/view-output-systems';
import { recordContext } from '../world/view-record-context';
import type { ViewSettlementOwner } from '../world/view-settlement';

interface CameraInputHost {
  readonly world: World;
  readonly composition: SceneComposition;
  readonly primary: ViewSettlementOwner;
  recorders(): readonly ViewRecorderState[];
}

function stale(): RhiError {
  return RhiError.invalidDescriptor(
    'one current idle Renderer input handoff with unchanged camera owners and device scopes',
    'release the candidate and retry after camera, source or device changes settle',
  );
}

function ownerFacts(owner: ViewSettlementOwner, scene: GpuScene) {
  const context = recordContext(owner.internals);
  const production = owner.gpuDriven;
  return {
    owner,
    production,
    context,
    meshCache: owner.frameState.meshBindGroupCache,
    materialCache: owner.frameState.materialBgAssemblyCache,
    pipeline: context.getPipelineState(),
    scope: context.deviceScope,
    device: owner.internals.device,
    views: production.inputBindingViews(scene),
  };
}

type OwnerFacts = ReturnType<typeof ownerFacts>;

/** Address growth carries the current bytes at publish; only native view ownership constrains it. */
function sameAddressOwner(facts: OwnerFacts, scene: GpuScene): boolean {
  const context = recordContext(facts.owner.internals);
  return (
    context === facts.context &&
    context.deviceScope === facts.scope &&
    facts.scope.isAlive() &&
    facts.owner.internals.device === facts.device &&
    facts.owner.gpuDriven === facts.production &&
    sameInputViews(facts.views, facts.production.inputBindingViews(scene))
  );
}

/** Actual table and input view consumers own binding validity across display attachment changes. */
function sameOwner(facts: OwnerFacts, scene: GpuScene): boolean {
  return (
    sameAddressOwner(facts, scene) &&
    facts.context.getPipelineState() === facts.pipeline &&
    facts.owner.frameState.meshBindGroupCache === facts.meshCache &&
    facts.owner.frameState.materialBgAssemblyCache === facts.materialCache
  );
}

/** One transient handoff on CameraViews' existing owners; no persistent consumer registry. */
export class CameraInputBindings {
  private preparing = false;
  private cancellation = 0;
  private task: GpuViewInputPreparation | undefined;
  constructor(private host: CameraInputHost | undefined) {}

  /** Each View publishes monotone owner capacity before any Source Data is admitted. */
  *prepareAddressCapacity(
    scene: GpuScene,
    extent: number,
    current: () => boolean,
    capture?: (settle: () => Promise<Result<void, RhiError>>) => void,
  ): Generator<void> {
    const host = this.host,
      cancellation = this.cancellation;
    if (host === undefined || this.preparing || this.task !== undefined) throw stale();
    const records = [...host.recorders()];
    const facts = [
      ownerFacts(host.primary, scene),
      ...records.map((record) => ownerFacts(record.owner, scene)),
    ];
    const live = () => {
      if (
        this.host !== host ||
        this.cancellation !== cancellation ||
        !current() ||
        this.host !== host ||
        this.cancellation !== cancellation ||
        renderSubmission(host.world).open ||
        host.composition.gpuSceneResident !== scene
      )
        return false;
      const now = host.recorders();
      return (
        now.length === records.length &&
        now.every((record, index) => record === records[index] && !record.retired) &&
        facts.every((fact) => sameAddressOwner(fact, scene)) &&
        this.host === host &&
        this.cancellation === cancellation &&
        !renderSubmission(host.world).open &&
        host.composition.gpuSceneResident === scene
      );
    };
    const views = new Set(facts.flatMap((fact) => fact.views));
    capture?.(captureViewRetirement([...views]));
    for (const view of views) {
      if (!live()) throw stale();
      yield* view.prepareAddressCapacity(scene, extent, live);
    }
    if (!live() || [...views].some((view) => !view.coversAddressExtent(scene, extent)))
      throw stale();
  }

  prepare(
    scene: GpuScene,
    input: GpuSceneInputPreparation,
    tables?: GpuSceneTableBindingTarget,
  ): Result<GpuViewInputPreparation, RhiError> {
    const host = this.host;
    if (host === undefined || this.preparing || this.task !== undefined) return err(stale());
    const cancellation = this.cancellation;
    this.preparing = true;
    try {
      const result = prepareCameraInputs(
        host,
        scene,
        input,
        () => this.host === host && this.cancellation === cancellation,
        (task) => {
          if (this.task === task) this.task = undefined;
        },
        tables,
      );
      if (result.ok) this.task = result.value;
      return result;
    } finally {
      this.preparing = false;
    }
  }

  /** Borrow this original Camera maintenance lifetime; reset/disposal invalidate it. */
  captureCurrent(): () => boolean {
    const host = this.host,
      cancellation = this.cancellation;
    return () => host !== undefined && this.host === host && this.cancellation === cancellation;
  }

  cancel(): void {
    this.cancellation++;
    this.task?.release();
  }
  dispose(): void {
    this.host = undefined;
    this.cancel();
  }
}

function captureViewRetirement(views: OwnerFacts['views']): () => Promise<Result<void, RhiError>> {
  return async () => {
    const failures: unknown[] = [];
    for (const view of views) {
      const result = await view.settleRetirement();
      if (!result.ok) failures.push(result.error);
    }
    return failures.length === 0
      ? ok(undefined)
      : err(
          Object.assign(
            new RhiError({
              code: 'internal-error',
              expected: 'all captured Camera View retirements complete',
              hint: 'retain the Source cleanup cohort and original failures',
            }),
            {
              cause: new AggregateError(failures, 'Camera View address retirement failed'),
            },
          ),
        );
  };
}

/** Keep temporary coverage traversal outside the returned handoff's lexical scope. */
function inputAddressCoverage(
  scene: GpuScene,
  tables: GpuSceneTableBindingTarget | undefined,
  facts: readonly OwnerFacts[],
): boolean {
  const extent =
    tables === undefined ? scene.rowAddressExtent : scene.preparedAddressExtent(tables.preparation);
  return (
    extent !== undefined &&
    facts.every((fact) => fact.views.every((view) => view.coversAddressExtent(scene, extent)))
  );
}

function prepareCameraInputs(
  host: CameraInputHost,
  scene: GpuScene,
  input: GpuSceneInputPreparation,
  current: () => boolean,
  finished: (task: GpuViewInputPreparation) => void,
  tables?: GpuSceneTableBindingTarget,
): Result<GpuViewInputPreparation, RhiError> {
  const entry = host.composition.entry;
  const records = [...host.recorders()];
  const facts = [ownerFacts(host.primary, scene)];
  for (const record of records) facts.push(ownerFacts(record.owner, scene));
  const tasks: GpuViewInputPreparation[] = [];
  let closed = false;
  const scopeCurrent = () => {
    if (closed || !current() || closed || !scene.live) return false;
    if (
      renderSubmission(host.world).open ||
      host.composition.entry !== entry ||
      host.composition.gpuSceneResident !== scene
    )
      return false;
    const now = host.recorders();
    return (
      !closed &&
      now.length === records.length &&
      now.every((record, index) => record === records[index] && !record.retired) &&
      facts.every((fact) => sameOwner(fact, scene))
    );
  };
  const tableCurrent = () => tables === undefined || scene.capacityTargetCurrent(tables);
  const live = () =>
    scopeCurrent() &&
    scene.inputs.preparationIsCurrent(input) &&
    tableCurrent() &&
    tasks.every((task) => task.isCurrent()) &&
    scopeCurrent() &&
    tableCurrent();
  const api = bindingPublication(
    {
      isCurrent: live,
      publish: () => {
        let committedInput = false;
        try {
          if (
            !live() ||
            (tables !== undefined && !scene.canPublishCapacityTarget(tables, input)) ||
            closed
          )
            return err(stale());
          const committed = input.commitPrepared();
          if (!committed.ok) return committed;
          committedInput = true;
          // After numeric transfer a refusal faults the Scene, preserving one handoff owner.
          if (tables !== undefined) {
            const published = scene.publishCapacityTarget(tables);
            if (!published.ok) return scene.failBindingPublication(published);
          }
          for (const task of tasks) {
            const published = task.publish();
            if (!published.ok) return scene.failBindingPublication(published.error);
          }
          return ok(undefined);
        } catch (cause) {
          if (committedInput) return scene.failBindingPublication(cause);
          throw cause;
        }
      },
      release: () => {
        closed = true;
        for (const task of tasks) task.release();
        finished(api);
      },
    },
    stale,
  );
  let accepted = false;
  try {
    if (entry === undefined || !live()) return err(stale());
    if (!inputAddressCoverage(scene, tables, facts)) return err(stale());
    const prepared = new Set<OwnerFacts['production']>();
    for (const fact of facts) {
      if (!live()) return err(stale());
      if (fact.views.length === 0 || prepared.has(fact.production)) continue;
      let material: MaterialTableBindingPreparation | undefined;
      let transferred = false;
      try {
        const preparedMaterial =
          tables === undefined || tables.materialBuffer === scene.materialBuffer
            ? undefined
            : fact.materialCache.prepareTableBindings(fact.owner.internals, tables, scopeCurrent);
        if (preparedMaterial !== undefined && !preparedMaterial.ok) return preparedMaterial;
        material = preparedMaterial?.value;
        if (material !== undefined && tables !== undefined)
          material = prepareShadowMaterialTableBindings(
            material,
            fact.device,
            fact.owner.frameState.shadowMaterialBindGroups,
            tables,
            scopeCurrent,
          );
        const result = fact.production.prepareInputBindings(
          scene,
          input,
          scopeCurrent,
          tables,
          material,
        );
        if (!result.ok) return result;
        tasks.push(result.value);
        transferred = true;
        prepared.add(fact.production);
      } finally {
        if (!transferred) {
          material?.release();
        }
      }
      if (!live()) return err(stale());
    }
    accepted = true;
    return ok(api);
  } finally {
    if (!accepted) api.release();
  }
}
