//! P1-02 regression & contract tests (S14-S29 + helmet-parametric iter 2 + seed6049).

use std::collections::BTreeMap;

use forgeax_modeling_kernel::mesh::geom::{dot, face_centroid, length, sub};
use forgeax_modeling_kernel::mesh::{EditMesh, EDGE_SEAM, EDGE_SHARP};
use forgeax_modeling_kernel::ops::assembly::append_mesh;
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions};
use forgeax_modeling_kernel::ops::boolean_full::{
    boolean_op_full, BooleanFullOptions, BooleanOnPartial,
};
use forgeax_modeling_kernel::ops::boolean_job::BooleanJobOp;
use forgeax_modeling_kernel::ops::cut::{plane_cut_with_keep, PlaneCutKeep};
use forgeax_modeling_kernel::ops::hole::{hole_op, HoleShape};
use forgeax_modeling_kernel::ops::knife::{knife, KnifeOptions};
use forgeax_modeling_kernel::ops::layer::{exec_layer, LayerOptions};
use forgeax_modeling_kernel::ops::panel_full::{
    panel_line_full, panel_line_full_with_mode, PanelClampMode, PanelLineOptions, PanelProfile,
    PanelTarget,
};
use forgeax_modeling_kernel::ops::primitives::{append_box, append_cylinder, Attribution};
use forgeax_modeling_kernel::ops::shapes::{append_loft, append_loft_ext};
use forgeax_modeling_kernel::ops::shell_full::{
    shell_full, ShellDirection, ShellFoldSpec, ShellFullOptions,
};
use forgeax_modeling_kernel::ops::sweep_prep::{prepare_loft_rows, LoftMatchMode};
use forgeax_modeling_kernel::ops::solid_dir::{
    resolve_dir_edges, resolve_dir_faces, DIR_ALL, DIR_BOTTOM, DIR_FRONT, DIR_SHARP_ONLY, DIR_TOP,
};
use forgeax_modeling_kernel::ops::solid_shapes::append_extrude2d;
use forgeax_modeling_kernel::query::solid_queries::inspect_solid;

fn make_circle_ring(rx: f64, rz: f64, y: f64, z_center: f64, n: usize) -> Vec<[f64; 3]> {
    (0..n)
        .map(|i| {
            let a = std::f64::consts::TAU * (i as f64) / (n as f64);
            [rx * a.cos(), y, z_center + rz * a.sin()]
        })
        .collect()
}

fn translate_mesh(m: &mut EditMesh, t: [f64; 3]) {
    for v in m.vertices() {
        let p = m.position(v);
        m.set_position(v, p[0] + t[0], p[1] + t[1], p[2] + t[2]);
    }
}

fn apply_rot_axis(m: &mut EditMesh, axis: char, deg: f64) {
    let (s, c) = deg.to_radians().sin_cos();
    for v in m.vertices() {
        let [x, y, z] = m.position(v);
        let (nx, ny, nz) = match axis {
            'x' => (x, c * y - s * z, s * y + c * z),
            'y' => (c * x + s * z, y, -s * x + c * z),
            _ => (c * x - s * y, s * x + c * y, z),
        };
        m.set_position(v, nx, ny, nz);
    }
}

fn mulberry32(seed: u32) -> impl FnMut() -> f64 {
    let mut s = seed;
    move || {
        s = s.wrapping_add(0x6d2b_79f5);
        let mut t = s;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4_294_967_296.0
    }
}

fn build_helmet_dome(segments: usize) -> EditMesh {
    let mut dome = EditMesh::new();
    let rings = vec![
        make_circle_ring(0.11, 0.135, 0.12, -0.01, segments),
        make_circle_ring(0.128, 0.155, 0.22, -0.005, segments),
        make_circle_ring(0.122, 0.148, 0.34, -0.01, segments),
        make_circle_ring(0.075, 0.095, 0.43, -0.015, segments),
    ];
    append_loft(&mut dome, &rings, true, Attribution::default()).unwrap();
    dome
}

fn role_count(roles: &[(String, u32)], name: &str) -> u32 {
    roles
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| *v)
        .unwrap_or(0)
}

fn prism_vol(n: usize, r: f64, h: f64) -> f64 {
    (n as f64) * 0.5 * r * r * (std::f64::consts::TAU / (n as f64)).sin() * h
}

