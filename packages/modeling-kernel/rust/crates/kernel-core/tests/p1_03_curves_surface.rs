use std::f64::consts::{PI, TAU};

use forgeax_modeling_kernel::mesh::geom::{
    add, cross, dot, face_normal, length, normalize, scale, sub, Vec3,
};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP};
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_plane, append_revolve_modulated, append_sphere, append_torus,
    append_torus_named, revolve_surface_full, segments_for_chord, Attribution,
    RevolveModulationSpec, TorusSpec,
};
use forgeax_modeling_kernel::ops::shapes::{append_cone_ext, append_polygon3};
use forgeax_modeling_kernel::ops::solid_shapes::{
    append_capsule, append_extrude2d, append_extrude_profile_beveled, ExtrudeBevelSpec,
};
use forgeax_modeling_kernel::ops::sweep::{sweep_with_spec, SweepFrameMode, SweepSpec};
use forgeax_modeling_kernel::ops::sweep_prep::{
    catmull_rom_point, sample_catmull_rom_points, CatmullRomParametrization,
};
use forgeax_modeling_kernel::query::solid_queries::inspect_solid;

fn count_role(mesh: &EditMesh, role_name: &str) -> usize {
    let idx = mesh
        .role_names
        .iter()
        .position(|r| r == role_name)
        .unwrap_or(usize::MAX);
    if idx == usize::MAX {
        return 0;
    }
    mesh.faces()
        .into_iter()
        .filter(|&f| mesh.f_role[f as usize] == idx as i32)
        .count()
}

fn rotate_around(v: Vec3, axis: Vec3, cos_a: f64, sin_a: f64) -> Vec3 {
    add(
        add(scale(v, cos_a), scale(cross(axis, v), sin_a)),
        scale(axis, dot(axis, v) * (1.0 - cos_a)),
    )
}

fn transport_x(cur_x: Vec3, from_t: Vec3, to_t: Vec3) -> Vec3 {
    let axis = cross(from_t, to_t);
    let sin_a = length(axis);
    let cos_a = dot(from_t, to_t).clamp(-1.0, 1.0);
    if sin_a > 1e-12 {
        normalize(rotate_around(cur_x, scale(axis, 1.0 / sin_a), cos_a, sin_a))
    } else if cos_a < 0.0 {
        scale(cur_x, -1.0)
    } else {
        cur_x
    }
}

#[test]
fn chord_tolerance_bounds_actual_sagitta_and_rejects_invalid_inputs() {
    assert!(segments_for_chord(0.0, 1e-3, 3).is_err());
    assert!(segments_for_chord(1.0, 0.0, 3).is_err());
    assert!(segments_for_chord(1.0, 2.0, 3).is_err());
    assert!(segments_for_chord(1.0, f64::NAN, 3).is_err());

    let radius = 1.5;
    let tol = 0.01;
    let segs = segments_for_chord(radius, tol, 3).unwrap();
    let sagitta = radius * (1.0 - (PI / segs as f64).cos());
    assert!(sagitta <= tol + 1e-12, "sagitta {sagitta} exceeded tol {tol}");
    if segs > 3 {
        let coarser = radius * (1.0 - (PI / (segs - 1) as f64).cos());
        assert!(coarser > tol, "segments_for_chord was not tight: {coarser} <= {tol}");
    }
}

