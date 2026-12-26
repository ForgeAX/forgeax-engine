import { GameConfig } from './game-config.ts';
import { boatWaterFrame } from './boat-water-frame.ts';
import { GRAVITY, sampleSurfaceUnder } from './ocean-waves.ts';
import { BOAT_COCKPIT, SKIFF, boatGunwaleAt, cockpitHalfWidthAt } from '../geometry/boat-hull.ts';
import { seeded } from '../geometry/reference-mesh.ts';
import { add, mul, sub, type V3 } from '../fp/fishing-pose.ts';

export const overtoppingConfig = GameConfig.harborLife.boat_overtopping;
type Frame = ReturnType<typeof boatWaterFrame>;
type Contact = { point: V3; outward: V3; spanM: number; previousHead: number | null; cooldown: number };
type Droplet = { pos: V3; velocity: V3; radius: number; age: number; life: number; visible: boolean };
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const smooth = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function worldVector(frame: Frame, local: V3): V3 {
  return add(add(mul(frame.boatAxisX, local[0]), mul(frame.boatAxisY, local[1])), mul(frame.boatAxisZ, local[2]));
}
function worldPoint(frame: Frame, local: V3): V3 { return add(frame.boatOrigin, mul(worldVector(frame, local), frame.boatScale)); }
function localPoint(frame: Frame, world: V3): V3 {
  const d = mul(sub(world, frame.boatOrigin), 1 / frame.boatScale);
  return [dot(d, frame.boatAxisX), dot(d, frame.boatAxisY), dot(d, frame.boatAxisZ)];
}

/** Weir discharge above the gunwale, with a small captured fraction of energetic reflected spray. */
export function gunwaleInflow(headM: number, riseMps: number, spanM: number) {
  const c = overtoppingConfig;
  const overtopped = Math.max(0, headM);
  const impact = smooth(-c.impact_band_m, 0, headM) * smooth(c.impact_min_rise_mps, c.impact_full_rise_mps, riseMps);
  const rebound = (clamp(riseMps, 0, c.impact_full_rise_mps) * c.impact_bounce_velocity_factor) ** 2 / (2 * GRAVITY);
  const reflectedHead = Math.max(0, headM + rebound) - overtopped;
  const reflected = c.splash_capture_fraction * impact * Math.max(0, reflectedHead) ** 1.5;
  const discharge = c.spill_discharge_coefficient * spanM * Math.sqrt(2 * GRAVITY) * (overtopped ** 1.5 + reflected);
  return { discharge, spray: Math.max(impact, smooth(0, c.impact_band_m, overtopped)) };
}

export function cockpitDrain(volumeM3: number, areaM2: number, dt: number): number {
  const c = overtoppingConfig;
  const depthM = Math.max(0, volumeM3) / areaM2;
  const drainRate = c.drain_discharge_coefficient * c.drain_area_m2 * Math.sqrt(2 * GRAVITY * depthM);
  return Math.max(0, volumeM3 - drainRate * dt);
}

export class BoatOvertopping {
  readonly droplets: Droplet[] = Array.from({ length: overtoppingConfig.splash_pool_size }, () => ({
    pos: [0, 0, 0], velocity: [0, 0, 0], radius: 0, age: 0, life: 0, visible: false,
  }));
  readonly contacts: Contact[] = [];
  readonly floorSamples: { x: number; z: number; area: number }[] = [];
  readonly floorAreaLocal: number;
  readonly random = seeded(overtoppingConfig.splash_seed);
  private lastOrigin: V3 | undefined;
  private sampleElapsed = 0;
  private slope: [number, number] = [0, 0];
  volumeM3 = 0;
  depthM = 0;
  levelLocalM = 0;
  inflowM3ps = 0;
  maxHeadM = 0;

