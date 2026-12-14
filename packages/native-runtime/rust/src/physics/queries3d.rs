//! All 12 `FXPQ` spatial, contact, KCC, debug-line, and state query opcodes for 3D (`World3D`).

use super::shapes3d::{decode_shape_3d, rot3, vec3};
use super::soft3d::{register_soft_proxies_3d, unpack_groups_3d};
use super::wire::*;
use super::world3d::World3D;
use palette::convert::IntoColorUnclamped;
use palette::rgb::Rgba;
use palette::Hsla;
use rapier3d::control::{CharacterAutostep, CharacterCollision, CharacterLength, KinematicCharacterController};
use rapier3d::dynamics::RigidBody;
use rapier3d::geometry::{ColliderHandle, Ray, SharedShape};
use rapier3d::math::{Pose, Vector};
use rapier3d::parry::query::ShapeCastOptions;
use rapier3d::pipeline::{
    DebugRenderBackend, DebugRenderObject, DebugRenderPipeline, QueryFilter, QueryFilterFlags,
};

impl World3D {
    pub fn exec_single_query(
        &mut self,
        qop: u16,
        payload: &[u8],
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let mut r = ByteReader::new(payload);
        match qop {
            QOP_RAYCAST => self.query_raycast(&mut r, w),
            QOP_RAYCAST_ALL => self.query_raycast_all(&mut r, w),
            QOP_CAST_SHAPE => self.query_cast_shape(&mut r, w),
            QOP_OVERLAP_SHAPE => self.query_overlap_shape(&mut r, w),
            QOP_CLOSEST_POINT => self.query_closest_point(&mut r, w),
            QOP_POINT_PROJECTION => self.query_point_projection(&mut r, w),
            QOP_SWEEP_SPHERE_ALL => self.query_sweep_sphere_all(&mut r, w),
            QOP_CONTACT_NEIGHBORS_BATCH => self.query_contact_neighbors_batch(&mut r, w),
            QOP_CURRENT_CONTACTS => self.query_current_contacts(&mut r, w),
            QOP_KCC_MOVE_AND_SLIDE => self.query_kcc_move_and_slide(&mut r, w),
            QOP_DEBUG_LINES => self.query_debug_lines(&mut r, w),
            QOP_READ_BODY_STATE => self.query_read_body_state(&mut r, w, false),
            QOP_STATIC_PARTICIPATION => self.query_static_participation(&mut r, w),
            QOP_BODY_CONTACT_PAIRS => self.query_body_contact_pairs(&mut r, w),
            QOP_CONTACT_PAIR_MANIFOLDS => self.query_contact_pair_manifolds(&mut r, w),
            QOP_INTERSECTION_PAIR => self.query_intersection_pair(&mut r, w),
            QOP_READ_BODY_EXTENDED => self.query_read_body_state(&mut r, w, true),
            QOP_SOFT_BODY_OP => self.query_soft_body_op(&mut r, w),
            QOP_SHAPE_QUERY => self.query_shape_query(&mut r, w),
            _ => Err(PhysicsWireError::new(
                PhysicsErrorCode::UnknownOpcode,
                "queryOpcode",
                format!("unknown FXPQ query opcode {qop}"),
            )),
        }
    }

    fn build_filter_flags(fw: &QueryFilterWire) -> QueryFilterFlags {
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

    fn query_raycast(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let orig = vec3(r.read_vec3("rayOrigin")?);
        let raw_dir = vec3(r.read_vec3("rayDir")?);
        let max_dist = r.read_f32("maxDistance")?.max(0.0);
        let solid = r.read_u32()? != 0;
        let fw = QueryFilterWire::decode(r)?;
        let Some(dir) = raw_dir.try_normalize() else {
            w.write_u32(0);
            return Ok(());
        };
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
        if let Some((ch, inter)) = qp.cast_ray_and_get_normal(&ray, max_dist, solid) {
            let pt = ray.point_at(inter.time_of_impact);
            w.write_u32(1);
            w.write_u32(self.entity_for_collider(ch));
            w.write_u32(self.collider_key_of(ch));
            w.write_f32(inter.time_of_impact);
            w.write_vec3([pt.x, pt.y, pt.z]);
            w.write_vec3([inter.normal.x, inter.normal.y, inter.normal.z]);
        } else {
            w.write_u32(0);
        }
        Ok(())
    }

    fn query_raycast_all(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let orig = vec3(r.read_vec3("rayOrigin")?);
        let raw_dir = vec3(r.read_vec3("rayDir")?);
        let max_dist = r.read_f32("maxDistance")?.max(0.0);
        let solid = r.read_u32()? != 0;
        let fw = QueryFilterWire::decode(r)?;
        let Some(dir) = raw_dir.try_normalize() else {
            w.write_u32(0);
            return Ok(());
        };
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
        for (ch, _co, inter) in qp.intersect_ray(ray, max_dist, solid) {
            let pt = ray.point_at(inter.time_of_impact);
            hits.push((
                inter.time_of_impact,
                self.entity_for_collider(ch),
                self.collider_key_of(ch),
                [pt.x, pt.y, pt.z],
                [inter.normal.x, inter.normal.y, inter.normal.z],
            ));
        }
        hits.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        w.write_u32(hits.len() as u32);
        for (dist, ent, ckey, pt, nrm) in hits {
            w.write_u32(ent);
            w.write_u32(ckey);
            w.write_f32(dist);
            w.write_vec3(pt);
            w.write_vec3(nrm);
        }
        Ok(())
    }

    fn query_cast_shape(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let pos = vec3(r.read_vec3("castPos")?);
        let rot = rot3(r.read_quat("castRot")?);
        let raw_dir = vec3(r.read_vec3("castDir")?);
        let max_dist = r.read_f32("maxDistance")?.max(0.0);
        let stop_at_penetration = r.read_u32()? != 0;
        let fw = QueryFilterWire::decode(r)?;
        let shape = decode_shape_3d(r, [1.0, 1.0, 1.0])?;
        let Some(dir) = raw_dir.try_normalize() else {
            w.write_u32(0);
            return Ok(());
        };
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
            max_time_of_impact: max_dist,
            target_distance: 0.0,
            stop_at_penetration,
            compute_impact_geometry_on_penetration: true,
        };
        let pose = Pose::from_parts(pos, rot);
        if let Some((ch, hit)) = qp.cast_shape(&pose, dir, shape.as_ref(), opts) {
            w.write_u32(1);
            w.write_u32(self.entity_for_collider(ch));
            w.write_u32(self.collider_key_of(ch));
            w.write_f32(hit.time_of_impact);
            w.write_vec3([hit.witness1.x, hit.witness1.y, hit.witness1.z]);
            w.write_vec3([hit.normal1.x, hit.normal1.y, hit.normal1.z]);
        } else {
            w.write_u32(0);
        }
        Ok(())
    }

