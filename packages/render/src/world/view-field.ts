import {
  type Component,
  defineComponent,
  defineSystem,
  type EntityHandle,
  type QueryDescriptor,
  type ScheduleToken,
  type SchemaOf,
  type ShapeOf,
  type SystemDescriptor,
  type SystemOrderReference,
  type SystemSet,
  type SystemToken,
  type World,
} from '@forgeax/engine-ecs';
import { releaseUnadoptedUniqueRef } from '@forgeax/engine-ecs/internal';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import type { Handle, Result } from '@forgeax/engine-types';

export type ViewStateComponent = Component<string, { readonly state: `unique<${string}>` }>;

/** Declare a per-view unique-ref state component (`{ state: 'unique<Name>' }`). */
export function defineViewStateComponent<const Name extends string>(
  name: Name,
): Component<Name, { readonly state: `unique<${Name}>` }> {
  return defineComponent(name, {
    state: `unique<${name}>`,
  }) as unknown as Component<Name, { readonly state: `unique<${Name}>` }>;
}

/** A synchronous stage consumes one row per view in presentation order. Unlisted
 * views (including the primary recorder) follow in their original query order. */
export class FrameViewList<T> {
  private readonly byEntity = new Map<EntityHandle, T>();
  private readonly ordered: T[] = [];

  add(entity: EntityHandle, value: T): void {
    this.byEntity.set(entity, value);
  }

  inOrder(views: readonly { readonly entity: EntityHandle }[]): readonly T[] {
    for (const view of views) {
      const value = this.byEntity.get(view.entity);
      if (value === undefined) continue;
      this.ordered.push(value);
      this.byEntity.delete(view.entity);
    }
    for (const value of this.byEntity.values()) this.ordered.push(value);
    return this.ordered;
  }

  clear(): void {
    this.byEntity.clear();
    this.ordered.length = 0;
  }
}

type ScalarSchema =
  | 'f32'
  | 'f64'
  | 'i8'
  | 'i16'
  | 'i32'
  | 'u8'
  | 'u16'
  | 'u32'
  | 'bool'
  | `unique<${string}>`
  | `shared<${string}>`
  | `asset<${string}>`;
type ScalarField<C extends Component> = {
  [K in keyof SchemaOf<C>]: SchemaOf<C>[K] extends ScalarSchema ? K : never;
}[keyof SchemaOf<C>] &
  string;

/** Read a live scalar/reference identity without materializing a component row. */
export function readViewField<C extends Component, F extends ScalarField<C>>(
  world: World,
  entity: EntityHandle,
  component: C,
  field: F,
): ShapeOf<SchemaOf<C>>[F] | undefined {
  const value = world[worldRead].getFieldValue(entity, component, field);
  if (value === undefined) return undefined;
  return (component.fields[field]?.type === 'bool' ? value !== 0 : value) as ShapeOf<
    SchemaOf<C>
  >[F];
}

/** Resolve an optional view product with one component lookup. Invalid managed handles keep the ECS error. */
export function readViewState<T>(
  world: World,
  entity: EntityHandle | undefined,
  component: ViewStateComponent,
): T | undefined {
  if (entity === undefined) return undefined;
  const handle = readViewField(world, entity, component, 'state');
  return handle === undefined ? undefined : world.resolveUniqueRef<T>(handle).unwrap();
}

/** Required query fields preserve an owning ECS error when their component is absent. */
export function requireViewField<C extends Component, F extends ScalarField<C>>(
  world: World,
  entity: EntityHandle,
  component: C,
  field: F,
): ShapeOf<SchemaOf<C>>[F] {
  const value = readViewField(world, entity, component, field);
  // Let the existing World API report stale entities or missing components.
  // Successful scalar reads never enter this component-materialization path.
  if (value === undefined)
    return world.get(entity, component).unwrap()[field] as ShapeOf<SchemaOf<C>>[F];
  return value;
}

/** Retain the ECS failure for a required managed component or stale handle. */
export function requireViewState<T>(
  world: World,
  entity: EntityHandle,
  component: ViewStateComponent,
): T {
  return world.resolveUniqueRef<T>(requireViewField(world, entity, component, 'state')).unwrap();
}

export function settleRenderRef<T, E>(
  world: World,
  handle: Handle<string, 'unique'>,
  result: Result<T, E>,
): T {
  if (!result.ok) releaseUnadoptedUniqueRef(world, handle).unwrap();
  return result.unwrap();
}

/** The producer owns the allocation until the ECS state field adopts it. */
export function attachViewState<T>(
  world: World,
  entity: EntityHandle,
  component: ViewStateComponent,
  value: T,
  tag = component.name,
  onRelease?: (payload: T) => void,
): void {
  const handle = world.allocUniqueRef(tag, value, onRelease);
  settleRenderRef(
    world,
    handle,
    world.addComponent(entity, { component, data: { state: handle } }),
  );
}
export type PendingViewStates<T> = { entity: EntityHandle; state: T }[];

export interface ViewFrameOutcome<T> {
  frame: number;
  outcome: T;
}

/** Replace a retained outcome in place, staging a structural attachment only on first use. */
export function publishViewOutcome<T>(
  pending: PendingViewStates<ViewFrameOutcome<T>> | undefined,
  entity: EntityHandle,
  state: ViewFrameOutcome<T> | undefined,
  frame: number,
  outcome: T,
): PendingViewStates<ViewFrameOutcome<T>> | undefined {
  if (state) {
    state.frame = frame;
    state.outcome = outcome;
  } else {
    pending ??= [];
    pending.push({ entity, state: { frame, outcome } });
  }
  return pending;
}