#[test]
fn primitives_fixed_segments_cone_heights_plane_polygon3_and_capsule() {
    let mut bx = EditMesh::new();
    append_box(&mut bx, [2.0, 3.0, 4.0], [2, 3, 4], [0.0; 3], Attribution::default()).unwrap();
    assert_eq!(bx.faces().len(), 2 * (2 * 3 + 2 * 4 + 3 * 4));
    assert!(inspect_solid(&bx).unwrap().valid_solid);

    let mut pl = EditMesh::new();
    append_plane(&mut pl, 2.0, 1.0, 4, 2, [0.0, 0.0, 1.0], Attribution::default()).unwrap();
    assert_eq!(pl.faces().len(), 8);
    assert!(!inspect_solid(&pl).unwrap().watertight);

    let mut poly = EditMesh::new();
    append_polygon3(
        &mut poly,
        &[[0.0, 0.0, 0.0], [2.0, 0.0, 1.0], [1.0, 2.0, 1.0]],
        false,
        Attribution::default(),
    )
    .unwrap();
    assert_eq!(poly.faces().len(), 1);
    let n = face_normal(&poly, poly.faces()[0]);
    assert!(n.iter().all(|c| c.is_finite()));

    let mut c1 = EditMesh::new();
    append_cone_ext(&mut c1, 1.0, 2.0, 24, 1, false, [0.0; 3], Attribution::default()).unwrap();
    assert_eq!(c1.faces().len(), 25);
    assert!(inspect_solid(&c1).unwrap().valid_solid);

    let mut c5 = EditMesh::new();
    append_cone_ext(&mut c5, 1.0, 2.0, 24, 5, false, [0.0; 3], Attribution::default()).unwrap();
    assert_eq!(c5.faces().len(), 121);
    assert!(inspect_solid(&c5).unwrap().valid_solid);

    let mut c_open = EditMesh::new();
    append_cone_ext(&mut c_open, 1.0, 2.0, 16, 2, true, [0.0; 3], Attribution::default()).unwrap();
    assert_eq!(c_open.faces().len(), 32);
    assert!(!inspect_solid(&c_open).unwrap().watertight);

    let mut sph = EditMesh::new();
    append_sphere(&mut sph, 0.75, 20, 12, [0.0; 3], Attribution::default()).unwrap();
    assert!(inspect_solid(&sph).unwrap().valid_solid);

    let mut bad_cap = EditMesh::new();
    assert!(append_capsule(&mut bad_cap, 0.5, -0.01, 6, 16, [0.0; 3], Attribution::default()).is_err());

    let mut deg_cap = EditMesh::new();
    append_capsule(&mut deg_cap, 0.5, 0.0, 6, 16, [0.0; 3], Attribution::default()).unwrap();
    let rep = inspect_solid(&deg_cap).unwrap();
    assert!(rep.valid_solid);
    let exp_vol = (4.0 / 3.0) * PI * 0.5_f64.powi(3);
    assert!((rep.volume - exp_vol).abs() / exp_vol < 0.05);
}

#[test]
fn torus_explicit_ring_and_section_segments_never_swap_axes() {
    let major_r = 2.0;
    let minor_r = 0.4;
    let ring_segs = 10u32;
    let section_segs = 28u32;

    let mut named = EditMesh::new();
    append_torus_named(
        &mut named,
        TorusSpec {
            major_radius: major_r,
            minor_radius: minor_r,
            ring_segments: ring_segs,
            section_segments: section_segs,
            angle_deg: 360.0,
            center: [0.0; 3],
        },
        Attribution::default(),
    )
    .unwrap();
    let mut legacy = EditMesh::new();
    append_torus(
        &mut legacy,
        major_r,
        minor_r,
        section_segs,
        ring_segs,
        360.0,
        [0.0; 3],
        Attribution::default(),
    )
    .unwrap();
    assert_eq!(named.faces().len(), legacy.faces().len());
    assert_eq!(named.vertex_count(), legacy.vertex_count());

    // Measure distinct quantized azimuths around the major ring (XY plane) and minor cross-section.
    let mut major_angles = std::collections::BTreeSet::new();
    let mut minor_angles = std::collections::BTreeSet::new();
    for v in 0..named.vertex_high_water {
        if !named.is_vertex_alive(v) {
            continue;
        }
        let p = named.position(v);
        let a_maj = p[1].atan2(p[0]);
        let a_min = p[2].atan2(p[0].hypot(p[1]) - major_r);
        major_angles.insert((a_maj * 1000.0).round() as i64);
        minor_angles.insert((a_min * 1000.0).round() as i64);
    }
    assert_eq!(major_angles.len(), ring_segs as usize);
    assert_eq!(minor_angles.len(), section_segs as usize);
    assert!(inspect_solid(&named).unwrap().valid_solid);
}

