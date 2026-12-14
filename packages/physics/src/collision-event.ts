/**
 * One change of the touching state of two entities' colliders, produced by a fixed step.
 * `CollidingEntities` holds who touches now; these records say when that changed.
 * Sensors report overlap the same way as solid contacts.
 */
export interface CollisionEventRecord {
  readonly type: 'started' | 'stopped';
  readonly entityA: number;
  readonly entityB: number;
  /** Increases by one per record of a physics world. Pass the last one seen to `collisionEvents`. */
  readonly sequence: number;
}

const NO_EVENTS: readonly never[] = Object.freeze([]);

/**
 * Started/stopped records of one physics world. A reader keeps the last
 * sequence it handled, so any number of systems in any schedule see every
 * record once. Records older than the retained steps are dropped.
 */
export class CollisionEventLog<E extends Omit<CollisionEventRecord, 'sequence'>> {
  private events: (E & CollisionEventRecord)[] = [];
  /** Step index of each retained record, parallel to `events`. */
  private steps: number[] = [];
  private step = 0;
  private sequence = 0;
  private drained = 0;

  push(event: E): void {
    this.sequence += 1;
    this.events.push({ ...event, sequence: this.sequence });
    this.steps.push(this.step);
  }

  /** Begin a fixed step, keeping the records of the previous `retainSteps` steps. */
  beginStep(retainSteps: number): void {
    this.step += 1;
    const oldest = this.step - retainSteps;
    let drop = 0;
    while (drop < this.steps.length && (this.steps[drop] as number) < oldest) drop += 1;
    if (drop === 0) return;
    this.events.splice(0, drop);
    this.steps.splice(0, drop);
  }

  /** Retained records with a sequence greater than `sequence`, oldest first. */
  after(sequence: number): readonly (E & CollisionEventRecord)[] {
    const events = this.events;
    if (events.length === 0 || sequence >= this.sequence) return NO_EVENTS;
    // Sequences increase; find the first unseen record.
    let low = 0;
    let high = events.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((events[middle] as CollisionEventRecord).sequence > sequence) high = middle;
      else low = middle + 1;
    }
    return low === 0 ? events : low === events.length ? NO_EVENTS : events.slice(low);
  }

  /** Drop retained records an owner has withdrawn, such as those of a retired shape. */
  remove(withdrawn: (event: E) => boolean): void {
    let kept = 0;
    for (let index = 0; index < this.events.length; index++) {
      const event = this.events[index] as E & CollisionEventRecord;
      if (withdrawn(event)) continue;
      this.events[kept] = event;
      this.steps[kept] = this.steps[index] as number;
      kept += 1;
    }
    this.events.length = kept;
    this.steps.length = kept;
  }

  /** Records pushed since the previous drain. For tools that own the world outright. */
  drain(): (E & CollisionEventRecord)[] {
    const events = [...this.after(this.drained)];
    this.drained = this.sequence;
    return events;
  }

  clear(): void {
    this.events = [];
    this.steps = [];
    this.drained = this.sequence;
  }
}
