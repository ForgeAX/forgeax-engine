import { DirectionalLight, SpotLight, Vector3, Vector4 } from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import {
  clearPendingShadowUpdates,
  createCollectedThreeLights,
  type DirectShadowLightLike,
  evaluateDirectShadowUpdates,
  extractDirectLighting,
} from '../direct/direct-camera-env';

function projectPoint(vp: Float32Array, p: Vector3): Vector3 {
  const m = (i: number): number => vp[i] ?? 0;
  const x = m(0) * p.x + m(4) * p.y + m(8) * p.z + m(12);
  const y = m(1) * p.x + m(5) * p.y + m(9) * p.z + m(13);
  const z = m(2) * p.x + m(6) * p.y + m(10) * p.z + m(14);
  const w = m(3) * p.x + m(7) * p.y + m(11) * p.z + m(15);
  return new Vector3(x / w, y / w, z / w);
}

function makeDirectional(opts: {
  color: number;
  intensity: number;
  target: Vector3;
  sunDir: Vector3;
  dist: number;
  halfExtent: number;
  near: number;
  far: number;
  autoUpdate?: boolean;
  needsUpdate?: boolean;
  dynShadowOnly?: boolean;
}): DirectionalLight {
  const light = new DirectionalLight(opts.color, opts.intensity);
  light.castShadow = true;
  light.target.position.copy(opts.target);
  light.position.copy(opts.target).addScaledVector(opts.sunDir, opts.dist);
  const cam = light.shadow.camera;
  cam.left = -opts.halfExtent;
  cam.right = opts.halfExtent;
  cam.top = opts.halfExtent;
  cam.bottom = -opts.halfExtent;
  cam.near = opts.near;
  cam.far = opts.far;
  cam.updateProjectionMatrix();
  if (opts.autoUpdate !== undefined) light.shadow.autoUpdate = opts.autoUpdate;
  if (opts.needsUpdate !== undefined) light.shadow.needsUpdate = opts.needsUpdate;
  if (opts.dynShadowOnly === true) {
    (light.shadow as { _dynShadowOnly?: boolean })._dynShadowOnly = true;
  }
  light.updateMatrixWorld(true);
  light.target.updateMatrixWorld(true);
  return light;
}

