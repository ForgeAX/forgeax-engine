//! Complete 2D Rapier `FXP1` simulation world (rigid bodies, shapes, voxels, 6 joints, KCC, queries, snapshots).

use super::wire::*;
use super::world3d::KccConfig3D;
use super::PhysicsWorldConfig;
use palette::convert::IntoColorUnclamped;
use palette::rgb::Rgba;
use palette::Hsla;
use parking_lot::Mutex;
use rapier2d::control::{
    CharacterAutostep, CharacterCollision, CharacterLength, KinematicCharacterController,
};
use rapier2d::dynamics::{
    MassProperties,
    CCDSolver, CoefficientCombineRule, FixedJointBuilder, GenericJoint, ImpulseJointHandle,
    ImpulseJointSet, IntegrationParameters, IslandManager, JointAxis, MotorModel,
    MultibodyJointHandle, MultibodyJointSet, PrismaticJointBuilder, RevoluteJointBuilder, RigidBodyBuilder,
    RigidBodyHandle, RigidBodySet, RigidBodyType, RopeJointBuilder, SoftBodySet,
    SoftBodyTearEvent, SpringJointBuilder,
};
use rapier2d::geometry::{
    ActiveCollisionTypes, ColliderBuilder, ColliderHandle, ColliderSet, CollisionEvent,
    ContactPair, DefaultBroadPhase, InteractionGroups, InteractionTestMode, NarrowPhase, Ray,
    SharedGeometryHandle, SharedShape,
};
use rapier2d::math::{IVector, Pose, Rotation, Vector};
use rapier2d::parry::query::ShapeCastOptions;
use rapier2d::parry::shape::Voxels;
use rapier2d::pipeline::{
    ActiveEvents, ActiveHooks, CollisionPipeline, DebugRenderBackend, DebugRenderObject,
    DebugRenderPipeline, EventHandler, PhysicsPipeline, QueryFilter, QueryFilterFlags,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

const MIN_EXTENT_2D: f32 = 1.0e-5;

#[inline]
fn vec2_from3(v: [f32; 3]) -> Vector {
    Vector::new(v[0], v[1])
}

#[inline]
fn rot2_from_quat(q: [f32; 4]) -> Rotation {
    let angle = 2.0 * q[2].atan2(q[3]);
    Rotation::from_angle(angle)
}

#[inline]
fn quat_from_rot2(r: Rotation) -> [f32; 4] {
    let half = r.angle() * 0.5;
    [0.0, 0.0, half.sin(), half.cos()]
}

#[inline]
fn unpack_groups_2d(packed: u32) -> InteractionGroups {
    InteractionGroups::new((packed >> 16).into(), (packed & 0xFFFF).into(), InteractionTestMode::And)
}

#[derive(Clone, Copy, Debug)]
struct RawEvent2D {
    kind: u32,
    c1: ColliderHandle,
    c2: ColliderHandle,
    total_force_mag: f32,
    max_normal_impulse: f32,
}

#[derive(Default)]
struct VecEventCollector2D {
    items: Mutex<Vec<RawEvent2D>>,
}

impl EventHandler for VecEventCollector2D {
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
        self.items.lock().push(RawEvent2D {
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
        self.items.lock().push(RawEvent2D {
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
    }
}

#[derive(Serialize)]
struct Snapshot2DRef<'a> {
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
    kcc_configs: &'a HashMap<u32, KccConfig3D>,
    prev_sleeping: &'a HashMap<u32, bool>,
    fixed_step: u64,
    last_step_dt: f32,
}

#[derive(Deserialize)]
struct Snapshot2DOwned {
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
    kcc_configs: HashMap<u32, KccConfig3D>,
    prev_sleeping: HashMap<u32, bool>,
    fixed_step: u64,
    last_step_dt: f32,
}

pub struct World2D {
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
    pub kcc_configs: HashMap<u32, KccConfig3D>,
    pub prev_sleeping: HashMap<u32, bool>,

    pub fixed_step: u64,
    pub last_step_dt: f32,

    event_collector: VecEventCollector2D,
    pose_scratch: Vec<(u32, [f32; 3], [f32; 4], [f32; 3], [f32; 3])>,
    sleep_scratch: Vec<(u32, u32)>,
    event_scratch: Vec<(u32, u32, u32, u32, u32, f32, f32, u32)>,
}

impl World2D {
    pub fn new(cfg: &PhysicsWorldConfig) -> Self {
        let mut w = Self {
            gravity: vec2_from3(cfg.gravity),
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
            kcc_configs: HashMap::new(),
            prev_sleeping: HashMap::new(),
            fixed_step: 0,
            last_step_dt: cfg.dt,
            event_collector: VecEventCollector2D::default(),
            pose_scratch: Vec::with_capacity(256),
            sleep_scratch: Vec::with_capacity(64),
            event_scratch: Vec::with_capacity(64),
        };
        w.physics_pipeline.counters.enable();
        w.apply_config(cfg);
        w
    }

    pub fn apply_config(&mut self, cfg: &PhysicsWorldConfig) {
        self.gravity = vec2_from3(cfg.gravity);
        self.integration_parameters.dt = cfg.dt;
        self.integration_parameters.num_solver_iterations = cfg.solver_iterations as usize;
        self.integration_parameters.soft_bodies.simd_quads = cfg.effective_soft_simd();
        self.integration_parameters.simd_constraints = cfg.effective_simd_constraints();
    }

    #[inline]
    fn collider_key_of(&self, ch: ColliderHandle) -> u32 {
        self.handle_to_collider.get(&ch).copied().unwrap_or(u32::MAX)
    }

    #[inline]
    fn entity_for_collider(&self, ch: ColliderHandle) -> u32 {
        if let Some(&ck) = self.handle_to_collider.get(&ch) {
            if let Some(&ent) = self.collider_parent_entity.get(&ck) {
                return ent;
            }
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

    fn decode_shape_2d(r: &mut ByteReader<'_>, scale: [f32; 3]) -> WireResult<SharedShape> {
        let tag = r.read_u8()?;
        let flags = r.read_u8()?;
        let _reserved = r.read_u16()?;
        let sx = scale[0].abs().max(MIN_EXTENT_2D);
        let sy = scale[1].abs().max(MIN_EXTENT_2D);

        match tag {
            SHAPE_CUBOID => {
                let hx = (r.read_f32("hx")? * sx).max(MIN_EXTENT_2D);
                let hy = (r.read_f32("hy")? * sy).max(MIN_EXTENT_2D);
                let _hz = r.read_f32("hz")?;
                Ok(SharedShape::cuboid(hx, hy))
            }
            SHAPE_BALL => {
                let rad = (r.read_f32("radius")? * sx.max(sy)).max(MIN_EXTENT_2D);
                Ok(SharedShape::ball(rad))
            }
            SHAPE_CAPSULE_Y | SHAPE_CYLINDER | SHAPE_CONE => {
                let hh = (r.read_f32("halfHeight")? * sy).max(0.0);
                let rad = (r.read_f32("radius")? * sx).max(MIN_EXTENT_2D);
                Ok(SharedShape::capsule_y(hh, rad))
            }
            SHAPE_ROUND_CUBOID => {
                let hx = (r.read_f32("hx")? * sx).max(MIN_EXTENT_2D);
                let hy = (r.read_f32("hy")? * sy).max(MIN_EXTENT_2D);
                let _hz = r.read_f32("hz")?;
                let br = (r.read_f32("borderRadius")? * 0.5 * (sx + sy)).max(0.0);
                Ok(SharedShape::round_cuboid(hx, hy, br))
            }
            SHAPE_CONVEX_HULL => {
                let count = r.read_u32()? as usize;
                let border = if (flags & 1) != 0 {
                    r.read_f32("borderRadius")?.max(0.0)
                } else {
                    0.0
                };
                let mut pts = Vec::with_capacity(count);
                for _ in 0..count {
                    let p = r.read_vec3("hull2dPt")?;
                    pts.push(Vector::new(p[0] * scale[0], p[1] * scale[1]));
                }
                let built = if border > 0.0 {
                    SharedShape::round_convex_hull(&pts, border)
                } else {
                    SharedShape::convex_hull(&pts)
                };
                built.ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::ColliderBuildFailed,
                        "convexHull2d",
                        "2D convex hull construction failed",
                    )
                })
            }
            SHAPE_TRIMESH => {
                let vcount = r.read_u32()? as usize;
                let icount = r.read_u32()? as usize;
                let mut verts = Vec::with_capacity(vcount);
                for _ in 0..vcount {
                    let p = r.read_vec3("mesh2dPt")?;
                    verts.push(Vector::new(p[0] * scale[0], p[1] * scale[1]));
                }
                if (flags & 128) != 0 {
                    // Polyline segments
                    let mut segs = Vec::with_capacity(icount);
                    for _ in 0..icount {
                        let a = r.read_u32()?;
                        let b = r.read_u32()?;
                        let _c = r.read_u32()?;
                        segs.push([a, b]);
                    }
                    Ok(SharedShape::polyline(verts, Some(segs)))
                } else {
                    let mut tris = Vec::with_capacity(icount);
                    for _ in 0..icount {
                        tris.push([r.read_u32()?, r.read_u32()?, r.read_u32()?]);
                    }
                    SharedShape::trimesh(verts, tris).map_err(|e| {
                        PhysicsWireError::new(
                            PhysicsErrorCode::ColliderBuildFailed,
                            "trimesh2d",
                            format!("2D trimesh failed: {e:?}"),
                        )
                    })
                }
            }
            SHAPE_HEIGHTFIELD => {
                let nrows = r.read_u32()? as usize;
                let ncols = r.read_u32()? as usize;
                let hf_scale = r.read_vec3("hfScale2d")?;
                if (flags & 1) != 0 {
                    let _ = r.read_vec3("hfOrigin2d")?;
                }
                let total = nrows * ncols.max(1);
                let mut vals = Vec::with_capacity(total);
                for _ in 0..total {
                    vals.push(r.read_f32("hfVal2d")?);
                }
                Ok(SharedShape::heightfield(
                    vals,
                    Vector::new((hf_scale[0] * sx).max(MIN_EXTENT_2D), hf_scale[1] * sy),
                ))
            }
            SHAPE_VOXELS_COORDS => {
                let vs = r.read_vec3("voxelSize2d")?;
                let count = r.read_u32()? as usize;
                let mut coords = Vec::with_capacity(count);
                for _ in 0..count {
                    let ix = r.read_i32()?;
                    let iy = r.read_i32()?;
                    let _iz = r.read_i32()?;
                    coords.push(IVector::new(ix, iy));
                }
                Ok(SharedShape::new(Voxels::new(
                    Vector::new((vs[0] * sx).max(MIN_EXTENT_2D), (vs[1] * sy).max(MIN_EXTENT_2D)),
                    &coords,
                )))
            }
            SHAPE_VOXELS_REGIONS => {
                let vs = r.read_vec3("voxelSize2d")?;
                let rcount = r.read_u32()? as usize;
                let mut coords = Vec::new();
                for _ in 0..rcount {
                    let min_x = r.read_i32()?;
                    let min_y = r.read_i32()?;
                    let _min_z = r.read_i32()?;
                    let max_x = r.read_i32()?;
                    let max_y = r.read_i32()?;
                    let _max_z = r.read_i32()?;
                    for iy in min_y..max_y {
                        for ix in min_x..max_x {
                            coords.push(IVector::new(ix, iy));
                        }
                    }
                }
                Ok(SharedShape::new(Voxels::new(
                    Vector::new((vs[0] * sx).max(MIN_EXTENT_2D), (vs[1] * sy).max(MIN_EXTENT_2D)),
                    &coords,
                )))
            }
            SHAPE_COMPOUND => {
                let count = r.read_u32()? as usize;
                let mut children = Vec::with_capacity(count);
                for _ in 0..count {
                    let pos = r.read_vec3("childPos2d")?;
                    let rot = r.read_quat("childRot2d")?;
                    let child = Self::decode_shape_2d(r, scale)?;
                    children.push((
                        Pose::from_parts(
                            Vector::new(pos[0] * scale[0], pos[1] * scale[1]),
                            rot2_from_quat(rot),
                        ),
                        child,
                    ));
                }
                Ok(SharedShape::compound(children))
            }
            SHAPE_HALFSPACE => {
                let n = r.read_vec3("halfspace2d")?;
                let dir = Vector::new(n[0], n[1]).try_normalize().ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::ColliderBuildFailed,
                        "halfspace2d",
                        "zero 2D halfspace normal",
                    )
                })?;
                Ok(SharedShape::halfspace(dir))
            }
            _ => Err(PhysicsWireError::new(
                PhysicsErrorCode::ColliderBuildFailed,
                "shapeTag2d",
                format!("unsupported 2D shape tag {tag}"),
            )),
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
        let mut sync_ms = 0.0f32;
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
                                "invalid UTF-8 in 2D SET_WORLD_CONFIG",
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
                OP_UPSERT_KCC => self.cmd_upsert_kcc(payload)?,
                OP_REMOVE_KCC => self.cmd_remove_kcc(payload)?,
                OP_SET_HOOK_OVERRIDES => {}
                OP_STEP => {
                    sync_ms += sync_start.elapsed().as_secs_f32() * 1000.0;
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
                        "opcode2d",
                        format!("unsupported 2D FXP1 opcode {opcode}"),
                    ))
                }
            }
        }
        if !step_ran {
            sync_ms = sync_start.elapsed().as_secs_f32() * 1000.0;
        } else {
            *used_parallel_out = step_used_parallel;
        }
        self.encode_fxpr_response(header_flags, sync_ms, step_used_parallel, out_buf);
        Ok(())
    }

    fn cmd_upsert_rigid_body(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let entity_key = r.read_u32()?;
        let body_type_tag = r.read_u8()?;
        let body_flags = r.read_u8()?;
        let axes_mask = r.read_u8()?;
        let dominance = r.read_i8()?;
        let pos = r.read_vec3("pos2d")?;
        let rot = r.read_quat("rot2d")?;
        let linvel = r.read_vec3("linvel2d")?;
        let angvel = r.read_vec3("angvel2d")?;
        let lin_damping = r.read_f32("linDamp2d")?.max(0.0);
        let ang_damping = r.read_f32("angDamp2d")?.max(0.0);
        let grav_scale = r.read_f32("gravScale2d")?;
        let add_mass = r.read_f32("addMass2d")?.max(0.0);
        let extra_iters = if r.remaining() >= 4 {
            r.read_u32()? as usize
        } else {
            0
        };
        let soft_ccd = if r.remaining() >= 4 {
            r.read_f32("softCcd2d")?.max(0.0)
        } else {
            0.0
        };
        let preserve_pose_vel = (body_flags & 64) != 0;
        let has_ext_mass = (body_flags & 128) != 0;
        let ext_mass_info = if has_ext_mass && r.remaining() >= 44 {
            let mode = r.read_u32()?;
            let com = r.read_vec3("addMassCom2d")?;
            let inertia = r.read_vec3("addMassInertia2d")?;
            let _frame = r.read_quat("addMassFrame2d")?;
            Some((mode, com, inertia[2]))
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
        let rot_unlocked = (axes_mask & 32) != 0;

        if let Some(&bh) = self.entity_to_body.get(&entity_key) {
            if let Some(rb) = self.bodies.get_mut(bh) {
                if rb.body_type() != rb_type {
                    rb.set_body_type(rb_type, wake);
                }
                rb.set_enabled(enabled);
                if !preserve_pose_vel {
                    rb.set_position(Pose::from_parts(vec2_from3(pos), rot2_from_quat(rot)), wake);
                    rb.set_linvel(vec2_from3(linvel), wake);
                    rb.set_angvel(angvel[2], wake);
                }
                rb.set_linear_damping(lin_damping);
                rb.set_angular_damping(ang_damping);
                rb.set_gravity_scale(grav_scale, wake);
                rb.enable_ccd(ccd);
                rb.set_soft_ccd_prediction(soft_ccd);
                rb.set_dominance_group(dominance);
                rb.set_additional_solver_iterations(extra_iters);
                rb.set_enabled_translations((axes_mask & 1) != 0, (axes_mask & 2) != 0, wake);
                rb.lock_rotations(!rot_unlocked, wake);
                if let Some((mode, com, inertia_z)) = ext_mass_info {
                    if (mode & 1) != 0 {
                        rb.set_additional_mass_properties(
                            MassProperties::new(vec2_from3(com), add_mass, inertia_z),
                            wake,
                        );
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
            .pose(Pose::from_parts(vec2_from3(pos), rot2_from_quat(rot)))
            .linvel(vec2_from3(linvel))
            .angvel(angvel[2])
            .linear_damping(lin_damping)
            .angular_damping(ang_damping)
            .gravity_scale(grav_scale)
            .ccd_enabled(ccd)
            .can_sleep(can_sleep)
            .sleeping(sleeping && can_sleep)
            .dominance_group(dominance)
            .additional_solver_iterations(extra_iters)
            .enabled_translations((axes_mask & 1) != 0, (axes_mask & 2) != 0)
            .user_data(entity_key as u128);
        if !rot_unlocked {
            builder = builder.lock_rotations();
        }
        if use_mass {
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
            let ek = r.read_u32()?;
            self.kcc_configs.remove(&ek);
            self.prev_sleeping.remove(&ek);
            if let Some(bh) = self.entity_to_body.remove(&ek) {
                self.body_to_entity.remove(&bh);
                if let Some(rb) = self.bodies.get(bh) {
                    let attached = rb.colliders().to_vec();
                    for ch in attached {
                        if let Some(ck) = self.handle_to_collider.remove(&ch) {
                            self.collider_to_handle.remove(&ck);
                            self.collider_parent_entity.remove(&ck);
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
            let ek = r.read_u32()?;
            let mask = r.read_u32()?;
            let pos = r.read_vec3("pos2d")?;
            let rot = r.read_quat("rot2d")?;
            let lv = r.read_vec3("lv2d")?;
            let av = r.read_vec3("av2d")?;
            let Some(&bh) = self.entity_to_body.get(&ek) else {
                continue;
            };
            let Some(rb) = self.bodies.get_mut(bh) else {
                continue;
            };
            let wake = (mask & 16) != 0;
            if (mask & 1) != 0 {
                rb.set_position(Pose::from_parts(vec2_from3(pos), rot2_from_quat(rot)), wake);
            }
            if (mask & 2) != 0 {
                rb.set_next_kinematic_position(Pose::from_parts(
                    vec2_from3(pos),
                    rot2_from_quat(rot),
                ));
            }
            if (mask & 4) != 0 {
                rb.set_linvel(vec2_from3(lv), wake);
            }
            if (mask & 8) != 0 {
                rb.set_angvel(av[2], wake);
            }
            if (mask & 64) != 0 {
                rb.reset_forces(wake);
                rb.reset_torques(wake);
            }
            if (mask & 32) != 0 {
                rb.sleep();
            } else if wake {
                rb.wake_up(true);
            }
        }
        Ok(())
    }

    fn cmd_apply_forces_batch(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let count = r.read_u32()? as usize;
        for _ in 0..count {
            let ek = r.read_u32()?;
            let kind = r.read_u8()?;
            let wake = r.read_u8()? != 0;
            let _pad = r.read_u16()?;
            let v = r.read_vec3("force2d")?;
            let pt = r.read_vec3("pt2d")?;
            let Some(&bh) = self.entity_to_body.get(&ek) else {
                continue;
            };
            let Some(rb) = self.bodies.get_mut(bh) else {
                continue;
            };
            match kind {
                0 => rb.add_force(vec2_from3(v), wake),
                1 => rb.add_torque(v[2], wake),
                2 => rb.apply_impulse(vec2_from3(v), wake),
                3 => rb.apply_torque_impulse(v[2], wake),
                4 => rb.add_force_at_point(vec2_from3(v), vec2_from3(pt), wake),
                5 => rb.apply_impulse_at_point(vec2_from3(v), vec2_from3(pt), wake),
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
        let gk = r.read_u32()?;
        let _flags = r.read_u32()?;
        let shape = Self::decode_shape_2d(&mut r, [1.0, 1.0, 1.0])?;
        if let Some(&gh) = self.geometry_to_handle.get(&gk) {
            if self.colliders.shared_geometry.adopt(gh, shape.clone()) {
                return Ok(());
            }
        }
        let gh = self.colliders.shared_geometry.insert(shape);
        self.geometry_to_handle.insert(gk, gh);
        Ok(())
    }

    fn cmd_update_voxel_delta(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let target_key = r.read_u32()?;
        let target_kind = r.read_u8()?;
        let _pad = [r.read_u8()?, r.read_u8()?, r.read_u8()?];
        let rem_count = r.read_u32()? as usize;
        let add_count = r.read_u32()? as usize;
        let mut removed = Vec::with_capacity(rem_count);
        for _ in 0..rem_count {
            let ix = r.read_i32()?;
            let iy = r.read_i32()?;
            let _iz = r.read_i32()?;
            removed.push(IVector::new(ix, iy));
        }
        let mut added = Vec::with_capacity(add_count);
        for _ in 0..add_count {
            let ix = r.read_i32()?;
            let iy = r.read_i32()?;
            let _iz = r.read_i32()?;
            added.push(IVector::new(ix, iy));
        }
        if target_kind == 0 {
            let gh = *self.geometry_to_handle.get(&target_key).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "geom2d",
                    "2D shared geometry not found",
                )
            })?;
            let ver = self.colliders.shared_geometry.get(gh).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "geom2d",
                    "2D shared geometry missing",
                )
            })?;
            let mut vox = ver
                .shape
                .as_voxels()
                .ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::ColliderBuildFailed,
                        "vox2d",
                        "not a 2D Voxels shape",
                    )
                })?
                .clone();
            for c in removed {
                let _ = vox.set_voxel(c, false);
            }
            for c in added {
                let _ = vox.set_voxel(c, true);
            }
            let _ = self
                .colliders
                .shared_geometry
                .adopt(gh, SharedShape::new(vox));
        } else {
            let ch = *self.collider_to_handle.get(&target_key).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::EntityNotFound,
                    "collider2d",
                    "2D collider not found",
                )
            })?;
            if let Some(sh) = self.colliders.resolved_shape(ch) {
                if self.colliders.shared_geometry_binding(ch).is_some() {
                    let _ = self.colliders.set_shape(ch, sh);
                }
            }
            let co = self.colliders.get_mut(ch).unwrap();
            let vox = co
                .shape_mut()
                .and_then(|s| s.as_voxels_mut())
                .ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::ColliderBuildFailed,
                        "vox2d",
                        "2D collider is not Voxels",
                    )
                })?;
            for c in removed {
                let _ = vox.set_voxel(c, false);
            }
            for c in added {
                let _ = vox.set_voxel(c, true);
            }
        }
        Ok(())
    }

    fn cmd_release_shared_geometry(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let gk = r.read_u32()?;
            if let Some(&gh) = self.geometry_to_handle.get(&gk) {
                if self.colliders.shared_geometry.remove(gh) {
                    self.geometry_to_handle.remove(&gk);
                }
            }
        }
        Ok(())
    }

    fn cmd_upsert_collider(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let ck = r.read_u32()?;
        let parent_ent = r.read_u32()?;
        let cflags = r.read_u8()?;
        let fric_rule = match r.read_u8()? {
            1 => CoefficientCombineRule::Min,
            2 => CoefficientCombineRule::Multiply,
            3 => CoefficientCombineRule::Max,
            _ => CoefficientCombineRule::Average,
        };
        let rest_rule = match r.read_u8()? {
            1 => CoefficientCombineRule::Min,
            2 => CoefficientCombineRule::Multiply,
            3 => CoefficientCombineRule::Max,
            _ => CoefficientCombineRule::Average,
        };
        let _pad0 = r.read_u8()?;
        let active_ev = r.read_u16()? as u32;
        let active_hk = r.read_u16()? as u32;
        let active_ct = r.read_u16()?;
        let _pad1 = r.read_u16()?;
        let lpos = r.read_vec3("cpos2d")?;
        let lrot = r.read_quat("crot2d")?;
        let scale = r.read_vec3("cscale2d")?;
        let friction = r.read_f32("cfric2d")?.max(0.0);
        let restitution = r.read_f32("crest2d")?.max(0.0);
        let density_or_mass = r.read_f32("cmass2d")?.max(0.0);
        let skin = r.read_f32("cskin2d")?.max(0.0);
        let fthresh = r.read_f32("cfthresh2d")?.max(0.0);
        let cgroups = unpack_groups_2d(r.read_u32()?);
        let sgroups = unpack_groups_2d(r.read_u32()?);

        let zero_scale = scale[0].abs() < MIN_EXTENT_2D || scale[1].abs() < MIN_EXTENT_2D;
        let enabled = ((cflags & 1) != 0) && !zero_scale;
        let is_sensor = (cflags & 2) != 0;
        let use_shared = (cflags & 4) != 0;
        let explicit_mass = (cflags & 8) != 0;

        let shared_gh = if use_shared {
            let gk = r.read_u32()?;
            Some(*self.geometry_to_handle.get(&gk).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::GeometryNotFound,
                    "shared2d",
                    "2D shared geometry not found",
                )
            })?)
        } else {
            None
        };
        let inline_shape = if !use_shared {
            Some(Self::decode_shape_2d(&mut r, scale)?)
        } else {
            None
        };
        let explicit_mprops = if (cflags & 16) != 0 && r.remaining() >= 40 {
            let com = r.read_vec3("colMassCom2d")?;
            let inertia = r.read_vec3("colMassInertia2d")?;
            let _frame = r.read_quat("colMassFrame2d")?;
            Some(MassProperties::new(
                vec2_from3(com),
                density_or_mass,
                inertia[2],
            ))
        } else {
            None
        };
        let target_parent_bh = if parent_ent != u32::MAX {
            Some(*self.entity_to_body.get(&parent_ent).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::EntityNotFound,
                    "parent2d",
                    "2D parent body not found",
                )
            })?)
        } else {
            None
        };

        if let Some(&existing_ch) = self.collider_to_handle.get(&ck) {
            let same_parent = self
                .colliders
                .get(existing_ch)
                .is_some_and(|co| co.parent() == target_parent_bh);
            if same_parent {
                let local_pose = Pose::from_parts(vec2_from3(lpos), rot2_from_quat(lrot));
                let act_ev = ActiveEvents::from_bits(active_ev).unwrap_or(ActiveEvents::empty());
                let act_hk = ActiveHooks::from_bits(active_hk).unwrap_or(ActiveHooks::empty());
                let act_ct = if active_ct == 0 {
                    ActiveCollisionTypes::default()
                } else {
                    ActiveCollisionTypes::from_bits(active_ct)
                        .unwrap_or(ActiveCollisionTypes::default())
                };
                if let Some(co) = self.colliders.get_mut(existing_ch) {
                    co.set_enabled(enabled);
                    co.set_sensor(is_sensor);
                    if target_parent_bh.is_some() {
                        co.set_position_wrt_parent(local_pose);
                    } else {
                        co.set_position(local_pose);
                    }
                    co.set_friction(friction);
                    co.set_friction_combine_rule(fric_rule);
                    co.set_restitution(restitution);
                    co.set_restitution_combine_rule(rest_rule);
                    co.set_contact_skin(skin);
                    co.set_contact_force_event_threshold(fthresh);
                    co.set_collision_groups(cgroups);
                    co.set_solver_groups(sgroups);
                    co.set_active_events(act_ev);
                    co.set_active_hooks(act_hk);
                    co.set_active_collision_types(act_ct);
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
                if let Some(pbh) = target_parent_bh {
                    if let Some(rb) = self.bodies.get(pbh) {
                        let world_pose = rb.position() * local_pose;
                        if let Some(co) = self.colliders.get_mut(existing_ch) {
                            co.set_position(world_pose);
                        }
                    }
                }
                if let Some(gh) = shared_gh {
                    let s = Vector::new(
                        scale[0].abs().max(MIN_EXTENT_2D),
                        scale[1].abs().max(MIN_EXTENT_2D),
                    );
                    let _ = self.colliders.bind_shared_geometry(existing_ch, gh, s);
                }
                if let Some(pbh) = target_parent_bh {
                    if let Some(rb) = self.bodies.get_mut(pbh) {
                        rb.recompute_mass_properties_from_colliders(&self.colliders);
                    }
                }
                return Ok(());
            }
            self.collider_to_handle.remove(&ck);
            self.handle_to_collider.remove(&existing_ch);
            self.colliders.remove(
                existing_ch,
                &mut self.islands,
                &mut self.bodies,
                &mut self.soft_bodies,
                true,
            );
        }

        let mut cb =
            ColliderBuilder::new(inline_shape.unwrap_or_else(|| SharedShape::ball(0.5)))
                .enabled(enabled)
                .sensor(is_sensor)
                .position(Pose::from_parts(vec2_from3(lpos), rot2_from_quat(lrot)))
                .friction(friction)
                .friction_combine_rule(fric_rule)
                .restitution(restitution)
                .restitution_combine_rule(rest_rule)
                .contact_skin(skin)
                .contact_force_event_threshold(fthresh)
                .collision_groups(cgroups)
                .solver_groups(sgroups)
                .active_events(
                    ActiveEvents::from_bits(active_ev).unwrap_or(ActiveEvents::empty()),
                )
                .active_hooks(ActiveHooks::from_bits(active_hk).unwrap_or(ActiveHooks::empty()))
                .active_collision_types(if active_ct == 0 {
                    ActiveCollisionTypes::default()
                } else {
                    ActiveCollisionTypes::from_bits(active_ct)
                        .unwrap_or(ActiveCollisionTypes::default())
                })
                .user_data(ck as u128);
        cb = if let Some(mp) = explicit_mprops {
            cb.mass_properties(mp)
        } else if explicit_mass {
            cb.mass(density_or_mass)
        } else {
            cb.density(density_or_mass)
        };

        let ch = if parent_ent != u32::MAX {
            let pbh = *self.entity_to_body.get(&parent_ent).ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::EntityNotFound,
                    "parent2d",
                    "2D parent body not found",
                )
            })?;
            self.collider_parent_entity.insert(ck, parent_ent);
            self.colliders.insert_with_parent(cb, pbh, &mut self.bodies)
        } else {
            self.collider_parent_entity.insert(ck, ck);
            self.colliders.insert(cb)
        };
        if let Some(gh) = shared_gh {
            let s = Vector::new(
                scale[0].abs().max(MIN_EXTENT_2D),
                scale[1].abs().max(MIN_EXTENT_2D),
            );
            let _ = self.colliders.bind_shared_geometry(ch, gh, s);
        }
        self.collider_to_handle.insert(ck, ch);
        self.handle_to_collider.insert(ch, ck);
        Ok(())
    }

    fn cmd_remove_colliders(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        while r.remaining() >= 4 {
            let ck = r.read_u32()?;
            self.collider_parent_entity.remove(&ck);
            if let Some(ch) = self.collider_to_handle.remove(&ck) {
                self.handle_to_collider.remove(&ch);
                self.colliders
                    .remove(ch, &mut self.islands, &mut self.bodies, &mut self.soft_bodies, true);
            }
        }
        Ok(())
    }

    fn cmd_upsert_joint(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let jk = r.read_u32()?;
        let ea = r.read_u32()?;
        let eb = r.read_u32()?;
        let kind = r.read_u8()?;
        let jflags = r.read_u8()?;
        let drive_mode = r.read_u8()?;
        let _pad = r.read_u8()?;
        let anchor_a = vec2_from3(r.read_vec3("aA2d")?);
        let anchor_b = vec2_from3(r.read_vec3("aB2d")?);
        let rot_a = rot2_from_quat(r.read_quat("fA2d")?);
        let rot_b = rot2_from_quat(r.read_quat("fB2d")?);
        let axis_a = vec2_from3(r.read_vec3("axA2d")?)
            .try_normalize()
            .unwrap_or(Vector::X);
        let _axis_b = r.read_vec3("axB2d")?;
        let limit_min = r.read_f32("lmin2d")?;
        let limit_max = r.read_f32("lmax2d")?;
        let spring_stiff = r.read_f32("sstiff2d")?.max(0.0);
        let spring_damp = r.read_f32("sdamp2d")?.max(0.0);
        let drive_target = r.read_f32("dtarg2d")?;
        let drive_stiff = r.read_f32("dstiff2d")?.max(0.0);
        let drive_damp = r.read_f32("ddamp2d")?.max(0.0);
        let drive_max_force = r.read_f32("dmaxf2d")?.max(0.0);

        let b1 = *self.entity_to_body.get(&ea).ok_or_else(|| {
            PhysicsWireError::new(PhysicsErrorCode::EntityNotFound, "ea2d", "2D joint body A missing")
        })?;
        let b2 = *self.entity_to_body.get(&eb).ok_or_else(|| {
            PhysicsWireError::new(PhysicsErrorCode::EntityNotFound, "eb2d", "2D joint body B missing")
        })?;
        if let Some((prev, _)) = self.joint_to_handle.remove(&jk) {
            self.impulse_joints.remove(prev, true);
        }
        if let Some(prev_mh) = self.multibody_to_handle.remove(&jk) {
            self.multibody_joints.remove(prev_mh, true);
        }

        let contacts_enabled = (jflags & 1) != 0;
        let limits_enabled = (jflags & 2) != 0;
        let force_based = (jflags & 4) != 0;

        let mut g: GenericJoint = match kind {
            JOINT_FIXED => FixedJointBuilder::new()
                .local_frame1(Pose::from_parts(anchor_a, rot_a))
                .local_frame2(Pose::from_parts(anchor_b, rot_b))
                .contacts_enabled(contacts_enabled)
                .into(),
            JOINT_HINGE | JOINT_BALL => {
                let mut builder = RevoluteJointBuilder::new()
                    .local_anchor1(anchor_a)
                    .local_anchor2(anchor_b)
                    .contacts_enabled(contacts_enabled);
                if limits_enabled {
                    builder = builder.limits([limit_min, limit_max]);
                }
                let mut j: GenericJoint = builder.into();
                Self::apply_motor_2d(
                    &mut j,
                    JointAxis::AngX,
                    drive_mode,
                    force_based,
                    drive_target,
                    drive_stiff,
                    drive_damp,
                    drive_max_force,
                );
                j
            }
            JOINT_SLIDER => {
                let mut builder = PrismaticJointBuilder::new(axis_a)
                    .local_anchor1(anchor_a)
                    .local_anchor2(anchor_b)
                    .contacts_enabled(contacts_enabled);
                if limits_enabled {
                    builder = builder.limits([limit_min, limit_max]);
                }
                let mut j: GenericJoint = builder.into();
                Self::apply_motor_2d(
                    &mut j,
                    JointAxis::LinX,
                    drive_mode,
                    force_based,
                    drive_target,
                    drive_stiff,
                    drive_damp,
                    drive_max_force,
                );
                j
            }
            JOINT_DISTANCE => RopeJointBuilder::new(limit_max.max(0.0))
                .local_anchor1(anchor_a)
                .local_anchor2(anchor_b)
                .contacts_enabled(contacts_enabled)
                .into(),
            JOINT_SPRING => SpringJointBuilder::new(limit_min.max(0.0), spring_stiff, spring_damp)
                .local_anchor1(anchor_a)
                .local_anchor2(anchor_b)
                .contacts_enabled(contacts_enabled)
                .into(),
            _ => {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::JointBuildFailed,
                    "jointKind2d",
                    "unknown 2D joint kind",
                ))
            }
        };
        g.contacts_enabled = contacts_enabled;
        let is_multibody = (jflags & 8) != 0;
        let wake_up = (jflags & 16) == 0;
        if is_multibody {
            let Some(mh) = self.multibody_joints.insert(b1, b2, g, wake_up) else {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::JointBuildFailed,
                    "multibodyLoop2d",
                    "2D multibody joint loop rejected",
                ));
            };
            self.multibody_to_handle.insert(jk, mh);
        } else {
            let jh = self.impulse_joints.insert(b1, b2, g, wake_up);
            self.joint_to_handle.insert(jk, (jh, kind));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_motor_2d(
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
        g.set_motor_model(
            axis,
            if force_based {
                MotorModel::ForceBased
            } else {
                MotorModel::AccelerationBased
            },
        );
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
        let jk = r.read_u32()?;
        let drive_mode = r.read_u8()?;
        let force_based = r.read_u8()? != 0;
        let wake = r.read_u8()? != 0;
        let _axis_override = r.read_u8()?;
        let target = r.read_f32("dt2d")?;
        let stiffness = r.read_f32("ds2d")?.max(0.0);
        let damping = r.read_f32("dd2d")?.max(0.0);
        let max_force = r.read_f32("dm2d")?.max(0.0);

        let &(jh, kind) = self.joint_to_handle.get(&jk).ok_or_else(|| {
            PhysicsWireError::new(PhysicsErrorCode::EntityNotFound, "jk2d", "2D joint not found")
        })?;
        let joint = self.impulse_joints.get_mut(jh, wake).ok_or_else(|| {
            PhysicsWireError::new(PhysicsErrorCode::EntityNotFound, "jh2d", "2D joint missing")
        })?;
        let axis = if kind == JOINT_HINGE || kind == JOINT_BALL {
            JointAxis::AngX
        } else {
            JointAxis::LinX
        };
        let b1 = joint.body1();
        let b2 = joint.body2();
        Self::apply_motor_2d(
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

    fn cmd_upsert_kcc(&mut self, payload: &[u8]) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        let ek = r.read_u32()?;
        let flags = r.read_u32()?;
        let offset = r.read_f32("kccOff2d")?.max(1.0e-4);
        let max_climb = r.read_f32("kccClimb2d")?;
        let min_slide = r.read_f32("kccSlide2d")?;
        let auto_h = r.read_f32("kccAh2d")?.max(0.0);
        let auto_w = r.read_f32("kccAw2d")?.max(0.0);
        let snap = r.read_f32("kccSnap2d")?.max(0.0);
        let mass = r.read_f32("kccMass2d")?.max(0.0);
        let up = if r.remaining() >= 12 {
            r.read_vec3("kccUp2d")?
        } else {
            [0.0, 1.0, 0.0]
        };
        self.kcc_configs.insert(
            ek,
            KccConfig3D {
                offset,
                max_slope_climb_angle: max_climb,
                min_slope_slide_angle: min_slide,
                autostep_max_height: auto_h,
                autostep_min_width: auto_w,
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

    fn cmd_step(
        &mut self,
        payload: &[u8],
        pool: Option<&Arc<rayon::ThreadPool>>,
        pool_threads: usize,
        deterministic: bool,
        parallel_threshold: u32,
    ) -> WireResult<bool> {
        let (dto, substeps) = if payload.is_empty() {
            (-1.0f32, 1u32)
        } else {
            let mut r = ByteReader::new(payload);
            (r.read_f32("dt2d")?, r.read_u32()?)
        };
        if substeps == 0 {
            self.bodies
                .propagate_modified_body_positions_to_colliders(&mut self.colliders);
            let handles: Vec<ColliderHandle> = self.colliders.iter().map(|(ch, _)| ch).collect();
            for ch in handles {
                let enabled = self.colliders.get(ch).is_some_and(|c| c.is_enabled());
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
            return Ok(false);
        }
        self.event_collector.items.lock().clear();

        let saved_dt = self.integration_parameters.dt;
        let step_dt = if dto > 0.0 { dto } else { saved_dt };
        self.integration_parameters.dt = step_dt;
        let mut any_parallel = false;

        for _ in 0..substeps.min(64) {
            let awake = self.bodies.iter().filter(|(_, rb)| rb.is_enabled() && rb.is_dynamic() && !rb.is_sleeping()).count() as u32;
            let use_parallel =
                !deterministic && pool_threads > 1 && pool.is_some() && awake >= parallel_threshold;
            if use_parallel {
                self.physics_pipeline.set_thread_pool(pool.cloned());
                any_parallel = true;
            } else {
                self.physics_pipeline.clear_thread_pool();
            }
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
            self.physics_pipeline.clear_thread_pool();
            self.fixed_step += 1;
            self.last_step_dt = step_dt;
            self.drain_events();
        }
        self.integration_parameters.dt = saved_dt;
        Ok(any_parallel)
    }

    fn drain_events(&mut self) {
        let mut raw = self.event_collector.items.lock();
        for ev in raw.drain(..) {
            self.event_scratch.push((
                ev.kind,
                self.collider_key_of(ev.c1),
                self.collider_key_of(ev.c2),
                self.entity_for_collider(ev.c1),
                self.entity_for_collider(ev.c2),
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
        let mut awake_dyn = 0u32;

        for (&bh, &ent) in &self.body_to_entity {
            let Some(rb) = self.bodies.get(bh) else {
                continue;
            };
            if !rb.is_enabled() {
                continue;
            }
            let sleeping = rb.is_sleeping();
            if rb.is_dynamic() && !sleeping {
                awake_dyn += 1;
            }
            if emit_sleep && rb.is_dynamic() {
                let prev = self.prev_sleeping.insert(ent, sleeping).unwrap_or(false);
                if prev != sleeping {
                    self.sleep_scratch.push((ent, u32::from(sleeping)));
                }
            } else {
                self.prev_sleeping.insert(ent, sleeping);
            }
            if emit_all || (rb.is_dynamic() && !sleeping) || rb.is_kinematic() {
                let t = rb.translation();
                let q = quat_from_rot2(*rb.rotation());
                let lv = rb.linvel();
                let av = rb.angvel();
                self.pose_scratch.push((
                    ent,
                    [t.x, t.y, 0.0],
                    q,
                    [lv.x, lv.y, 0.0],
                    [0.0, 0.0, av],
                ));
            }
        }
        self.pose_scratch.sort_unstable_by_key(|x| x.0);
        self.sleep_scratch.sort_unstable_by_key(|x| x.0);

        let emit_vel = (flags & FXP1_FLAG_EMIT_ACTIVE_VELOCITIES) != 0;
        let emit_ev = (flags & FXP1_FLAG_EMIT_CONTACT_EVENTS) != 0;
        let emit_cnt = (flags & FXP1_FLAG_EMIT_COUNTERS) != 0;
        let mut mask = FXPR_SEC_POSES;
        if emit_vel {
            mask |= FXPR_SEC_VELOCITIES;
        }
        if emit_sleep {
            mask |= FXPR_SEC_SLEEP_TRANSITIONS;
        }
        if emit_ev {
            mask |= FXPR_SEC_EVENTS;
        }
        if emit_cnt {
            mask |= FXPR_SEC_COUNTERS;
        }

        let mut w = ByteWriter::new(out);
        w.write_u32(FXPR_MAGIC);
        w.write_u16(FXP1_VERSION);
        w.write_u16(0);
        w.write_u32(self.pose_scratch.len() as u32);
        w.write_u32(if emit_ev { self.event_scratch.len() as u32 } else { 0 });
        w.write_u32(0);
        w.write_u32(if emit_sleep { self.sleep_scratch.len() as u32 } else { 0 });
        w.write_u32(mask);
        w.write_u32(awake_dyn);

        for &(ent, pos, rot, _, _) in &self.pose_scratch {
            w.write_u32(ent);
            w.write_vec3(pos);
            w.write_quat(rot);
        }
        if emit_vel {
            for &(_, _, _, lv, av) in &self.pose_scratch {
                w.write_vec3(lv);
                w.write_vec3(av);
            }
        }
        if emit_sleep {
            for &(ent, sl) in &self.sleep_scratch {
                w.write_u32(ent);
                w.write_u32(sl);
            }
        }
        if emit_ev {
            for &(kind, ca, cb, ea, eb, tf, mi, mf) in &self.event_scratch {
                w.write_u32(kind);
                w.write_u32(ca);
                w.write_u32(cb);
                w.write_u32(ea);
                w.write_u32(eb);
                w.write_f32(tf);
                w.write_f32(mi);
                w.write_u32(mf);
            }
        }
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
            let (qop, _qf, payload) = r.read_aligned_record()?;
            w.write_u16(qop);
            w.write_u16(0);
            let len_pos = w.len();
            w.write_u32(0);
            let start = w.len();
            self.exec_single_query_2d(qop, payload, &mut w)?;
            let raw_len = (w.len() - start) as u32;
            w.patch_u32(len_pos, raw_len);
            w.pad4();
        }
        let total = w.len() as u32;
        w.patch_u32(total_pos, total);
        Ok(())
    }

    fn build_flags_2d(fw: &QueryFilterWire) -> QueryFilterFlags {
        let mut flags = QueryFilterFlags::empty();
        if !fw.include_sensors {
            flags |= QueryFilterFlags::EXCLUDE_SENSORS;
        }
        if fw.exclude_fixed {
            flags |= QueryFilterFlags::EXCLUDE_FIXED;
        }
        if fw.exclude_dynamic {
            flags |= QueryFilterFlags::EXCLUDE_DYNAMIC;
        }
        if fw.exclude_kinematic {
            flags |= QueryFilterFlags::EXCLUDE_KINEMATIC;
        }
        flags
    }

    fn exec_single_query_2d(
        &mut self,
        qop: u16,
        payload: &[u8],
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        match qop {
            QOP_RAYCAST => {
                let orig = vec2_from3(r.read_vec3("ro2d")?);
                let dir_raw = vec2_from3(r.read_vec3("rd2d")?);
                let max_d = r.read_f32("maxd2d")?.max(0.0);
                let solid = r.read_u32()? != 0;
                let fw = QueryFilterWire::decode(&mut r)?;
                let Some(dir) = dir_raw.try_normalize() else {
                    w.write_u32(0);
                    return Ok(());
                };
                let pred = |ch: ColliderHandle, _: &rapier2d::geometry::Collider| {
                    !fw.exclude_entities.contains(&self.entity_for_collider(ch))
                };
                let qf = QueryFilter {
                    flags: Self::build_flags_2d(&fw),
                    groups: fw.groups_mask.map(unpack_groups_2d),
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: Some(&pred),
                };
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    qf,
                );
                let ray = Ray::new(orig, dir);
                if let Some((ch, inter)) = qp.cast_ray_and_get_normal(&ray, max_d, solid) {
                    let pt = ray.point_at(inter.time_of_impact);
                    w.write_u32(1);
                    w.write_u32(self.entity_for_collider(ch));
                    w.write_u32(self.collider_key_of(ch));
                    w.write_f32(inter.time_of_impact);
                    w.write_vec3([pt.x, pt.y, 0.0]);
                    w.write_vec3([inter.normal.x, inter.normal.y, 0.0]);
                } else {
                    w.write_u32(0);
                }
                Ok(())
            }
            QOP_RAYCAST_ALL => {
                let orig = vec2_from3(r.read_vec3("ro2d")?);
                let dir_raw = vec2_from3(r.read_vec3("rd2d")?);
                let max_d = r.read_f32("maxd2d")?.max(0.0);
                let solid = r.read_u32()? != 0;
                let fw = QueryFilterWire::decode(&mut r)?;
                let Some(dir) = dir_raw.try_normalize() else {
                    w.write_u32(0);
                    return Ok(());
                };
                let pred = |ch: ColliderHandle, _: &rapier2d::geometry::Collider| {
                    !fw.exclude_entities.contains(&self.entity_for_collider(ch))
                };
                let qf = QueryFilter {
                    flags: Self::build_flags_2d(&fw),
                    groups: fw.groups_mask.map(unpack_groups_2d),
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: Some(&pred),
                };
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    qf,
                );
                let ray = Ray::new(orig, dir);
                let mut hits = Vec::new();
                for (ch, _co, inter) in qp.intersect_ray(ray, max_d, solid) {
                    let pt = ray.point_at(inter.time_of_impact);
                    hits.push((
                        inter.time_of_impact,
                        self.entity_for_collider(ch),
                        self.collider_key_of(ch),
                        [pt.x, pt.y, 0.0],
                        [inter.normal.x, inter.normal.y, 0.0],
                    ));
                }
                hits.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
                w.write_u32(hits.len() as u32);
                for (d, e, ck, pt, n) in hits {
                    w.write_u32(e);
                    w.write_u32(ck);
                    w.write_f32(d);
                    w.write_vec3(pt);
                    w.write_vec3(n);
                }
                Ok(())
            }
            QOP_CAST_SHAPE => {
                let pos = vec2_from3(r.read_vec3("cp2d")?);
                let rot = rot2_from_quat(r.read_quat("cr2d")?);
                let dir_raw = vec2_from3(r.read_vec3("cd2d")?);
                let max_d = r.read_f32("cmd2d")?.max(0.0);
                let stop_pen = r.read_u32()? != 0;
                let fw = QueryFilterWire::decode(&mut r)?;
                let shape = Self::decode_shape_2d(&mut r, [1.0, 1.0, 1.0])?;
                let Some(dir) = dir_raw.try_normalize() else {
                    w.write_u32(0);
                    return Ok(());
                };
                let pred = |ch: ColliderHandle, _: &rapier2d::geometry::Collider| {
                    !fw.exclude_entities.contains(&self.entity_for_collider(ch))
                };
                let qf = QueryFilter {
                    flags: Self::build_flags_2d(&fw),
                    groups: fw.groups_mask.map(unpack_groups_2d),
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: Some(&pred),
                };
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    qf,
                );
                let opts = ShapeCastOptions {
                    max_time_of_impact: max_d,
                    target_distance: 0.0,
                    stop_at_penetration: stop_pen,
                    compute_impact_geometry_on_penetration: true,
                };
                if let Some((ch, hit)) =
                    qp.cast_shape(&Pose::from_parts(pos, rot), dir, shape.as_ref(), opts)
                {
                    w.write_u32(1);
                    w.write_u32(self.entity_for_collider(ch));
                    w.write_u32(self.collider_key_of(ch));
                    w.write_f32(hit.time_of_impact);
                    w.write_vec3([hit.witness1.x, hit.witness1.y, 0.0]);
                    w.write_vec3([hit.normal1.x, hit.normal1.y, 0.0]);
                } else {
                    w.write_u32(0);
                }
                Ok(())
            }
            QOP_OVERLAP_SHAPE => {
                let pos = vec2_from3(r.read_vec3("op2d")?);
                let rot = rot2_from_quat(r.read_quat("or2d")?);
                let fw = QueryFilterWire::decode(&mut r)?;
                let shape = Self::decode_shape_2d(&mut r, [1.0, 1.0, 1.0])?;
                let pred = |ch: ColliderHandle, _: &rapier2d::geometry::Collider| {
                    !fw.exclude_entities.contains(&self.entity_for_collider(ch))
                };
                let qf = QueryFilter {
                    flags: Self::build_flags_2d(&fw),
                    groups: fw.groups_mask.map(unpack_groups_2d),
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: Some(&pred),
                };
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    qf,
                );
                let mut ents: Vec<u32> = qp
                    .intersect_shape(Pose::from_parts(pos, rot), shape.as_ref())
                    .map(|(ch, _)| self.entity_for_collider(ch))
                    .filter(|&e| e != u32::MAX)
                    .collect();
                ents.sort_unstable();
                ents.dedup();
                w.write_u32(ents.len() as u32);
                for e in ents {
                    w.write_u32(e);
                }
                Ok(())
            }
            QOP_CLOSEST_POINT => {
                let pt = vec2_from3(r.read_vec3("pt2d")?);
                let max_d = r.read_f32("md2d")?.max(0.0);
                let fw = QueryFilterWire::decode(&mut r)?;
                let pred = |ch: ColliderHandle, _: &rapier2d::geometry::Collider| {
                    !fw.exclude_entities.contains(&self.entity_for_collider(ch))
                };
                let qf = QueryFilter {
                    flags: Self::build_flags_2d(&fw),
                    groups: fw.groups_mask.map(unpack_groups_2d),
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: Some(&pred),
                };
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    qf,
                );
                if let Some((ch, proj)) = qp.project_point(pt, max_d, true) {
                    let dist = if proj.is_inside {
                        0.0
                    } else {
                        (proj.point - pt).length()
                    };
                    if dist <= max_d {
                        let out_p = if proj.is_inside { pt } else { proj.point };
                        w.write_u32(1);
                        w.write_u32(self.entity_for_collider(ch));
                        w.write_u32(self.collider_key_of(ch));
                        w.write_u32(u32::from(proj.is_inside));
                        w.write_f32(dist);
                        w.write_vec3([out_p.x, out_p.y, 0.0]);
                        return Ok(());
                    }
                }
                w.write_u32(0);
                Ok(())
            }
            QOP_KCC_MOVE_AND_SLIDE => {
                let ek = r.read_u32()?;
                let dt_in = r.read_f32("kccDt2d")?;
                let desired = vec2_from3(r.read_vec3("kccDelta2d")?);
                let move_flags = r.read_u32()?;
                let custom_filter = if (move_flags & 4) != 0 {
                    Some(QueryFilterWire::decode(&mut r)?)
                } else {
                    None
                };
                let explicit_col_key = if (move_flags & 32) != 0 && r.remaining() >= 4 {
                    Some(r.read_u32()?)
                } else {
                    None
                };
                let dt = if dt_in >= 0.0 {
                    dt_in
                } else {
                    self.integration_parameters.dt
                };
                let cfg = self.kcc_configs.get(&ek).cloned().unwrap_or_default();
                let bh = *self.entity_to_body.get(&ek).ok_or_else(|| {
                    PhysicsWireError::new(PhysicsErrorCode::KccFailed, "ek2d", "2D KCC body missing")
                })?;
                let ch = explicit_col_key
                    .and_then(|ck| self.collider_to_handle.get(&ck).copied())
                    .or_else(|| {
                        self.bodies
                            .get(bh)
                            .and_then(|b| b.colliders().first().copied())
                    })
                    .ok_or_else(|| {
                        PhysicsWireError::new(
                            PhysicsErrorCode::KccFailed,
                            "ch2d",
                            "2D KCC collider missing",
                        )
                    })?;
                let cpose = *self.colliders[ch].position();
                let cshape = self.colliders.resolved_shape(ch).unwrap();
                let char_mass = cfg
                    .explicit_mass
                    .or_else(|| self.bodies.get(bh).map(|b| b.mass()))
                    .unwrap_or(0.0);

                let mut ctrl = KinematicCharacterController::default();
                ctrl.up = Vector::new(cfg.up[0], cfg.up[1])
                    .try_normalize()
                    .unwrap_or(Vector::Y);
                ctrl.offset = CharacterLength::Absolute(cfg.offset.max(1.0e-4));
                ctrl.slide = cfg.slide_enabled;
                ctrl.max_slope_climb_angle = cfg.max_slope_climb_angle;
                ctrl.min_slope_slide_angle = cfg.min_slope_slide_angle;
                ctrl.autostep = if cfg.autostep_max_height > 0.0 {
                    Some(CharacterAutostep {
                        max_height: CharacterLength::Absolute(cfg.autostep_max_height),
                        min_width: CharacterLength::Absolute(cfg.autostep_min_width),
                        include_dynamic_bodies: cfg.autostep_include_dynamic,
                    })
                } else {
                    None
                };
                ctrl.snap_to_ground = if cfg.snap_to_ground > 0.0 {
                    Some(CharacterLength::Absolute(cfg.snap_to_ground))
                } else {
                    None
                };

                let mut flags = QueryFilterFlags::EXCLUDE_SENSORS;
                let mut groups = None;
                let exclude_entities = custom_filter
                    .as_ref()
                    .map(|f| f.exclude_entities.as_slice())
                    .unwrap_or(&[]);
                if let Some(fw) = &custom_filter {
                    flags = Self::build_flags_2d(fw);
                    groups = fw.groups_mask.map(unpack_groups_2d);
                }

                let collider_to_entity = &self.handle_to_collider;
                let collider_parents = &self.collider_parent_entity;
                let mut events: Vec<CharacterCollision> = Vec::new();
                let eff = {
                    let pred = |och: ColliderHandle, _: &rapier2d::geometry::Collider| {
                        if exclude_entities.is_empty() {
                            return true;
                        }
                        let ent = collider_to_entity
                            .get(&och)
                            .and_then(|ck| collider_parents.get(ck))
                            .copied()
                            .unwrap_or(u32::MAX);
                        !exclude_entities.contains(&ent)
                    };
                    let qf = QueryFilter {
                        flags,
                        groups,
                        exclude_collider: Some(ch),
                        exclude_rigid_body: Some(bh),
                        predicate: if exclude_entities.is_empty() {
                            None
                        } else {
                            Some(&pred)
                        },
                    };
                    let mut qp = self.broad_phase.as_query_pipeline_mut(
                        self.narrow_phase.query_dispatcher(),
                        &mut self.bodies,
                        &mut self.colliders,
                        qf,
                    );
                    let res = ctrl.move_shape(
                        dt,
                        &qp.as_ref(),
                        cshape.as_ref(),
                        &cpose,
                        desired,
                        |ev| events.push(ev),
                    );
                    let apply_impulses = dt > 0.0
                        && if (move_flags & 8) != 0 {
                            (move_flags & 2) != 0
                        } else if (move_flags & 2) != 0 {
                            true
                        } else {
                            cfg.apply_impulses_to_dynamic
                        };
                    if apply_impulses && !events.is_empty() {
                        ctrl.solve_character_collision_impulses(
                            dt,
                            &mut qp,
                            cshape.as_ref(),
                            char_mass,
                            events.iter(),
                        );
                    }
                    res
                };

                let mut plat_ent = u32::MAX;
                let mut plat_vel = Vector::ZERO;
                if eff.grounded {
                    let mut best = 0.25f32;
                    for ev in &events {
                        let d = ev.hit.normal1.dot(ctrl.up);
                        if d > best {
                            if let Some(pb) = self
                                .colliders
                                .get(ev.handle)
                                .and_then(|c| c.parent())
                                .and_then(|h| self.bodies.get(h))
                            {
                                best = d;
                                plat_ent = self.entity_for_collider(ev.handle);
                                plat_vel = pb.velocity_at_point(ev.hit.witness1);
                            }
                        }
                    }
                }
                let applied = eff.translation;
                if (move_flags & 1) != 0 {
                    if let Some(rb) = self.bodies.get_mut(bh) {
                        let np = rb.translation() + applied;
                        if rb.is_kinematic() {
                            rb.set_next_kinematic_translation(np);
                            rb.set_translation(np, false);
                        } else {
                            rb.set_translation(np, true);
                        }
                    }
                    if let Some(co) = self.colliders.get_mut(ch) {
                        co.set_position(Pose::from_parts(cpose.translation + applied, cpose.rotation));
                    }
                }
                w.write_vec3([applied.x, applied.y, 0.0]);
                w.write_u32(u32::from(eff.grounded));
                w.write_u32(u32::from(eff.is_sliding_down_slope));
                w.write_u32(plat_ent);
                w.write_vec3([plat_vel.x, plat_vel.y, 0.0]);
                w.write_u32(events.len() as u32);
                for ev in &events {
                    w.write_u32(self.entity_for_collider(ev.handle));
                    w.write_u32(self.collider_key_of(ev.handle));
                    w.write_f32(ev.hit.time_of_impact);
                    w.write_vec3([ev.hit.witness1.x, ev.hit.witness1.y, 0.0]);
                    w.write_vec3([ev.hit.normal1.x, ev.hit.normal1.y, 0.0]);
                    w.write_f32(0.0);
                    w.write_f32(0.0);
                }
                if !events.is_empty() {
                    let active_dyn: Vec<RigidBodyHandle> = self
                        .bodies
                        .iter()
                        .filter_map(|(dbh, rb)| {
                            if rb.is_dynamic() && (rb.linvel() != Vector::ZERO || rb.angvel() != 0.0) {
                                Some(dbh)
                            } else {
                                None
                            }
                        })
                        .collect();
                    for dbh in active_dyn {
                        self.islands.wake_up(&mut self.bodies, dbh, true);
                    }
                }
                if (move_flags & 16) != 0 {
                    let mut pushed = Vec::new();
                    if !events.is_empty() {
                        for (&dbh, &dek) in &self.body_to_entity {
                            if let Some(rb) = self.bodies.get(dbh) {
                                if rb.is_dynamic() && !rb.is_sleeping() {
                                    let lv = rb.linvel();
                                    let av = rb.angvel();
                                    pushed.push((dek, [lv.x, lv.y, 0.0], [0.0, 0.0, av]));
                                }
                            }
                        }
                    }
                    w.write_u32(pushed.len() as u32);
                    for (dek, lv, av) in pushed {
                        w.write_u32(dek);
                        w.write_vec3(lv);
                        w.write_vec3(av);
                    }
                }
                Ok(())
            }
            QOP_DEBUG_LINES => {
                let _filter_bits = r.read_u32()?;
                let mut pipeline = DebugRenderPipeline::default();
                let mut segs: Vec<[f32; 6]> = Vec::new();
                let mut cols: Vec<[f32; 4]> = Vec::new();
                struct Backend2D<'a> {
                    segs: &'a mut Vec<[f32; 6]>,
                    cols: &'a mut Vec<[f32; 4]>,
                }
                impl<'a> DebugRenderBackend for Backend2D<'a> {
                    fn draw_line(
                        &mut self,
                        _object: DebugRenderObject,
                        a: Vector,
                        b: Vector,
                        color: [f32; 4],
                    ) {
                        self.segs.push([a.x, a.y, 0.0, b.x, b.y, 0.0]);
                        let rgba: Rgba = Hsla::new(color[0], color[1], color[2], color[3])
                            .into_color_unclamped();
                        self.cols.push([rgba.red, rgba.green, rgba.blue, rgba.alpha]);
                    }
                }
                let mut backend = Backend2D {
                    segs: &mut segs,
                    cols: &mut cols,
                };
                pipeline.render(
                    &mut backend,
                    &self.bodies,
                    &self.colliders,
                    &self.impulse_joints,
                    &self.multibody_joints,
                    &self.narrow_phase,
                    &self.soft_bodies,
                );
                w.write_u32(segs.len() as u32);
                for s in &segs {
                    for &v in s {
                        w.write_f32(v);
                    }
                }
                for c in &cols {
                    for &v in c {
                        w.write_f32(v);
                    }
                }
                Ok(())
            }
            QOP_CURRENT_CONTACTS => {
                let ent = r.read_u32()?;
                let has_filter = r.read_u32()? != 0;
                let filter_dir = vec2_from3(r.read_vec3("nfd2d")?)
                    .try_normalize()
                    .unwrap_or(Vector::Y);
                let min_dot = r.read_f32("mdot2d")?;

                w.write_u32(self.fixed_step as u32);
                w.write_u32((self.fixed_step >> 32) as u32);
                w.write_f32(self.last_step_dt);
                let mcount_pos = w.len();
                w.write_u32(0);
                let mut mcount = 0u32;

                for pair in self.narrow_phase.contact_pairs() {
                    if !pair.has_any_active_contact() {
                        continue;
                    }
                    let e1 = self.entity_for_collider(pair.collider1);
                    let e2 = self.entity_for_collider(pair.collider2);
                    let (is_first, other) = if e1 == ent && e2 != ent && e2 != u32::MAX {
                        (true, e2)
                    } else if e2 == ent && e1 != ent && e1 != u32::MAX {
                        (false, e1)
                    } else {
                        continue;
                    };
                    let awake_dynamic = [pair.collider1, pair.collider2].iter().any(|&ch| {
                        self.colliders
                            .get(ch)
                            .and_then(|c| c.parent())
                            .and_then(|bh| self.bodies.get(bh))
                            .is_some_and(|b| b.is_dynamic() && !b.is_sleeping())
                    });
                    for manifold in pair.solver_manifolds() {
                        let sc_len = manifold.data.solver_contacts.len();
                        if sc_len == 0 {
                            continue;
                        }
                        let normal_toward_other = if is_first {
                            manifold.data.normal
                        } else {
                            -manifold.data.normal
                        };
                        if has_filter && normal_toward_other.dot(filter_dir) <= min_dot {
                            continue;
                        }
                        let mut total_impulse = 0.0f32;
                        for sc in &manifold.data.solver_contacts {
                            if let Some(pt) = manifold.points.get(sc.contact_indices()[0] as usize) {
                                total_impulse += pt.data.impulse;
                            }
                        }
                        w.write_u32(other);
                        w.write_u32(sc_len as u32);
                        w.write_vec3([normal_toward_other.x, normal_toward_other.y, 0.0]);
                        w.write_u32(u32::from(awake_dynamic));
                        w.write_f32(if awake_dynamic { total_impulse } else { 0.0 });
                        for sc in &manifold.data.solver_contacts {
                            let (p1, p2) = manifold.data.solver_contact_world_points(sc, &self.bodies);
                            let world_pt = (p1 + p2) * 0.5;
                            let tracked = manifold.points.get(sc.contact_indices()[0] as usize);
                            let pre_vels = tracked.and_then(|pt| pt.data.pre_solve_velocities);
                            let imp = tracked.map_or(0.0, |pt| pt.data.impulse);
                            let mut pflags = 0u32;
                            if pre_vels.is_some() {
                                pflags |= 1;
                            }
                            if awake_dynamic {
                                pflags |= 2;
                            }
                            let (body_v, other_v) = if let Some(vels) = pre_vels {
                                if is_first {
                                    (vels[0], vels[1])
                                } else {
                                    (vels[1], vels[0])
                                }
                            } else {
                                (Vector::ZERO, Vector::ZERO)
                            };
                            w.write_vec3([world_pt.x, world_pt.y, 0.0]);
                            w.write_u32(pflags);
                            w.write_vec3([body_v.x, body_v.y, 0.0]);
                            w.write_vec3([other_v.x, other_v.y, 0.0]);
                            w.write_f32(if awake_dynamic { imp } else { 0.0 });
                        }
                        mcount += 1;
                    }
                }
                w.patch_u32(mcount_pos, mcount);
                Ok(())
            }
            QOP_CONTACT_PAIR_MANIFOLDS => {
                let ck1 = r.read_u32()?;
                let ck2 = r.read_u32()?;
                let solver = r.read_u32()? != 0;
                let (Some(&ch1), Some(&ch2)) = (
                    self.collider_to_handle.get(&ck1),
                    self.collider_to_handle.get(&ck2),
                ) else {
                    w.write_u32(0);
                    return Ok(());
                };
                let Some(pair) = self.narrow_phase.contact_pair(ch1, ch2) else {
                    w.write_u32(0);
                    return Ok(());
                };
                let flipped = pair.collider1 != ch1;
                let manifolds = if solver {
                    pair.solver_manifolds()
                } else {
                    pair.manifolds()
                };
                w.write_u32(1);
                w.write_u32(u32::from(flipped));
                w.write_u32(manifolds.len() as u32);
                for m in manifolds {
                    w.write_vec3([m.data.normal.x, m.data.normal.y, 0.0]);
                    w.write_vec3([m.local_n1.x, m.local_n1.y, 0.0]);
                    w.write_vec3([m.local_n2.x, m.local_n2.y, 0.0]);
                    w.write_u32(m.points.len() as u32);
                    for pt in &m.points {
                        w.write_vec3([pt.local_p1.x, pt.local_p1.y, 0.0]);
                        w.write_vec3([pt.local_p2.x, pt.local_p2.y, 0.0]);
                        w.write_f32(pt.dist);
                        w.write_f32(pt.data.impulse);
                    }
                    w.write_u32(m.data.solver_contacts.len() as u32);
                    for sc in &m.data.solver_contacts {
                        let (p1, p2) = m.data.solver_contact_world_points(sc, &self.bodies);
                        let world_pt = (p1 + p2) * 0.5;
                        let tracked = m.points.get(sc.contact_indices()[0] as usize);
                        let imp = tracked.map_or(0.0, |pt| pt.data.impulse);
                        let pre = tracked.and_then(|pt| pt.data.pre_solve_velocities);
                        w.write_vec3([world_pt.x, world_pt.y, 0.0]);
                        w.write_f32(sc.dist);
                        w.write_f32(imp);
                        if let Some(vels) = pre {
                            w.write_u32(1);
                            w.write_vec3([vels[0].x, vels[0].y, 0.0]);
                            w.write_vec3([vels[1].x, vels[1].y, 0.0]);
                        } else {
                            w.write_u32(0);
                            w.write_vec3([0.0; 3]);
                            w.write_vec3([0.0; 3]);
                        }
                    }
                }
                Ok(())
            }
            QOP_INTERSECTION_PAIR => {
                let mode = r.read_u32()?;
                let ck1 = r.read_u32()?;
                let ck2 = r.read_u32()?;
                let Some(&ch1) = self.collider_to_handle.get(&ck1) else {
                    w.write_u32(0);
                    return Ok(());
                };
                if mode == 0 {
                    let Some(&ch2) = self.collider_to_handle.get(&ck2) else {
                        w.write_u32(0);
                        return Ok(());
                    };
                    let hit = self.narrow_phase.intersection_pair(ch1, ch2) == Some(true);
                    w.write_u32(u32::from(hit));
                } else {
                    let mut hits = Vec::new();
                    for (h1, h2, inter) in self.narrow_phase.intersection_pairs_with(ch1) {
                        if inter {
                            let other = if h1 == ch1 { h2 } else { h1 };
                            let ock = self.collider_key_of(other);
                            if ock != u32::MAX {
                                hits.push(ock);
                            }
                        }
                    }
                    w.write_u32(hits.len() as u32);
                    for ock in hits {
                        w.write_u32(ock);
                    }
                }
                Ok(())
            }
            QOP_READ_BODY_STATE | QOP_READ_BODY_EXTENDED => {
                let extended = qop == QOP_READ_BODY_EXTENDED;
                let count = r.read_u32()? as usize;
                let mut keys = Vec::with_capacity(count);
                for _ in 0..count {
                    keys.push(r.read_u32()?);
                }
                w.write_u32(keys.len() as u32);
                for key in keys {
                    w.write_u32(key);
                    if let Some(rb) = self.entity_to_body.get(&key).and_then(|h| self.bodies.get(*h))
                    {
                        let mut flags = 1u32;
                        if rb.is_sleeping() {
                            flags |= 2;
                        }
                        if rb.is_dynamic() {
                            flags |= 4;
                        }
                        if rb.is_kinematic() {
                            flags |= 8;
                        }
                        if rb.is_ccd_enabled() {
                            flags |= 16;
                        }
                        let t = rb.translation();
                        let q = quat_from_rot2(*rb.rotation());
                        let lv = rb.linvel();
                        w.write_u32(flags);
                        w.write_vec3([t.x, t.y, 0.0]);
                        w.write_quat(q);
                        w.write_vec3([lv.x, lv.y, 0.0]);
                        w.write_vec3([0.0, 0.0, rb.angvel()]);
                        let m = rb.mass();
                        w.write_f32(m);
                        w.write_f32(if m > 0.0 { 1.0 / m } else { 0.0 });
                        if extended {
                            let lcom = rb.local_center_of_mass();
                            let wcom = rb.center_of_mass();
                            w.write_vec3([lcom.x, lcom.y, 0.0]);
                            w.write_vec3([wcom.x, wcom.y, 0.0]);
                            let eff = rb.mass_properties().effective_angular_inertia();
                            let inv = rb.mass_properties().effective_world_inv_inertia;
                            for &v in &[0.0, 0.0, 0.0, 0.0, 0.0, eff, 0.0, 0.0, 0.0, 0.0, 0.0, inv] {
                                w.write_f32(v);
                            }
                        }
                    } else {
                        w.write_u32(0);
                        w.write_vec3([0.0; 3]);
                        w.write_quat([0.0, 0.0, 0.0, 1.0]);
                        w.write_vec3([0.0; 3]);
                        w.write_vec3([0.0; 3]);
                        w.write_f32(0.0);
                        w.write_f32(0.0);
                        if extended {
                            w.write_vec3([0.0; 3]);
                            w.write_vec3([0.0; 3]);
                            for _ in 0..12 {
                                w.write_f32(0.0);
                            }
                        }
                    }
                }
                Ok(())
            }
            QOP_SHAPE_QUERY => {
                let sub_op = r.read_u32()?;
                let src1 = r.read_u32()?;
                let (pos1, shape1) = if src1 == 0 {
                    let ck1 = r.read_u32()?;
                    let Some(&ch1) = self.collider_to_handle.get(&ck1) else {
                        w.write_u32(0);
                        return Ok(());
                    };
                    let (Some(co1), Some(sh1)) = (self.colliders.get(ch1), self.colliders.resolved_shape(ch1)) else {
                        w.write_u32(0);
                        return Ok(());
                    };
                    (*co1.position(), sh1)
                } else {
                    let p = vec2_from3(r.read_vec3("sq2Pos1")?);
                    let q = r.read_quat("sq2Rot1")?;
                    let sh = Self::decode_shape_2d(&mut r, [1.0, 1.0, 1.0])?;
                    (Pose::from_parts(p, rot2_from_quat(q)), sh)
                };
                match sub_op {
                    1 => {
                        let orig = vec2_from3(r.read_vec3("sq2Ro")?);
                        let dir = vec2_from3(r.read_vec3("sq2Rd")?);
                        let max_toi = r.read_f32("sq2Max")?;
                        let solid = r.read_u32()? != 0;
                        if let Some(inter) = shape1.as_ref().cast_ray_and_get_normal(&pos1, &Ray::new(orig, dir), max_toi, solid) {
                            let (ft, fid) = match inter.feature {
                                rapier2d::parry::shape::FeatureId::Vertex(id) => (0u32, id),
                                rapier2d::parry::shape::FeatureId::Face(id) => (2u32, id),
                                rapier2d::parry::shape::FeatureId::Unknown => (3u32, u32::MAX),
                            };
                            w.write_u32(1);
                            w.write_f32(inter.time_of_impact);
                            w.write_vec3([inter.normal.x, inter.normal.y, 0.0]);
                            w.write_u32(ft);
                            w.write_u32(fid);
                        } else {
                            w.write_u32(0);
                        }
                    }
                    2 => {
                        let pt = vec2_from3(r.read_vec3("sq2Pt")?);
                        let solid = r.read_u32()? != 0;
                        let proj = shape1.as_ref().project_point(&pos1, pt, solid);
                        w.write_u32(1);
                        w.write_vec3([proj.point.x, proj.point.y, 0.0]);
                        w.write_u32(u32::from(proj.is_inside));
                    }
                    3 => {
                        let pt = vec2_from3(r.read_vec3("sq2Pt")?);
                        w.write_u32(u32::from(shape1.as_ref().contains_point(&pos1, pt)));
                    }
                    4 => {
                        let orig = vec2_from3(r.read_vec3("sq2Ro")?);
                        let dir = vec2_from3(r.read_vec3("sq2Rd")?);
                        let max_toi = r.read_f32("sq2Max")?;
                        w.write_u32(u32::from(shape1.as_ref().intersects_ray(&pos1, &Ray::new(orig, dir), max_toi)));
                    }
                    5 | 6 | 7 => {
                        let vel1 = if sub_op == 7 { vec2_from3(r.read_vec3("sq2V1")?) } else { Vector::ZERO };
                        let src2 = r.read_u32()?;
                        let (pos2, shape2) = if src2 == 0 {
                            let ck2 = r.read_u32()?;
                            let Some(&ch2) = self.collider_to_handle.get(&ck2) else {
                                w.write_u32(0);
                                return Ok(());
                            };
                            let (Some(co2), Some(sh2)) = (self.colliders.get(ch2), self.colliders.resolved_shape(ch2)) else {
                                w.write_u32(0);
                                return Ok(());
                            };
                            (*co2.position(), sh2)
                        } else {
                            let p = vec2_from3(r.read_vec3("sq2Pos2")?);
                            let q = r.read_quat("sq2Rot2")?;
                            let sh = Self::decode_shape_2d(&mut r, [1.0, 1.0, 1.0])?;
                            (Pose::from_parts(p, rot2_from_quat(q)), sh)
                        };
                        if sub_op == 5 {
                            let hit = rapier2d::parry::query::intersection_test(&pos1, shape1.as_ref(), &pos2, shape2.as_ref()).is_ok_and(|s| s.intersecting);
                            w.write_u32(u32::from(hit));
                        } else if sub_op == 6 {
                            let pred = r.read_f32("sq2Pred")?;
                            if let Ok(Some(c)) = rapier2d::parry::query::contact(&pos1, shape1.as_ref(), &pos2, shape2.as_ref(), pred) {
                                w.write_u32(1);
                                w.write_f32(c.dist);
                                w.write_vec3([c.point1.x, c.point1.y, 0.0]);
                                w.write_vec3([c.point2.x, c.point2.y, 0.0]);
                                w.write_vec3([c.normal1.x, c.normal1.y, 0.0]);
                                w.write_vec3([c.normal2.x, c.normal2.y, 0.0]);
                            } else {
                                w.write_u32(0);
                            }
                        } else {
                            let vel2 = vec2_from3(r.read_vec3("sq2V2")?);
                            let target_dist = r.read_f32("sq2Td")?;
                            let max_toi = r.read_f32("sq2Mt")?;
                            let stop_at_pen = r.read_u32()? != 0;
                            if let Ok(Some(hit)) = rapier2d::parry::query::cast_shapes(
                                &pos1,
                                vel1,
                                shape1.as_ref(),
                                &pos2,
                                vel2,
                                shape2.as_ref(),
                                ShapeCastOptions {
                                    max_time_of_impact: max_toi,
                                    target_distance: target_dist,
                                    stop_at_penetration: stop_at_pen,
                                    compute_impact_geometry_on_penetration: true,
                                },
                            ) {
                                w.write_u32(1);
                                w.write_f32(hit.time_of_impact);
                                w.write_vec3([hit.witness1.x, hit.witness1.y, 0.0]);
                                w.write_vec3([hit.witness2.x, hit.witness2.y, 0.0]);
                                w.write_vec3([hit.normal1.x, hit.normal1.y, 0.0]);
                                w.write_vec3([hit.normal2.x, hit.normal2.y, 0.0]);
                            } else {
                                w.write_u32(0);
                            }
                        }
                    }
                    _ => {
                        w.write_u32(0);
                    }
                }
                Ok(())
            }
            _ => Err(PhysicsWireError::new(
                PhysicsErrorCode::UnknownOpcode,
                "qop2d",
                format!("unsupported 2D FXPQ query opcode {qop}"),
            )),
        }
    }

    pub fn take_snapshot(&self) -> WireResult<Vec<u8>> {
        let snap = Snapshot2DRef {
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
            kcc_configs: &self.kcc_configs,
            prev_sleeping: &self.prev_sleeping,
            fixed_step: self.fixed_step,
            last_step_dt: self.last_step_dt,
        };
        let payload = bincode::serialize(&snap).map_err(|e| {
            PhysicsWireError::new(
                PhysicsErrorCode::SnapshotFailed,
                "bincode2d",
                format!("2D snapshot serialize failed: {e}"),
            )
        })?;
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&FXSN_MAGIC);
        out.extend_from_slice(&FXSN_VERSION.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&payload);
        Ok(out)
    }

    pub fn restore_snapshot(&mut self, bytes: &[u8]) -> WireResult<bool> {
        if bytes.len() < 8 || bytes[0..4] != FXSN_MAGIC {
            return Ok(false);
        }
        let ver = u16::from_le_bytes([bytes[4], bytes[5]]);
        let dim = u16::from_le_bytes([bytes[6], bytes[7]]);
        if ver != FXSN_VERSION || dim != 2 {
            return Ok(false);
        }
        let Ok(d) = bincode::deserialize::<Snapshot2DOwned>(&bytes[8..]) else {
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
        self.kcc_configs = d.kcc_configs;
        self.prev_sleeping = d.prev_sleeping;
        self.fixed_step = d.fixed_step;
        self.last_step_dt = d.last_step_dt;

        self.physics_pipeline = PhysicsPipeline::new();
        self.physics_pipeline.counters.enable();
        self.collision_pipeline = CollisionPipeline::new();
        self.ccd_solver = CCDSolver::new();
        self.event_collector.items.lock().clear();
        self.event_scratch.clear();
        Ok(true)
    }
}
