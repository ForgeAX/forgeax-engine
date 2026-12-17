//! Binary wire protocol definitions and zero-allocation cursors for `FXP1`, `FXPR`, `FXPQ`, `FXQR`.

use crate::abi_generated::{
    PHYSICS_BATCH_MAGIC, PHYSICS_BATCH_VERSION, PHYSICS_OP_APPLY_FORCES_IMPULSES_BATCH,
    PHYSICS_OP_RELEASE_SHARED_GEOMETRY, PHYSICS_OP_REMOVE_COLLIDER, PHYSICS_OP_REMOVE_DEFORMABLE,
    PHYSICS_OP_REMOVE_JOINT, PHYSICS_OP_REMOVE_KCC, PHYSICS_OP_REMOVE_RIGID_BODY,
    PHYSICS_OP_SET_BODY_POSE_VEL_BATCH, PHYSICS_OP_SET_WORLD_CONFIG, PHYSICS_OP_STEP,
    PHYSICS_OP_UPDATE_DEFORMABLE_PARAMS, PHYSICS_OP_UPDATE_JOINT_DRIVE,
    PHYSICS_OP_UPDATE_VOXEL_REGION_DELTA, PHYSICS_OP_UPSERT_COLLIDER,
    PHYSICS_OP_UPSERT_DEFORMABLE, PHYSICS_OP_UPSERT_JOINT, PHYSICS_OP_UPSERT_KCC,
    PHYSICS_OP_UPSERT_RIGID_BODY, PHYSICS_OP_UPSERT_SHARED_GEOMETRY,
};

pub const FXP1_MAGIC: u32 = u32::from_le_bytes(PHYSICS_BATCH_MAGIC);
pub const FXP1_VERSION: u16 = PHYSICS_BATCH_VERSION;
pub const FXPR_MAGIC: u32 = 0x5250_5846; // "FXPR" LE
pub const FXPQ_MAGIC: u32 = 0x5150_5846; // "FXPQ" LE
pub const FXQR_MAGIC: u32 = 0x5251_5846; // "FXQR" LE
pub const FXSN_MAGIC: [u8; 4] = *b"FXSN";
pub const FXSN_VERSION: u16 = 1;

// FXP1 request header flags
pub const FXP1_FLAG_EMIT_COUNTERS: u16 = 1 << 0;
pub const FXP1_FLAG_EMIT_SOFT_VERTICES: u16 = 1 << 1;
pub const FXP1_FLAG_EMIT_ACTIVE_VELOCITIES: u16 = 1 << 2;
pub const FXP1_FLAG_EMIT_CONTACT_EVENTS: u16 = 1 << 3;
pub const FXP1_FLAG_EMIT_SLEEP_TRANSITIONS: u16 = 1 << 4;
pub const FXP1_FLAG_EMIT_MANIFOLDS: u16 = 1 << 5;
pub const FXP1_FLAG_EMIT_ALL_POSES: u16 = 1 << 6;
pub const FXP1_FLAG_EMIT_SOFT_VELOCITIES: u16 = 1 << 7;

// FXPR response sectionMask bits
pub const FXPR_SEC_POSES: u32 = 1 << 0;
pub const FXPR_SEC_VELOCITIES: u32 = 1 << 1;
pub const FXPR_SEC_SLEEP_TRANSITIONS: u32 = 1 << 2;
pub const FXPR_SEC_EVENTS: u32 = 1 << 3;
pub const FXPR_SEC_SOFT_VERTICES: u32 = 1 << 4;
pub const FXPR_SEC_COUNTERS: u32 = 1 << 5;
pub const FXPR_SEC_MANIFOLDS: u32 = 1 << 6;
pub const FXPR_SEC_SOFT_VELOCITIES: u32 = 1 << 7;

// Event kinds in FXPR Events section
pub const EVENT_COLLISION_STARTED: u32 = 1;
pub const EVENT_COLLISION_STOPPED: u32 = 2;
pub const EVENT_SENSOR_ENTERED: u32 = 3;
pub const EVENT_SENSOR_EXITED: u32 = 4;
pub const EVENT_CONTACT_FORCE: u32 = 5;
pub const EVENT_SOFT_BODY_TEAR: u32 = 6;

