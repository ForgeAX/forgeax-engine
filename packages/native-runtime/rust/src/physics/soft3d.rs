//! 3D Deformable / SoftBody operations (`soft_constraint_quads.rs` 4-wide SIMD, wind, teleport, coupling).

use super::shapes3d::vec3;
use super::wire::*;
use glamx::Mat4;
use rapier3d::dynamics::{
    ImpulseJointSet, IslandManager, MultibodyJointSet, RigidBodyHandle, RigidBodySet, SoftAirFlow,
    SoftBodyBuilder, SoftBodyCellModel, SoftBodyHandle, SoftBodyMaterial, SoftBodySet,
    SoftBodySolver, SpringCoefficients,
};
use rapier3d::geometry::{
    ColliderBuilder, ColliderHandle, ColliderSet, InteractionGroups, InteractionTestMode,
};
use rapier3d::math::Vector;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const GUST_RATES: [f64; 4] = [2.1, 5.3, 7.9, 13.1];
const AIR_DENSITY: f32 = 1.225;
const WIND_DRAG: f32 = 1.05;
const WIND_LIFT: f32 = 0.35;
const WIND_FLUTTER: f32 = 0.22;
const SOFT_TRAILER_MAGIC: u32 = 0x5346_5831; // "SFX1"

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SoftRecord3D {
    pub handle: SoftBodyHandle,
    pub rest_positions: Vec<[f32; 3]>,
    pub surface_triangles: Vec<u32>,
    pub structural_pins: Vec<u32>,
    pub world_matrix: [f32; 16],
    pub particle_mass: f32,
    pub wind_clock: f64,
    #[serde(default)]
    pub surface_collider_key: u32,
}

#[inline]
pub fn unpack_groups_3d(packed: u32) -> InteractionGroups {
    InteractionGroups::new(
        (packed >> 16).into(),
        (packed & 0xFFFF).into(),
        InteractionTestMode::And,
    )
}

fn identity_mat4() -> [f32; 16] {
    [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    ]
}

fn transform_point_mat4(m: &[f32; 16], p: [f32; 3]) -> Vector {
    let mat = Mat4::from_cols_array(m);
    mat.transform_point3(vec3(p))
}

pub fn unregister_soft_proxies_3d(
    soft_key: u32,
    rec: &SoftRecord3D,
    soft_bodies: &SoftBodySet,
    bodies: &RigidBodySet,
    entity_to_body: &mut HashMap<u32, RigidBodyHandle>,
    body_to_entity: &mut HashMap<RigidBodyHandle, u32>,
    collider_to_handle: &mut HashMap<u32, ColliderHandle>,
    handle_to_collider: &mut HashMap<ColliderHandle, u32>,
    collider_parent_entity: &mut HashMap<u32, u32>,
) {
    if let Some(sb) = soft_bodies.get(rec.handle) {
        let root_bh = sb.root_body();
        if entity_to_body.get(&soft_key) == Some(&root_bh) {
            entity_to_body.remove(&soft_key);
        }
        body_to_entity.remove(&root_bh);
        if let Some(rb) = bodies.get(root_bh) {
            for &ch in rb.colliders() {
                if let Some(ck) = handle_to_collider.remove(&ch) {
                    collider_to_handle.remove(&ck);
                    collider_parent_entity.remove(&ck);
                }
            }
        }
        for cidx in 0..(sb.clusters().len() as u32) {
            if let Some(proxy_bh) = sb.cluster_proxy(cidx) {
                body_to_entity.remove(&proxy_bh);
                if let Some(rb) = bodies.get(proxy_bh) {
                    for &ch in rb.colliders() {
                        if let Some(ck) = handle_to_collider.remove(&ch) {
                            collider_to_handle.remove(&ck);
                            collider_parent_entity.remove(&ck);
                        }
                    }
                }
            }
        }
    }
    if rec.surface_collider_key != u32::MAX {
        collider_to_handle.remove(&rec.surface_collider_key);
        collider_parent_entity.remove(&rec.surface_collider_key);
    }
}