#[test]
fn revolve_zero_radius_ends_local_rotation_and_modulation_table() {
    // 2-point meridian ending on axis -> solid cone surface with bottom cap.
    let mut two = EditMesh::new();
    revolve_surface_full(
        &mut two,
        &[[1.0, 0.0], [0.0, 2.0]],
        16,
        360.0,
        0.0,
        true,
        "side",
        "bottom",
        "top",
        Attribution { label: 1, material: 0, tag: -1 },
        |x, y, z| [x, y, z],
    )
    .unwrap();
    assert_eq!(two.faces().len(), 16);
    assert!(!inspect_solid(&two).unwrap().watertight);

    // Partial revolution with start_angle_deg != 0 verifies local azimuth placement.
    let mut partial = EditMesh::new();
    revolve_surface_full(
        &mut partial,
        &[[1.0, 0.0], [1.0, 1.0]],
        8,
        90.0,
        45.0,
        true,
        "side",
        "bottom",
        "top",
        Attribution::default(),
        |x, y, z| [x, y, z],
    )
    .unwrap();
    let v0 = partial.position(0);
    let phi0 = v0[0].atan2(v0[2]).to_degrees();
    assert!((phi0 - 45.0).abs() < 1e-6, "expected start angle 45 deg, got {phi0}");

    // Modulated closed revolution with CW profile automatically reversed when outward_winding=true.
    let segs = 16u32;
    let cw_profile = [[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]];
    let mut table = Vec::with_capacity(cw_profile.len() * segs as usize);
    for r in 0..cw_profile.len() {
        for c in 0..(segs as usize) {
            let theta = (c as f64) * TAU / (segs as f64);
            let rs = if r == 1 || r == 2 {
                1.0 + 0.15 * (4.0 * theta).sin()
            } else {
                1.0
            };
            table.push([rs, 0.0]);
        }
    }
    let mut modded = EditMesh::new();
    let rep = append_revolve_modulated(
        &mut modded,
        RevolveModulationSpec {
            points: &cw_profile,
            segments: segs,
            angle_deg: 360.0,
            start_angle_deg: 0.0,
            modulation: Some(&table),
            outward_winding: true,
            crease_angle_rad: Some(35.0_f64.to_radians()),
            uv_scale: [2.0, 3.0],
            center: [0.0; 3],
        },
        Attribution { label: 1, material: 0, tag: -1 },
    )
    .unwrap();
    assert!(rep.start_cap == 1 || rep.end_cap == 1);
    assert!(inspect_solid(&modded).unwrap().valid_solid);
    let sharp_count = modded
        .edges()
        .into_iter()
        .filter(|&e| (modded.e_flags[e as usize] & EDGE_SHARP) != 0)
        .count();
    assert!(sharp_count >= segs as usize * 2);
}