// Command opcodes re-exported for ergonomic matching
pub const OP_SET_WORLD_CONFIG: u16 = PHYSICS_OP_SET_WORLD_CONFIG;
pub const OP_UPSERT_RIGID_BODY: u16 = PHYSICS_OP_UPSERT_RIGID_BODY;
pub const OP_REMOVE_RIGID_BODY: u16 = PHYSICS_OP_REMOVE_RIGID_BODY;
pub const OP_SET_BODY_POSE_VEL_BATCH: u16 = PHYSICS_OP_SET_BODY_POSE_VEL_BATCH;
pub const OP_APPLY_FORCES_IMPULSES_BATCH: u16 = PHYSICS_OP_APPLY_FORCES_IMPULSES_BATCH;
pub const OP_UPSERT_SHARED_GEOMETRY: u16 = PHYSICS_OP_UPSERT_SHARED_GEOMETRY;
pub const OP_UPDATE_VOXEL_REGION_DELTA: u16 = PHYSICS_OP_UPDATE_VOXEL_REGION_DELTA;
pub const OP_RELEASE_SHARED_GEOMETRY: u16 = PHYSICS_OP_RELEASE_SHARED_GEOMETRY;
pub const OP_UPSERT_COLLIDER: u16 = PHYSICS_OP_UPSERT_COLLIDER;
pub const OP_REMOVE_COLLIDER: u16 = PHYSICS_OP_REMOVE_COLLIDER;
pub const OP_UPSERT_JOINT: u16 = PHYSICS_OP_UPSERT_JOINT;
pub const OP_UPDATE_JOINT_DRIVE: u16 = PHYSICS_OP_UPDATE_JOINT_DRIVE;
pub const OP_REMOVE_JOINT: u16 = PHYSICS_OP_REMOVE_JOINT;
pub const OP_UPSERT_DEFORMABLE: u16 = PHYSICS_OP_UPSERT_DEFORMABLE;
pub const OP_UPDATE_DEFORMABLE_PARAMS: u16 = PHYSICS_OP_UPDATE_DEFORMABLE_PARAMS;
pub const OP_REMOVE_DEFORMABLE: u16 = PHYSICS_OP_REMOVE_DEFORMABLE;
pub const OP_UPSERT_KCC: u16 = PHYSICS_OP_UPSERT_KCC;
pub const OP_REMOVE_KCC: u16 = PHYSICS_OP_REMOVE_KCC;
pub const OP_STEP: u16 = PHYSICS_OP_STEP;
pub const OP_SET_HOOK_OVERRIDES: u16 = 20;

// Query opcodes (FXPQ)
pub const QOP_RAYCAST: u16 = 1;
pub const QOP_RAYCAST_ALL: u16 = 2;
pub const QOP_CAST_SHAPE: u16 = 3;
pub const QOP_OVERLAP_SHAPE: u16 = 4;
pub const QOP_CLOSEST_POINT: u16 = 5;
pub const QOP_POINT_PROJECTION: u16 = 6;
pub const QOP_SWEEP_SPHERE_ALL: u16 = 7;
pub const QOP_CONTACT_NEIGHBORS_BATCH: u16 = 8;
pub const QOP_CURRENT_CONTACTS: u16 = 9;
pub const QOP_KCC_MOVE_AND_SLIDE: u16 = 10;
pub const QOP_DEBUG_LINES: u16 = 11;
pub const QOP_READ_BODY_STATE: u16 = 12;
pub const QOP_STATIC_PARTICIPATION: u16 = 13;
pub const QOP_BODY_CONTACT_PAIRS: u16 = 14;
pub const QOP_CONTACT_PAIR_MANIFOLDS: u16 = 15;
pub const QOP_INTERSECTION_PAIR: u16 = 16;
pub const QOP_READ_BODY_EXTENDED: u16 = 17;
pub const QOP_SOFT_BODY_OP: u16 = 18;
pub const QOP_SHAPE_QUERY: u16 = 19;

