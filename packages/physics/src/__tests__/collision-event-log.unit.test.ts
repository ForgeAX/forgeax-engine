import { describe, expect, it } from 'vitest';
import { CollisionEventLog } from '../collision-event';

const started = (entityA: number, entityB: number) => ({
  type: 'started' as const,
  entityA,
  entityB,
});

describe('CollisionEventLog', () => {
  it('gives every reader each record once through its own cursor', () => {
    const log = new CollisionEventLog();
    log.beginStep(4);
    log.push(started(1, 2));
    log.push(started(1, 3));
    const first = log.after(0);
    expect(first.map((event) => event.sequence)).toEqual([1, 2]);
    // A second reader is unaffected by the first.
    expect(log.after(0)).toHaveLength(2);
    expect(log.after(1).map((event) => event.entityB)).toEqual([3]);
    expect(log.after(2)).toHaveLength(0);
    log.beginStep(4);
    log.push({ type: 'stopped', entityA: 1, entityB: 2 });
    expect(log.after(2)).toEqual([{ type: 'stopped', entityA: 1, entityB: 2, sequence: 3 }]);
  });

  it('returns one shared empty array while nothing is new', () => {
    const log = new CollisionEventLog();
    log.beginStep(4);
    log.push(started(1, 2));
    expect(log.after(1)).toBe(log.after(7));
    expect(Object.isFrozen(log.after(1))).toBe(true);
  });

  it('keeps the records of the retained steps and no more', () => {
    const log = new CollisionEventLog();
    for (let step = 0; step < 10_000; step++) {
      log.beginStep(4);
      log.push(started(step, step + 1));
      log.push({ type: 'stopped', entityA: step, entityB: step + 1 });
    }
    // The current step and the four before it.
    expect(log.after(0)).toHaveLength(10);
    expect(log.after(0)[0]?.entityA).toBe(9_995);
    expect(log.after(0).at(-1)?.sequence).toBe(20_000);
  });

  it('a reader that runs once per update of up to N steps misses nothing', () => {
    const log = new CollisionEventLog();
    const seenByReader: number[] = [];
    let cursor = 0;
    let pushed = 0;
    for (let update = 0; update < 200; update++) {
      const steps = update % 5; // 0..4 fixed steps this update, retention 4
      for (let step = 0; step < steps; step++) {
        log.beginStep(4);
        log.push(started(++pushed, 0));
      }
      for (const event of log.after(cursor)) {
        seenByReader.push(event.entityA);
        cursor = event.sequence;
      }
    }
    expect(seenByReader).toEqual(Array.from({ length: pushed }, (_, index) => index + 1));
  });

  it('withdraws records and keeps cursors valid', () => {
    const log = new CollisionEventLog();
    log.beginStep(4);
    for (let entity = 1; entity <= 5; entity++) log.push(started(entity, 9));
    log.remove((event) => event.entityA === 2 || event.entityA === 3);
    expect(log.after(0).map((event) => event.sequence)).toEqual([1, 4, 5]);
    expect(log.after(2).map((event) => event.sequence)).toEqual([4, 5]);
    expect(log.after(4).map((event) => event.sequence)).toEqual([5]);
  });

  it('drains for an owner that steps the world directly', () => {
    const log = new CollisionEventLog();
    for (let step = 0; step < 50; step++) {
      log.beginStep(Number.POSITIVE_INFINITY);
      log.push(started(step, 0));
    }
    expect(log.drain()).toHaveLength(50);
    expect(log.drain()).toHaveLength(0);
    log.push(started(7, 0));
    expect(log.drain().map((event) => event.entityA)).toEqual([7]);
    log.clear();
    expect(log.after(0)).toHaveLength(0);
  });
});
