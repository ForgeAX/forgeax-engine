import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import type { StaticPhysicsGroup } from '@forgeax/engine-physics';
import {
  isObsoleteSourceViewFailure,
  type SourceViewPreparation,
} from '@forgeax/engine-render/internal';
import type { SceneRosterParticipation } from '@forgeax/engine-scene/internal';
import { err, ok, type Result } from '@forgeax/engine-types';
import { getPhysicsDomainHooks } from '@forgeax/engine-types/internal/domain-hooks';
import type {
  CandidateRenderHost,
  CandidateRenderSource,
  LevelRenderSelection,
} from './candidate-render-source';

/** One candidate's actual domain owners. App alone admits participation at a legal boundary. */
export class CandidateDomains {
  private physics: StaticPhysicsGroup | undefined;
  private native: SourceViewPreparation | undefined;
  private wait: Promise<void> | undefined;
  private waitFailure: { readonly cause: unknown } | undefined;
  private closing = false;
  private refreshViews = false;
  constructor(
    private readonly options: {
      readonly world: World;
      readonly members: readonly EntityHandle[];
      readonly effectiveMembers: readonly EntityHandle[];
      readonly source: SceneRosterParticipation;
      readonly render: CandidateRenderSource;
      readonly host: CandidateRenderHost;
      readonly prepareViews: (current: () => boolean) => SourceViewPreparation;
      readonly physics: unknown;
      readonly current: () => boolean;
      readonly stopped: (() => boolean) | undefined;
    },
  ) {}
  get pending(): Promise<void> | undefined {
    return this.wait;
  }
  private awaitWork(work: Promise<unknown>): void {
    const wait = work
      .then(
        () => {},
        (cause) => {
          this.waitFailure = { cause };
        },
      )
      .finally(() => {
        if (this.wait === wait) this.wait = undefined;
      });
    this.wait = wait;
  }
  private checkWait(): void {
    if (this.waitFailure !== undefined) throw this.waitFailure.cause;
  }
  *prepare(): Generator<void> {
    const { world, members, effectiveMembers, source, host, physics, current } = this.options;
    const effective = new Set(effectiveMembers);
    const physicsHooks = getPhysicsDomainHooks();
    const collider =
      physicsHooks === undefined
        ? undefined
        : ((world.components.resolve(physicsHooks.colliderName) ??
            physicsHooks.components.find(
              (c) => (c as Component).name === physicsHooks.colliderName,
            )) as Component | undefined);
    const colliders =
      collider === undefined
        ? []
        : members.filter((entity) => world.hasComponent(entity, collider));
    if (colliders.length > 0 && physicsHooks !== undefined) {
      this.physics = (
        physicsHooks.beginStaticPhysicsGroup(
          physics,
          world,
          colliders.map((entity) => ({ entity, participates: effective.has(entity) })),
          () =>
            current() && host.current()
              ? source.capture().ok
                ? ok(undefined)
                : sourceFailure()
              : sourceFailure(),
          effectiveMembers.length,
        ) as Result<StaticPhysicsGroup, unknown>
      ).unwrap();
      while (this.physics.prepareStep().unwrap().phase !== 'prepared') yield;
    }
    yield* this.prepareNative();
  }
  private *prepareNative(): Generator<void> {
    const { render, current, prepareViews } = this.options;
    if (!render.hasRasterRows) return;
    for (;;) {
      const native = prepareViews(() => !this.closing && current() && render.isCurrent());
      this.native = native;
      try {
        for (;;) {
          this.checkWait();
          if (this.wait !== undefined) {
            yield;
            continue;
          }
          const next = native.next();
          if (next.done) break;
          if (next.value instanceof Promise) this.awaitWork(next.value);
          yield;
        }
        if (!this.isCurrent()) throw Error('the complete prepared Level demand changed');
        return;
      } catch (cause) {
        if (!isObsoleteSourceViewFailure(native, cause)) throw cause;
        yield* this.retireNative();
      }
    }
  }
  private *retireNative(): Generator<void> {
    const native = this.native;
    if (native === undefined) return;
    this.waitFailure = undefined;
    this.awaitWork(native.retire().then((result) => result.unwrap()));
    while (this.wait !== undefined) yield;
    this.checkWait();
    this.native = undefined;
  }
  invalidateViews(): void {
    this.refreshViews = true;
  }
  *reprepare(): Generator<void> {
    if (!this.canReprepare()) throw Error('a changed Level source requires a new candidate');
    // An earlier attempt may have been left mid-wait when participation changed.
    while (this.wait !== undefined) yield;
    yield* this.retireNative();
    this.refreshViews = false;
    yield* this.prepareNative();
  }
  viewsCurrent(): boolean {
    return (
      !this.refreshViews &&
      (!this.options.render.hasRasterRows || this.native?.isCurrent() === true)
    );
  }
  canReprepare(): boolean {
    return (
      !this.closing &&
      this.options.current() &&
      this.options.host.current() &&
      this.options.source.capture().ok &&
      this.options.render.isCurrent() &&
      (this.physics === undefined || this.physics.isCurrent())
    );
  }
  isCurrent(): boolean {
    return this.canReprepare() && this.viewsCurrent();
  }
  /** Only the App fixed-boundary or stopped-owner path calls this synchronous operation. */
  accept(active: boolean, publishSelection: boolean): void | Promise<LevelRenderSelection> {
    const { render, host } = this.options;
    this.checkWait();
    if (this.closing || (active && !this.isCurrent()))
      throw Error('Level participation requires current complete domain owners');
    this.changeSource(active);
    // The native/source callback may have partial effects on failure. Its owner retains them.
    if (publishSelection && host.current()) return render.setActive(active).unwrap();
  }
  private changeSource(active: boolean): void {
    const { source, render } = this.options;
    const previous = source.capture().unwrap();
    const acceptSource = () => {
      const next = source.setActive(active, previous);
      return next.ok ? render.acceptSource(next.value) : next;
    };
    if (this.physics === undefined) acceptSource().unwrap();
    else this.physics.accept(active, acceptSource).unwrap();
  }

  get collisionAccepted(): boolean {
    return this.physics?.inspect().participation === 'active';
  }

  /**
   * Static collision switches with the source inside the same fixed boundary, so a Level with
   * colliders exchanges like one without, and so does a Level that holds colliders alone.
   */
  get canExchangeVisual(): boolean {
    return this.isCurrent();
  }

  restoreVisualSource(active: boolean): void {
    this.changeSource(active);
  }

  get canRetireStopped(): boolean {
    return (
      this.options.stopped?.() === true &&
      (this.physics === undefined || this.physics.inspect().phase === 'closed')
    );
  }
  get needsStop(): boolean {
    return (
      this.options.source.inspect().participation !== 'inactive' ||
      (this.physics !== undefined && this.physics.inspect().participation !== 'inactive')
    );
  }
  *retire(): Generator<void> {
    this.closing = true;
    const failures: unknown[] = [];
    while (this.wait !== undefined) yield;
    if (this.native !== undefined) {
      this.waitFailure = undefined;
      this.awaitWork(this.native.retire().then((result) => result.unwrap()));
      while (this.wait !== undefined) yield;
      try {
        this.checkWait();
        this.native = undefined;
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (this.physics !== undefined) {
      try {
        while (
          this.physics.inspect().phase !== 'closed' &&
          this.physics.retireStep().unwrap().phase !== 'retired'
        )
          yield;
        this.physics = undefined;
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, 'Level domain retirement remains unconfirmed');
  }
}

function sourceFailure(): Result<void, Error> {
  return err(Error('fixed Level source changed'));
}