// Unified ShapeDescriptor tags
pub const SHAPE_CUBOID: u8 = 0;
pub const SHAPE_BALL: u8 = 1;
pub const SHAPE_CAPSULE_Y: u8 = 2;
pub const SHAPE_CYLINDER: u8 = 3;
pub const SHAPE_CONE: u8 = 4;
pub const SHAPE_ROUND_CUBOID: u8 = 5;
pub const SHAPE_ROUND_CYLINDER: u8 = 6;
pub const SHAPE_ROUND_CONE: u8 = 7;
pub const SHAPE_CONVEX_HULL: u8 = 8;
pub const SHAPE_TRIMESH: u8 = 9;
pub const SHAPE_HEIGHTFIELD: u8 = 10;
pub const SHAPE_VOXELS_COORDS: u8 = 11;
pub const SHAPE_VOXELS_REGIONS: u8 = 12;
pub const SHAPE_COMPOUND: u8 = 13;
pub const SHAPE_HALFSPACE: u8 = 14;

// Joint kind tags
pub const JOINT_FIXED: u8 = 0;
pub const JOINT_HINGE: u8 = 1;
pub const JOINT_SLIDER: u8 = 2;
pub const JOINT_BALL: u8 = 3;
pub const JOINT_DISTANCE: u8 = 4;
pub const JOINT_SPRING: u8 = 5;

// Deformable kind & subOp tags
pub const DEFORM_CLOTH_GRID: u8 = 0;
pub const DEFORM_TRIMESH: u8 = 1;
pub const DEFORM_TETRAHEDRA: u8 = 2;
pub const DEFORM_CUBOID: u8 = 3;

pub const DEFORM_SUBOP_WIND: u8 = 0;
pub const DEFORM_SUBOP_IMPULSE: u8 = 1;
pub const DEFORM_SUBOP_PARTICLE_IMPULSES: u8 = 2;
pub const DEFORM_SUBOP_SET_KINEMATIC_TARGETS: u8 = 3;
pub const DEFORM_SUBOP_CLEAR_KINEMATIC_TARGETS: u8 = 4;
pub const DEFORM_SUBOP_TELEPORT: u8 = 5;
pub const DEFORM_SUBOP_ATTACH_PARTICLES: u8 = 6;
pub const DEFORM_SUBOP_SET_VELOCITIES: u8 = 7;
pub const DEFORM_SUBOP_UPDATE_MATERIAL: u8 = 8;

#[repr(u16)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum PhysicsErrorCode {
    Ok = 0,
    InvalidHandle = 1,
    InvalidDimension = 2,
    InvalidMagicOrVersion = 3,
    TruncatedPayload = 4,
    UnknownOpcode = 5,
    NonFiniteFloat = 6,
    InvalidConfig = 7,
    EntityNotFound = 8,
    GeometryNotFound = 9,
    ColliderBuildFailed = 10,
    JointBuildFailed = 11,
    SoftBodyFailed = 12,
    KccFailed = 13,
    QueryFailed = 14,
    SnapshotFailed = 15,
    InternalPanic = 16,
}

impl PhysicsErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::InvalidHandle => "invalid-handle",
            Self::InvalidDimension => "invalid-dimension",
            Self::InvalidMagicOrVersion => "invalid-magic-or-version",
            Self::TruncatedPayload => "truncated-payload",
            Self::UnknownOpcode => "unknown-opcode",
            Self::NonFiniteFloat => "non-finite-float",
            Self::InvalidConfig => "invalid-config",
            Self::EntityNotFound => "entity-not-found",
            Self::GeometryNotFound => "geometry-not-found",
            Self::ColliderBuildFailed => "collider-build-failed",
            Self::JointBuildFailed => "joint-build-failed",
            Self::SoftBodyFailed => "soft-body-failed",
            Self::KccFailed => "kcc-failed",
            Self::QueryFailed => "query-failed",
            Self::SnapshotFailed => "snapshot-failed",
            Self::InternalPanic => "internal-panic",
        }
    }
}