  constructor() {
    const c = overtoppingConfig;
    const spacing = SKIFF.lengthM / c.contact_samples_per_side;
    for (const side of [-1, 1]) for (let i = 0; i < c.contact_samples_per_side; i++) {
      const z = -SKIFF.lengthM / 2 + (i + 0.5) * spacing;
      const rim = boatGunwaleAt(z);
      const slope = (boatGunwaleAt(z + spacing * .25).halfWidth - boatGunwaleAt(z - spacing * .25).halfWidth) / (spacing * .5);
      const l = Math.hypot(1, slope);
      this.contacts.push({ point: [side * rim.halfWidth, rim.heightY, z], outward: [side / l, 0, -slope / l],
        spanM: spacing * l, previousHead: null, cooldown: 0 });
    }
    const stern = boatGunwaleAt(-SKIFF.lengthM / 2), span = stern.halfWidth * 2 / c.stern_contact_samples;
    for (let i = 0; i < c.stern_contact_samples; i++) {
      this.contacts.push({ point: [-stern.halfWidth + (i + .5) * span, stern.heightY, -SKIFF.lengthM / 2],
        outward: [0, 0, -1], spanM: span, previousHead: null, cooldown: 0 });
    }
    const [across, along] = c.pool_grid_samples as [number, number];
    const dz = (BOAT_COCKPIT.zMax - BOAT_COCKPIT.zMin) / along;
    for (let j = 0; j < along; j++) {
      const z = BOAT_COCKPIT.zMin + (j + .5) * dz;
      const width = cockpitHalfWidthAt(z) * 2, dx = width / across;
      for (let i = 0; i < across; i++) this.floorSamples.push({ x: (i + .5) * dx - width / 2, z, area: dx * dz });
    }
    this.floorAreaLocal = this.floorSamples.reduce((sum, point) => sum + point.area, 0);
  }

  get poolSlope(): [number, number] { return this.slope; }

  advance(dt: number, time: number, frame: Frame, waveScale: number): void {
    const c = overtoppingConfig;
    const area = this.floorAreaLocal * frame.boatScale ** 2;
    this.volumeM3 = cockpitDrain(this.volumeM3, area, dt);
    this.sampleElapsed += dt;
    if (this.lastOrigin && Math.hypot(...sub(frame.boatOrigin, this.lastOrigin)) > c.contact_reset_distance_m) {
      for (const contact of this.contacts) contact.previousHead = null;
    }
    this.lastOrigin = frame.boatOrigin;
    if (this.sampleElapsed >= c.contact_sample_interval_s) {
      const step = this.sampleElapsed;
      this.sampleElapsed = 0;
      this.inflowM3ps = 0;
      this.maxHeadM = -Infinity;
      for (const contact of this.contacts) {
        const rim = worldPoint(frame, contact.point);
        const outward = worldVector(frame, contact.outward);
        const horizontal = Math.hypot(outward[0], outward[2]) || 1;
        const x = rim[0] + outward[0] / horizontal * c.contact_outside_m;
        const z = rim[2] + outward[2] / horizontal * c.contact_outside_m;
        const surface = sampleSurfaceUnder(x, z, time, waveScale).heightY;
        const head = surface - rim[1];
        const rise = contact.previousHead === null ? 0 : (head - contact.previousHead) / step;
        const flow = gunwaleInflow(head, rise, contact.spanM * frame.boatScale);
        this.inflowM3ps += flow.discharge;
        this.maxHeadM = Math.max(this.maxHeadM, head);
        contact.previousHead = head;
        contact.cooldown = Math.max(0, contact.cooldown - step);
        if (flow.spray > 0 && contact.cooldown === 0) {
          this.splash(rim, outward, surface, flow.spray, flow.discharge > 0);
          contact.cooldown = c.splash_cooldown_s;
        }
      }
      this.volumeM3 = Math.min(area * c.max_cockpit_depth_m, this.volumeM3 + this.inflowM3ps * step);
    }
    const vertical = Math.max(0.1, frame.boatAxisY[1]);
    const blend = 1 - Math.exp(-dt / c.slosh_response_s);
    const wanted: [number, number] = [-frame.boatAxisX[1] / vertical, -frame.boatAxisZ[1] / vertical];
    this.slope = this.slope.map((v, i) => v + (clamp(wanted[i]!, -c.slosh_max_slope, c.slosh_max_slope) - v) * blend) as [number, number];
    const retainedLocalDepth = this.fitPoolLevel(this.volumeM3 / area / frame.boatScale);
    this.depthM = retainedLocalDepth * frame.boatScale;
    this.volumeM3 = this.depthM * area;
    this.advanceDroplets(dt, frame);
  }

