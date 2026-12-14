import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { easing } from '@forgeax/engine/math';
import { Collider, ColliderShapeValue } from '@forgeax/engine/physics';
import {
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import type { AssetHandle } from '@forgeax/engine/types';
import {
  COLLISION_GROUPS,
  type DamageRequest,
  type DamageResult,
  type HurtboxCapsuleData,
  type LockSocketSpec,
  type LockableTargetData,
} from '../contracts/combat-contract.ts';
import type { SoulsPlayerPracticeDummyConfig } from '../contracts/host-adapter.ts';
import { KIT_MESH_GUIDS, type Vec3 } from '../contracts/package-guids.ts';
import { PRACTICE_DUMMY_CONTRACT } from '../contracts/rig-contract.ts';
import { quatFromAxisAngle, quatFromEulerXYZ, quatMultiply, quatNormalize } from '../rig/two-bone-ik.ts';

export type PracticeDummyAttackPhase = 'idle' | 'telegraph' | 'active' | 'recovery' | 'cooldown';

export interface PracticeDummyInstanceState {
  readonly targetId: string;
  readonly rootEntity: EntityHandle;
  readonly swordEntity: EntityHandle;
  readonly basePos: Vec3;
  readonly isPrimary: boolean;
  yawRad: number;
  hp: number;
  readonly maxHp: number;
  dead: boolean;
  respawnTimerSec: number;
  hitTiltAngleRad: number;
  hitTiltAxisX: number;
  hitTiltAxisZ: number;
  attackPhase: PracticeDummyAttackPhase;
  attackCycleSec: number;
  swingSeq: number;
  swingHitDelivered: boolean;
  readonly lockableTarget: LockableTargetData;
  readonly hurtbox: HurtboxCapsuleData;
  readonly sockets: LockSocketSpec[];
}

export interface PracticeDummyTelemetry {
  readonly enabled: boolean;
  readonly attacking: boolean;
  readonly hp: number;
  readonly maxHp: number;
  readonly dead: boolean;
  readonly attackPhase: PracticeDummyAttackPhase;
  readonly respawnTimerSec: number;
  readonly dummyCount: number;
}

export interface PracticeDummyControllerOptions {
  readonly world: World;
  readonly assets?: AssetRegistry;
  readonly config?: SoulsPlayerPracticeDummyConfig;
  readonly playerSpawnPos?: Vec3;
  readonly enemyBodyMask?: number;
  readonly envStaticMask?: number;
  readonly playerBodyMask?: number;
}

const DEFAULT_PRIMARY_SPAWN: Vec3 = [0, 0, -4.0];
const HIT_TILT_DECAY_RATE = 6.5;
const HIT_TILT_MAX_RAD = 0.3;
const DEAD_TILT_RAD = 1.22;
const SWORD_PIVOT_LOCAL: Vec3 = [-0.34, 1.36, 0.14];

function computeYawToward(from: Vec3, to: Vec3): number {
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (dx * dx + dz * dz < 1e-8) return 0;
  return Math.atan2(dx, dz);
}

function packCollisionGroups(membership: number, filter: number): number {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

/**
 * Portable iron Practice Dummy controller (`T` toggle, `G` timed swing).
 * Supports primary + optional flanking secondary dummy for testing multi-target
 * lock-on with one `torso` socket at +1.35m per dummy, 2000 HP + 2.0s auto-respawn,
 * hit-stagger visual tilt, and 3.0s timed sword swings (`0.7s` telegraph, `0.18s` active,
 * `0.62s` recovery, `180` dmg / `32` poise / `95` stamina within `2.55m`).
 */
export class PracticeDummyController {
  private readonly world: World;
  private readonly assets?: AssetRegistry;
  private readonly instances: PracticeDummyInstanceState[] = [];
  private readonly lockableTargets: LockableTargetData[] = [];
  private readonly hurtboxes: HurtboxCapsuleData[] = [];
  private readonly instanceByTargetId = new Map<string, PracticeDummyInstanceState>();

  private enabled: boolean;
  private attacking: boolean;
  private renderSuppressed = false;
  private disposed = false;

  private loadedDummyMesh: AssetHandle<'mesh'> | undefined;
  private loadedSwordMesh: AssetHandle<'mesh'> | undefined;

  // Preallocated scratch buffers (zero per-tick heap allocations).
  private readonly scratchHitWorldPos: [number, number, number] = [0, 0, 0];
  private readonly scratchHitDirXZ: [number, number, number] = [0, 0, 1];
  private readonly scratchDamageReq: {
    attacker: EntityHandle;
    target: EntityHandle;
    attackId: string;
    physicalDamage: number;
    poiseDamage: number;
    staminaDamage: number;
    hitWorldPos: [number, number, number];
    hitDirXZ: [number, number, number];
    impactTier: 'medium';
  };
  private readonly scratchPosTuple: [number, number, number] = [0, 0, 0];
  private readonly scratchQuatTuple: [number, number, number, number] = [0, 0, 0, 1];

  constructor(options: PracticeDummyControllerOptions) {
    this.world = options.world;
    this.assets = options.assets;

    const cfg = options.config;
    this.enabled = cfg?.initialEnabled ?? false;
    this.attacking = cfg?.initialAttacking ?? false;

    const playerSpawn = options.playerSpawnPos ?? ([0, 0, 0] as const);
    const enemyMask = options.enemyBodyMask ?? COLLISION_GROUPS.ENEMY_BODY;
    const collisionGroups = packCollisionGroups(enemyMask, 0xffff);

    const primaryPos: Vec3 = cfg?.spawnPos ?? DEFAULT_PRIMARY_SPAWN;
    const primary = this.spawnDummyInstance(
      'practice_dummy_primary',
      primaryPos,
      computeYawToward(primaryPos, playerSpawn),
      true,
      collisionGroups,
    );
    this.instances.push(primary);
    this.lockableTargets.push(primary.lockableTarget);
    this.hurtboxes.push(primary.hurtbox);
    this.instanceByTargetId.set(primary.targetId, primary);

    if (cfg?.secondarySpawnPos) {
      const secPos = cfg.secondarySpawnPos;
      const secondary = this.spawnDummyInstance(
        'practice_dummy_secondary',
        secPos,
        computeYawToward(secPos, playerSpawn),
        false,
        collisionGroups,
      );
      this.instances.push(secondary);
      this.lockableTargets.push(secondary.lockableTarget);
      this.hurtboxes.push(secondary.hurtbox);
      this.instanceByTargetId.set(secondary.targetId, secondary);
    }

    this.scratchDamageReq = {
      attacker: primary.rootEntity,
      target: primary.rootEntity,
      attackId: 'practice_dummy_swing_0',
      physicalDamage: PRACTICE_DUMMY_CONTRACT.attackPhysicalDamage,
      poiseDamage: PRACTICE_DUMMY_CONTRACT.attackPoiseDamage,
      staminaDamage: PRACTICE_DUMMY_CONTRACT.attackStaminaDamage,
      hitWorldPos: this.scratchHitWorldPos,
      hitDirXZ: this.scratchHitDirXZ,
      impactTier: 'medium',
    };

    this.applyVisibilityAndCollisionState();
    this.loadProceduralMeshes();
  }

  private spawnDummyInstance(
    targetId: string,
    basePos: Vec3,
    yawRad: number,
    isPrimary: boolean,
    collisionGroups: number,
  ): PracticeDummyInstanceState {
    const initialVis = this.enabled ? VisibilityStateValue.visible : VisibilityStateValue.hidden;
    const rootQuat = quatFromAxisAngle([0, 1, 0], yawRad);

    const rootEntity = this.world
      .spawn(
        { component: Name, data: { value: `souls-player/${targetId}` } },
        {
          component: Transform,
          data: {
            pos: [basePos[0], basePos[1], basePos[2]],
            quat: [rootQuat[0], rootQuat[1], rootQuat[2], rootQuat[3]],
            scale: [1, 1, 1],
          },
        },
        { component: ShadowParticipation, data: { cast: true, receive: true } },
        { component: Visibility, data: { state: initialVis } },
        {
          component: Collider,
          data: {
            shape: ColliderShapeValue.capsule,
            radius: PRACTICE_DUMMY_CONTRACT.hurtboxRadiusM,
            halfHeight: 0.71,
            isSensor: false,
            collisionGroups,
          },
        },
      )
      .unwrap();

    const swordRestQuat = quatFromEulerXYZ(0.35, 0.25, -0.22);
    const swordEntity = this.world
      .spawn(
        { component: Name, data: { value: `souls-player/${targetId}/sword` } },
        { component: ChildOf, data: { parent: rootEntity } },
        {
          component: Transform,
          data: {
            pos: [SWORD_PIVOT_LOCAL[0], SWORD_PIVOT_LOCAL[1], SWORD_PIVOT_LOCAL[2]],
            quat: [swordRestQuat[0], swordRestQuat[1], swordRestQuat[2], swordRestQuat[3]],
            scale: [1, 1, 1],
          },
        },
        { component: ShadowParticipation, data: { cast: false, receive: true } },
        { component: Visibility, data: { state: initialVis } },
      )
      .unwrap();

    const torsoOffset = PRACTICE_DUMMY_CONTRACT.sockets.find((s) => s.socketId === 'torso')
      ?.localOffset ?? [0.0, 1.35, 0.0];
    const sockets: LockSocketSpec[] = [{
      socketId: 'torso',
      localOffset: [torsoOffset[0], torsoOffset[1], torsoOffset[2]],
      enabled: true,
    }];

    const state: PracticeDummyInstanceState = {
      targetId,
      rootEntity,
      swordEntity,
      basePos: [basePos[0], basePos[1], basePos[2]] as const,
      isPrimary,
      yawRad,
      hp: PRACTICE_DUMMY_CONTRACT.maxHp,
      maxHp: PRACTICE_DUMMY_CONTRACT.maxHp,
      dead: false,
      respawnTimerSec: 0,
      hitTiltAngleRad: 0,
      hitTiltAxisX: 1,
      hitTiltAxisZ: 0,
      attackPhase: 'idle',
      attackCycleSec: 0,
      swingSeq: 0,
      swingHitDelivered: false,
      sockets,
      lockableTarget: {
        targetId,
        entity: rootEntity,
        enabled: this.enabled,
        priorityBias: 0,
        maxAcquireRangeM: 18,
        maxMaintainRangeM: 24,
        sockets,
        getHpRatio: () => (state.dead ? 0 : state.hp / state.maxHp),
      },
      hurtbox: {
        targetId,
        owner: rootEntity,
        worldBottom: [
          basePos[0] + PRACTICE_DUMMY_CONTRACT.hurtboxBottomLocal[0],
          basePos[1] + PRACTICE_DUMMY_CONTRACT.hurtboxBottomLocal[1],
          basePos[2] + PRACTICE_DUMMY_CONTRACT.hurtboxBottomLocal[2],
        ],
        worldTop: [
          basePos[0] + PRACTICE_DUMMY_CONTRACT.hurtboxTopLocal[0],
          basePos[1] + PRACTICE_DUMMY_CONTRACT.hurtboxTopLocal[1],
          basePos[2] + PRACTICE_DUMMY_CONTRACT.hurtboxTopLocal[2],
        ],
        radius: PRACTICE_DUMMY_CONTRACT.hurtboxRadiusM,
        active: this.enabled,
      },
    };

    return state;
  }

  private loadProceduralMeshes(): void {
    if (!this.assets) return;

    void this.assets
      .load(KIT_MESH_GUIDS.practiceDummy, 'mesh')
      .then((res) => {
        if (!res.ok) return;
        if (this.disposed) {
          this.assets?.release(res.value).unwrap();
          return;
        }
        this.loadedDummyMesh = res.value;
        for (let i = 0; i < this.instances.length; i += 1) {
          const inst = this.instances[i]!;
          if (!this.world.hasComponent(inst.rootEntity, Transform)) continue;
          if (!this.world.hasComponent(inst.rootEntity, MeshFilter)) {
            this.world
              .addComponent(inst.rootEntity, { component: MeshFilter, data: { assetHandle: res.value } })
              .unwrap();
          }
          if (!this.world.hasComponent(inst.rootEntity, MeshRenderer)) {
            this.world
              .addComponent(inst.rootEntity, { component: MeshRenderer, data: { materials: [] } })
              .unwrap();
          }
        }
      })
      .catch(() => undefined);

    void this.assets
      .load(KIT_MESH_GUIDS.practiceDummySword, 'mesh')
      .then((res) => {
        if (!res.ok) return;
        if (this.disposed) {
          this.assets?.release(res.value).unwrap();
          return;
        }
        this.loadedSwordMesh = res.value;
        for (let i = 0; i < this.instances.length; i += 1) {
          const inst = this.instances[i]!;
          if (!this.world.hasComponent(inst.swordEntity, Transform)) continue;
          if (!this.world.hasComponent(inst.swordEntity, MeshFilter)) {
            this.world
              .addComponent(inst.swordEntity, {
                component: MeshFilter,
                data: { assetHandle: res.value },
              })
              .unwrap();
          }
          if (!this.world.hasComponent(inst.swordEntity, MeshRenderer)) {
            this.world
              .addComponent(inst.swordEntity, { component: MeshRenderer, data: { materials: [] } })
              .unwrap();
          }
        }
      })
      .catch(() => undefined);
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isAttacking(): boolean {
    return this.attacking;
  }

  public setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;
      inst.attackCycleSec = 0;
      inst.swingHitDelivered = false;
      inst.attackPhase = this.enabled && this.attacking && inst.isPrimary ? 'telegraph' : 'idle';
    }
    this.applyVisibilityAndCollisionState();
  }

  public toggleEnabled(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  /** Suppresses visual rendering while host modeGate is inactive (e.g. Viewer mode). */
  public setRenderSuppressed(suppressed: boolean): void {
    const next = Boolean(suppressed);
    if (this.renderSuppressed === next) return;
    this.renderSuppressed = next;
    this.applyVisibilityAndCollisionState();
  }

  public setAttacking(attacking: boolean): void {
    const next = Boolean(attacking);
    if (this.attacking === next) return;
    this.attacking = next;
    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;
      if (!inst.isPrimary) continue;
      inst.attackCycleSec = 0;
      inst.swingHitDelivered = false;
      inst.attackPhase = this.enabled && this.attacking && !inst.dead ? 'telegraph' : 'idle';
    }
  }

  public toggleAttacking(): boolean {
    this.setAttacking(!this.attacking);
    return this.attacking;
  }

  /** Resets HP, respawn timers, stagger tilt, and attack cycle on all dummies. */
  public reset(): void {
    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;
      inst.hp = inst.maxHp;
      inst.dead = false;
      inst.respawnTimerSec = 0;
      inst.hitTiltAngleRad = 0;
      inst.attackCycleSec = 0;
      inst.swingHitDelivered = false;
      inst.attackPhase = this.enabled && this.attacking && inst.isPrimary ? 'telegraph' : 'idle';
      this.writeDummyTransform(inst);
      this.writeSwordTransform(inst);
    }
    this.applyVisibilityAndCollisionState();
  }

  public getLockableTargets(): readonly LockableTargetData[] {
    return this.lockableTargets;
  }

  public getHurtboxes(): readonly HurtboxCapsuleData[] {
    return this.hurtboxes;
  }

  public getInstances(): readonly PracticeDummyInstanceState[] {
    return this.instances;
  }

  public getPrimaryInstance(): PracticeDummyInstanceState {
    return this.instances[0]!;
  }

  public hasTarget(targetId: string): boolean {
    return this.instanceByTargetId.has(targetId);
  }

  public getTelemetry(): PracticeDummyTelemetry {
    const primary = this.instances[0]!;
    return {
      enabled: this.enabled,
      attacking: this.attacking,
      hp: primary.hp,
      maxHp: primary.maxHp,
      dead: primary.dead,
      attackPhase: primary.attackPhase,
      respawnTimerSec: primary.respawnTimerSec,
      dummyCount: this.instances.length,
    };
  }

  /** Applies incoming player damage to a practice dummy, driving hit-stagger tilt and 2.0s auto-respawn. */
  public applyDamage(targetId: string, req: DamageRequest): DamageResult | null {
    const inst = this.instanceByTargetId.get(targetId);
    if (!inst) return null;

    if (!this.enabled || inst.dead) {
      return {
        outcome: 'killed',
        hpDamageApplied: 0,
        staminaDamageApplied: 0,
        hitstopSec: 0,
      };
    }

    const dmg = Math.max(0, req.physicalDamage);
    const applied = Math.min(inst.hp, dmg);
    inst.hp = Math.max(0, inst.hp - dmg);

    // Compute tilt axis perpendicular to incoming horizontal impact direction (tilts away from hit).
    const dx = req.hitDirXZ[0];
    const dz = req.hitDirXZ[2];
    const len = Math.hypot(dx, dz);
    if (len > 1e-5) {
      const nx = dx / len;
      const nz = dz / len;
      // Right-hand rotation around axis (nz, 0, -nx) tilts +Y toward (nx, 0, nz).
      inst.hitTiltAxisX = nz;
      inst.hitTiltAxisZ = -nx;
    } else {
      inst.hitTiltAxisX = 1;
      inst.hitTiltAxisZ = 0;
    }

    const tierScale = req.impactTier === 'heavy' ? 1.0 : req.impactTier === 'medium' ? 0.78 : 0.6;
    inst.hitTiltAngleRad = Math.min(HIT_TILT_MAX_RAD, HIT_TILT_MAX_RAD * tierScale);

    if (inst.hp <= 0) {
      inst.hp = 0;
      inst.dead = true;
      inst.respawnTimerSec = PRACTICE_DUMMY_CONTRACT.respawnDelaySec;
      inst.attackPhase = 'idle';
      inst.attackCycleSec = 0;
      inst.swingHitDelivered = false;
      inst.lockableTarget.enabled = false;
      inst.hurtbox.active = false;
      this.setInstanceVisibility(inst, true, false);
      this.writeDummyTransform(inst);
      return {
        outcome: 'killed',
        hpDamageApplied: applied,
        staminaDamageApplied: 0,
        hitstopSec: 0.06,
      };
    }

    const hitstopSec =
      req.impactTier === 'heavy' ? 0.055 : req.impactTier === 'medium' ? 0.04 : 0.03;
    this.writeDummyTransform(inst);
    return {
      outcome: 'staggered',
      hpDamageApplied: applied,
      staminaDamageApplied: 0,
      hitstopSec,
    };
  }

  /**
   * Advances dummy respawn timers, hit-stagger tilt recovery, and the primary dummy's
   * 3.0s timed sword swing cycle (`0.7s` telegraph -> `0.18s` active -> `0.62s` recovery -> `1.5s` cooldown).
   */
  public step(
    dtSec: number,
    playerPos: Vec3,
    playerEntity: EntityHandle,
    onHitPlayer?: (req: DamageRequest) => void,
  ): void {
    if (this.disposed || !this.enabled) return;
    const dt = dtSec > 0 ? dtSec : 0;

    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;

      // 1. Auto-respawn countdown when dead.
      if (inst.dead) {
        inst.respawnTimerSec = Math.max(0, inst.respawnTimerSec - dt);
        if (inst.respawnTimerSec <= 0) {
          inst.dead = false;
          inst.hp = inst.maxHp;
          inst.hitTiltAngleRad = 0;
          inst.attackCycleSec = 0;
          inst.swingHitDelivered = false;
          inst.attackPhase = this.attacking && inst.isPrimary ? 'telegraph' : 'idle';
          inst.lockableTarget.enabled = true;
          inst.hurtbox.active = true;
          this.setInstanceVisibility(inst, true, true);
        }
        this.writeDummyTransform(inst);
        continue;
      }

      // 2. Smooth exponential decay of hit-stagger visual tilt.
      if (inst.hitTiltAngleRad > 1e-4) {
        inst.hitTiltAngleRad *= Math.exp(-HIT_TILT_DECAY_RATE * dt);
        if (inst.hitTiltAngleRad < 1e-4) {
          inst.hitTiltAngleRad = 0;
        }
      }

      // 3. Timed sword swing cycle (primary dummy only when attacking is enabled).
      if (inst.isPrimary && this.attacking) {
        this.advanceSwing(inst, dt, playerPos, playerEntity, onHitPlayer);
      } else {
        inst.attackPhase = 'idle';
        inst.attackCycleSec = 0;
        inst.swingHitDelivered = false;
      }

      this.writeDummyTransform(inst);
      this.writeSwordTransform(inst);
    }
  }

  private advanceSwing(
    inst: PracticeDummyInstanceState,
    dt: number,
    playerPos: Vec3,
    playerEntity: EntityHandle,
    onHitPlayer?: (req: DamageRequest) => void,
  ): void {
    const interval = PRACTICE_DUMMY_CONTRACT.attackIntervalSec;
    const telegraphEnd = PRACTICE_DUMMY_CONTRACT.attackTelegraphSec;
    const activeEnd = telegraphEnd + PRACTICE_DUMMY_CONTRACT.attackActiveSec;
    const recoveryEnd = activeEnd + PRACTICE_DUMMY_CONTRACT.attackRecoverySec;

    inst.attackCycleSec += dt;
    if (inst.attackCycleSec >= interval) {
      inst.attackCycleSec %= interval;
      inst.swingSeq += 1;
      inst.swingHitDelivered = false;
    }

    const t = inst.attackCycleSec;
    if (t < telegraphEnd) {
      inst.attackPhase = 'telegraph';
      inst.yawRad = computeYawToward(inst.basePos, playerPos);
    } else if (t < activeEnd) {
      inst.attackPhase = 'active';
      if (!inst.swingHitDelivered && onHitPlayer) {
        const dx = playerPos[0] - inst.basePos[0];
        const dy = Math.abs(playerPos[1] - inst.basePos[1]);
        const dz = playerPos[2] - inst.basePos[2];
        const distXZ = Math.hypot(dx, dz);
        if (distXZ <= PRACTICE_DUMMY_CONTRACT.attackReachM && dy <= 2.0) {
          inst.swingHitDelivered = true;
          const inv = distXZ > 1e-5 ? 1 / distXZ : 0;
          const dirX = distXZ > 1e-5 ? dx * inv : Math.sin(inst.yawRad);
          const dirZ = distXZ > 1e-5 ? dz * inv : Math.cos(inst.yawRad);

          this.scratchHitWorldPos[0] = playerPos[0];
          this.scratchHitWorldPos[1] = playerPos[1] + 1.2;
          this.scratchHitWorldPos[2] = playerPos[2];
          this.scratchHitDirXZ[0] = dirX;
          this.scratchHitDirXZ[1] = 0;
          this.scratchHitDirXZ[2] = dirZ;

          this.scratchDamageReq.attacker = inst.rootEntity;
          this.scratchDamageReq.target = playerEntity;
          this.scratchDamageReq.attackId = `practice_dummy_swing_${inst.swingSeq}`;
          onHitPlayer(this.scratchDamageReq);
        }
      }
    } else if (t < recoveryEnd) {
      inst.attackPhase = 'recovery';
    } else {
      inst.attackPhase = 'cooldown';
    }
  }

  private applyVisibilityAndCollisionState(): void {
    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;
      const liveVisible = this.enabled && !inst.dead;
      inst.lockableTarget.enabled = liveVisible;
      inst.hurtbox.active = liveVisible;
      const showBody = this.enabled && !this.renderSuppressed;
      const showSword = liveVisible && !this.renderSuppressed;
      this.setInstanceVisibility(inst, showBody, showSword);
    }
  }

  private setInstanceVisibility(
    inst: PracticeDummyInstanceState,
    bodyVisible: boolean,
    swordVisible: boolean,
  ): void {
    const effBody = bodyVisible && !this.renderSuppressed;
    const effSword = swordVisible && !this.renderSuppressed;
    if (this.world.hasComponent(inst.rootEntity, Visibility)) {
      this.world
        .set(inst.rootEntity, Visibility, {
          state: effBody ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
        })
        .unwrap();
    }
    if (this.world.hasComponent(inst.swordEntity, Visibility)) {
      this.world
        .set(inst.swordEntity, Visibility, {
          state: effSword ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
        })
        .unwrap();
    }
  }

  private writeDummyTransform(inst: PracticeDummyInstanceState): void {
    if (!this.world.hasComponent(inst.rootEntity, Transform)) return;

    const baseQuat = quatFromAxisAngle([0, 1, 0], inst.yawRad);
    const tiltAngle = inst.dead ? DEAD_TILT_RAD : inst.hitTiltAngleRad;
    let finalQuat = baseQuat;
    if (tiltAngle > 1e-4) {
      const tiltQuat = quatFromAxisAngle([inst.hitTiltAxisX, 0, inst.hitTiltAxisZ], tiltAngle);
      finalQuat = quatNormalize(quatMultiply(tiltQuat, baseQuat));
    }

    this.scratchPosTuple[0] = inst.basePos[0];
    this.scratchPosTuple[1] = inst.basePos[1];
    this.scratchPosTuple[2] = inst.basePos[2];
    this.scratchQuatTuple[0] = finalQuat[0];
    this.scratchQuatTuple[1] = finalQuat[1];
    this.scratchQuatTuple[2] = finalQuat[2];
    this.scratchQuatTuple[3] = finalQuat[3];

    this.world
      .set(inst.rootEntity, Transform, {
        pos: this.scratchPosTuple,
        quat: this.scratchQuatTuple,
      })
      .unwrap();
  }

  private writeSwordTransform(inst: PracticeDummyInstanceState): void {
    if (!this.world.hasComponent(inst.swordEntity, Transform)) return;

    let pitch = 0.35;
    let yaw = 0.25;
    let roll = -0.22;

    if (inst.isPrimary && this.attacking && !inst.dead) {
      const telegraphSec = PRACTICE_DUMMY_CONTRACT.attackTelegraphSec;
      const activeSec = PRACTICE_DUMMY_CONTRACT.attackActiveSec;
      const recoverySec = PRACTICE_DUMMY_CONTRACT.attackRecoverySec;
      const t = inst.attackCycleSec;

      if (inst.attackPhase === 'telegraph') {
        const u = easing.quadInOut(t / telegraphSec);
        // Clear overhead raise telegraph (-1.55 rad pitch, drawn back to the right).
        pitch = 0.35 + (-1.55 - 0.35) * u;
        yaw = 0.25 + (-0.45 - 0.25) * u;
        roll = -0.22 + (-0.55 - -0.22) * u;
      } else if (inst.attackPhase === 'active') {
        const u = easing.cubicOut((t - telegraphSec) / activeSec);
        // Fast diagonal cleave forward across strike arc.
        pitch = -1.55 + (1.45 - -1.55) * u;
        yaw = -0.45 + (0.85 - -0.45) * u;
        roll = -0.55 + (0.48 - -0.55) * u;
      } else if (inst.attackPhase === 'recovery') {
        const u = easing.quadInOut((t - telegraphSec - activeSec) / recoverySec);
        pitch = 1.45 + (0.35 - 1.45) * u;
        yaw = 0.85 + (0.25 - 0.85) * u;
        roll = 0.48 + (-0.22 - 0.48) * u;
      }
    }

    const q = quatFromEulerXYZ(pitch, yaw, roll);
    this.scratchQuatTuple[0] = q[0];
    this.scratchQuatTuple[1] = q[1];
    this.scratchQuatTuple[2] = q[2];
    this.scratchQuatTuple[3] = q[3];

    this.world
      .set(inst.swordEntity, Transform, {
        quat: this.scratchQuatTuple,
      })
      .unwrap();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (let i = 0; i < this.instances.length; i += 1) {
      const inst = this.instances[i]!;
      if (this.world.hasComponent(inst.swordEntity, Transform)) {
        this.world.despawn(inst.swordEntity).unwrap();
      }
      if (this.world.hasComponent(inst.rootEntity, Transform)) {
        this.world.despawn(inst.rootEntity).unwrap();
      }
    }
    this.instances.length = 0;
    this.lockableTargets.length = 0;
    this.hurtboxes.length = 0;
    this.instanceByTargetId.clear();

    if (this.assets) {
      if (this.loadedDummyMesh !== undefined) {
        this.assets.release(this.loadedDummyMesh).unwrap();
        this.loadedDummyMesh = undefined;
      }
      if (this.loadedSwordMesh !== undefined) {
        this.assets.release(this.loadedSwordMesh).unwrap();
        this.loadedSwordMesh = undefined;
      }
    }
  }
}