#[derive(Clone, Debug)]
pub struct PhysicsWireError {
    pub code: PhysicsErrorCode,
    pub message: String,
    pub detail: &'static str,
}

impl PhysicsWireError {
    pub fn new(code: PhysicsErrorCode, detail: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail,
        }
    }
}

pub type WireResult<T> = Result<T, PhysicsWireError>;

#[inline(always)]
pub fn align4(len: usize) -> usize {
    (len + 3) & !3
}

pub struct ByteReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    #[inline]
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    #[inline]
    pub fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    #[inline]
    pub fn read_bytes(&mut self, len: usize) -> WireResult<&'a [u8]> {
        let end = self.pos.checked_add(len).ok_or_else(|| {
            PhysicsWireError::new(PhysicsErrorCode::TruncatedPayload, "overflow", "byte slice overflow")
        })?;
        if end > self.buf.len() {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::TruncatedPayload,
                "eof",
                format!("unexpected EOF: need {len} bytes at {}, len={}", self.pos, self.buf.len()),
            ));
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    #[inline]
    pub fn read_aligned_record(&mut self) -> WireResult<(u16, u16, &'a [u8])> {
        let opcode = self.read_u16()?;
        let rec_flags = self.read_u16()?;
        let len = self.read_u32()? as usize;
        let padded = align4(len);
        let raw = self.read_bytes(padded)?;
        Ok((opcode, rec_flags, &raw[..len]))
    }

    #[inline]
    pub fn skip_pad4(&mut self) -> WireResult<()> {
        let aligned = align4(self.pos);
        if aligned > self.buf.len() {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::TruncatedPayload,
                "align4",
                "missing 4-byte alignment padding",
            ));
        }
        self.pos = aligned;
        Ok(())
    }

    #[inline]
    pub fn read_u8(&mut self) -> WireResult<u8> {
        Ok(self.read_bytes(1)?[0])
    }

    #[inline]
    pub fn read_i8(&mut self) -> WireResult<i8> {
        Ok(self.read_u8()? as i8)
    }

    #[inline]
    pub fn read_u16(&mut self) -> WireResult<u16> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    #[inline]
    pub fn read_u32(&mut self) -> WireResult<u32> {
        let b = self.read_bytes(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    pub fn read_i32(&mut self) -> WireResult<i32> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    pub fn read_f32(&mut self, field: &'static str) -> WireResult<f32> {
        let b = self.read_bytes(4)?;
        let v = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        if !v.is_finite() {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::NonFiniteFloat,
                field,
                format!("non-finite float in {field}: {v}"),
            ));
        }
        Ok(v)
    }

    #[inline]
    pub fn read_raw_f32(&mut self) -> WireResult<f32> {
        let b = self.read_bytes(4)?;
        Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    pub fn read_raw_vec3(&mut self) -> WireResult<[f32; 3]> {
        Ok([
            self.read_raw_f32()?,
            self.read_raw_f32()?,
            self.read_raw_f32()?,
        ])
    }

    #[inline]
    pub fn read_raw_f64(&mut self) -> WireResult<f64> {
        let b = self.read_bytes(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    #[inline]
    pub fn read_vec3(&mut self, field: &'static str) -> WireResult<[f32; 3]> {
        Ok([
            self.read_f32(field)?,
            self.read_f32(field)?,
            self.read_f32(field)?,
        ])
    }

    #[inline]
    pub fn read_quat(&mut self, field: &'static str) -> WireResult<[f32; 4]> {
        let q = [
            self.read_f32(field)?,
            self.read_f32(field)?,
            self.read_f32(field)?,
            self.read_f32(field)?,
        ];
        let norm_sq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
        if norm_sq <= 1.0e-12 || !norm_sq.is_finite() {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::NonFiniteFloat,
                field,
                "zero or non-finite quaternion",
            ));
        }
        let inv = 1.0 / norm_sq.sqrt();
        Ok([q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv])
    }
}

