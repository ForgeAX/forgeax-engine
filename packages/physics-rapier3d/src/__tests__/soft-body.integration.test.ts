import { inspectPhysicsCapabilities } from '@forgeax/engine-physics';
import { expect, it } from 'vitest';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('soft-body', () => {
  it('exposes SoftBody cloth creation, particle readout and capability probe', async () => {
    const physics = createRapier3DPhysicsWorld(await loadRapier3D());
    try {
      expect(inspectPhysicsCapabilities(physics).softBody).toBe(true);
      expect(physics.createClothSoftBody).toBeTypeOf('function');
      if (!physics.createClothSoftBody) return;
      const created = physics.createClothSoftBody({
        origin: [0, 2, 0],
        du: [0.2, 0, 0],
        dv: [0, 0, 0.2],
        nu: 4,
        nv: 4,
        naturalFrequency: 30,
        dampingRatio: 0.2,
        particleMass: 0.05,
        pinnedParticles: [0, 1, 2, 3, 4],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(physics.getSoftBodyParticles).toBeTypeOf('function');
      if (!physics.getSoftBodyParticles) return;
      const particles = physics.getSoftBodyParticles(created.value);
      expect(particles.ok).toBe(true);
      if (!particles.ok) return;
      // Rapier SoftBodyDesc.cloth(nu, nv) uses nu×nv particles (not segment+1).
      expect(particles.value.count).toBe(4 * 4);
      expect(particles.value.positions.length).toBe(particles.value.count * 3);
      for (let i = 0; i < 30; i += 1) physics.step(1 / 60);
      const after = physics.getSoftBodyParticles(created.value);
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      // Pinned edge stays near origin height; free particles fall under gravity.
      expect(after.value.positions[1]).toBeCloseTo(2, 0);
      let moved = false;
      for (let i = 0; i < after.value.count; i += 1) {
        if (Math.abs((after.value.positions[i * 3 + 1] ?? 0) - 2) > 0.05) {
          moved = true;
          break;
        }
      }
      expect(moved).toBe(true);
      expect(physics.removeSoftBody).toBeTypeOf('function');
      if (!physics.removeSoftBody) return;
      expect(physics.removeSoftBody(created.value).ok).toBe(true);
      expect(physics.getSoftBodyParticles(created.value).ok).toBe(false);
    } finally {
      physics.dispose();
    }
  });
});
