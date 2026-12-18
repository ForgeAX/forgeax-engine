//! Complete 3D Rapier `FXP1` simulation world, zero-alloc event collector, and `bincode` snapshot/restore.

use super::shapes3d::*;
use super::soft3d::*;
use super::wire::*;
use super::PhysicsWorldConfig;
use parking_lot::Mutex;
use rapier3d::dynamics::{
    MassProperties,
    CCDSolver, CoefficientCombineRule, FixedJointBuilder, GenericJoint, GenericJointBuilder,
    ImpulseJointHandle, ImpulseJointSet, IntegrationParameters, IslandManager, JointAxesMask,
    JointAxis, MotorModel, MultibodyJointHandle, MultibodyJointSet, PrismaticJointBuilder, RevoluteJointBuilder,
    RigidBodyBuilder, RigidBodyHandle, RigidBodySet, RigidBodyType, RopeJointBuilder,
    SoftBodyTearEvent, SoftBodySet, SphericalJointBuilder, SpringJointBuilder,
};
use rapier3d::geometry::{
    ActiveCollisionTypes, BoundingVolume, ColliderBuilder, ColliderHandle, ColliderSet,
    CollisionEvent, ContactPair, DefaultBroadPhase, NarrowPhase, SharedGeometryHandle, SolverFlags,
};
use rapier3d::math::{Pose, Vector};
use rapier3d::pipeline::{
    ActiveEvents, ActiveHooks, CollisionPipeline, EventHandler, PairFilterContext, PhysicsHooks,
    PhysicsPipeline,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct KccConfig3D {
    pub offset: f32,
    pub max_slope_climb_angle: f32,
    pub min_slope_slide_angle: f32,
    pub autostep_max_height: f32,
    pub autostep_min_width: f32,
    pub snap_to_ground: f32,
    pub slide_enabled: bool,
    pub apply_impulses_to_dynamic: bool,
    pub autostep_include_dynamic: bool,
    pub explicit_mass: Option<f32>,
    pub up: [f32; 3],
}

impl Default for KccConfig3D {
    fn default() -> Self {
        Self {
            offset: 0.02,
            max_slope_climb_angle: 45.0_f32.to_radians(),
            min_slope_slide_angle: 30.0_f32.to_radians(),
            autostep_max_height: 0.0,
            autostep_min_width: 0.0,
            snap_to_ground: 0.0,
            slide_enabled: true,
            apply_impulses_to_dynamic: true,
            autostep_include_dynamic: false,
            explicit_mass: None,
            up: [0.0, 1.0, 0.0],
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct RawEventItem {
    kind: u32,
    c1: ColliderHandle,
    c2: ColliderHandle,
    total_force_mag: f32,
    max_normal_impulse: f32,
}

#[derive(Default)]
struct VecEventCollector3D {
    items: Mutex<Vec<RawEventItem>>,
}

impl VecEventCollector3D {
    fn clear(&self) {
        self.items.lock().clear();
    }
}

impl EventHandler for VecEventCollector3D {
    fn handle_collision_event(
        &self,
        _bodies: &RigidBodySet,
        colliders: &ColliderSet,
        event: CollisionEvent,
        _contact_pair: Option<&ContactPair>,
    ) {
        let (c1, c2, started) = match event {
            CollisionEvent::Started(a, b, _) => (a, b, true),
            CollisionEvent::Stopped(a, b, _) => (a, b, false),
        };
        let is_sensor = colliders.get(c1).is_some_and(|c| c.is_sensor())
            || colliders.get(c2).is_some_and(|c| c.is_sensor());
        let kind = match (is_sensor, started) {
            (false, true) => EVENT_COLLISION_STARTED,
            (false, false) => EVENT_COLLISION_STOPPED,
            (true, true) => EVENT_SENSOR_ENTERED,
            (true, false) => EVENT_SENSOR_EXITED,
        };
        self.items.lock().push(RawEventItem {
            kind,
            c1,
            c2,
            total_force_mag: 0.0,
            max_normal_impulse: 0.0,
        });
    }

    fn handle_contact_force_event(
        &self,
        _dt: f32,
        _bodies: &RigidBodySet,
        _colliders: &ColliderSet,
        contact_pair: &ContactPair,
        total_force_magnitude: f32,
    ) {
        let max_imp = contact_pair.max_impulse().0;
        self.items.lock().push(RawEventItem {
            kind: EVENT_CONTACT_FORCE,
            c1: contact_pair.collider1,
            c2: contact_pair.collider2,
            total_force_mag: total_force_magnitude,
            max_normal_impulse: max_imp,
        });
    }

    fn handle_soft_body_tear_event(
        &self,
        _soft_bodies: &SoftBodySet,
        _event: &SoftBodyTearEvent,
    ) {
        self.items.lock().push(RawEventItem {
            kind: EVENT_SOFT_BODY_TEAR,
            c1: ColliderHandle::invalid(),
            c2: ColliderHandle::invalid(),
            total_force_mag: 0.0,
            max_normal_impulse: 0.0,
        });
    }
}

#[derive(Serialize)]
struct Snapshot3DRef<'a> {
    gravity: &'a Vector,
    integration_parameters: &'a IntegrationParameters,
    islands: &'a IslandManager,
    broad_phase: &'a DefaultBroadPhase,
    narrow_phase: &'a NarrowPhase,
    bodies: &'a RigidBodySet,
    colliders: &'a ColliderSet,
    impulse_joints: &'a ImpulseJointSet,
    multibody_joints: &'a MultibodyJointSet,
    soft_bodies: &'a SoftBodySet,
    entity_to_body: &'a HashMap<u32, RigidBodyHandle>,
    body_to_entity: &'a HashMap<RigidBodyHandle, u32>,
    collider_to_handle: &'a HashMap<u32, ColliderHandle>,
    handle_to_collider: &'a HashMap<ColliderHandle, u32>,
    collider_parent_entity: &'a HashMap<u32, u32>,
    joint_to_handle: &'a HashMap<u32, (ImpulseJointHandle, u8)>,
    multibody_to_handle: &'a HashMap<u32, MultibodyJointHandle>,
    geometry_to_handle: &'a HashMap<u32, SharedGeometryHandle>,
    soft_map: &'a HashMap<u32, SoftRecord3D>,
    kcc_configs: &'a HashMap<u32, KccConfig3D>,
    prev_sleeping: &'a HashMap<u32, bool>,
    fixed_step: u64,
    last_step_dt: f32,
}

#[derive(Deserialize)]
struct Snapshot3DOwned {
    gravity: Vector,
    integration_parameters: IntegrationParameters,
    islands: IslandManager,
    broad_phase: DefaultBroadPhase,
    narrow_phase: NarrowPhase,
    bodies: RigidBodySet,
    colliders: ColliderSet,
    impulse_joints: ImpulseJointSet,
    multibody_joints: MultibodyJointSet,
    soft_bodies: SoftBodySet,
    entity_to_body: HashMap<u32, RigidBodyHandle>,
    body_to_entity: HashMap<RigidBodyHandle, u32>,
    collider_to_handle: HashMap<u32, ColliderHandle>,
    handle_to_collider: HashMap<ColliderHandle, u32>,
    collider_parent_entity: HashMap<u32, u32>,
    joint_to_handle: HashMap<u32, (ImpulseJointHandle, u8)>,
    #[serde(default)]
    multibody_to_handle: HashMap<u32, MultibodyJointHandle>,
    geometry_to_handle: HashMap<u32, SharedGeometryHandle>,
    soft_map: HashMap<u32, SoftRecord3D>,
    kcc_configs: HashMap<u32, KccConfig3D>,
    prev_sleeping: HashMap<u32, bool>,
    fixed_step: u64,
    last_step_dt: f32,
}

pub struct World3D {
    pub gravity: Vector,
    pub integration_parameters: IntegrationParameters,
    pub physics_pipeline: PhysicsPipeline,
    pub collision_pipeline: CollisionPipeline,
    pub islands: IslandManager,
    pub broad_phase: DefaultBroadPhase,
    pub narrow_phase: NarrowPhase,
    pub bodies: RigidBodySet,
    pub colliders: ColliderSet,
    pub impulse_joints: ImpulseJointSet,
    pub multibody_joints: MultibodyJointSet,
    pub soft_bodies: SoftBodySet,
    pub ccd_solver: CCDSolver,

    pub entity_to_body: HashMap<u32, RigidBodyHandle>,
    pub body_to_entity: HashMap<RigidBodyHandle, u32>,
    pub collider_to_handle: HashMap<u32, ColliderHandle>,
    pub handle_to_collider: HashMap<ColliderHandle, u32>,
    pub collider_parent_entity: HashMap<u32, u32>,
    pub joint_to_handle: HashMap<u32, (ImpulseJointHandle, u8)>,
    pub multibody_to_handle: HashMap<u32, MultibodyJointHandle>,
    pub geometry_to_handle: HashMap<u32, SharedGeometryHandle>,
    pub soft_map: HashMap<u32, SoftRecord3D>,
    pub kcc_configs: HashMap<u32, KccConfig3D>,
    pub prev_sleeping: HashMap<u32, bool>,

    pub fixed_step: u64,
    pub last_step_dt: f32,

    pub retired_colliders: HashMap<ColliderHandle, (u32, u32)>,
    pub hook_contact_overrides: HashMap<(u32, u32), i32>,
    pub hook_inter_overrides: HashMap<(u32, u32), bool>,

    event_collector: VecEventCollector3D,
    pose_scratch: Vec<(u32, [f32; 3], [f32; 4], [f32; 3], [f32; 3])>,
    sleep_scratch: Vec<(u32, u32)>,
    event_scratch: Vec<(u32, u32, u32, u32, u32, f32, f32, u32)>,
    wind_scratch: Vec<Vector>,
}

struct Fxp1Hooks3D<'a> {
    handle_to_collider: &'a HashMap<ColliderHandle, u32>,
    contact_overrides: &'a HashMap<(u32, u32), i32>,
    inter_overrides: &'a HashMap<(u32, u32), bool>,
}

impl PhysicsHooks for Fxp1Hooks3D<'_> {
    fn filter_contact_pair(&self, ctx: &PairFilterContext) -> Option<SolverFlags> {
        if self.contact_overrides.is_empty() {
            return Some(SolverFlags::COMPUTE_RIGID_IMPULSES);
        }
        let (Some(&k1), Some(&k2)) = (
            self.handle_to_collider.get(&ctx.collider1),
            self.handle_to_collider.get(&ctx.collider2),
        ) else {
            return Some(SolverFlags::COMPUTE_RIGID_IMPULSES);
        };
        let key = if k1 <= k2 { (k1, k2) } else { (k2, k1) };
        match self.contact_overrides.get(&key).copied() {
            Some(v) if v < 0 => None,
            Some(v) => Some(SolverFlags::from_bits_truncate(v as u32)),
            None => Some(SolverFlags::COMPUTE_RIGID_IMPULSES),
        }
    }

    fn filter_intersection_pair(&self, ctx: &PairFilterContext) -> bool {
        if self.inter_overrides.is_empty() {
            return true;
        }
        let (Some(&k1), Some(&k2)) = (
            self.handle_to_collider.get(&ctx.collider1),
            self.handle_to_collider.get(&ctx.collider2),
        ) else {
            return true;
        };
        let key = if k1 <= k2 { (k1, k2) } else { (k2, k1) };
        self.inter_overrides.get(&key).copied().unwrap_or(true)
    }
}

impl World3D {
    pub fn new(cfg: &PhysicsWorldConfig) -> Self {
        let mut w = Self {
            gravity: vec3(cfg.gravity),
            integration_parameters: IntegrationParameters::default(),
            physics_pipeline: PhysicsPipeline::new(),
            collision_pipeline: CollisionPipeline::new(),
            islands: IslandManager::new(),
            broad_phase: DefaultBroadPhase::default(),
            narrow_phase: NarrowPhase::new(),
            bodies: RigidBodySet::new(),
            colliders: ColliderSet::new(),
            impulse_joints: ImpulseJointSet::new(),
            multibody_joints: MultibodyJointSet::new(),
            soft_bodies: SoftBodySet::new(),
            ccd_solver: CCDSolver::new(),
            entity_to_body: HashMap::new(),
            body_to_entity: HashMap::new(),
            collider_to_handle: HashMap::new(),
            handle_to_collider: HashMap::new(),
            collider_parent_entity: HashMap::new(),
            joint_to_handle: HashMap::new(),
            multibody_to_handle: HashMap::new(),
            geometry_to_handle: HashMap::new(),
            soft_map: HashMap::new(),
            kcc_configs: HashMap::new(),
            prev_sleeping: HashMap::new(),
            fixed_step: 0,
            last_step_dt: cfg.dt,
            retired_colliders: HashMap::new(),
            hook_contact_overrides: HashMap::new(),
            hook_inter_overrides: HashMap::new(),
            event_collector: VecEventCollector3D::default(),
            pose_scratch: Vec::with_capacity(256),
            sleep_scratch: Vec::with_capacity(64),
            event_scratch: Vec::with_capacity(64),
            wind_scratch: Vec::new(),
        };
        w.physics_pipeline.counters.enable();
        w.apply_config(cfg);
        w
    }

    pub fn apply_config(&mut self, cfg: &PhysicsWorldConfig) {
        self.gravity = vec3(cfg.gravity);
        self.integration_parameters.dt = cfg.dt;
        self.integration_parameters.num_solver_iterations = cfg.solver_iterations as usize;
        self.integration_parameters.soft_bodies.simd_quads = cfg.effective_soft_simd();
        self.integration_parameters.simd_constraints = cfg.effective_simd_constraints();
    }

    #[inline]
    pub fn collider_key_of(&self, ch: ColliderHandle) -> u32 {
        self.handle_to_collider
            .get(&ch)
            .copied()
            .or_else(|| self.retired_colliders.get(&ch).map(|&(ck, _)| ck))
            .unwrap_or(u32::MAX)
    }

    #[inline]
    pub fn entity_for_collider(&self, ch: ColliderHandle) -> u32 {
        if let Some(&ck) = self.handle_to_collider.get(&ch) {
            if let Some(&ent) = self.collider_parent_entity.get(&ck) {
                return ent;
            }
        }
        if let Some(&(_, ent)) = self.retired_colliders.get(&ch) {
            return ent;
        }
        if let Some(co) = self.colliders.get(ch) {
            if let Some(bh) = co.parent() {
                if let Some(&ent) = self.body_to_entity.get(&bh) {
                    return ent;
                }
            }
        }
        u32::MAX
    }

    fn combine_rule(tag: u8) -> CoefficientCombineRule {
        match tag {
            1 => CoefficientCombineRule::Min,
            2 => CoefficientCombineRule::Multiply,
            3 => CoefficientCombineRule::Max,
            _ => CoefficientCombineRule::Average,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn exec_stream(
        &mut self,
        r: &mut ByteReader<'_>,
        cmd_count: usize,
        header_flags: u16,
        pool: Option<&Arc<rayon::ThreadPool>>,
        pool_threads: usize,
        mut deterministic: bool,
        mut parallel_threshold: u32,
        pending_cfg: &mut Option<PhysicsWorldConfig>,
        used_parallel_out: &mut bool,
        out_buf: &mut Vec<u8>,
    ) -> WireResult<()> {
        let sync_start = Instant::now();
        self.event_scratch.clear();
        let mut sync_elapsed_ms = 0.0f32;
        let mut step_ran = false;
        let mut step_used_parallel = false;

        for _ in 0..cmd_count {
            let (opcode, rec_flags, payload) = r.read_aligned_record()?;
            match opcode {
                OP_SET_WORLD_CONFIG => {
                    let cfg = if (rec_flags & 1) != 0 {
                        let s = std::str::from_utf8(payload).map_err(|_| {
                            PhysicsWireError::new(
                                PhysicsErrorCode::InvalidConfig,
                                "utf8",
                                "invalid UTF-8 in SET_WORLD_CONFIG JSON",
                            )
                        })?;
                        PhysicsWorldConfig::parse_json(s)?
                    } else {
                        PhysicsWorldConfig::decode_binary(payload)?
                    };
                    self.apply_config(&cfg);
                    deterministic = cfg.deterministic;
                    parallel_threshold = cfg.parallel_body_threshold;
                    *pending_cfg = Some(cfg);
                }
                OP_UPSERT_RIGID_BODY => self.cmd_upsert_rigid_body(payload)?,
                OP_REMOVE_RIGID_BODY => self.cmd_remove_rigid_bodies(payload)?,
                OP_SET_BODY_POSE_VEL_BATCH => self.cmd_set_pose_vel_batch(payload)?,
                OP_APPLY_FORCES_IMPULSES_BATCH => self.cmd_apply_forces_batch(payload)?,
                OP_UPSERT_SHARED_GEOMETRY => self.cmd_upsert_shared_geometry(payload)?,
                OP_UPDATE_VOXEL_REGION_DELTA => self.cmd_update_voxel_delta(payload)?,
                OP_RELEASE_SHARED_GEOMETRY => self.cmd_release_shared_geometry(payload)?,
                OP_UPSERT_COLLIDER => self.cmd_upsert_collider(payload)?,
                OP_REMOVE_COLLIDER => self.cmd_remove_colliders(payload)?,
                OP_UPSERT_JOINT => self.cmd_upsert_joint(payload)?,
                OP_UPDATE_JOINT_DRIVE => self.cmd_update_joint_drive(payload)?,
                OP_REMOVE_JOINT => self.cmd_remove_joints(payload)?,
                OP_UPSERT_DEFORMABLE => {
                    let mut pr = ByteReader::new(payload);
                    upsert_deformable_3d(
                        &mut pr,
                        &mut self.soft_map,
                        &mut self.islands,
                        &mut self.bodies,
                        &mut self.colliders,
                        &mut self.impulse_joints,
                        &mut self.multibody_joints,
                        &mut self.soft_bodies,
                        &mut self.entity_to_body,
                        &mut self.body_to_entity,
                        &mut self.collider_to_handle,
                        &mut self.handle_to_collider,
                        &mut self.collider_parent_entity,
                    )?;
                }
                OP_UPDATE_DEFORMABLE_PARAMS => {
                    let mut pr = ByteReader::new(payload);
                    update_deformable_params_3d(
                        &mut pr,
                        &mut self.soft_map,
                        &self.entity_to_body,
                        &self.bodies,
                        &mut self.soft_bodies,
                        &mut self.wind_scratch,
                    )?;
                }
                OP_REMOVE_DEFORMABLE => self.cmd_remove_deformables(payload)?,
                OP_UPSERT_KCC => self.cmd_upsert_kcc(payload)?,
                OP_REMOVE_KCC => self.cmd_remove_kcc(payload)?,
                OP_SET_HOOK_OVERRIDES => self.cmd_set_hook_overrides(payload)?,
                OP_STEP => {
                    sync_elapsed_ms += sync_start.elapsed().as_secs_f32() * 1000.0;
                    step_used_parallel = self.cmd_step(
                        payload,
                        pool,
                        pool_threads,
                        deterministic,
                        parallel_threshold,
                    )?;
                    step_ran = true;
                }
                _ => {
                    return Err(PhysicsWireError::new(
                        PhysicsErrorCode::UnknownOpcode,
                        "opcode",
                        format!("unknown FXP1 command opcode {opcode}"),
                    ))
                }
            }
        }
        if !step_ran {
            sync_elapsed_ms = sync_start.elapsed().as_secs_f32() * 1000.0;
        } else {
            *used_parallel_out = step_used_parallel;
        }
        self.encode_fxpr_response(header_flags, sync_elapsed_ms, step_used_parallel, out_buf);
        Ok(())
    }

    fn cmd_upsert_rigid_body(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let entity_key = r.read_u32()?;
        let body_type_tag = r.read_u8()?;
        let body_flags = r.read_u8()?;
        let axes_mask = r.read_u8()?;
        let dominance = r.read_i8()?;
        let pos = if (body_flags & 1) == 0 {
            r.read_raw_vec3()?
        } else {
            r.read_vec3("bodyPos")?
        };
        let rot = r.read_quat("bodyRot")?;
        let linvel = r.read_vec3("bodyLinvel")?;
        let angvel = r.read_vec3("bodyAngvel")?;
        let lin_damping = r.read_f32("linearDamping")?.max(0.0);
        let ang_damping = r.read_f32("angularDamping")?.max(0.0);
        let grav_scale = r.read_f32("gravityScale")?;
        let add_mass = r.read_f32("additionalMass")?.max(0.0);
        let extra_iters = if r.remaining() >= 4 {
            r.read_u32()? as usize
        } else {
            0
        };
        let soft_ccd = if r.remaining() >= 4 {
            r.read_f32("softCcdPrediction")?.max(0.0)
        } else {
            0.0
        };
        let preserve_pose_vel = (body_flags & 64) != 0;
        let has_ext_mass = (body_flags & 128) != 0;
        let ext_mass_info = if has_ext_mass && r.remaining() >= 44 {
            let mode = r.read_u32()?; // 1 = full MassProperties, 2 = recompute_from_colliders
            let com = r.read_vec3("addMassCom")?;
            let inertia = r.read_vec3("addMassInertia")?;
            let frame = r.read_quat("addMassFrame")?;
            Some((mode, com, inertia, frame))
        } else {
            None
        };

        let rb_type = match body_type_tag {
            0 => RigidBodyType::Fixed,
            2 => RigidBodyType::KinematicPositionBased,
            3 => RigidBodyType::KinematicVelocityBased,
            _ => RigidBodyType::Dynamic,
        };
        let enabled = (body_flags & 1) != 0;
        let ccd = (body_flags & 2) != 0;
        let can_sleep = (body_flags & 4) != 0;
        let sleeping = (body_flags & 8) != 0;
        let wake = (body_flags & 16) != 0;
        let use_mass = (body_flags & 32) != 0;

        if let Some(&bh) = self.entity_to_body.get(&entity_key) {
            if let Some(rb) = self.bodies.get_mut(bh) {
                if rb.body_type() != rb_type {
                    rb.set_body_type(rb_type, wake);
                }
                rb.set_enabled(enabled);
                if !preserve_pose_vel {
                    rb.set_position(Pose::from_parts(vec3(pos), rot3(rot)), wake);
                    rb.set_linvel(vec3(linvel), wake);
                    rb.set_angvel(vec3(angvel), wake);
                }
                rb.set_linear_damping(lin_damping);
                rb.set_angular_damping(ang_damping);
                rb.set_gravity_scale(grav_scale, wake);
                rb.enable_ccd(ccd);
                rb.set_soft_ccd_prediction(soft_ccd);
                rb.set_dominance_group(dominance);
                rb.set_additional_solver_iterations(extra_iters);
                rb.set_enabled_translations(
                    (axes_mask & 1) != 0,
                    (axes_mask & 2) != 0,
                    (axes_mask & 4) != 0,
                    wake,
                );
                rb.set_enabled_rotations(
                    (axes_mask & 8) != 0,
                    (axes_mask & 16) != 0,
                    (axes_mask & 32) != 0,
                    wake,
                );
                if let Some((mode, com, inertia, frame)) = ext_mass_info {
                    if (mode & 1) != 0 {
                        let mp = MassProperties::with_principal_inertia_frame(
                            vec3(com),
                            add_mass,
                            vec3(inertia),
                            rot3(frame),
                        );
                        rb.set_additional_mass_properties(mp, wake);
                    } else if use_mass {
                        rb.set_additional_mass(add_mass, wake);
                    }
                    if (mode & 2) != 0 {
                        rb.recompute_mass_properties_from_colliders(&self.colliders);
                    }
                } else if use_mass {
                    rb.set_additional_mass(add_mass, wake);
                }
                if sleeping && can_sleep {
                    rb.sleep();
                } else if wake {
                    rb.wake_up(true);
                }
                if wake && !sleeping {
                    self.islands.wake_up(&mut self.bodies, bh, true);
                }
                return Ok(());
            }
        }

        let mut builder = RigidBodyBuilder::new(rb_type)
            .enabled(enabled)
            .pose(Pose::from_parts(vec3(pos), rot3(rot)))
            .linvel(vec3(linvel))
            .angvel(vec3(angvel))
            .linear_damping(lin_damping)
            .angular_damping(ang_damping)
            .gravity_scale(grav_scale)
            .ccd_enabled(ccd)
            .soft_ccd_prediction(soft_ccd)
            .can_sleep(can_sleep)
            .sleeping(sleeping && can_sleep)
            .dominance_group(dominance)
            .additional_solver_iterations(extra_iters)
            .enabled_translations(
                (axes_mask & 1) != 0,
                (axes_mask & 2) != 0,
                (axes_mask & 4) != 0,
            )
            .enabled_rotations(
                (axes_mask & 8) != 0,
                (axes_mask & 16) != 0,
                (axes_mask & 32) != 0,
            )
            .user_data(entity_key as u128);
        if let Some((mode, com, inertia, frame)) = ext_mass_info {
            if (mode & 1) != 0 {
                let mp = MassProperties::with_principal_inertia_frame(
                    vec3(com),
                    add_mass,
                    vec3(inertia),
                    rot3(frame),
                );
                builder = builder.additional_mass_properties(mp);
            }
        } else if use_mass {
            builder = builder.additional_mass(add_mass);
        }
        let bh = self.bodies.insert(builder);
        self.entity_to_body.insert(entity_key, bh);
        self.body_to_entity.insert(bh, entity_key);
        self.prev_sleeping.insert(entity_key, sleeping && can_sleep);
        Ok(())
    }

    fn cmd_remove_rigid_bodies(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let entity_key = r.read_u32()?;
            self.kcc_configs.remove(&entity_key);
            self.prev_sleeping.remove(&entity_key);
            if let Some(bh) = self.entity_to_body.remove(&entity_key) {
                self.body_to_entity.remove(&bh);
                if let Some(rb) = self.bodies.get(bh) {
                    let attached: Vec<ColliderHandle> = rb.colliders().to_vec();
                    for ch in attached {
                        if let Some(ck) = self.handle_to_collider.remove(&ch) {
                            let pe = self.collider_parent_entity.remove(&ck).unwrap_or(entity_key);
                            self.retired_colliders.insert(ch, (ck, pe));
                            self.collider_to_handle.remove(&ck);
                        }
                    }
                }
                self.bodies.remove(
                    bh,
                    &mut self.islands,
                    &mut self.colliders,
                    &mut self.impulse_joints,
                    &mut self.multibody_joints,
                    &mut self.soft_bodies,
                    true,
                );
            }
        }
        Ok(())
    }

    fn cmd_set_pose_vel_batch(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let count = r.read_u32()? as usize;
        for _ in 0..count {
            let entity_key = r.read_u32()?;
            let mask = r.read_u32()?;
            let pos = r.read_vec3("batchPos")?;
            let rot = r.read_quat("batchRot")?;
            let lv = r.read_vec3("batchLinvel")?;
            let av = r.read_vec3("batchAngvel")?;
            let wake = (mask & 16) != 0;
            if let Some(srec) = self.soft_map.get(&entity_key) {
                if let Some(sb) = self.soft_bodies.get_mut(srec.handle) {
                    if wake && (mask & 32) == 0 {
                        sb.wake_up();
                        self.prev_sleeping.insert(entity_key, false);
                    }
                }
            }
            let Some(&bh) = self.entity_to_body.get(&entity_key) else {
                continue;
            };
            let Some(rb) = self.bodies.get_mut(bh) else {
                continue;
            };
            if (mask & 1) != 0 {
                rb.set_position(Pose::from_parts(vec3(pos), rot3(rot)), wake);
            }
            if (mask & 2) != 0 {
                rb.set_next_kinematic_position(Pose::from_parts(vec3(pos), rot3(rot)));
            }
            if (mask & 4) != 0 {
                rb.set_linvel(vec3(lv), wake);
            }
            if (mask & 8) != 0 {
                rb.set_angvel(vec3(av), wake);
            }
            if (mask & 64) != 0 {
                rb.reset_forces(wake);
                rb.reset_torques(wake);
            }
            if (mask & 32) != 0 {
                rb.sleep();
                self.prev_sleeping.insert(entity_key, true);
            } else if wake {
                rb.wake_up(true);
                self.islands.wake_up(&mut self.bodies, bh, true);
                self.prev_sleeping.insert(entity_key, false);
            }
        }
        Ok(())
    }

    fn cmd_apply_forces_batch(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let count = r.read_u32()? as usize;
        for _ in 0..count {
            let entity_key = r.read_u32()?;
            let kind = r.read_u8()?;
            let wake = r.read_u8()? != 0;
            let _pad = r.read_u16()?;
            let v = vec3(r.read_vec3("forceVec")?);
            let pt = vec3(r.read_vec3("forcePoint")?);
            let Some(&bh) = self.entity_to_body.get(&entity_key) else {
                continue;
            };
            let Some(rb) = self.bodies.get_mut(bh) else {
                continue;
            };
            match kind {
                0 => rb.add_force(v, wake),
                1 => rb.add_torque(v, wake),
                2 => rb.apply_impulse(v, wake),
                3 => rb.apply_torque_impulse(v, wake),
                4 => rb.add_force_at_point(v, pt, wake),
                5 => rb.apply_impulse_at_point(v, pt, wake),
                6 => rb.reset_forces(wake),
                7 => rb.reset_torques(wake),
                _ => {}
            }
            if wake {
                self.islands.wake_up(&mut self.bodies, bh, true);
            }
        }
        Ok(())
    }

    fn cmd_upsert_shared_geometry(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let geom_key = r.read_u32()?;
        let flags = r.read_u32()?;
        if (flags & 1) != 0 {
            let gh = *self.geometry_to_handle.get(&geom_key).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "geometryKey",
                    "shared geometry handle missing for heightfield patch",
                )
            })?;
            let count = r.read_u32()? as usize;
            let mut indices = Vec::with_capacity(count);
            for _ in 0..count {
                indices.push(r.read_u32()?);
            }
            let mut values = Vec::with_capacity(count);
            for _ in 0..count {
                values.push(r.read_f32("heightfieldValue")?);
            }
            if !self
                .colliders
                .shared_geometry
                .write_heightfield(gh, &indices, &values)
            {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "writeHeightfield",
                    "shared heightfield rejected regional height patch",
                ));
            }
            return Ok(());
        }

        let shape = decode_shape_3d(&mut r, [1.0, 1.0, 1.0])?;
        if let Some(&gh) = self.geometry_to_handle.get(&geom_key) {
            if self.colliders.shared_geometry.adopt(gh, shape.clone()) {
                return Ok(());
            }
        }
        let gh = self.colliders.shared_geometry.insert(shape);
        self.geometry_to_handle.insert(geom_key, gh);
        Ok(())
    }

    fn cmd_update_voxel_delta(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let target_key = r.read_u32()?;
        let target_kind = r.read_u8()?;
        let _pad = [r.read_u8()?, r.read_u8()?, r.read_u8()?];
        let rem_count = r.read_u32()? as usize;
        let add_count = r.read_u32()? as usize;
        if rem_count + add_count > 65_536 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "voxelDeltaCount",
                "voxel delta batch exceeds 65536 cells",
            ));
        }
        let mut removed = Vec::with_capacity(rem_count);
        for _ in 0..rem_count {
            removed.push([r.read_i32()?, r.read_i32()?, r.read_i32()?]);
        }
        let mut added = Vec::with_capacity(add_count);
        for _ in 0..add_count {
            added.push([r.read_i32()?, r.read_i32()?, r.read_i32()?]);
        }
        if target_kind == 0 {
            let gh = *self.geometry_to_handle.get(&target_key).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "geometryKey",
                    format!("shared geometry {target_key} not found"),
                )
            })?;
            apply_voxel_delta_shared_3d(&mut self.colliders, gh, &removed, &added)?;
        } else {
            let ch = *self.collider_to_handle.get(&target_key).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::EntityNotFound,
                    "colliderKey",
                    format!("collider {target_key} not found"),
                )
            })?;
            apply_voxel_delta_collider_3d(&mut self.colliders, ch, &removed, &added)?;
            // Wake sleeping dynamic bodies whose AABB overlaps the edited voxel collider so lost support drops immediately!
            if let (Some(co), Some(sh)) = (self.colliders.get(ch), self.colliders.resolved_shape(ch)) {
                let mut aabb = co.compute_aabb(sh.as_ref());
                let pad = Vector::splat(0.5);
                aabb.mins -= pad;
                aabb.maxs += pad;
                let mut to_wake = Vec::new();
                for (och, other_co) in self.colliders.iter() {
                    if let (Some(bh), Some(osh)) = (other_co.parent(), self.colliders.resolved_shape(och)) {
                        if other_co.compute_aabb(osh.as_ref()).intersects(&aabb) {
                            to_wake.push(bh);
                        }
                    }
                }
                for bh in to_wake {
                    self.islands.wake_up(&mut self.bodies, bh, true);
                }
            }
        }
        Ok(())
    }

    fn cmd_release_shared_geometry(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let geom_key = r.read_u32()?;
            if let Some(&gh) = self.geometry_to_handle.get(&geom_key) {
                if self.colliders.shared_geometry.remove(gh) {
                    self.geometry_to_handle.remove(&geom_key);
                }
            }
        }
        Ok(())
    }

    fn cmd_upsert_collider(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let collider_key = r.read_u32()?;
        let parent_entity = r.read_u32()?;
        let cflags = r.read_u8()?;
        let fric_rule = Self::combine_rule(r.read_u8()?);
        let rest_rule = Self::combine_rule(r.read_u8()?);
        let _pad0 = r.read_u8()?;
        let active_events_bits = r.read_u16()? as u32;
        let active_hooks_bits = r.read_u16()? as u32;
        let active_col_types_bits = r.read_u16()?;
        let _pad1 = r.read_u16()?;
        let local_pos = r.read_vec3("colliderPos")?;
        let local_rot = r.read_quat("colliderRot")?;
        let scale = r.read_vec3("colliderScale")?;
        let friction = r.read_f32("friction")?.max(0.0);
        let restitution = r.read_f32("restitution")?.max(0.0);
        let density_or_mass = r.read_f32("densityOrMass")?.max(0.0);
        let contact_skin = r.read_f32("contactSkin")?.max(0.0);
        let force_threshold = r.read_f32("contactForceThreshold")?.max(0.0);
        let col_groups = unpack_groups_3d(r.read_u32()?);
        let sol_groups = unpack_groups_3d(r.read_u32()?);

        let (abs_scale, _odd_neg, any_zero_scale) = sanitize_scale_3d(scale);
        let enabled = ((cflags & 1) != 0) && !any_zero_scale;
        let is_sensor = (cflags & 2) != 0;
        let use_shared = (cflags & 4) != 0;
        let explicit_mass = (cflags & 8) != 0;

        let shared_geom_handle = if use_shared {
            let gk = r.read_u32()?;
            Some(*self.geometry_to_handle.get(&gk).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "sharedGeometryKey",
                    format!("shared geometry {gk} not found"),
                )
            })?)
        } else {
            None
        };

        let inline_shape = if !use_shared {
            Some(decode_shape_3d(&mut r, scale)?)
        } else {
            None
        };
        let explicit_mprops = if (cflags & 16) != 0 && r.remaining() >= 40 {
            let com = r.read_vec3("colMassCom")?;
            let inertia = r.read_vec3("colMassInertia")?;
            let frame = r.read_quat("colMassFrame")?;
            Some(MassProperties::with_principal_inertia_frame(
                vec3(com),
                density_or_mass,
                vec3(inertia),
                rot3(frame),
            ))
        } else {
            None
        };

        let active_events =
            ActiveEvents::from_bits(active_events_bits).unwrap_or(ActiveEvents::empty());
        let active_hooks =
            ActiveHooks::from_bits(active_hooks_bits).unwrap_or(ActiveHooks::empty());
        let active_types = if active_col_types_bits == 0 {
            ActiveCollisionTypes::default()
        } else {
            ActiveCollisionTypes::from_bits(active_col_types_bits)
                .unwrap_or(ActiveCollisionTypes::default())
        };
        let target_parent_bh = if parent_entity != u32::MAX {
            Some(*self.entity_to_body.get(&parent_entity).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::EntityNotFound,
                    "parentEntityKey",
                    format!("collider parent rigid body {parent_entity} not found"),
                )
            })?)
        } else {
            None
        };

        if let Some(&existing_ch) = self.collider_to_handle.get(&collider_key) {
            let same_parent = self
                .colliders
                .get(existing_ch)
                .is_some_and(|co| co.parent() == target_parent_bh);
            if same_parent {
                let is_soft_surface = self
                    .soft_map
                    .values()
                    .any(|rec| rec.surface_collider_key == collider_key);
                let local_pose = Pose::from_parts(vec3(local_pos), rot3(local_rot));
                if let Some(co) = self.colliders.get_mut(existing_ch) {
                    co.set_enabled(enabled);
                    co.set_sensor(is_sensor);
                    if !is_soft_surface {
                        if target_parent_bh.is_some() {
                            co.set_position_wrt_parent(local_pose);
                        } else {
                            co.set_position(local_pose);
                        }
                    }
                    co.set_friction(friction);
                    co.set_friction_combine_rule(fric_rule);
                    co.set_restitution(restitution);
                    co.set_restitution_combine_rule(rest_rule);
                    co.set_contact_skin(contact_skin);
                    co.set_contact_force_event_threshold(force_threshold);
                    co.set_collision_groups(col_groups);
                    co.set_solver_groups(sol_groups);
                    co.set_active_events(active_events);
                    co.set_active_hooks(active_hooks);
                    co.set_active_collision_types(active_types);
                    if !is_soft_surface {
                        if let Some(shape) = inline_shape {
                            co.set_shape(shape);
                        }
                        if let Some(mp) = explicit_mprops {
                            co.set_mass_properties(mp);
                        } else if explicit_mass {
                            co.set_mass(density_or_mass);
                        } else {
                            co.set_density(density_or_mass);
                        }
                    }
                }
                if !is_soft_surface {
                    if let Some(pbh) = target_parent_bh {
                        if let Some(rb) = self.bodies.get(pbh) {
                            let world_pose = rb.position() * local_pose;
                            if let Some(co) = self.colliders.get_mut(existing_ch) {
                                co.set_position(world_pose);
                            }
                        }
                    }
                    if let Some(gh) = shared_geom_handle {
                        if !self
                            .colliders
                            .bind_shared_geometry(existing_ch, gh, vec3(abs_scale))
                        {
                            return Err(PhysicsWireError::new(
                                PhysicsErrorCode::ColliderBuildFailed,
                                "bindSharedGeometry",
                                "failed to bind collider to shared geometry",
                            ));
                        }
                    }
                    if let Some(pbh) = target_parent_bh {
                        if let Some(rb) = self.bodies.get_mut(pbh) {
                            rb.recompute_mass_properties_from_colliders(&self.colliders);
                        }
                    }
                }
                return Ok(());
            }
            let prev_pe = self
                .collider_parent_entity
                .remove(&collider_key)
                .unwrap_or(collider_key);
            self.retired_colliders
                .insert(existing_ch, (collider_key, prev_pe));
            self.collider_to_handle.remove(&collider_key);
            self.handle_to_collider.remove(&existing_ch);
            self.colliders.remove(
                existing_ch,
                &mut self.islands,
                &mut self.bodies,
                &mut self.soft_bodies,
                true,
            );
        }

        let placeholder_shape = inline_shape
            .unwrap_or_else(|| rapier3d::geometry::SharedShape::ball(0.5));

        let mut cb = ColliderBuilder::new(placeholder_shape)
            .enabled(enabled)
            .sensor(is_sensor)
            .position(Pose::from_parts(vec3(local_pos), rot3(local_rot)))
            .friction(friction)
            .friction_combine_rule(fric_rule)
            .restitution(restitution)
            .restitution_combine_rule(rest_rule)
            .contact_skin(contact_skin)
            .contact_force_event_threshold(force_threshold)
            .collision_groups(col_groups)
            .solver_groups(sol_groups)
            .active_events(active_events)
            .active_hooks(active_hooks)
            .active_collision_types(active_types)
            .user_data(collider_key as u128);
        cb = if let Some(mp) = explicit_mprops {
            cb.mass_properties(mp)
        } else if explicit_mass {
            cb.mass(density_or_mass)
        } else {
            cb.density(density_or_mass)
        };

        let ch = if let Some(pbh) = target_parent_bh {
            self.collider_parent_entity.insert(collider_key, parent_entity);
            self.colliders.insert_with_parent(cb, pbh, &mut self.bodies)
        } else {
            self.collider_parent_entity.insert(collider_key, collider_key);
            self.colliders.insert(cb)
        };

        if let Some(gh) = shared_geom_handle {
            if !self
                .colliders
                .bind_shared_geometry(ch, gh, vec3(abs_scale))
            {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::ColliderBuildFailed,
                    "bindSharedGeometry",
                    "failed to bind collider to shared geometry",
                ));
            }
        }
        self.collider_to_handle.insert(collider_key, ch);
        self.handle_to_collider.insert(ch, collider_key);
        Ok(())
    }

    fn cmd_remove_colliders(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let ck = r.read_u32()?;
            let pe = self.collider_parent_entity.remove(&ck).unwrap_or(ck);
            if let Some(ch) = self.collider_to_handle.remove(&ck) {
                self.handle_to_collider.remove(&ch);
                self.retired_colliders.insert(ch, (ck, pe));
                self.colliders
                    .remove(ch, &mut self.islands, &mut self.bodies, &mut self.soft_bodies, true);
            }
        }
        Ok(())
    }

    fn cmd_upsert_joint(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let joint_key = r.read_u32()?;
        let entity_a = r.read_u32()?;
        let entity_b = r.read_u32()?;
        let kind = r.read_u8()?;
        let jflags = r.read_u8()?;
        let drive_mode = r.read_u8()?;
        let _pad = r.read_u8()?;
        let anchor_a = vec3(r.read_vec3("anchorA")?);
        let anchor_b = vec3(r.read_vec3("anchorB")?);
        let frame_rot_a = rot3(r.read_quat("frameRotA")?);
        let frame_rot_b = rot3(r.read_quat("frameRotB")?);
        let axis_a_raw = vec3(r.read_vec3("axisA")?);
        let axis_b_raw = vec3(r.read_vec3("axisB")?);
        let limit_min = r.read_f32("limitMin")?;
        let limit_max = r.read_f32("limitMax")?;
        let spring_stiff = r.read_f32("springStiffness")?.max(0.0);
        let spring_damp = r.read_f32("springDamping")?.max(0.0);
        let drive_target = r.read_f32("driveTarget")?;
        let drive_stiff = r.read_f32("driveStiffness")?.max(0.0);
        let drive_damp = r.read_f32("driveDamping")?.max(0.0);
        let drive_max_force = r.read_f32("driveMaxForce")?.max(0.0);

        if entity_a == entity_b {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::JointBuildFailed,
                "sameBody",
                "joint cannot connect a body to itself",
            ));
        }
        let b1 = *self.entity_to_body.get(&entity_a).ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::EntityNotFound,
                "entityA",
                format!("joint body A ({entity_a}) not found"),
            )
        })?;
        let b2 = *self.entity_to_body.get(&entity_b).ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::EntityNotFound,
                "entityB",
                format!("joint body B ({entity_b}) not found"),
            )
        })?;

        if let Some((prev_jh, _)) = self.joint_to_handle.remove(&joint_key) {
            self.impulse_joints.remove(prev_jh, true);
        }
        if let Some(prev_mh) = self.multibody_to_handle.remove(&joint_key) {
            self.multibody_joints.remove(prev_mh, true);
        }

        let contacts_enabled = (jflags & 1) != 0;
        let limits_enabled = (jflags & 2) != 0;
        let force_based = (jflags & 4) != 0;

        let axis_a = axis_a_raw.try_normalize().unwrap_or(Vector::Y);
        let axis_b = axis_b_raw.try_normalize().unwrap_or(axis_a);

        let mut joint: GenericJoint = match kind {
            JOINT_FIXED => FixedJointBuilder::new()
                .local_frame1(Pose::from_parts(anchor_a, frame_rot_a))
                .local_frame2(Pose::from_parts(anchor_b, frame_rot_b))
                .contacts_enabled(contacts_enabled)
                .into(),
            JOINT_HINGE => {
                let mut g: GenericJoint = if (axis_a - axis_b).length_squared() > 1.0e-6 {
                    GenericJointBuilder::new(JointAxesMask::LOCKED_REVOLUTE_AXES)
                        .local_anchor1(anchor_a)
                        .local_anchor2(anchor_b)
                        .local_axis1(axis_a)
                        .local_axis2(axis_b)
                        .contacts_enabled(contacts_enabled)
                        .into()
                } else {
                    RevoluteJointBuilder::new(axis_a)
                        .local_anchor1(anchor_a)
                        .local_anchor2(anchor_b)
                        .contacts_enabled(contacts_enabled)
                        .into()
                };
                if limits_enabled {
                    g.set_limits(JointAxis::AngX, [limit_min, limit_max]);
                }
                Self::apply_motor_3d(
                    &mut g,
                    JointAxis::AngX,
                    drive_mode,
                    force_based,
                    drive_target,
                    drive_stiff,
                    drive_damp,
                    drive_max_force,
                );
                g
            }
            JOINT_SLIDER => {
                let mut builder = PrismaticJointBuilder::new(axis_a)
                    .local_anchor1(anchor_a)
                    .local_anchor2(anchor_b)
                    .contacts_enabled(contacts_enabled);
                if limits_enabled {
                    builder = builder.limits([limit_min, limit_max]);
                }
                let mut g: GenericJoint = builder.into();
                Self::apply_motor_3d(
                    &mut g,
                    JointAxis::LinX,
                    drive_mode,
                    force_based,
                    drive_target,
                    drive_stiff,
                    drive_damp,
                    drive_max_force,
                );
                g
            }
            JOINT_BALL => {
                let mut g: GenericJoint = SphericalJointBuilder::new()
                    .local_anchor1(anchor_a)
                    .local_anchor2(anchor_b)
                    .contacts_enabled(contacts_enabled)
                    .into();
                if limits_enabled {
                    g.set_limits(JointAxis::AngX, [limit_min, limit_max]);
                    g.set_limits(JointAxis::AngY, [limit_min, limit_max]);
                    g.set_limits(JointAxis::AngZ, [limit_min, limit_max]);
                }
                g
            }
            JOINT_DISTANCE => RopeJointBuilder::new(limit_max.max(0.0))
                .local_anchor1(anchor_a)
                .local_anchor2(anchor_b)
                .contacts_enabled(contacts_enabled)
                .into(),
            JOINT_SPRING => {
                let mut g: GenericJoint =
                    SpringJointBuilder::new(limit_min.max(0.0), spring_stiff, spring_damp)
                        .local_anchor1(anchor_a)
                        .local_anchor2(anchor_b)
                        .contacts_enabled(contacts_enabled)
                        .spring_model(if force_based {
                            MotorModel::ForceBased
                        } else {
                            MotorModel::AccelerationBased
                        })
                        .into();
                if drive_max_force > 0.0 {
                    g.set_motor_max_force(JointAxis::LinX, drive_max_force);
                }
                g
            }
            _ => {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::JointBuildFailed,
                    "jointKind",
                    format!("unknown joint kind {kind}"),
                ))
            }
        };
        joint.contacts_enabled = contacts_enabled;
        let is_multibody = (jflags & 8) != 0;
        let wake_up = (jflags & 16) == 0;
        if is_multibody {
            let Some(mh) = self.multibody_joints.insert(b1, b2, joint, wake_up) else {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::JointBuildFailed,
                    "multibodyLoop",
                    "multibody joint loop rejected",
                ));
            };
            self.multibody_to_handle.insert(joint_key, mh);
        } else {
            let jh = self.impulse_joints.insert(b1, b2, joint, wake_up);
            self.joint_to_handle.insert(joint_key, (jh, kind));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_motor_3d(
        g: &mut GenericJoint,
        axis: JointAxis,
        drive_mode: u8,
        force_based: bool,
        target: f32,
        stiffness: f32,
        damping: f32,
        max_force: f32,
    ) {
        if drive_mode == 0 {
            g.motor_axes.remove(axis.into());
            return;
        }
        let model = if force_based {
            MotorModel::ForceBased
        } else {
            MotorModel::AccelerationBased
        };
        g.set_motor_model(axis, model);
        match drive_mode {
            1 => {
                g.set_motor_velocity(axis, target, damping);
            }
            2 => {
                g.set_motor_position(axis, target, stiffness, damping);
            }
            _ => {}
        }
        g.set_motor_max_force(
            axis,
            if max_force > 0.0 {
                max_force
            } else {
                f32::MAX
            },
        );
    }

    fn cmd_update_joint_drive(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let joint_key = r.read_u32()?;
        let drive_mode = r.read_u8()?;
        let force_based = r.read_u8()? != 0;
        let wake = r.read_u8()? != 0;
        let axis_override = r.read_u8()?;
        let target = r.read_f32("driveTarget")?;
        let stiffness = r.read_f32("driveStiffness")?.max(0.0);
        let damping = r.read_f32("driveDamping")?.max(0.0);
        let max_force = r.read_f32("driveMaxForce")?.max(0.0);

        let &(jh, kind) = self.joint_to_handle.get(&joint_key).ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::EntityNotFound,
                "jointKey",
                format!("joint {joint_key} not found"),
            )
        })?;
        let joint = self.impulse_joints.get_mut(jh, wake).ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::EntityNotFound,
                "jointHandle",
                "native joint handle missing",
            )
        })?;
        let axis = match axis_override {
            0 => JointAxis::LinX,
            1 => JointAxis::LinY,
            2 => JointAxis::LinZ,
            3 => JointAxis::AngX,
            4 => JointAxis::AngY,
            5 => JointAxis::AngZ,
            _ => {
                if kind == JOINT_HINGE {
                    JointAxis::AngX
                } else {
                    JointAxis::LinX
                }
            }
        };
        let b1 = joint.body1();
        let b2 = joint.body2();
        Self::apply_motor_3d(
            &mut joint.data,
            axis,
            drive_mode,
            force_based,
            target,
            stiffness,
            damping,
            max_force,
        );
        if wake {
            self.islands.wake_up(&mut self.bodies, b1, true);
            self.islands.wake_up(&mut self.bodies, b2, true);
        }
        Ok(())
    }

    fn cmd_remove_joints(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let jk = r.read_u32()?;
            if let Some((jh, _)) = self.joint_to_handle.remove(&jk) {
                self.impulse_joints.remove(jh, true);
            }
            if let Some(mh) = self.multibody_to_handle.remove(&jk) {
                self.multibody_joints.remove(mh, true);
            }
        }
        Ok(())
    }

    fn cmd_remove_deformables(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let sk = r.read_u32()?;
            if let Some(rec) = self.soft_map.remove(&sk) {
                self.prev_sleeping.remove(&sk);
                unregister_soft_proxies_3d(
                    sk,
                    &rec,
                    &self.soft_bodies,
                    &self.bodies,
                    &mut self.entity_to_body,
                    &mut self.body_to_entity,
                    &mut self.collider_to_handle,
                    &mut self.handle_to_collider,
                    &mut self.collider_parent_entity,
                );
                let _ = self.soft_bodies.remove(
                    rec.handle,
                    &mut self.islands,
                    &mut self.bodies,
                    &mut self.colliders,
                    &mut self.impulse_joints,
                    &mut self.multibody_joints,
                );
            }
        }
        Ok(())
    }

    fn cmd_upsert_kcc(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let entity_key = r.read_u32()?;
        let flags = r.read_u32()?;
        let offset = r.read_f32("kccOffset")?.max(1.0e-4);
        let max_climb = r.read_f32("maxSlopeClimbAngle")?;
        let min_slide = r.read_f32("minSlopeSlideAngle")?;
        let autostep_h = r.read_f32("autostepMaxHeight")?.max(0.0);
        let autostep_w = r.read_f32("autostepMinWidth")?.max(0.0);
        let snap = r.read_f32("snapToGround")?.max(0.0);
        let mass = r.read_f32("characterMass")?.max(0.0);
        let raw_up = if r.remaining() >= 12 {
            r.read_vec3("kccUp")?
        } else {
            [0.0, 1.0, 0.0]
        };
        let up_v = vec3(raw_up);
        let up_len = up_v.length();
        if !up_len.is_finite() || up_len <= 1.0e-6 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::InvalidConfig,
                "kccUp",
                "KCC up direction must be a nonzero finite vector",
            ));
        }
        let up_n = up_v / up_len;
        let up = [up_n.x, up_n.y, up_n.z];
        self.kcc_configs.insert(
            entity_key,
            KccConfig3D {
                offset,
                max_slope_climb_angle: max_climb,
                min_slope_slide_angle: min_slide,
                autostep_max_height: autostep_h,
                autostep_min_width: autostep_w,
                snap_to_ground: snap,
                slide_enabled: (flags & 1) != 0,
                apply_impulses_to_dynamic: (flags & 2) != 0,
                autostep_include_dynamic: (flags & 4) != 0,
                explicit_mass: if (flags & 8) != 0 { Some(mass) } else { None },
                up,
            },
        );
        Ok(())
    }

    fn cmd_remove_kcc(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let ek = r.read_u32()?;
            self.kcc_configs.remove(&ek);
        }
        Ok(())
    }

    fn cmd_set_hook_overrides(&mut self, payload: &[u8]) -> WireResult<()> {
        self.hook_contact_overrides.clear();
        self.hook_inter_overrides.clear();
        let mut r = ByteReader::new(payload);
        let count = r.read_u32()? as usize;
        for _ in 0..count {
            let k1 = r.read_u32()?;
            let k2 = r.read_u32()?;
            let kind = r.read_u32()?;
            let val = r.read_i32()?;
            let key = if k1 <= k2 { (k1, k2) } else { (k2, k1) };
            if kind == 0 {
                self.hook_contact_overrides.insert(key, val);
            } else {
                self.hook_inter_overrides.insert(key, val != 0);
            }
        }
        Ok(())
    }

    fn cmd_step(
        &mut self,
        payload: &[u8],
        pool: Option<&Arc<rayon::ThreadPool>>,
        pool_threads: usize,
        deterministic: bool,
        parallel_threshold: u32,
    ) -> WireResult<bool> {
        let (dt_override, substeps) = if payload.is_empty() {
            (-1.0f32, 1u32)
        } else {
            let mut r = ByteReader::new(payload);
            let dto = r.read_f32("dtOverride")?;
            let sub = r.read_u32()?;
            (dto, sub)
        };

        if substeps == 0 {
            self.refresh_query_bvh_3d();
            return Ok(false);
        }
        self.event_collector.clear();

        let saved_dt = self.integration_parameters.dt;
        let step_dt = if dt_override > 0.0 {
            dt_override
        } else {
            saved_dt
        };
        self.integration_parameters.dt = step_dt;
        let mut any_parallel = false;

        for _ in 0..substeps.min(64) {
            let active_rigid = self.bodies.iter().filter(|(_, rb)| rb.is_enabled() && rb.is_dynamic() && !rb.is_sleeping()).count() as u32;
            let awake_dyn = active_rigid
                + (self.soft_bodies.iter().filter(|(_, sb)| !sb.is_sleeping()).count() as u32 * 32);
            let active_islands = if active_rigid >= parallel_threshold {
                2u32
            } else {
                u32::from(active_rigid > 0)
            };
            let use_parallel = !deterministic
                && pool_threads > 1
                && pool.is_some()
                && (awake_dyn >= parallel_threshold || active_islands >= 2);

            if use_parallel {
                self.physics_pipeline.set_thread_pool(pool.cloned());
                any_parallel = true;
            } else {
                self.physics_pipeline.clear_thread_pool();
            }

            let has_hooks = !self.hook_contact_overrides.is_empty()
                || !self.hook_inter_overrides.is_empty();
            if has_hooks {
                let hooks = Fxp1Hooks3D {
                    handle_to_collider: &self.handle_to_collider,
                    contact_overrides: &self.hook_contact_overrides,
                    inter_overrides: &self.hook_inter_overrides,
                };
                self.physics_pipeline.step(
                    self.gravity,
                    &self.integration_parameters,
                    &mut self.islands,
                    &mut self.broad_phase,
                    &mut self.narrow_phase,
                    &mut self.bodies,
                    &mut self.colliders,
                    &mut self.impulse_joints,
                    &mut self.multibody_joints,
                    &mut self.soft_bodies,
                    &mut self.ccd_solver,
                    &hooks,
                    &self.event_collector,
                );
            } else {
                self.physics_pipeline.step(
                    self.gravity,
                    &self.integration_parameters,
                    &mut self.islands,
                    &mut self.broad_phase,
                    &mut self.narrow_phase,
                    &mut self.bodies,
                    &mut self.colliders,
                    &mut self.impulse_joints,
                    &mut self.multibody_joints,
                    &mut self.soft_bodies,
                    &mut self.ccd_solver,
                    &(),
                    &self.event_collector,
                );
            }
            self.physics_pipeline.clear_thread_pool();
            self.fixed_step += 1;
            self.last_step_dt = step_dt;
            self.drain_events();
        }

        self.retired_colliders.clear();
        self.hook_contact_overrides.clear();
        self.hook_inter_overrides.clear();
        self.integration_parameters.dt = saved_dt;
        Ok(any_parallel)
    }

    pub fn refresh_query_bvh_3d(&mut self) {
        self.bodies
            .propagate_modified_body_positions_to_colliders(&mut self.colliders);
        let handles: Vec<ColliderHandle> = self.colliders.iter().map(|(ch, _)| ch).collect();
        for ch in handles {
            let enabled = self.colliders.get(ch).is_some_and(|c| {
                c.is_enabled()
                    && c.parent()
                        .is_none_or(|bh| self.bodies.get(bh).is_some_and(|rb| rb.is_enabled()))
            });
            if !enabled {
                continue;
            }
            if let Some((gh, sc)) = self.colliders.shared_geometry_binding(ch) {
                let _ = self.colliders.bind_shared_geometry(ch, gh, sc);
            } else if let Some(shape) = self.colliders.resolved_shape(ch) {
                let aabb = self.colliders[ch].compute_broad_phase_aabb(
                    shape.as_ref(),
                    &self.integration_parameters,
                    &self.bodies,
                );
                if aabb.mins.is_finite() && aabb.maxs.is_finite() {
                    self.broad_phase
                        .set_aabb(&self.integration_parameters, ch, aabb);
                }
            }
        }
    }

    fn drain_events(&mut self) {
        let mut raw = self.event_collector.items.lock();
        for ev in raw.drain(..) {
            let ck1 = self.collider_key_of(ev.c1);
            let ck2 = self.collider_key_of(ev.c2);
            let e1 = self.entity_for_collider(ev.c1);
            let e2 = self.entity_for_collider(ev.c2);
            self.event_scratch.push((
                ev.kind,
                ck1,
                ck2,
                e1,
                e2,
                ev.total_force_mag,
                ev.max_normal_impulse,
                0,
            ));
        }
    }

    fn encode_fxpr_response(
        &mut self,
        flags: u16,
        user_sync_ms: f32,
        used_parallel: bool,
        out: &mut Vec<u8>,
    ) {
        self.pose_scratch.clear();
        self.sleep_scratch.clear();
        let emit_all = (flags & FXP1_FLAG_EMIT_ALL_POSES) != 0;
        let emit_sleep = (flags & FXP1_FLAG_EMIT_SLEEP_TRANSITIONS) != 0;
        let mut awake_dynamic_count = 0u32;

        for (&bh, &ent) in &self.body_to_entity {
            let Some(rb) = self.bodies.get(bh) else {
                continue;
            };
            if !rb.is_enabled() {
                continue;
            }
            let sleeping = rb.is_sleeping();
            if rb.is_dynamic() && !sleeping {
                awake_dynamic_count += 1;
            }
            if emit_sleep && (rb.is_dynamic() || self.soft_map.contains_key(&ent)) {
                let prev = self.prev_sleeping.insert(ent, sleeping).unwrap_or(false);
                if prev != sleeping {
                    self.sleep_scratch.push((ent, u32::from(sleeping)));
                }
            } else {
                self.prev_sleeping.insert(ent, sleeping);
            }

            if emit_all || (rb.is_dynamic() && !sleeping) || rb.is_kinematic() {
                let t = rb.translation();
                let q = rb.rotation();
                let lv = rb.linvel();
                let av = rb.angvel();
                self.pose_scratch.push((
                    ent,
                    [t.x, t.y, t.z],
                    [q.x, q.y, q.z, q.w],
                    [lv.x, lv.y, lv.z],
                    [av.x, av.y, av.z],
                ));
            }
        }
        self.pose_scratch.sort_unstable_by_key(|item| item.0);
        self.sleep_scratch.sort_unstable_by_key(|item| item.0);

        let emit_vel = (flags & FXP1_FLAG_EMIT_ACTIVE_VELOCITIES) != 0;
        let emit_ev = (flags & FXP1_FLAG_EMIT_CONTACT_EVENTS) != 0;
        let emit_soft = (flags & FXP1_FLAG_EMIT_SOFT_VERTICES) != 0;
        let emit_soft_vel = (flags & FXP1_FLAG_EMIT_SOFT_VELOCITIES) != 0;
        let emit_cnt = (flags & FXP1_FLAG_EMIT_COUNTERS) != 0;

        let mut section_mask = FXPR_SEC_POSES;
        if emit_vel {
            section_mask |= FXPR_SEC_VELOCITIES;
        }
        if emit_sleep {
            section_mask |= FXPR_SEC_SLEEP_TRANSITIONS;
        }
        if emit_ev {
            section_mask |= FXPR_SEC_EVENTS;
        }
        if emit_soft {
            section_mask |= FXPR_SEC_SOFT_VERTICES;
            if emit_soft_vel {
                section_mask |= FXPR_SEC_SOFT_VELOCITIES;
            }
        }
        if emit_cnt {
            section_mask |= FXPR_SEC_COUNTERS;
        }

        let mut w = ByteWriter::new(out);
        w.write_u32(FXPR_MAGIC);
        w.write_u16(FXP1_VERSION);
        w.write_u16(0);
        w.write_u32(self.pose_scratch.len() as u32);
        w.write_u32(if emit_ev {
            self.event_scratch.len() as u32
        } else {
            0
        });
        let soft_count_pos = w.len();
        w.write_u32(0);
        w.write_u32(if emit_sleep {
            self.sleep_scratch.len() as u32
        } else {
            0
        });
        w.write_u32(section_mask);
        w.write_u32(awake_dynamic_count);

        // Section 0: Poses (32 B * activePoseCount)
        for &(ent, pos, rot, _, _) in &self.pose_scratch {
            w.write_u32(ent);
            w.write_vec3(pos);
            w.write_quat(rot);
        }

        // Section 1: Velocities (24 B * activePoseCount)
        if emit_vel {
            for &(_, _, _, lv, av) in &self.pose_scratch {
                w.write_vec3(lv);
                w.write_vec3(av);
            }
        }

        // Section 2: Sleep Transitions (8 B * sleepTransitionCount)
        if emit_sleep {
            for &(ent, sl) in &self.sleep_scratch {
                w.write_u32(ent);
                w.write_u32(sl);
            }
        }

        // Section 3: Events (32 B * eventCount)
        if emit_ev {
            for &(kind, ca, cb, ea, eb, tf, mi, mflags) in &self.event_scratch {
                w.write_u32(kind);
                w.write_u32(ca);
                w.write_u32(cb);
                w.write_u32(ea);
                w.write_u32(eb);
                w.write_f32(tf);
                w.write_f32(mi);
                w.write_u32(mflags);
            }
        }

        // Section 4: Soft Vertices
        if emit_soft {
            let sc = emit_soft_vertices_3d(&mut w, &self.soft_map, &self.soft_bodies, emit_soft_vel);
            w.patch_u32(soft_count_pos, sc);
        }

        // Section 5: Counters (32 B = 8 x f32 ms)
        if emit_cnt {
            let c = &self.physics_pipeline.counters;
            w.write_f32(c.step_time_ms() as f32);
            w.write_f32(c.broad_phase_time_ms() as f32);
            w.write_f32(c.narrow_phase_time_ms() as f32);
            w.write_f32(c.island_construction_time_ms() as f32);
            w.write_f32(c.solver_time_ms() as f32);
            w.write_f32(c.ccd_time_ms() as f32);
            w.write_f32(user_sync_ms);
            w.write_f32(if used_parallel { 1.0 } else { 0.0 });
        }
    }

    pub fn exec_queries(
        &mut self,
        r: &mut ByteReader<'_>,
        query_count: usize,
        out_buf: &mut Vec<u8>,
    ) -> WireResult<()> {
        let mut w = ByteWriter::new(out_buf);
        w.write_u32(FXQR_MAGIC);
        w.write_u16(FXP1_VERSION);
        w.write_u16(0);
        w.write_u32(query_count as u32);
        let total_pos = w.len();
        w.write_u32(0);

        for _ in 0..query_count {
            let (qop, _qflags, payload) = r.read_aligned_record()?;
            w.write_u16(qop);
            w.write_u16(0);
            let len_pos = w.len();
            w.write_u32(0);
            let start = w.len();
            self.exec_single_query(qop, payload, &mut w)?;
            let raw_len = (w.len() - start) as u32;
            w.patch_u32(len_pos, raw_len);
            w.pad4();
        }
        let total = w.len() as u32;
        w.patch_u32(total_pos, total);
        Ok(())
    }

    pub fn take_snapshot(&self) -> WireResult<Vec<u8>> {
        let snap = Snapshot3DRef {
            gravity: &self.gravity,
            integration_parameters: &self.integration_parameters,
            islands: &self.islands,
            broad_phase: &self.broad_phase,
            narrow_phase: &self.narrow_phase,
            bodies: &self.bodies,
            colliders: &self.colliders,
            impulse_joints: &self.impulse_joints,
            multibody_joints: &self.multibody_joints,
            soft_bodies: &self.soft_bodies,
            entity_to_body: &self.entity_to_body,
            body_to_entity: &self.body_to_entity,
            collider_to_handle: &self.collider_to_handle,
            handle_to_collider: &self.handle_to_collider,
            collider_parent_entity: &self.collider_parent_entity,
            joint_to_handle: &self.joint_to_handle,
            multibody_to_handle: &self.multibody_to_handle,
            geometry_to_handle: &self.geometry_to_handle,
            soft_map: &self.soft_map,
            kcc_configs: &self.kcc_configs,
            prev_sleeping: &self.prev_sleeping,
            fixed_step: self.fixed_step,
            last_step_dt: self.last_step_dt,
        };
        let payload = bincode::serialize(&snap).map_err(|e| {
            PhysicsWireError::new(
                PhysicsErrorCode::SnapshotFailed,
                "bincode",
                format!("3D snapshot serialize failed: {e}"),
            )
        })?;
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&FXSN_MAGIC);
        out.extend_from_slice(&FXSN_VERSION.to_le_bytes());
        out.extend_from_slice(&3u16.to_le_bytes());
        out.extend_from_slice(&payload);
        Ok(out)
    }

    pub fn restore_snapshot(&mut self, bytes: &[u8]) -> WireResult<bool> {
        if bytes.len() < 8 || bytes[0..4] != FXSN_MAGIC {
            return Ok(false);
        }
        let ver = u16::from_le_bytes([bytes[4], bytes[5]]);
        let dim = u16::from_le_bytes([bytes[6], bytes[7]]);
        if ver != FXSN_VERSION || dim != 3 {
            return Ok(false);
        }
        let Ok(d) = bincode::deserialize::<Snapshot3DOwned>(&bytes[8..]) else {
            return Ok(false);
        };
        self.gravity = d.gravity;
        self.integration_parameters = d.integration_parameters;
        self.islands = d.islands;
        self.broad_phase = d.broad_phase;
        self.narrow_phase = d.narrow_phase;
        self.bodies = d.bodies;
        self.colliders = d.colliders;
        self.impulse_joints = d.impulse_joints;
        self.multibody_joints = d.multibody_joints;
        self.soft_bodies = d.soft_bodies;
        self.entity_to_body = d.entity_to_body;
        self.body_to_entity = d.body_to_entity;
        self.collider_to_handle = d.collider_to_handle;
        self.handle_to_collider = d.handle_to_collider;
        self.collider_parent_entity = d.collider_parent_entity;
        self.joint_to_handle = d.joint_to_handle;
        self.multibody_to_handle = d.multibody_to_handle;
        self.geometry_to_handle = d.geometry_to_handle;
        self.soft_map = d.soft_map;
        self.kcc_configs = d.kcc_configs;
        self.prev_sleeping = d.prev_sleeping;
        self.fixed_step = d.fixed_step;
        self.last_step_dt = d.last_step_dt;

        self.physics_pipeline = PhysicsPipeline::new();
        self.physics_pipeline.counters.enable();
        self.collision_pipeline = CollisionPipeline::new();
        self.ccd_solver = CCDSolver::new();
        self.event_collector.clear();
        self.event_scratch.clear();
        Ok(true)
    }
}