describe('directional CSM shadowOnly cascade packing', () => {
  it('packs aligned larger shadowOnly far cascade onto primary sun while excluding dynamic-only smaller overlay', () => {
    const sunDir = new Vector3(0.718, 0.692, -0.079).normalize();
    const target = new Vector3(257.8, 0, 150.93);
    const sun = makeDirectional({
      color: 0xfff7ea,
      intensity: 52.9,
      target,
      sunDir,
      dist: 460,
      halfExtent: 52,
      near: 240,
      far: 640,
      autoUpdate: false,
      needsUpdate: false,
    });
    const farSun = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 560,
      halfExtent: 170,
      near: 10,
      far: 1250,
      autoUpdate: false,
      needsUpdate: false,
    });
    const dynSun = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 120,
      halfExtent: 24,
      near: 10,
      far: 260,
      autoUpdate: false,
      needsUpdate: true,
      dynShadowOnly: true,
    });
    const spot = new SpotLight(0xffffff, 4, 25, Math.PI / 4, 0.2);
    spot.castShadow = true;
    spot.position.set(258, 8, 140);
    spot.target.position.set(258, 0, 140);
    spot.updateMatrixWorld(true);
    spot.target.updateMatrixWorld(true);

    const camMask = (1 << 0) | (1 << 3);
    farSun.shadow.camera.layers.enable(2);
    const extracted = extractDirectLighting(
      {
        directional: [sun, farSun, dynSun],
        point: [],
        spot: [spot],
        hemisphere: [],
        ambient: [],
        rect: [],
      },
      true,
      undefined,
      undefined,
      false,
      camMask,
    );

    const primary = extracted.lights[0];
    expect(primary?.castShadow).toBe(true);
    expect(primary?.cascadeCount).toBe(2);
    expect(primary?.shadowCascadeSplits).toEqual([52, 170]);
    expect(primary?.shadowCascadeVps).toHaveLength(2);
    expect(primary?.shadowCascadePositions).toHaveLength(2);
    expect(primary?.shadowCascadeLayerMasks).toEqual([camMask, (1 << 0) | (1 << 2)]);
    expect(extracted.lights[1]?.castShadow).toBe(false);
    expect(extracted.lights[2]?.castShadow).toBe(false);

    // SpotLight shadow slot must start after the 2 directional cascades (1-based slot 3).
    const spotOut = extracted.lights[3];
    expect(spotOut?.kind).toBe('spot');
    expect(spotOut?.castShadow).toBe(true);
    expect(spotOut?.cascadeCount).toBe(3);

    // Point 60m north of target (lobby back wall) lies outside cascade 0 (±52m) and inside cascade 1 (±170m).
    const lobbyBack = new Vector3(258, 3, 90);
    const vp0 = primary?.shadowCascadeVps?.[0];
    const vp1 = primary?.shadowCascadeVps?.[1];
    expect(vp0).toBeInstanceOf(Float32Array);
    expect(vp1).toBeInstanceOf(Float32Array);
    if (vp0 !== undefined && vp1 !== undefined) {
      const ndc0 = projectPoint(vp0, lobbyBack);
      const ndc1 = projectPoint(vp1, lobbyBack);
      expect(Math.max(Math.abs(ndc0.x), Math.abs(ndc0.y))).toBeGreaterThan(1.0);
      expect(Math.max(Math.abs(ndc1.x), Math.abs(ndc1.y))).toBeLessThan(1.0);
      expect(ndc1.z).toBeGreaterThan(0);
      expect(ndc1.z).toBeLessThan(1);
    }

    // Verify zero-vector safety for Vector4 import parity.
    expect(new Vector4(0, 0, 0, 1).w).toBe(1);
  });

  it('sorts up to 4 aligned cascades ascending and skips misaligned or colored secondary lights', () => {
    const sunDir = new Vector3(0.4, 0.85, -0.33).normalize();
    const otherDir = new Vector3(-0.6, 0.7, 0.38).normalize();
    const target = new Vector3(0, 0, 0);

    const farA = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 400,
      halfExtent: 180,
      near: 10,
      far: 900,
    });
    const sun = makeDirectional({
      color: 0xffffff,
      intensity: 5,
      target,
      sunDir,
      dist: 200,
      halfExtent: 20,
      near: 10,
      far: 400,
    });
    const mid = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 250,
      halfExtent: 60,
      near: 10,
      far: 550,
    });
    const ultra = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 600,
      halfExtent: 400,
      near: 10,
      far: 1400,
    });
    const overflow = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 900,
      halfExtent: 800,
      near: 10,
      far: 2000,
    });
    const misaligned = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir: otherDir,
      dist: 300,
      halfExtent: 120,
      near: 10,
      far: 700,
    });
    const coloredRim = makeDirectional({
      color: 0x88aaff,
      intensity: 2,
      target,
      sunDir,
      dist: 300,
      halfExtent: 120,
      near: 10,
      far: 700,
    });

    // Place farA before sun to ensure non-shadowOnly sun is still picked as primary.
    const extracted = extractDirectLighting(
      {
        directional: [farA, sun, mid, ultra, overflow, misaligned, coloredRim],
        point: [],
        spot: [],
        hemisphere: [],
        ambient: [],
        rect: [],
      },
      true,
    );

    expect(extracted.lights[0]?.castShadow).toBe(false);
    const primary = extracted.lights[1];
    expect(primary?.castShadow).toBe(true);
    expect(primary?.cascadeCount).toBe(4);
    expect(primary?.shadowCascadeSplits).toEqual([20, 60, 180, 400]);
    expect(primary?.shadowCascadeVps).toHaveLength(4);
  });

  it('triggers shadow atlas refresh when packed far cascade or dynamic-only dynSun sets needsUpdate while ignoring unslotted static shadow-only lights', () => {
    const sunDir = new Vector3(0.7, 0.7, -0.1).normalize();
    const misalignedDir = new Vector3(-0.7, 0.7, 0.1).normalize();
    const target = new Vector3(10, 0, 10);
    const sun = makeDirectional({
      color: 0xfff6ea,
      intensity: 10,
      target,
      sunDir,
      dist: 400,
      halfExtent: 52,
      near: 100,
      far: 700,
      autoUpdate: false,
      needsUpdate: false,
    });
    const farSun = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 500,
      halfExtent: 170,
      near: 10,
      far: 1200,
      autoUpdate: false,
      needsUpdate: false,
    });
    const unslottedStatic = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir: misalignedDir,
      dist: 600,
      halfExtent: 260,
      near: 10,
      far: 1500,
      autoUpdate: false,
      needsUpdate: false,
    });
    const dynSun = makeDirectional({
      color: 0x000000,
      intensity: 1,
      target,
      sunDir,
      dist: 120,
      halfExtent: 24,
      near: 10,
      far: 260,
      autoUpdate: false,
      needsUpdate: false,
      dynShadowOnly: true,
    });

    const collected = createCollectedThreeLights();
    collected.directional.push(sun, farSun, unslottedStatic, dynSun);
    const pending: DirectShadowLightLike[] = [];

    // Non-dynamic unslotted shadow light setting needsUpdate=true must NOT force full-atlas re-render.
    unslottedStatic.shadow.needsUpdate = true;
    const unslottedOnly = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(unslottedOnly).toEqual({ skipShadowRender: true, forceRevisionBump: false });
    expect(pending).toEqual([unslottedStatic]);
    clearPendingShadowUpdates(pending);

    // Dynamic-only shadow overlay (dynSun) setting needsUpdate=true MUST refresh the atlas
    // so moving actors never freeze on stale pre-spawn static shadow frames.
    dynSun.shadow.needsUpdate = true;
    const dynDirty = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(dynDirty).toEqual({ skipShadowRender: false, forceRevisionBump: true });
    expect(pending).toEqual([dynSun]);

    // Packed farSun sets needsUpdate=true -> MUST refresh atlas and clear pending updates.
    farSun.shadow.needsUpdate = true;
    const farDirty = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(farDirty).toEqual({ skipShadowRender: false, forceRevisionBump: true });
    expect(pending).toEqual([farSun, dynSun]);
    clearPendingShadowUpdates(pending);
    expect(farSun.shadow.needsUpdate).toBe(false);
    expect(dynSun.shadow.needsUpdate).toBe(false);
  });
});