#[allow(clippy::too_many_arguments)]
pub fn register_soft_proxies_3d(
    soft_key: u32,
    surf_col_key: u32,
    handle: SoftBodyHandle,
    soft_bodies: &SoftBodySet,
    bodies: &RigidBodySet,
    entity_to_body: &mut HashMap<u32, RigidBodyHandle>,
    body_to_entity: &mut HashMap<RigidBodyHandle, u32>,
    collider_to_handle: &mut HashMap<u32, ColliderHandle>,
    handle_to_collider: &mut HashMap<ColliderHandle, u32>,
    collider_parent_entity: &mut HashMap<u32, u32>,
) {
    let Some(sb) = soft_bodies.get(handle) else {
        return;
    };
    let root_bh = sb.root_body();
    entity_to_body.insert(soft_key, root_bh);
    body_to_entity.insert(root_bh, soft_key);
    let base_ck = if surf_col_key != u32::MAX {
        surf_col_key
    } else {
        soft_key | 0x8000_0000
    };
    let mut assigned = 0u32;
    if let Some(rb) = bodies.get(root_bh) {
        for &ch in rb.colliders() {
            let ck = if assigned == 0 {
                base_ck
            } else {
                (soft_key | 0x8000_0000).wrapping_add(assigned)
            };
            assigned += 1;
            collider_to_handle.insert(ck, ch);
            handle_to_collider.insert(ch, ck);
            collider_parent_entity.insert(ck, soft_key);
        }
    }
    for cidx in 0..(sb.clusters().len() as u32) {
        if let Some(proxy_bh) = sb.cluster_proxy(cidx) {
            body_to_entity.insert(proxy_bh, soft_key);
            if proxy_bh == root_bh {
                continue;
            }
            if let Some(rb) = bodies.get(proxy_bh) {
                for &ch in rb.colliders() {
                    if handle_to_collider.contains_key(&ch) {
                        continue;
                    }
                    let ck = if assigned == 0 {
                        base_ck
                    } else {
                        (soft_key | 0x8000_0000).wrapping_add(1024 + assigned)
                    };
                    assigned += 1;
                    collider_to_handle.insert(ck, ch);
                    handle_to_collider.insert(ch, ck);
                    collider_parent_entity.insert(ck, soft_key);
                }
            }
        }
    }
}

