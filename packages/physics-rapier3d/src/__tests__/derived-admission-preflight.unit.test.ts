import type {
  DerivedPhysicsAdmissionGuard,
  DerivedPhysicsAdmissionState,
} from '@forgeax/engine-physics';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { derivedAdmissionFixture as fixture } from './fixtures/derived-admission.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('derived-admission-preflight', () => {
  function first<T>(rows: readonly T[]): T {
    const value = rows[0];
    if (value === undefined) throw Error('missing fixture row');
    return value;
  }

  describe('pre-Native derived guarded admission', () => {
    it('rejects a velocity race using detached pre-mutation state', async () => {
      const { physics, prepareSingle, bodyTypeOf } = await fixture();
      let calls = 0,
        commits = 0;
      let saved: readonly DerivedPhysicsAdmissionState[] | undefined;
      try {
        const candidate = prepareSingle(1),
          old = physics.getDerivedPublication(1),
          shapes = physics.getDerivedShapes(1),
          count = physics.raw.colliders.len();
        physics
          .admitDerivedShapeCandidate(
            candidate,
            () => {
              commits++;
              return ok(undefined);
            },
            (states) => {
              calls++;
              saved = states;
              return states.every(
                (s) => s.bodyType === 'dynamic' && Math.hypot(...s.linearVelocity) < 0.08,
              );
            },
          )
          .unwrap();
        const motion = physics.getBodyMotion(1).unwrap();
        physics.setBodyMotion(1, { ...motion, linearVelocity: [4, 0, 0] }).unwrap();
        physics.step(1 / 60);
        expect(bodyTypeOf(1)).toBe('dynamic');
        expect(calls).toBe(1);
        expect(commits).toBe(0);
        expect(saved?.[0]?.linearVelocity).toEqual([4, 0, 0]);
        expect(saved?.[0]?.bodyType).toBe('dynamic');
        expect(physics.getBodyMotion(1).unwrap().linearVelocity[0]).toBe(4);
        expect(physics.getDerivedPublication(1)).toEqual(old);
        expect(physics.getDerivedShapes(1)).toEqual(shapes);
        expect(physics.raw.colliders.len()).toBe(count);
        expect(physics.getDerivedFailure(1)?.recovery).toBe('old-state-retained');
      } finally {
        physics.dispose();
      }
    });

    it('deep-freezes detached observations and fences managed writes, cancellation, dispose and step reentry', async () => {
      const { physics, prepareSingle, bodyTypeOf } = await fixture();
      let commits = 0;
      let saved: readonly DerivedPhysicsAdmissionState[] | undefined;
      try {
        const candidate = prepareSingle(1);
        physics
          .admitDerivedShapeCandidate(
            candidate,
            () => {
              commits++;
              expect(() => physics.getBodyMotion(1)).toThrow();
              return ok(undefined);
            },
            (states) => {
              saved = states;
              expect(states.map((s) => s.source)).toEqual([{ sourceKey: 'body:1', revision: 1 }]);
              expect(Object.isFrozen(states)).toBe(true);
              expect(Object.isFrozen(states[0]?.position)).toBe(true);
              expect(Object.isFrozen(states[0]?.source)).toBe(true);
              expect(() => physics.step(1 / 60)).toThrow(/reenter/);
              expect(() =>
                physics.setBodyMotion(1, { ...first(states), linearVelocity: [3, 0, 0] }),
              ).toThrow(/reenter/);
              expect(() => physics.cancelDerivedShapeCandidate(candidate)).toThrow(/reenter/);
              expect(() => physics.finalizeDerivedFixedStep()).toThrow(/reenter/);
              expect(() => physics.dispose()).toThrow();
              expect(physics.getDerivedAdmission()).toBeUndefined();
              return true;
            },
          )
          .unwrap();
        physics.step(1 / 60);
        expect(commits).toBe(1);
        expect(bodyTypeOf(1)).toBe('static');
        expect(saved?.[0]?.bodyType).toBe('dynamic');
      } finally {
        physics.dispose();
      }
    });

    it.each([
      'false',
      'throw',
      'async',
    ] as const)('rejects %s without executing the later paired commit or losing retry ownership', async (mode) => {
      const { physics, prepareSingle, bodyTypeOf } = await fixture();
      let commits = 0;
      try {
        const guard = (() => {
          if (mode === 'throw') throw Error('veto');
          if (mode === 'async') return Promise.reject(Error('async veto'));
          return false;
        }) as unknown as DerivedPhysicsAdmissionGuard;
        physics
          .admitDerivedShapeCandidate(
            prepareSingle(1),
            () => {
              commits++;
              return ok(undefined);
            },
            guard,
          )
          .unwrap();
        physics.step(1 / 60);
        await Promise.resolve();
        expect(commits).toBe(0);
        expect(bodyTypeOf(1)).toBe('dynamic');
        expect(physics.getDerivedRecoveryState()).toBe('ready');
        physics
          .admitDerivedShapeCandidate(
            prepareSingle(1),
            () => ok(undefined),
            () => true,
          )
          .unwrap();
        physics.step(1 / 60);
        expect(bodyTypeOf(1)).toBe('static');
      } finally {
        physics.dispose();
      }
    });

    it('does not run a cancelled guard and preserves the later paired rollback boundary', async () => {
      const { physics, prepareSingle, bodyTypeOf } = await fixture();
      let calls = 0;
      try {
        const cancelled = prepareSingle(1);
        physics
          .admitDerivedShapeCandidate(cancelled, undefined, () => {
            calls++;
            return true;
          })
          .unwrap();
        physics.cancelDerivedShapeCandidate(cancelled).unwrap();
        physics.step(1 / 60);
        expect(calls).toBe(0);
        physics
          .admitDerivedShapeCandidate(
            prepareSingle(1),
            () => err(Error('late actor/wake veto')),
            () => true,
          )
          .unwrap();
        physics.step(1 / 60);
        expect(bodyTypeOf(1)).toBe('dynamic');
        expect(physics.getDerivedRecoveryState()).toBe('ready');
      } finally {
        physics.dispose();
      }
    });
  });

  it('admits a local body policy without enumerating unrelated committed sources', async () => {
    const { physics, prepare, bodyTypeOf } = await fixture();
    const sources = (physics as unknown as { derivedBodySources: Map<number, unknown> })
      .derivedBodySources;
    const traversal = vi.spyOn(sources, Symbol.iterator);
    try {
      const candidates = prepare();
      physics.admitDerivedShapeCandidates(candidates).unwrap();
      physics.step(1 / 60);
      expect(bodyTypeOf(1)).toBe('static');
      expect(bodyTypeOf(2)).toBe('static');
      expect(traversal).not.toHaveBeenCalled();
    } finally {
      traversal.mockRestore();
      physics.dispose();
    }
  });

  it('preserves explicit Native sleep on a new body', async () => {
    const { physics } = await fixture();
    try {
      physics.ensureBody(
        3,
        {
          position: { x: 30, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        { type: 1, mass: 1, linearDamping: 0, angularDamping: 0, gravityScale: 0, ccdEnabled: 0 },
        undefined,
      );
      physics.raw.forEachRigidBody((body: { userData: unknown; sleep(): void }) => {
        if (body.userData === 3) body.sleep();
      });
      expect(physics.getBodyMotion(3).unwrap().sleeping).toBe(true);
      physics.step(1 / 60);
      expect(physics.getBodyMotion(3).unwrap().sleeping).toBe(true);
    } finally {
      physics.dispose();
    }
  });
});