/** Structural writes must follow query iteration. Only first attachment needs staging storage. */
export function attachViewStates<T, const Name extends string>(
  world: World,
  component: Component<Name, { readonly state: `unique<${NoInfer<Name>}>` }>,
  pending: PendingViewStates<T> | undefined,
): void {
  if (pending === undefined) return;
  for (const { entity, state } of pending) attachViewState(world, entity, component, state);
}

/** Upsert a frame-stamped outcome on `entity` outside query iteration. */
export function upsertViewOutcome<T, const Name extends string>(
  world: World,
  entity: EntityHandle,
  component: Component<Name, { readonly state: `unique<${NoInfer<Name>}>` }>,
  frame: number,
  outcome: T,
): void {
  const existing = readViewState<ViewFrameOutcome<T>>(world, entity, component);
  if (existing === undefined) {
    attachViewState(world, entity, component, { frame, outcome });
    return;
  }
  existing.frame = frame;
  existing.outcome = outcome;
}

/** Sentinel returned by `registerViewOutcomeSystem` evaluators to leave the view untouched. */
export const SKIP_VIEW_OUTCOME: unique symbol = Symbol('skip-view-outcome');

/** Register a per-view outcome-producing system with deferred first-attachment staging. */
export function registerViewOutcomeSystem<T, const Name extends string>(
  world: World,
  config: {
    readonly schedule: ScheduleToken;
    readonly name: string;
    readonly set: SystemSet;
    readonly after?: readonly SystemOrderReference[];
    readonly guardIfPresent?: boolean;
    readonly read: readonly Component[];
    readonly optional?: readonly Component[];
    readonly component: Component<Name, { readonly state: `unique<${NoInfer<Name>}>` }>;
    readonly frameOf: (world: World) => number;
    readonly skipCurrent?: boolean;
    readonly evaluate: (
      world: World,
      entity: EntityHandle,
      frame: number,
      previous: ViewFrameOutcome<T> | undefined,
    ) => T | typeof SKIP_VIEW_OUTCOME;
  },
): void {
  if (config.guardIfPresent && world.hasSystem(config.schedule, config.set)) return;
  const query: QueryDescriptor = {
    read: config.read,
    optional: config.optional
      ? config.optional.includes(config.component)
        ? config.optional
        : [...config.optional, config.component]
      : [config.component],
  };
  world
    .addSystem(
      config.schedule,
      defineSystem({
        sets: [config.set],
        commands: 'none',
        name: config.name,
        ...(config.after ? { after: config.after } : {}),
        queries: [query],
        fn: (world, [rows]) => {
          const frame = config.frameOf(world);
          let first: PendingViewStates<ViewFrameOutcome<T>> | undefined;
          rows.forEach((row) => {
            const entity = row.entity;
            const previous = readViewState<ViewFrameOutcome<T>>(world, entity, config.component);
            if (config.skipCurrent && previous?.frame === frame) return;
            const outcome = config.evaluate(world, entity, frame, previous);
            if (outcome !== SKIP_VIEW_OUTCOME)
              first = publishViewOutcome(first, entity, previous, frame, outcome);
          });
          attachViewStates(world, config.component, first);
        },
      }),
    )
    .unwrap();
}

/** Register a simple no-commands system once (optionally guarded by `set`). */
export function addSimpleSystem<const Queries extends readonly QueryDescriptor[] = []>(
  world: World,
  schedule: ScheduleToken,
  spec: {
    readonly name: string;
    readonly set?: SystemSet;
    readonly after?: readonly SystemOrderReference[];
    readonly before?: readonly SystemOrderReference[];
    readonly queries?: Queries;
    readonly runIf?: () => boolean;
    readonly guardIfPresent?: boolean;
    readonly fn: SystemDescriptor<Queries>['fn'];
  },
): SystemToken | undefined {
  if (spec.guardIfPresent && spec.set && world.hasSystem(schedule, spec.set)) return undefined;
  const token = defineSystem({
    commands: 'none',
    name: spec.name,
    ...(spec.set ? { sets: [spec.set] } : {}),
    ...(spec.after ? { after: spec.after } : {}),
    ...(spec.before ? { before: spec.before } : {}),
    ...(spec.runIf ? { runIf: spec.runIf } : {}),
    queries: (spec.queries ?? []) as Queries,
    fn: spec.fn,
  });
  world.addSystem(schedule, token).unwrap();
  return token;
}

/** Register a per-entity system over one read/optional query. */
export function addViewEachSystem(
  world: World,
  schedule: ScheduleToken,
  spec: {
    readonly name: string;
    readonly set?: SystemSet;
    readonly after?: readonly SystemOrderReference[];
    readonly before?: readonly SystemOrderReference[];
    readonly read: readonly Component[];
    readonly optional?: readonly Component[];
    readonly runIf?: () => boolean;
    readonly guardIfPresent?: boolean;
    readonly each: (world: World, entity: EntityHandle) => void;
  },
): SystemToken | undefined {
  return addSimpleSystem(world, schedule, {
    ...spec,
    queries: [{ read: spec.read, ...(spec.optional ? { optional: spec.optional } : {}) }],
    fn: (w, [rows]) => {
      rows.forEach((row) => {
        spec.each(w, row.entity);
      });
    },
  });
}
