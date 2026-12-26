import { describe, expect, it } from 'vitest';
import {
  buildDockedBoatMeshes,
  buildSkiffHull,
  buildCockpitWaterMesh,
  DOCKED_BOAT_PARTS,
  hullOuterHalfWidthAt,
  SKIFF,
} from '../geometry/boat-hull.ts';
import { cookBoatCushionNormal, cookBoatDeckTeakAlbedo, cookBoatDeckTeakNormal, cookBoatHullWaterProfile } from '../materials/boat-textures.ts';
import { GameConfig } from '../shared/game-config.ts';
import { sampleBoatWaveMotion, sampleOceanSurface } from '../shared/ocean-waves.ts';
import { boatWaterFrame } from '../shared/boat-water-frame.ts';
import { add, axisX, mul, multiply, pose, rotate, sub, type V3 } from '../fp/fishing-pose.ts';
import { BoatOvertopping, cockpitDrain, gunwaleInflow } from '../shared/boat-overtopping.ts';

function inspectMesh(mesh: ReturnType<typeof buildSkiffHull>) {
  const pos = mesh.attributes.position as Float32Array;
  const nor = mesh.attributes.normal as Float32Array;
  const idx = mesh.indices as Uint16Array | Uint32Array;
  let minY = Infinity;
  let maxY = -Infinity;
  let badNormals = 0;
  let nonFinite = 0;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!, y = pos[i + 1]!, z = pos[i + 2]!;
    const nx = nor[i]!, ny = nor[i + 1]!, nz = nor[i + 2]!;
    if (![x, y, z, nx, ny, nz].every(Number.isFinite)) nonFinite++;
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    const l = Math.hypot(nx, ny, nz);
    if (Math.abs(l - 1) > 0.02) badNormals++;
  }
  let disagree = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
    const e1x = pos[b * 3]! - pos[a * 3]!, e1y = pos[b * 3 + 1]! - pos[a * 3 + 1]!, e1z = pos[b * 3 + 2]! - pos[a * 3 + 2]!;
    const e2x = pos[c * 3]! - pos[a * 3]!, e2y = pos[c * 3 + 1]! - pos[a * 3 + 1]!, e2z = pos[c * 3 + 2]! - pos[a * 3 + 2]!;
    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;
    if (Math.hypot(fx, fy, fz) * 0.5 < 0.0005) continue;
    const d = fx * nor[a * 3]! + fy * nor[a * 3 + 1]! + fz * nor[a * 3 + 2]!;
    if (d < 0) disagree++;
  }
  return { verts: pos.length / 3, tris: idx.length / 3, minY, maxY, badNormals, nonFinite, disagree };
}

