import { defineComponent, type EntityHandle, type Query, type World } from '@forgeax/engine-ecs';
import type { ReflectionProbeFact } from '../reflection/projection';
import { sameValue } from '../same-value';
import { requireViewField, settleRenderRef } from './view-field';

/** A reflection probe in the Render World; its facts are the source probe's, keyed by source identity. */
export const RenderReflectionProbe = defineComponent('RenderReflectionProbe', {
  facts: 'unique<ReflectionProbeFact>',
});

/** The probes the Render World holds, in source order, and a revision that moves when they change. */
export interface ProbeRoster {
  readonly facts: readonly ReflectionProbeFact[];
  readonly revision: number;
}

const EMPTY: ProbeRoster = Object.freeze({ facts: Object.freeze([]), revision: 0 });

/**
 * Source-driven probe entities. {@link RenderProbes.adopt} turns a frame's probe
 * facts into one entity per probe (spawn, rewrite, despawn; a steady frame
 * writes nothing); {@link RenderProbes.rebuild} derives the sorted roster from
 * a query over those entities only after a write.
 */
export class RenderProbes {
  roster: ProbeRoster = EMPTY;
  private readonly declared = new Map<number, EntityHandle>();
  private adopted: readonly ReflectionProbeFact[] | undefined;
  private dirty = false;

  constructor(readonly world: World) {}

  adopt(source: readonly ReflectionProbeFact[]): void {
    if (source === this.adopted) return;
    this.adopted = undefined;
    const world = this.world;
    let last = -Infinity;
    let ordered = true;
    for (const fact of source) {
      const key = fact.entityKey;
      if (!(key > last)) ordered = false;
      last = key;
      const entity = this.declared.get(key);
      if (entity !== undefined && sameValue(this.factsOf(entity), fact)) continue;
      const handle = world.allocUniqueRef('ReflectionProbeFact', fact);
      const data = { facts: handle };
      if (entity === undefined) {
        const result = world.spawn({ component: RenderReflectionProbe, data });
        this.declared.set(key, settleRenderRef(world, handle, result));
      } else settleRenderRef(world, handle, world.set(entity, RenderReflectionProbe, data));
      this.dirty = true;
    }
    // Every unique input now exists, so equal cardinalities rule out a departed probe.
    if (!ordered || this.declared.size !== source.length) {
      const seen = new Set<number>();
      for (const fact of source) seen.add(fact.entityKey);
      for (const [key, entity] of this.declared) {
        if (seen.has(key)) continue;
        world.despawn(entity).unwrap();
        this.declared.delete(key);
        this.dirty = true;
      }
    }
    this.adopted = source;
  }

  /** Rebuild the sorted roster from the probe entities when an adoption wrote any. */
  rebuild(probes: Query): ProbeRoster {
    if (!this.dirty) return this.roster;
    const facts: ReflectionProbeFact[] = [];
    for (const row of probes) facts.push(this.factsOf(row.entity));
    facts.sort((a, b) => a.entityKey - b.entityKey);
    this.roster = Object.freeze({
      facts: Object.freeze(facts),
      revision: this.roster.revision + 1,
    });
    this.dirty = false;
    return this.roster;
  }

  private factsOf(entity: EntityHandle): ReflectionProbeFact {
    return this.world
      .resolveUniqueRef<ReflectionProbeFact>(
        requireViewField(this.world, entity, RenderReflectionProbe, 'facts'),
      )
      .unwrap();
  }
}

const OWNERS = new WeakMap<World, RenderProbes>();

/** The Render World's one probe owner. */
export function renderProbesOf(world: World): RenderProbes {
  let owner = OWNERS.get(world);
  if (owner === undefined) {
    owner = new RenderProbes(world);
    OWNERS.set(world, owner);
  }
  return owner;
}