#[derive(Clone, Debug, Default)]
pub struct QueryFilterWire {
    pub include_sensors: bool,
    pub exclude_fixed: bool,
    pub exclude_dynamic: bool,
    pub exclude_kinematic: bool,
    pub groups_mask: Option<u32>,
    pub exclude_entities: Vec<u32>,
}

impl QueryFilterWire {
    pub fn decode(r: &mut ByteReader<'_>) -> WireResult<Self> {
        let flags = r.read_u32()?;
        let groups = r.read_u32()?;
        let exclude_count = r.read_u32()? as usize;
        let _reserved = r.read_u32()?;
        if exclude_count > 65_536 {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::QueryFailed,
                "excludeEntityCount",
                "excludeEntityCount exceeds 65536",
            ));
        }
        let mut exclude_entities = Vec::with_capacity(exclude_count);
        for _ in 0..exclude_count {
            exclude_entities.push(r.read_u32()?);
        }
        Ok(Self {
            include_sensors: (flags & 1) != 0,
            exclude_fixed: (flags & 2) != 0,
            exclude_dynamic: (flags & 4) != 0,
            exclude_kinematic: (flags & 8) != 0,
            groups_mask: if (flags & 16) != 0 { Some(groups) } else { None },
            exclude_entities,
        })
    }
}

pub struct ByteWriter<'a> {
    pub buf: &'a mut Vec<u8>,
}

impl<'a> ByteWriter<'a> {
    #[inline]
    pub fn new(buf: &'a mut Vec<u8>) -> Self {
        buf.clear();
        Self { buf }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.buf.len()
    }

    #[inline]
    pub fn write_u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_f32(&mut self, v: f32) {
        let clean = if v.is_finite() { v } else { 0.0 };
        self.buf.extend_from_slice(&clean.to_le_bytes());
    }

    #[inline]
    pub fn write_vec3(&mut self, v: [f32; 3]) {
        self.write_f32(v[0]);
        self.write_f32(v[1]);
        self.write_f32(v[2]);
    }

    #[inline]
    pub fn write_quat(&mut self, q: [f32; 4]) {
        self.write_f32(q[0]);
        self.write_f32(q[1]);
        self.write_f32(q[2]);
        self.write_f32(q[3]);
    }

    #[inline]
    pub fn pad4(&mut self) {
        while (self.buf.len() & 3) != 0 {
            self.buf.push(0);
        }
    }

    #[inline]
    pub fn patch_u32(&mut self, offset: usize, v: u32) {
        self.buf[offset..offset + 4].copy_from_slice(&v.to_le_bytes());
    }
}

pub fn encode_fxpr_error(out: &mut Vec<u8>, err: &PhysicsWireError) {
    let json = serde_json::json!({
        "code": err.code.as_str(),
        "errorCode": err.code as u16,
        "message": err.message,
        "detail": err.detail,
    })
    .to_string();
    let mut w = ByteWriter::new(out);
    w.write_u32(FXPR_MAGIC);
    w.write_u16(FXP1_VERSION);
    w.write_u16(err.code as u16);
    for _ in 0..6 {
        w.write_u32(0);
    }
    w.buf.extend_from_slice(json.as_bytes());
    w.pad4();
}

pub fn encode_fxqr_error(out: &mut Vec<u8>, err: &PhysicsWireError) {
    let json = serde_json::json!({
        "code": err.code.as_str(),
        "errorCode": err.code as u16,
        "message": err.message,
        "detail": err.detail,
    })
    .to_string();
    let mut w = ByteWriter::new(out);
    w.write_u32(FXQR_MAGIC);
    w.write_u16(FXP1_VERSION);
    w.write_u16(err.code as u16);
    w.write_u32(0);
    let total_pos = w.len();
    w.write_u32(0);
    w.buf.extend_from_slice(json.as_bytes());
    w.pad4();
    let total = w.len() as u32;
    w.patch_u32(total_pos, total);
}