    fn query_overlap_shape(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let pos = vec3(r.read_vec3("overlapPos")?);
        let rot = rot3(r.read_quat("overlapRot")?);
        let fw = QueryFilterWire::decode(r)?;
        let shape = decode_shape_3d(r, [1.0, 1.0, 1.0])?;
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
        let pose = Pose::from_parts(pos, rot);
        let mut ents: Vec<u32> = qp
            .intersect_shape(pose, shape.as_ref())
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

    fn query_closest_point(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let pt = vec3(r.read_vec3("queryPoint")?);
        let max_dist = r.read_f32("maxDistance")?.max(0.0);
        let fw = QueryFilterWire::decode(r)?;
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
        if let Some((ch, proj)) = qp.project_point(pt, max_dist, true) {
            let dist = if proj.is_inside {
                0.0
            } else {
                (proj.point - pt).length()
            };
            if dist <= max_dist {
                w.write_u32(1);
                w.write_u32(self.entity_for_collider(ch));
                w.write_u32(self.collider_key_of(ch));
                w.write_u32(u32::from(proj.is_inside));
                w.write_f32(dist);
                let out_pt = if proj.is_inside { pt } else { proj.point };
                w.write_vec3([out_pt.x, out_pt.y, out_pt.z]);
                return Ok(());
            }
        }
        w.write_u32(0);
        Ok(())
    }

    fn query_point_projection(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let pt = vec3(r.read_vec3("queryPoint")?);
        let solid = r.read_u32()? != 0;
        let fw = QueryFilterWire::decode(r)?;
        let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
            let ent = self.entity_for_collider(ch);
            !fw.exclude_entities.contains(&ent)
        };
        let qf = QueryFilter {
            flags: Self::build_filter_flags(&fw),
            groups: fw.groups_mask.map(unpack_groups_3d),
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
        if let Some((ch, proj)) = qp.project_point(pt, f32::MAX, solid) {
            let diff = pt - proj.point;
            let dist = diff.length();
            let nrm = diff.try_normalize().unwrap_or(Vector::Y);
            w.write_u32(1);
            w.write_u32(self.entity_for_collider(ch));
            w.write_u32(self.collider_key_of(ch));
            w.write_u32(u32::from(proj.is_inside));
            w.write_f32(dist);
            w.write_vec3([proj.point.x, proj.point.y, proj.point.z]);
            w.write_vec3([nrm.x, nrm.y, nrm.z]);
        } else {
            w.write_u32(0);
        }
        Ok(())
    }

    fn query_sweep_sphere_all(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let origin = vec3(r.read_vec3("sweepOrigin")?);
        let radius = r.read_f32("sweepRadius")?.max(1.0e-5);
        let raw_dir = vec3(r.read_vec3("sweepDir")?);
        let max_dist = r.read_f32("maxDistance")?.max(0.0);
        let fw = QueryFilterWire::decode(r)?;
        let Some(dir) = raw_dir.try_normalize() else {
            w.write_u32(0);
            return Ok(());
        };
        let ball = SharedShape::ball(radius);
        let pose = Pose::from_translation(origin);
        let opts = ShapeCastOptions {
            max_time_of_impact: max_dist,
            target_distance: 0.0,
            stop_at_penetration: false,
            compute_impact_geometry_on_penetration: true,
        };

        // Iteratively collect all colliders hit along the sweep ray by excluding already-hit colliders.
        let mut hit_colliders: Vec<ColliderHandle> = Vec::new();
        let mut hits = Vec::new();
        for _ in 0..256 {
            let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
                let ent = self.entity_for_collider(ch);
                !fw.exclude_entities.contains(&ent) && !hit_colliders.contains(&ch)
            };
            let qf = QueryFilter {
                flags: Self::build_filter_flags(&fw),
                groups: fw.groups_mask.map(unpack_groups_3d),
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
            let Some((ch, hit)) = qp.cast_shape(&pose, dir, ball.as_ref(), opts) else {
                break;
            };
            hit_colliders.push(ch);
            hits.push((
                hit.time_of_impact,
                self.entity_for_collider(ch),
                self.collider_key_of(ch),
                [hit.witness1.x, hit.witness1.y, hit.witness1.z],
                [hit.normal1.x, hit.normal1.y, hit.normal1.z],
            ));
        }
        hits.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        w.write_u32(hits.len() as u32);
        for (dist, ent, ckey, pt, nrm) in hits {
            w.write_u32(ent);
            w.write_u32(ckey);
            w.write_f32(dist);
            w.write_vec3(pt);
            w.write_vec3(nrm);
        }
        Ok(())
    }

    fn query_contact_neighbors_batch(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let count = r.read_u32()? as usize;
        let has_filter = r.read_u32()? != 0;
        let filter_dir = vec3(r.read_vec3("normalFilterDir")?)
            .try_normalize()
            .unwrap_or(Vector::Y);
        let min_dot = r.read_f32("minDot")?;
        let mut entities = Vec::with_capacity(count);
        for _ in 0..count {
            entities.push(r.read_u32()?);
        }

        w.write_u32(self.fixed_step as u32);
        w.write_u32((self.fixed_step >> 32) as u32);
        w.write_f32(self.last_step_dt);
        w.write_u32(entities.len() as u32);

        for ent in entities {
            let mut neighbors = Vec::new();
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
                if has_filter {
                    let matched = pair.manifolds().iter().any(|m| {
                        if m.data.solver_contacts.is_empty() {
                            return false;
                        }
                        let n = if is_first { m.data.normal } else { -m.data.normal };
                        n.dot(filter_dir) > min_dot
                    });
                    if !matched {
                        continue;
                    }
                }
                neighbors.push(other);
            }
            neighbors.sort_unstable();
            neighbors.dedup();
            w.write_u32(ent);
            w.write_u32(neighbors.len() as u32);
            for n in neighbors {
                w.write_u32(n);
            }
        }
        Ok(())
    }