  /** Fit a sloping water plane to the retained volume; the wet area shrinks as it drains. */
  private fitPoolLevel(meanDepthLocal: number): number {
    if (meanDepthLocal <= 0) { this.levelLocalM = 0; return 0; }
    const offsets = this.floorSamples.map(p => p.x * this.slope[0] + p.z * this.slope[1]);
    const rimLevel = Math.min(...this.contacts.map(({ point }) => point[1] - BOAT_COCKPIT.floorYM
      - point[0] * this.slope[0] - point[2] * this.slope[1]));
    const capacity = this.floorSamples.reduce((sum, p, i) => sum + Math.max(0, rimLevel + offsets[i]!) * p.area, 0);
    meanDepthLocal = Math.min(meanDepthLocal, capacity / this.floorAreaLocal);
    let low = -Math.max(...offsets), high = meanDepthLocal - Math.min(...offsets);
    if (meanDepthLocal <= 0) { this.levelLocalM = low; return 0; }
    for (let i = 0; i < 12; i++) {
      const level = (low + high) / 2;
      const volume = this.floorSamples.reduce((sum, point, j) => sum + Math.max(0, level + offsets[j]!) * point.area, 0);
      if (volume < meanDepthLocal * this.floorAreaLocal) low = level;
      else high = level;
    }
    this.levelLocalM = (low + high) / 2;
    return meanDepthLocal;
  }

  private splash(rim: V3, outward: V3, surface: number, intensity: number, enters: boolean): void {
    const c = overtoppingConfig;
    const randomRange = (range: readonly number[]) => range[0]! + (range[1]! - range[0]!) * this.random();
    const count = Math.ceil(c.splash_droplets_per_burst * intensity);
    for (let i = 0; i < count; i++) {
      const droplet = this.droplets.find(p => !p.visible);
      if (!droplet) return;
      const inward = enters && this.random() < c.splash_inward_fraction;
      const direction = inward ? -1 : 1;
      const speed = randomRange(c.splash_speed_range_mps) * Math.sqrt(intensity);
      const drift = (this.random() - .5) * speed * c.splash_horizontal_fraction;
      droplet.velocity = [outward[0] * speed * c.splash_horizontal_fraction * direction - outward[2] * drift,
        speed, outward[2] * speed * c.splash_horizontal_fraction * direction + outward[0] * drift];
      droplet.pos = [rim[0], Math.max(rim[1] - c.impact_band_m, surface), rim[2]];
      droplet.radius = randomRange(c.splash_size_range_m);
      droplet.age = 0;
      droplet.life = randomRange(c.splash_lifetime_range_s);
      droplet.visible = true;
    }
  }

  private advanceDroplets(dt: number, frame: Frame): void {
    for (const drop of this.droplets) {
      if (!drop.visible) continue;
      drop.age += dt;
      drop.velocity[1] -= GRAVITY * dt;
      drop.pos = add(drop.pos, mul(drop.velocity, dt));
      const local = localPoint(frame, drop.pos);
      const aboveCockpit = local[2] >= BOAT_COCKPIT.zMin && local[2] <= BOAT_COCKPIT.zMax
        && Math.abs(local[0]) < cockpitHalfWidthAt(local[2]);
      if (drop.age >= drop.life || (drop.velocity[1] < 0 && (aboveCockpit ? local[1] <= BOAT_COCKPIT.floorYM : drop.pos[1] < 0))) {
        drop.visible = false;
      }
    }
  }
}
