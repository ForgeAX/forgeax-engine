use rapier3d::prelude::*;

#[test]
fn unchanged_rotated_com_pose_has_exactly_zero_interpolated_velocity() {
    use rapier3d::dynamics::RigidBodyPosition;
    let local_com = Vector::new(0.0, -0.22, 0.12);
    for i in 1..32 {
        let pose = Pose::new(Vector::new(7.0, -2.0, 11.0), Vector::new(0.0, i as f32 * 0.1, 0.0));
        let state = RigidBodyPosition { position: pose, next_position: pose };
        let velocity = state.interpolate_velocity(60.0, local_com);
        assert_eq!(velocity.linvel, Vector::ZERO, "unchanged pose at angle {}", i);
        assert_eq!(velocity.angvel, Vector::ZERO);
    }
}

#[test]
fn translated_rotated_com_pose_retains_kinematic_velocity() {
    use rapier3d::dynamics::RigidBodyPosition;
    let pose = Pose::new(Vector::ZERO, Vector::new(0.0, 1.2, 0.0));
    let mut next = pose;
    next.translation += Vector::new(0.125, 0.0, -0.25);
    let state = RigidBodyPosition { position: pose, next_position: next };
    let velocity = state.interpolate_velocity(60.0, Vector::new(0.0, -0.22, 0.12));
    assert!((velocity.linvel - Vector::new(7.5, 0.0, -15.0)).length() < 1.0e-4);
}

#[test]
fn impact_retains_incoming_point_velocity_after_solver_response() {
    let mut world = PhysicsWorld::default();
    world.gravity = Vector::ZERO;
    let (actor, actor_shape) = world.insert(
        RigidBodyBuilder::dynamic().translation(Vector::new(-0.51, 0.0, 0.0))
            .linvel(Vector::new(12.0, 0.0, 0.0)),
        ColliderBuilder::cuboid(0.25, 0.25, 0.25).friction(0.0),
    );
    let (_, wall_shape) = world.insert(
        RigidBodyBuilder::fixed(),
        ColliderBuilder::cuboid(0.25, 2.0, 2.0).friction(0.0),
    );
    world.step();
    let pair = world.narrow_phase.contact_pair(actor_shape, wall_shape).unwrap();
    let mut count = 0;
    for manifold in pair.solver_manifolds() {
        for contact in &manifold.data.solver_contacts {
            let point = &manifold.points[contact.contact_indices()[0] as usize];
            let [first, second] = point.data.pre_solve_velocities.unwrap();
            let incoming = if manifold.data.rigid_body1 == Some(actor) { first } else { second };
            let fixed = if manifold.data.rigid_body1 == Some(actor) { second } else { first };
            assert!((incoming.x - 12.0).abs() < 1.0e-5);
            assert_eq!(fixed, Vector::ZERO);
            count += 1;
        }
    }
    assert!(count > 0, "the impact must submit actual solver contacts");
    assert!(world.bodies[actor].linvel().x < 2.0, "the solver must already change velocity");
}

#[test]
fn recycled_contacts_refresh_both_velocities_and_retire_sleeping_observations() {
    let mut world = PhysicsWorld::default();
    world.gravity = Vector::ZERO;
    let (actor, actor_shape) = world.insert(
        RigidBodyBuilder::dynamic().translation(Vector::new(-0.499, 0.0, 0.0)),
        ColliderBuilder::cuboid(0.25, 0.25, 0.25).friction(0.0),
    );
    let (support, support_shape) = world.insert(
        RigidBodyBuilder::kinematic_velocity_based().linvel(Vector::new(0.0, 0.0, 1.0)),
        ColliderBuilder::cuboid(0.25, 2.0, 2.0).friction(0.0),
    );
    for speed in [2.0, 3.0, 4.0] {
        world.bodies[actor].set_linvel(Vector::new(0.0, speed, 0.0), true);
        world.bodies[actor].set_angvel(Vector::new(0.0, 2.0, 0.0), true);
        let before = world.bodies.clone();
        world.step();
        let pair = world.narrow_phase.contact_pair(actor_shape, support_shape).unwrap();
        let mut count = 0;
        for manifold in pair.solver_manifolds() {
            for contact in &manifold.data.solver_contacts {
                let (p1, p2) = manifold.data.solver_contact_world_points(contact, &before);
                let expected = [
                    manifold.data.rigid_body1.map_or(Vector::ZERO, |h| before[h].velocity_at_point(p1)),
                    manifold.data.rigid_body2.map_or(Vector::ZERO, |h| before[h].velocity_at_point(p2)),
                ];
                let point = &manifold.points[contact.contact_indices()[0] as usize];
                let actual = point.data.pre_solve_velocities.unwrap();
                for side in 0..2 {
                    assert!((actual[side] - expected[side]).length() < 1.0e-4);
                }
                count += 1;
            }
        }
        assert!(count > 0);
    }
    world.bodies[support].set_body_type(RigidBodyType::Fixed, true);
    world.step();
    world.bodies[actor].sleep();
    world.step();
    assert!(world.bodies[actor].is_sleeping());
    if let Some(pair) = world.narrow_phase.contact_pair(actor_shape, support_shape) {
        for manifold in pair.solver_manifolds() {
            assert!(manifold.points.iter().all(|p| p.data.pre_solve_velocities.is_none()));
        }
    }
}