    fn query_current_contacts(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let ent = r.read_u32()?;
        let has_filter = r.read_u32()? != 0;
        let filter_dir = vec3(r.read_vec3("normalFilterDir")?)
            .try_normalize()
            .unwrap_or(Vector::Y);
        let min_dot = r.read_f32("minDot")?;

        w.write_u32(self.fixed_step as u32);
        w.write_u32((self.fixed_step >> 32) as u32);
        w.write_f32(self.last_step_dt);
        let mcount_pos = w.len();
        w.write_u32(0);
        let mut mcount = 0u32;

        for pair in self.narrow_phase.contact_pairs() {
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
                w.write_vec3([
                    normal_toward_other.x,
                    normal_toward_other.y,
                    normal_toward_other.z,
                ]);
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
                    w.write_vec3([world_pt.x, world_pt.y, world_pt.z]);
                    w.write_u32(pflags);
                    w.write_vec3([body_v.x, body_v.y, body_v.z]);
                    w.write_vec3([other_v.x, other_v.y, other_v.z]);
                    w.write_f32(if awake_dynamic { imp } else { 0.0 });
                }
                mcount += 1;
            }
        }
        w.patch_u32(mcount_pos, mcount);
        Ok(())
    }

    fn query_kcc_move_and_slide(
        &mut self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let entity_key = r.read_u32()?;
        let dt_in = r.read_f32("kccDt")?;
        let desired_delta = vec3(r.read_vec3("desiredDelta")?);
        let move_flags = r.read_u32()?;
        let custom_filter = if (move_flags & 4) != 0 {
            Some(QueryFilterWire::decode(r)?)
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
        let cfg = self
            .kcc_configs
            .get(&entity_key)
            .cloned()
            .unwrap_or_default();
        let body_handle = *self.entity_to_body.get(&entity_key).ok_or_else(|| {
            PhysicsWireError::new(
                PhysicsErrorCode::KccFailed,
                "entityKey",
                format!("KCC rigid body for entity {entity_key} not found"),
            )
        })?;
        let collider_handle = explicit_col_key
            .and_then(|ck| self.collider_to_handle.get(&ck).copied())
            .or_else(|| {
                self.bodies
                    .get(body_handle)
                    .and_then(|b| b.colliders().first().copied())
            })
            .ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::KccFailed,
                    "characterCollider",
                    "KCC entity has no attached collider",
                )
            })?;

        let collider_pose = *self.colliders[collider_handle].position();
        let collider_shape = self
            .colliders
            .resolved_shape(collider_handle)
            .ok_or_else(|| {
                PhysicsWireError::new(
                    PhysicsErrorCode::KccFailed,
                    "characterShape",
                    "KCC collider has no resolved shape",
                )
            })?;
        let char_mass = cfg
            .explicit_mass
            .or_else(|| self.bodies.get(body_handle).map(|b| b.mass()))
            .unwrap_or(0.0);

        let mut controller = KinematicCharacterController::default();
        controller.up = vec3(cfg.up).try_normalize().unwrap_or(Vector::Y);
        controller.offset = CharacterLength::Absolute(cfg.offset.max(1.0e-4));
        controller.slide = cfg.slide_enabled;
        controller.max_slope_climb_angle = cfg.max_slope_climb_angle;
        controller.min_slope_slide_angle = cfg.min_slope_slide_angle;
        controller.autostep = if cfg.autostep_max_height > 0.0 {
            Some(CharacterAutostep {
                max_height: CharacterLength::Absolute(cfg.autostep_max_height),
                min_width: CharacterLength::Absolute(cfg.autostep_min_width),
                include_dynamic_bodies: cfg.autostep_include_dynamic,
            })
        } else {
            None
        };
        controller.snap_to_ground = if cfg.snap_to_ground > 0.0 {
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
            flags = Self::build_filter_flags(fw);
            groups = fw.groups_mask.map(unpack_groups_3d);
        }

        let collider_to_entity = &self.handle_to_collider;
        let collider_parents = &self.collider_parent_entity;
        let mut events: Vec<CharacterCollision> = Vec::new();
        let eff = {
            let pred = |ch: ColliderHandle, _co: &rapier3d::geometry::Collider| {
                if exclude_entities.is_empty() {
                    return true;
                }
                let ent = collider_to_entity
                    .get(&ch)
                    .and_then(|ck| collider_parents.get(ck))
                    .copied()
                    .unwrap_or(u32::MAX);
                !exclude_entities.contains(&ent)
            };
            let qf = QueryFilter {
                flags,
                groups,
                exclude_collider: Some(collider_handle),
                exclude_rigid_body: Some(body_handle),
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
            let res = controller.move_shape(
                dt,
                &qp.as_ref(),
                collider_shape.as_ref(),
                &collider_pose,
                desired_delta,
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
                controller.solve_character_collision_impulses(
                    dt,
                    &mut qp,
                    collider_shape.as_ref(),
                    char_mass,
                    events.iter(),
                );
            }
            res
        };

        // Detect moving / rotating platform under grounded character (`v + w x r` surface velocity!)
        let mut platform_entity = u32::MAX;
        let mut platform_vel = Vector::ZERO;
        if eff.grounded {
            let up = controller.up;
            let mut best_up_dot = 0.25f32;
            for ev in &events {
                let d = ev.hit.normal1.dot(up);
                if d > best_up_dot {
                    if let Some(co) = self.colliders.get(ev.handle) {
                        if let Some(pbh) = co.parent() {
                            if let Some(pb) = self.bodies.get(pbh) {
                                best_up_dot = d;
                                platform_entity = self.entity_for_collider(ev.handle);
                                platform_vel = pb.velocity_at_point(ev.hit.witness1);
                            }
                        }
                    }
                }
            }
        }

        if eff.grounded && platform_entity == u32::MAX {
            let final_pose = Pose::from_parts(collider_pose.translation + eff.translation, collider_pose.rotation);
            let qf = QueryFilter {
                flags: QueryFilterFlags::EXCLUDE_SENSORS,
                groups: None,
                exclude_collider: Some(collider_handle),
                exclude_rigid_body: Some(body_handle),
                predicate: None,
            };
            let qp = self.broad_phase.as_query_pipeline(
                self.narrow_phase.query_dispatcher(),
                &self.bodies,
                &self.colliders,
                qf,
            );
            let probe_dist = cfg.offset + cfg.snap_to_ground.max(0.05) + 0.1;
            if let Some((gch, ghit)) = qp.cast_shape(
                &final_pose,
                -controller.up,
                collider_shape.as_ref(),
                ShapeCastOptions {
                    max_time_of_impact: probe_dist,
                    target_distance: 0.0,
                    stop_at_penetration: false,
                    compute_impact_geometry_on_penetration: true,
                },
            ) {
                platform_entity = self.entity_for_collider(gch);
                if let Some(pb) = self.colliders.get(gch).and_then(|c| c.parent()).and_then(|bh| self.bodies.get(bh)) {
                    platform_vel = pb.velocity_at_point(ghit.witness1);
                }
            }
        }

        let total_applied = eff.translation;
        if (move_flags & 1) != 0 {
            if let Some(rb) = self.bodies.get_mut(body_handle) {
                let next_pos = rb.translation() + total_applied;
                if rb.is_kinematic() {
                    rb.set_next_kinematic_translation(next_pos);
                    rb.set_translation(next_pos, false);
                } else {
                    rb.set_translation(next_pos, true);
                }
            }
            if let Some(co) = self.colliders.get_mut(collider_handle) {
                let next_cpos = collider_pose.translation + total_applied;
                co.set_position(Pose::from_parts(next_cpos, collider_pose.rotation));
            }
        }

        w.write_vec3([total_applied.x, total_applied.y, total_applied.z]);
        w.write_u32(u32::from(eff.grounded));
        w.write_u32(u32::from(eff.is_sliding_down_slope));
        w.write_u32(platform_entity);
        w.write_vec3([platform_vel.x, platform_vel.y, platform_vel.z]);
        w.write_u32(events.len() as u32);
        for ev in &events {
            w.write_u32(self.entity_for_collider(ev.handle));
            w.write_u32(self.collider_key_of(ev.handle));
            w.write_f32(ev.hit.time_of_impact);
            w.write_vec3([ev.hit.witness1.x, ev.hit.witness1.y, ev.hit.witness1.z]);
            w.write_vec3([ev.hit.normal1.x, ev.hit.normal1.y, ev.hit.normal1.z]);
            w.write_f32(0.0);
            w.write_f32(0.0);
        }
        if !events.is_empty() {
            let active_dyn: Vec<rapier3d::dynamics::RigidBodyHandle> = self
                .bodies
                .iter()
                .filter_map(|(bh, rb)| {
                    if rb.is_dynamic() && (rb.linvel() != Vector::ZERO || rb.angvel() != Vector::ZERO) {
                        Some(bh)
                    } else {
                        None
                    }
                })
                .collect();
            for bh in active_dyn {
                self.islands.wake_up(&mut self.bodies, bh, true);
            }
        }
        if (move_flags & 16) != 0 {
            let mut pushed = Vec::new();
            if !events.is_empty() {
                for (&bh, &ek) in &self.body_to_entity {
                    if let Some(rb) = self.bodies.get(bh) {
                        if rb.is_dynamic() && !rb.is_sleeping() {
                            let lv = rb.linvel();
                            let av = rb.angvel();
                            pushed.push((ek, [lv.x, lv.y, lv.z], [av.x, av.y, av.z]));
                        }
                    }
                }
            }
            w.write_u32(pushed.len() as u32);
            for (ek, lv, av) in pushed {
                w.write_u32(ek);
                w.write_vec3(lv);
                w.write_vec3(av);
            }
        }
        Ok(())
    }

    fn query_debug_lines(&self, r: &mut ByteReader<'_>, w: &mut ByteWriter<'_>) -> WireResult<()> {
        let filter_bits = r.read_u32()?;
        let mut pipeline = DebugRenderPipeline::default();
        let mut endpoints: Vec<[f32; 6]> = Vec::new();
        let mut colors: Vec<[f32; 4]> = Vec::new();
        let flags = QueryFilterFlags::from_bits(filter_bits).unwrap_or(QueryFilterFlags::empty());

        struct Backend<'a> {
            flags: QueryFilterFlags,
            bodies: &'a rapier3d::dynamics::RigidBodySet,
            colliders: &'a rapier3d::geometry::ColliderSet,
            endpoints: &'a mut Vec<[f32; 6]>,
            colors: &'a mut Vec<[f32; 4]>,
        }
        impl<'a> DebugRenderBackend for Backend<'a> {
            fn filter_object(&self, object: DebugRenderObject) -> bool {
                if self.flags.is_empty() {
                    return true;
                }
                let qf = QueryFilter {
                    flags: self.flags,
                    groups: None,
                    exclude_collider: None,
                    exclude_rigid_body: None,
                    predicate: None,
                };
                let ok_rb = |rb: &RigidBody| {
                    rb.colliders()
                        .iter()
                        .all(|h| self.colliders.get(*h).is_some_and(|c| qf.test(self.bodies, *h, c)))
                };
                match object {
                    DebugRenderObject::Collider(h, c)
                    | DebugRenderObject::ColliderAabb(h, c, _) => qf.test(self.bodies, h, c),
                    DebugRenderObject::ContactPair(p, c1, c2) => {
                        qf.test(self.bodies, p.collider1, c1)
                            && qf.test(self.bodies, p.collider2, c2)
                    }
                    DebugRenderObject::RigidBody(_, rb) => ok_rb(rb),
                    _ => true,
                }
            }
            fn draw_line(
                &mut self,
                _object: DebugRenderObject,
                a: Vector,
                b: Vector,
                color: [f32; 4],
            ) {
                self.endpoints.push([a.x, a.y, a.z, b.x, b.y, b.z]);
                let hsl = Hsla::new(color[0], color[1], color[2], color[3]);
                let rgba: Rgba = hsl.into_color_unclamped();
                self.colors.push([rgba.red, rgba.green, rgba.blue, rgba.alpha]);
            }
        }

        let mut backend = Backend {
            flags,
            bodies: &self.bodies,
            colliders: &self.colliders,
            endpoints: &mut endpoints,
            colors: &mut colors,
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

        w.write_u32(endpoints.len() as u32);
        for seg in &endpoints {
            for &v in seg {
                w.write_f32(v);
            }
        }
        for col in &colors {
            for &c in col {
                w.write_f32(c);
            }
        }
        Ok(())
    }

    fn query_read_body_state(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
        extended: bool,
    ) -> WireResult<()> {
        let count = r.read_u32()? as usize;
        let mut keys = Vec::with_capacity(count);
        for _ in 0..count {
            keys.push(r.read_u32()?);
        }
        w.write_u32(keys.len() as u32);
        for key in keys {
            w.write_u32(key);
            if let Some(bh) = self.entity_to_body.get(&key) {
                if let Some(rb) = self.bodies.get(*bh) {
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
                    let q = rb.rotation();
                    let lv = rb.linvel();
                    let av = rb.angvel();
                    w.write_u32(flags);
                    w.write_vec3([t.x, t.y, t.z]);
                    w.write_quat([q.x, q.y, q.z, q.w]);
                    w.write_vec3([lv.x, lv.y, lv.z]);
                    w.write_vec3([av.x, av.y, av.z]);
                    let m = rb.mass();
                    w.write_f32(m);
                    w.write_f32(if m > 0.0 { 1.0 / m } else { 0.0 });
                    if extended {
                        let lcom = rb.local_center_of_mass();
                        let wcom = rb.center_of_mass();
                        w.write_vec3([lcom.x, lcom.y, lcom.z]);
                        w.write_vec3([wcom.x, wcom.y, wcom.z]);
                        let eff = rb.mass_properties().effective_angular_inertia();
                        let inv = rb.mass_properties().effective_world_inv_inertia;
                        for &v in &[
                            eff.m11, eff.m12, eff.m13, eff.m22, eff.m23, eff.m33,
                            inv.m11, inv.m12, inv.m13, inv.m22, inv.m23, inv.m33,
                        ] {
                            w.write_f32(v);
                        }
                    }
                    continue;
                }
            }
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
        Ok(())
    }

    fn query_static_participation(
        &mut self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let apply = r.read_u32()? != 0;
        let count = r.read_u32()? as usize;
        let mut transitions = Vec::with_capacity(count);
        for _ in 0..count {
            let key = r.read_u32()?;
            let en = r.read_u32()?;
            if en > 1 {
                w.write_u32(0);
                return Ok(());
            }
            let Some(&bh) = self.entity_to_body.get(&key) else {
                w.write_u32(0);
                return Ok(());
            };
            transitions.push((bh, en != 0));
        }
        let ok = if apply {
            self.broad_phase.set_static_body_participation(
                &self.integration_parameters,
                &mut self.bodies,
                &mut self.colliders,
                &transitions,
            )
        } else {
            self.broad_phase.validate_static_body_participation(
                &self.integration_parameters,
                &self.bodies,
                &self.colliders,
                &transitions,
            )
        };
        w.write_u32(u32::from(ok));
        Ok(())
    }

    fn query_body_contact_pairs(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let body_key = r.read_u32()?;
        let flags = r.read_u32()?;
        let use_filter = (flags & 1) != 0;
        let filter_normal = (flags & 2) != 0;
        let filter_mask = r.read_u32()?;
        let nx = r.read_raw_f64()?;
        let ny = r.read_raw_f64()?;
        let nz = r.read_raw_f64()?;
        let min_dot = r.read_raw_f64()?;

        let mut out: Vec<f64> = Vec::new();
        let mut own_colliders: Vec<ColliderHandle> = Vec::new();
        if let Some(&bh) = self.entity_to_body.get(&body_key) {
            if let Some(rb) = self.bodies.get(bh) {
                own_colliders.extend_from_slice(rb.colliders());
            }
        }
        if let Some(srec) = self.soft_map.get(&body_key) {
            if let Some(sb) = self.soft_bodies.get(srec.handle) {
                for cidx in 0..(sb.clusters().len() as u32) {
                    if let Some(pbh) = sb.cluster_proxy(cidx) {
                        if let Some(prb) = self.bodies.get(pbh) {
                            for &ch in prb.colliders() {
                                if !own_colliders.contains(&ch) {
                                    own_colliders.push(ch);
                                }
                            }
                        }
                    }
                }
            }
        }
        {
            {
                for own in own_colliders {
                    let Some(co) = self.colliders.get(own) else {
                        continue;
                    };
                    if !co.is_enabled() || co.is_sensor() {
                        continue;
                    }
                    let own_ck = self.collider_key_of(own);
                    if own_ck == u32::MAX {
                        continue;
                    }
                    let header = out.len();
                    out.extend_from_slice(&[own_ck as f64, 0.0]);
                    let mut visited = 0u32;
                    for pair in self.narrow_phase.contact_pairs_with(own) {
                        visited += 1;
                        let flipped = pair.collider1 != own;
                        let other = if flipped { pair.collider1 } else { pair.collider2 };
                        let other_ck = self.collider_key_of(other);
                        let admitted = self.colliders.get(other).filter(|oc| {
                            oc.is_enabled()
                                && !oc.is_sensor()
                                && (!use_filter || {
                                    let cg = oc.collision_groups();
                                    let groups = (cg.memberships.bits() << 16) | cg.filter.bits();
                                    ((groups >> 16) & filter_mask) != 0
                                        && ((filter_mask >> 16) & groups) != 0
                                })
                        });
                        let Some(oc) = admitted else {
                            out.extend_from_slice(&[other_ck as f64, f64::NAN, -1.0, 0.0]);
                            continue;
                        };
                        let manifolds = pair.solver_manifolds();
                        let sign = if flipped { -1.0 } else { 1.0 };
                        let mut touching = 0.0;
                        for manifold in manifolds {
                            if manifold.data.solver_contacts.is_empty() {
                                continue;
                            }
                            if !filter_normal {
                                touching = 1.0;
                                break;
                            }
                            let normal = manifold.data.normal;
                            if !normal.is_finite() {
                                touching = -1.0;
                                break;
                            }
                            if sign
                                * (normal.x as f64 * nx
                                    + normal.y as f64 * ny
                                    + normal.z as f64 * nz)
                                > min_dot
                            {
                                touching = 1.0;
                                break;
                            }
                        }
                        let parent_key = oc
                            .parent()
                            .and_then(|pbh| self.body_to_entity.get(&pbh).copied())
                            .map_or(f64::NAN, |k| k as f64);
                        out.extend_from_slice(&[
                            other_ck as f64,
                            parent_key,
                            manifolds.len() as f64,
                            touching,
                        ]);
                    }
                    out[header + 1] = visited as f64;
                }
            }
        }
        w.write_u32(out.len() as u32);
        for val in out {
            w.buf.extend_from_slice(&val.to_le_bytes());
        }
        Ok(())
    }

    fn query_contact_pair_manifolds(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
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
            w.write_vec3([m.data.normal.x, m.data.normal.y, m.data.normal.z]);
            w.write_vec3([m.local_n1.x, m.local_n1.y, m.local_n1.z]);
            w.write_vec3([m.local_n2.x, m.local_n2.y, m.local_n2.z]);
            w.write_u32(m.points.len() as u32);
            for pt in &m.points {
                w.write_vec3([pt.local_p1.x, pt.local_p1.y, pt.local_p1.z]);
                w.write_vec3([pt.local_p2.x, pt.local_p2.y, pt.local_p2.z]);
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
                w.write_vec3([world_pt.x, world_pt.y, world_pt.z]);
                w.write_f32(sc.dist);
                w.write_f32(imp);
                if let Some(vels) = pre {
                    w.write_u32(1);
                    w.write_vec3([vels[0].x, vels[0].y, vels[0].z]);
                    w.write_vec3([vels[1].x, vels[1].y, vels[1].z]);
                } else {
                    w.write_u32(0);
                    w.write_vec3([0.0; 3]);
                    w.write_vec3([0.0; 3]);
                }
            }
        }
        Ok(())
    }

    fn query_intersection_pair(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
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

    fn query_soft_body_op(
        &mut self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let sub_op = r.read_u32()?;
        let soft_key = r.read_u32()?;
        let Some(rec) = self.soft_map.get(&soft_key).cloned() else {
            w.write_u32(0);
            return Ok(());
        };
        match sub_op {
            1 => {
                let edge_idx = r.read_u32()? as usize;
                if let Some(sb) = self.soft_bodies.get_mut(rec.handle) {
                    if edge_idx < sb.edges().len() {
                        sb.tear_edge(edge_idx);
                        sb.wake_up();
                        w.write_u32(1);
                    } else {
                        w.write_u32(0);
                    }
                } else {
                    w.write_u32(0);
                }
                register_soft_proxies_3d(
                    soft_key,
                    rec.surface_collider_key,
                    rec.handle,
                    &self.soft_bodies,
                    &self.bodies,
                    &mut self.entity_to_body,
                    &mut self.body_to_entity,
                    &mut self.collider_to_handle,
                    &mut self.handle_to_collider,
                    &mut self.collider_parent_entity,
                );
            }
            2 => {
                if let Some(sb) = self.soft_bodies.get(rec.handle) {
                    w.write_u32(1);
                    let edges = sb.edges();
                    w.write_u32(edges.len() as u32);
                    for e in edges {
                        w.write_u32(e.vertices[0]);
                        w.write_u32(e.vertices[1]);
                    }
                    let cells = sb.cells();
                    w.write_u32(cells.len() as u32);
                    for c in cells {
                        for &v in &c.vertices {
                            w.write_u32(v);
                        }
                    }
                    let boundary = sb.boundary();
                    w.write_u32(boundary.len() as u32);
                    for tri in boundary {
                        w.write_u32(tri[0]);
                        w.write_u32(tri[1]);
                        w.write_u32(tri[2]);
                    }
                    let pos = sb.particle_positions();
                    w.write_u32(pos.len() as u32);
                    for p in pos {
                        w.write_vec3([p.x, p.y, p.z]);
                    }
                    for v in sb.particle_velocities() {
                        w.write_vec3([v.x, v.y, v.z]);
                    }
                } else {
                    w.write_u32(0);
                }
            }
            3 => {
                let kind = r.read_u32()?;
                let idx = r.read_u32()? as usize;
                let val = if let Some(sb) = self.soft_bodies.get(rec.handle) {
                    match kind {
                        1 => sb.edges().get(idx).map_or(0.0, |e| e.rest_length),
                        2 => sb.edges().get(idx).map_or(0.0, |e| e.stress()),
                        3 => sb.cells().get(idx).map_or(0.0, |c| c.stress()),
                        _ => 0.0,
                    }
                } else {
                    0.0
                };
                w.write_u32(1);
                w.write_f32(val);
            }
            _ => {
                w.write_u32(0);
            }
        }
        Ok(())
    }

    fn resolve_shape_operand_3d(
        &self,
        r: &mut ByteReader<'_>,
    ) -> WireResult<Option<(Pose, SharedShape)>> {
        let src = r.read_u32()?;
        if src == 0 {
            let ck = r.read_u32()?;
            let Some(&ch) = self.collider_to_handle.get(&ck) else {
                return Ok(None);
            };
            let (Some(co), Some(sh)) = (self.colliders.get(ch), self.colliders.resolved_shape(ch))
            else {
                return Ok(None);
            };
            Ok(Some((*co.position(), sh)))
        } else {
            let pos = vec3(r.read_vec3("sqPos")?);
            let rot = rot3(r.read_quat("sqRot")?);
            let sh = decode_shape_3d(r, [1.0, 1.0, 1.0])?;
            Ok(Some((Pose::from_parts(pos, rot), sh)))
        }
    }

    fn encode_shape_tree_3d(shape: &dyn rapier3d::parry::shape::Shape, w: &mut ByteWriter<'_>) {
        use rapier3d::parry::shape::TypedShape;
        match shape.as_typed_shape() {
            TypedShape::Ball(b) => {
                w.write_u32(0);
                w.write_f32(b.radius);
            }
            TypedShape::Cuboid(c) => {
                w.write_u32(1);
                w.write_vec3([c.half_extents.x, c.half_extents.y, c.half_extents.z]);
            }
            TypedShape::Capsule(c) => {
                w.write_u32(2);
                w.write_vec3([c.segment.a.x, c.segment.a.y, c.segment.a.z]);
                w.write_vec3([c.segment.b.x, c.segment.b.y, c.segment.b.z]);
                w.write_f32(c.radius);
            }
            TypedShape::Segment(s) => {
                w.write_u32(3);
                w.write_vec3([s.a.x, s.a.y, s.a.z]);
                w.write_vec3([s.b.x, s.b.y, s.b.z]);
            }
            TypedShape::Triangle(t) => {
                w.write_u32(5);
                w.write_vec3([t.a.x, t.a.y, t.a.z]);
                w.write_vec3([t.b.x, t.b.y, t.b.z]);
                w.write_vec3([t.c.x, t.c.y, t.c.z]);
            }
            TypedShape::TriMesh(m) => {
                w.write_u32(6);
                w.write_u32(m.flags().bits() as u32);
                let verts = m.vertices();
                w.write_u32(verts.len() as u32);
                for v in verts {
                    w.write_vec3([v.x, v.y, v.z]);
                }
                let tris = m.indices();
                w.write_u32(tris.len() as u32);
                for tri in tris {
                    w.write_u32(tri[0]);
                    w.write_u32(tri[1]);
                    w.write_u32(tri[2]);
                }
            }
            TypedShape::HeightField(hf) => {
                w.write_u32(7);
                w.write_u32(hf.nrows() as u32);
                w.write_u32(hf.ncols() as u32);
                let slice = hf.heights().to_vec();
                w.write_u32(slice.len() as u32);
                for &h in &slice {
                    w.write_f32(h);
                }
                let sc = hf.scale();
                w.write_vec3([sc.x, sc.y, sc.z]);
                w.write_u32(hf.flags().bits() as u32);
            }
            TypedShape::Compound(comp) => {
                w.write_u32(8);
                w.write_u32(comp.shapes().len() as u32);
                for (pose, child) in comp.shapes() {
                    w.write_vec3([pose.translation.x, pose.translation.y, pose.translation.z]);
                    w.write_quat([pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w]);
                    Self::encode_shape_tree_3d(child.as_ref(), w);
                }
            }
            TypedShape::ConvexPolyhedron(cp) => {
                w.write_u32(9);
                let (pts, tris) = rapier3d::parry::transformation::try_convex_hull(cp.points())
                    .unwrap_or_else(|_| (cp.points().to_vec(), Vec::new()));
                w.write_u32(pts.len() as u32);
                for p in &pts {
                    w.write_vec3([p.x, p.y, p.z]);
                }
                w.write_u32(tris.len() as u32);
                for tri in &tris {
                    w.write_u32(tri[0]);
                    w.write_u32(tri[1]);
                    w.write_u32(tri[2]);
                }
            }
            TypedShape::Cylinder(c) => {
                w.write_u32(10);
                w.write_f32(c.half_height);
                w.write_f32(c.radius);
            }
            TypedShape::Cone(c) => {
                w.write_u32(11);
                w.write_f32(c.half_height);
                w.write_f32(c.radius);
            }
            TypedShape::RoundCuboid(rc) => {
                w.write_u32(12);
                let he = rc.inner_shape.half_extents;
                w.write_vec3([he.x, he.y, he.z]);
                w.write_f32(rc.border_radius);
            }
            TypedShape::RoundTriangle(rt) => {
                w.write_u32(13);
                let t = &rt.inner_shape;
                w.write_vec3([t.a.x, t.a.y, t.a.z]);
                w.write_vec3([t.b.x, t.b.y, t.b.z]);
                w.write_vec3([t.c.x, t.c.y, t.c.z]);
                w.write_f32(rt.border_radius);
            }
            TypedShape::RoundCylinder(rc) => {
                w.write_u32(14);
                w.write_f32(rc.inner_shape.half_height);
                w.write_f32(rc.inner_shape.radius);
                w.write_f32(rc.border_radius);
            }
            TypedShape::RoundCone(rc) => {
                w.write_u32(15);
                w.write_f32(rc.inner_shape.half_height);
                w.write_f32(rc.inner_shape.radius);
                w.write_f32(rc.border_radius);
            }
            TypedShape::RoundConvexPolyhedron(rcp) => {
                w.write_u32(16);
                w.write_f32(rcp.border_radius);
                let (pts, tris) = rapier3d::parry::transformation::try_convex_hull(rcp.inner_shape.points())
                    .unwrap_or_else(|_| (rcp.inner_shape.points().to_vec(), Vec::new()));
                w.write_u32(pts.len() as u32);
                for p in &pts {
                    w.write_vec3([p.x, p.y, p.z]);
                }
                w.write_u32(tris.len() as u32);
                for tri in &tris {
                    w.write_u32(tri[0]);
                    w.write_u32(tri[1]);
                    w.write_u32(tri[2]);
                }
            }
            TypedShape::HalfSpace(hs) => {
                w.write_u32(17);
                w.write_vec3([hs.normal.x, hs.normal.y, hs.normal.z]);
            }
            TypedShape::Voxels(vox) => {
                w.write_u32(18);
                let sz = vox.voxel_size();
                w.write_vec3([sz.x, sz.y, sz.z]);
                let coords: Vec<[i32; 3]> = vox
                    .voxels()
                    .filter_map(|v| (!v.state.is_empty()).then_some(v.grid_coords.to_array()))
                    .collect();
                w.write_u32(coords.len() as u32);
                for c in coords {
                    w.write_u32(c[0] as u32);
                    w.write_u32(c[1] as u32);
                    w.write_u32(c[2] as u32);
                }
            }
            _ => {
                w.write_u32(0);
                w.write_f32(0.5);
            }
        }
    }

    fn query_shape_query(
        &self,
        r: &mut ByteReader<'_>,
        w: &mut ByteWriter<'_>,
    ) -> WireResult<()> {
        let sub_op = r.read_u32()?;
        let Some((pos1, shape1)) = self.resolve_shape_operand_3d(r)? else {
            w.write_u32(0);
            return Ok(());
        };
        match sub_op {
            1 => {
                let orig = vec3(r.read_vec3("sqRo")?);
                let dir = vec3(r.read_vec3("sqRd")?);
                let max_toi = r.read_f32("sqMax")?;
                let solid = r.read_u32()? != 0;
                if let Some(inter) = shape1.as_ref().cast_ray_and_get_normal(
                    &pos1,
                    &Ray::new(orig, dir),
                    max_toi,
                    solid,
                ) {
                    let (ft, fid) = match inter.feature {
                        rapier3d::parry::shape::FeatureId::Vertex(id) => (0u32, id),
                        rapier3d::parry::shape::FeatureId::Edge(id) => (1u32, id),
                        rapier3d::parry::shape::FeatureId::Face(id) => (2u32, id),
                        rapier3d::parry::shape::FeatureId::Unknown => (3u32, u32::MAX),
                    };
                    w.write_u32(1);
                    w.write_f32(inter.time_of_impact);
                    w.write_vec3([inter.normal.x, inter.normal.y, inter.normal.z]);
                    w.write_u32(ft);
                    w.write_u32(fid);
                } else {
                    w.write_u32(0);
                }
            }
            2 => {
                let pt = vec3(r.read_vec3("sqPt")?);
                let solid = r.read_u32()? != 0;
                let proj = shape1.as_ref().project_point(&pos1, pt, solid);
                w.write_u32(1);
                w.write_vec3([proj.point.x, proj.point.y, proj.point.z]);
                w.write_u32(u32::from(proj.is_inside));
            }
            3 => {
                let pt = vec3(r.read_vec3("sqPt")?);
                w.write_u32(u32::from(shape1.as_ref().contains_point(&pos1, pt)));
            }
            4 => {
                let orig = vec3(r.read_vec3("sqRo")?);
                let dir = vec3(r.read_vec3("sqRd")?);
                let max_toi = r.read_f32("sqMax")?;
                w.write_u32(u32::from(
                    shape1
                        .as_ref()
                        .intersects_ray(&pos1, &Ray::new(orig, dir), max_toi),
                ));
            }
            5 | 6 | 7 => {
                let vel1 = if sub_op == 7 {
                    vec3(r.read_vec3("sqV1")?)
                } else {
                    Vector::ZERO
                };
                let Some((pos2, shape2)) = self.resolve_shape_operand_3d(r)? else {
                    w.write_u32(0);
                    return Ok(());
                };
                if sub_op == 5 {
                    let hit = rapier3d::parry::query::intersection_test(
                        &pos1,
                        shape1.as_ref(),
                        &pos2,
                        shape2.as_ref(),
                    )
                    .is_ok_and(|s| s.intersecting);
                    w.write_u32(u32::from(hit));
                } else if sub_op == 6 {
                    let pred = r.read_f32("sqPred")?;
                    if let Ok(Some(c)) = rapier3d::parry::query::contact(
                        &pos1,
                        shape1.as_ref(),
                        &pos2,
                        shape2.as_ref(),
                        pred,
                    ) {
                        w.write_u32(1);
                        w.write_f32(c.dist);
                        w.write_vec3([c.point1.x, c.point1.y, c.point1.z]);
                        w.write_vec3([c.point2.x, c.point2.y, c.point2.z]);
                        w.write_vec3([c.normal1.x, c.normal1.y, c.normal1.z]);
                        w.write_vec3([c.normal2.x, c.normal2.y, c.normal2.z]);
                    } else {
                        w.write_u32(0);
                    }
                } else {
                    let vel2 = vec3(r.read_vec3("sqV2")?);
                    let target_dist = r.read_f32("sqTd")?;
                    let max_toi = r.read_f32("sqMt")?;
                    let stop_at_pen = r.read_u32()? != 0;
                    if let Ok(Some(hit)) = rapier3d::parry::query::cast_shapes(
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
                        w.write_vec3([hit.witness1.x, hit.witness1.y, hit.witness1.z]);
                        w.write_vec3([hit.witness2.x, hit.witness2.y, hit.witness2.z]);
                        w.write_vec3([hit.normal1.x, hit.normal1.y, hit.normal1.z]);
                        w.write_vec3([hit.normal2.x, hit.normal2.y, hit.normal2.z]);
                    } else {
                        w.write_u32(0);
                    }
                }
            }
            8 => {
                w.write_u32(1);
                Self::encode_shape_tree_3d(shape1.as_ref(), w);
            }
            _ => {
                w.write_u32(0);
            }
        }
        Ok(())
    }
}