fn decode_material_ext(r: &mut ByteReader<'_>, mat: &mut SoftBodyMaterial) -> WireResult<()> {
    let mflags = r.read_u32()?;
    let vol_f = r.read_f32("volFreq")?;
    let vol_d = r.read_f32("volDamp")?;
    let shm_f = r.read_f32("shmFreq")?;
    let shm_d = r.read_f32("shmDamp")?;
    let ym = r.read_f32("youngModulus")?;
    let pr = r.read_f32("poissonRatio")?;
    let ed = r.read_f32("elasticDamping")?;
    let dd = r.read_f32("deformationDamping")?;
    let py = r.read_f32("plasticYield")?;
    let pc = r.read_f32("plasticCreep")?;
    let pm = r.read_f32("plasticMax")?;
    let epy = r.read_f32("edgePlasticYield")?;
    let epc = r.read_f32("edgePlasticCreep")?;
    let epm = r.read_f32("edgePlasticMax")?;
    let ts = r.read_f32("tearStrain")?;
    let tf = r.read_f32("tearForce")?;
    let tsm = r.read_f32("tearSmoothing")?;
    let ist = r.read_f32("interiorStrength")?;
    let max_tears = r.read_u32()?;

    if (mflags & 1) != 0 {
        // Explicit continuum base (`new SoftBodyMaterial()`) rather than `uniform`
        let edge_s = mat.edge_softness;
        let bend_s = mat.bend_softness;
        *mat = SoftBodyMaterial::default();
        if (mflags & 2) != 0 {
            mat.edge_softness = edge_s;
        }
        if (mflags & 4) != 0 {
            mat.bend_softness = bend_s;
        }
    }
    if (mflags & 8) != 0 {
        mat.volume_softness = SpringCoefficients {
            natural_frequency: vol_f,
            damping_ratio: vol_d,
        };
    }
    if (mflags & 16) != 0 {
        mat.shape_matching_softness = SpringCoefficients {
            natural_frequency: shm_f,
            damping_ratio: shm_d,
        };
    }
    if (mflags & 32) != 0 {
        mat.young_modulus = ym;
    }
    mat.poisson_ratio = pr;
    mat.elastic_damping_ratio = ed;
    mat.deformation_damping = dd;
    if (mflags & 64) != 0 {
        mat.plastic_yield = py;
        mat.plastic_creep = pc;
        mat.plastic_max = if pm < 0.0 { f32::INFINITY } else { pm };
    }
    if (mflags & 128) != 0 {
        mat.edge_plastic_yield = epy;
        mat.edge_plastic_creep = if epc < 0.0 { f32::INFINITY } else { epc };
        mat.edge_plastic_max = if epm < 0.0 { f32::INFINITY } else { epm };
    }
    mat.tear_strain = if (mflags & 256) != 0 { Some(ts) } else { None };
    mat.tear_force = if (mflags & 512) != 0 { Some(tf) } else { None };
    mat.tear_smoothing = tsm;
    mat.interior_strength = ist;
    mat.max_tears_per_step = max_tears;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn upsert_deformable_3d(
    r: &mut ByteReader<'_>,
    soft_map: &mut HashMap<u32, SoftRecord3D>,
    islands: &mut IslandManager,
    bodies: &mut RigidBodySet,
    colliders: &mut ColliderSet,
    impulse_joints: &mut ImpulseJointSet,
    multibody_joints: &mut MultibodyJointSet,
    soft_bodies: &mut SoftBodySet,
    entity_to_body: &mut HashMap<u32, RigidBodyHandle>,
    body_to_entity: &mut HashMap<RigidBodyHandle, u32>,
    collider_to_handle: &mut HashMap<u32, ColliderHandle>,
    handle_to_collider: &mut HashMap<ColliderHandle, u32>,
    collider_parent_entity: &mut HashMap<u32, u32>,
) -> WireResult<()> {
    let soft_key = r.read_u32()?;
    let kind = r.read_u8()?;
    let flags = r.read_u8()?;
    let cell_model_tag = r.read_u8()?;
    let _reserved = r.read_u8()?;
    let nat_freq = r.read_f32("naturalFrequency")?.max(0.01);
    let damp_ratio = r.read_f32("dampingRatio")?.max(0.0);
    let bend_freq = r.read_f32("bendNaturalFrequency")?;
    let bend_damp = r.read_f32("bendDampingRatio")?.max(0.0);
    let particle_mass = r.read_f32("particleMass")?.max(1.0e-6);
    let particle_radius = r.read_f32("particleRadius")?.max(1.0e-4);
    let linear_damping = r.read_f32("linearDamping")?.max(0.0);
    let gravity_scale = r.read_f32("gravityScale")?;
    let friction = r.read_f32("friction")?.max(0.0);
    let restitution = r.read_f32("restitution")?.clamp(0.0, 1.0);
    let volume_factor = r.read_f32("volumeFactor")?.max(0.05);
    let collision_groups = r.read_u32()?;
    let solver_groups = r.read_u32()?;
    let pinned_count = r.read_u32()? as usize;

    let mut pinned = Vec::with_capacity(pinned_count);
    for _ in 0..pinned_count {
        pinned.push(r.read_u32()?);
    }

    if let Some(prev) = soft_map.remove(&soft_key) {
        unregister_soft_proxies_3d(
            soft_key,
            &prev,
            soft_bodies,
            bodies,
            entity_to_body,
            body_to_entity,
            collider_to_handle,
            handle_to_collider,
            collider_parent_entity,
        );
        let _ = soft_bodies.remove(
            prev.handle,
            islands,
            bodies,
            colliders,
            impulse_joints,
            multibody_joints,
        );
    }

    let mut surface_triangles = Vec::new();
    let mut builder = match kind {
        DEFORM_CLOTH_GRID => {
            let origin = vec3(r.read_vec3("clothOrigin")?);
            let du = vec3(r.read_vec3("clothDu")?);
            let dv = vec3(r.read_vec3("clothDv")?);
            let nu = r.read_u32()? as usize;
            let nv = r.read_u32()? as usize;
            if nu < 2 || nv < 2 || nu * nv > 65_536 {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::SoftBodyFailed,
                    "clothDims",
                    "cloth nu/nv must be >= 2 and nu*nv <= 65536",
                ));
            }
            for i in 0..(nu - 1) {
                for j in 0..(nv - 1) {
                    let p00 = (i * nv + j) as u32;
                    let p10 = ((i + 1) * nv + j) as u32;
                    let p01 = (i * nv + j + 1) as u32;
                    let p11 = ((i + 1) * nv + j + 1) as u32;
                    surface_triangles.extend_from_slice(&[p00, p10, p11, p00, p11, p01]);
                }
            }
            SoftBodyBuilder::cloth(origin, du, dv, nu, nv)
        }
        DEFORM_TRIMESH => {
            let vcount = r.read_u32()? as usize;
            let tcount = r.read_u32()? as usize;
            let mut verts = Vec::with_capacity(vcount);
            for _ in 0..vcount {
                verts.push(vec3(r.read_vec3("softVertex")?));
            }
            if tcount == 0 {
                SoftBodyBuilder::new(verts)
            } else {
                let mut tris = Vec::with_capacity(tcount);
                surface_triangles.reserve(tcount * 3);
                for _ in 0..tcount {
                    let a = r.read_u32()?;
                    let b = r.read_u32()?;
                    let c = r.read_u32()?;
                    if a as usize >= vcount || b as usize >= vcount || c as usize >= vcount {
                        return Err(PhysicsWireError::new(
                            PhysicsErrorCode::SoftBodyFailed,
                            "softTriIndex",
                            "soft trimesh index out of bounds",
                        ));
                    }
                    tris.push([a, b, c]);
                    surface_triangles.extend_from_slice(&[a, b, c]);
                }
                SoftBodyBuilder::trimesh(verts, tris).ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::SoftBodyFailed,
                        "softTrimesh",
                        "SoftBodyBuilder::trimesh failed",
                    )
                })?
            }
        }
        DEFORM_TETRAHEDRA => {
            let vcount = r.read_u32()? as usize;
            let tet_count = r.read_u32()? as usize;
            let mut verts = Vec::with_capacity(vcount);
            for _ in 0..vcount {
                verts.push(vec3(r.read_vec3("tetVertex")?));
            }
            let mut tets = Vec::with_capacity(tet_count);
            for _ in 0..tet_count {
                let a = r.read_u32()?;
                let b = r.read_u32()?;
                let c = r.read_u32()?;
                let d = r.read_u32()?;
                if [a, b, c, d].iter().any(|&idx| idx as usize >= vcount) {
                    return Err(PhysicsWireError::new(
                        PhysicsErrorCode::SoftBodyFailed,
                        "tetIndex",
                        "tetrahedra index out of bounds",
                    ));
                }
                tets.push([a, b, c, d]);
            }
            SoftBodyBuilder::new(verts).cells(tets)
        }
        DEFORM_CUBOID => {
            let center = vec3(r.read_vec3("cuboidCenter")?);
            let half_extents = vec3(r.read_vec3("cuboidHalfExtents")?);
            let nx = r.read_u32()? as usize;
            let ny = r.read_u32()? as usize;
            let nz = r.read_u32()? as usize;
            if nx < 2 || ny < 2 || nz < 2 || nx * ny * nz > 65_536 {
                return Err(PhysicsWireError::new(
                    PhysicsErrorCode::SoftBodyFailed,
                    "cuboidDims",
                    "soft cuboid nx/ny/nz must be >= 2 and nx*ny*nz <= 65536",
                ));
            }
            SoftBodyBuilder::cuboid(center, half_extents, nx, ny, nz)
        }
        _ => {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::SoftBodyFailed,
                "deformableKind",
                format!("unknown deformable kind {kind}"),
            ))
        }
    };

    let spring = SpringCoefficients {
        natural_frequency: nat_freq,
        damping_ratio: damp_ratio,
    };
    let mut mat = SoftBodyMaterial::uniform(spring);
    if bend_freq > 0.0 {
        mat.bend_softness = SpringCoefficients {
            natural_frequency: bend_freq,
            damping_ratio: bend_damp,
        };
    }

    let mut surf_col_key = u32::MAX;
    let mut has_surface_collider = true;
    if r.remaining() >= 8 {
        let magic = r.read_u32()?;
        if magic == SOFT_TRAILER_MAGIC {
            surf_col_key = r.read_u32()?;
            has_surface_collider = r.read_u32()? != 0;
            let edge_pair_count = r.read_u32()? as usize;
            if edge_pair_count > 0 {
                let mut custom_edges = Vec::with_capacity(edge_pair_count);
                for _ in 0..edge_pair_count {
                    custom_edges.push([r.read_u32()?, r.read_u32()?]);
                }
                builder = builder.edges(custom_edges);
            }
            let bend_pair_count = r.read_u32()? as usize;
            if bend_pair_count > 0 {
                let mut custom_bend = Vec::with_capacity(bend_pair_count);
                for _ in 0..bend_pair_count {
                    custom_bend.push([r.read_u32()?, r.read_u32()?]);
                }
                builder = builder.bend_edges(custom_bend);
            }
            let soft_override_count = r.read_u32()? as usize;
            if soft_override_count > 0 {
                builder.edge_softness.clear();
                builder.edge_softness.reserve(soft_override_count);
                for _ in 0..soft_override_count {
                    let eidx = r.read_u32()?;
                    let ef = r.read_f32("edgeSoftFreq")?;
                    let ed = r.read_f32("edgeSoftDamp")?;
                    builder.edge_softness.push((
                        eidx,
                        SpringCoefficients {
                            natural_frequency: ef,
                            damping_ratio: ed,
                        },
                    ));
                }
            }
            decode_material_ext(r, &mut mat)?;
        }
    }

    let cell_model = match cell_model_tag {
        1 => SoftBodyCellModel::Corotational,
        2 => SoftBodyCellModel::NeoHookean,
        _ => SoftBodyCellModel::Volume,
    };
    let solver = if (flags & 16) != 0 {
        SoftBodySolver::Fem
    } else {
        SoftBodySolver::Constraints
    };

    builder = builder
        .material(mat)
        .cell_model(cell_model)
        .solver(solver)
        .particle_mass(particle_mass)
        .particle_radius(particle_radius)
        .linear_damping(linear_damping)
        .gravity_scale(gravity_scale)
        .self_contacts((flags & 1) != 0)
        .volume_preservation((flags & 4) != 0)
        .volume_factor(volume_factor)
        .shape_matching((flags & 8) != 0);

    if has_surface_collider {
        let surf_collider = ColliderBuilder::ball(particle_radius)
            .friction(friction)
            .restitution(restitution)
            .collision_groups(unpack_groups_3d(collision_groups))
            .solver_groups(unpack_groups_3d(solver_groups));
        builder = builder.surface_collider(surf_collider);
    } else {
        builder = builder.no_surface_collider();
    }

    if (flags & 2) != 0 {
        builder = builder.tension_only();
    }

    let rest_positions: Vec<[f32; 3]> = builder
        .particle_positions()
        .iter()
        .map(|p| [p.x, p.y, p.z])
        .collect();
    let n_particles = rest_positions.len();
    let valid_pins: Vec<u32> = pinned
        .into_iter()
        .filter(|&idx| (idx as usize) < n_particles)
        .collect();
    builder = builder.pinned_particles(valid_pins.iter().copied());

    let handle = soft_bodies.insert(builder, bodies, colliders);
    if surface_triangles.is_empty() {
        if let Some(sb) = soft_bodies.get(handle) {
            for tri in sb.boundary() {
                surface_triangles.extend_from_slice(tri);
            }
        }
    }

    register_soft_proxies_3d(
        soft_key,
        surf_col_key,
        handle,
        soft_bodies,
        bodies,
        entity_to_body,
        body_to_entity,
        collider_to_handle,
        handle_to_collider,
        collider_parent_entity,
    );

    soft_map.insert(
        soft_key,
        SoftRecord3D {
            handle,
            rest_positions,
            surface_triangles,
            structural_pins: valid_pins,
            world_matrix: identity_mat4(),
            particle_mass,
            wind_clock: 0.0,
            surface_collider_key: surf_col_key,
        },
    );
    Ok(())
}