#[test]
fn extrude2d_tags_hole_role_and_bevel_size_thickness_are_independent() {
    let outer = [[-2.0, -2.0], [2.0, -2.0], [2.0, 2.0], [-2.0, 2.0]];
    let hole = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
    let mut pts = Vec::new();
    pts.extend_from_slice(&outer);
    pts.extend_from_slice(&hole);

    let mut plain = EditMesh::new();
    append_extrude2d(
        &mut plain,
        &pts,
        &[4, 4],
        1.0,
        2,
        Attribution { label: 1, material: 0, tag: -1 },
    )
    .unwrap();
    assert_eq!(count_role(&plain, "side"), 8);
    assert_eq!(count_role(&plain, "hole"), 8);
    let plain_rep = inspect_solid(&plain).unwrap();
    assert!(plain_rep.valid_solid);
    assert!((plain_rep.volume - 15.0).abs() < 1e-6);

    // Independent bevel_size (0.2 XY) vs bevel_thickness (0.5 Z) with multi-material slots.
    let mut bev = EditMesh::new();
    let report = append_extrude_profile_beveled(
        &mut bev,
        &ExtrudeBevelSpec {
            points: &pts,
            loop_lens: &[4, 4],
            depth: 1.0,
            steps: 1,
            bevel_size: 0.2,
            bevel_thickness: 0.5,
            outset: false,
            bevel_segments: 2,
            crease_angle_rad: Some(30.0_f64.to_radians()),
            uv_scale: [2.0, 2.0],
            side_material: Some(1),
            hole_material: Some(2),
            top_material: Some(3),
            bottom_material: Some(3),
            bevel_material: Some(4),
        },
        Attribution { label: 1, material: 0, tag: -1 },
    )
    .unwrap();
    assert_eq!(report.side, 4);
    assert_eq!(report.hole, 4);
    assert_eq!(report.bevel, 32); // 2 ends * 2 segments * (4 outer + 4 hole)
    let bev_rep = inspect_solid(&bev).unwrap();
    assert!(bev_rep.valid_solid);
    // Z spans [-bevel_thickness, depth + bevel_thickness] = [-0.5, 1.5]
    assert!((bev_rep.min[2] + 0.5).abs() < 1e-9);
    assert!((bev_rep.max[2] - 1.5).abs() < 1e-9);
    // XY outer bounds remain [-2, 2] on the body while inset cap sits at [-1.8, 1.8].
    assert!((bev_rep.min[0] + 2.0).abs() < 1e-9);
    assert!((bev_rep.max[0] - 2.0).abs() < 1e-9);
    let top_z_max_x = bev
        .vertices()
        .into_iter()
        .map(|v| bev.position(v))
        .filter(|p| (p[2] - 1.5).abs() < 1e-9)
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max);
    assert!((top_z_max_x - 1.8).abs() < 1e-9);
    assert!(bev.channels[CornerChannelKind::Uv0 as usize].is_some());
    let mats: std::collections::BTreeSet<i32> = bev
        .faces()
        .into_iter()
        .map(|f| bev.f_material[f as usize])
        .collect();
    assert_eq!(mats.len(), 4);

    // Reject self-intersecting outer polygon.
    let bowtie = [[0.0, 0.0], [2.0, 2.0], [2.0, 0.0], [0.0, 2.0]];
    let mut bad = EditMesh::new();
    assert!(append_extrude_profile_beveled(
        &mut bad,
        &ExtrudeBevelSpec {
            points: &bowtie,
            loop_lens: &[4],
            depth: 1.0,
            steps: 1,
            bevel_size: 0.0,
            bevel_thickness: 0.0,
            outset: false,
            bevel_segments: 1,
            crease_angle_rad: None,
            uv_scale: [1.0, 1.0],
            side_material: None,
            hole_material: None,
            top_material: None,
            bottom_material: None,
            bevel_material: None,
        },
        Attribution::default(),
    )
    .is_err());
}

#[test]
fn catmull_rom_explicit_strategies_diverge_on_non_uniform_control_points() {
    let pts: Vec<Vec3> = vec![
        [0.0, 0.0, 0.0],
        [0.1, 0.0, 0.0],
        [0.15, 0.5, 0.0],
        [5.0, 0.0, 0.0],
    ];
    let uniform =
        sample_catmull_rom_points(&pts, false, 8, CatmullRomParametrization::Uniform).unwrap();
    let centripetal =
        sample_catmull_rom_points(&pts, false, 8, CatmullRomParametrization::Centripetal).unwrap();
    assert_eq!(uniform.len(), centripetal.len());

    let max_diff = uniform
        .iter()
        .zip(centripetal.iter())
        .map(|(a, b)| length(sub(*a, *b)))
        .fold(0.0_f64, f64::max);
    assert!(max_diff > 0.1, "expected uniform and centripetal to differ, got {max_diff}");

    let u_mid = catmull_rom_point(pts[0], pts[1], pts[2], pts[3], 0.5, CatmullRomParametrization::Uniform).unwrap();
    let c_mid = catmull_rom_point(pts[0], pts[1], pts[2], pts[3], 0.5, CatmullRomParametrization::Centripetal).unwrap();
    assert!(length(sub(u_mid, c_mid)) > 0.05);
}