describe('procedural center-console fishing boat', () => {
  it('builds a clean single-mesh skiff hull with consistent winding and unit normals', () => {
    const info = inspectMesh(buildSkiffHull());
    expect(info.tris).toBeGreaterThan(1500);
    expect(info.nonFinite).toBe(0);
    expect(info.badNormals).toBe(0);
    expect(info.disagree).toBe(0);
    expect(info.minY).toBeCloseTo(0, 2);
    expect(info.maxY).toBeCloseTo(SKIFF.sheerMaxM, 2);
  });

  it('cooks all docked boat part meshes with valid topology and zero flipped triangles', () => {
    const meshes = buildDockedBoatMeshes(1);
    for (const part of DOCKED_BOAT_PARTS) {
      const mesh = meshes[`mesh/boat/${part}`];
      expect(mesh, part).toBeDefined();
      const info = inspectMesh(mesh);
      expect(info.tris, `${part} tris`).toBeGreaterThan(0);
      expect(info.nonFinite, `${part} nonFinite`).toBe(0);
      expect(info.badNormals, `${part} badNormals`).toBe(0);
      expect(info.disagree, `${part} disagree`).toBe(0);
    }
  });

  it('keeps the self-bailing cockpit deck strictly above the live 3D Gerstner wave surface', () => {
    const layout = GameConfig.harborLayout;
    const boatCfg = layout.docked_boat as {
      offset_along_m: number;
      offset_side_m: number;
      yaw_deg: number;
      scale?: number;
      draft_m?: number;
    };
    const scale = boatCfg.scale ?? 1.3;
    const draft = boatCfg.draft_m ?? 0.28;
    const life = GameConfig.harborLife;
    const yawRad = ((boatCfg.yaw_deg ?? 180) * Math.PI) / 180;
    const bx = layout.island.center[0]! + layout.pier.main_width_m / 2 + life.boat_berth_clearance_m + boatCfg.offset_side_m;
    const bz = layout.pier.root_z - boatCfg.offset_along_m;

    // 船底龙骨稳稳浸入水中
    const worldKeelY = -draft;
    expect(worldKeelY).toBeLessThan(-0.2);
    expect(-draft + SKIFF.floorYM * scale).toBeGreaterThan(0.24);

    // 模拟 60 秒真实 3D Gerstner 波浪 + 物理四点浮筒船体摇摆，验证主舱甲板每一处均严格高于同位置波面
    const deckMesh = buildDockedBoatMeshes(Math.cos(yawRad) >= 0 ? -1 : 1)['mesh/boat/deck'];
    const pos = deckMesh.attributes.position as Float32Array;
    const sinY = Math.sin(yawRad);
    const cosY = Math.cos(yawRad);
    let minClearance = Infinity;

    for (let t = 0; t <= 60; t += 0.5) {
      const motion = sampleBoatWaveMotion({
        x: bx,
        z: bz,
        yawRad,
        halfLengthM: 3.0 * scale,
        halfBeamM: SKIFF.halfBeamM * scale,
        timeSeconds: t * life.boat_hz,
        waveScale: 1.0,
        heaveGain: life.boat_heave_m,
        pitchGain: life.boat_pitch_rad,
        rollGain: life.boat_roll_rad,
        chopGain: 1.2,
        maxPitchRad: 0.2,
        maxRollRad: 0.24,
      });
      const cp = Math.cos(motion.pitchRad);
      const sp = Math.sin(motion.pitchRad);
      const cr = Math.cos(motion.rollRad);
      const sr = Math.sin(motion.rollRad);

      for (let i = 0; i < pos.length; i += 3) {
        const lx = pos[i]!;
        const ly = pos[i + 1]!;
        const lz = pos[i + 2]!;
        // 船局部 → 绕船心 pivot(bx, 0, bz) 的相对世界偏移（含 yaw）
        const rx0 = (lx * cosY + lz * sinY) * scale;
        const ry0 = -draft + ly * scale;
        const rz0 = (-lx * sinY + lz * cosY) * scale;
        // 与 fishing-runtime.ts 相同的四元数顺序：axisX(pitch) * axisZ(roll)
        const rx1 = rx0 * cr - ry0 * sr;
        const ry1 = rx0 * sr + ry0 * cr;
        const rz1 = rz0;
        const wy = ry1 * cp - rz1 * sp + motion.heaveY;
        const wx = bx + rx1;
        const wz = bz + ry1 * sp + rz1 * cp;
        const waveY = sampleOceanSurface(wx, wz, t, 1.0).heightY;
        minClearance = Math.min(minClearance, wy - waveY);
      }
    }

    expect(minClearance).toBeGreaterThan(0.10);
  });

  it('keeps all interior cushions and teak deck strictly inside the outer hull envelope (zero poke-through)', () => {
    const meshes = buildDockedBoatMeshes(1);
    for (const part of ['cushion', 'deck'] as const) {
      const pos = meshes[`mesh/boat/${part}`].attributes.position as Float32Array;
      let maxOverhang = -Infinity;
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i]!;
        const y = pos[i + 1]!;
        const z = pos[i + 2]!;
        const outerW = hullOuterHalfWidthAt(z, y);
        maxOverhang = Math.max(maxOverhang, Math.abs(x) - outerW);
      }
      expect(maxOverhang, `${part} must remain strictly inside outer hull`).toBeLessThan(-0.02);
    }
  });

  it('excludes water across the cockpit and deck from the actual transformed hull profile', () => {
    const texture = cookBoatHullWaterProfile();
    const { width, height } = texture.shape.extent;
    const inset = GameConfig.harborLife.boat_water_exclusion.hull_inset_m;
    function halfWidthAt(z: number, y: number): number {
      const u = (z / SKIFF.lengthM + .5) * (width - 1);
      const v = Math.max(0, Math.min(1, y / SKIFF.sheerMaxM)) * (height - 1);
      const x0 = Math.floor(u), y0 = Math.floor(v);
      const x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
      const get = (x: number, row: number) => texture.data[(row * width + x) * 4]! / 255 * SKIFF.halfBeamM;
      const a = get(x0, y0) + (get(x1, y0) - get(x0, y0)) * (u - x0);
      const b = get(x0, y1) + (get(x1, y1) - get(x0, y1)) * (u - x0);
      return a + (b - a) * (v - y0);
    }
    const excludes = ([x, y, z]: V3) => y >= 0 && Math.abs(z) <= SKIFF.lengthM / 2
      && Math.abs(x) < halfWidthAt(z, y) - inset;
    const mesh = buildDockedBoatMeshes(1)['mesh/boat/deck'];
    const pos = mesh.attributes.position as Float32Array;
    for (let i = 0; i < pos.length; i += 3) {
      const p: V3 = [pos[i]!, pos[i + 1]!, pos[i + 2]!];
      expect(excludes(p), `deck vertex ${i / 3}`).toBe(true);
      expect(excludes([p[0], p[1] + 2, p[2]])).toBe(true);
    }
    for (const z of [-2.9, -1.5, 0, 1.5, 2.9]) {
      for (const y of [0.2, 0.46, 0.8, 1.6]) {
        const outsideX = hullOuterHalfWidthAt(z, Math.min(y, SKIFF.sheerMaxM)) + 0.03;
        expect(excludes([outsideX, y, z])).toBe(false);
      }
    }
    const root = pose([-26, 0.7, -165], multiply(axisX(.2), [0, 0, Math.sin(.12), Math.cos(.12)]));
    const hull = pose([7.7, -.32, -29], [0, 1, 0, 0], [1.3, 1.3, 1.3]);
    const frame = boatWaterFrame(root, hull);
    const worldPoint = (p: V3) => add(root.pos, rotate(root.quat, add(hull.pos, rotate(hull.quat, mul(p, hull.scale[0])))));
    const toLocal = (world: V3): V3 => {
      const d = mul(sub(world, frame.boatOrigin), 1 / frame.boatScale);
      return [frame.boatAxisX, frame.boatAxisY, frame.boatAxisZ].map(axis => axis.reduce((sum, v, i) => sum + v * d[i]!, 0)) as V3;
    };
    expect(excludes(toLocal(worldPoint([.3, .65, -.9])))).toBe(true);
    expect(excludes(toLocal(worldPoint([1.4, .65, -.9])))).toBe(false);
  });

  it('admits water only from waves overtopping or splashing over the gunwale, then drains it', () => {
    expect(gunwaleInflow(-.5, 4, 1).discharge).toBe(0);
    expect(gunwaleInflow(-.08, .2, 1).discharge).toBe(0);
    expect(gunwaleInflow(-.05, 2.6, 1).discharge).toBeGreaterThan(0);
    expect(gunwaleInflow(.2, 0, 1).discharge).toBeGreaterThan(0);
    let volume = .03;
    const firstDrain = cockpitDrain(volume, 8, .2);
    expect(firstDrain).toBeGreaterThan(0);
    expect(firstDrain).toBeLessThan(volume);
    for (let i = 0; i < 300; i++) volume = cockpitDrain(volume, 8, .1);
    expect(volume).toBe(0);

    const boat = GameConfig.harborLayout.docked_boat;
    const spot = GameConfig.fishingSpots.spot_l0_reef!;
    const [x, , z] = spot.world_pos;
    const hull = pose([0, -boat.draft_m, 0], [0, 1, 0, 0], [boat.scale, boat.scale, boat.scale]);
    const stillFrame = boatWaterFrame(pose([x, 0, z]), hull);
    const flooding = new BoatOvertopping();
    for (let i = 0; i < 20; i++) flooding.advance(.075, i * .075, stillFrame, 0);
    expect(flooding.volumeM3).toBe(0);
    expect(flooding.droplets.every(p => !p.visible)).toBe(true);

    let peakDepth = 0, peakDroplets = 0;
    for (let i = 0; i < 240; i++) {
      const t = i * .075;
      const motion = sampleBoatWaveMotion({ x, z, yawRad: Math.PI, halfLengthM: 3.1, halfBeamM: 1.05,
        timeSeconds: t, waveScale: 3 * spot.wave_mul, maxPitchRad: .16, maxRollRad: .19 });
      const q = multiply(axisX(motion.pitchRad), [0, 0, Math.sin(motion.rollRad / 2), Math.cos(motion.rollRad / 2)]);
      flooding.advance(.075, t, boatWaterFrame(pose([x, motion.heaveY, z], q), hull), 3);
      peakDepth = Math.max(peakDepth, flooding.depthM);
      peakDroplets = Math.max(peakDroplets, flooding.droplets.filter(p => p.visible).length);
    }
    expect(peakDepth).toBeGreaterThan(.005);
    expect(peakDepth).toBeLessThanOrEqual(GameConfig.harborLife.boat_overtopping.max_cockpit_depth_m);
    expect(peakDroplets).toBeGreaterThan(0);
    const wetVolume = flooding.volumeM3;
    expect(wetVolume).toBeGreaterThan(0);
    for (let i = 0; i < 50; i++) flooding.advance(.1, 20 + i * .1, stillFrame, 0);
    expect(flooding.inflowM3ps).toBe(0);
    expect(flooding.volumeM3).toBeLessThan(wetVolume);
    expect(flooding.volumeM3).toBeGreaterThan(0);
    expect(inspectMesh(buildCockpitWaterMesh()).nonFinite).toBe(0);
  });

  it('generates valid linear rgba8unorm procedural boat textures', () => {
    for (const tex of [cookBoatDeckTeakAlbedo(), cookBoatDeckTeakNormal(), cookBoatCushionNormal()]) {
      expect(tex.format).toBe('rgba8unorm');
      expect(tex.colorSpace).toBe('linear');
      expect(tex.data.length).toBe(tex.shape.extent.width * tex.shape.extent.height * 4);
    }
  });
});