#[test]
fn position_driven_kinematic_velocity_is_sampled_after_interpolation() {
    let mut world = PhysicsWorld::default();
    world.gravity = Vector::ZERO;
    let (_, actor_shape) = world.insert(
        RigidBodyBuilder::dynamic().translation(Vector::new(-0.499, 0.0, 0.0)),
        ColliderBuilder::cuboid(0.25, 0.25, 0.25).friction(0.0),
    );
    let (support, support_shape) = world.insert(
        RigidBodyBuilder::kinematic_position_based(),
        ColliderBuilder::cuboid(0.25, 2.0, 2.0).friction(0.0),
    );
    world.bodies[support].set_next_kinematic_translation(Vector::new(0.0, 0.05, 0.0));
    world.step();
    let pair = world.narrow_phase.contact_pair(actor_shape, support_shape).unwrap();
    let mut count = 0;
    for manifold in pair.solver_manifolds() {
        for contact in &manifold.data.solver_contacts {
            let point = &manifold.points[contact.contact_indices()[0] as usize];
            let velocities = point.data.pre_solve_velocities.unwrap();
            let side = usize::from(manifold.data.rigid_body1 != Some(support));
            assert!((velocities[side].y - 3.0).abs() < 1.0e-5);
            count += 1;
        }
    }
    assert!(count > 0);
}


#[test]
fn soft_constraint_quads_matches_scalar_cloth_bit_for_bit() {
    use rapier3d::dynamics::SoftBodyBuilder;

    let run_sim = |use_simd_quads: bool| -> Vec<[f32; 3]> {
        let mut world = PhysicsWorld::default();
        world.gravity = Vector::new(0.4, -9.81, -0.3);
        world.integration_parameters.soft_bodies.simd_quads = use_simd_quads;

        // Rigid obstacle beneath the cloth
        world.insert(
            RigidBodyBuilder::fixed().translation(Vector::new(0.45, -0.35, 0.45)),
            ColliderBuilder::ball(0.28).friction(0.4),
        );

        // 9x9 cloth with structural, shear, bend distance edges AND dihedral bending angles
        let nu = 9usize;
        let nv = 9usize;
        let idx = |i: usize, j: usize| (i * nv + j) as u32;
        let mut dihedrals = Vec::new();
        for i in 0..nu.saturating_sub(1) {
            for j in 0..nv.saturating_sub(1) {
                // Interior quad diagonal dihedral: shared edge (p0, p1), wing vertices (p2, p3)
                if (i + j) % 2 == 0 {
                    dihedrals.push([idx(i, j), idx(i + 1, j + 1), idx(i + 1, j), idx(i, j + 1)]);
                } else {
                    dihedrals.push([idx(i + 1, j), idx(i, j + 1), idx(i, j), idx(i + 1, j + 1)]);
                }
            }
        }
        let builder = SoftBodyBuilder::cloth(
            Vector::new(0.0, 0.2, 0.0),
            Vector::new(0.11, 0.0, 0.0),
            Vector::new(0.0, 0.0, 0.11),
            nu,
            nv,
        )
        .dihedrals(dihedrals)
        .pinned_particles([idx(0, 0), idx(nu - 1, 0)]);
        let sb = world.insert_soft_body(builder);

        for _ in 0..24 {
            world.step();
        }
        world.soft_bodies[sb]
            .particle_positions()
            .map(|p| [p.x, p.y, p.z])
            .collect()
    };

    let scalar_pts = run_sim(false);
    let simd_pts = run_sim(true);
    assert_eq!(scalar_pts.len(), simd_pts.len());
    for (idx, (a, b)) in scalar_pts.iter().zip(simd_pts.iter()).enumerate() {
        assert!(
            a[0].is_finite() && a[1].is_finite() && a[2].is_finite(),
            "non-finite particle {idx}: {a:?}"
        );
        assert_eq!(
            [a[0].to_bits(), a[1].to_bits(), a[2].to_bits()],
            [b[0].to_bits(), b[1].to_bits(), b[2].to_bits()],
            "particle {idx} diverged between scalar ({a:?}) and 4-wide SIMD quads ({b:?})"
        );
    }
}