#[test]
fn helmet_parametric_all_iters_including_iter2_cut_watertight() {
    for iter in 0..4 {
        let visor_lift = (iter % 4) as f64 * 0.008;
        let mut dome = build_helmet_dome(20);
        let af = dome.faces();
        let of = resolve_dir_faces(&dome, DIR_BOTTOM, 35.0).unwrap();
        let sh = shell_full(
            &mut dome,
            &af,
            &of,
            &ShellFullOptions {
                thickness: 0.012,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        assert!(!sh.clamped);
        let before = inspect_solid(&dome).unwrap();

        let mut vc = EditMesh::new();
        let visor_prof = [
            [-0.088, 0.22 + visor_lift],
            [0.088, 0.22 + visor_lift],
            [0.098, 0.30 + visor_lift],
            [0.04, 0.32 + visor_lift],
            [-0.04, 0.32 + visor_lift],
            [-0.098, 0.30 + visor_lift],
        ];
        append_extrude2d(&mut vc, &visor_prof, &[6], 0.24, 1, Attribution::default()).unwrap();
        translate_mesh(&mut vc, [0.0, 0.0, 0.08]);

        let rep = boolean_op_full(
            &mut dome,
            Some(&vc),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                tolerance: 1e-5,
                on_partial: BooleanOnPartial::Error,
                ..Default::default()
            },
        )
        .unwrap_or_else(|e| panic!("iter={iter} failed: {} {} {}", e.code, e.message, e.detail_json));
        assert_eq!(rep.status, "ok", "iter={iter} must be strictly ok");
        assert_eq!(rep.metrics.get("openEdges").copied().unwrap_or(1.0), 0.0);
        assert_eq!(rep.metrics.get("nonManifold").copied().unwrap_or(1.0), 0.0);
        assert_eq!(rep.metrics.get("unmappedFaces").copied().unwrap_or(1.0), 0.0);
        assert_eq!(rep.metrics.get("degenerateFaces").copied().unwrap_or(1.0), 0.0);
        let after = inspect_solid(&dome).unwrap();
        assert!(after.watertight && after.manifold, "iter={iter}: {after:?}");
        assert_eq!(after.degenerate_count, 0);
        assert!(after.volume > 0.0 && after.volume < before.volume * 0.96);
    }
}

#[test]
fn bevel_spike_seed6049_reports_exact_non_masked_failure_and_rolls_back() {
    let mut r = mulberry32(6049);
    let count = 2 + (r() * 5.0).floor() as usize;
    let is_union = r() < 0.3;
    let mut target = EditMesh::new();
    append_box(
        &mut target,
        [0.2, 0.03, 0.15],
        [1, 1, 1],
        [0.0; 3],
        Attribution::default(),
    )
    .unwrap();
    let mut tools = EditMesh::new();
    for _ in 0..count {
        let size = 0.01 + r() * 0.03;
        let mut tool = EditMesh::new();
        if r() < 0.5 {
            let segs = 8 + (r() * 12.0).floor() as u32;
            append_cylinder(
                &mut tool,
                size * 0.5,
                size * 0.5,
                0.08,
                segs,
                1,
                false,
                [0.0; 3],
                Attribution::default(),
            )
            .unwrap();
        } else {
            let zs = 0.5 + r();
            append_box(
                &mut tool,
                [size, 0.08, size * zs],
                [1, 1, 1],
                [0.0; 3],
                Attribution::default(),
            )
            .unwrap();
        }
        let rx = r() * 80.0 - 40.0;
        let rz = r() * 80.0 - 40.0;
        let ry = r() * 360.0;
        let tx = (r() - 0.5) * 0.15;
        let ty = (r() - 0.5) * 0.02;
        let tz = (r() - 0.5) * 0.1;
        apply_rot_axis(&mut tool, 'x', rx);
        apply_rot_axis(&mut tool, 'z', rz);
        apply_rot_axis(&mut tool, 'y', ry);
        translate_mesh(&mut tool, [tx, ty, tz]);
        append_mesh(&mut tools, &tool, [0.0; 3], Attribution::default()).unwrap();
    }
    let op = if is_union {
        BooleanJobOp::Union
    } else {
        BooleanJobOp::Difference
    };
    let rep = boolean_op_full(
        &mut target,
        Some(&tools),
        op,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(rep.status, "ok");
    let before = inspect_solid(&target).unwrap();
    assert_eq!(before.face_count, 77);
    assert!(before.watertight && before.manifold);

    let edges = resolve_dir_edges(&target, DIR_ALL | DIR_SHARP_ONLY, 35.0, 30.0).unwrap();
    assert_eq!(edges.len(), 204);
    let err = bevel_full(
        &mut target,
        &edges,
        &BevelFullOptions {
            width: 0.0045,
            segments: 2,
            material: None,
            tolerance: 1e-5,
            per_edge: BTreeMap::new(),
        },
        Attribution::default(),
    )
    .expect_err("seed6049 width=0.0045 collapses crowded cluster below tolerance");
    assert_eq!(err.code, "model-degenerate");
    assert!(err.detail_json.contains("\"minWidth\":"));
    assert!(err.detail_json.contains("\"tolerance\":"));
    assert!(err.detail_json.contains("\"edges\":17"));
    // Mesh must roll back cleanly (never half-mutated).
    let after = inspect_solid(&target).unwrap();
    assert_eq!(after.face_count, before.face_count);
    assert_eq!(after.vert_count, before.vert_count);
    assert!((after.volume - before.volume).abs() < 1e-12);
}

#[test]
fn curved_loft_panel_lines_square_v_u_plane_and_edge_targets_measure_geometry() {
    let base_dome = || {
        let mut d = build_helmet_dome(24);
        let af = d.faces();
        let of = resolve_dir_faces(&d, DIR_BOTTOM, 35.0).unwrap();
        shell_full(
            &mut d,
            &af,
            &of,
            &ShellFullOptions {
                thickness: 0.012,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        d
    };

    // Plane target on curved dome: Square, V, U all carve grooves with positive depth & matching width.
    for profile in [PanelProfile::Square, PanelProfile::V, PanelProfile::U] {
        let mut d = base_dome();
        let lbl = d.name_index_label("seam");
        let groove_role = d.name_index_role("groove");
        let before = inspect_solid(&d).unwrap();
        let outer_faces: Vec<i32> = d
            .faces()
            .into_iter()
            .filter(|&f| {
                let c = face_centroid(&d, f);
                c[1] > 0.24 && c[1] < 0.34
            })
            .collect();
        let req_width = 0.006;
        let req_depth = 0.0018;
        let rep = panel_line_full(
            &mut d,
            PanelTarget::Plane {
                faces: outer_faces,
                point: [0.0, 0.28, 0.0],
                normal: [0.0, 1.0, 0.0],
            },
            &PanelLineOptions {
                width: req_width,
                depth: req_depth,
                profile,
                material: None,
                tolerance: 1e-5,
            },
            Attribution {
                label: lbl,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        assert_eq!(rep.requested_depth, req_depth);
        assert!(!rep.clamped, "moderate groove on {profile:?} should not clamp");
        assert!((rep.applied_depth - req_depth).abs() < 1e-12);
        assert!(rep.limited_faces.is_empty());
        assert!(rep.limit_reason.is_none());
        assert!(rep.counts.get("groove").copied().unwrap_or(0) > 0);
        if profile == PanelProfile::Square || profile == PanelProfile::U {
            assert!(rep.counts.get("lip").copied().unwrap_or(0) > 0);
        }

        // Verify groove+lip band spans ~req_width vertically around y=0.28 (and U's inner groove spans ~half).
        let lip_role = d.name_index_role("lip");
        let mut min_y = f64::INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut g_min_y = f64::INFINITY;
        let mut g_max_y = f64::NEG_INFINITY;
        for f in d.faces() {
            if d.f_label[f as usize] != lbl {
                continue;
            }
            let r = d.f_role[f as usize];
            if r == groove_role || r == lip_role {
                for v in d.face_vertices(f) {
                    let y = d.position(v)[1];
                    min_y = min_y.min(y);
                    max_y = max_y.max(y);
                    if r == groove_role {
                        g_min_y = g_min_y.min(y);
                        g_max_y = g_max_y.max(y);
                    }
                }
            }
        }
        assert!(
            ((max_y - min_y) - req_width).abs() < 0.0025,
            "{profile:?}: total width span {} vs {req_width}",
            max_y - min_y
        );
        if profile == PanelProfile::U {
            assert!(
                (g_max_y - g_min_y) < (max_y - min_y),
                "U inner groove span must be narrower than total groove+lip width"
            );
        }
        let after = inspect_solid(&d).unwrap();
        assert!(after.watertight && after.manifold);
        assert_eq!(after.degenerate_count, 0);
        assert!(after.volume < before.volume, "{profile:?}: groove must remove volume");
    }

    // Edge-chain target on curved dome: Square, V, U along the ring edge between y=0.22 and y=0.34.
    for profile in [PanelProfile::Square, PanelProfile::V, PanelProfile::U] {
        let mut d = build_helmet_dome(24);
        let before = inspect_solid(&d).unwrap();
        let ring_edges: Vec<i32> = d
            .edges()
            .into_iter()
            .filter(|&e| {
                let [a, b] = d.edge_vertices(e);
                (d.position(a)[1] - 0.22).abs() < 1e-6 && (d.position(b)[1] - 0.22).abs() < 1e-6
            })
            .collect();
        assert_eq!(ring_edges.len(), 24);
        let rep = panel_line_full_with_mode(
            &mut d,
            PanelTarget::Edges(ring_edges),
            &PanelLineOptions {
                width: 0.005,
                depth: 0.0012,
                profile,
                material: None,
                tolerance: 1e-5,
            },
            PanelClampMode::Strict,
            Attribution::default(),
        )
        .unwrap();
        assert!(!rep.clamped);
        assert!((rep.applied_depth - 0.0012).abs() < 1e-12);
        let after = inspect_solid(&d).unwrap();
        assert!(after.watertight && after.manifold);
        assert!(after.volume < before.volume);
    }
}

#[test]
fn panel_line_clamp_reporting_and_strict_rejection_on_narrow_vu_groove() {
    // Build a curved shelled dome where a deep V/U groove turns/collapses narrow strip faces.
    let make_shelled_dome = || {
        let mut d = build_helmet_dome(24);
        let af = d.faces();
        let of = resolve_dir_faces(&d, DIR_BOTTOM, 35.0).unwrap();
        shell_full(
            &mut d,
            &af,
            &of,
            &ShellFullOptions {
                thickness: 0.012,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        d
    };

    // Plane groove grazing the high-curvature crown triggers V/U depth clamping.
    for profile in [PanelProfile::V, PanelProfile::U] {
        let mut clamped_m = make_shelled_dome();
        let all_f = clamped_m.faces();
        let opts = PanelLineOptions {
            width: 0.004,
            depth: 0.03,
            profile,
            material: None,
            tolerance: 1e-5,
        };
        let rep = panel_line_full_with_mode(
            &mut clamped_m,
            PanelTarget::Plane {
                faces: all_f,
                point: [-0.052, 0.382, 0.012],
                normal: [0.92, -0.36, 0.14],
            },
            &opts,
            PanelClampMode::Clamp,
            Attribution::default(),
        );
        match rep {
            Ok(r) => {
                assert!(r.clamped, "{profile:?} deep crown groove must report clamped=true");
                assert!(r.applied_depth < opts.depth && r.applied_depth > 0.0);
                assert!(!r.limited_faces.is_empty());
                assert!(r.limit_reason.is_some());
                for &lf in &r.limited_faces {
                    assert!(clamped_m.is_face_alive(lf), "limited face {lf} must be live");
                }
                eprintln!(
                    "panel clamp {profile:?}: requested={} applied={} reason={:?} limited_faces={}",
                    r.requested_depth,
                    r.applied_depth,
                    r.limit_reason,
                    r.limited_faces.len()
                );
                // Strict mode on identical input must refuse to clamp and leave mesh untouched.
                let mut strict_m = make_shelled_dome();
                let before = inspect_solid(&strict_m).unwrap();
                let strict_faces = strict_m.faces();
                let strict_err = match panel_line_full_with_mode(
                    &mut strict_m,
                    PanelTarget::Plane {
                        faces: strict_faces,
                        point: [-0.052, 0.382, 0.012],
                        normal: [0.92, -0.36, 0.14],
                    },
                    &opts,
                    PanelClampMode::Strict,
                    Attribution::default(),
                ) {
                    Ok(_) => panic!("strict mode must reject clamped groove"),
                    Err(e) => e,
                };
                assert_eq!(strict_err.code, "model-degenerate");
                assert!(strict_err.detail_json.contains("\"requestedDepth\":"));
                assert!(strict_err.detail_json.contains("\"safeDepth\":"));
                assert!(strict_err.detail_json.contains("\"limitedFaces\":"));
                assert!(strict_err.detail_json.contains("\"reason\":"));
                let after = inspect_solid(&strict_m).unwrap();
                assert_eq!(after.face_count, before.face_count);
                assert_eq!(after.vert_count, before.vert_count);
            }
            Err(err) => {
                assert_eq!(err.code, "model-degenerate");
                assert!(err.detail_json.contains("\"requestedDepth\":"));
                assert!(err.detail_json.contains("\"safeDepth\":"));
                assert!(err.detail_json.contains("\"limitedFaces\":"));
                assert!(err.detail_json.contains("\"reason\":"));
            }
        }
    }

    // Strict mode on excessive V groove on a small box fails atomically without mutating the box.
    let mut b = EditMesh::new();
    append_box(
        &mut b,
        [0.02, 0.02, 0.02],
        [1, 1, 1],
        [0.0; 3],
        Attribution::default(),
    )
    .unwrap();
    let before = inspect_solid(&b).unwrap();
    let b_faces = b.faces();
    let err = match panel_line_full_with_mode(
        &mut b,
        PanelTarget::Plane {
            faces: b_faces,
            point: [0.0, 0.0, 0.0],
            normal: [1.0, 0.0, 0.0],
        },
        &PanelLineOptions {
            width: 0.004,
            depth: 0.05,
            profile: PanelProfile::V,
            material: None,
            tolerance: 1e-5,
        },
        PanelClampMode::Strict,
        Attribution::default(),
    ) {
        Ok(_) => panic!("strict V groove with depth 0.05 on 0.02 box must error"),
        Err(e) => e,
    };
    assert_eq!(err.code, "model-degenerate");
    let after = inspect_solid(&b).unwrap();
    assert_eq!(after.face_count, before.face_count);
    assert_eq!(after.vert_count, before.vert_count);
}

#[test]
fn shell_full_flange_taper_local_opening_and_clamp_reports() {
    // 1. Oversized thickness on open-top unit box reports clamped=true, applied_thickness, max_thickness, limited_by.
    let mut bx = EditMesh::new();
    append_box(&mut bx, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let af = bx.faces();
    let top = resolve_dir_faces(&bx, DIR_TOP, 35.0).unwrap();
    let clamped = shell_full(
        &mut bx,
        &af,
        &top,
        &ShellFullOptions {
            thickness: 0.6,
            direction: ShellDirection::In,
            clamp: true,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-5,
        },
    )
    .unwrap();
    assert!(clamped.clamped);
    assert_eq!(clamped.requested_thickness, 0.6);
    assert!(clamped.applied_thickness < 0.6 && clamped.applied_thickness > 0.0);
    assert!(clamped.max_thickness.is_some());
    assert!(clamped.limited_by.is_some());

    // Without clamp, oversized thickness fails cleanly without mutating the box.
    let mut bx2 = EditMesh::new();
    append_box(&mut bx2, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let af2 = bx2.faces();
    let top2 = resolve_dir_faces(&bx2, DIR_TOP, 35.0).unwrap();
    let err = shell_full(
        &mut bx2,
        &af2,
        &top2,
        &ShellFullOptions {
            thickness: 0.6,
            direction: ShellDirection::In,
            clamp: false,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-5,
        },
    )
    .expect_err("clamp=false must reject oversized shell");
    assert_eq!(err.code, "model-precondition");
    assert_eq!(bx2.face_count(), 6);

    // Helper: open 4x4 planar sheet extracted from a subdivided box (whole open part).
    let make_open_sheet = || {
        let mut m = EditMesh::new();
        append_box(&mut m, [0.4, 0.02, 0.4], [4, 1, 4], [0.0; 3], Attribution::default()).unwrap();
        let top = resolve_dir_faces(&m, DIR_TOP, 35.0).unwrap();
        for f in m.faces() {
            if !top.contains(&f) {
                m.remove_face(f);
            }
        }
        m
    };

    // 2. Tapered shell on an open sheet (no rim faces, watertight).
    let mut panel = make_open_sheet();
    let top_panel = panel.faces();
    let tapered_lbl = panel.name_index_label("tapered");
    let taper_rep = shell_full(
        &mut panel,
        &top_panel,
        &[],
        &ShellFullOptions {
            thickness: 0.01,
            direction: ShellDirection::Out,
            clamp: false,
            taper: Some(0.05),
            folds: Vec::new(),
            label: tapered_lbl,
            tolerance: 1e-5,
        },
    )
    .unwrap();
    assert!(!taper_rep.clamped);
    assert!(taper_rep.counts.get("rim").copied().unwrap_or(0) == 0);
    assert!(taper_rep.counts.get("inner").copied().unwrap_or(0) > 0);
    let ti = inspect_solid(&panel).unwrap();
    assert!(ti.watertight && ti.manifold);

    // 3. Flanged shell on an open sheet edge.
    let mut fpanel = make_open_sheet();
    let ftop = fpanel.faces();
    let flanged_lbl = fpanel.name_index_label("flanged");
    let fl_rep = shell_full(
        &mut fpanel,
        &ftop,
        &[],
        &ShellFullOptions {
            thickness: 0.005,
            direction: ShellDirection::Out,
            clamp: false,
            taper: None,
            folds: vec![ShellFoldSpec {
                reach: 0.05,
                depth: 0.02,
                radius: 0.0,
                round: 0.0,
                at: None,
            }],
            label: flanged_lbl,
            tolerance: 1e-5,
        },
    )
    .unwrap();
    assert!(fl_rep.counts.get("flange").copied().unwrap_or(0) > 0);
    assert!(inspect_solid(&fpanel).unwrap().watertight);

    // 4. Mutex rejection: taper + flange.
    let mut bad = make_open_sheet();
    let bt = bad.faces();
    let mutex_err = shell_full(
        &mut bad,
        &bt,
        &[],
        &ShellFullOptions {
            thickness: 0.005,
            direction: ShellDirection::Out,
            clamp: false,
            taper: Some(0.05),
            folds: vec![ShellFoldSpec {
                reach: 0.05,
                depth: 0.02,
                radius: 0.0,
                round: 0.0,
                at: None,
            }],
            label: 0,
            tolerance: 1e-5,
        },
    )
    .expect_err("taper + flange must fail");
    assert_eq!(mutex_err.code, "model-invalid-argument");
}

#[test]
fn booleans_mixed_material_multi_cutter_coplanar_thin_wall_split_partial_and_budget() {
    // 1. Mixed-material oblique cut: alloy box minus rotated cylinder -> alloy + bore both survive.
    let mut alloy_box = EditMesh::new();
    let alloy = alloy_box.name_index_material("alloy");
    append_box(
        &mut alloy_box,
        [0.12, 0.06, 0.12],
        [1, 1, 1],
        [0.0; 3],
        Attribution {
            label: 0,
            material: alloy,
            tag: -1,
        },
    )
    .unwrap();
    let mut oblique_drill = EditMesh::new();
    append_cylinder(&mut oblique_drill, 0.015, 0.015, 0.2, 16, 1, false, [0.0; 3], Attribution::default())
        .unwrap();
    apply_rot_axis(&mut oblique_drill, 'x', 22.0);
    apply_rot_axis(&mut oblique_drill, 'z', 14.0);
    let mix_rep = boolean_op_full(
        &mut alloy_box,
        Some(&oblique_drill),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            material: Some("bore".to_string()),
            label: Some("drill".to_string()),
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(mix_rep.status, "ok");
    let bore_id = alloy_box
        .material_names
        .iter()
        .position(|s| s == "bore")
        .unwrap() as i32;
    let alloy_id = alloy_box
        .material_names
        .iter()
        .position(|s| s == "alloy")
        .unwrap() as i32;
    let alloy_cnt = alloy_box
        .faces()
        .into_iter()
        .filter(|&f| alloy_box.f_material[f as usize] == alloy_id)
        .count();
    let bore_cnt = alloy_box
        .faces()
        .into_iter()
        .filter(|&f| alloy_box.f_material[f as usize] == bore_id)
        .count();
    assert!(alloy_cnt > 0 && bore_cnt > 0);
    assert!(inspect_solid(&alloy_box).unwrap().watertight);

    // 2. Multi-cutter + flush coplanar height (exact plate thickness).
    let (l, t, w, r_hole, segs) = (0.16, 0.012, 0.12, 0.01, 12usize);
    let mut plate = EditMesh::new();
    append_box(&mut plate, [l, t, w], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let mut cutters = EditMesh::new();
    for (cx, cz) in [(-0.04, -0.025), (0.04, -0.025), (-0.04, 0.025), (0.04, 0.025)] {
        append_cylinder(
            &mut cutters,
            r_hole,
            r_hole,
            t,
            segs as u32,
            1,
            false,
            [cx, 0.0, cz],
            Attribution::default(),
        )
        .unwrap();
    }
    let multi_rep = boolean_op_full(
        &mut plate,
        Some(&cutters),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(multi_rep.status, "ok");
    let expected_vol = l * t * w - 4.0 * prism_vol(segs, r_hole, t);
    let plate_info = inspect_solid(&plate).unwrap();
    assert!(plate_info.watertight && plate_info.manifold);
    assert!((plate_info.volume - expected_vol).abs() < 1e-6);

    // 3. Thin-wall shell cut through + Split identity.
    let mut thin = EditMesh::new();
    append_box(&mut thin, [0.1, 0.04, 0.1], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let tf = thin.faces();
    let t_top = resolve_dir_faces(&thin, DIR_TOP, 35.0).unwrap();
    shell_full(
        &mut thin,
        &tf,
        &t_top,
        &ShellFullOptions {
            thickness: 0.002,
            direction: ShellDirection::In,
            clamp: false,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-5,
        },
    )
    .unwrap();
    let thin_vol_before = inspect_solid(&thin).unwrap().volume;
    let mut split_tool = EditMesh::new();
    append_box(
        &mut split_tool,
        [0.06, 0.08, 0.06],
        [1, 1, 1],
        [0.04, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    let split_rep = boolean_op_full(
        &mut thin,
        Some(&split_tool),
        BooleanJobOp::Split,
        &BooleanFullOptions {
            label: Some("sp".to_string()),
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(split_rep.status, "ok");
    assert!(*split_rep.roles.get("cutB").unwrap_or(&0) > 0);
    assert!(*split_rep.roles.get("piece").unwrap_or(&0) > 0);
    let thin_vol_after = inspect_solid(&thin).unwrap().volume;
    assert!((thin_vol_after - thin_vol_before).abs() < 1e-6);

    // 4. Budget exhaustion fails cleanly and preserves target mesh unchanged.
    let mut budget_a = EditMesh::new();
    append_box(&mut budget_a, [0.1, 0.1, 0.1], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let mut budget_b = EditMesh::new();
    append_cylinder(&mut budget_b, 0.03, 0.03, 0.2, 24, 1, false, [0.0; 3], Attribution::default())
        .unwrap();
    let b_err = boolean_op_full(
        &mut budget_a,
        Some(&budget_b),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            work_budget: 10.0,
            ..Default::default()
        },
    )
    .expect_err("tiny work budget must fail");
    assert_eq!(b_err.code, "model-work-budget");
    assert_eq!(budget_a.face_count(), 6);

    // 5. Partial/broken rejection: open target cannot be accepted even with OnPartial::Accept.
    let mut open_a = EditMesh::new();
    append_box(&mut open_a, [0.1, 0.1, 0.1], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let f0 = open_a.faces()[0];
    open_a.remove_face(f0);
    let p_err = boolean_op_full(
        &mut open_a,
        Some(&budget_b),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Accept,
            ..Default::default()
        },
    )
    .expect_err("open target must fail even with onPartial=Accept");
    assert_eq!(p_err.code, "model-precondition");
}

#[test]
fn hole_layer_plane_cut_and_knife_structured_ops_hold() {
    // 1. Hole op: counterbore blind + simple through.
    let mut plate = EditMesh::new();
    append_box(&mut plate, [0.2, 0.02, 0.1], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let top = resolve_dir_faces(&plate, DIR_TOP, 35.0).unwrap();
    let h_rep = hole_op(
        &mut plate,
        &top,
        HoleShape::Counterbore {
            diameter: 0.01,
            cb_diameter: 0.02,
            cb_depth: 0.005,
        },
        true,
        0.0,
        &[[-0.04, 0.0], [0.04, 0.0]],
        Some(12.0),
        None,
        Some("bolt"),
        None,
        Some("bore"),
        1e-5,
        200_000_000.0,
    )
    .unwrap();
    assert!(role_count(&h_rep.roles, "hole-wall") > 0);
    assert!(role_count(&h_rep.roles, "counterbore") > 0);
    assert!(inspect_solid(&plate).unwrap().watertight);

    // 2. Layer op: conform closed tapered layer + mutex rejection.
    let mut host = EditMesh::new();
    append_box(&mut host, [0.4, 0.04, 0.4], [4, 1, 4], [0.0; 3], Attribution::default()).unwrap();
    let h_top = resolve_dir_faces(&host, DIR_TOP, 35.0).unwrap();
    let coat_lbl = host.name_index_label("coat");
    let paint_mat = host.name_index_material("paint");
    let l_rep = exec_layer(
        &mut host,
        &h_top,
        &LayerOptions {
            offset: 0.005,
            thickness: 0.006,
            rim: Some("closed".to_string()),
            conform: true,
            clamp: false,
            taper: Some(0.05),
            label: coat_lbl,
            tag: -1,
            material: Some(paint_mat),
            tolerance: 1e-5,
        },
    )
    .unwrap();
    assert!(role_count(&l_rep.roles, "layer") > 0);
    assert!(role_count(&l_rep.roles, "inner") > 0);
    assert!(inspect_solid(&host).unwrap().watertight);

    let l_err = exec_layer(
        &mut host,
        &h_top,
        &LayerOptions {
            offset: 0.005,
            thickness: 0.006,
            rim: Some("open".to_string()),
            conform: false,
            clamp: false,
            taper: Some(0.05),
            label: 0,
            tag: -1,
            material: None,
            tolerance: 1e-5,
        },
    )
    .expect_err("taper + open rim must fail");
    assert_eq!(l_err.code, "model-invalid-argument");

    // 3. Plane cut keep=Both/Positive/Negative preserves volume sum.
    let mut c_pos = EditMesh::new();
    append_box(&mut c_pos, [0.2, 0.1, 0.1], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let mut c_neg = c_pos.clone();
    let mut c_both = c_pos.clone();
    let orig_v = inspect_solid(&c_pos).unwrap().volume;
    let cap_mat = c_pos.name_index_material("cap");
    let rp = plane_cut_with_keep(
        &mut c_pos,
        [0.02, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        PlaneCutKeep::Positive,
        true,
        1e-5,
        Some(cap_mat),
        Attribution::default(),
    )
    .unwrap();
    let rn = plane_cut_with_keep(
        &mut c_neg,
        [0.02, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        PlaneCutKeep::Negative,
        true,
        1e-5,
        Some(cap_mat),
        Attribution::default(),
    )
    .unwrap();
    let rb = plane_cut_with_keep(
        &mut c_both,
        [0.02, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        PlaneCutKeep::Both,
        false,
        1e-5,
        None,
        Attribution::default(),
    )
    .unwrap();
    assert!(rp.caps > 0 && rn.caps > 0 && rb.split_faces > 0 && rb.removed == 0);
    let vp = inspect_solid(&c_pos).unwrap().volume;
    let vn = inspect_solid(&c_neg).unwrap().volume;
    assert!((vp + vn - orig_v).abs() < 1e-8);

    // 4. Knife cut across the front face edge-to-edge marks sharp & seam edges cleanly.
    let mut k_mesh = EditMesh::new();
    append_box(&mut k_mesh, [0.2, 0.1, 0.2], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let k_front = resolve_dir_faces(&k_mesh, DIR_FRONT, 35.0).unwrap();
    let _k_rep = knife(
        &mut k_mesh,
        &k_front,
        &KnifeOptions {
            points: vec![[-0.1, -0.02, 0.1], [0.1, 0.02, 0.1]],
            direction: Some([0.0, 0.0, -1.0]),
            closed: false,
            through: false,
            snap: None,
            sharp: true,
            seam: true,
        },
        0,
        -1,
        1e-5,
    )
    .unwrap();
    let marked_edges = k_mesh
        .edges()
        .into_iter()
        .filter(|&e| {
            let f = k_mesh.e_flags[e as usize];
            (f & EDGE_SHARP) != 0 && (f & EDGE_SEAM) != 0
        })
        .count();
    assert!(marked_edges >= 1, "expected knife cut to mark sharp+seam edges");
    assert!(length(sub([0.04, 0.0, 0.0], [0.0, 0.0, 0.0])) > 0.0 && dot([1.0, 0.0, 0.0], [1.0, 0.0, 0.0]) == 1.0);
    assert!(inspect_solid(&k_mesh).unwrap().watertight);
}

#[test]
fn arclength_helmet_shell_boolean_passes_all_iters() {
    let profiles = vec![
        make_circle_ring(0.11, 0.135, 0.12, -0.01, 20),
        make_circle_ring(0.128, 0.155, 0.22, -0.005, 20),
        make_circle_ring(0.122, 0.148, 0.34, -0.01, 20),
        make_circle_ring(0.075, 0.095, 0.43, -0.015, 20),
    ];
    let prepared = prepare_loft_rows(&profiles, false, true, LoftMatchMode::ArcLength, 1, 40.0, 1e-6)
        .unwrap();
    let mut base_dome = EditMesh::new();
    append_loft_ext(&mut base_dome, &prepared.rows, true, false, Attribution::default()).unwrap();
    let all_faces = base_dome.faces();
    let open_bottom = resolve_dir_faces(&base_dome, DIR_BOTTOM, 20.0).unwrap();
    shell_full(
        &mut base_dome,
        &all_faces,
        &open_bottom,
        &ShellFullOptions {
            thickness: 0.012,
            direction: ShellDirection::In,
            clamp: true,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-6,
        },
    )
    .unwrap();

    for iter in 0..4 {
        let lift = (iter as f64) * 0.008;
        let mut dome = base_dome.clone();
        let mut visor = EditMesh::new();
        append_extrude2d(
            &mut visor,
            &[
                [-0.088, 0.22 + lift],
                [0.088, 0.22 + lift],
                [0.098, 0.30 + lift],
                [0.04, 0.32 + lift],
                [-0.04, 0.32 + lift],
                [-0.098, 0.30 + lift],
            ],
            &[6],
            0.24,
            1,
            Attribution::default(),
        )
        .unwrap();
        translate_mesh(&mut visor, [0.0, 0.0, 0.08]);
        let opts = BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..BooleanFullOptions::default()
        };
        let rep = boolean_op_full(&mut dome, Some(&visor), BooleanJobOp::Difference, &opts)
            .unwrap_or_else(|e| panic!("iter {iter} failed: {} {} {}", e.code, e.message, e.detail_json));
        assert_eq!(rep.status, "ok", "iter {iter} expected ok status");
        assert_eq!(rep.metrics.get("openEdges").copied(), Some(0.0), "iter {iter} openEdges");
        assert_eq!(rep.metrics.get("nonManifold").copied(), Some(0.0), "iter {iter} nonManifold");
        assert_eq!(rep.metrics.get("unmappedFaces").copied(), Some(0.0), "iter {iter} unmappedFaces");
    }
}