pub fn update_deformable_params_3d(
    r: &mut ByteReader<'_>,
    soft_map: &mut HashMap<u32, SoftRecord3D>,
    entity_to_body: &HashMap<u32, RigidBodyHandle>,
    bodies: &RigidBodySet,
    soft_bodies: &mut SoftBodySet,
    wind_scratch: &mut Vec<Vector>,
) -> WireResult<()> {
    let soft_key = r.read_u32()?;
    let sub_op = r.read_u8()?;
    let sub_flags = r.read_u8()?;
    let _pad = [r.read_u8()?, r.read_u8()?];

    let rec = soft_map.get_mut(&soft_key).ok_or_else(|| {
        PhysicsWireError::new(
            PhysicsErrorCode::EntityNotFound,
            "softKey",
            format!("soft body {soft_key} not found"),
        )
    })?;
    let sb = soft_bodies.get_mut(rec.handle).ok_or_else(|| {
        PhysicsWireError::new(
            PhysicsErrorCode::EntityNotFound,
            "softHandle",
            "native soft body handle missing",
        )
    })?;
    let n_particles = rec.rest_positions.len();

    match sub_op {
        DEFORM_SUBOP_WIND => {
            if (sub_flags & 1) != 0 && r.remaining() >= 80 {
                // Full 20-float SoftAirFlow payload from DeformableManager.writeAirFlow
                let mut f = [0.0f32; 20];
                for slot in &mut f {
                    *slot = r.read_f32("airFlow")?;
                }
                let tris = if r.remaining() >= 4 {
                    let tlen = r.read_u32()? as usize;
                    let mut custom_tris = Vec::with_capacity(tlen);
                    for _ in 0..tlen {
                        custom_tris.push(r.read_u32()?);
                    }
                    Some(custom_tris)
                } else {
                    None
                };
                let tri_slice = tris.as_deref().unwrap_or(&rec.surface_triangles);
                if tri_slice.is_empty() {
                    return Ok(());
                }
                let air = SoftAirFlow {
                    wind: Vector::new(f[0], f[1], f[2]),
                    downwind: Vector::new(f[3], f[4], f[5]),
                    side: Vector::new(f[6], f[7], f[8]),
                    turbulence: f[9],
                    flutter: f[10],
                    phase: [f[11], f[12], f[13], f[14]],
                    pressure: f[15],
                    drag: f[16],
                    lift: f[17],
                    force_cap: f[18],
                    dt: f[19],
                };
                sb.apply_air_impulses(tri_slice, &air, wind_scratch);
                return Ok(());
            }
            let wv = r.read_vec3("windVelocity")?;
            let turbulence = r.read_f32("turbulence")?.clamp(0.0, 1.0);
            let scale = r.read_f32("windScale")?.max(0.0);
            let dt = r.read_f32("windDt")?.max(1.0e-5);
            rec.wind_clock += dt as f64;
            if scale <= 0.0 || rec.surface_triangles.is_empty() {
                return Ok(());
            }
            let speed = (wv[0] * wv[0] + wv[1] * wv[1] + wv[2] * wv[2]).sqrt();
            let inv = if speed > 1.0e-6 { 1.0 / speed } else { 0.0 };
            let mut sx = -wv[2];
            let mut sz = wv[0];
            if (sx * sx + sz * sz).sqrt() < 1.0e-6 * speed.max(1.0) {
                sx = wv[1];
                sz = 0.0;
            }
            let mut phase = [0.0f32; 4];
            for k in 0..4 {
                phase[k] = ((GUST_RATES[k] * rec.wind_clock) % std::f64::consts::TAU) as f32;
            }
            let air = SoftAirFlow {
                wind: Vector::new(wv[0] * scale, wv[1] * scale, wv[2] * scale),
                downwind: Vector::new(wv[0] * inv, wv[1] * inv, wv[2] * inv),
                side: Vector::new(sx * scale, 0.0, sz * scale),
                turbulence,
                flutter: WIND_FLUTTER + 0.5 * turbulence,
                phase,
                pressure: (0.5 * AIR_DENSITY) / 3.0,
                drag: WIND_DRAG - WIND_LIFT,
                lift: WIND_LIFT,
                force_cap: rec.particle_mass / (dt * 12.0),
                dt,
            };
            sb.apply_air_impulses(&rec.surface_triangles, &air, wind_scratch);
            if speed * scale > 1.0e-4 {
                sb.wake_up();
            }
        }
        DEFORM_SUBOP_IMPULSE => {
            let imp = vec3(r.read_vec3("softImpulse")?);
            let has_point = r.read_u32()? != 0;
            let pt = vec3(r.read_vec3("softImpulsePoint")?);
            let radius = r.read_f32("falloffRadius")?;
            if has_point && radius > 0.0 {
                sb.apply_impulse_at_point(imp, pt, radius, true);
            } else {
                sb.apply_impulse(imp, true);
            }
        }
        DEFORM_SUBOP_PARTICLE_IMPULSES => {
            let count = r.read_u32()? as usize;
            let has_indices = r.read_u32()? != 0;
            if has_indices {
                let mut idxs = Vec::with_capacity(count);
                for _ in 0..count {
                    idxs.push(r.read_u32()? as usize);
                }
                for idx in idxs {
                    let imp = vec3(r.read_vec3("particleImpulse")?);
                    if idx < n_particles {
                        sb.apply_particle_impulse(idx, imp, true);
                    }
                }
            } else {
                for idx in 0..count {
                    let imp = vec3(r.read_vec3("particleImpulse")?);
                    if idx < n_particles {
                        sb.apply_particle_impulse(idx, imp, true);
                    }
                }
            }
        }
        DEFORM_SUBOP_SET_KINEMATIC_TARGETS => {
            let count = r.read_u32()? as usize;
            let hard = r.read_u32()? != 0;
            let mut idxs = Vec::with_capacity(count);
            for _ in 0..count {
                idxs.push(r.read_u32()? as usize);
            }
            for idx in idxs {
                let pos = vec3(r.read_vec3("kinematicTarget")?);
                if idx < n_particles {
                    if (sub_flags & 1) == 0 {
                        sb.set_particle_pinned(idx, true);
                    }
                    if hard {
                        sb.set_particle_position(idx, pos);
                    } else {
                        sb.set_particle_kinematic_target(idx, pos);
                    }
                }
            }
            if (sub_flags & 2) == 0 {
                sb.wake_up();
            }
        }
        DEFORM_SUBOP_CLEAR_KINEMATIC_TARGETS => {
            let count = r.read_u32()? as usize;
            let unpin = r.read_u32()? != 0;
            if count == 0 {
                for idx in 0..n_particles {
                    let cur = sb.particle_position(idx);
                    sb.set_particle_position(idx, cur);
                    if unpin && !rec.structural_pins.contains(&(idx as u32)) {
                        sb.set_particle_pinned(idx, false);
                    }
                }
            } else {
                for _ in 0..count {
                    let idx = r.read_u32()? as usize;
                    if idx < n_particles {
                        let cur = sb.particle_position(idx);
                        sb.set_particle_position(idx, cur);
                        if unpin && !rec.structural_pins.contains(&(idx as u32)) {
                            sb.set_particle_pinned(idx, false);
                        }
                    }
                }
            }
            sb.wake_up();
        }
        DEFORM_SUBOP_TELEPORT => {
            let mode = r.read_u32()?; // 0 = keep, 1 = reset
            let mut next_mat = [0.0f32; 16];
            for slot in &mut next_mat {
                *slot = r.read_f32("teleportMatrix")?;
            }
            let old_m = Mat4::from_cols_array(&rec.world_matrix);
            let new_m = Mat4::from_cols_array(&next_mat);
            let inv_old = old_m.inverse();
            let delta_m = new_m * inv_old;

            if mode == 1 {
                for (i, rest) in rec.rest_positions.iter().enumerate() {
                    let world_p = transform_point_mat4(&next_mat, *rest);
                    sb.set_particle_position(i, world_p);
                    sb.set_particle_velocity(i, Vector::ZERO);
                }
                sb.reset_plasticity();
            } else {
                for i in 0..n_particles {
                    let p = sb.particle_position(i);
                    let v = sb.particle_velocity(i);
                    let tip = p + v;
                    let new_p = delta_m.transform_point3(p);
                    let new_tip = delta_m.transform_point3(tip);
                    sb.set_particle_position(i, new_p);
                    sb.set_particle_velocity(i, new_tip - new_p);
                }
            }
            for &pin in &rec.structural_pins {
                let idx = pin as usize;
                if idx < n_particles {
                    let target = transform_point_mat4(&next_mat, rec.rest_positions[idx]);
                    sb.set_particle_position(idx, target);
                    sb.set_particle_kinematic_target(idx, target);
                }
            }
            rec.world_matrix = next_mat;
            if mode == 1 || !sb.is_sleeping() {
                sb.wake_up();
            }
        }
        DEFORM_SUBOP_ATTACH_PARTICLES => {
            let count = r.read_u32()? as usize;
            let attach = r.read_u32()? != 0;
            let body_entity = r.read_u32()?;
            let body_handle = if attach {
                Some(*entity_to_body.get(&body_entity).ok_or_else(|| {
                    PhysicsWireError::new(
                        PhysicsErrorCode::EntityNotFound,
                        "attachBody",
                        "target rigid body entity not found for soft particle attachment",
                    )
                })?)
            } else {
                None
            };
            for _ in 0..count {
                let idx = r.read_u32()? as usize;
                if idx < n_particles {
                    if let Some(bh) = body_handle {
                        sb.attach_particle(idx, bh, bodies);
                    } else {
                        let _ = sb.detach_particle(idx);
                    }
                }
            }
            sb.wake_up();
        }
        DEFORM_SUBOP_SET_VELOCITIES => {
            let count = r.read_u32()? as usize;
            for _ in 0..count {
                let idx = r.read_u32()? as usize;
                let vel = vec3(r.read_vec3("particleVelocity")?);
                if idx < n_particles {
                    sb.set_particle_velocity(idx, vel);
                }
            }
        }
        DEFORM_SUBOP_UPDATE_MATERIAL => {
            let action = r.read_u32()?;
            match action {
                1 => {
                    // enableVolumePreservation
                    let en = r.read_u32()? != 0;
                    sb.enable_volume_preservation(en);
                }
                2 => {
                    // setVolumeFactor
                    let f = r.read_f32("volumeFactor")?.max(0.01);
                    sb.set_volume_factor(f);
                }
                3 => {
                    // resetPlasticity
                    sb.reset_plasticity();
                }
                4 => {
                    // setMaterial
                    let ef = r.read_f32("edgeFreq")?.max(0.01);
                    let ed = r.read_f32("edgeDamp")?.max(0.0);
                    let bf = r.read_f32("bendFreq")?;
                    let bd = r.read_f32("bendDamp")?.max(0.0);
                    let mut mat = SoftBodyMaterial::uniform(SpringCoefficients {
                        natural_frequency: ef,
                        damping_ratio: ed,
                    });
                    if bf > 0.0 {
                        mat.bend_softness = SpringCoefficients {
                            natural_frequency: bf,
                            damping_ratio: bd,
                        };
                    }
                    decode_material_ext(r, &mut mat)?;
                    sb.set_material(mat);
                }
                _ => {}
            }
        }
        _ => {
            return Err(PhysicsWireError::new(
                PhysicsErrorCode::SoftBodyFailed,
                "deformableSubOp",
                format!("unknown deformable sub-opcode {sub_op}"),
            ))
        }
    }
    Ok(())
}

pub fn emit_soft_vertices_3d(
    w: &mut ByteWriter<'_>,
    soft_map: &HashMap<u32, SoftRecord3D>,
    soft_bodies: &SoftBodySet,
    emit_velocities: bool,
) -> u32 {
    let mut keys: Vec<u32> = soft_map.keys().copied().collect();
    keys.sort_unstable();
    let mut count = 0u32;
    for key in keys {
        let Some(rec) = soft_map.get(&key) else {
            continue;
        };
        let Some(sb) = soft_bodies.get(rec.handle) else {
            continue;
        };
        if emit_velocities && sb.is_sleeping() {
            continue;
        }
        let positions = sb.particle_positions();
        let n = positions.len() as u32;
        w.write_u32(key);
        w.write_u32(n);
        for p in positions {
            w.write_f32(p.x);
            w.write_f32(p.y);
            w.write_f32(p.z);
        }
        if emit_velocities {
            for v in sb.particle_velocities() {
                w.write_f32(v.x);
                w.write_f32(v.y);
                w.write_f32(v.z);
            }
        }
        w.pad4();
        count += 1;
    }
    count
}