#[test]
fn sweep_non_coplanar_closed_loop_compensates_holonomy_and_supports_rail_multisection_modulation() {
    // Non-coplanar closed loop (trefoil-like knot sample): RMF accumulates nonzero holonomy
    // that must be cancelled so transporting end_x across the closing edge matches start_x.
    let n = 48usize;
    let knot: Vec<Vec3> = (0..n)
        .map(|i| {
            let t = (i as f64) * TAU / (n as f64);
            [
                (t.sin() + 2.0 * (2.0 * t).sin()) * 0.8,
                (t.cos() - 2.0 * (2.0 * t).cos()) * 0.8,
                -(3.0 * t).sin() * 0.8,
            ]
        })
        .collect();
    let ring_prof = vec![[-0.1, -0.1], [0.1, -0.1], [0.1, 0.1], [-0.1, 0.1]];
    let mut knot_mesh = EditMesh::new();
    let knot_rep = sweep_with_spec(
        &mut knot_mesh,
        &SweepSpec {
            profiles: &[ring_prof.clone()],
            path: &knot,
            rail: None,
            frame_mode: SweepFrameMode::Rmf,
            up: [0.0, 1.0, 0.0],
            closed: true,
            caps: false,
            sharp_angle_deg: 40.0,
            scale_start: 1.0,
            scale_end: 1.0,
            twist_start_deg: 0.0,
            twist_end_deg: 0.0,
            uv_scale: [1.0, 1.0],
            normalized_uv: false,
            station_scale: None,
            station_cross_scale: None,
            radial_modulation: None,
            check_overlap: false,
        },
        1e-6,
        Attribution { label: 1, material: 0, tag: -1 },
    )
    .unwrap();
    assert!(inspect_solid(&knot_mesh).unwrap().watertight);
    // Compute closing tangent transition to verify start_x vs wrapped end_x alignment.
    let tangent_at = |i: usize| {
        let ta = normalize(sub(knot[i], knot[(i + n - 1) % n]));
        let tb = normalize(sub(knot[(i + 1) % n], knot[i]));
        normalize(add(ta, tb))
    };
    let wrapped_x = transport_x(knot_rep.end_x, tangent_at(n - 1), tangent_at(0));
    let last_seg = length(sub(knot[0], knot[n - 1]));
    let rem_ang = knot_rep.holonomy_rad * (last_seg / knot_rep.total_length);
    let (sr, cr) = rem_ang.sin_cos();
    let compensated_x = normalize(rotate_around(wrapped_x, tangent_at(0), cr, sr));
    let align_raw = dot(wrapped_x, knot_rep.start_x);
    let align_exact = dot(compensated_x, knot_rep.start_x);
    assert!(
        knot_rep.holonomy_rad.abs() > 1.0,
        "expected non-trivial 3D loop holonomy, got {}",
        knot_rep.holonomy_rad
    );
    assert!(
        align_raw > 0.99,
        "closed loop seam twist residual unexpectedly large: align_raw={align_raw}"
    );
    assert!(
        align_exact > 0.999999999,
        "holonomy compensation did not close to machine precision: align_exact={align_exact}"
    );

    // Multi-section morph (square -> triangle) with start/end twist, taper, and normalized UV.
    let square = vec![[-0.4, -0.4], [0.4, -0.4], [0.4, 0.4], [-0.4, 0.4]];
    let triangle = vec![[0.0, -0.4], [0.4, 0.4], [-0.4, 0.4]];
    let line_path: Vec<Vec3> = (0..=8).map(|i| [0.0, 0.0, i as f64 * 0.5]).collect();
    let mut morph_mesh = EditMesh::new();
    let morph_rep = sweep_with_spec(
        &mut morph_mesh,
        &SweepSpec {
            profiles: &[square, triangle],
            path: &line_path,
            rail: None,
            frame_mode: SweepFrameMode::Up,
            up: [0.0, 1.0, 0.0],
            closed: false,
            caps: true,
            sharp_angle_deg: 40.0,
            scale_start: 1.0,
            scale_end: 0.5,
            twist_start_deg: 15.0,
            twist_end_deg: 90.0,
            uv_scale: [2.0, 3.0],
            normalized_uv: true,
            station_scale: None,
            station_cross_scale: None,
            radial_modulation: None,
            check_overlap: true,
        },
        1e-6,
        Attribution { label: 1, material: 0, tag: -1 },
    )
    .unwrap();
    assert!(morph_rep.columns >= 5);
    assert!(inspect_solid(&morph_mesh).unwrap().valid_solid);

    // Rail sweep: rolls flat band from horizontal to vertical over Z in [0, 2].
    let band = vec![[-0.2, -0.02], [0.2, -0.02], [0.2, 0.02], [-0.2, 0.02]];
    let straight: Vec<Vec3> = (0..=8).map(|i| [0.0, 0.0, i as f64 * 0.25]).collect();
    let rail: Vec<Vec3> = (0..=8)
        .map(|i| {
            let t = i as f64 / 8.0;
            let a = t * std::f64::consts::FRAC_PI_2;
            [a.cos(), a.sin(), t * 2.0]
        })
        .collect();
    let mut rail_mesh = EditMesh::new();
    sweep_with_spec(
        &mut rail_mesh,
        &SweepSpec {
            profiles: &[band.clone()],
            path: &straight,
            rail: Some(&rail),
            frame_mode: SweepFrameMode::Rmf,
            up: [0.0, 1.0, 0.0],
            closed: false,
            caps: true,
            sharp_angle_deg: 40.0,
            scale_start: 1.0,
            scale_end: 1.0,
            twist_start_deg: 0.0,
            twist_end_deg: 0.0,
            uv_scale: [1.0, 1.0],
            normalized_uv: false,
            station_scale: None,
            station_cross_scale: None,
            radial_modulation: None,
            check_overlap: false,
        },
        1e-6,
        Attribution::default(),
    )
    .unwrap();
    let start_dx = {
        let xs: Vec<f64> = rail_mesh
            .vertices()
            .into_iter()
            .map(|v| rail_mesh.position(v))
            .filter(|p| p[2].abs() < 1e-6)
            .map(|p| p[0])
            .collect();
        xs.iter().copied().fold(f64::NEG_INFINITY, f64::max)
            - xs.iter().copied().fold(f64::INFINITY, f64::min)
    };
    let end_dy = {
        let ys: Vec<f64> = rail_mesh
            .vertices()
            .into_iter()
            .map(|v| rail_mesh.position(v))
            .filter(|p| (p[2] - 2.0).abs() < 1e-6)
            .map(|p| p[1])
            .collect();
        ys.iter().copied().fold(f64::NEG_INFINITY, f64::max)
            - ys.iter().copied().fold(f64::INFINITY, f64::min)
    };
    assert!((start_dx - 0.4).abs() < 1e-6);
    assert!((end_dy - 0.4).abs() < 1e-6);

    // Pre-sampled modulation tables (station_scale, station_cross_scale, radial_modulation).
    let oct: Vec<[f64; 2]> = (0..8)
        .map(|k| {
            let a = (k as f64) * TAU / 8.0;
            [0.2 * a.cos(), 0.2 * a.sin()]
        })
        .collect();
    let rows = line_path.len();
    let st_scale: Vec<f64> = (0..rows).map(|i| 0.8 + 0.1 * i as f64).collect();
    let cross_scale: Vec<[f64; 2]> = (0..rows).map(|_| [1.2, 0.7]).collect();
    let rad_mod: Vec<f64> = (0..rows * 8)
        .map(|idx| if idx % 2 == 0 { 1.1 } else { 0.9 })
        .collect();
    let mut mod_mesh = EditMesh::new();
    sweep_with_spec(
        &mut mod_mesh,
        &SweepSpec {
            profiles: &[oct],
            path: &line_path,
            rail: None,
            frame_mode: SweepFrameMode::Rmf,
            up: [0.0, 1.0, 0.0],
            closed: false,
            caps: true,
            sharp_angle_deg: 40.0,
            scale_start: 1.0,
            scale_end: 1.0,
            twist_start_deg: 0.0,
            twist_end_deg: 0.0,
            uv_scale: [1.0, 1.0],
            normalized_uv: false,
            station_scale: Some(&st_scale),
            station_cross_scale: Some(&cross_scale),
            radial_modulation: Some(&rad_mod),
            check_overlap: false,
        },
        1e-6,
        Attribution::default(),
    )
    .unwrap();
    assert!(inspect_solid(&mod_mesh).unwrap().valid_solid);

    // Reject coincident rail.
    let mut bad_rail = EditMesh::new();
    assert!(sweep_with_spec(
        &mut bad_rail,
        &SweepSpec {
            profiles: &[band],
            path: &straight,
            rail: Some(&straight),
            frame_mode: SweepFrameMode::Rmf,
            up: [0.0, 1.0, 0.0],
            closed: false,
            caps: true,
            sharp_angle_deg: 40.0,
            scale_start: 1.0,
            scale_end: 1.0,
            twist_start_deg: 0.0,
            twist_end_deg: 0.0,
            uv_scale: [1.0, 1.0],
            normalized_uv: false,
            station_scale: None,
            station_cross_scale: None,
            radial_modulation: None,
            check_overlap: false,
        },
        1e-6,
        Attribution::default(),
    )
    .is_err());
}
